#!/bin/sh
set -eu

: "${SEAWEEDFS_S3_ACCESS_KEY:?SEAWEEDFS_S3_ACCESS_KEY is required}"
: "${SEAWEEDFS_S3_SECRET_KEY:?SEAWEEDFS_S3_SECRET_KEY is required}"
: "${SEAWEEDFS_S3_BUCKET:?SEAWEEDFS_S3_BUCKET is required}"
: "${WEED_ADMIN_PASSWORD:?WEED_ADMIN_PASSWORD is required}"

# The S3 application identity is limited to this bucket. Bucket bootstrap is
# performed through the local filer shell, not through an S3 Admin credential.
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

mkdir -p /run/seaweedfs
sed \
  -e "s/__SEAWEEDFS_S3_ACCESS_KEY__/$SEAWEEDFS_S3_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_SECRET_KEY__/$SEAWEEDFS_S3_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_BUCKET__/$SEAWEEDFS_S3_BUCKET/g" \
  /etc/seaweedfs/s3.config.json.template > /run/seaweedfs/s3.config.json
chmod 600 /run/seaweedfs/s3.config.json

weed mini -dir=/data -admin.port=12646 -webdav=false -s3.config=/run/seaweedfs/s3.config.json &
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

# Provision the bucket through the private filer shell, not the application's
# S3 credentials. Check the filer path first: s3.bucket.create is not safe to
# repeat because it can replace existing bucket metadata.
bucket_probe() {
  local response status
  response="$(wget -S -O /dev/null "http://127.0.0.1:8888/buckets/$SEAWEEDFS_S3_BUCKET/" 2>&1 || true)"
  status="$(printf '%s\n' "$response" | sed -n 's/.*HTTP\/[0-9.]* \([0-9][0-9][0-9]\).*/\1/p' | tail -n 1)"
  printf '%s' "$status"
}
BUCKET_STATUS="$(bucket_probe)"
case "$BUCKET_STATUS" in
  200)
    echo "SeaweedFS bucket already exists: $SEAWEEDFS_S3_BUCKET"
    ;;
  404)
    if ! printf 's3.bucket.create -name %s\n' "$SEAWEEDFS_S3_BUCKET" |
      weed shell -master=127.0.0.1:9333 -filer=127.0.0.1:8888; then
      echo "SeaweedFS bucket creation failed" >&2
      exit 1
    fi
    BUCKET_STATUS="$(bucket_probe)"
    [ "$BUCKET_STATUS" = "200" ] || {
      echo "SeaweedFS bucket creation could not be verified (HTTP $BUCKET_STATUS)" >&2
      exit 1
    }
    ;;
  *)
    echo "Could not determine SeaweedFS bucket state (HTTP $BUCKET_STATUS)" >&2
    exit 1
    ;;
esac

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
