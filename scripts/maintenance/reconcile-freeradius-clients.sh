#!/usr/bin/env bash
# Safely reconcile DB-managed ONLINE NAS clients into the running FreeRADIUS
# instance. Validate the candidate config before restarting the live daemon.
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

COMPOSE_FILE="${MWC_COMPOSE_FILE:-infra/production/docker-compose.yml}"
RADIUS_DIR="${MWC_RADIUS_CONFIG_DIR:-$ROOT_DIR/infra/freeradius/etc}"
GENERATED="$RADIUS_DIR/clients.generated.conf"

dc() {
  docker compose -f "$COMPOSE_FILE" "$@"
}

if [[ ! -f "$COMPOSE_FILE" ]]; then
  echo "Compose file not found: $COMPOSE_FILE" >&2
  exit 2
fi
if [[ ! -s "$GENERATED" ]]; then
  echo "No existing generated client file; use the documented first-start procedure instead." >&2
  exit 2
fi
if ! dc ps --status running --services | grep -qx 'freeradius'; then
  echo "FreeRADIUS must already be running; refusing an uncoordinated first start." >&2
  exit 2
fi

ROLLBACK_FILE="$(mktemp /tmp/mwc-radius-clients.XXXXXX)"
chmod 0600 "$ROLLBACK_FILE"
cp -- "$GENERATED" "$ROLLBACK_FILE"

candidate_installed=0
restart_started=0
committed=0

restore_previous() {
  if [[ ! -s "$ROLLBACK_FILE" ]]; then
    echo "FATAL: previous RADIUS client backup is missing; manual recovery required." >&2
    return 1
  fi
  cp -- "$ROLLBACK_FILE" "$GENERATED"
  chmod 0600 "$GENERATED"
}

on_exit() {
  local status=$?
  trap - EXIT
  if [[ "$candidate_installed" == 1 && "$committed" != 1 ]]; then
    echo "Candidate was not committed; restoring the previous NAS allowlist." >&2
    if restore_previous; then
      if [[ "$restart_started" == 1 ]]; then
        dc restart freeradius || echo "FATAL: FreeRADIUS rollback restart failed; inspect service immediately." >&2
      fi
    else
      echo "FATAL: could not restore previous NAS allowlist." >&2
    fi
  fi
  rm -f -- "$ROLLBACK_FILE"
  exit "$status"
}
trap on_exit EXIT

# Mark the candidate as uncommitted before invoking the renderer: if it fails
# after replacing the file, the EXIT handler still restores this exact snapshot.
candidate_installed=1
echo "Rendering ONLINE NAS records into the protected runtime allowlist..."
dc run --rm radius-client-render
[[ -s "$GENERATED" ]] || {
  echo "Renderer did not produce the candidate client file." >&2
  exit 1
}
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

ready=0
for _ in $(seq 1 30); do
  if dc ps --status running --services | grep -qx 'freeradius' &&
     dc exec -T freeradius sh -ec 'kill -0 1' >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  echo "FreeRADIUS did not return to running state after restart." >&2
  exit 1
fi

committed=1
echo "NAS RADIUS client reconciliation completed. FreeRADIUS is running with the validated allowlist."
