#!/bin/sh
set -eu

: "${SEAWEEDFS_S3_ACCESS_KEY:?SEAWEEDFS_S3_ACCESS_KEY is required}"
: "${SEAWEEDFS_S3_SECRET_KEY:?SEAWEEDFS_S3_SECRET_KEY is required}"
: "${SEAWEEDFS_S3_BUCKET:?SEAWEEDFS_S3_BUCKET is required}"
: "${WEED_ADMIN_PASSWORD:?WEED_ADMIN_PASSWORD is required}"
: "${WEED_JWT_FILER_SIGNING_KEY:?WEED_JWT_FILER_SIGNING_KEY is required}"

# The runtime identity can only read/write/list objects in the advertising
# bucket. The trusted startup control plane provisions that bucket when absent;
# S3 auto-create is disabled so the app cannot create arbitrary buckets.
printf '%s' "$SEAWEEDFS_S3_ACCESS_KEY" | grep -Eq '^[0-9a-fA-F]{40}$' || {
  echo "SEAWEEDFS_S3_ACCESS_KEY must be 40 hexadecimal characters" >&2
  exit 1
}
printf '%s' "$SEAWEEDFS_S3_SECRET_KEY" | grep -Eq '^[0-9a-fA-F]{64}$' || {
  echo "SEAWEEDFS_S3_SECRET_KEY must be 64 hexadecimal characters" >&2
  exit 1
}
printf '%s' "$SEAWEEDFS_S3_BUCKET" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$' || {
  echo "SEAWEEDFS_S3_BUCKET is invalid" >&2
  exit 1
}
printf '%s' "$WEED_JWT_FILER_SIGNING_KEY" | grep -Eq '^[0-9a-fA-F]{64}$' || {
  echo "WEED_JWT_FILER_SIGNING_KEY must be 64 hexadecimal characters" >&2
  exit 1
}

mkdir -p /run/seaweedfs
sed \
  -e "s/__SEAWEEDFS_S3_ACCESS_KEY__/$SEAWEEDFS_S3_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_SECRET_KEY__/$SEAWEEDFS_S3_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_BUCKET__/$SEAWEEDFS_S3_BUCKET/g" \
  /etc/seaweedfs/s3.config.json.template > /run/seaweedfs/s3.config.json
chmod 600 /run/seaweedfs/s3.config.json

# Force every SeaweedFS component started by `weed mini` to load the same
# filer JWT key. Environment overrides are also supplied by Compose, but an
# explicit runtime security.toml makes the security boundary deterministic
# across bundled mini sub-processes and image versions.
cat > /run/seaweedfs/security.toml <<EOF
[jwt.filer_signing]
key = "$WEED_JWT_FILER_SIGNING_KEY"
EOF
chmod 600 /run/seaweedfs/security.toml
cd /run/seaweedfs

weed mini -dir=/data -admin.port=12646 -webdav=false -bucket="$SEAWEEDFS_S3_BUCKET" -s3.autoCreateBucket=false -s3.config=/run/seaweedfs/s3.config.json &
WEED_PID=$!
cleanup() {
  kill "$WEED_PID" 2>/dev/null || true
  wait "$WEED_PID" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

FILER_READY=0
for i in $(seq 1 60); do
  if ! kill -0 "$WEED_PID" 2>/dev/null; then
    wait "$WEED_PID"
    echo "SeaweedFS exited before the filer became ready" >&2
    exit 1
  fi
  if wget -q -O- http://127.0.0.1:8888/readyz >/dev/null 2>&1; then
    FILER_READY=1
    break
  fi
  sleep 1
done
[ "$FILER_READY" = "1" ] || {
  echo "SeaweedFS filer did not become ready" >&2
  exit 1
}

# `weed mini -bucket` prepares the filer bucket directory. S3 bucket
# registration is separate on this SeaweedFS release, so provision it through
# the trusted control plane only when absent, then verify the registered bucket.
# The application identity remains limited to bucket-scoped Read/Write/List.
read_buckets() {
  local output
  if ! output="$(printf 's3.bucket.list\n' | weed shell -master=127.0.0.1:9333 -filer=127.0.0.1:8888 2>&1)"; then
    printf '%s\n' "$output" >&2
    return 1
  fi
  if printf '%s\n' "$output" | grep -qi 'error:'; then
    printf '%s\n' "$output" >&2
    return 1
  fi
  printf '%s\n' "$output"
}
bucket_exists() {
  printf '%s\n' "$1" | awk -v bucket="$SEAWEEDFS_S3_BUCKET" '
    {
      for (i = 1; i <= NF; i++) {
        token = $i
        sub(/^[^[:alnum:]]+/, "", token)
        sub(/[^[:alnum:]._-]+$/, "", token)
        if (token == bucket) found = 1
      }
    }
    END { exit(found ? 0 : 1) }
  '
}
# Ensure the S3 bucket exists. `weed mini -bucket` prepares the filer
# bucket directory, but S3 bucket registration is a separate control-plane
# operation on this SeaweedFS release. Check first so restart is idempotent.
BUCKETS="$(read_buckets)" || {
  echo "SeaweedFS filer shell could not list buckets before provisioning" >&2
  exit 1
}
if ! bucket_exists "$BUCKETS"; then
  if CREATE_OUTPUT="$(printf 's3.bucket.create -name %s\n' "$SEAWEEDFS_S3_BUCKET" | weed shell -master=127.0.0.1:9333 -filer=127.0.0.1:8888 2>&1)"; then
    CREATE_STATUS=0
  else
    CREATE_STATUS=$?
  fi
  # A second startup may win the create race. Treat an error as success only
  # when an authoritative re-read proves the exact configured bucket exists.
  if [ "$CREATE_STATUS" -ne 0 ] || printf '%s\n' "$CREATE_OUTPUT" | grep -qi 'error:'; then
    BUCKETS="$(read_buckets)" || {
      printf '%s\n' "$CREATE_OUTPUT" >&2
      echo "SeaweedFS filer shell could not verify bucket after create attempt" >&2
      exit 1
    }
    if ! bucket_exists "$BUCKETS"; then
      printf '%s\n' "$CREATE_OUTPUT" >&2
      echo "SeaweedFS configured bucket could not be created" >&2
      exit 1
    fi
  fi
fi
BUCKET_READY=0
for i in $(seq 1 30); do
  BUCKETS="$(read_buckets)" || {
    echo "SeaweedFS filer shell could not verify bucket provisioning" >&2
    exit 1
  }
  if bucket_exists "$BUCKETS"; then
    BUCKET_READY=1
    echo "SeaweedFS bucket ready: $SEAWEEDFS_S3_BUCKET" >&2
    break
  fi
  sleep 1
done
[ "$BUCKET_READY" = "1" ] || {
  echo "SeaweedFS bucket $SEAWEEDFS_S3_BUCKET was not provisioned" >&2
  exit 1
}

S3_READY=0
for i in $(seq 1 60); do
  S3_STATUS="$(wget -S -O /dev/null http://127.0.0.1:8333/ 2>&1 |
    sed -n 's/.*HTTP\/[0-9.]* \([0-9][0-9][0-9]\).*/\1/p' | tail -n 1)"
  case "$S3_STATUS" in
    2??|3??|4??) S3_READY=1; break ;;
  esac
  sleep 1
done
[ "$S3_READY" = "1" ] || {
  echo "SeaweedFS S3 endpoint did not become ready" >&2
  exit 1
}

wait "$WEED_PID"
