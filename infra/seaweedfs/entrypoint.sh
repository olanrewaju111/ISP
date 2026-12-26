#!/bin/sh
set -eu

: "${SEAWEEDFS_S3_ACCESS_KEY:?SEAWEEDFS_S3_ACCESS_KEY is required}"
: "${SEAWEEDFS_S3_SECRET_KEY:?SEAWEEDFS_S3_SECRET_KEY is required}"
: "${SEAWEEDFS_S3_ADMIN_ACCESS_KEY:?SEAWEEDFS_S3_ADMIN_ACCESS_KEY is required}"
: "${SEAWEEDFS_S3_ADMIN_SECRET_KEY:?SEAWEEDFS_S3_ADMIN_SECRET_KEY is required}"
: "${SEAWEEDFS_S3_BUCKET:?SEAWEEDFS_S3_BUCKET is required}"
: "${WEED_ADMIN_PASSWORD:?WEED_ADMIN_PASSWORD is required}"

# Keep the application credential bucket-scoped. The separate bootstrap
# identity is held only by SeaweedFS and is used for initial bucket creation.
printf '%s' "$SEAWEEDFS_S3_ACCESS_KEY" | grep -Eq '^[0-9a-fA-F]{40}$' || {
  echo "SEAWEEDFS_S3_ACCESS_KEY must be 40 hexadecimal characters" >&2
  exit 1
}
printf '%s' "$SEAWEEDFS_S3_SECRET_KEY" | grep -Eq '^[0-9a-fA-F]{64}$' || {
  echo "SEAWEEDFS_S3_SECRET_KEY must be 64 hexadecimal characters" >&2
  exit 1
}
printf '%s' "$SEAWEEDFS_S3_ADMIN_ACCESS_KEY" | grep -Eq '^[0-9a-fA-F]{40}$' || {
  echo "SEAWEEDFS_S3_ADMIN_ACCESS_KEY must be 40 hexadecimal characters" >&2
  exit 1
}
printf '%s' "$SEAWEEDFS_S3_ADMIN_SECRET_KEY" | grep -Eq '^[0-9a-fA-F]{64}$' || {
  echo "SEAWEEDFS_S3_ADMIN_SECRET_KEY must be 64 hexadecimal characters" >&2
  exit 1
}
printf '%s' "$SEAWEEDFS_S3_BUCKET" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]
mkdir -p /run/seaweedfs
sed \
  -e "s/__SEAWEEDFS_S3_ACCESS_KEY__/$SEAWEEDFS_S3_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_SECRET_KEY__/$SEAWEEDFS_S3_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_ADMIN_ACCESS_KEY__/$SEAWEEDFS_S3_ADMIN_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_ADMIN_SECRET_KEY__/$SEAWEEDFS_S3_ADMIN_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_BUCKET__/$SEAWEEDFS_S3_BUCKET/g" \
  /etc/seaweedfs/s3.config.json.template > /run/seaweedfs/s3.config.json
chmod 600 /run/seaweedfs/s3.config.json

exec weed mini -dir=/data -admin.port=12646 -webdav=false -s3.config=/run/seaweedfs/s3.config.json
 || {
  echo "SEAWEEDFS_S3_BUCKET is invalid" >&2
  exit 1
}
[ "$SEAWEEDFS_S3_ACCESS_KEY" != "$SEAWEEDFS_S3_ADMIN_ACCESS_KEY" ] || {
  echo "SeaweedFS application and bootstrap access keys must be different" >&2
  exit 1
}
[ "$SEAWEEDFS_S3_SECRET_KEY" != "$SEAWEEDFS_S3_ADMIN_SECRET_KEY" ] || {
  echo "SeaweedFS application and bootstrap secrets must be different" >&2
  exit 1
}

mkdir -p /run/seaweedfs
sed \
  -e "s/__SEAWEEDFS_S3_ACCESS_KEY__/$SEAWEEDFS_S3_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_SECRET_KEY__/$SEAWEEDFS_S3_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_ADMIN_ACCESS_KEY__/$SEAWEEDFS_S3_ADMIN_ACCESS_KEY/g" \
  -e "s/__SEAWEEDFS_S3_ADMIN_SECRET_KEY__/$SEAWEEDFS_S3_ADMIN_SECRET_KEY/g" \
  -e "s/__SEAWEEDFS_S3_BUCKET__/$SEAWEEDFS_S3_BUCKET/g" \
  /etc/seaweedfs/s3.config.json.template > /run/seaweedfs/s3.config.json
chmod 600 /run/seaweedfs/s3.config.json

exec weed mini -dir=/data -admin.port=12646 -webdav=false -s3.config=/run/seaweedfs/s3.config.json
