#!/usr/bin/env bash
set -Eeuo pipefail

cd /opt/myworldconnect/ISP

ENV_FILE=".env"
CLIENT_FILE="infra/freeradius/etc/clients.conf"

[[ -f "$ENV_FILE" ]] || { echo "ERROR: .env not found"; exit 1; }
[[ -f "$CLIENT_FILE" ]] || { echo "ERROR: clients.conf not found"; exit 1; }
command -v openssl >/dev/null || { echo "ERROR: openssl missing"; exit 1; }
command -v python3 >/dev/null || { echo "ERROR: python3 missing"; exit 1; }

# Require exactly one NAS_RADIUS_SECRET entry.
count=$(grep -c '^NAS_RADIUS_SECRET=' "$ENV_FILE" || true)
[[ "$count" == "1" ]] || {
    echo "ERROR: Expected exactly one NAS_RADIUS_SECRET in .env; found $count"
    exit 1
}

# Generate a new 64-character hexadecimal NAS secret.
NEW_SECRET=$(openssl rand -hex 32)
[[ ${#NEW_SECRET} == 64 ]]

STAMP=$(date +%Y%m%d-%H%M%S)
cp -p "$ENV_FILE" "${ENV_FILE}.backup-${STAMP}"
cp -p "$CLIENT_FILE" "${CLIENT_FILE}.backup-${STAMP}"

rollback() {
    echo "ERROR: Update or validation failed. Restoring backups."
    cp -p "${ENV_FILE}.backup-${STAMP}" "$ENV_FILE"
    cp -p "${CLIENT_FILE}.backup-${STAMP}" "$CLIENT_FILE"
}
trap rollback ERR

# Update .env and the matching FreeRADIUS client block.
NEW_SECRET="$NEW_SECRET" python3 - <<'PY'
import os
import re
from pathlib import Path

secret = os.environ["NEW_SECRET"]
env_path = Path(".env")
client_path = Path("infra/freeradius/etc/clients.conf")

env_text = env_path.read_text()
env_text, changed = re.subn(
    r"(?m)^NAS_RADIUS_SECRET=.*$",
    "NAS_RADIUS_SECRET=" + secret,
    env_text
)
if changed != 1:
    raise SystemExit("Expected exactly one NAS_RADIUS_SECRET entry")

client_text = client_path.read_text()
lines = client_text.splitlines(keepends=True)

blocks = []
i = 0
while i < len(lines):
    if re.match(r"^\s*client\s+\S+\s*\{", lines[i]):
        start = i
        depth = lines[i].count("{") - lines[i].count("}")
        i += 1
        while i < len(lines) and depth > 0:
            # Ignore braces in comments.
            content = lines[i].split("#", 1)[0]
            depth += content.count("{") - content.count("}")
            i += 1
        if depth != 0:
            raise SystemExit("Malformed client block in clients.conf")
        blocks.append((start, i))
    else:
        i += 1

matches = []
for start, end in blocks:
    block = "".join(lines[start:end])
    if re.search(r"(?m)^\s*shortname\s*=\s*NAS-LKK-01\s*(?:#.*)?$", block):
        matches.append((start, end))

if len(matches) != 1:
    raise SystemExit(
        f"Expected exactly one client with shortname NAS-LKK-01; found {len(matches)}"
    )

start, end = matches[0]
block = lines[start:end]

secret_indexes = [
    n for n, line in enumerate(block)
    if re.match(r"^\s*secret\s*=", line)
]
if len(secret_indexes) != 1:
    raise SystemExit(
        f"Expected exactly one secret entry in NAS-LKK-01 block; found {len(secret_indexes)}"
    )

n = secret_indexes[0]
indent = re.match(r"^(\s*)", block[n]).group(1)
block[n] = f"{indent}secret = {secret}\n"

# Enable Message-Authenticator enforcement.
ma_indexes = [
    n for n, line in enumerate(block)
    if re.match(r"^\s*require_message_authenticator\s*=", line)
]
if len(ma_indexes) > 1:
    raise SystemExit("Duplicate require_message_authenticator settings")

if ma_indexes:
    n = ma_indexes[0]
    indent = re.match(r"^(\s*)", block[n]).group(1)
    block[n] = f"{indent}require_message_authenticator = yes\n"
else:
    block.insert(-1, "    require_message_authenticator = yes\n")

lines[start:end] = block

env_path.write_text(env_text)
client_path.write_text("".join(lines))
PY

# Validate configuration before accepting the change.
echo "Validating FreeRADIUS configuration..."
if ! docker compose exec -T freeradius freeradius -XC; then
    rollback
    trap - ERR
    exit 1
fi

trap - ERR

echo
echo "SUCCESS: New NAS secret generated."
echo "SUCCESS: .env and NAS-LKK-01 client configuration updated."
echo "SUCCESS: require_message_authenticator enabled."
echo
echo "BACKUPS:"
echo "  ${ENV_FILE}.backup-${STAMP}"
echo "  ${CLIENT_FILE}.backup-${STAMP}"
echo
echo "NEW NAS SECRET (copy directly into MikroTik; do not share in chat):"
echo "$NEW_SECRET"
echo
echo "FreeRADIUS has NOT been restarted yet."
echo "Update the MikroTik secret first, then restart FreeRADIUS."
