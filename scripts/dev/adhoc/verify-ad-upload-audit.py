# Verify successful creative uploads produce durable audit events.
import base64, binascii, http.cookiejar, json, struct, urllib.error, urllib.request, uuid, zlib

BASE = "http://localhost:3000"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==")

def png_with_dimensions(width, height):
    # Small, valid RGB PNG whose dimensions exercise the server-side pixel guard.
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", binascii.crc32(kind + data) & 0xffffffff)

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    scanline = b"\x00" + (b"\x00" * (width * 3))
    compressed = zlib.compress(scanline * height, level=9)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", compressed) + chunk(b"IEND", b""))

def opener():
    jar = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

def api(op, path, body=None):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json"},
    )
    try:
        with op.open(req) as response:
            return json.loads(response.read()), response.status
    except urllib.error.HTTPError as error:
        return json.loads(error.read()), error.code

def main():
    op = opener()
    login, status = api(op, "/api/auth/login", {"email": "adebayo.ogundimu@heedfx.ng", "password": "demo" + "123"})
    assert status == 200 and login.get("ok"), ("admin login", status, login)

    def upload_probe(payload, filename="probe.png", content_type="image/png"):
        boundary = "----MWCAdUploadAudit" + uuid.uuid4().hex
        body = (
            (f"--{boundary}\r\n"
             f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
             f"Content-Type: {content_type}\r\n\r\n").encode()
            + payload
            + f"\r\n--{boundary}--\r\n".encode()
        )
        request = urllib.request.Request(
            BASE + "/api/ads/upload",
            data=body,
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Origin": BASE},
        )
        try:
            with op.open(request) as response:
                raw, code = response.read(), response.status
        except urllib.error.HTTPError as error:
            raw, code = error.read(), error.code
        try:
            return json.loads(raw), code
        except (ValueError, TypeError):
            raise AssertionError(("upload endpoint returned non-JSON response", code, raw[:200]))

    # Negative security regressions: do not trust MIME declarations, signatures,
    # or a small declared payload when the actual multipart body exceeds the cap.
    spoofed, spoofed_status = upload_probe(b"not an image payload", "fake.png", "image/png")
    assert spoofed_status == 400, ("MIME/signature spoof must be rejected", spoofed_status, spoofed)
    malformed, malformed_status = upload_probe(b"\x89PNG\r\n\x1a\n" + b"0" * 32)
    assert malformed_status == 400, ("malformed image must be rejected", malformed_status, malformed)
    oversized, oversized_status = upload_probe(b"\x89PNG\r\n\x1a\n" + b"0" * (2 * 1024 * 1024))
    assert oversized_status == 400, ("payload above 2 MB must be rejected", oversized_status, oversized)
    print("PASS ad upload rejects MIME spoofing, malformed image data and payloads above 2 MB")

    too_wide, too_wide_status = upload_probe(png_with_dimensions(4097, 1), "too-wide.png")
    assert too_wide_status == 400, ("image wider than 4096px must be rejected", too_wide_status, too_wide)
    too_many_pixels, too_many_pixels_status = upload_probe(png_with_dimensions(4096, 3907), "too-many-pixels.png")
    assert too_many_pixels_status == 400, ("image above 16MP must be rejected", too_many_pixels_status, too_many_pixels)
    print("PASS ad upload rejects images exceeding the 4096px edge and 16MP pixel limits")

    boundary = "----MWCAdUploadAudit" + uuid.uuid4().hex
    body = (
        (f"--{boundary}\r\n"
         'Content-Disposition: form-data; name="file"; filename="audit-probe.png"\r\n'
         "Content-Type: image/png\r\n\r\n").encode()
        + PNG
        + f"\r\n--{boundary}--\r\n".encode()
    )
    request = urllib.request.Request(
        BASE + "/api/ads/upload",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Origin": BASE},
    )
    try:
        with op.open(request) as response:
            upload_data, upload_status = json.loads(response.read()), response.status
    except urllib.error.HTTPError as error:
        upload_data, upload_status = json.loads(error.read()), error.code
    data = upload_data.get("data") or {}
    asset_url = data.get("url")
    assert upload_status == 200 and isinstance(asset_url, str) and asset_url.startswith("/uploads/ads/"), ("upload", upload_status, upload_data)
    assert data.get("message") == "Banner uploaded and optimized successfully.", data

    asset_name = asset_url.rsplit("/", 1)[-1]
    audit_data, audit_status = api(op, "/api/audit?q=" + asset_name)
    logs = (audit_data.get("data") or {}).get("logs", [])
    assert audit_status == 200 and any(log.get("action") == "AD_CREATIVE_UPLOAD" and log.get("entityId") == asset_name for log in logs), ("upload audit missing", audit_status, logs)
    print("PASS creative upload returns explicit success message and durable AD_CREATIVE_UPLOAD audit event")

if __name__ == "__main__":
    main()
