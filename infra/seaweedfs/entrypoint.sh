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

# SeaweedFS mini provisions the configured bucket after its components are
# ready. The filer readiness endpoint alone can become healthy before this
# post-start bucket provisioning completes, so wait for the actual bucket path.
# Do not issue s3.bucket.create here: it is not idempotent and can replace
# bucket metadata on newer SeaweedFS releases.
BUCKET_READY=0
for i in $(seq 1 60); do
  if wget -q -O /dev/null "http://127.0.0.1:8888/buckets/$SEAWEEDFS_S3_BUCKET/"; then
    BUCKET_READY=1
    echo "SeaweedFS filer bucket ready: $SEAWEEDFS_S3_BUCKET" >&2
    break
  fi
  sleep 1
done
[ "$BUCKET_READY" = "1" ] || {
  echo "SeaweedFS mini did not provision filer bucket $SEAWEEDFS_S3_BUCKET" >&2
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
