#!/usr/bin/env python3
"""Scratch probe — replicate src/lib/gateway.ts buildCoaPacket byte-for-byte,
send it to the sim's CoA listener, print the raw attr walk the sim would do."""
import hashlib, hmac, os, socket, struct, sys

SECRET = (os.environ.get("NAS_COA_SECRET") or os.environ.get("NAS_RADIUS_SECRET") or "").encode()
if not SECRET:
    raise SystemExit("set NAS_COA_SECRET (or NAS_RADIUS_SECRET for MikroTik) in the protected environment; do not pass secrets on the command line")


def attr(t: int, v: bytes) -> bytes:
    return bytes([t, 2 + len(v)]) + v


def attr_str(t: int, s: str) -> bytes:
    return attr(t, s.encode()[:253])


def vsa_rate(dl: int, ul: int) -> bytes:
    rate = f"{dl}/{ul}".encode()
    inner = (14988).to_bytes(4, "big") + attr(8, rate)
    return attr(26, inner)


code = 43
attrs = attr_str(1, "AA:BB:CC:DD:EE:F0") + attr_str(44, "hfx-1795096040-dfe6ee") + vsa_rate(8192, 2048)
ma_attr = bytes([80, 18]) + b"\x00" * 16
authenticator = os.urandom(16)
head = bytes([code, 0, 0, 0])  # code + identifier + length placeholder (4 bytes)
pkt = head + authenticator + attrs + ma_attr
pkt = pkt[:2] + struct.pack("!H", len(pkt)) + pkt[4:]
mac = hmac.new(SECRET, pkt, hashlib.md5).digest()
pkt = pkt[:-16] + mac                          # HMAC written INTO the packet

print("attrs walk:", " ".join(f"{b[i]}/{b[i+1]}" for i in range(0, len(attrs), 1) if False))
i = 0
while i + 2 <= len(attrs):
    t, l = attrs[i], attrs[i + 1]
    print(f"  attr {t} len {l}")
    i += l

host, port = sys.argv[1], int(sys.argv[2])
print(f"--- sending RFC-compliant CoA-Request to {host}:{port}")
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3)
s.sendto(pkt, (host, port))
try:
    r = s.recvfrom(4096)[0]
    print("reply code:", r[0], "hex:", r.hex())
except socket.timeout:
    print("no reply")
