# Verify successful creative uploads produce durable audit events.
import base64, http.cookiejar, json, urllib.error, urllib.request, uuid

BASE = "http://localhost:3000"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=")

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
    login, status = api(op, "/api/auth/login", {"email": "adebayo.ogundimu@heedfx.ng", "password": "demo123"})
    assert status == 200 and login.get("ok"), ("admin login", status, login)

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
