#!/bin/bash
# Build the ZCode Sites deploy stage for the Heedfx ISP platform.
# Usage: bash scripts/dev/build-zcode-stage.sh
#
# Steps:
#   1. Fresh .zcode-site/stage from the standalone build output
#   2. Copy the seeded SQLite database into the stage
#   3. Dereference symlinked directories (the packer's visited-set skips a
#      symlink target it has already packed under another path — e.g. the
#      Turbopack external stub .next/node_modules/@prisma/client-<hash> is a
#      symlink to node_modules/@prisma/client, which would otherwise be
#      dropped from the package and break Prisma in the cloud)
#   4. Write start.sh (standalone server on 0.0.0.0:$PORT with SQLite in $DATA_DIR)
#   5. Guard: no .env files in the stage
set -euo pipefail
cd "$(dirname "$0")/../.."   # project root

echo "==> staging from .next/standalone"
rm -rf .zcode-site/stage
mkdir -p .zcode-site/stage
cp -a .next/standalone/. .zcode-site/stage/

echo "==> database"
mkdir -p .zcode-site/stage/db
cp db/custom.db .zcode-site/stage/db/custom.db

echo "==> dereferencing symlinked dirs"
# Any symlink in the stage is replaced by a real copy of its target, so the
# package contains real files at every path Node's resolver can reach.
while IFS= read -r -d '' link; do
  target="$(readlink -f "$link")"
  if [ -d "$target" ]; then
    rm "$link"
    cp -aL "$target" "$link"
    echo "    deref dir: $link"
  elif [ -f "$target" ]; then
    rm "$link"
    cp -aL "$target" "$link"
    echo "    deref file: $link"
  else
    echo "    !! broken symlink left in place: $link"
  fi
done < <(find .zcode-site/stage -type l -print0)

echo "==> start.sh"
cat > .zcode-site/stage/start.sh << 'EOF'
#!/bin/bash
# Heedfx ISP platform — ZCode Sites start script
# Runs the Next.js standalone server on 0.0.0.0:$PORT with a SQLite database
# placed in the persistent data dir.
set -euo pipefail
cd "$(dirname "$0")"

export NODE_ENV=production
export PORT="${PORT:-3000}"
export HOSTNAME=0.0.0.0

# SQLite database: copy the packaged seeded database into the data dir on first boot
DATA="${DATA_DIR:-/data}"
mkdir -p "$DATA" 2>/dev/null || true
if [ ! -f "$DATA/custom.db" ]; then
  cp db/custom.db "$DATA/custom.db"
fi
export DATABASE_URL="file:$DATA/custom.db"

# Ad creative uploads are written into public/uploads/ads (best effort:
# if the app dir is read-only, the shipped demo banners still serve and the
# upload endpoint reports the failure honestly).

exec node server.js
EOF
chmod +x .zcode-site/stage/start.sh

echo "==> env guard"
ENV_HITS="$(find .zcode-site/stage -name '.env*' -not -name '*.example' -not -name '*.sample' -print)"
if [ -n "$ENV_HITS" ]; then
  echo "    removing: $ENV_HITS"
  find .zcode-site/stage -name '.env*' -not -name '*.example' -not -name '*.sample' -delete
fi

echo "==> done: $(find .zcode-site/stage -type f | wc -l) files, $(du -sh .zcode-site/stage | cut -f1)"
