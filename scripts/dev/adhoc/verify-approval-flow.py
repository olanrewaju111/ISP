# 2026-11-29 — approval-flow verification probe (advertiser / placement / campaign).
# Exercises the NEW legal-transition state machines, four-eyes rules, approval
# stamps and content-readiness preconditions against the live dev server.
# Read-mostly: creates one clearly-labelled QA advertiser chain and removes its
# rows at the end (audit-log lines remain, by design).
import json, sqlite3, urllib.request, http.cookiejar, sys

BASE = "http://localhost:3000"
CID_TORONTO = "cmx1eljoj000cqrw750qicjdg"  # operator's stuck APPROVED campaign (createdBy = Adebayo)

def mkopener():
    cj = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def api(op, path, body=None):
    req = urllib.request.Request(BASE + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json"})
    try:
        with op.open(req) as r:
            return json.loads(r.read()), r.status
    except urllib.error.HTTPError as e:
        return json.loads(e.read()), e.code

def login(email):
    op = mkopener()
    d, s = api(op, "/api/auth/login", {"email": email, "password": "demo123"})
    assert s == 200 and d.get("ok"), (email, s, d)
    return op

ADEBAYO = "adebayo.ogundimu@heedfx.ng"   # SUPER_ADMIN, holds advertising.write
AMAKA = "amaka.eze@heedfx.ng"            # MARKETING_MANAGER, the second reviewer
results = []
def check(label, cond, detail=""):
    results.append((label, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + label + ("  | " + str(detail)[:120] if detail else ""))

admin = login(ADEBAYO)
reviewer = login(AMAKA)

# ---- 1. advertiser lifecycle -------------------------------------------------
d, s = api(admin, "/api/advertising", {"action": "CREATE_ADVERTISER", "name": "QA Approvals Nov", "contactEmail": "qa.approvals@example.com"})
qa_id = d["data"]["advertiser"]["id"]
check("create advertiser -> PROSPECT (creation-time status no longer settable)", d["data"]["advertiser"]["status"] == "PROSPECT", s)
d, s = api(admin, "/api/advertising", {"action": "CREATE_ADVERTISER", "name": "QA Bad", "status": "ACTIVE"})
check("CREATE_ADVERTISER with status=ACTIVE rejected", s == 400, d.get("error", {}).get("message"))
d, s = api(admin, "/api/advertising", {"action": "UPDATE_ADVERTISER", "advertiserId": qa_id, "status": "PAUSED"})
check("illegal jump PROSPECT->PAUSED rejected by transition machine", s == 400, d.get("error", {}).get("message"))
d, s = api(admin, "/api/advertising", {"action": "UPDATE_ADVERTISER", "advertiserId": qa_id, "name": "QA Approvals Nov Renamed", "contactEmail": "renamed@example.com"})
check("advertiser name/email edit works (was impossible before)", s == 200, d.get("data", {}).get("advertiser", {}).get("name"))
d, s = api(admin, "/api/advertising", {"action": "UPDATE_ADVERTISER", "advertiserId": qa_id, "status": "ACTIVE"})
check("activate advertiser (the advertiser approval step)", s == 200 and d["data"]["advertiser"]["status"] == "ACTIVE", s)

# ---- 2. campaign four-eyes + content readiness -------------------------------
d, s = api(admin, "/api/advertising", {"action": "CREATE_CAMPAIGN", "advertiserId": qa_id, "name": "QA campaign", "pricingModel": "CPM", "cpmNaira": 25, "budgetNaira": 100})
cid = d["data"]["campaign"]["id"]
check("create campaign -> PENDING_APPROVAL", d["data"]["campaign"]["status"] == "PENDING_APPROVAL", s)
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "APPROVED"})
check("approve blocked while campaign has NO creative placement", s == 400, d.get("error", {}).get("message"))
d, s = api(admin, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "APPROVED"})
check("creator cannot self-approve (four-eyes, 409)", s == 409, d.get("error", {}).get("message"))

d, s = api(admin, "/api/advertising", {"action": "CREATE_PLACEMENT", "campaignId": cid, "name": "QA creative", "surface": "CAPTIVE_PORTAL"})
pid = d["data"]["placement"]["id"]
d, s = api(reviewer, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("placement approve blocked with no creative text", s == 400, d.get("error", {}).get("message"))
d, s = api(admin, "/api/advertising", {"action": "UPDATE_PLACEMENT", "placementId": pid, "creativeTitle": "QA banner title", "creativeBody": "QA banner body copy.", "targetUrl": "https://example.com/qa"})
check("UPDATE_PLACEMENT sets creative (edit action is new)", s == 200 and d["data"]["placement"]["status"] == "PENDING_APPROVAL", d.get("data"))
d, s = api(admin, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("creative author cannot self-approve placement (four-eyes, 409)", s == 409, d.get("error", {}).get("message"))
d, s = api(reviewer, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("second reviewer approves placement -> ACTIVE", s == 200 and d["data"]["placement"]["status"] == "ACTIVE", s)
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "APPROVED"})
check("second reviewer approves campaign (content ready now)", s == 200 and d["data"]["campaign"]["status"] == "APPROVED", s)

# ---- 3. pause/resume is NOT approval-grade (campaign still APPROVED: editable) ---
d, s = api(admin, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "PAUSED"})
check("creator may PAUSE an approved placement (management action)", s == 200, s)
d, s = api(admin, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("creator may RESUME an approved placement (no four-eyes on resume)", s == 200, s)
d, s = api(admin, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("illegal transition ACTIVE->ACTIVE rejected", s == 400, d.get("error", {}).get("message"))

# ---- 4. content edit invalidates approval (campaign APPROVED -> editable) --------
d, s = api(admin, "/api/advertising", {"action": "UPDATE_PLACEMENT", "placementId": pid, "creativeBody": "QA body v2 — changed."})
check("content edit on approved placement resets to PENDING_APPROVAL", s == 200 and d["data"]["placement"]["reReview"] is True, d.get("data"))
d, s = api(reviewer, "/api/advertising", {"action": "SET_PLACEMENT_STATUS", "placementId": pid, "status": "ACTIVE"})
check("re-approval after content change works", s == 200, s)

# ---- 5. go live, then verify the content freeze ---------------------------------
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": cid, "status": "LIVE"})
check("second reviewer goes the campaign LIVE", s == 200 and d["data"]["campaign"]["status"] == "LIVE", s)
d, s = api(admin, "/api/advertising", {"action": "UPDATE_PLACEMENT", "placementId": pid, "creativeBody": "QA body v3 — must be refused."})
check("content edit FROZEN on a LIVE campaign (pause first)", s == 400, d.get("error", {}).get("message"))

d, s = api(admin, "/api/advertising")
row = None
for a in d["data"]["advertisers"]:
    for c in a["campaigns"]:
        if c["id"] == cid:
            for p in c["placements"]:
                if p["id"] == pid:
                    row = (c, p)
check("approval stamps persisted (approvedBy = reviewer, not creator)", row and row[0]["approvedBy"] and row[1]["approvedBy"] and row[0]["approvedBy"] != "cmwjwn9bg000rsk6jnos08y01", (row[0]["approvedBy"], row[1]["approvedBy"]) if row else None)

# ---- 6. unblock the operator's real stuck items (idempotent) ---------------------
d, s = api(reviewer, "/api/advertising", {"action": "SET_STATUS", "campaignId": CID_TORONTO, "status": "LIVE"})
if s == 200:
    check("Amaka can go-live the operator's own campaign (Toronto) — deadlock broken", d["data"]["campaign"]["status"] == "LIVE", d.get("data"))
else:
    d0, _ = api(reviewer, "/api/advertising")
    st = next((c["status"] for a in d0["data"]["advertisers"] for c in a["campaigns"] if c["id"] == CID_TORONTO), "?")
    check("Amaka can go-live the operator's own campaign (Toronto) — deadlock broken", s == 400 and st == "LIVE", (s, st))

# ---- cleanup QA rows (audit-log lines remain by design) -------------------------
c = sqlite3.connect("db/custom.db")
c.execute("DELETE FROM AdvertisementPlacement WHERE id=?", (pid,))
c.execute("DELETE FROM AdvertisingCampaign WHERE id=?", (cid,))
c.execute("DELETE FROM Advertiser WHERE id=?", (qa_id,))
c.commit()
print("cleanup: QA campaign/placement/advertiser rows removed")

fails = [r for r in results if not r[1]]
print(f"\n{len(results) - len(fails)}/{len(results)} checks passed")
sys.exit(1 if fails else 0)
