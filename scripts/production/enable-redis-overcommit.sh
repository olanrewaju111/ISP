#!/bin/sh
set -eu

# Redis RDB/AOF snapshots require vm.overcommit_memory=1 on the Docker host.
# Run this script as root on the host (inside the repo, not inside a container).

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash scripts/production/enable-redis-overcommit.sh" >&2
  exit 1
fi

printf 'vm.overcommit_memory = 1\n' > /etc/sysctl.d/99-redis-overcommit.conf
sysctl -w vm.overcommit_memory=1
sysctl --system >/dev/null

printf 'Redis VM overcommit is enabled. Restart Redis with: docker compose restart redis\n'
