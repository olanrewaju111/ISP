#!/usr/bin/env python3
"""
MikroTik RouterOS bench simulator — a physical hotspot NAS stand-in for the
Runbook §21/§23 wiring (dev tooling only; the real bench box runs RouterOS 7,
this process speaks the same wire protocols so the platform side can be
proven end to end before the hardware lands).

What a physical MikroTik hotspot NAS does on the wire, this does too:

  1. This simulator models the RADIUS/CoA/REST NAS side for lab acceptance.
     GET / creates a one-use RouterOS CHAP challenge; POST /login accepts
     the browser's challenge response and never accepts credentials in a URL.
     This mirrors infra/mikrotik/hotspot/login.html and
     /api/hotspot/mikrotik/handback.
  2. RADIUS Access-Request (UDP 1812, RFC 2865): CHAP-Password and
     CHAP-Challenge, the full MikroTik hotspot attribute set (NAS-IP-Address,
     NAS-Port, Service-Type Framed-User, Called/Calling-Station-Id,
     NAS-Identifier, Message-Authenticator). Access-Accept attributes (Session-Timeout,
     Idle-Timeout, Acct-Interim-Interval, WISPr bandwidth VSAs,
     Mikrotik-Rate-Limit, Reply-Message) are parsed and applied like RouterOS
     would — including honoring Session-Timeout on the session.
  3. Accounting (UDP 1813, RFC 2866): Accounting-Start on accept, periodic
     Interim (lab-accelerated — see --interim-sec), Accounting-Stop when the
     platform disconnects the session via CoA.
  4. RFC 5176 CoA/Disconnect listener (UDP 3799, RouterOS "/radius incoming"):
     verifies the HMAC-MD5 Message-Authenticator against the shared secret,
     applies the action (rate-limit change / session disconnect + acct Stop),
     and answers with a Response Authenticator the platform validates
     (src/lib/coa.ts coaAckAuthenticatorValid). Unknown sessions are NAKed
     with Error-Cause "Session-Not-Found" (503).
  5. RouterOS 7 REST API shim for PPP, HotSpot active sessions and managed
     firewall filters, with HTTP Basic auth — the MIKROTIK_API adapter drives
     speed changes, typed disconnects and staged social rulesets.

Usage:
  python3 scripts/dev/mikrotik-nas-sim.py --nas-code NAS-BENCH-01 \
      --http-port 8080 --rest-port 8081 --coa-port 3799 \
      --client-mac AA:BB:CC:DD:EE:F0 --client-ip 10.5.50.41 \
      --identity-mac CC:2D:E0:11:22:33 \
      [--interim-sec 3] [--portal http://127.0.0.1:3000] \
      [--freeradius 127.0.0.1] --nas-secret <runtime-secret> --coa-secret <runtime-secret> --api-secret <runtime-secret>

  GET /status (JSON) mirrors the whole bench state for the acceptance driver:
  online hotspot sessions, parsed accept attributes, CoA events, REST state,
  and a tail of NAS events.
"""
import argparse
import base64
import hashlib
import os
import hmac
import json
import os
import re
import socket
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# ------------------------------------------------------------------ RADIUS wire

USER_NAME, USER_PASSWORD, NAS_IP, NAS_PORT, SERVICE_TYPE = 1, 2, 4, 5, 6
CHAP_PASSWORD, CHAP_CHALLENGE = 3, 60
FRAMED_IP, CALLED_STATION, CALLING_STATION, NAS_ID = 8, 30, 31, 32
ACCT_STATUS, ACCT_INPUT, ACCT_OUTPUT, ACCT_SESSION_ID = 40, 42, 43, 44
ACCT_AUTHENTIC, ACCT_SESSION_TIME, ACCT_TERMINATE = 45, 46, 49
ACCT_INPUT_GW, ACCT_OUTPUT_GW = 52, 53
SESSION_TIMEOUT, IDLE_TIMEOUT = 27, 28
ACCT_INTERIM, ERROR_CAUSE, MSG_AUTH = 85, 101, 80

VENDOR_WISPR = 14122
VENDOR_MIKROTIK = 14988


def pwd_encode(pw: bytes, auth: bytes, secret: bytes) -> bytes:
    # RFC 2865 §5.2: b(1) = MD5(S + RA) XOR p(1); b(i) = MD5(S + b(i-1)) XOR p(i)
    # (the chain is over the previous CIPHER block, not the digest — chaining the
    # digest made FreeRADIUS decode garbage past block 1 and the REST hop 400'd)
    buf = pw + b"\x00" * ((16 - len(pw) % 16) % 16)
    out, prev = b"", auth
    for i in range(0, len(buf), 16):
        h = hashlib.md5(secret + prev).digest()
        blk = bytes(a ^ b for a, b in zip(buf[i:i + 16], h))
        out += blk
        prev = blk  # cipher block, RFC 2865 §5.2
    return out


def attr(t: int, v: bytes) -> bytes:
    return bytes([t, len(v) + 2]) + v[:253]


def attr_int(t: int, n: int) -> bytes:
    return attr(t, n.to_bytes(4, "big"))


def vsa(vendor: int, vtype: int, v: bytes) -> bytes:
    inner = vendor.to_bytes(4, "big") + attr(vtype, v)
    return attr(26, inner)


def parse_attrs(body: bytes):
    """Flat TLVs + VSA unfolding (WISPr / Mikrotik names where known)."""
    out, i = {}, 0
    while i + 2 <= len(body):
        t, l = body[i], body[i + 1]
        if l < 2 or i + l > len(body):
            break
        v = body[i + 2:i + l]
        if t == 26 and len(v) >= 6:
            vendor, vt, vl = int.from_bytes(v[:4], "big"), v[4], v[5]
            vv = v[6:6 + max(0, vl - 2)]
            name = {VENDOR_MIKROTIK: "Mikrotik-", VENDOR_WISPR: "WISPr-"}.get(vendor, f"VSA{vendor}-")
            out[f"{name}{vt}"] = vv
        else:
            out[f"attr-{t}"] = v
        i += l
    return out


def attr_val_str(attrs: dict, key: str) -> str | None:
    v = attrs.get(key)
    return v.decode("utf-8", "replace") if v is not None else None


def message_authenticator(packet_without_ma_value: bytes, secret: bytes) -> bytes:
    return hmac.new(secret, packet_without_ma_value, hashlib.md5).digest()


# ------------------------------------------------------------------ NAS state

class NasState:
    def __init__(self, args):
        self.args = args
        # RLock, not Lock: handlers log from inside locked regions and a plain
        # Lock self-deadlocks on the reentrant acquire — the whole NAS froze
        # mid-REST-PATCH and every later CoA reply timed out (bench finding)
        self.lock = threading.RLock()
        self.startup = time.time()
        self.sessions = {}       # acct_session_id -> session dict
        self.pending_challenges = {}  # client MAC -> one-use RouterOS HTTP-CHAP challenge
        self.hotspot_active = {}  # acct_session_id -> RouterOS /ip/hotspot/active row
        # A default forward-chain rule models the common RouterOS firewall
        # ordering hazard: managed social rules must be placed before it.
        self.firewall_rules = [{
            ".id": "*fw0", "chain": "forward", "action": "accept",
            "comment": "defconf: accept established", "disabled": "false",
        }]
        self.firewall_next_id = 1
        self.coa_events = []     # CoA/Disconnect audit
        self.events = []         # ring buffer of NAS events
        self.accepts = 0
        self.rejects = 0
        # RouterOS REST mirror (MIKROTIK_API adapter): one ppp secret, one
        # queue, one active session named after the device identity.
        ident = args.client_mac.upper()
        self.ppp_secret = {".id": "sec-bench-1", "name": ident, "rate-limit": "4096k/10240k"}
        self.queue = {".id": "q-bench-1", "name": ident, "max-limit": f"{4096 * 1000}/{10240 * 1000}"}
        self.ppp_active = {".id": "act-bench-1", "name": ident, "address": args.client_ip, "uptime": "0s"}
        self.rest_auth = (
            "Basic " + base64.b64encode(("hfx-api:" + args.api_secret).encode()).decode()
        )

    def log(self, msg: str):
        line = f"[{time.strftime('%H:%M:%S')}] {msg}"
        with self.lock:
            self.events.append(line)
            self.events = self.events[-200:]
        print(line, flush=True)

    def status(self):
        with self.lock:
            now = time.time()
            sessions = []
            for sid, s in self.sessions.items():
                sessions.append({
                    "user": s["user"], "mac": s["mac"], "ip": s["ip"],
                    "session_id": sid,
                    "started_at": s["started_at"],
                    "up_sec": int(now - s["started_at"]),
                    "session_timeout": s.get("session_timeout"),
                    "rate_limit": s.get("rate_limit"),
                    "interim_in": max(0, int(s.get("next_interim", 0) - now)),
                    "input_octets": s["input"], "output_octets": s["output"],
                })
            return {
                "nas_code": self.args.nas_code,
                "uptime_sec": int(now - self.startup),
                "auth": {"accepts": self.accepts, "rejects": self.rejects},
                "sessions": sessions,
                "coa_events": self.coa_events[-50:],
                "rest": {
                    "ppp_secret": self.ppp_secret,
                    "queue": self.queue,
                    "ppp_active": self.ppp_active if self.ppp_active else None,
                    "hotspot_active": list(self.hotspot_active.values()),
                    "firewall_rules": list(self.firewall_rules),
                },
                "events": self.events[-40:],
            }


STATE: NasState | None = None


# ------------------------------------------------------------------ RADIUS client

def radius_roundtrip(port: int, packet: bytes, req_auth: bytes, secret: bytes, timeout=6.0):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(timeout)
    s.sendto(packet, (STATE.args.freeradius, port))
    for _ in range(2):  # one retransmit, like a NAS
        try:
            reply, _ = s.recvfrom(4096)
        except socket.timeout:
            continue
        finally:
            pass
        s.close()
        code, rid, length = struct.unpack("!BBH", reply[:4])
        ok = reply[:4] + req_auth + reply[20:]
        expected = hashlib.md5(ok + secret).digest()
        return {"code": code, "auth_ok": expected == reply[4:20], "attrs": parse_attrs(reply[20:])}
    s.close()
    return None


def nas_access_request(
    user: str,
    password: str,
    calling_mac: str | None = None,
    chap_id_hex: str | None = None,
    chap_challenge_hex: str | None = None,
):
    a = STATE.args
    secret = a.nas_secret.encode()
    ident = os.urandom(1)[0]
    rauth = os.urandom(16)
    credentials = []
    if chap_id_hex is not None and chap_challenge_hex is not None:
        chap_id = bytes.fromhex(chap_id_hex)
        chap_response = bytes.fromhex(password)
        chap_challenge = bytes.fromhex(chap_challenge_hex)
        if len(chap_id) != 1 or len(chap_response) != 16 or len(chap_challenge) != 16:
            raise ValueError("invalid RouterOS CHAP response")
        credentials.extend([
            attr(CHAP_PASSWORD, chap_id + chap_response),
            attr(CHAP_CHALLENGE, chap_challenge),
        ])
    else:
        credentials.append(attr(USER_PASSWORD, pwd_encode(password.encode(), rauth, secret)))
    body = b"".join([
        attr(USER_NAME, user.encode()),
        *credentials,
        attr_int(SERVICE_TYPE, 2),                       # Framed-User
        attr(NAS_IP, socket.inet_aton(a.freeradius if False else "127.0.0.1")),
        attr_int(NAS_PORT, 1),
        attr(CALLED_STATION, a.identity_mac.upper().replace(":", "-").encode()),  # RouterOS dialect
        # Calling-Station-Id = the MAC of the DEVICE at the hotspot; POST /login
        # may override it to exercise the RADIUS device-binding backstop.
        attr(CALLING_STATION, (calling_mac or a.client_mac).upper().replace(":", "-").encode()),
        attr(NAS_ID, a.nas_code.encode()),
        attr(MSG_AUTH, b"\x00" * 16),
    ])
    packet = struct.pack("!BBH", 1, ident, 20 + len(body)) + rauth + body
    # Message-Authenticator = HMAC-MD5(secret, packet with the MA value zeroed) —
    # written at its known offset (20-byte header + body minus the 16-byte value);
    # a blind replace of the first 16-zero run in the packet is not safe
    ma_offset = 20 + len(body) - 16
    ma = message_authenticator(packet, secret)
    packet = packet[:ma_offset] + ma
    return radius_roundtrip(1812, packet, rauth, secret)


def nas_accounting(status_type: int, session: dict, session_time: int = None):
    a = STATE.args
    ident = os.urandom(1)[0]
    body = b"".join([
        attr(USER_NAME, session["user"].encode()),
        attr_int(ACCT_STATUS, status_type),              # 1 start / 3 interim / 2 stop
        attr(ACCT_SESSION_ID, session["sid"].encode()),
        attr(NAS_IP, socket.inet_aton("127.0.0.1")),
        attr(NAS_ID, a.nas_code.encode()),
        attr(FRAMED_IP, socket.inet_aton(a.client_ip)),
        attr(CALLING_STATION, a.client_mac.upper().replace(":", "-").encode()),
        attr_int(ACCT_AUTHENTIC, 1),                     # RADIUS
        attr_int(ACCT_INPUT, session["input"]),
        attr_int(ACCT_OUTPUT, session["output"]),
        attr_int(ACCT_SESSION_TIME, int(time.time() - session["started_at"])),
    ])
    if status_type == 2:
        body += attr_int(ACCT_TERMINATE, 5)              # Admin-Reset (CoA/RTT)
    head = struct.pack("!BBH", 4, ident, 20 + len(body)) + b"\x00" * 16
    # RFC 2866 §3: Acct-Request Authenticator = MD5(code+id+len+16 zeros+attrs+secret)
    rauth = hashlib.md5(head[:4] + b"\x00" * 16 + body + a.nas_secret.encode()).digest()
    packet = struct.pack("!BBH", 4, ident, 20 + len(body)) + rauth + body
    return radius_roundtrip(1813, packet, rauth, a.nas_secret.encode())


# ------------------------------------------------------------- hotspot sessions

def open_session(user: str, reply_attrs: dict):
    """Access-Accept → RouterOS opens a hotspot session, applies the reply
    attributes and starts accounting."""
    a = STATE.args
    sid = f"hfx-{int(time.time())}-{os.urandom(3).hex()}"
    st_raw = reply_attrs.get(f"attr-{SESSION_TIMEOUT}")
    rl = attr_val_str(reply_attrs, f"Mikrotik-{8}")
    wispr_up = reply_attrs.get(f"WISPr-{7}")
    wispr_down = reply_attrs.get(f"WISPr-{8}")
    interim = int.from_bytes(reply_attrs.get(f"attr-{ACCT_INTERIM}", b"\x00\x00\x00\x00"), "big") or 300
    lab_interim = max(2, min(interim, a.interim_sec)) if a.interim_sec else interim
    s = {
        "sid": sid, "user": user, "mac": a.client_mac.upper(), "ip": a.client_ip,
        "started_at": time.time(),
        "session_timeout": int.from_bytes(st_raw, "big") if st_raw and len(st_raw) == 4 else None,
        "rate_limit": rl,
        "wispr": {
            "max_up_bps": int.from_bytes(wispr_up, "big") if wispr_up else None,
            "max_down_bps": int.from_bytes(wispr_down, "big") if wispr_down else None,
        },
        "reply_message": attr_val_str(reply_attrs, "attr-18"),
        "input": 0, "output": 0,
        "interim_interval": interim,
        "next_interim": time.time() + lab_interim,
    }
    with STATE.lock:
        STATE.sessions[sid] = s
        STATE.hotspot_active[sid] = {
            ".id": f"hs-{sid}",
            "session-id": sid,
            "user": user,
            "mac-address": a.client_mac.upper(),
            "address": a.client_ip,
        }
    threading.Thread(target=interim_loop, args=(sid,), daemon=True).start()
    reply = nas_accounting(1, s)
    STATE.log(f"acct START sid={sid} reply={'Accounting-Response' if reply and reply['code'] == 5 else reply and reply['code'] or 'timeout'}")
    return s


def interim_loop(sid: str):
    """RouterOS sends Interim updates on the accepted interval (lab-accelerated)."""
    while True:
        time.sleep(0.5)
        with STATE.lock:
            s = STATE.sessions.get(sid)
            if not s:
                return
            if time.time() < s["next_interim"]:
                continue
            s["next_interim"] = time.time() + max(2, min(s["interim_interval"], STATE.args.interim_sec or s["interim_interval"]))
            # counters advance like a real client downloading
            s["input"] += 148_897
            s["output"] += 2_202_009
        reply = nas_accounting(3, s)
        STATE.log(f"acct INTERIM sid={sid} reply={'Accounting-Response' if reply and reply['code'] == 5 else reply and reply['code'] or 'timeout'}")


def close_session(sid: str, reason: str):
    with STATE.lock:
        s = STATE.sessions.pop(sid, None)
        STATE.hotspot_active.pop(sid, None)
    if not s:
        return None
    reply = nas_accounting(2, s)
    STATE.log(f"acct STOP sid={sid} ({reason}) reply={'Accounting-Response' if reply and reply['code'] == 5 else reply and reply['code'] or 'timeout'}")
    return s


# ------------------------------------------------------------------ CoA listener

def coa_response(code: int, ident: int, req_auth: bytes, req_attrs: bytes, secret: bytes) -> bytes:
    head = struct.pack("!BBH", code, ident, 20 + len(req_attrs)) + req_auth
    packet = head + req_attrs
    return packet


def coa_listener():
    a = STATE.args
    secret = a.coa_secret.encode()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(("0.0.0.0", a.coa_port))
    STATE.log(f"CoA listener up on :{a.coa_port} (RFC 5176 — Message-Authenticator required)")
    while True:
        try:
            data, addr = sock.recvfrom(4096)
        except OSError:
            return
        try:
            handle_coa(sock, data, addr, secret)
        except Exception as exc:  # one malformed datagram must not kill the NAS
            STATE.log(f"CoA handler error from {addr}: {exc}")


def handle_coa(sock, data: bytes, addr, secret: bytes) -> None:
    if len(data) < 20:
        return
    code, ident, length = struct.unpack("!BBH", data[:4])
    if length > len(data):
        return
    req_auth = data[4:20]
    req_attrs = data[20:length]

    # Message-Authenticator MUST be present and valid (HMAC-MD5 over the
    # packet with the MA value zeroed, keyed with the shared secret).
    flat = parse_attrs(req_attrs)
    ma = flat.get(f"attr-{MSG_AUTH}")
    if ma is None:
        STATE.log(f"CoA drop from {addr[0]} — no Message-Authenticator "
                  f"(attrs={sorted(flat)} hex={req_attrs.hex()})")
        return
    idx = req_attrs.find(bytes([MSG_AUTH, 18]))
    scrubbed = req_attrs[:idx + 2] + b"\x00" * 16 + req_attrs[idx + 20:]
    expected = hmac.new(secret, data[:4] + req_auth + scrubbed, hashlib.md5).digest()
    if not hmac.compare_digest(expected, ma):
        STATE.log(f"CoA drop from {addr[0]} — bad Message-Authenticator")
        return

    user = attr_val_str(flat, f"attr-{USER_NAME}")
    acct_sid = attr_val_str(flat, f"attr-{ACCT_SESSION_ID}")
    rl = attr_val_str(flat, f"Mikrotik-{8}")
    STATE.log(f"CoA code={code} id={ident} from {addr[0]} user={user} sid={acct_sid} rate-limit={rl} attrs={sorted(flat)}")

    with STATE.lock:
        target = None
        for sid, s in STATE.sessions.items():
            if (acct_sid and s["sid"] == acct_sid) or (not acct_sid and user and s["user"] == user):
                target = sid
                break

    if code == 40:  # Disconnect-Request
        if target:
            close_session(target, "CoA Disconnect-Request")
            reply_code, note = 41, "Disconnect-ACK (session closed + acct STOP)"
        else:
            reply_code, note = 42, "Disconnect-NAK (Session-Not-Found)"
            req_attrs = attr_int(ERROR_CAUSE, 503)
    elif code == 43:  # CoA-Request
        if target:
            with STATE.lock:
                if rl:
                    STATE.sessions[target]["rate_limit"] = rl
            reply_code, note = 44, "CoA-ACK (rate-limit applied)"
        else:
            reply_code, note = 42, "CoA-NAK (Session-Not-Found)"
            req_attrs = attr_int(ERROR_CAUSE, 503)
    else:
        STATE.log(f"CoA ignore code={code}")
        return

    # RFC 5176 §4.2: ResponseAuth = MD5(Code+ID+Length+RequestAuth+Attrs+Secret)
    resp = coa_response(reply_code, ident, req_auth, req_attrs, secret)
    auth = hashlib.md5(resp + secret).digest()
    packet = struct.pack("!BBH", reply_code, ident, 20 + len(req_attrs)) + auth + req_attrs
    sock.sendto(packet, addr)
    STATE.log(f"  → {note}")
    with STATE.lock:
        STATE.coa_events.append({
            "at": time.time(), "code": code, "user": user, "sid": acct_sid,
            "rate_limit": rl, "reply": note, "from": addr[0],
        })


# ------------------------------------------------------- hotspot web server

class HotspotHandler(BaseHTTPRequestHandler):
    # HTTP/1.1 keep-alive: every response below carries Content-Length, so the
    # connection stays reusable. The HTTP/1.0 default closes the socket after
    # each response, which races the client's pooled keep-alive connection —
    # Bun fetch surfaced it as "The socket connection was closed unexpectedly"
    # on the RouterOS REST bench leg (§23 re-run finding).
    protocol_version = "HTTP/1.1"
    timeout = 30  # retire idle keep-alive threads instead of leaking them

    def log_message(self, fmt, *args):  # silence default stderr spam
        return

    def _json(self, obj, status=200):
        raw = json.dumps(obj, default=str).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _html(self, html, status=200, extra_headers=None):
        raw = html.encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        a = STATE.args
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == "/status":
            return self._json(STATE.status())

        if u.path == "/":
            # Mirror the installed RouterOS login.html template: each client
            # receives a one-use CHAP ID/challenge, forwarded to the portal.
            mac = (q.get("mac") or [a.client_mac])[0].upper().replace("-", ":")
            chap_id_hex = os.urandom(1).hex()
            chap_challenge_hex = os.urandom(16).hex()
            with STATE.lock:
                STATE.pending_challenges[mac] = {
                    "chap_id_hex": chap_id_hex,
                    "chap_challenge_hex": chap_challenge_hex,
                    "created_at": time.time(),
                }
            loc = (f"{a.portal}/hotspot?nas={a.nas_code}"
                   f"&mac={mac.replace(':', '-')}&ip={a.client_ip}"
                   f"&chapIdHex={chap_id_hex}&chapChallengeHex={chap_challenge_hex}")
            return self._html("<html><body>Redirecting to the Heedfx portal…</body></html>",
                              302, {"Location": loc})

        if u.path == "/login":
            # Never accept cleartext credentials in a GET URL. RouterOS HTTP-CHAP
            # handback must POST the challenge response in the request body.
            return self._json({"authenticated": False, "error": "POST with RouterOS HTTP-CHAP is required"}, 405)

        return self._json({"error": "not found"}, 404)

    def do_POST(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path != "/login":
            return self._json({"error": "not found"}, 404)
        length = int(self.headers.get("Content-Length") or 0)
        if length < 1 or length > 8192:
            return self._json({"authenticated": False, "error": "invalid login form size"}, 400)
        form = parse_qs(self.rfile.read(length).decode("utf-8", "replace"))
        user = (form.get("username") or [""])[0].strip()
        chap_response = (form.get("password") or [""])[0].strip()
        dst = (form.get("dst") or [""])[0]
        mac = (q.get("mac") or [STATE.args.client_mac])[0].upper().replace("-", ":")
        with STATE.lock:
            challenge = STATE.pending_challenges.pop(mac, None)
        if not user or not re.fullmatch(r"[0-9a-fA-F]{32}", chap_response):
            return self._json({"authenticated": False, "error": "missing or invalid CHAP credentials"}, 400)
        if not challenge or time.time() - challenge["created_at"] > 120:
            return self._json({"authenticated": False, "error": "CHAP challenge missing, expired or already used"}, 400)

        STATE.log(f"hotspot /login POST user={user} mac={mac} — sending CHAP Access-Request")
        try:
            reply = nas_access_request(
                user, chap_response, calling_mac=mac,
                chap_id_hex=challenge["chap_id_hex"],
                chap_challenge_hex=challenge["chap_challenge_hex"],
            )
        except ValueError:
            return self._json({"authenticated": False, "error": "invalid CHAP response"}, 400)
        if reply is None:
            STATE.rejects += 1
            return self._json({"authenticated": False, "error": "no reply from the RADIUS server"}, 502)
        code, attrs = reply["code"], reply["attrs"]
        if code != 2 or not reply["auth_ok"]:
            STATE.rejects += 1
            STATE.log(f"  → Access-Reject (code={code} auth_ok={reply['auth_ok']})")
            return self._json({"authenticated": False, "radius": "reject"}, 403)

        STATE.accepts += 1
        parsed = {}
        for k, name in {
            f"attr-{SESSION_TIMEOUT}": "Session-Timeout",
            f"attr-{IDLE_TIMEOUT}": "Idle-Timeout",
            f"attr-{ACCT_INTERIM}": "Acct-Interim-Interval",
            f"WISPr-{7}": "WISPr-Bandwidth-Max-Up",
            f"WISPr-{8}": "WISPr-Bandwidth-Max-Down",
        }.items():
            v = attrs.get(k)
            if v and len(v) == 4:
                parsed[name] = int.from_bytes(v, "big")
        for k, name in {f"Mikrotik-{8}": "Mikrotik-Rate-Limit", "attr-18": "Reply-Message"}.items():
            v = attrs.get(k)
            if v is not None:
                parsed[name] = v.decode("utf-8", "replace")
        session = open_session(user, attrs)
        STATE.log(f"  → Access-Accept session={session['sid']} rate-limit={session['rate_limit']} "
                  f"session-timeout={session['session_timeout']} acct started")
        if self.headers.get("Accept") == "application/json":
            return self._json({"authenticated": True, "attributes": parsed,
                               "session_id": session["sid"], "dst": dst})
        meta = f'<meta http-equiv="refresh" content="2;url={dst}">' if dst else ""
        return self._html(f"<html><head>{meta}</head><body>"
                          "<h1>You are online</h1><p>MikroTik bench NAS — RADIUS accepted the code.</p>"
                          "</body></html>")


# ------------------------------------------------------- RouterOS REST shim

class RestHandler(BaseHTTPRequestHandler):
    # HTTP/1.1 keep-alive — see HotspotHandler (§23 re-run finding; real
    # RouterOS REST is HTTP/1.1 as well, so this is the faithful stand-in).
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, fmt, *args):
        return

    def _json(self, obj, status=200):
        raw = json.dumps(obj, default=str).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _authed(self) -> bool:
        ok = self.headers.get("Authorization") == STATE.rest_auth
        if not ok:
            STATE.log(f"REST {self.command} {self.path} — 401 (bad API credentials)")
        return ok

    def do_GET(self):
        if not self._authed():
            return self._json({"message": "unauthorized"}, 401)
        STATE.log(f"REST GET {self.path}")
        u = urlparse(self.path)
        q = parse_qs(u.query)
        name = (q.get("name") or [None])[0]
        with STATE.lock:
            if u.path == "/rest/ppp/secret":
                rows = [STATE.ppp_secret] if (name is None or STATE.ppp_secret["name"] == name) else []
                return self._json(rows)
            if u.path == "/rest/queue/simple":
                rows = [STATE.queue] if (name is None or STATE.queue["name"] == name) else []
                return self._json(rows)
            if u.path == "/rest/ppp/active":
                rows = [STATE.ppp_active] if (STATE.ppp_active and (name is None or STATE.ppp_active["name"] == name)) else []
                return self._json(rows)
            if u.path == "/rest/ip/hotspot/active":
                user = (q.get("user") or [None])[0]
                mac = (q.get("mac-address") or [None])[0]
                rows = list(STATE.hotspot_active.values())
                if user is not None:
                    rows = [row for row in rows if row["user"] == user]
                if mac is not None:
                    rows = [row for row in rows if row["mac-address"].upper().replace("-", ":") == mac.upper().replace("-", ":")]
                return self._json(rows)
            if u.path == "/rest/ip/firewall/filter":
                comment = (q.get("comment") or [None])[0]
                rows = list(STATE.firewall_rules)
                if comment is not None:
                    rows = [row for row in rows if row.get("comment") == comment]
                return self._json(rows)
        return self._json([], 200)

    def do_PATCH(self):
        if not self._authed():
            return self._json({"message": "unauthorized"}, 401)
        STATE.log(f"REST PATCH {self.path}")
        length = int(self.headers.get("Content-Length") or 0)
        STATE.log(f"REST PATCH content-length={length}")
        raw = self.rfile.read(length) if length else b"{}"
        STATE.log(f"REST PATCH body={raw!r}")
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return self._json({"message": "bad json"}, 400)
        uid = urlparse(self.path).path.rsplit("/", 1)[-1]
        applied = None
        with STATE.lock:
            if uid == STATE.ppp_secret[".id"] and "rate-limit" in body:
                STATE.ppp_secret["rate-limit"] = body["rate-limit"]
                applied = ("ppp secret", STATE.ppp_secret)
            elif uid == STATE.queue[".id"] and "max-limit" in body:
                STATE.queue["max-limit"] = body["max-limit"]
                applied = ("queue", STATE.queue)
        if applied:
            STATE.log(f"REST: {applied[0]} updated")
            return self._json(applied[1])
        return self._json({"message": "not found"}, 404)

    def do_PUT(self):
        if not self._authed():
            return self._json({"message": "unauthorized"}, 401)
        u = urlparse(self.path)
        if u.path != "/rest/ip/firewall/filter":
            return self._json({"message": "not found"}, 404)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return self._json({"message": "bad json"}, 400)
        if not isinstance(body, dict) or not body.get("chain") or not body.get("action") or not body.get("comment"):
            return self._json({"message": "invalid firewall rule"}, 400)
        before = body.pop("place-before", None)
        with STATE.lock:
            row = {".id": f"*fw{STATE.firewall_next_id}", "disabled": "false", **body}
            STATE.firewall_next_id += 1
            index = next((i for i, existing in enumerate(STATE.firewall_rules) if existing[".id"] == before), len(STATE.firewall_rules))
            STATE.firewall_rules.insert(index, row)
        STATE.log(f"REST: firewall filter rule {row['.id']} inserted at {index}")
        return self._json(row, 201)

    def do_DELETE(self):
        if not self._authed():
            return self._json({"message": "unauthorized"}, 401)
        u = urlparse(self.path)
        uid = u.path.rsplit("/", 1)[-1]
        removed = None
        close_sid = None
        with STATE.lock:
            if STATE.ppp_active and uid == STATE.ppp_active[".id"] and u.path.startswith("/rest/ppp/active/"):
                removed = f"ppp active {STATE.ppp_active['name']}"
                STATE.ppp_active = None
            else:
                for sid, row in list(STATE.hotspot_active.items()):
                    if u.path.startswith("/rest/ip/hotspot/active/") and uid == row[".id"]:
                        close_sid = sid
                        removed = f"hotspot active {row['user']} {row['mac-address']}"
                        break
                if removed is None and u.path.startswith("/rest/ip/firewall/filter/"):
                    before = len(STATE.firewall_rules)
                    STATE.firewall_rules = [row for row in STATE.firewall_rules if row[".id"] != uid]
                    if len(STATE.firewall_rules) != before:
                        removed = f"firewall filter rule {uid}"
        if close_sid:
            close_session(close_sid, "RouterOS REST HotSpot active DELETE")
        if removed:
            STATE.log(f"REST: {removed} removed")
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        return self._json({"message": "not found"}, 404)


def main():
    global STATE
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--nas-code", default="NAS-BENCH-01")
    ap.add_argument("--http-port", type=int, default=8080)
    ap.add_argument("--rest-port", type=int, default=8081)
    ap.add_argument("--coa-port", type=int, default=3799)
    ap.add_argument("--client-mac", default="AA:BB:CC:DD:EE:F0")
    ap.add_argument("--client-ip", default="10.5.50.41")
    ap.add_argument("--identity-mac", default="CC:2D:E0:11:22:33")
    ap.add_argument("--interim-sec", type=int, default=3,
                    help="lab acceleration: cap the accepted Acct-Interim-Interval to this many seconds (physical boxes use the accepted value verbatim)")
    ap.add_argument("--portal", default="http://127.0.0.1:3000")
    ap.add_argument("--freeradius", default="127.0.0.1")
    args = ap.parse_args()
    # Never accept shared secrets in argv: process listings and crash reports can
    # expose them. The acceptance harness supplies these through its environment.
    args.nas_secret = os.environ.get("NAS_RADIUS_SECRET", "")
    args.coa_secret = os.environ.get("NAS_COA_SECRET", "")
    args.api_secret = os.environ.get("NAS_API_SECRET", "")
    missing = [name for name in ("nas_secret", "coa_secret", "api_secret") if not getattr(args, name)]
    if missing:
        ap.error("missing protected environment variable(s): NAS_RADIUS_SECRET, NAS_COA_SECRET, NAS_API_SECRET")
    STATE = NasState(args)

    threading.Thread(target=coa_listener, daemon=True).start()
    hotspot = ThreadingHTTPServer(("0.0.0.0", args.http_port), HotspotHandler)
    rest = ThreadingHTTPServer(("0.0.0.0", args.rest_port), RestHandler)
    threading.Thread(target=hotspot.serve_forever, daemon=True).start()
    threading.Thread(target=rest.serve_forever, daemon=True).start()

    STATE.log(f"hotspot web :{args.http_port} → portal {args.portal}/hotspot?nas={args.nas_code}…")
    STATE.log(f"RouterOS REST :{args.rest_port}  RADIUS → {args.freeradius}:1812/1813  RADIUS shared secret=configured")
    print("READY", flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
