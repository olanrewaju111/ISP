#!/bin/sh
set -eu

: "${SEAWEEDFS_S3_ACCESS_KEY:?SEAWEEDFS_S3_ACCESS_KEY is required}"
: "${SEAWEEDFS_S3_SECRET_KEY:?SEAWEEDFS_S3_SECRET_KEY is required}"
: "${SEAWEEDFS_S3_BUCKET:?SEAWEEDFS_S3_BUCKET is required}"
: "${WEED_ADMIN_PASSWORD:?WEED_ADMIN_PASSWORD is required}"
: "${WEED_JWT_FILER_SIGNING_KEY:?WEED_JWT_FILER_SIGNING_KEY is required}"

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
printf '%s' "$SEAWEEDFS_S3_BUCKET" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]
mkdir -p /run/seaweedfs
sed \
  -e "s/__SEAWEEDFS_S3_ACCESS_KEY__/$SEAWEEDFS_S3_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_SECRET_KEY__/$SEAWEEDFS_S3_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_BUCKET__/$SEAWEEDFS_S3_BUCKET/g" \
  /etc/seaweedfs/s3.config.json.template > /run/seaweedfs/s3.config.json
chmod 600 /run/seaweedfs/s3.config.json

weed mini -dir=/data -admin.port=12646 -webdav=false -bucket="$SEAWEEDFS_S3_BUCKET" -s3.config=/run/seaweedfs/s3.config.json &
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

# Provision the bucket locally with the SeaweedFS administrative shell.
# The application identity has no Admin permission and S3 auto-create remains
# disabled; this bootstrap runs inside the storage service before S3 is ready.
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
    $1 == bucket { found = 1 }
    END { exit(found ? 0 : 1) }
  '
}
BUCKETS="$(read_buckets)" || {
  echo "SeaweedFS filer shell could not list buckets" >&2
  exit 1
}
if ! bucket_exists "$BUCKETS"; then
  echo "Provisioning SeaweedFS bucket: $SEAWEEDFS_S3_BUCKET" >&2
  CREATE_OUTPUT="$(printf 's3.bucket.create -name %s\n' "$SEAWEEDFS_S3_BUCKET" | weed shell -master=127.0.0.1:9333 -filer=127.0.0.1:8888 2>&1 || true)"
  printf '%s\n' "$CREATE_OUTPUT" >&2
fi
BUCKET_READY=0
for i in $(seq 1 60); do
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
  echo "SeaweedFS bucket $SEAWEEDFS_S3_BUCKET is missing after provisioning" >&2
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
 || {
  echo "SEAWEEDFS_S3_BUCKET is invalid" >&2
  exit 1
}
printf '%s' "$WEED_JWT_FILER_SIGNING_KEY" | grep -Eq '^[0-9a-fA-F]{64}
mkdir -p /run/seaweedfs
sed \
  -e "s/__SEAWEEDFS_S3_ACCESS_KEY__/$SEAWEEDFS_S3_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_SECRET_KEY__/$SEAWEEDFS_S3_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_BUCKET__/$SEAWEEDFS_S3_BUCKET/g" \
  /etc/seaweedfs/s3.config.json.template > /run/seaweedfs/s3.config.json
chmod 600 /run/seaweedfs/s3.config.json

weed mini -dir=/data -admin.port=12646 -webdav=false -bucket="$SEAWEEDFS_S3_BUCKET" -s3.config=/run/seaweedfs/s3.config.json &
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

# `S3_BUCKET` and `-bucket` provision the configured bucket as part of
# `weed mini` startup. Wait for filer metadata to reflect that bucket instead
# of issuing a second create command (which can race startup and return
# AlreadyExists even though the bucket is healthy).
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
    $1 == bucket { found = 1 }
    END { exit(found ? 0 : 1) }
  '
}
BUCKET_READY=0
for i in $(seq 1 60); do
  BUCKETS="$(read_buckets)" || {
    echo "SeaweedFS filer shell could not list buckets" >&2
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
  echo "SeaweedFS bucket $SEAWEEDFS_S3_BUCKET was not provisioned by weed mini startup" >&2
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
 || {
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

weed mini -dir=/data -admin.port=12646 -webdav=false -bucket="$SEAWEEDFS_S3_BUCKET" -s3.config=/run/seaweedfs/s3.config.json &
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

# `S3_BUCKET` and `-bucket` provision the configured bucket as part of
# `weed mini` startup. Wait for filer metadata to reflect that bucket instead
# of issuing a second create command (which can race startup and return
# AlreadyExists even though the bucket is healthy).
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
    $1 == bucket { found = 1 }
    END { exit(found ? 0 : 1) }
  '
}
BUCKET_READY=0
for i in $(seq 1 60); do
  BUCKETS="$(read_buckets)" || {
    echo "SeaweedFS filer shell could not list buckets" >&2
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
  echo "SeaweedFS bucket $SEAWEEDFS_S3_BUCKET was not provisioned by weed mini startup" >&2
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
