#!/usr/bin/env bash
# Heedfx ISP — lab NAS smoke test (FR-RAD-002..006 evidence run).
# Simulates a NAS against the lab FreeRADIUS: Access-Request (PAP) then a full
# accounting sequence (Start -> Interim -> duplicate Interim -> Stop).
#
# Usage:
#   ./radtest-lab.sh <username> <password> [nas_ip]
# Env:
#   NAS_SECRET   NAS<->FreeRADIUS secret (required; no production default)
#   CONTAINER    freeradius container name (default heedfx-freeradius-lab)
set -euo pipefail

USER_NAME="${1:?usage: radtest-lab.sh <username> <password>}"
USER_PASS="${2:?usage: radtest-lab.sh <username> <password>}"
NAS_IP="${3:-127.0.0.1}"
NAS_SECRET="${NAS_SECRET:?set NAS_SECRET to the lab NAS shared secret}"
CONTAINER="${CONTAINER:-heedfx-freeradius-lab}"
SESSION_ID="hfx-lab-$(date +%s)"
DICT="${DICT:-/usr/share/freeradius/dictionary}"

echo "== 1. Access-Request (PAP) for ${USER_NAME} =="
radtest "$USER_NAME" "$USER_PASS" "$NAS_IP" 0 "$NAS_SECRET"

echo
echo "== 2. Accounting-Start (session ${SESSION_ID}) =="
cat > /tmp/hfx-acct-start <<EOF
User-Name = "${USER_NAME}"
Acct-Status-Type = Start
Acct-Session-Id = "${SESSION_ID}"
NAS-Identifier = "lab-nas"
NAS-IP-Address = ${NAS_IP}
Framed-IP-Address = 10.10.50.23
Calling-Station-Id = "AA-BB-CC-DD-EE-FF"
Acct-Input-Octets = 0
Acct-Output-Octets = 0
Acct-Session-Time = 0
EOF
radclient "$NAS_IP:1813" acct "$NAS_SECRET" -f /tmp/hfx-acct-start -x -d "$DICT"

echo
echo "== 3. Accounting-Interim (14.2 MB down / 2.1 MB up, 900s) =="
cat > /tmp/hfx-acct-interim <<EOF
User-Name = "${USER_NAME}"
Acct-Status-Type = Interim-Update
Acct-Session-Id = "${SESSION_ID}"
NAS-Identifier = "lab-nas"
NAS-IP-Address = ${NAS_IP}
Framed-IP-Address = 10.10.50.23
Acct-Input-Octets = 148897792
Acct-Output-Octets = 22020096
Acct-Input-Gigawords = 0
Acct-Output-Gigawords = 0
Acct-Session-Time = 900
EOF
radclient "$NAS_IP:1813" acct "$NAS_SECRET" -f /tmp/hfx-acct-interim -x -d "$DICT"

echo
echo "== 4. DUPLICATE Interim (FR-RAD-008 idempotency probe) =="
radclient "$NAS_IP:1813" acct "$NAS_SECRET" -f /tmp/hfx-acct-interim -x -d "$DICT"

echo
echo "== 5. Accounting-Stop with gigaword rollover (FR-RAD-011) =="
cat > /tmp/hfx-acct-stop <<EOF
User-Name = "${USER_NAME}"
Acct-Status-Type = Stop
Acct-Session-Id = "${SESSION_ID}"
NAS-Identifier = "lab-nas"
NAS-IP-Address = ${NAS_IP}
Framed-IP-Address = 10.10.50.23
Acct-Input-Octets = 734003200
Acct-Input-Gigawords = 3
Acct-Output-Octets = 1073741824
Acct-Output-Gigawords = 1
Acct-Session-Time = 3600
Acct-Terminate-Cause = User-Request
EOF
radclient "$NAS_IP:1813" acct "$NAS_SECRET" -f /tmp/hfx-acct-stop -x -d "$DICT"

echo
echo "== Done. Verify on the platform: sessions + usage + accounting rows =="
echo "   curl -s http://127.0.0.1:3000/api/network | head  (staff session required)"
