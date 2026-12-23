#!/usr/bin/env python3
"""
Heedfx ISP — FreeRADIUS lab shim (sandbox replacement for the real server).

Implements the exact semantics of infra/freeradius/etc/sites-enabled/heedfx:
  authorize   preprocess -> rest POST /api/aaa/radius/authorize -> pap (final check)
  preacct     preprocess -> acct_unique (md5 session identity, TAD §10.5)
  accounting  rest POST /api/aaa/radius/accounting

On a machine with Docker run `docker compose up` in infra/freeradius/ instead —
this shim exists only because the verification sandbox has no FreeRADIUS binary.
Protocol layer is real RFC 2865/2866: request authenticators, User-Password
MD5-XOR hiding, response authenticator verification/computation.

Usage: python3 freeradius_lab_shim.py &
"""
import hashlib
import json
import os
import socket
import struct
import sys
import threading
from pathlib import Path
import urllib.request

HOST = "127.0.0.1"
AUTH_PORT = 1812
ACCT_PORT = 1813
SECRET = b""  # supplied at runtime as NAS_RADIUS_SECRET

# platform REST (mods-enabled/rest contract); secret read from .env to stay in sync
PROJECT = Path(__file__).resolve().parents[2]
PLATFORM = "http://127.0.0.1:3000"
REST_SECRET = ""


def load_env() -> None:
    global REST_SECRET, SECRET
    try:
        with open(PROJECT / ".env") as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("RADIUS_REST_SECRET="):
                    REST_SECRET = line.split("=", 1)[1].strip()
                elif line.startswith("NAS_RADIUS_SECRET="):
                    SECRET = line.split("=", 1)[1].strip().encode()
    except OSError:
        pass
    if not REST_SECRET:
        REST_SECRET = os.environ.get("RADIUS_REST_SECRET", "")
    if not SECRET:
        SECRET = os.environ.get("NAS_RADIUS_SECRET", "").encode()


# ---------------------------------------------------------------- attributes
A_USER_NAME, A_USER_PASSWORD, A_NAS_IP, A_FRAMED_IP = 1, 2, 4, 8
A_REPLY_MESSAGE, A_NAS_ID, A_STATUS, A_SESSION_TIMEOUT, A_IDLE_TIMEOUT = 18, 32, 40, 27, 28
A_INPUT, A_OUTPUT, A_SESSION_ID, A_SESSION_TIME, A_TERMINATE = 42, 43, 44, 46, 49
A_INPUT_GW, A_OUTPUT_GW, A_INTERIM = 52, 53, 85
V_WISPR, V_MIKROTIK, V_HEEDFX = 14122, 14988, 63935

REPLY_ATTRS = {  # name -> (type, kind)  kind: int | str | vsa
    "Session-Timeout": (A_SESSION_TIMEOUT, "int"),
    "Idle-Timeout": (A_IDLE_TIMEOUT, "int"),
    "Acct-Interim-Interval": (A_INTERIM, "int"),
    "WISPr-Bandwidth-Max-Down": (V_WISPR, ("vsa", 8, "int")),
    "WISPr-Bandwidth-Max-Up": (V_WISPR, ("vsa", 7, "int")),
    "Mikrotik-Rate-Limit": (V_MIKROTIK, ("vsa", 11, "str")),
    "Heedfx-Data-Allowance-Mb": (V_HEEDFX, ("vsa", 1, "int")),
}

STATUS_NAMES = {1: "Start", 2: "Stop", 3: "Interim-Update"}


def parse_attrs(body: bytes) -> dict:
    out, i = [], 0
    while i + 2 <= len(body):
        t, l = body[i], body[i + 1]
        if l < 2 or i + l > len(body):
            break
        out.append((t, body[i + 2:i + l]))
        i += l
    return dict(out)


def pwd_decode(cipher: bytes, ra: bytes) -> bytes:
    # RFC 2865 §5.2 — reverse of the XOR hiding chain
    out, prev = b"", ra
    for i in range(0, len(cipher), 16):
        h = hashlib.md5(SECRET + prev).digest()
        out += bytes(a ^ b for a, b in zip(cipher[i:i + 16], h))
        prev = cipher[i:i + 16]
    return out.rstrip(b"\x00")


def dotted(v: bytes) -> str:
    return ".".join(str(b) for b in v) if len(v) == 4 else v.decode("utf-8", "replace")


def u32(v: bytes) -> int:
    return int.from_bytes(v[:4], "big") if len(v) == 4 else 0


def encode_attr(t: int, v: bytes) -> bytes:
    return bytes([t, len(v) + 2]) + v


def encode_int(t: int, n: int) -> bytes:
    return encode_attr(t, n.to_bytes(4, "big"))


def encode_str(t: int, s: str) -> bytes:
    return encode_attr(t, s.encode("utf-8")[:253])


def encode_vsa(vendor: int, vtype: int, value) -> bytes:
    if isinstance(value, int):
        val = value.to_bytes(4, "big")
    else:
        val = str(value).encode("utf-8")[:253]
    body = vendor.to_bytes(3, "big") + bytes([vtype]) + val
    return bytes([26, len(body) + 2]) + body


def finish(code: int, rid: int, req_auth: bytes, attrs: bytes) -> bytes:
    pkt = struct.pack("!BBH", code, rid, 20 + len(attrs)) + req_auth + attrs
    resp_auth = hashlib.md5(pkt[:4] + req_auth + attrs + SECRET).digest()
    return pkt[:4] + resp_auth + attrs


def rest_call(path: str, payload: dict) -> tuple:
    req = urllib.request.Request(
        f"{PLATFORM}{path}",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "X-RADIUS-SECRET": REST_SECRET},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode())
        except Exception:
            return e.code, {}
    except Exception as e:
        return 0, {"error": "UNREACHABLE", "message": str(e)}


# ---------------------------------------------------------------- handlers
def handle_auth(sock: socket.socket, data: bytes, addr) -> None:
    code, rid, length = struct.unpack("!BBH", data[:4])
    ra = data[4:20]
    attrs = parse_attrs(data[20:])
    user = attrs.get(A_USER_NAME, b"").decode("utf-8", "replace")
    clear = pwd_decode(attrs.get(A_USER_PASSWORD, b""), ra).decode("utf-8", "replace")
    nas = attrs.get(A_NAS_ID, b"").decode("utf-8", "replace")
    print(f"[AUTH {addr[0]}] id={rid} user={user!r} nas={nas!r}", flush=True)

    status, body = rest_call("/api/aaa/radius/authorize", {
        "userName": user,
        "password": clear,
        "nasIdentifier": nas,
        "radiusSourceIp": addr[0],
    })

    if status == 200:
        control_pw = body.get("control:Cleartext-Password")
        reply_attrs = b""
        accepted = control_pw is not None and clear == control_pw  # pap module check
        for key, value in body.items():
            if not key.startswith("reply:"):
                continue
            spec = REPLY_ATTRS.get(key[6:])
            if not spec:
                continue
            t, kind = spec
            if kind == "int":
                reply_attrs += encode_int(t, int(value))
            else:
                _, vtype, vkind = kind
                reply_attrs += encode_vsa(t, vtype, int(value) if vkind == "int" else str(value))
        if accepted:
            reply_attrs += encode_str(A_REPLY_MESSAGE, "Welcome to Heedfx ISP")
            print(f"  -> Access-Accept (pap OK, {len(reply_attrs)} attr bytes)", flush=True)
            sock.sendto(finish(2, rid, ra, reply_attrs), addr)
            return
        reason = "pap: password mismatch"
    else:
        reason = str(body.get("error") or body.get("message") or f"HTTP {status}")

    print(f"  -> Access-Reject ({reason})", flush=True)
    sock.sendto(finish(3, rid, ra, encode_str(A_REPLY_MESSAGE, reason)), addr)


def handle_acct(sock: socket.socket, data: bytes, addr) -> None:
    code, rid, length = struct.unpack("!BBH", data[:4])
    ra = data[4:20]
    body = data[20:]
    attrs = parse_attrs(body)
    # RFC 2866 §3 — verify the request authenticator first
    expect = hashlib.md5(data[:4] + b"\x00" * 16 + body + SECRET).digest()
    if expect != ra:
        print(f"[ACCT {addr[0]}] id={rid} DROP (bad request authenticator)", flush=True)
        return
    user = attrs.get(A_USER_NAME, b"").decode("utf-8", "replace")
    session_id = attrs.get(A_SESSION_ID, b"").decode("utf-8", "replace")
    nas = attrs.get(A_NAS_ID, b"").decode("utf-8", "replace")
    status_num = u32(attrs.get(A_STATUS, b""))
    # acct_unique policy mirror: md5(User-Name,Acct-Session-ID,NAS-IP-Address,NAS-Identifier).
    # FreeRADIUS auto-populates NAS-IP-Address from the packet source when the NAS omits it.
    nas_ip = dotted(attrs.get(A_NAS_IP, b"")) if A_NAS_IP in attrs else addr[0]
    unique = hashlib.md5(f"{user},{session_id},{nas_ip},{nas}".encode()).hexdigest()
    print(f"[ACCT {addr[0]}] id={rid} user={user!r} status={STATUS_NAMES.get(status_num, status_num)} session={session_id}", flush=True)

    payload = {
        "statusType": STATUS_NAMES.get(status_num, "Interim-Update"),
        "sessionKey": unique,
        "userName": user,
        "nasIdentifier": nas,
        "radiusSourceIp": addr[0],
        "framedIp": dotted(attrs.get(A_FRAMED_IP, b"")) if A_FRAMED_IP in attrs else None,
        "inputOctets": u32(attrs.get(A_INPUT, b"")),
        "outputOctets": u32(attrs.get(A_OUTPUT, b"")),
        "inputGigawords": u32(attrs.get(A_INPUT_GW, b"")),
        "outputGigawords": u32(attrs.get(A_OUTPUT_GW, b"")),
        "sessionTimeSec": u32(attrs.get(A_SESSION_TIME, b"")),
    }
    payload = {k: v for k, v in payload.items() if v not in (None, "")}
    status, body_json = rest_call("/api/aaa/radius/accounting", payload)
    print(f"  -> Accounting-Response (platform {status}: {json.dumps(body_json)})", flush=True)
    sock.sendto(finish(5, rid, ra, b""), addr)


def serve(port: int, handler) -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((HOST, port))
    print(f"lab shim listening udp/{port}", flush=True)
    while True:
        data, addr = sock.recvfrom(4096)
        try:
            handler(sock, data, addr)
        except Exception as e:
            print(f"  !! handler error: {e}", flush=True)


def main() -> None:
    load_env()
    if not REST_SECRET or not SECRET:
        raise SystemExit("RADIUS_REST_SECRET and NAS_RADIUS_SECRET must be supplied; no lab defaults are embedded")
    threading.Thread(target=serve, args=(AUTH_PORT, handle_auth), daemon=True).start()
    threading.Thread(target=serve, args=(ACCT_PORT, handle_acct), daemon=True).start()
    print(f"heedfx freeradius lab shim up (REST secret loaded: {'yes' if REST_SECRET else 'NO'})", flush=True)
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
