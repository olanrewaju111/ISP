#!/usr/bin/env bash
# Safely reconcile DB-managed ONLINE NAS clients into the running FreeRADIUS
# instance. Validate the candidate before restarting the live daemon.
set -Eeuo pipefail
umask 077

if (( EUID != 0 )); then
  echo "This reconciliation must run as root to preserve RADIUS configuration ownership." >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

COMPOSE_FILE="${MWC_COMPOSE_FILE:-docker-compose.yml}"
ENV_FILE="${MWC_ENV_FILE:-$ROOT_DIR/.env}"
RADIUS_DIR="${MWC_RADIUS_CONFIG_DIR:-$ROOT_DIR/infra/freeradius/etc}"
GENERATED="$RADIUS_DIR/clients.generated.conf"

if [[ ! -f "$ENV_FILE" || ! -r "$ENV_FILE" ]]; then
  echo "Required Compose environment file is missing or unreadable: $ENV_FILE" >&2
  exit 2
fi

dc() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

# Serialize all reconciliation attempts on this host.
if ! command -v flock >/dev/null 2>&1; then
  echo "flock is required; refusing an unlocked reconciliation." >&2
  exit 2
fi
LOCK_FILE="${MWC_RADIUS_LOCK_FILE:-/run/mwc-radius-clients.lock}"
LOCK_DIR="$(dirname -- "$LOCK_FILE")"
if [[ ! -d "$LOCK_DIR" || -L "$LOCK_DIR" ]]; then
  echo "RADIUS reconciliation lock directory must be a real directory." >&2
  exit 2
fi
lock_dir_meta="$(stat -c '%u %a' "$LOCK_DIR")" || {
  echo "Unable to inspect RADIUS reconciliation lock directory." >&2
  exit 2
}
read -r lock_dir_uid lock_dir_mode <<< "$lock_dir_meta"
if [[ "$lock_dir_uid" != 0 ]] || (( (8#$lock_dir_mode & 0022) != 0 )); then
  echo "RADIUS reconciliation lock directory must be root-owned and not group/world writable." >&2
  exit 2
fi
if [[ -L "$LOCK_FILE" || ( -e "$LOCK_FILE" && ! -f "$LOCK_FILE" ) ]]; then
  echo "RADIUS reconciliation lock path must be a regular, non-symlink file." >&2
  exit 2
fi
if [[ ! -e "$LOCK_FILE" ]]; then
  # noclobber prevents replacing an unexpected file; the protected parent
  # prevents an unprivileged process from racing this creation.
  ( set -o noclobber; : > "$LOCK_FILE" ) 2>/dev/null || {
    echo "Unable to create RADIUS reconciliation lock file safely." >&2
    exit 2
  }
fi
if [[ -L "$LOCK_FILE" || ! -f "$LOCK_FILE" ]] || [[ "$(stat -c '%u' "$LOCK_FILE")" != 0 ]]; then
  echo "RADIUS reconciliation lock file must be a root-owned regular file." >&2
  exit 2
fi
chmod 0600 "$LOCK_FILE"
exec 9<>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Another RADIUS client reconciliation is already running." >&2
  exit 2
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
  echo "Compose file not found: $COMPOSE_FILE" >&2
  exit 2
fi
# Fail closed if the selected stack does not contain both renderer and daemon.
services="$(dc config --services)" || {
  echo "Unable to validate the selected Compose configuration." >&2
  exit 2
}
grep -qx 'radius-client-render' <<< "$services" || {
  echo "Selected Compose file has no radius-client-render service." >&2
  exit 2
}
grep -qx 'freeradius' <<< "$services" || {
  echo "Selected Compose file has no freeradius service." >&2
  exit 2
}
if [[ -L "$GENERATED" || ! -f "$GENERATED" ]]; then
  echo "Generated RADIUS client path must be a regular, non-symlink file." >&2
  exit 2
fi
if [[ ! -s "$GENERATED" ]]; then
  echo "No existing generated client file; use the documented first-start procedure instead." >&2
  exit 2
fi

ORIGINAL_UID="$(stat -c '%u' "$GENERATED")"
ORIGINAL_GID="$(stat -c '%g' "$GENERATED")"
# File mode is deliberately not preserved: NAS shared secrets require 0600.
if ! dc ps --status running --services | grep -qx 'freeradius'; then
  echo "FreeRADIUS must already be running; refusing an uncoordinated first start." >&2
  exit 2
fi
# Reconciliation must not start dependencies or implicitly run migrations.
# Require the database to be online, then run only the renderer service.
if ! dc ps --status running --services | grep -qx 'postgres'; then
  echo "PostgreSQL must already be running; refusing dependency startup during reconciliation." >&2
  exit 2
fi
if ! dc exec -T postgres pg_isready -q; then
  echo "PostgreSQL is not accepting connections; refusing NAS reconciliation." >&2
  exit 2
fi

# Initialise rollback state before registering cleanup. Snapshot creation
# happens only after the EXIT trap is active.
ROLLBACK_FILE=""
candidate_installed=0
restart_started=0
committed=0

# Prove the live daemon has loaded its runtime configuration and bound both
# required UDP listeners. A running PID alone is not a readiness signal.
wait_for_radius_ready() {
  local attempt
  for attempt in $(seq 1 30); do
    if dc ps --status running --services | grep -qx 'freeradius' &&
       dc exec -T freeradius sh -ec '
         set -eu
         cmdline="$(tr "\\000" " " </proc/1/cmdline)"
         printf "%s" "$cmdline" | grep -q "[f]reeradius"
         runtime="$(printf "%s\\n" "$cmdline" | sed -n "s/.* -d \\([^ ]*\\).*/\\1/p")"
         [ -n "$runtime" ] && [ -d "$runtime" ]
         freeradius -C -d "$runtime"
         awk '\''FNR > 1 {
           port = substr($2, length($2) - 3)
           if ($4 == "07" && port == "0714") auth = 1
           if ($4 == "07" && port == "0715") acct = 1
         } END { exit !(auth && acct) }'\'' /proc/net/udp /proc/net/udp6
       ' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "FreeRADIUS failed readiness: runtime config or UDP 1812/1813 listener check failed." >&2
  return 1
}

restore_previous() {
  local restore_tmp
  if [[ ! -s "$ROLLBACK_FILE" ]]; then
    echo "FATAL: previous RADIUS client backup is missing." >&2
    return 1
  fi

  # Create the replacement in the target directory so rename is atomic.
  restore_tmp="$(mktemp "$RADIUS_DIR/.clients.generated.conf.restore.XXXXXX")" || return 1
  if ! cp -- "$ROLLBACK_FILE" "$restore_tmp" ||
     ! chown "$ORIGINAL_UID:$ORIGINAL_GID" "$restore_tmp" ||
     ! chmod 0600 "$restore_tmp" ||
     ! mv -f -- "$restore_tmp" "$GENERATED"; then
    rm -f -- "$restore_tmp"
    echo "FATAL: atomic restoration of the previous NAS allowlist failed." >&2
    return 1
  fi
}

on_exit() {
  local status=$?
  local recovery_ok=1
  trap - EXIT

  if [[ "$candidate_installed" == 1 && "$committed" != 1 ]]; then
    echo "Candidate was not committed; restoring the previous NAS allowlist." >&2

    if restore_previous; then
      if [[ "$restart_started" == 1 ]]; then
        echo "Restarting FreeRADIUS with the restored allowlist..." >&2
        if ! dc restart freeradius || ! wait_for_radius_ready; then
          echo "FATAL: rollback restart/readiness failed. Preserve backup: $ROLLBACK_FILE" >&2
          recovery_ok=0
        fi
      fi
    else
      echo "FATAL: rollback restoration failed. Preserve backup: $ROLLBACK_FILE" >&2
      recovery_ok=0
    fi

    if [[ "$recovery_ok" == 0 ]]; then
      echo "MANUAL RECOVERY REQUIRED. Rollback snapshot retained at: $ROLLBACK_FILE" >&2
    fi
  fi

  # Never delete the only recovery snapshot after a failed recovery.
  if [[ -n "$ROLLBACK_FILE" && -e "$ROLLBACK_FILE" ]] &&
     [[ "$committed" == 1 || "$candidate_installed" == 0 || "$recovery_ok" == 1 ]]; then
    rm -f -- "$ROLLBACK_FILE"
  fi

  exit "$status"
}
trap on_exit EXIT

# The trap is active before mktemp, chmod, or cp can fail. A partial snapshot
# is removed on exit; no candidate has been installed at this point.
ROLLBACK_FILE="$(mktemp /tmp/mwc-radius-clients.XXXXXX)"
chmod 0600 "$ROLLBACK_FILE"
cp -- "$GENERATED" "$ROLLBACK_FILE"
chmod 0600 "$ROLLBACK_FILE"

# Set before invoking the renderer: it may replace the file and then fail.
candidate_installed=1
echo "Rendering ONLINE NAS records into the protected runtime allowlist..."
dc run --rm --no-deps radius-client-render

if [[ ! -s "$GENERATED" ]]; then
  echo "Renderer did not produce the candidate client file." >&2
  exit 1
fi

# The renderer may run under a different container UID. Restore the
# established host ownership and permissions before validating the candidate.
chown "$ORIGINAL_UID:$ORIGINAL_GID" "$GENERATED"
chmod 0600 "$GENERATED"

echo "Validating candidate FreeRADIUS configuration without interrupting live traffic..."
dc exec -T freeradius sh -ec '
  set -eu
  runtime="$(mktemp -d /tmp/mwc-raddb-check.XXXXXX)"
  trap '\''rm -rf "$runtime"'\'' EXIT
  cp -a /etc/raddb/. "$runtime/"
  printf "%s" "$RADIUS_REST_SECRET" | grep -Eq "^[0-9a-fA-F]{48}$"
  sed -i "s|__RADIUS_REST_SECRET__|$RADIUS_REST_SECRET|g" "$runtime/sites-enabled/heedfx"
  if grep -Eq "__RADIUS_REST_SECRET__|__NAS_RADIUS_SECRET__" "$runtime/sites-enabled/heedfx" "$runtime/clients.generated.conf"; then
    echo "Unresolved FreeRADIUS secret placeholder" >&2
    exit 1
  fi
  freeradius -C -d "$runtime"
'

echo "Candidate validated. Restarting FreeRADIUS to load the new NAS allowlist..."
restart_started=1
dc restart freeradius

if ! wait_for_radius_ready; then
  exit 1
fi

committed=1
echo "NAS RADIUS client reconciliation completed. FreeRADIUS daemon process is running with the validated allowlist."
