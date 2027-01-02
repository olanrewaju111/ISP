#!/usr/bin/env bash
set -Eeuo pipefail

SOURCE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_SCRIPT="$SOURCE_ROOT/scripts/maintenance/reconcile-freeradius-clients.sh"

if [[ ! -f "$SOURCE_SCRIPT" ]]; then
  echo "Cannot find reconciliation script." >&2
  exit 2
fi

BASE_PATH="$PATH"
TEST_ROOT="$(mktemp -d)"
chmod 0755 "$TEST_ROOT"
trap 'rm -rf "$TEST_ROOT"' EXIT

PASS=0
FAIL=0

pass() {
  echo "PASS: $1"
  PASS=$((PASS + 1))
}

fail() {
  echo "FAIL: $1" >&2
  FAIL=$((FAIL + 1))
}

setup_case() {
  CASE_ROOT="$TEST_ROOT/$1"
  mkdir -p "$CASE_ROOT/scripts/maintenance"
  mkdir -p "$CASE_ROOT/radius"
  mkdir -p "$CASE_ROOT/bin"
  mkdir -p "$CASE_ROOT/tmp"

  cp "$SOURCE_SCRIPT" "$CASE_ROOT/scripts/maintenance/reconcile-freeradius-clients.sh"
  chmod 0755 "$CASE_ROOT/scripts/maintenance/reconcile-freeradius-clients.sh"

  : > "$CASE_ROOT/compose.yml"
  printf 'TEST_ENV=value\n' > "$CASE_ROOT/.env"
  chmod 0644 "$CASE_ROOT/.env"
  printf 'ORIGINAL-ALLOWLIST\n' > "$CASE_ROOT/radius/clients.generated.conf"
  chmod 0600 "$CASE_ROOT/radius/clients.generated.conf"
  ORIGINAL_META="$(stat -c '%u:%g' "$CASE_ROOT/radius/clients.generated.conf")"

  export MOCK_GENERATED="$CASE_ROOT/radius/clients.generated.conf"
  export MOCK_LOG="$CASE_ROOT/docker.log"
  export MOCK_RESTART_COUNT="$CASE_ROOT/restart-count"
  export MOCK_SNAPSHOT_PATH="$CASE_ROOT/snapshot-path"
  export MOCK_SCENARIO="$2"
  export MWC_COMPOSE_FILE="$CASE_ROOT/compose.yml"
  export MWC_ENV_FILE="$CASE_ROOT/.env"
  export MWC_RADIUS_CONFIG_DIR="$CASE_ROOT/radius"
  export MWC_RADIUS_LOCK_FILE="$CASE_ROOT/tmp/mwc-radius-clients.lock"
  export TMPDIR="$CASE_ROOT/tmp"

  : > "$MOCK_LOG"
  echo 0 > "$MOCK_RESTART_COUNT"

  cat > "$CASE_ROOT/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -u
printf '%s\n' "$*" >> "$MOCK_LOG"

[[ "${1:-}" == "compose" ]] || exit 90
shift

while [[ "${1:-}" == "--env-file" || "${1:-}" == "-f" ]]; do
  flag="$1"
  value="${2:-}"
  [[ -n "$value" ]] || exit 92
  if [[ "$flag" == "--env-file" ]]; then
    [[ "$value" == "$MWC_ENV_FILE" ]] || exit 93
    [[ -r "$value" ]] || exit 94
  fi
  shift 2
done

command="${1:-}"
shift || true

case "$command" in
  config)
    if [[ "$MOCK_SCENARIO" == "missing_renderer_service" ]]; then
      echo freeradius
    else
      printf 'radius-client-render\nfreeradius\n'
    fi
    exit 0
    ;;

  ps)
    if [[ "$MOCK_SCENARIO" == "postgres_unavailable" ]]; then
      echo freeradius
    else
      printf 'freeradius\npostgres\n'
    fi
    exit 0
    ;;

  run)
    [[ "$*" == *"--no-deps"* ]] || {
      echo "Renderer must run with --no-deps" >&2
      exit 95
    }
    printf 'CANDIDATE-ALLOWLIST\n' > "$MOCK_GENERATED"
    chmod 0600 "$MOCK_GENERATED"
    if [[ "$MOCK_SCENARIO" == "renderer_fail" ||
          "$MOCK_SCENARIO" == "restore_fail" ]]; then
      exit 41
    fi
    exit 0
    ;;

  exec)
    joined="$*"

    if [[ "$joined" == *"pg_isready"* ]]; then
      [[ "$MOCK_SCENARIO" == "postgres_not_ready" ]] && exit 45
      exit 0
    fi

    if [[ "$joined" == *"/proc/net/udp"* ]]; then
      [[ "$MOCK_SCENARIO" == "readiness_fail" ]] && exit 44
      exit 0
    fi

    if [[ "$joined" == *"freeradius -C"* ]]; then
      if [[ "$MOCK_SCENARIO" == "validation_fail" ]]; then
        exit 42
      fi
      exit 0
    fi

    if [[ "$joined" == *"/proc/1/cmdline"* ]]; then
      exit 0
    fi

    exit 0
    ;;

  restart)
    count="$(cat "$MOCK_RESTART_COUNT")"
    count=$((count + 1))
    echo "$count" > "$MOCK_RESTART_COUNT"

    if [[ "$MOCK_SCENARIO" == "restart_fail" && "$count" == 1 ]] ||
       [[ "$MOCK_SCENARIO" == "recovery_restart_fail" ]]; then
      exit 43
    fi
    exit 0
    ;;

  *)
    echo "Unexpected mocked Docker command: $command $*" >&2
    exit 91
    ;;
esac
MOCK

  if [[ "$MOCK_SCENARIO" == "readiness_fail" ]]; then
    cat > "$CASE_ROOT/bin/sleep" <<'MOCK'
#!/usr/bin/env bash
exit 0
MOCK
    chmod 0755 "$CASE_ROOT/bin/sleep"
  fi

  cat > "$CASE_ROOT/bin/mv" <<'MOCK'
#!/usr/bin/env bash
if [[ "${MOCK_SCENARIO:-}" == "restore_fail" ]]; then
  last="${@: -1}"
  if [[ "$last" == "$MOCK_GENERATED" ]]; then
    exit 55
  fi
fi
exec /bin/mv "$@"
MOCK

  cat > "$CASE_ROOT/bin/mktemp" <<'MOCK'
#!/usr/bin/env bash
if [[ "${MOCK_SCENARIO:-}" == "snapshot_mktemp_fail" &&
      "${1:-}" == "/tmp/mwc-radius-clients.XXXXXX" ]]; then
  exit 57
fi
exec /usr/bin/mktemp "$@"
MOCK

  cat > "$CASE_ROOT/bin/cp" <<'MOCK'
#!/usr/bin/env bash
dest="${@: -1}"
if [[ "${MOCK_SCENARIO:-}" == "snapshot_copy_fail" ]]; then
  case "$dest" in
    /tmp/mwc-radius-clients.*)
      printf '%s\n' "$dest" > "$MOCK_SNAPSHOT_PATH"
      printf 'PARTIAL-SNAPSHOT\n' > "$dest"
      exit 56
      ;;
  esac
fi
exec /bin/cp "$@"
MOCK

  chmod 0755 "$CASE_ROOT/bin/docker" "$CASE_ROOT/bin/mv" \
    "$CASE_ROOT/bin/mktemp" "$CASE_ROOT/bin/cp"
  export PATH="$CASE_ROOT/bin:$BASE_PATH"
}

run_script() {
  local script="$CASE_ROOT/scripts/maintenance/reconcile-freeradius-clients.sh"
  local rc=0
  local -a command
  if (( EUID == 0 )); then
    command=(env)
  elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    command=(sudo -n env)
  else
    echo "Test harness requires root execution (directly or via passwordless sudo)." >&2
    return 77
  fi
  output="$("${command[@]}" \
    MOCK_GENERATED="$MOCK_GENERATED" \
    MOCK_LOG="$MOCK_LOG" \
    MOCK_RESTART_COUNT="$MOCK_RESTART_COUNT" \
    MOCK_SNAPSHOT_PATH="$MOCK_SNAPSHOT_PATH" \
    MOCK_SCENARIO="$MOCK_SCENARIO" \
    MWC_COMPOSE_FILE="$MWC_COMPOSE_FILE" \
    MWC_ENV_FILE="$MWC_ENV_FILE" \
    MWC_RADIUS_CONFIG_DIR="$MWC_RADIUS_CONFIG_DIR" \
    MWC_RADIUS_LOCK_FILE="$MWC_RADIUS_LOCK_FILE" \
    TMPDIR="$TMPDIR" \
    PATH="$PATH" \
    bash "$script" 2>&1)" || rc=$?
  return "$rc"
}

assert_original_restored() {
  [[ "$(cat "$MOCK_GENERATED")" == "ORIGINAL-ALLOWLIST" ]] &&
  [[ "$(stat -c '%u:%g' "$MOCK_GENERATED")" == "$ORIGINAL_META" ]] &&
  [[ "$(stat -c '%a' "$MOCK_GENERATED")" == "600" ]]
}

assert_only_database_preflight() {
  [[ "$(grep -c ' exec ' "$MOCK_LOG" || true)" == "1" ]] &&
  grep -q 'exec -T postgres pg_isready -q' "$MOCK_LOG" &&
  ! grep -Eq '(^|[[:space:]])(run|restart)([[:space:]]|$)' "$MOCK_LOG"
}

echo "=== FreeRADIUS reconciliation regression tests ==="

# Root-only guard: run as the original CI identity even though the suite is
# elevated for filesystem ownership and rollback assertions.
setup_case nonroot_guard success
if (( EUID == 0 )); then
  unprivileged_user="${SUDO_USER:-}"
  if [[ -z "$unprivileged_user" && -n "${SUDO_UID:-}" ]]; then
    unprivileged_user="$(getent passwd "$SUDO_UID" | cut -d: -f1)"
  fi
  if [[ -z "$unprivileged_user" ]] || ! id "$unprivileged_user" >/dev/null 2>&1; then
    fail "cannot identify original unprivileged CI identity for root-guard proof"
  else
    script="$CASE_ROOT/scripts/maintenance/reconcile-freeradius-clients.sh"
    rc=0
    output="$(runuser -u "$unprivileged_user" -- env \
        MWC_COMPOSE_FILE="$MWC_COMPOSE_FILE" \
        MWC_ENV_FILE="$MWC_ENV_FILE" \
        MWC_RADIUS_CONFIG_DIR="$MWC_RADIUS_CONFIG_DIR" \
        MWC_RADIUS_LOCK_FILE="$MWC_RADIUS_LOCK_FILE" \
        TMPDIR="$TMPDIR" PATH="$PATH" \
        bash "$script" 2>&1)" || rc=$?
    if [[ "$rc" == 2 ]] &&
       grep -q "must run as root" <<< "$output" &&
       [[ ! -s "$MOCK_LOG" ]]; then
      pass "non-root invocation rejected before Docker"
    else
      fail "non-root guard failed (rc=$rc): $output"
    fi
  fi
else
  fail "proof suite must run as root to validate ownership and rollback paths"
fi

# Explicit Compose environment file is mandatory.
setup_case missing_env success
rm -f "$MWC_ENV_FILE"
if run_script; then
  fail "missing Compose environment file unexpectedly succeeded"
elif grep -q "environment file is missing or unreadable" <<< "$output" &&
     [[ ! -s "$MOCK_LOG" ]]; then
  pass "missing .env rejected before Docker invocation"
else
  fail "missing .env handling incorrect: $output"
fi

# A wrong Compose file must fail before any renderer or daemon operation.
setup_case wrong_compose missing_renderer_service
if run_script; then
  fail "Compose file without renderer unexpectedly accepted"
elif grep -q "no radius-client-render service" <<< "$output" &&
     grep -q "config --services" "$MOCK_LOG" &&
     ! grep -Eq '(^|[[:space:]])(ps|run|exec|restart)([[:space:]]|$)' "$MOCK_LOG"; then
  pass "Compose service mismatch rejected after read-only config inspection"
else
  fail "Compose service mismatch handling incorrect: $output"
fi

# Reconciliation must not start PostgreSQL or migrations as implicit dependencies.
setup_case postgres_unavailable postgres_unavailable
if run_script; then
  fail "PostgreSQL-unavailable reconciliation unexpectedly succeeded"
elif grep -q "PostgreSQL must already be running" <<< "$output" &&
     ! grep -Eq '(^|[[:space:]])(run|exec|restart)([[:space:]]|$)' "$MOCK_LOG"; then
  pass "missing PostgreSQL rejected before renderer, dependency startup, or snapshot"
else
  fail "PostgreSQL-unavailable handling incorrect: $output"
fi

setup_case postgres_not_ready postgres_not_ready
if run_script; then
  fail "PostgreSQL-not-ready reconciliation unexpectedly succeeded"
elif grep -q "PostgreSQL is not accepting connections" <<< "$output" &&
     grep -q "pg_isready" "$MOCK_LOG" &&
     ! grep -Eq '(^|[[:space:]])(run|restart)([[:space:]]|$)' "$MOCK_LOG"; then
  pass "unready PostgreSQL rejected before renderer or restart"
else
  fail "PostgreSQL readiness handling incorrect: $output"
fi

# Snapshot creation failure must not reach the renderer or alter the original.
setup_case snapshot_mktemp_failure snapshot_mktemp_fail
if run_script; then
  fail "snapshot mktemp failure unexpectedly succeeded"
elif assert_original_restored && assert_only_database_preflight; then
  pass "snapshot mktemp failure preserves original and stops before renderer"
else
  fail "snapshot mktemp failure handling incorrect: $output"
fi

# A failed snapshot copy must remove the partial snapshot through EXIT cleanup.
setup_case snapshot_copy_failure snapshot_copy_fail
if run_script; then
  fail "snapshot copy failure unexpectedly succeeded"
else
  snapshot_path="$(cat "$MOCK_SNAPSHOT_PATH" 2>/dev/null || true)"
  if assert_original_restored &&
     [[ -n "$snapshot_path" && ! -e "$snapshot_path" ]] &&
     assert_only_database_preflight; then
    pass "partial snapshot copy is cleaned and original remains unchanged"
  else
    printf 'DEBUG: snapshot_path=<%s> exists=%s\n' \
      "$snapshot_path" "$([[ -e "$snapshot_path" ]] && echo yes || echo no)"
    fail "snapshot copy failure handling incorrect: $output"
  fi
fi

# 1. Successful reconciliation.
setup_case success success
if run_script; then
  if [[ "$(cat "$MOCK_GENERATED")" == "CANDIDATE-ALLOWLIST" ]] &&
     [[ "$(cat "$MOCK_RESTART_COUNT")" == "1" ]] &&
     [[ ! -s "$MOCK_GENERATED.bak" ]]; then
    pass "successful reconciliation commits candidate"
  else
    fail "successful reconciliation state incorrect"
  fi
else
  fail "successful reconciliation unexpectedly failed: $output"
fi

# Successful replacement must preserve the original file's ownership and mode.
setup_case ownership_success success
if chown 65534:65534 "$MOCK_GENERATED" 2>/dev/null; then
  chmod 0640 "$MOCK_GENERATED"
  ORIGINAL_META="$(stat -c '%u:%g' "$MOCK_GENERATED")"
  if run_script; then
    if [[ "$(cat "$MOCK_GENERATED")" == "CANDIDATE-ALLOWLIST" ]] &&
       [[ "$(stat -c '%u:%g' "$MOCK_GENERATED")" == "$ORIGINAL_META" ]] &&
       [[ "$(stat -c '%a' "$MOCK_GENERATED")" == "600" ]]; then
      pass "successful replacement preserves UID/GID and enforces mode 0600"
    else
      fail "successful replacement did not preserve UID/GID and mode 0600"
    fi
  else
    fail "ownership-preservation success case failed: $output"
  fi
else
  echo "SKIP: runner lacks chown capability; alternate-owner replacement proof unavailable"
  if run_script && [[ "$(stat -c '%a' "$MOCK_GENERATED")" == "600" ]]; then
    pass "replacement enforces mode 0600 (ownership mutation unavailable)"
  else
    fail "replacement permission proof failed: $output"
  fi
fi

# Rollback must preserve the original file's ownership and mode.
setup_case ownership_rollback renderer_fail
if chown 65534:65534 "$MOCK_GENERATED" 2>/dev/null; then
  chmod 0640 "$MOCK_GENERATED"
  ORIGINAL_META="$(stat -c '%u:%g' "$MOCK_GENERATED")"
  if run_script; then
    fail "ownership rollback case unexpectedly succeeded"
  elif assert_original_restored; then
    pass "rollback preserves original UID/GID and contents with mode 0600"
  else
    fail "rollback did not preserve original UID/GID and mode 0600: $output"
  fi
else
  echo "SKIP: runner lacks chown capability; alternate-owner rollback proof unavailable"
  if run_script; then
    fail "rollback case unexpectedly succeeded"
  elif assert_original_restored; then
    pass "rollback restores original contents and enforces mode 0600"
  else
    fail "rollback permission proof failed: $output"
  fi
fi

# 2. Renderer fails after writing a candidate.
setup_case renderer_failure renderer_fail
if run_script; then
  fail "renderer failure unexpectedly succeeded"
elif assert_original_restored; then
  pass "renderer failure restores original allowlist and mode"
else
  fail "renderer failure did not restore original allowlist: $output"
fi

# 3. FreeRADIUS configuration validation fails.
setup_case validation_failure validation_fail
if run_script; then
  fail "validation failure unexpectedly succeeded"
elif assert_original_restored; then
  pass "configuration validation failure restores original allowlist"
else
  fail "validation failure did not restore original allowlist: $output"
fi

# 4. Initial restart fails; rollback restart succeeds.
setup_case restart_failure restart_fail
if run_script; then
  fail "restart failure unexpectedly succeeded"
elif assert_original_restored &&
     [[ "$(cat "$MOCK_RESTART_COUNT")" == "2" ]]; then
  pass "restart failure restores original and attempts recovery restart"
else
  fail "restart failure recovery incorrect: $output"
fi

# A running process with missing RADIUS sockets is not ready. Roll back,
# retry readiness on the restored configuration, and retain the snapshot if
# the daemon still cannot prove both required listeners.
setup_case readiness_failure readiness_fail
if run_script; then
  fail "missing RADIUS UDP listeners unexpectedly accepted as ready"
else
  snapshot="$(printf '%s\n' "$output" |
    sed -n 's/.*Rollback snapshot retained at: //p' | tail -n 1)"
  if assert_original_restored &&
     [[ "$(cat "$MOCK_RESTART_COUNT")" == "2" ]] &&
     [[ -n "$snapshot" && -s "$snapshot" ]] &&
     grep -q 'ORIGINAL-ALLOWLIST' "$snapshot" &&
     grep -q 'UDP 1812/1813 listener check failed' <<< "$output"; then
    pass "missing UDP listeners trigger rollback and preserve recovery snapshot"
    rm -f -- "$snapshot"
  else
    fail "RADIUS listener readiness failure did not fail closed: $output"
  fi
fi

# 5. Recovery restart fails; the rollback snapshot must remain.
setup_case recovery_restart_failure recovery_restart_fail
if run_script; then
  fail "recovery restart failure unexpectedly succeeded"
else
  snapshot="$(printf '%s\n' "$output" |
    awk -F 'Rollback snapshot retained at: ' 'NF > 1 {print $2}' |
    tail -n 1)"
  restart_count="$(cat "$MOCK_RESTART_COUNT")"

  original_ok=0
  snapshot_exists=0
  snapshot_content_ok=0

  if assert_original_restored; then
    original_ok=1
  fi

  if [[ -n "$snapshot" && -s "$snapshot" ]]; then
    snapshot_exists=1
    if grep -q 'ORIGINAL-ALLOWLIST' "$snapshot"; then
      snapshot_content_ok=1
    fi
  fi

  if [[ "$restart_count" == "2" &&
        "$original_ok" == "1" &&
        "$snapshot_exists" == "1" &&
        "$snapshot_content_ok" == "1" ]]; then
    pass "failed recovery restart retains snapshot and restores original file"
    rm -f -- "$snapshot"
  else
    printf 'DEBUG: restart_count=%s original_ok=%s snapshot=<%s> exists=%s content_ok=%s\n' \
      "$restart_count" "$original_ok" "$snapshot" "$snapshot_exists" "$snapshot_content_ok"
    fail "recovery restart failure handling incorrect: $output"
  fi
fi

# 6. Rollback atomic rename fails; snapshot must remain.
setup_case rollback_failure restore_fail
if run_script; then
  fail "rollback restoration failure unexpectedly succeeded"
else
  snapshot="$(printf '%s\n' "$output" |
    sed -n 's/.*snapshot retained at: //p' | tail -n 1)"
  if [[ -n "$snapshot" && -s "$snapshot" ]] &&
     grep -q 'ORIGINAL-ALLOWLIST' "$snapshot"; then
    pass "failed rollback retains original snapshot"
    rm -f -- "$snapshot"
  else
    fail "failed rollback did not retain a usable snapshot: $output"
  fi
fi

# 6. Symlink generated file is rejected before Docker invocation.
setup_case symlink symlink
mv "$MOCK_GENERATED" "$MOCK_GENERATED.target"
ln -s "$MOCK_GENERATED.target" "$MOCK_GENERATED"
if run_script; then
  fail "symlink generated file unexpectedly accepted"
elif grep -q "config --services" "$MOCK_LOG" && \
     ! grep -Eq ' (ps|run|exec|restart)( |$)' "$MOCK_LOG"; then
  pass "symlink generated file rejected before renderer or daemon operations"
else
  fail "renderer or daemon operation occurred despite symlink generated file"
fi

# 7. A directory cannot be used as the generated client file.
setup_case non_regular non_regular
rm -f "$MOCK_GENERATED"
mkdir "$MOCK_GENERATED"
if run_script; then
  fail "directory generated file unexpectedly accepted"
elif grep -q "config --services" "$MOCK_LOG" && \
     ! grep -Eq ' (ps|run|exec|restart)( |$)' "$MOCK_LOG"; then
  pass "non-regular generated file rejected before renderer or daemon operations"
else
  fail "renderer or daemon operation occurred despite non-regular generated file"
fi

# A root-owned but group/world-writable lock directory is unsafe.
setup_case lock_directory_permissions success
chmod 0777 "$CASE_ROOT/tmp"
if run_script; then
  fail "world-writable lock directory unexpectedly accepted"
elif grep -q "lock directory must be root-owned and not group/world writable" <<< "$output" &&
     [[ ! -s "$MOCK_LOG" ]]; then
  pass "unsafe lock directory rejected before Docker invocation"
else
  fail "unsafe lock directory handling incorrect: $output"
fi

# A pre-created symlink lock must be rejected without touching its target.
setup_case lock_symlink success
printf '%s\n' 'DO-NOT-TRUNCATE' > "$CASE_ROOT/lock-target"
ln -s "$CASE_ROOT/lock-target" "$MWC_RADIUS_LOCK_FILE"
if run_script; then
  fail "symlink lock path unexpectedly accepted"
elif grep -q "lock path must be a regular, non-symlink file" <<< "$output" &&
     [[ "$(cat "$CASE_ROOT/lock-target")" == "DO-NOT-TRUNCATE" ]] &&
     ! grep -Eq '(^|[[:space:]])(ps|run|exec|restart)([[:space:]]|$)' "$MOCK_LOG"; then
  pass "symlink lock rejected without modifying target or invoking daemon"
else
  fail "symlink lock handling incorrect: $output"
fi

# 8. Concurrent invocation is rejected by flock.
setup_case concurrent success
flock -n "$MWC_RADIUS_LOCK_FILE" sleep 5 &
holder=$!
sleep 0.2

if run_script; then
  fail "concurrent reconciliation unexpectedly succeeded"
elif ! grep -q 'Another RADIUS client reconciliation' <<< "$output"; then
  fail "concurrent invocation failed for an unexpected reason: $output"
else
  pass "concurrent reconciliation rejected by lock"
fi

wait "$holder" || true

echo
echo "Results: $PASS passed, $FAIL failed."

if [[ "$FAIL" -ne 0 ]]; then
  exit 1
fi
