# 2026-12-01 — advertising CRUD verification probe (edit / update / delete).
# Exercises the round the operator asked for ("I can't edit, update and delete
# advertiser, campaign and placement"): entity edits (name/email/notes,
# budget/window/pricing/targeting), the four-eyes re-review reset, budget
# clearing, and the guarded DELETE actions — including the refusal paths
# (dependencies, LIVE, serving history). Creates one clearly-labelled QA chain
# and removes it at the end (audit-log lines remain, by design).
import json, urllib.request, urllib.error, http.cookiejar, base64, uuid, os, time

BASE = "http://localhost:3000"
DEMO_PASSWORD = os.environ.get("HFX_DEMO_SEED_PASSWORD", "demo123")

def mkopener():
    cj = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def api(op, path, body=None):
    req = urllib.request.Request(BASE + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json", "Origin": BASE})
    try:
        with op.open(req) as r:
            return json.loads(r.read()), r.status
    except urllib.error.HTTPError as e:
        return json.loads(e.read()), e.code


def upload(op, payload, filename="probe.png", content_type="image/png"):
    boundary = "----MWCAdProbe" + uuid.uuid4().hex
    body = (f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n").encode() + payload + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(BASE + "/api/ads/upload", data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Origin": BASE})
    try:
        with op.open(req) as response:
            return json.loads(response.read()), response.status
    except urllib.error.HTTPError as error:
        return json.loads(error.read()), error.code
def cron_cleanup():
    secret = os.environ.get("HOTSPOT_ENFORCEMENT_CRON_SECRET", "")
    assert len(secret) >= 32, "HOTSPOT_ENFORCEMENT_CRON_SECRET is required for cleanup verification"
    req = urllib.request.Request(BASE + "/api/cron/ad-creative-cleanup", data=b"",
        headers={"Authorization": "Bearer " + secret}, method="POST")
    try:
        with urllib.request.urlopen(req) as response:
            return json.loads(response.read()), response.status
    except urllib.error.HTTPError as error:
        return json.loads(error.read()), error.code

def login(email):
    op = mkopener()
    d, s = api(op, "/api/auth/login", {"email": email, "password": DEMO_PASSWORD})
    assert s == 200 and d.get("ok"), (email, s, d)
    return op

def err(d):
    return (d.get("error") or {}).get("message", "")

ADEBAYO = "adebayo.ogundimu@heedfx.ng"   # SUPER_ADMIN, advertising.write
AMAKA = "amaka.eze@heedfx.ng"            # MARKETING_MANAGER, second reviewer
results = []
def check(label, cond, detail=""):
    results.append((label, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + label + ("  | " + str(detail)[:130] if detail else ""))

admin = login(ADEBAYO)
reviewer = login(AMAKA)

# ---- 0. creative upload validation ------------------------------------------
valid_png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==")
upload_data, upload_status = upload(admin, valid_png)
uploaded_url = (upload_data.get("data") or {}).get("url")
check("valid PNG upload returns a same-origin WebP asset", upload_status == 200
      and isinstance(uploaded_url, str) and uploaded_url.startswith("/uploads/ads/ad-")
      and uploaded_url.endswith(".webp")
      and (upload_data.get("data") or {}).get("contentType") == "image/webp", upload_data)
if upload_status != 200 or not isinstance(uploaded_url, str):
    print("ABORT: valid PNG fixture did not produce a creative URL; skipping dependent CRUD checks")
    raise SystemExit(1)
bad_upload, bad_upload_status = upload(admin, b"not an image", filename="bad.png")
check("invalid image bytes are rejected with validation", bad_upload_status == 400
      and "image" in err(bad_upload).lower(), err(bad_upload))

# ---- 1. advertiser edit + guarded delete ------------------------------------
d, s = api(admin, "/api/advertising", {"action": "CREATE_ADVERTISER", "name": "QA CRUD Probe", "contactEmail": "crud.probe@example.com"})
adv_id = d["data"]["advertiser"]["id"]
check("QA advertiser created", s == 201, adv_id)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_ADVERTISER", "advertiserId": adv_id,
    "name": "QA CRUD Probe Renamed", "contactEmail": "renamed.probe@example.com", "notes": "CRUD round QA row"})
check("advertiser edit (name + contactEmail + notes) works", s == 200, d.get("data", {}).get("advertiser", {}))
d, s = api(admin, "/api/advertising")
row = next((a for a in d["data"]["advertisers"] if a["id"] == adv_id), None)
check("GET reflects the advertiser edit", bool(row) and row["name"] == "QA CRUD Probe Renamed"
      and row["contactEmail"] == "renamed.probe@example.com" and row["notes"] == "CRUD round QA row")
d, s = api(admin, "/api/advertising", {"action": "UPDATE_ADVERTISER", "advertiserId": adv_id, "status": "ACTIVE"})
check("activate advertiser (PROSPECT -> ACTIVE) — campaigns require an ACTIVE advertiser", s == 200
      and d["data"]["advertiser"]["status"] == "ACTIVE", s)

d, s = api(admin, "/api/advertising", {"action": "CREATE_CAMPAIGN", "advertiserId": adv_id,
    "name": "QA CRUD campaign", "pricingModel": "CPM", "cpmNaira": 25, "budgetNaira": 100})
cid = d["data"]["campaign"]["id"]
check("QA campaign created (PENDING_APPROVAL)", s == 201 and d["data"]["campaign"]["status"] == "PENDING_APPROVAL", cid)
d, s = api(admin, "/api/advertising", {"action": "DELETE_ADVERTISER", "advertiserId": adv_id})
check("DELETE_ADVERTISER refused while a campaign remains", s == 400 and "campaign(s)" in err(d), err(d))

# ---- 2. campaign edit + re-review reset + budget clearing --------------------
d, s = api(admin, "/api/advertising", {"action": "CREATE_PLACEMENT", "campaignId": cid,
    "name": "QA creative", "surface": "CAPTIVE_PORTAL",
    "creativeTitle": "CRUD probe banner", "creativeBody": "Verify the CRUD round.", "creativeImageUrl": uploaded_url})
pid = d["data"]["placement"]["id"]
check("QA placement created (PENDING_APPROVAL)", s == 201, pid)
d, s = api(admin, "/api/advertising")
p_uploaded = next((p for a in d["data"]["advertisers"] for camp in a["campaigns"] for p in camp["placements"] if p["id"] == pid), None)
check("uploaded banner is attached to placement and returned by GET", bool(p_uploaded) and p_uploaded.get("creativeImageUrl") == uploaded_url, (p_uploaded or {}).get("creativeImageUrl"))

# An aged asset must remain while a placement references it.
asset_path = os.path.join("public", uploaded_url.lstrip("/"))
asset_exists = os.path.isfile(asset_path)
if asset_exists:
    aged = time.time() - (31 * 24 * 60 * 60)
    os.utime(asset_path, (aged, aged))
cleanup_data, cleanup_status = cron_cleanup()
check("30-day cleanup preserves an old creative still referenced by a placement",
      asset_exists and cleanup_status == 200 and os.path.isfile(asset_path), cleanup_data)
# Four-eyes placement edit round: a second reviewer approves; a creative edit
# must clear the old approval stamp and return the placement to review.
d, s = api(reviewer, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("second reviewer approves placement", s == 200 and d["data"]["placement"]["status"] == "ACTIVE", s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_PLACEMENT", "placementId": pid,
    "creativeTitle": "CRUD probe banner revised", "creativeBody": "Verify placement edit and re-review."})
check("placement creative edit returns it to PENDING_APPROVAL", s == 200
      and d["data"]["placement"]["status"] == "PENDING_APPROVAL" and d["data"]["placement"]["reReview"] is True, d.get("data", {}).get("placement"))
d, s = api(admin, "/api/advertising")
p_row = next((p for a in d["data"]["advertisers"] for camp in a["campaigns"] for p in camp["placements"] if p["id"] == pid), None)
check("placement edit clears stale approvedBy / approvedAt stamps", bool(p_row)
      and p_row.get("approvedBy") is None and p_row.get("approvedAt") is None)
d, s = api(reviewer, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("second reviewer can re-approve edited placement", s == 200 and d["data"]["placement"]["status"] == "ACTIVE", s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_PLACEMENT", "placementId": pid, "creativeImageUrl": None})
check("removing an uploaded banner returns an approved placement to review", s == 200
      and d["data"]["placement"]["status"] == "PENDING_APPROVAL", d.get("data", {}).get("placement"))
d, s = api(admin, "/api/advertising")
p_row = next((p for a in d["data"]["advertisers"] for camp in a["campaigns"] for p in camp["placements"] if p["id"] == pid), None)
check("GET confirms the banner was removed", bool(p_row) and p_row.get("creativeImageUrl") is None, (p_row or {}).get("creativeImageUrl"))
d, s = api(reviewer, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("second reviewer approves the banner removal", s == 200 and d["data"]["placement"]["status"] == "ACTIVE", s)

d, s = api(admin, "/api/advertising", {"action": "UPDATE_CAMPAIGN", "campaignId": cid,
    "pricingModel": "CPC", "cpcNaira": 0.5, "cpmNaira": None, "name": "QA CRUD campaign v2", "budgetNaira": 150})
read_data, get_status = api(admin, "/api/advertising")
camp = next((c for a in read_data["data"]["advertisers"] for c in a["campaigns"] if c["id"] == cid), None)
check("CPM to CPC edit stores the selected model and rate", s == 200 and get_status == 200 and bool(camp)
      and camp["pricingModel"] == "CPC" and camp["cpcNaira"] == 0.5 and camp["cpmNaira"] is None, camp)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_CAMPAIGN", "campaignId": cid,
    "pricingModel": "CPM", "cpmNaira": 25, "cpcNaira": None})
read_data, get_status = api(admin, "/api/advertising")
camp = next((c for a in read_data["data"]["advertisers"] for c in a["campaigns"] if c["id"] == cid), None)
check("CPC to CPM edit clears the previous CPC rate", s == 200 and get_status == 200 and bool(camp)
      and camp["pricingModel"] == "CPM" and camp["cpmNaira"] == 25 and camp["cpcNaira"] is None, camp)
check("campaign edit on PENDING_APPROVAL: applied, no re-review needed", s == 200 and d["data"]["campaign"]["reReview"] == False, d["data"]["campaign"])
d, s = api(admin, "/api/advertising")
row = next((a for a in d["data"]["advertisers"] if a["id"] == adv_id), None)
camp = row["campaigns"][0] if row and row["campaigns"] else None
check("GET reflects the campaign edit (name + budget 150)", bool(camp) and camp["name"] == "QA CRUD campaign v2" and camp["budgetNaira"] == 150,
      (camp or {}).get("budgetNaira"))
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "APPROVED"})
check("second reviewer approves the campaign", s == 200 and d["data"]["campaign"]["status"] == "APPROVED", s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_CAMPAIGN", "campaignId": cid, "budgetNaira": 200})
check("material edit on APPROVED campaign resets it to PENDING_APPROVAL (four-eyes)", s == 200
      and d["data"]["campaign"]["status"] == "PENDING_APPROVAL" and d["data"]["campaign"]["reReview"] == True, d["data"]["campaign"])
d, s = api(admin, "/api/advertising")
camp_row = next((c for a in d["data"]["advertisers"] for c in a["campaigns"] if c["id"] == cid), None)
check("campaign edit clears stale approvedBy / approvedAt stamps", bool(camp_row)
      and camp_row.get("approvedBy") is None and camp_row.get("approvedAt") is None)
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "APPROVED"})
check("re-approved after edit", s == 200, s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_CAMPAIGN", "campaignId": cid, "budgetNaira": None})
check("budgetNaira null clears the cap (uncapped), edit resets review again", s == 200
      and d["data"]["campaign"]["status"] == "PENDING_APPROVAL", d["data"]["campaign"])
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "APPROVED"})
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "LIVE"})
check("campaign goes LIVE (uncapped, spend 0)", s == 200 and d["data"]["campaign"]["status"] == "LIVE", s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_CAMPAIGN", "campaignId": cid, "name": "x"})
check("campaign edit refused while LIVE (pause first)", s == 400 and "pause" in err(d), err(d))
d, s = api(admin, "/api/advertising", {"action": "DELETE_CAMPAIGN", "campaignId": cid})
check("DELETE_CAMPAIGN refused while LIVE", s == 400 and "LIVE" in err(d), err(d))
d, s = api(admin, "/api/advertising", {"action": "DELETE_PLACEMENT", "placementId": pid})
check("DELETE_PLACEMENT refused while its campaign is LIVE", s == 400 and "LIVE" in err(d), err(d))
d, s = api(admin, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "PAUSED"})
check("pause for the pause-then-edit flow", s == 200, s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_CAMPAIGN", "campaignId": cid, "name": "QA CRUD campaign v3"})
check("PAUSED campaign is editable (was a dead end before this round)", s == 200
      and d["data"]["campaign"]["status"] == "PENDING_APPROVAL", d["data"]["campaign"])
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "REJECTED"})
check("reviewer can reject the resubmitted campaign", s == 200 and d["data"]["campaign"]["status"] == "REJECTED", s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_CAMPAIGN", "campaignId": cid, "name": "QA CRUD campaign resubmitted"})
check("editing a REJECTED campaign resubmits it to PENDING_APPROVAL", s == 200
      and d["data"]["campaign"]["status"] == "PENDING_APPROVAL" and d["data"]["campaign"]["reReview"] is True, d.get("data", {}).get("campaign"))

# ---- 3. blocked deletes against real serving history (non-destructive) ------
d, s = api(admin, "/api/advertising")
hist = [(a["name"], c["name"], p["id"], p["impressions"], p["clicks"])
        for a in d["data"]["advertisers"] for c in a["campaigns"] for p in c["placements"]
        if p["impressions"] > 0 or p["clicks"] > 0]
if hist:
    an, cn, hpid, imps, clicks = hist[0]
    d, s = api(admin, "/api/advertising", {"action": "DELETE_PLACEMENT", "placementId": hpid})
    check(f"DELETE_PLACEMENT refused on real serving history ({imps} impr / {clicks} clicks)", s == 400 and "serving history" in err(d), f"{an}/{cn}: " + err(d))
else:
    check("DELETE_PLACEMENT serving-history refusal", True, "SKIP — no served placement exists on this DB")

# ---- 4. cleanup chain: placement -> campaign -> advertiser -------------------
d, s = api(admin, "/api/advertising", {"action": "DELETE_PLACEMENT", "placementId": pid})
check("DELETE_PLACEMENT succeeds (no history, campaign not LIVE)", s == 200, err(d))
d, s = api(admin, "/api/advertising", {"action": "DELETE_PLACEMENT", "placementId": pid})
check("second delete of the same placement -> NOT_FOUND", s == 404, s)
d, s = api(admin, "/api/advertising", {"action": "DELETE_CAMPAIGN", "campaignId": cid})
check("DELETE_CAMPAIGN succeeds once placements are gone", s == 200, err(d))
d, s = api(admin, "/api/advertising", {"action": "DELETE_ADVERTISER", "advertiserId": adv_id})
check("DELETE_ADVERTISER succeeds once campaigns are gone", s == 200, err(d))
cleanup_data, cleanup_status = cron_cleanup()
check("30-day cleanup removes the now-unreferenced generated creative",
      cleanup_status == 200 and not os.path.exists(asset_path), cleanup_data)

# Every business mutation and its audit event must commit together. Query the
# audit API after the full CRUD lifecycle; these rows must survive entity deletes.
adv_audit, adv_audit_status = api(admin, "/api/audit?q=" + adv_id)
camp_audit, camp_audit_status = api(admin, "/api/audit?q=" + cid)
place_audit, place_audit_status = api(admin, "/api/audit?q=" + pid)
adv_actions = {x.get("action") for x in (adv_audit.get("data") or {}).get("logs", [])}
camp_actions = {x.get("action") for x in (camp_audit.get("data") or {}).get("logs", [])}
place_actions = {x.get("action") for x in (place_audit.get("data") or {}).get("logs", [])}
check("advertiser create, update and delete all have durable audit rows",
      adv_audit_status == 200 and {"ADVERTISER_CREATE", "ADVERTISER_STATUS", "ADVERTISER_DELETE"}.issubset(adv_actions), adv_actions)
check("campaign create, update, approval, status and delete all have durable audit rows",
      camp_audit_status == 200 and {"CAMPAIGN_CREATE", "CAMPAIGN_UPDATE", "CAMPAIGN_STATUS", "CAMPAIGN_DELETE"}.issubset(camp_actions), camp_actions)
check("placement create, update, approval and delete all have durable audit rows",
      place_audit_status == 200 and {"PLACEMENT_CREATE", "PLACEMENT_UPDATE", "PLACEMENT_STATUS", "PLACEMENT_DELETE"}.issubset(place_actions), place_actions)
d, s = api(admin, "/api/advertising")
gone = not any(a["id"] == adv_id for a in d["data"]["advertisers"])
check("GET confirms the QA chain is fully removed", gone)

# ---- 5. blocked delete against an existing advertiser (non-destructive) ------
d, s = api(admin, "/api/advertising")
withc = next((a for a in d["data"]["advertisers"] if a["campaigns"]), None)
if withc:
    d, s = api(admin, "/api/advertising", {"action": "DELETE_ADVERTISER", "advertiserId": withc["id"]})
    check(f"DELETE_ADVERTISER refused on a real advertiser with campaigns ({withc['name']})", s == 400 and "campaign(s)" in err(d), err(d))
else:
    check("DELETE_ADVERTISER dependency refusal", True, "SKIP — no advertiser with campaigns exists")

fails = [r for r in results if not r[1]]
print(f"\nCRUD VERIFY: {len(results) - len(fails)} PASS / {len(fails)} FAIL")
raise SystemExit(1 if fails else 0)
