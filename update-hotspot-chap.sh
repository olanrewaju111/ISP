#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="/opt/myworldconnect/ISP"
cd "$ROOT"

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$ROOT/backups/hotspot-chap-$STAMP"

FILES=(
  "src/lib/aaa/radius.ts"
  "src/app/api/aaa/radius/authorize/route.ts"
  "infra/freeradius/etc/mods-enabled/rest"
  "infra/freeradius/etc/sites-enabled/heedfx"
)

echo "== myWorldConnect Hotspot CHAP update =="

for file in "${FILES[@]}"; do
    [[ -f "$file" ]] || {
        echo "ERROR: Missing file: $file"
        exit 1
    }
done

mkdir -p "$BACKUP"

for file in "${FILES[@]}"; do
    mkdir -p "$BACKUP/$(dirname "$file")"
    cp -a "$file" "$BACKUP/$file"
done

echo "Backups created: $BACKUP"

python3 <<'PY'
from pathlib import Path

def replace_once(path, old, new, label):
    p = Path(path)
    text = p.read_text()
    count = text.count(old)
    if count != 1:
        raise SystemExit(
            f"ABORT: {label}: expected exactly one match, found {count} in {path}"
        )
    p.write_text(text.replace(old, new, 1))
    print(f"Updated: {label}")

# 1. Allow the application to distinguish PAP and CHAP.
replace_once(
    "src/lib/aaa/radius.ts",
    '''export type RadiusAuthorizeRequest = {
  userName: string;
  password: string;
  nasIdentifier: string;''',
    '''export type RadiusAuthorizeRequest = {
  userName: string;
  password?: string;
  authMethod?: "PAP" | "CHAP";
  nasIdentifier: string;''',
    "RadiusAuthorizeRequest"
)

# 2. Voucher password check: retain PAP verification, defer CHAP verification
# to FreeRADIUS chap using the returned Cleartext-Password.
replace_once(
    "src/lib/aaa/radius.ts",
    '''    if (!req.password || req.password !== voucher.code) {
      return { accept: false, reason: "BAD_PASSWORD" };
    }''',
    '''    if (
      req.authMethod !== "CHAP" &&
      (!req.password || !timingSafeStrEq(req.password, voucher.code))
    ) {
      return { accept: false, reason: "BAD_PASSWORD" };
    }''',
    "Voucher PAP/CHAP credential handling"
)

# 3. Subscriber password check.
replace_once(
    "src/lib/aaa/radius.ts",
    '''  if (!timingSafeStrEq(req.password, service.radiusSecret)) {''',
    '''  if (
    req.authMethod !== "CHAP" &&
    (!req.password || !timingSafeStrEq(req.password, service.radiusSecret))
  ) {''',
    "Subscriber PAP/CHAP credential handling"
)

# 4. Pass authentication method from REST request body to business logic.
replace_once(
    "src/app/api/aaa/radius/authorize/route.ts",
    '''    password: String(body.password ?? body["Cleartext-Password"] ?? body["Password"] ?? "").slice(0, 128),
    nasIdentifier:''',
    '''    password: String(body.password ?? body["Cleartext-Password"] ?? body["Password"] ?? "").slice(0, 128),
    authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
    nasIdentifier:''',
    "REST API authentication method"
)

# 5. Send authentication method to the application from FreeRADIUS.
replace_once(
    "infra/freeradius/etc/mods-enabled/rest",
    '''data = '{"userName":"%{User-Name}","password":"%{User-Password}","nasIdentifier":"%{NAS-Identifier}","calledStationId":"%{Called-Station-Id}","callingStationId":"%{Calling-Station-Id}"}' ''',
    '''data = '{"userName":"%{User-Name}","password":"%{User-Password}","authMethod":"%{control:Tmp-String-0}","nasIdentifier":"%{NAS-Identifier}","calledStationId":"%{Called-Station-Id}","callingStationId":"%{Calling-Station-Id}"}' ''',
    "REST authorize JSON mapping"
)

# 6. Mark CHAP/PAP before REST is called.
replace_once(
    "infra/freeradius/etc/sites-enabled/heedfx",
    '''    authorize {
        preprocess
        update control {''',
    '''    authorize {
        preprocess

        if (&CHAP-Password) {
            update control {
                &Tmp-String-0 := "CHAP"
            }
        }
        else {
            update control {
                &Tmp-String-0 := "PAP"
            }
        }

        chap

        update control {''',
    "FreeRADIUS authorize CHAP detection"
)

# 7. Add CHAP authentication handler while retaining PAP.
replace_once(
    "infra/freeradius/etc/sites-enabled/heedfx",
    '''    authenticate {
        pap
    }''',
    '''    authenticate {
        Auth-Type CHAP {
            chap
        }

        Auth-Type PAP {
            pap
        }
    }''',
    "FreeRADIUS CHAP/PAP authenticate handlers"
)

print("\\nAll expected replacements completed.")
PY

echo
echo "== Review changes =="

git diff -- \
  src/lib/aaa/radius.ts \
  src/app/api/aaa/radius/authorize/route.ts \
  infra/freeradius/etc/mods-enabled/rest \
  infra/freeradius/etc/sites-enabled/heedfx

echo
echo "== Update staged for review =="
echo "Backup: $BACKUP"
echo "No services have been restarted."
