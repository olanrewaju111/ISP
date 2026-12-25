#!/usr/bin/env python3
"""
Minimal RFC 2865/2866 RADIUS client — lab verification for the Heedfx ISP
FreeRADIUS REST module (FR-RAD-002..006). Sends real UDP packets to the lab
FreeRADIUS server, which forwards to the platform via rlm_rest.

Sandbox replacement for radtest/radclient (radclient busy-loops in this
sandbox); on a real lab machine use infra/freeradius/radtest-lab.sh instead.

Usage:
  python3 radius_lab_client.py auth <user> <password> [calling-station-id]
  python3 radius_lab_client.py acct <user> <start|interim|stop|interim-dup>

The optional auth calling-station-id (attribute 31) drives the BR-043 PPPoE
one-device legs — RouterOS always sends the CPE MAC as Calling-Station-Id on
PPPoE Access-Requests. RADIUS_LAB_NAS overrides the NAS-Identifier (default
NAS-LKK-01, the seeded Lekki device) for cross-NAS legs.
"""
import hashlib
import os
import socket
import struct
import sys
import time
from pathlib import Path

HOST = "127.0.0.1"
AUTH_PORT = 1812
ACCT_PORT = 1813
def load_nas_secret() -> bytes:
    value = os.environ.get("NAS_RADIUS_SECRET", "").strip()
    if not value:
        env_file = Path(__file__).resolve().parents[2] / ".env"
        try:
            for line in env_file.read_text().splitlines():
                if line.startswith("NAS_RADIUS_SECRET="):
                    value = line.split("=", 1)[1].strip().strip('"').strip("'")
                    break
        except OSError:
            pass
    if not value:
        raise SystemExit("NAS_RADIUS_SECRET is required; no lab shared-secret default is embedded")
    if len(value) < 32:
        raise SystemExit("NAS_RADIUS_SECRET must contain at least 32 characters")
    return value.encode()


SECRET = load_nas_secret()

# attribute types (RFC 2865/2866 numbers)
USER_NAME, USER_PASSWORD, FRAMED_IP = 1, 2, 8
ACCT_STATUS, ACCT_INPUT, ACCT_OUTPUT, ACCT_SESSION_ID = 40, 42, 43, 44
ACCT_SESSION_TIME, ACCT_TERMINATE, ACCT_INPUT_GW, ACCT_OUTPUT_GW = 46, 49, 52, 53
CALLING_STATION_ID = 31  # RFC 2865 §5.31 — CPE MAC for the BR-043 device binding
NAS_ID = 32


def pwd_encode(pw: bytes, auth: bytes) -> bytes:
    # RFC 2865 §5.2: MD5(secret + authenticator) XOR, 16-byte blocks
    pw = pw + b"\x00" * ((16 - len(pw) % 16) % 16 or (0 if len(pw) % 16 == 0 else 0))
    if len(pw) % 16:
        pw += b"\x00" * (16 - len(pw) % 16)
    out = b""
    prev = auth
    for i in range(0, len(pw), 16):
        h = hashlib.md5(SECRET + prev).digest()
        blk = bytes(a ^ b for a, b in zip(pw[i:i + 16], h))
        out += blk
        prev = blk
    return out or hashlib.md5(SECRET + auth).digest()


def attr(t: int, v: bytes) -> bytes:
    return bytes([t, len(v) + 2]) + v[:253]


def attr_int(t: int, n: int) -> bytes:
    # RADIUS integer attributes are 4 bytes big-endian (RFC 2865 §5.5)
    return attr(t, n.to_bytes(4, "big"))


def build(code: int, attrs: list, acct: bool) -> tuple:
    identifier = os.urandom(1)[0]
    req_auth = b"\x00" * 16 if acct else os.urandom(16)
    body = b"".join(attrs)
    length = 20 + len(body)
    packet = struct.pack("!BBH", code, identifier, length) + req_auth + body
    if acct:
        # RFC 2866 §3: Acct-Request Authenticator = MD5(code+id+len+16 zeros+attrs+secret)
        req_auth = hashlib.md5(packet[:4] + b"\x00" * 16 + body + SECRET).digest()
        packet = struct.pack("!BBH", code, identifier, length) + req_auth + body
    return packet, identifier, req_auth


def parse_reply(reply: bytes, req_auth: bytes) -> None:
    code, rid, length = struct.unpack("!BBH", reply[:4])
    rauth = reply[4:20]
    check = hashlib.md5(reply[:4] + req_auth + reply[20:] + SECRET).digest()
    names = {2: "Access-Accept", 3: "Access-Reject", 5: "Accounting-Response", 11: "Access-Challenge"}
    print(f"  reply: {names.get(code, code)} (id={rid}) authenticator={'OK' if check == rauth else 'BAD'}")
    i = 20
    while i < len(reply):
        t, l = reply[i], reply[i + 1]
        v = reply[i + 1 + 1:i + l]
        print(f"    attr {t}: {v.decode('utf-8', 'replace')}")
        i += l


def send(code: int, attrs: list, acct: bool, port: int) -> None:
    packet, ident, rauth = build(code, attrs, acct)
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(6)
    s.sendto(packet, (HOST, port))
    try:
        reply, _ = s.recvfrom(4096)
        parse_reply(reply, rauth)
    except socket.timeout:
        print("  NO REPLY (timeout)")


def main() -> None:
    mode, user = sys.argv[1], sys.argv[2]
    # NAS-Identifier the platform resolves for this session (RADIUS_LAB_NAS
    # overrides for cross-NAS legs). The demo lab user (abayoj.lek1) is
    # provisioned on NAS-LKK-01 in the seed data, and the adversarial
    # NAS-binding gate (AX-43) rejects authorize requests that claim a
    # DIFFERENT known NAS — a lab shim presenting "lab-nas" (also a registered
    # device) is exactly such a replay and gets NAS_MISMATCH. A real Lekki NAS
    # would send its own code, so the shim does too. Accounting additionally
    # requires a resolvable NAS (UNKNOWN_NAS anomaly otherwise), so an
    # unresolvable identifier is not an option either.
    nas = os.environ.get("RADIUS_LAB_NAS", "NAS-LKK-01").encode()
    if mode == "auth":
        pw = sys.argv[3].encode()
        csid = sys.argv[4].encode() if len(sys.argv) > 4 else None
        ident = os.urandom(1)[0]
        rauth = os.urandom(16)
        body = attr(USER_NAME, user.encode()) + attr(USER_PASSWORD, pwd_encode(pw, rauth)) + attr(NAS_ID, nas)
        if csid:
            body += attr(CALLING_STATION_ID, csid)
        packet = struct.pack("!BBH", 1, ident, 20 + len(body)) + rauth + body
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(6)
        s.sendto(packet, (HOST, AUTH_PORT))
        try:
            reply, _ = s.recvfrom(4096)
            parse_reply(reply, rauth)
        except socket.timeout:
            print("  NO REPLY (timeout)")
        return

    phase = sys.argv[3]
    # RADIUS_LAB_SESSION pins the Acct-Session-Id so a full Start->Interim->Stop
    # lifecycle can be driven on one session key (default: fresh id per call).
    session = os.environ.get("RADIUS_LAB_SESSION") or f"hfx-lab-{int(time.time())}"
    status = {"start": 1, "interim": 3, "stop": 2}[phase.split("-")[0]]
    payload = [
        attr(USER_NAME, user.encode()),
        attr_int(ACCT_STATUS, status),
        attr(ACCT_SESSION_ID, session.encode()),
        attr(NAS_ID, nas),
        attr_int(FRAMED_IP, 0x0A0A3217),
        attr_int(ACCT_INPUT, 148897792),
        attr_int(ACCT_OUTPUT, 22020096),
        attr_int(ACCT_SESSION_TIME, 900),
    ]
    calling_station = os.environ.get("RADIUS_LAB_CALLING_STATION_ID", "").strip()
    if calling_station:
        payload.append(attr(CALLING_STATION_ID, calling_station.encode()))
    if phase == "stop":
        payload += [
            attr_int(ACCT_INPUT_GW, 3),
            attr_int(ACCT_OUTPUT_GW, 1),
            attr_int(ACCT_SESSION_TIME, 3600),
            attr_int(ACCT_TERMINATE, 1),
        ]
    print(f"== Accounting {phase} (session {session}) ==")
    send(4, payload, acct=True, port=ACCT_PORT)


if __name__ == "__main__":
    main()
