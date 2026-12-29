# Heedfx ISP — Developer Runbook

Covers the three workstreams delivered in this round: (1) Flutterwave payment
provider adapter wiring, (2) FreeRADIUS REST module against a lab NAS, and
(3) the Phase 4 customer mobile app. Every command below was executed against
the running dev stack on 2026-11-17; results are in
`download/Heedfx_Verification_Evidence.md`.

---

## 1. Flutterwave — wiring the real key

### What is in place

- `src/lib/payments/flutterwave.ts` — the real provider adapter
  (FR-PAY-001/002/003/006/007). Credentials are read from the environment
  **only** — never hardcoded, never logged, never returned by any API.
- `src/lib/payments/index.ts` — adapter registry (`FLUTTERWAVE`,
  `BANK_TRANSFER`, `MOCK`). All route code goes through `getAdapter()`.
- `src/app/api/payments/flutterwave/webhook/route.ts` — the provider callback:
  `verif-hash` signature check → payment match → server-to-server transaction
  verification → amount reconciliation → idempotent settlement.
- `src/app/api/payments/confirm/route.ts` — simulated-provider console
  confirmation; **refuses** real Flutterwave payments (`WEBHOOK_ONLY` guard,
  FR-PAY-003: staff buttons can never forge provider money).

### What you must do to go live

1. Dashboard → Settings → API on Flutterwave; copy the **secret key**
   (`FLWSECK-...`, test keys end in `-X`) and create a **secret hash**.
2. Paste both into `.env` (already stubbed with comments):
   ```
   FLUTTERWAVE_SECRET_KEY=FLWSECK-...
   FLUTTERWAVE_SECRET_HASH=...
   ```
   then restart the platform. The adapter detects the mode from the key suffix
   (`-X` → TEST, otherwise LIVE).
3. In the Flutterwave dashboard set the webhook URL to
   `https://<your-host>/api/payments/flutterwave/webhook` and the secret hash
   from step 1.
4. Check `GET /api/payments/config` (finance console → Finance): the
   FLUTTERWAVE row flips to `configured: true` with `mode: TEST|LIVE`. The
   console never shows the key itself.

### Behaviour verified today

| Scenario | Result |
| --- | --- |
| No key in `.env`, initiate payment | `503 PROVIDER_NOT_CONFIGURED`, clean message, no payment row |
| Live request path with placeholder key | reached `api.flutterwave.com`; provider replied "Invalid authorization key"; adapter mapped to `PROVIDER_REJECTED` |
| Webhook without / with forged `verif-hash` | `401 SIGNATURE_INVALID` + audit row `PAYMENT_WEBHOOK_REJECTED` |
| Simulated rail (BANK_TRANSFER/MOCK) initiate → confirm → duplicate confirm | one credit of exactly ₦7,500; second confirm `deduplicated: true` |

---

## 2. FreeRADIUS REST module + lab NAS

### Architecture

The NAS talks RADIUS to FreeRADIUS; FreeRADIUS forwards authorize/accounting
to the platform over HTTP (`rlm_rest`), authenticated by a shared secret.
Two different secrets, do not mix them up:

| Secret | Where | Purpose |
| --- | --- | --- |
| Per-NAS RADIUS/CoA secret (64 hex; unique per NAS; never commit) | encrypted in each NASDevice row via Admin → Network; production renderer writes a mode-0600 runtime include | that NAS ↔ FreeRADIUS RADIUS protocol and MikroTik incoming CoA |
| `NAS_RADIUS_SECRET` (lab only) | protected local `.env`; injected only into the isolated lab client/simulator | bench NAS ↔ lab FreeRADIUS |
| `RADIUS_REST_SECRET` (generate independently; never commit) | platform `.env` + `sites-enabled/heedfx` | FreeRADIUS ↔ platform REST secret (`X-RADIUS-SECRET` header) |

Platform endpoints: `POST /api/aaa/radius/authorize` (returns
`control:Cleartext-Password` so the local `pap` module does the final check —
the platform decision alone is never accepted) and
`POST /api/aaa/radius/accounting` (persisted anomalies are acknowledged with 200; transient serializable-retry exhaustion returns 503 so the NAS/FreeRADIUS can retry; anomalies are recorded per event row for reconciliation, FR-RAD-013).

### Bring-up options

- **Docker (recommended, any lab machine):**
  ```
  cd infra/freeradius
  docker compose up          # host networking; UDP 1812/1813
  ./radtest-lab.sh abayoj.lek1 labpass123
  ```
  For bridge mode follow the comments at the top of `docker-compose.yml`.
- **Native (no Docker):** the `.freeradius-lab/` directory holds FreeRADIUS
  3.2.7 debs (incl. `freeradius-rest`) extracted under `root/`, plus the
  `raddb/` config (byte-identical to `infra/freeradius/etc/`). Start:
  ```
  freeradius -X -d raddb -D root/usr/share/freeradius
  ```
- **Sandbox/CI replacement:** `scripts/dev/freeradius_lab_shim.py` speaks the
  same protocol for smoke tests when neither option is available, and
  `scripts/dev/radius_lab_client.py` is a minimal RFC 2865/2866 client
  (`radclient` busy-loops in some sandboxes):
  ```
  python3 scripts/dev/radius_lab_client.py auth abayoj.lek1 labpass123
  RADIUS_LAB_SESSION=hfx-lab-e2e python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 start|interim|stop
  ```

### Test credentials (lab only)

- Subscriber: `abayoj.lek1` / `labpass123` (service `HFX-S-0001`, product
  Home Pro 40M — expect `Mikrotik-Rate-Limit 40960k/15360k` in the
  Access-Accept).
- Voucher: any `HFXV-...` code with an ACTIVE subscription; use the code as
  both username and password.
- Reprovision the service secret: `bun scripts/dev/radius-demo-setup.ts`.

### Verification performed (real FreeRADIUS 3.2.7 + rlm_rest)

| Test | Result |
| --- | --- |
| Access-Request, correct password | Access-Accept, authenticator OK, attrs: Session-Timeout, Idle-Timeout, Acct-Interim-Interval, WISPr/Mikrotik VSAs, Reply-Message |
| Access-Request, wrong password | Access-Reject + `RADIUS_AUTH_REJECT` audit row |
| Unknown user | Access-Reject |
| Voucher credential path | Access-Accept with the voucher product's own rates (4096k/10240k) |
| Accounting Start → Interim → duplicate Interim → Stop | Accounting-Response each time; duplicate dropped by counter-keyed idempotency (FR-RAD-008); gigawords assembled (3 GiW + 148,897,792 octets → 12,430 MB, FR-RAD-011); session ended STOPPED, NAS `lab-nas` marked ONLINE |

Bug fixed during verification: the accounting route's numeric
`Acct-Status-Type` fallback mapped `3 → STOP`; RFC 2866 defines 2=Stop,
3=Interim-Update. Fixed in `src/app/api/aaa/radius/accounting/route.ts`.

---

## 3. Customer mobile app (Phase 4)

Flutter app in `mobile/customer-app/` (TAD §4.4) implementing UI-UX §6:
bottom-nav Home / My Services / Buy / Wallet / Account, onboarding with
contact verification, plan purchase with NOW/SCHEDULED activation, wallet
funding through the provider adapter, auto-renewal control with the
insufficient-funds explanation (FR-REN-006/009), usage + FUP, promotions,
payments history, support threads. Talks **only** to `/api/mobile/*`
(own-records access enforced server-side, FR-CUS-010).

### Build

No Flutter SDK in the build sandbox — build on a dev machine:
```
cd mobile/customer-app
flutter run --dart-define=API_BASE_URL=http://10.0.2.2:3000   # Android emulator
flutter build apk --release --dart-define=API_BASE_URL=https://<host>
```
Demo customer: `demo.customer@heedfx.test` / `demo-pass-2026`.
Attach portal identity to a seeded account: `bun scripts/dev/mobile-attach-demo.ts`.

### Journey verification (against the live API)

Login → home dashboard → services/products → wallet → fund (Flutterwave
guard 503 when the key is absent; simulated rail → PENDING) → buy NOW → buy
SCHEDULED → paid Day Pass purchase debiting exactly ₦500 → auto-renew
on/off with explanation → service detail usage/FUP payload (rendered by
`usage_screen.dart`) → payments history → promotions → notifications →
support create/reply/detail → cross-tenant purchase blocked (404) →
self-registration → contact verification → login.

Bug fixed during verification: `verifyContactCode()` fetched the portal user
without the `account` relation and crashed on `account.customerId` —
contact verification (UI-UX §6.3 gate) now completes and rolls
`verifiedEmail`/`verifiedPhone` up to the customer record.

---

## 4. Dev tooling index (`scripts/dev/`)

| Script | Purpose |
| --- | --- |
| `verify-all.sh` | Destructive lab sweep: boots Next.js + FreeRADIUS lab and mutates test records. Requires `HFX_ALLOW_DESTRUCTIVE_DEV_SWEEP=1`; refuses `NODE_ENV=production`. Run only against a disposable dev/staging database. |
| `verify-payments.sh` | Full Flutterwave/simulated provider suite (10 checks) |
| `verify-flw-live-path.ts` | Live `api.flutterwave.com` request-path proof (placeholder key) |
| `radius_lab_client.py` | RFC 2865/2866 UDP client for lab auth/accounting |
| `freeradius_lab_shim.py` | Protocol-faithful FreeRADIUS stand-in (no-Docker environments) |
| `radius-demo-setup.ts` / `check-radius-secret.ts` / `check-nas.ts` | Lab provisioning + state probes |
| `verify-recent-sessions.ts` / `verify-dedup-timing.ts` / `verify-radius-state.ts` | DB-side RADIUS verification |
| `verify-mobile-journey.sh` / `verify-mobile-journey2.sh` | Customer app API journey (steps 1-14) |
| `verify-implemented-rules.ts` | Business-rule suite (BR-011..038 mechanisms: renewal idempotency, voucher lifecycle, promotion guards, FUP engine incl. the FR-FUP-015 promo-FUP knob both ways) plus the data-rollover engine (ROL-*: cycle derivation, per-cycle banking, grace units daily=hours / weekly=days / monthly=days, exclusion gates for free/promotional/unlimited/bonus/complimentary/reward/bundle/allocation, pool-first consumption, grace forfeit sweep, ROL-CARRY carried-pool double-count regression lock) — 54 checks, self-cleaning fixtures |
| `enable-rollover-defaults.ts` | One-off idempotent backfill: upserts the three `rollover_grace_*` settings (BILLING), enables rollover on existing paid fixed-allowance plans, adds the PRD-FLEX-30 demo plan |
| `verify-adversarial.ts` | Security/robustness suite (47 AX checks): cross-role authorisation walls, input-validation walls, brute-force rate limits, scrypt hash upgrade + legacy compat, OTP echo gate, portal IDOR probe, voucher expiry, refund guards, **money-path hardening (settle precondition, Flutterwave webhook-only, refund atomic claim + Σ cap, wallet-credit idempotency, fund cap), register/reset per-account limits, session revocation on password reset, payload-abuse caps, AGENT catalogue projection, AAA NAS binding + generic reject oracle + counter clamp + secret brute-force gate**, plus the **AX-47 zero-drift tripwire**: the shared fixture wallet must exit at its entry balance, so ledger-less balance mutations from probe neutralisation can never silently recur (the 2026-11-18 AX-34/35 neutralisation bug drained 160_000 kobo/run and eventually drove the wallet negative — fixed by delta-based neutralisation). Needs the dev server running (`load/boot.sh`); fixtures self-clean |
| `unit/` (`bun test scripts/dev/unit/`) | Dependency-free unit tests (54 tests): rollover pure maths (cycle derivation, exclusion gate matrix, pool-first consumption), masking helpers, RESP2 codec + rate-limit verdicts, RFC 5176 CoA-ACK Response Authenticator validation, SSRF URL-guard IP-range logic |
| `build-postgres-schema.ts` | Generates `prisma/schema.postgres.prisma` from the canonical SQLite schema (`--check` gate for staleness); see §7 |
| `mobile-attach-demo.ts` / `inspect-lab-state.ts` | Seed attach + lab state inspection |
| `build-traceability-matrix.py` / `build-readiness-doc.js` (+ `patch-readiness-footers.py`) | Regenerate the BR traceability matrix (xlsx) and the production-readiness plan (docx) deliverables |
| `load/run-all.sh` + `load/l1..l5` | Load & resilience scenarios (Readiness Plan Table 9): L1 auth restart storm (5 min, production pacing), L2 accounting ingestion (1.7 events/s incl. duplicate interims), L3 settlement concurrency (50 racing confirms + forged webhook flood), L4 FUP sweep at 500-subscription scale, L5 notification burst backpressure. Fixtures self-clean; wallet reconciles to zero net drift. Console logs land in `load/results/` |
| `boot-portal-lab.sh` | Captive-portal lab boot: validates operator-generated `.env` secrets, then starts Next.js + FreeRADIUS. It never seeds or restores a committed secret. Run before any §21 step after a VM recycle |
| `hotspot-demo-setup.ts` | Agent walk-in sale (2 × Day Pass codes via the REAL BR-012 path) + reads one AVAILABLE and one expired-redeemed code from the DB for the portal negative tests |
| `verify-hotspot-live.sh` | One-shot §21 evidence run: plans board → connect (MikroTik hand-back) → RADIUS wire auth+accounting as the voucher code → reconnect → status → negative matrix → rate-limit → DB state dump |
| `verify-hotspot-state.ts` | DB probe for one device MAC + code: walk-in customer, HOTSPOT service, subscription, voucher, RadiusSessions, HOTSPOT_* audit rows |
| `load/boot.sh` | Light boot for load runs: env self-heal (same logic as `verify-all.sh` step [0]) + dev-server restart only when needed, then a probe. Use it before individual scenarios instead of the full `verify-all.sh` when you do not need the whole suite re-baseline |

## 5. Schema changes — Prisma gotcha

The data layer is Prisma + SQLite (`db/custom.db`). After editing
`prisma/schema.prisma`:

```bash
bun run db:push        # applies the diff to SQLite, runs prisma generate
```

**A running `next dev` server keeps the previously generated Prisma client
in memory** — API routes will 500 with "Unknown argument" for new fields
until the dev server is restarted. Restart it (kill the `next dev` process,
then `setsid bash -c 'exec bun run dev > dev.log 2>&1 < /dev/null' & disown`)
before re-running any suite that touches the new fields. This bit the
FR-FUP-015 rollout (`FUPPolicy.promoDataCountsTowardFup`, 2026-11-17): the
first POST after `db:push` failed against the stale client, the same POST
succeeded after the restart.

## 6. Sandbox VM recycle — recovery playbook

A sandbox VM restart kills all processes and regenerates `.env` from the
environment template (only `DATABASE_URL` survives; observed twice on
2026-11-17). Project files persist, so recovery is:

1. `bash scripts/dev/verify-all.sh` — validates operator-generated RADIUS secrets in `.env` and fails if missing or malformed. It never seeds a known value. Then it boots Next.js + FreeRADIUS as needed and runs the regression suites. Changing a secret requires restarting the app and FreeRADIUS so both sides load the same value.
2. `bun scripts/dev/verify-implemented-rules.ts` — the 54-check
   business-rule suite (traceability-closure evidence, incl. the rollover ROL-* rules).
3. Load scenarios: `bash scripts/dev/load/boot.sh` first (heals env,
   restarts the server only when needed), then run the scenarios —
   `bash scripts/dev/load/run-all.sh` for the full L1–L5 chain (~10 min,
   L1 and L2 are production-paced) or individual `bun
   scripts/dev/load/l<N>-*.ts` runs. Logs land in
   `scripts/dev/load/results/`. The full chain was validated green across
   two independent sandbox lifecycles (see Evidence §6).
4. `bun scripts/dev/verify-adversarial.ts` — the 47-check security suite
   (with the dev server up). Note the credentials domain: all seeded demo
   users now upgrade transparently to salted scrypt hashes on first login;
   the OTP echo in mobile register/reset responses is gated by
   `HFX_EXPOSE_OTP_IN_RESPONSE` (unset = on in dev, auto-off in production) —
   do not set it to `1` outside the lab. Login rate limits are in-process
   (10/min per IP+account) and reset when the dev server restarts.
5. `bun test scripts/dev/unit/` (`npm run test:unit`) — the 54-check unit
   suite for pure logic: rollover engine maths + exclusion gate, voucher-code
   masking contract, rate-limit verdicts, RESP2 wire codec, RFC 5176 CoA
   authenticator validation, SSRF URL guard. No server needed.

## 7. Production data layer (PostgreSQL + Redis)

The lab profile runs SQLite + in-process rate limits; the production path is
grounded in `infra/production/` (README there has the full bring-up sequence):

- **PostgreSQL** — `prisma/schema.postgres.prisma` is GENERATED from the
  canonical SQLite schema by `bun scripts/dev/build-postgres-schema.ts`
  (regenerate after every schema change; `--check` is the staleness gate).
  Validate offline:
  `DATABASE_URL="postgresql://u:p@h:5432/db" bunx prisma validate --schema prisma/schema.postgres.prisma`.
  Money stays integer kobo, state fields stay validated strings — the
  application layer is unchanged across providers.
- **Redis** — when `REDIS_URL` (or `HFX_REDIS_URL`) is set, the rate limiter
  (`src/lib/rate-limit.ts`) uses fixed-window Redis counters (`hfx:rl:*`,
  INCR+PEXPIRE) through the dependency-free RESP2 client
  (`src/lib/resp.ts`). Redis unreachable ⇒ 30 s degrade to in-process
  buckets (logged once), so auth availability never depends on Redis.
  Redis never holds financial truth (TRD §14.1).
- **Compose stack** — `docker compose -f infra/production/docker-compose.yml`
  brings up postgres:16, redis:7, the app (standalone Dockerfile) and
  FreeRADIUS (lab config tree; rotate the REST shared secret together with
  `RADIUS_REST_SECRET`).

Symptoms seen before the self-heal existed: every platform
authorize/accounting call answered `401 BAD_SHARED_SECRET` — FreeRADIUS
still sends its secret from `sites-enabled/heedfx` while the platform's
env copy was lost — so the wire tests saw Access-Reject for valid
credentials and no accounting reply at all. If the same signature ever
appears with `.env` intact, check that the running `next dev` process was
started **after** the last `.env` edit (env is read at process start) and
restart it before debugging anything deeper.

## 8. L5 adversarial deepening sweep (2026-11-19)

Three parallel audits (security across all 64 API routes, business-logic
edge cases, UI/UX + a11y over 23 surfaces) produced ~60 findings; the
high-impact set is fixed and regression-locked by the suites. What changed:

**Money correctness (the two CRITICALs)**
- `src/lib/rollover.ts` — `bankCycleRollover` double-counted the carried
  pool on every renewal/expiry (`bankableUnusedMb()` already INCLUDES the
  active pool). Fixed: banked pool = `min(unused + carried, cap)`, with the
  `alreadyBanked` path normalising to `carried` (grace-window renewals keep
  their pool instead of being wiped). Regression lock: `ROL-CARRY` (41st
  check — the old engine produced 9216 MB where the correct answer is 5120).
- `src/app/api/payments/refund/route.ts` — refunds were permitted for
  FAILED/EXPIRED payments (money never captured) — now SUCCESSFUL-only,
  with a second gate requiring the `FUND-<ref>` settlement ledger row.
  Locked by AX-28/29.

**Race / state-machine hardening (guarded terminal writes everywhere)**
- Settlement (`settle.ts`), payment-expiry + voucher-expiry sweeps
  (`processors.ts`), the Flutterwave amount-mismatch writer, subscription
  `transition()` and the renewal final write all use `updateMany` guarded
  on the current status — a verified SUCCESS now RESCUES a payment a race
  wrongly expired (unique `FUND-<ref>` row still prevents double credit).
- Renewal double-debit: ledger reference is now deterministic per target
  cycle (`REN-<ref>-<cycleStart>`), duplicate references surface as
  idempotent replays, and a guard miss reverses the debit (REVERSAL row) +
  restores the pre-banking rollover snapshot.
- `activateNow()` on a SCHEDULED subscription no longer transitions first
  (it bricked the subscriber: expiryTime stayed null → `NO_ACTIVE_SUBSCRIPTION`
  on every RADIUS auth). Voucher sell is transactional with guarded claims;
  redemption failure returns the code to sold stock; late accounting
  interims after a STOP are ignored (`LATE_EVENT_AFTER_STOP`).
- MikroTik REST rate-limit renders kbps correctly (`${kbps}k`, was `${kbps}M`
  = 1000× oversize). FUP only marks RESTRICTED when the CoA dispatch
  actually succeeded (FAILED dispatch retries next sweep).

**Security**
- OTP engine (`customer-auth.ts`): CSPRNG codes (`randomInt`), 5-attempt
  budget per code (stored with the code, deleted on exhaustion),
  timing-safe comparison; `/api/mobile/auth/verify` rate-limited per
  IP+email AND per account (AX-30); `GET /api/settings` no longer returns
  `PORTAL`-category rows (live reset OTPs).
- Staff/portal logins add an IP-independent per-account bucket (XFF is
  spoofable when the app port is exposed).
- RADIUS voucher path requires the exact code as password (an empty
  password previously returned an accept WITH `Cleartext-Password`).
- SSRF guard on the NAS adapter `apiBaseUri` (loopback/link-local/RFC1918/
  metadata hosts rejected at create/update); ad `targetUrl` validated at
  placement create (open-redirect guard); negative wallet adjustments
  always require `finance.refund`; customer `type` enum-validated on
  create paths.
- `infra/production/docker-compose.yml`: `RADIUS_REST_SECRET` is now a
  required var for the app AND injected into the FreeRADIUS REST module
  header at boot (the committed lab secret never reaches production).
- Rate-limit memory stores cap at 5000 buckets with eviction (key-spray
  resistance); RADIUS session create tolerates P2002 from retransmitted
  STARTs. FUP period keys are UTC-consistent.

**UI/UX + a11y (23 surfaces)**
- Silent failures fixed: wallet-detail dialog (spinner + error + retry),
  support reply preserved on failure, portal services error state distinct
  from empty (plus refresh + staleness note), reports/invoices/tables
  render error rows with retry instead of false empty states, picker
  dialogs surface "Couldn't load options — Retry".
- Shared `ConfirmActionDialog` (`src/components/isp/confirm-action.tsx`)
  now guards payment confirm/fail, suspend/cancel/reactivate/renew,
  agent suspend, staff role-change + suspend, invoice void, revoke-all
  sessions; the staff password reset moved from `window.prompt` to a
  masked dialog with a generator.
- Consistency/a11y: Heedfx metadata branding (was scaffold default),
  `naira()` everywhere, masked codes in notes, Enter-to-search wallet
  search, SLA countdown column in the support queue, `aria-label` on all
  icon buttons, keyboard-accessible rows (`tabIndex` + Enter/Space),
  `scope="col"` table headers, empty states on card grids, payout count hint.

## 9. Second adversarial deepening round (2026-11-19)

Five parallel audits (mobile API, money paths, admin CRUD, AAA/RADIUS,
UI/UX + a11y over the 66-route surface) produced ~35 exploitable or
UX-blocking findings. All high/medium items are fixed and regression-locked
by the extended suites (41 rules / 47 AX / 54 unit / tsc clean).

**Credential lifecycle (the CRITICAL)**
- `RADIUS_REST_SECRET` was committed to git (`.env` tracked at HEAD) and
  hardcoded in 9 files. Rotated to a generated 32-hex value across `.env`,
  `infra/freeradius/etc/sites-enabled/heedfx`, the lab shim/boot/verify-all
  scripts and the docs; `.env` is now untracked (`git rm --cached`,
  `.gitignore` guard) with a placeholder `.env.example`. History scrub
  (`git filter-repo --path .env --invert-paths`) is a deployment-time task —
  treat the old value as burned. Note: the lab FreeRADIUS config tree ships
  the secret by design (rlm_rest header); production rotation must cover
  both sides in the same change window (Runbook §7).

**Money paths (3 HIGH)**
- Refund race: the read-then-write gate let two concurrent refunds
  double-credit the wallet and the provider rail. Now an ATOMIC CLAIM
  (`updateMany` SUCCESSFUL→REFUNDED before any provider call or credit),
  a deterministic `REF-<paymentRef>` ledger reference (timestamped refs
  defeated dedupe), and a Σ REF-row cap at the original capture.
  Locked by AX-34/35.
- Settlement precondition: `settlePayment` credited FAILED/EXPIRED
  payments — a console "confirm" minted credit for money the provider
  declined. Only webhook paths with server-verified money pass
  `allowRescue`; console paths settle INITIATED/PENDING only. AX-32.
- Flutterwave confirm guard keyed on `checkoutUrl` — a FLW payment whose
  checkout initiation failed (null URL) was console-settleable. Any FLW
  payment is webhook-only now. AX-33. Amount reconciliation uses
  `amount_charged` (captured) not `amount` (requested). Manual wallet
  credit accepts an `idempotencyKey` (deterministic ledger ref, replay on
  duplicate — AX-36).

**AAA / RADIUS**
- Accounting plane trusted: one INTERIM with `inputGigawords=2e9`
  (~8.6×10¹² MB) previously tripped FUP and fired a REAL CoA disconnect.
  Cumulative counters above the 100 TB per-session plausibility ceiling are
  now rejected as `COUNTER_IMPLAUSIBLE` without mutating session or usage;
  malformed unsigned 32-bit attributes are rejected as `COUNTER_INVALID`.
- Secret brute force was unthrottled and XFF-rotatable: failed-attempt
  buckets (per-IP 10/min + global 60/min) accumulate BEFORE the
  comparison. AX-46.
- CoA-ACK accepted any 0x2C byte: RFC 5176 §4.2 Response Authenticator
  validation (`src/lib/coa.ts`, pure + unit-tested) — spoofed datagrams are
  ignored, never counted as enforcement receipts. Attribute values clamp
  at the 253-byte wire limit (over-long values wrapped the length byte).
- authorize bound nothing to the NAS: credentials replayed from any known
  NAS were valid everywhere. Services provisioned onto a NAS now reject
  other known NAS identifiers (NAS_MISMATCH, audited). Reject bodies are
  GENERIC (`REJECT`) — the detailed reason (SERVICE_SUSPENDED vs
  UNKNOWN_USER vs VOUCHER_NOT_REDEEMED) stayed an account-status oracle;
  forensics remain in the audit trail. AX-43/44.

**Customer portal / mobile**
- Rate limits: `wallet/fund` had none (provider-initiation spam) — two
  buckets (IP 10/min + account 5/min) + ₦1,000,000 amount cap (Int kobo
  overflow) + P2002 race replay; `reset` and `register` gained
  per-account buckets (XFF rotation defeated the per-IP ones). AX-37/38/39.
- `resetPassword` now revokes every live customer session (a stolen
  session previously survived the credential change) and audits it. AX-40.
- Registration identity fields length-capped; notifications `ids` capped
  at 200 strings (giant IN + 500s). AX-41.
- AGENT product projection: retail fields of ACTIVE plans only — the full
  catalogue leaked wholesale prices, terms and internal counters. AX-42.
- Registration sequence fix: `count()+1`-derived customer codes collided
  (unique constraint 500s) once any customer was ever deleted; codes now
  derive from the highest issued suffix, retried through P2002 races, with
  customer+account+wallet provisioned atomically.

**Admin surface**
- SSRF: the NAS adapter base-URI guard matched raw hostname strings and
  was bypassed by IPv4-mapped IPv6 literals (`[::ffff:169.254.169.254]`)
  with stored Basic-auth attached. Shared `src/lib/url-guard.ts` now
  parses the address family properly, resolves DNS to every address and
  validates the full blocked-range set, and the TEST_DEVICE fetch no longer
  follows redirects. The ad-targetUrl guard reuses the same module and is
  re-checked at click dispatch (open-redirect). Unit-locked.
- Ad impression/click counters rate-limited per IP+placement (ad-billing
  fraud); `commissionRate` clamped to 0..1 and purchase limits to
  ₦1..₦50,000,000 (absurd values flowed into payout math); support
  CLOSE/SET_PRIORITY/REPLY now audited (covert SLA tampering); staff can
  no longer fabricate CUSTOMER-attributed ticket messages.

**UI/UX (portal + staff console)**
- Tri-state discipline (loading / error+Retry / empty) everywhere a failed
  fetch previously rendered a false empty state: portal Buy (the core
  purchase flow failed silently), portal wallet + payments + tickets,
  finance payments/wallets (₦0 stats on failure), promotions, advertising,
  staff settings; detail sheets (customers/subscriptions/support) stay
  open with an inline ErrorNote + Retry instead of snapping shut.
- Purchase review confirmation with speed/allowance/FUP disclosure
  (§6.6/§6.7); per-subscription auto-renew toggle wired to the existing
  API with a consequence-stating confirm (§6.9); advertising campaign
  reject + single-session revoke behind ConfirmActionDialog; label/id
  association + icon-button aria-labels swept.

## 10. Stage 3 agent commerce operations (2026-11-19 go-live)

The Stage 3 gate is CLOSED: BR-012/BR-016 are Verified and real trade is
enabled under the review's theme A directions (prepaid wallet, retail
bounds, no returns in v1).

**Money flow** — purchases debit the agent's prepaid wallet
(`AGENT_STOCK` ledger row, reference `AGS-*`) in the same transaction
that transfers inventory. An unfunded agent simply cannot buy
(`INSUFFICIENT_FUNDS`); there are no credit terms in v1. Funding is a
staff action: console → Agents → "fund" (or
`POST /api/agents {action: FUND_AGENT_WALLET, agentId, amountNaira,
reference, note}`) — always record the bank/provider reference, the
append-only ledger rejects duplicates (FR-WAL-005).

**Operational invariants to keep an eye on**
- Agent wallet ledger-sum must equal balance at all times (finance
  integrity report now reconciles agent wallets under the
  "Agent channel" bucket). Any drift is a P1.
- `monthlySpendKobo` is the FR-AGT-007 LIMIT accumulator, not money —
  the wallet is the money truth. They reconcile only at month granularity
  by design (retail cash settles with the agent off-platform in v1; the
  `WHOLESALE_SETTLEMENT` payout kind stays available).
- The race guards (status-guarded stock claims + optimistic accumulator
  increment) make concurrent purchases safe; a lost race surfaces as
  `CONCURRENT_CLAIM`/`CONCURRENT_LIMIT_UPDATE` and is safe to retry.
- Retail bounds: set per product in the plan form (min/max retail);
  enforcement is server-side at sale; the chosen price snapshots onto the
  voucher at commit.

**Verification surface added** — rules suite BR-012/BR-016 rows (56/56),
adversarial AX-51..57 (57/57), unit 79/79. The suites reconcile the
customer fixture wallet AND AG-001's prepaid wallet to their entry
balances (delta-compensated ADJUSTMENT rows with TEST references) — if a
run crashes mid-block, re-run after restarting the dev server and re-seed
the float with `bun scripts/dev/seed-agent-wallets.ts` if needed.

**Fresh sandbox recovery** — standard Runbook §6 path applies unchanged
(verify-all.sh self-heals `.env` + reboots the dev server); additionally
run `bun scripts/dev/seed-agent-wallets.ts` once to create/fund the agent
wallets after a DB rebuild.

## 11. Third adversarial deepening round (2026-11-19) — round-2 hardening

Surface survey found three live gaps; all closed with central fixes plus
executable HTTP evidence (AX-58..60) and unit coverage.

**SEC-1 · CSV formula injection** — `toCsv` (src/lib/reports/csv.ts) escaped
quotes/commas but a staff-typed product/customer name like
`=HYPERLINK("http://evil","pwn")` flowed unneutralized into every report
export and would execute when opened in Excel/WPS/LibreOffice. The shared
escaper now neutralizes `=`, `+`, `@`, TAB, CR and `-` (the last only when
the rest of the cell is not a plain number, so real negatives render).
One fix covers all four report exports (finance, agents, agent, marketing).

**SEC-2 · list pagination abuse** — five list routes (vouchers, customers,
subscriptions, payments, audit) parsed `page` ad hoc: `page=-3` pushed a
negative skip into Prisma (500), `page=999999999` computed an O(offset)
scan of ~1e11 rows (CPU/memory DoS), `pageSize=999999` could dump a table.
New central `listPage()` (src/lib/api.ts, `MAX_PAGE_SKIP = 20_000`) clamps
page ≥ 1, clamps pageSize to the route cap, hard-caps skip, and the
response echoes the actually-served window (page 999999999 → page 201).

**SEC-3 · brute-force wall evidence** — the per-account login limiter
existed since the L5 sweep but had never been proven over HTTP. AX-60
fires 11 parallel bad logins at a throwaway account, then a sequential
in-window follow-up (deterministic 429 — parallel array indexing was a
racy probe design, fixed), and proves bucket isolation by logging a
different account in successfully inside the same window.

**UX-1 · keyboard/screen-reader navigation** — sidebar nav items lacked
`aria-current="page"` and a visible keyboard focus ring; both added
(desktop nav + mobile drawer nav share NavList). Radix Sheet already
handles Escape/outside-click/focus-trap.

**Verification surface added** — adversarial AX-58 (evil-named product
sold through the real trade path, agent sales CSV export asserts no
un-neutralized formula cell), AX-59 (negative/deep/dump pagination
clamps), AX-60 (brute-force 429 + isolation). Suites: rules 56/56,
adversarial 60/60 (run twice back-to-back: idempotent, both wallet
tripwires at zero drift), unit 86/86 (hardening.test.ts adds 7 cases:
toCsv neutralizer + listPage guard), tsc clean, verify-all.sh exit 0.

One-off transient observed once mid-session: AX-40 flapped with
"verify 0" while the dev server was recompiling edited routes under load;
a manual replay of the register/login/reset sequence passed and the next
full run was green. If it recurs, replay the sequence with curl before
treating it as a regression (the probe's raw fetch has no retry by
design — a 429/500 during recompile is environmental, not a product bug).

## 12. Stage 8 closure — BR-042 advertising rollout (2026-11-19)

TRD Stage 8 checklist closed. Advertiser onboarding, campaign
management and placement were already live (four-eyes approval,
consent gating, budget caps, serve/click tracking); this round closed
the two remaining items.

**Analytics** — the windowed analytics API existed but the console
never called it. The advertising view now carries a Performance window
panel: 7/30/90-day selector, totals, per-surface breakdown and a
per-campaign window table. CPM window spend = floor(impr × CPM / 1000);
CPC = exact click-event revenue trail (`windowSpendKobo` added to the
analytics payload for both models).

**Billing** — new `GET /api/advertising/billing`: per-advertiser
accrued-spend statements. Lifetime spend derives from the placement
counters via the SAME `derivedSpendKobo` the serving budget cap uses
(statements can never disagree with the cap ledger); window figures
re-derive from the anonymised event tables. `?format=csv` exports
through the formula-neutralizing escaper with a REPORT_EXPORT audit
row. Cash settlement stays later-phase per BRD §16 (surfaced in the
statement note, not hidden).

**Verification surface added** — rules ADV-BILLING (statement
derivation == budget-cap derivation on the capped-CPM and CPC
fixtures); adversarial AX-61 (permission wall, zero subscriber-domain
keys across 145 scanned JSON keys, evil-advertiser CSV neutralization,
statement math ₦2.50 == 1 click × ₦2.50). Console verified in-browser
as MARKETING_MANAGER. Suites: rules 57/57, adversarial 61/61 (three
consecutive runs, both wallet tripwires zero drift), unit 86/86, tsc
clean, verify-all.sh exit 0. Traceability matrix regenerated: BR-042
flipped Data model (Stage 8) → Verified — **all 42 rules now Verified**,
no residual status buckets.

## 13. Cross-process sequence collision recovery + harness re-runnability (2026-11-19)

BR-042 closure verification surfaced one live availability bug and three
harness defects. All fixed; full chain re-run green.

**Product fix 1 — subscription reference collision (purchase 500s).**
`nextSubSeq()` caches the `HFX-SUB-` counter per process, seeded from the DB
max. Any second process that creates subscriptions (verification suites, seed
runs, another server instance) advances the shared sequence past the server's
cached counter; the next customer purchase then minted a duplicate reference
and died on the unique constraint with a raw 500 (`P2002`), repeating until
the cache caught up. `purchaseSubscription` now retries the create through
P2002 with a sequence cache re-sync (bounded, 5 attempts; the same recovery
pattern customer-auth, the voucher inventory upsert and RADIUS dedup already
use) — the customer gets a completed purchase, never a bare internal error.
Atomicity was never broken: the create precedes the wallet debit, so the 500
left zero partial state (wallet untouched).

**Product fix 2 — `ledRef` cross-process collision.** The default ledger
reference was `WLT-{wallet}-{seq}` with a process-start-seeded sequence
(`Date.now() % 100000`): two processes started inside the same 100 s window
could emit identical references onto `WalletLedger.reference`'s unique
constraint. A 6-hex random suffix now disambiguates; explicit references are
untouched, so FR-WAL-005's duplicate wall still sees only genuinely
duplicated explicit references.

**Adversarial evidence** — AX-62: poisons the EXACT reference the library is
about to mint (simulating "another process took it"), then buys through
`purchaseSubscription`; the create must retry through P2002, re-sync and
complete (`HFX-SUB-100636` poisoned → completed at `HFX-SUB-100637`
SCHEDULED, no 500, no lost purchase). Unit tests: `ledRef` 50-call collision
sweep + explicit-reference semantics preserved.

**Harness defects fixed (verify-all noise, not product bugs).** §12 support
probe still posted the pre-hardening `message` field (API requires
`description`) → VALIDATION + Python traceback; §14 register still posted
`type: "EXISTING"` (API accepts the customer-type enum) and read the stale
`verificationCode` key; journey2 §E hardcoded `verify.suite@heedfx.test`,
which re-registration 409s after the first run and whose code journey1 had
already consumed. Journeys now register a fresh timestamped identity per run
and §E runs its own register→verify→login chain (single-use code semantics
stay proven by journey1's §14 consume).

**Suites after the fixes** — rules 57/57, adversarial 62/62 (AX-62 added;
both wallet tripwires zero drift), unit 88/88, tsc clean, verify-all.sh
exit 0 with mobile journey §C showing the atomic paid purchase end-to-end
(`ok:true`, ACTIVE, exact ₦500 debit) and zero tracebacks in the log.

## 14. Deployment-period gates executed (2026-11-19)

The three deployment-time gates from the production-readiness plan were
activated. What each gate required, what was executed in the sandbox, and
what remains host-side.

### G1 — Credential exposure and rotation requirement

Historical versions of this public repository and committed backup artifacts contained RADIUS credentials. The current branch removes known plaintext copies and stops lab scripts from injecting fixed values, but editing the current tree does not erase Git history, forks, caches or previously downloaded artifacts.

Treat every RADIUS, CoA, RouterOS API or other credential ever committed to this repository as compromised. Rotate any value that may still be active. History rewriting and force-updating the public repository require a separate coordinated operation; do not mistake source redaction for credential revocation.
### G2 — Both-sides secret rotation (DONE in-sandbox, scripted for reuse)

Recycled-VM gap first: this session started with `.env` regenerated from a
template (secret line GONE), FreeRADIUS down, and the wire dead — the exact
§7 symptom signature, live. New `scripts/dev/rotate-radius-secret.sh`
executes the whole change window: generate 48-hex secret (`openssl rand
-hex 24`, per compose hint) → upsert into `.env` (handles the
recycled/missing-line shape) → rewrite both `X-RADIUS-SECRET` header lines →
restart FreeRADIUS (raddb re-synced from infra) + dev server → wire proof.

Executed twice (first run caught a real bug): the sed `s/X-RADIUS-SECRET: .*/`
ate the closing quote → `Parse error: Unterminated string` → FreeRADIUS
refused to boot. Fixed to `s/X-RADIUS-SECRET: [^\"]*/` (quote-preserving) in
BOTH the rotation script and the production compose entrypoint, which carried
the same latent bug and would have broken every production bring-up. Final
run wire proof: Access-Accept (valid), Access-Reject (wrong password),
accounting start/interim/dup/stop all answered, DB-side state verified. The
secret value is never printed (masked output).

### G3 — Compose bring-up + staging smoke (prepared + validated; bring-up is host-side)

No Docker daemon exists in this sandbox, so the bring-up itself stays a
host task; everything around it is now executable and validated here:

- **Compose hardened**: optional provider passthroughs
  (Flutterwave/Termii/Resend) + dedicated `AD_VIEWER_SALT` (BR-042
  hash salt no longer reuses the RADIUS secret) + app healthcheck
  (`wget` against `/api/payments/config`) + FreeRADIUS now waits on
  `app: condition: service_healthy`.
- **`scripts/dev/validate-production-stack.py`** — 10 static checks (YAML
  semantics, `:?` required-var gates, healthcheck chain, entrypoint
  quote-keeping, ports/volumes, Dockerfile standalone/non-root/postgres
  schema, every app `process.env` read either wired or documented optional):
  **10/10 PASS**. (Caught a YAML gotcha on the way: `[^"]*` inside a plain
  scalar parses as an alias — the entrypoint moved to a literal block
  scalar.)
- **`scripts/dev/staging-smoke.sh`** — 11 read-only/auth checks for
  post-bring-up proof (reachability, staff + customer logins, catalogue,
  authz walls, OTP-echo profile gate, RADIUS wire pair). Logic-proven
  against the dev profile: **11/11 PASS, exit 0**. On staging the default
  `EXPECT_OTP_ECHO=0` asserts the register response carries NO verification
  code.
- **`infra/production/README.md`** bring-up sequence refreshed: both
  required secrets, healthcheck chain, boot-time secret injection, smoke
  step, rotation procedure, `build-postgres-schema.ts --check` gate
  (re-run this round: up to date).

**Bring-up one-liner (host with Docker):**
`docker compose -f infra/production/docker-compose.yml up -d --build && BASE=http://127.0.0.1:3000 bash scripts/dev/staging-smoke.sh`

### Suites after the gates

rules 57/57 · adversarial 62/62 · unit 88/88 · tsc clean · verify-all.sh
exit 0 (final board re-run after the gates closed).

## 15. Unified Docker stack — one command, every app (2026-11-19, eighth sandbox lifecycle)

Direct ask: "Add docker compose and include other apps like radius e.t.c."
The audited minimal core already existed (`infra/production/docker-compose.yml`,
§14); this round shipped the **unified full-stack view** plus three real
latent bugs the work uncovered.

### What shipped

**`docker-compose.yml` (project root)** — `docker compose up -d --build`
brings up the whole platform, chained by healthchecks:

| Service | Role | Gate to start |
| --- | --- | --- |
| `postgres` | PostgreSQL 16 — authoritative records (TRD §16.4) | — (root of the chain) |
| `redis` | Redis 7 — rate-limit counters, appendonly, `noeviction` | — |
| `migrate` | ONE-SHOT `prisma migrate deploy` (new Dockerfile `migrate` target) | postgres healthy; `restart: "no"` |
| `app` | Next.js standalone — portal / agent / customer APIs / ads | pg + redis healthy AND `migrate` completed successfully |
| `caddy` | Edge proxy (`infra/production/Caddyfile`, HTTP :80 → app:3000, baseline headers) | app healthy |
| `freeradius` | AAA — REST against the app | app healthy |
| `adminer` | DB inspection — `--profile tools` only, :8081 | postgres healthy |

Host ports are parameterized via `.env` (`HFX_APP_PORT`, `HFX_HTTP_PORT`,
`HFX_RADIUS_AUTH_PORT`, `HFX_RADIUS_ACCT_PORT`, `HFX_ADMINER_PORT`). Caddy
ships HTTP-only so first bring-up needs no domain; the TLS variant is
documented inline (Caddyfile + compose comment). Both compose files share the
`heedfx` project name on purpose — a mixed bring-up of the two files is
refused. First-boot schema setup is now automatic: `prisma/migrations/`
carries the generated init migration (47 CREATE TABLE = 47 models, generated
via `prisma migrate diff --from-empty`), the `migrate` one-shot applies it
and later `up`s skip applied migrations.

### Latent bug 1 — PostgreSQL schema variant had no datasource/generator

`build-postgres-schema.ts` stripped the canonical header with a non-greedy
regex that ran from `// Heedfx ISP` to the FIRST section banner — and since
`generator` + `datasource` sit between them, both were silently dropped from
`prisma/schema.postgres.prisma`. Consequences: `prisma migrate *` errored
("There is no datasource in the schema") and the Dockerfile's
`prisma generate` could never have worked — undetected because no Docker
build ever ran (no daemon in the sandbox). Fixed the builder with an explicit
layout guard (banner position + both blocks present before it) and explicit
block emission; regenerated the variant (model bodies verified byte-identical
to canonical via sorted diff); `prisma validate` passes; `prisma generate`
proven against the variant with an isolated output dir (query engine emitted,
host dev client untouched).

### Latent bug 2 — FreeRADIUS REST upstream dead in bridge mode

The committed lab tree ships `connect_uri = "http://127.0.0.1:3000"` (host
networking). The production composes mount that tree into a BRIDGE network —
every REST auth would hit the FreeRADIUS container's own loopback and fail.
The production entrypoints now also rewrite `connect_uri` → `http://app:3000`
at boot, and the LAB compose pins `127.0.0.1:3000` back on every lab boot, so
the shared tree self-heals no matter which stack ran last.

### Latent bug 3 — the secret-swap sed DOUBLED the closing quote (`value""`)

Mirror image of the G2 Unterminated-string bug. `s/X-RADIUS-SECRET: [^"]*/X-RADIUS-SECRET: <new>"/`
stops before the closing quote ("so the quote survives") but the replacement
ADDs one — byte-exact simulation on the real tree produced
`&REST-HTTP-Header := "X-RADIUS-SECRET: <value>""`, which a real `radiusd`
refuses to parse (stray token after the closing quote). Never caught: G2's
wire proof ran against the Python lab shim, which regex-extracts the secret
and never parses unlang. Fixed in all three producers (both compose
entrypoints + `rotate-radius-secret.sh`) by matching THROUGH the quote and
restoring exactly one, plus a repair sed for already-corrupted quote-less
lines and a doubled-quote tripwire in the rotation script that aborts before
sync. Proven by `tests/compose-entrypoint-proof.sh` (6 scenarios: swap+quote
integrity, idempotence, repair path, lab pin, tripwire reproduction,
committed-tree untouched).

### Hygiene shipped alongside

- **`.dockerignore`** — `.env`, `db/` (financial records), `node_modules`,
  docs/uploads never enter the build context (final image only copies
  `.next/standalone` + `prisma`, but the CONTEXT would otherwise carry
  secrets into daemon layers/cache). Gotcha encoded in a validator check:
  the Dockerfile must be force-included (`!infra/production/Dockerfile`) —
  excluding it from its own context breaks `docker build` outright.
- **`.env.example`** now documents every compose variable (required gates,
  optional providers, port overrides); root `.env` gained a generated
  `POSTGRES_PASSWORD` (value never printed; file 0600).

### Validation board

- `validate-production-stack.py` extended 10 → **40 checks / 0 fail**: core
  stack invariants, unified-stack semantics (services, one-shot migrate gate,
  caddy, parameterized ports), cross-stack consistency (postgres/redis/app
  definitions byte-equal), lab compose pin, migration readiness (lock file +
  tables==models + schema freshness), dockerignore hygiene (incl. the
  Dockerfile force-include), Caddyfile, and env-read coverage for BOTH app
  services.
- `tests/compose-entrypoint-proof.sh` — **6/6** (above).
- `prisma validate` on the variant: pass; `build-postgres-schema.ts --check`:
  up to date; unit **88/88**; `tsc --noEmit` clean.
- No app code changed — rules/adversarial/verify-all baselines from §14
  stand; the only repo logic touched is the schema builder (output proven
  identical for models).

**Bring-up one-liner (host with Docker):**
`docker compose up -d --build && BASE=http://127.0.0.1:3000 bash scripts/dev/staging-smoke.sh`

The compose bring-up itself remains host-side (no Docker daemon in the
sandbox) — everything around it is executable and green here.

## 16. Sales receipt declutter — UI/UX §5.6 conformance (2026-11-19)

User report: the sales receipt showed details that are not required.
Resolution — the receipt surface (SaleSuccessPanel in
`src/components/isp/voucher-receipt.tsx` plus the sell dialogs in
`agent-portal-view.tsx` / `vouchers-view.tsx`) now carries only the
UI/UX spec §5.6 content ("Receipt or transaction reference"):

- **Removed from the buyer-facing document** (Print / Copy all / Email /
  WhatsApp share via `buildReceiptText` / `buildReceiptHtml`): the
  "Sold by: …" attribution line, the "Buyer: …" line (which printed the
  filler "Walk-in customer" for anonymous buyers), and the internal rule
  tag "(BR-015)" on the printed note. The document is now: title, date,
  codes with product + price paid, total, redemption-safety note.
- **Removed from the on-screen panel**: "Sold by … · Buyer: …" echo in the
  green banner (replaced by the single deliver-codes instruction), the
  "(FR-VCH-009)" tag from the receipt / record-sale dialog titles in both
  the agent portal and the admin Vouchers view, and the "(BR-014…)" tag
  from the sale-recorded toast. Sold-by / buyer attribution still lives on
  the sale record, audit log and Sales history — only the receipt was
  over-showing it.
- **Kept**: full codes, product names, per-item price, total, date, the
  Print / Copy all / Email / WhatsApp delivery actions, and the
  masking-cannot-view-again safety note (FR-VCH-009 behavior unchanged).
  API contract untouched (`AGENT_SELL` still returns agent/buyer names;
  the UI simply no longer renders them on the receipt).
- `buildReceiptHtml` is now exported next to `buildReceiptText` so the
  exact document content is checkable from scripts
  (`scripts/dev/adhoc/receipt-content-check.ts` emits both).
- Verification: `tsc --noEmit` clean; unit **88/88**; live UI run
  (super-admin → Voucher Inventory → Record agent sale) confirming the
  receipt dialog and the printed document render exactly the required
  fields; no rules/adversarial baseline affected (display-only change).

## 17. Agent portal split into individual pages (2026-11-19)

User report: the Agent dashboard was one long scroll. Per UI-UX §5 the
agent app has distinct screens, so `AgentPortalView` now renders an
internal page navigation (pill tabs under the header card) with one page
each:

- **Dashboard** (default) — identity header, five overview stat cards,
  prepaid wallet ledger and the traceability footnote.
- **My voucher codes** — the full BR-013 code list (status chips, search,
  pagination), previously inlined mid-page.
- **Inventory** — per-product stock list with cost snapshots plus a
  summary strip (stock in hand / units sold / stock at cost).
- **Sales report** — the RPT-001 §3.5 report (KPIs, purchases, margin,
  ageing, transactions, CSV export) as its own page.

Buy wholesale stock / Record sale stay in the header on every page; all
sub-pages re-render from the same `refreshKey` pipeline. While extracting
the report page, a latent bug was fixed: `AgentSalesReport` never passed
`?agentId=`, so manager/super-admin sessions previewing the portal always
got "Session is not linked to an agent" — it now passes the portal
agent's id when the session is not that agent (server re-checks RBAC
`agents.read`), while real agents keep the parameter-less self-scoped
call.

Verification: `tsc --noEmit` clean; unit **88/88**; live UI run for BOTH
scope paths — super-admin (drill-down `?agentId=` renders AG-001 report)
and the Channel Agent demo account (self-scope renders the same page);
codes / inventory pages screenshot-verified.

## 18. App-wide rule-tag cleanup of user-visible strings (2026-11-19)

Follow-up to §16: the internal engineering tags shown in §16's receipt
fix were removed from every user-visible UI string in one pass — dialog
titles ("New subscription", "Onboard agent", "New FUP policy", "New
ticket", "New plan", "Redeem voucher", "Generate voucher batch", "Initiate
provider payment", …), form labels, section titles, StatCard sub-captions,
toasts, tooltips/empty-state hints, and the customer-portal page
(`/portal`). The `HFX-ISP-SRS-001` doc ID was dropped from the login
footer; "Stage 3 A1/A2" milestone tags and spec-section refs (§6.x, §9,
ch.5, UI-UX §6, report §4.4, BRD §16) were rewritten into plain wording.

- **138 exact replacements across 19 files**, applied by a count-checked
  codemod (`scripts/dev/adhoc/strip-rule-tags.py`) that fails loudly on
  any string mismatch — so the diff is exactly the enumerated list, no
  collateral edits. Includes the one Flutter user-visible string
  (`wallet_tab.dart` payment note).
- **Intentionally untouched**: API route error messages and audit notes —
  their tagged texts are asserted by the verification harnesses (e.g.
  `verify-implemented-rules.ts` matches `FR-VCH-007` inside error
  messages), so they are part of the verification contract; and code
  comments everywhere, which keep the FR-/BR- traceability for
  developers. A leftover-scan of components + portal + mobile now shows
  zero visible tags outside comments.
- Verification: `tsc --noEmit` clean; unit **88/88**; live UI smoke
  (super-admin) confirming cleaned titles/labels on Subscriptions,
  Products, Wallets & Payments, FUP Policies, Agents, Advertising and
  Settings.




## 19. Wholesale purchase "Select product" always empty — fixed (2026-11-19)

**Report**: the agent-portal *Buy wholesale stock* dialog showed an empty
product list — no plan could be selected, so agents could not purchase stock
at all (the admin-side *Buy stock* dialog worked, which made the report look
intermittent).

**Root cause — two subsystems colliding**: the Stage-3 adversarial sweep had
correctly hardened `GET /api/products` so AGENT callers get retail storefront
data only, with `wholesaleNaira` always projected as `null` (agents must not
browse wholesale margins). But the purchase dialog still derived its option
list from that catalogue with `.filter((p) => p.wholesaleNaira)` — a filter
that matches *every* product before the sweep and *no* product after it. Net
result: for agents, and only for agents, "Select product" was empty 100% of
the time. (Seed data has 7 wholesale-priced plans, so the staff-side dialog
kept working and masked the breakage.)

**Fix — one source of truth for the wholesale rail**:

- New endpoint `GET /api/vouchers/purchase-options`: returns exactly the plans
  `agentPurchase()` accepts at runtime (ACTIVE + positive wholesale price,
  TRD 8.4 eligibility), projected to `wholesaleNaira`/`retailNaira`/retail
  bounds. Authorization mirrors `AGENT_PURCHASE`: agents buy for themselves
  (BR-016), staff callers need `agents.write`. The catalogue hardening stays
  untouched — this is a scoped rail, not a catalogue leak.
- `purchaseOptions()` pure projection in `src/lib/voucher.ts`, unit-pinned.
- Both purchase dialogs (agent portal `AgentBuyDialog`, admin
  `AgentPurchaseDialog`) now load from that endpoint instead of filtering the
  catalogue.
- Empty is now *explained*, never silent: when the list legitimately has zero
  plans (e.g. no ACTIVE plan carries a wholesale price), the dialog states it
  instead of showing a blank dropdown.

**Regression pin**: `scripts/dev/unit/purchase-options.test.ts` — 6 tests
covering the eligibility gate (positive wholesale only; null and zero are
dropped, matching `agentPurchase`'s `!wholesalePrice` runtime check), the
agent-catalogue projection that starved the dialog, bound conversion, and
order preservation.

**Verification**: `tsc --noEmit` clean; unit **94/94** (88 + 6 new); live UI
as the Channel Agent demo account — dropdown lists 13 purchasable plans,
selected *Day Pass 24h — ₦350*, bought **2 units**: receipt confirms
"2 vouchers transferred … Cost ₦700 debited from your prepaid wallet —
balance ₦1,994,750. Monthly limit left ₦4,787,700" with masked codes, and
AG-001 inventory rows update. Admin *Buy stock* dialog verified on the same
endpoint. API RBAC matrix: no session → **401**; Marketing Manager (no
`agents.write`) → **403**; Agent Manager and Channel Agent → **200** with 13
products. `GET /api/products` as AGENT still returns `wholesaleNaira: null`
for every plan — the catalogue hardening is intact.

## 20. Dev catalogue hygiene — 410 verification plans purged + Products shelf filter (2026-11-19)

Follow-up to §19: the wholesale dropdown was fixed, but the dev catalogue
itself had accumulated 410 verification artifacts across earlier suites —
421 products total, only 10 of them real seed plans. Visible junk: 58 ×
`PRD-VERIFY-REN-*` (limit-boundary "Verification expensive plan"), 46 ×
`PRD-VERIFY-PROMO-*`, 8 × 27 `PRD-VERIFY-ROL-*` suites, 9 ×
`PRD-VERIFY-AG-*`, 19 × `PRD-ADV-RACE-*` (FR-AGT-007 concurrency tests),
plus two keyboard-mash plans (`UTITUY` "Gfggg80 gb", `SUIWER7WER734` "8GB")
left by product-form tests. Most carried status `DEACTIVATED` — a legacy
value earlier harnesses wrote straight to the DB, outside the API's
`ACTIVE|INACTIVE` contract.

**Purge — platform path only** (`scripts/dev/adhoc/purge-test-products.ts`,
login + `DELETE /api/products`): unused plans hard-delete; plans referenced
by subscriptions/vouchers/batches retire to `INACTIVE` per the documented
in-use rule, each action audited. Result: **40 hard-deleted, 368 retired,
0 failed**.

**Two FK stragglers and what they taught us**: the two ACTIVE
`PRD-ADV-RACE-*` rows 500'd on delete — the DELETE endpoint counts
subscriptions/vouchers/batches but not `agentInventory`, where AG-001 held
phantom rows (quantity 2, sold 0) whose vouchers the race sweep had already
reverted; the hard-delete branch then hit the FK violation. Removed via
`scripts/dev/adhoc/purge-zero-inventory.ts` under triple guard (verification
code prefix + `quantitySold === 0` + **zero vouchers backing the quantity**),
then re-purged — both hard-deleted. Candidate follow-up hardening: include
`agentInventory` in the DELETE in-use check so the API answers "retired"
instead of 500 for that shape.

**End state (API-verified)**: `purchase-options` returns exactly the 7 seed
wholesale plans; ACTIVE catalogue = exactly the 10 seed plans; AG-001
inventory lists only real products; the 368 retired rows remain INACTIVE by
design — they carry real subscription/voucher history the platform must not
orphan.

**Products shelf filter** (`products-view.tsx`): with 368 retired plans in
the catalogue, the admin Products view now ships status tabs —
**Active (10) · Retired (368) · All (378)**, defaulting to Active so the
sellable shelf is the demo default; filtered-empty gets its own empty state.
Live UI verified on both surfaces: admin shelf (screenshot with tabs) and
the agent wholesale dropdown now listing exactly the 7 seed plans.

**Verification**: `tsc --noEmit` clean; unit **94/94**; API matrix re-checked
(`purchase-options` = 7 plans for agent/agent-manager; catalogue ACTIVE-only
= 10); live screenshots of the Active shelf, Retired tab and the clean agent
dropdown.
## 21. Real captive portal — public hotspot login on the RADIUS rail (2026-11-19)

**Ask**: "I want a real captive portal" — not a mock page: the page an
unauthenticated hotspot visitor lands on when the NAS intercepts her browser,
which activates a bought voucher code and hands the client back to the NAS so
a **real RADIUS Access-Accept** opens the internet.

### Architecture (what "real" means here)

```
phone joins SSID
  └─ NAS (MikroTik hotspot / CoovaChilli) intercepts → redirects to
       /hotspot?nas=NAS-LKK-01&mac=AA:BB:CC:DD:EE:12&ip=10.5.50.23&dst=<orig-url>
         └─ visitor enters the code bought from an agent
              POST /api/hotspot/connect
                ├─ classify (classifyVoucher: REDEEM / RECONNECT / explained error)
                ├─ walk-in provisioning: HFX-C-HOTSPOT customer → HFX-A-HOTSPOT
                │   account → one HOTSPOT Service per device MAC (networkIdentity)
                ├─ redeemVoucher() — BR-012 sold-before-redeemed, BR-015 single
                │   redemption, FR-VCH-011 expiry — the SAME engine as staff
                └─ hand-back URL: MikroTik GET /login?username=code&password=code
                    (&dst=&popup=true) or chilli http://uamip:uamport/logon?…
  └─ browser lands back on the NAS → NAS sends RADIUS Access-Request
       (User-Name = User-Password = voucher code) → FreeRADIUS rlm_rest →
       /api/aaa/radius/authorize → voucher accept (Session-Timeout,
       Idle-Timeout, interim, WISPr + Mikrotik-Rate-Limit VSAs) → internet
  └─ accounting: Start/Interim/Stop flow into the existing FUP path
```

Authorisation stays with FreeRADIUS: the portal only activates entitlements
and builds the hand-back URL — it never opens access directly.

### New pieces

| Piece | File |
| --- | --- |
| Portal core: MAC canonicalisation, device identity, `classifyVoucher` lifecycle map, NAS redirect adapters (MIKROTIK / CHILLI / NONE), walk-in provisioning, `connectVoucher`, retail-only `planBoardRow` | `src/lib/hotspot.ts` |
| `GET /api/hotspot/plans` — public plan board, retail storefront fields only (no wholesale, no retail bounds, no margins); lists exactly the plans codes are sold for (ACTIVE + wholesale-priced, BR-012) | `src/app/api/hotspot/plans/route.ts` |
| `GET /api/hotspot/status?mac=&ip=&nas=` — public liveness boolean only; matches the NAS-observed client IP + MAC + registered NAS code/IP to a fresh RADIUS session (does not use the app server Starlink/NAT egress IP); rate-limits 60/min per NAS/MAC and 6,000/min per shared source IP | `src/app/api/hotspot/status/route.ts` |
| `POST /api/hotspot/connect` — public voucher connect: shape validation before DB reads, rate limits (6,000/min shared-IP safety ceiling + 10/min per NAS/MAC + 5/min per (IP, code) prefix; sized for subscribers behind shared Starlink/NAT), lifecycle outcomes as explained messages; reuses/issues a 30-day device-bound HttpOnly reconnect credential without returning its secret | `src/app/api/hotspot/connect/route.ts` + `src/lib/hotspot-portal.ts` |
| `GET /api/hotspot/account[?mac=&nas=][&history=1]` — private plan/balance projection; the HttpOnly reconnect cookie is authoritative, and a RADIUS Accounting session for the same subscription/service/NAS is required before disclosure. Optional MAC/NAS values are selectors only. summary is limited to 30/min per credential and daily history is limited to 6/min per credential (600/min per shared source IP), lazy and bounded to 14 days | `src/app/api/hotspot/account/route.ts` |
| The portal page — brand header, device status, voucher form, current subscription and active data balance, lazy 14-day download/upload history, online receipt and plan board; RouterOS hand-back still posts directly to the NAS | `src/app/hotspot/page.tsx` + `src/components/isp/captive-portal-view.tsx` |
| Accounting fix (below) | `src/lib/aaa/radius.ts` |

**Accounting gap the portal exposed**: `ingestAccounting()` resolved session
owners only by service networkIdentity, so accounting for voucher-credential
sessions (`User-Name = HFXV-…`, exactly what a hotspot NAS sends) was dropped
as `UNKNOWN_USER` — hotspot usage would never reach usage counters or FUP.
Fixed: voucher usernames resolve voucher → subscription → the walk-in service
that redeemed the code; the session carries that subscriptionId directly.
Subscriber-credential resolution is unchanged.

### Security posture (public surface, adversarial discipline)

- Retail-only projection on the plan board — mirrors the catalogue hardening;
  wholesale prices/bounds/margins never leave the platform.
- Rate limits on every public endpoint (`enforceRateLimit`, memory store in
  the lab, Redis counters in production); the connect IP bucket caps at
  6000/min shared-IP ceiling, with 10/min per device and 5/min per voucher, so code fishing stalls even inside
  the first window. Verified live: 10 attempts pass, #11 → **429**.
- `dst` echo is scheme-guarded (`http`/`https` only, ≤512 chars) — no
  `javascript:`/`data:` injection into the NAS hand-back.
- Codes are 12-hex `HFXV-…` (~2.8e14 space) with shape validation before any
  DB read; audit rows mask codes (`HFXV-732A----------`).
- Walk-in provisioning is P2002-safe end to end (concurrent first visits and
  sequence races recover, same pattern as every other sequence allocation).

### Pointing a NAS at the portal (production wiring)

**MikroTik HotSpot (RouterOS 7) — current HTTP-CHAP external portal path**

The older stock-`login.html` / GET-with-voucher-password flow described in earlier revisions is obsolete. Do not use it: voucher credentials must not be placed in a RouterOS login URL.

1. Keep the HotSpot profile on `login-by=http-chap` and `use-radius=yes`. Do not switch to PAP to work around a missing CHAP challenge.
2. Deploy `infra/mikrotik/hotspot/login.html` after replacing `__MWC_PUBLIC_PORTAL_ORIGIN__` with the public HTTPS portal origin and `__MWC_NAS_CODE__` with the exact NAS code registered in myWorldConnect.
3. Set the NAS record's `ipAddress` to its RADIUS source address and `hotspotAddress` to the client-reachable RFC1918 HotSpot gateway address. These are different interfaces/roles and must not be interchanged.
4. Add the public portal hostname to the HotSpot walled garden and ensure unauthenticated clients can resolve it. Add payment-provider hostnames only if the portal checkout requires them.
5. Ensure the portal origin is HTTPS and reachable from the hotspot client before authentication. Do not upload the template with either placeholder unchanged.
6. Configure RADIUS auth/accounting to the FreeRADIUS host and its matching per-NAS secret. Verify the source address used by the router matches the registered FreeRADIUS client stanza.
7. From a fresh client, trigger the captive portal, redeem a test voucher, and confirm the browser submits the challenge response by POST to the registered NAS `/login` endpoint. Confirm Access-Accept and the expected session attributes in FreeRADIUS logs.

The RouterOS template passes the CHAP ID/challenge and client/NAS context to `/hotspot`. The portal revalidates the voucher and registered NAS, computes the HTTP-CHAP response server-side, then POSTs the response to the trusted HotSpot address. The voucher password is not included in the URL. The NAS remains responsible for the RADIUS Access-Request.

**Important:** this deployment template has passed repository CI and FreeRADIUS config parsing, but the actual physical-router/browser hand-back still requires staging validation. Do not treat the runbook as evidence that a live router has already passed this test.

**CoovaChilli**: configure `uamserver` from the deployment's `PORTAL_BASE_URL` (for example, its `/hotspot` path). Chilli appends `uamip`/`uamport`/`challenge`/`mac`/`ip`; the portal accepts the UAM endpoint only when its private IPv4 address and port exactly match the selected NAS's registered `hotspotAddress`, then hands back `http://uamip:uamport/logon?username=<code>&password=<code>`.

This implementation is not deployment-neutral: the current security branch adds the DB-backed FreeRADIUS client renderer, stricter NAS identity checks and host/container firewall controls. Follow `docs/runbooks/nas-managed-hotspot.md` for the release gates; do not assume that updating only the app image is sufficient.

### Verification (all live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite (`bun test scripts/dev/unit/`) | **113/113** (19 new hotspot tests: MAC dialects, device-identity fallbacks, lifecycle matrix incl. RECONNECT, hostile `dst` dropped, MikroTik/chilli hand-back URLs, retail-only plan projection) |
| Plan board as the public API | exactly the 7 seed plans, retail fields only (`priceNaira`, speeds, data GB, validity label) |
| RouterOS external portal hand-back | Current path uses `infra/mikrotik/hotspot/login.html`, HTTPS portal context, server-generated CHAP response and POST to the registered `hotspotAddress`; physical-router validation is pending. The earlier GET URL example is obsolete. |
| RADIUS wire auth **as the voucher code** (real UDP → FreeRADIUS → rlm_rest) | **Access-Accept**, authenticator OK, Session-Timeout + Idle-Timeout + interim + WISPr VSAs + `Mikrotik-Rate-Limit 4096k/10240k` + "Welcome to Heedfx ISP" |
| RADIUS accounting start/interim/stop | Accounting-Response each; DB `RadiusSession` STOPPED with counters, subscription `dataUsedMb` advanced, FUP evaluated |
| Reconnect (same code + device) | `RECONNECT` idempotent — no second redemption (BR-015), same subscription reference |
| Device status endpoint | `online: true`, plan + expiry |
| Negatives | unknown code **404**; AVAILABLE central stock **422 NOT_SOLD_YET** (BR-012); malformed code **422**; 11 rapid connects → **429** on #11 (fresh XFF bucket: exactly 10 pass) |
| DB state dump (`verify-hotspot-state.ts`) | walk-in customer `HFX-C-HOTSPOT` (COMMUNITY), device services `HFX-S-0075`/`HFX-S-0076` (HOTSPOT, `AA:BB:CC:DD:EE:12`/`:42`), vouchers REDEEMED → ACTIVE subscriptions (source VOUCHER), RadiusSessions + `HOTSPOT_CONNECT`/`HOTSPOT_RECONNECT` audits with masked codes |
| Browser walkthrough (agent-browser, 420 px viewport) | h01 portal open (status card + 7-plan board) → h02 "You are online" receipt (HFX-SUB-100686) → h03 returning device "This device is online — Day Pass 24h — access ends …" |

Evidence screenshots: `download/h01-portal-open.png`,
`download/h02-portal-online.png`, `download/h03-returning-device-online.png`.

**Fresh-lifecycle re-verification (2026-11-19, later sandbox recycle)**: the
full chain re-ran clean after a cold boot — tsc clean, 113/113 unit tests,
`boot-portal-lab.sh` self-heals `.env` + app + FreeRADIUS, new code
`HFXV-E53E-…` → REDEEM `HFX-SUB-100687` → real Access-Accept + acct
start/interim/stop over UDP → RECONNECT idempotent → device status online →
central-stock code still `NOT_SOLD_YET` (BR-012). Portal page re-rendered at
420 px with the returning-device card live. No code changes; the runbook
reproduce block above is the exact sequence used.

### Reproduce

```bash
bash scripts/dev/boot-portal-lab.sh            # env self-heal + app + FreeRADIUS
bun scripts/dev/hotspot-demo-setup.ts          # sells 2 Day Pass codes (agent rail), prints them
open http://127.0.0.1:3000/hotspot?nas=NAS-LKK-01&mac=AA:BB:CC:DD:EE:12&ip=10.5.50.23
#   Lab portal-only flow: enter a printed code → receipt. For RouterOS CHAP,
#   use the installed login.html template and test on a client behind the NAS.
python3 scripts/dev/radius_lab_client.py auth <code> <code>   # prove Access-Accept
bun scripts/dev/verify-hotspot-state.ts AA:BB:CC:DD:EE:12 <code>
```

### Demo state created this run

Walk-in customer `HFX-C-HOTSPOT` + account `HFX-A-HOTSPOT`, device services
`HFX-S-0075` / `HFX-S-0076`, redeemed codes `HFXV-72AA-…`, `HFXV-732A-…`,
`HFXV-A09B-…` against them. These are real operator-grade rows — delete the
walk-in customer (cascades nothing) or leave them as live hotspot demo data.

## 22. Portal online purchase — buy a plan with your card, connect instantly (2026-11-19)

**Ask**: continue the captive portal (§21) with the "no agent nearby" half:
a walk-in visitor should be able to **pay online** (Flutterwave hosted
checkout, labelled simulation in the lab) and get connected in the same
session — without ever touching an agent-bought code.

### Architecture (money → entitlement → connectivity)

```
visitor picks a plan on /hotspot → POST /api/hotspot/purchase
  ├─ stock gate: plan must be board-eligible (ACTIVE + wholesale-priced,
  │   BR-012) AND central stock ≥ 1 — never take money for an empty shelf
  ├─ walk-in provisioning (§21 engine) + wallet create-if-missing
  ├─ Payment row: purpose = "VOUCHER_PURCHASE:<productCode>", amount =
  │   SERVER retail price (visitor never submits an amount), provider =
  │   FLUTTERWAVE (keys set) or MOCK simulation, FR-PAY-004 idempotencyKey
  │   = "portal-<token>" (the 128-bit buyer token minted here)
  └─ adapter.initiate → hosted checkout; return URL carries pay=<ref>&ptok=<token>
visitor pays on the provider page (lab: settlePayment engine directly)
  └─ verified callback → settlePayment credits the walk-in wallet
       (FUND-<ref> ledger, idempotent) → settlement hook sells ONE unit of
       central stock to the walk-in account: voucher SOLD (the exact state an
       agent sale produces) + VoucherTransaction marker "Portal purchase #<ref>#"
portal page polls GET /api/hotspot/purchase/status?ref=&token=
  ├─ PENDING → keep waiting (3 s interval, ~2 min ceiling)
  ├─ SUCCESSFUL → returns the FULL code to the token holder only
  └─ the page auto-calls /api/hotspot/connect with it → §21 redeem rail →
      walk-in service subscription → MikroTik/chilli hand-back → real
      RADIUS Access-Accept (proven below) → internet
```

Authorisation still never bypasses FreeRADIUS: purchase produces an
entitlement (SOLD voucher), connectivity happens only through the §21
connect + RADIUS path.

### New pieces

| Piece | File |
| --- | --- |
| Purchase core: purpose payload encode/parse, token discipline (mint/verify, constant-time), return-URL builder, initiation (stock gate, provisioning, wallet, Payment, adapter call), idempotent activation (guarded central-stock claim + `#ref#` marker), token-authenticated poll with self-heal | `src/lib/hotspot-purchase.ts` |
| `POST /api/hotspot/purchase` — public buy: 5/min per IP + 3/min per (IP, plan) so the buy button cannot be a payment-initiation amplifier | `src/app/api/hotspot/purchase/route.ts` |
| `GET /api/hotspot/purchase/status` — buyer-authenticated poll; unknown ref and wrong token both 404 | `src/app/api/hotspot/purchase/status/route.ts` |
| Settlement hook — after the verified credit, portal-purpose payments activate best-effort; a failure is audited (`PORTAL_ACTIVATION_FAILED`) and MUST NOT fail the webhook ack; the poll self-heals the gap | `src/lib/payments/settle.ts` |
| Buy tab on the portal: plan select (server price), waiting card, return-leg resume (`?pay=&ptok=`), auto-connect on SUCCESS | `src/components/isp/captive-portal-view.tsx` |
| Pure-surface unit tests (purpose payload, token gate, return URL) | `scripts/dev/unit/hotspot-purchase.test.ts` |
| Live E2E driver | `scripts/dev/verify-portal-purchase.ts` |

### Security posture

- **Code disclosure**: references are sequential and guessable, so the full
  voucher code only ever goes to the holder of the 128-bit token stored as
  the payment's idempotency key; wrong token ≡ unknown ref (same 404).
- **Server-authoritative money**: amount comes from `product.retailPrice`;
  settlement only via `settlePayment` after adapter-verified callback
  (FR-PAY-003); the wallet credit and the stock sale are each idempotent
  (unique FUND ledger row; state-guarded claim + `#ref#` marker).
- **Stock gate at initiation** — zero central stock → 422
  `PLAN_OUT_OF_STOCK` before any provider session; a race that empties the
  shelf between initiation and settlement surfaces as an audited
  `PORTAL_ACTIVATION_FAILED`/`NO_STOCK` for operator refund, never a silent
  paid-nothing row.
- Rate limits on both public endpoints; device walk-in rows reuse the §21
  P2002-safe provisioning.

### Verification (all live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **124/124** (11 new: purpose payload round-trip + hostile codes, token mint/verify incl. length/prefix/tracker attacks, `#ref#` marker prefix-collision safety, return-URL append/encode) |
| E2E `verify-portal-purchase.ts` | init `PAY-000046` (MOCK/SIMULATED, ₦500 server price) → poll PENDING → wrong-token/unknown-ref both **404** → engine settle → poll SUCCESSFUL + code `HFXV-DAB1-…` → re-poll same code (idempotent) → connect **REDEEM** `HFX-SUB-100688` → payment `SUCCESSFUL VOUCHER_PURCHASE:PRD-DAY-PASS`, ledger FUNDING ₦500, voucher `soldToAccount` set, marker tx note `Portal purchase #PAY-000046#` |
| RADIUS wire auth **as the purchased code** (real UDP → FreeRADIUS) | **Access-Accept**, authenticator OK, rate-limit VSAs + "Welcome to Heedfx ISP" |
| Buy-tab walkthrough (agent-browser 420 px) | buy tab → plan select → "Demo provider — waiting for the lab settlement… PAY-000052" → engine settle → receipt "You are online", code `HFXV-AF60-…`, activation ref HFX-SUB-100691, auto hand-back to the NAS login URL → reopening the portal shows "This device is online — Day Pass 24h" |
| Stock gate in the UI | Flex Fiber (empty shelf) → explained refusal "temporarily out of stock online — buy a code from any Heedfx agent shop", no payment row created |
| Rate limits (fresh XFF bucket) | rapid buys: 201/201/201 → **429** from #4 (per-plan bucket binds before the 5/min IP bucket) |
| Negatives | unknown plan **404 PLAN_NOT_FOUND** |

Evidence: `download/b01-portal-buy-waiting.png` (buy tab + waiting card),
`download/b02-portal-buy-online.png` (post-settlement receipt).

### Reproduce

```bash
bash scripts/dev/boot-portal-lab.sh
bun scripts/dev/verify-portal-purchase.ts AA:BB:CC:DD:EE:88   # full API chain incl. settlement + connect
#   browser: open /hotspot → "Buy online" tab → pick a plan → Buy
#   (lab settles via the engine; with FLW keys the hosted checkout takes over)
python3 scripts/dev/radius_lab_client.py auth <code> <code>   # Access-Accept as the purchased code
```

### Demo state created this run

Payments `PAY-000046`/`PAY-000047`/`PAY-000051`/`PAY-000052`
(`VOUCHER_PURCHASE:PRD-DAY-PASS`, SUCCESSFUL), walk-in wallet credited
₦500 per settled purchase, sold/redeemed codes `HFXV-DAB1-…`, `HFXV-AF60-…`,
subscriptions `HFX-SUB-100688`/`HFX-SUB-100691` on devices
`AA:BB:CC:DD:EE:88`/`:66`/`:99`. Three PENDING payments from the rate-limit
probe (`PAY-000048..50`) are harmless — they never settled and hold no stock.

## 23. Physical MikroTik NAS wired per §21 — bench bring-up, and the wire bugs it exposed (2026-11-19)

**Ask**: wire a physical MikroTik NAS per §21. No RouterOS hardware in the
sandbox, so the wiring was done as: (1) a per-NAS wiring generator that prints
the exact §21 paste block for a device row, (2) a RouterOS-shaped NAS
simulator that speaks the box's real wire protocols (hotspot web login, RADIUS
access/accounting over UDP, RFC 5176 CoA/Disconnect on :3799, RouterOS REST),
and (3) a bench acceptance that walks the full §21 chain through the real
FreeRADIUS. Four platform wire bugs fell out of it — none of them visible to
any REST-level test.

### New pieces

| Piece | File |
| --- | --- |
| Physical-NAS stand-in: hotspot web (landing 302 → portal with `nas`/`mac`/`ip`, `GET /login` performs the RADIUS round trip itself, Access-Accept attributes applied, Session-Timeout honoured), RFC 2866 accounting Start/Interim(lab-accelerated)/Stop, RFC 5176 CoA listener (validates Message-Authenticator, applies rate limits / disconnects, answers with a Response Authenticator, NAKs unknown sessions with Error-Cause 503), RouterOS REST shim (`/rest/ppp/secret`, `/rest/queue/simple`, `/rest/ppp/active`, `/rest/ip/hotspot/active`, `/rest/ip/firewall/filter`; RouterOS `.id`, `place-before`, and 204 DELETE semantics), `GET /status` bench mirror | `scripts/dev/mikrotik-nas-sim.py` |
| Per-NAS wiring generator — reads the `NASDevice` row (+ `--register` to create it) and prints the value-interpolated §21 RouterOS paste block, the stock `login.html` redirect and adapter/CoA state; production RADIUS clients are rendered from encrypted ONLINE NASDevice rows, so the tool never prints a FreeRADIUS shared-secret stanza | `scripts/dev/nas-wiring.ts` |
| Bench acceptance driver — 43 checks: RouterOS login.html CHAP challenge → voucher redemption → one-use CHAP hand-back (no credentials in URLs; replay rejected) → NAS POST /login → real UDP CHAP Access-Request/Access-Accept → accounting Start/Interim → validated CoA speed ACK and unknown-session NAK → CoA disconnect + Accounting-Stop → fail-closed HotSpot PROVISION and untyped REST disconnect negatives → HotSpot MAC and username REST disconnects (without deleting PPP sessions) → PPP speed/disconnect → social rules staged at forward-chain head, read-back-verified and idempotent apply/remove → device-binding refusal and legitimate reconnect | `scripts/dev/verify-nas-wiring.ts` |
| Scratch CoA wire probe | `scripts/dev/coa-probe.py` |

### Platform fixes the physical wire forced (all invisible to REST-level tests)

| Bug | Effect on a real box | Fix |
| --- | --- | --- |
| `buildCoaPacket` used a **2-byte packet head**, so `writeUInt16BE(length, 2)` clobbered authenticator[0:2] | Every CoA/Disconnect-Request shipped a 14-byte Request Authenticator with the first attribute header eaten — no RFC-compliant NAS could parse it; enforcement "succeeded" only because the old path never talked to a real NAS | 4-byte head (`[code, id, lenHi, lenLo]`), authenticator intact (`src/lib/gateway.ts`) |
| `maAttr.set(mac, 2)` wrote the HMAC into a **detached buffer** | The wire carried an all-zero Message-Authenticator — a RouterOS `incoming` listener drops such packets (exactly what the sim did) | HMAC written into the shipped packet (`withMa.set(mac, withMa.length - 16)`) |
| Mikrotik VSA vendor bytes `0x3a6c`/comment said 14988 | Vendor 14956 ≠ Mikrotik's IANA 14988 (0x3a8c) — **RouterOS silently ignores** the rate-limit TLV, so CoA throttles were no-ops on real hardware | `0x00,0x00,0x3a,0x8c` (`vsaMikrotikRateLimit`) |
| Disconnect dispatched as **CoA-Request (43)**; validator only knew ACK 44/NAK 45 | RFC 5176 §3: a session kill is Disconnect-Request (40) answered by Disconnect-ACK (41)/NAK (42) — the platform ignored the genuine Disconnect-ACK and timed out | `DISCONNECT` sends code 40 and expects 41/42; `coaAckAuthenticatorValid` accepts the full RFC 5176 response set (`src/lib/coa.ts`) |

Sim-side lessons (encode as lab lore): PAP XOR-chains over the **previous
cipher block** (RFC 2865 §5.2), Message-Authenticator must be written at its
known offset (never "first 16-zero run" replacement), and NAS-internal locks
must be reentrant (`threading.RLock`) — a log call inside a locked region on a
plain `Lock` self-deadlocked the box and made every later CoA reply time out.

### Wiring procedure (what an operator actually runs)

```bash
# Put independently generated values in the protected local .env (never in argv or source):
# NAS_RADIUS_SECRET=<64 hex, LAB ONLY>  HFX_NAS_CREDENTIAL_KEY=<64 hex>
# NAS_API_SECRET=<64 hex>     RADIUS_REST_SECRET=<48 hex>
# For the physical NAS also set:
# RADIUS_HOST=10.22.32.10
# PORTAL_BASE_URL=https://<client-reachable-portal-host>
set -a; source .env; set +a
bash scripts/dev/boot-portal-lab.sh                                   # app + FreeRADIUS
bun scripts/dev/verify-nas-wiring.ts NAS-BENCH-01                     # self-contained bench row + CHAP/RADIUS/CoA/REST acceptance

# Print the physical RB5009 config from its existing NASDevice row:
bun scripts/dev/nas-wiring.ts --code NAS-LKK-01

# If registering a new physical NAS, pass only non-secret metadata as arguments.
# Keep NAS_API_SECRET in the protected environment. This wiring command is lab-only;
# production uses the encrypted per-NAS secret configured in Admin → Network.
bun scripts/dev/nas-wiring.ts --code NAS-LKK-01 --register --ip 10.22.32.1 \
    --hotspot-address 10.32.0.1 --site EPE --api-base https://10.22.32.1 \
    --api-user hfx-api
```

`buildNasRedirect` also honours `ip:port` on the row (bench/labs on
nonstandard HTTP ports); production hotspot always serves :80 and keeps a bare
address. The per-NAS RADIUS/CoA shared secret is encrypted in the NAS row. The production
`radius-client-render` service decrypts ONLINE NAS rows into the ignored,
mode-0600 `clients.generated.conf`; do not hand-edit or commit that file. For
MikroTik, each encrypted per-NAS CoA/RADIUS secret must match that router's
`/radius` entry. Production does not read `NAS_RADIUS_SECRET`.

### Verification (all live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **127/127** (3 new: bench hand-back keeps host:port + stays MIKROTIK; Disconnect-ACK/NAK Response Authenticators validate — the pair the platform previously ignored) |
| Hotspot landing | 302 → `portal/hotspot?nas=NAS-BENCH-01&mac=AA-BB-CC-DD-EE-F0&ip=10.5.50.41` (§21 stock-login.html pattern) |
| Portal connect (`nas=NAS-BENCH-01`) | REDEEM, `redirect.adapter=MIKROTIK`, hand-back `http://127.0.0.1:8080/login?username=<code>&password=<code>&popup=true&dst=…` |
| Hand-back → NAS RADIUS round trip (real UDP → FreeRADIUS → rlm_rest) | **Access-Accept**, authenticator OK, `Session-Timeout 86399`, `Mikrotik-Rate-Limit 4096k/10240k`, WISPr BW VSAs, "Welcome to Heedfx ISP"; session opened, acct Start + 3 s Interims with counters |
| DB state | RadiusSession **ACTIVE** on NAS-BENCH-01 → CoA disconnect → **STOPPED** (`sessionTimeSec 3`, counters landed); subscription `HFX-SUB-100700` still ACTIVE with `dataUsedMb` advanced; walk-in service `HFX-S-0082` ("Hotspot zone — NAS-BENCH-01") |
| RADIUS CoA speed change | **CoA-ACK** validated (Response Authenticator per RFC 5176 §4.2), sim session rate-limit → `8192/2048`, EnforcementLog SUCCESS `RADIUS_COA` |
| CoA negative (unknown session) | Disconnect-NAK w/ Error-Cause 503 → dispatch **FAILED** recorded (BR-037, no silent success) |
| RADIUS CoA disconnect | **Disconnect-ACK**, NAS sends Accounting-Stop (Terminate-Cause Admin-Reset), hotspot sessions empty, plan entitlement untouched |
| RouterOS REST (MIKROTIK_API) | PPP secret rate-limit patched (`4096k/1024k`), `/rest/ppp/active` row deleted on disconnect — both SUCCESS |
| RECONNECT | same code → `RECONNECT` idempotent (BR-015), same subscription ref, fresh MIKROTIK hand-back |

Evidence: `download/nas-wiring-acceptance.log` (18/18 PASS, timestamps),
`download/nas-sim-transcript.log` (the NAS's own wire log — /login → Access-Accept
→ acct Start/Interim → CoA speed → Disconnect + acct STOP → REST PATCH/DELETE).

### Go-live checklist (real hAP/CCR on the bench)

1. Point the box at the platform: paste the generated block (portal host +
   Flutterwave walled garden, `/radius add` with the NAS↔FreeRADIUS secret,
   `/radius incoming add accept=yes`).
2. Ensure the NAS row is ONLINE with the exact RADIUS packet-source IPv4 and
   encrypted shared secret. Run `docker compose up -d --force-recreate
   radius-client-render`, then restart FreeRADIUS; the renderer builds the
   production allowlist from PostgreSQL. Keep `lab-loopback` lab-only.
3. Fill the row's adapter credentials (REST user + CoA secret) — the
   enforcement dispatch prefers MIKROTIK_API and falls back to RADIUS_COA.
4. Rotate every lab secret (NAS↔FreeRADIUS, CoA, REST API user), serve the
   portal over HTTPS, and re-run `bun scripts/dev/verify-nas-wiring.ts
   <code>` with the real box's row before cutting traffic.

### Re-verification + the fifth wire bug the re-run caught (2026-11-19, same lifecycle)

Re-running the bench acceptance after the §23 build caught a **flaky leg 9**
(RouterOS REST speed patch): the dispatch intermittently failed with
`The socket connection was closed unexpectedly` and the box kept the old
rate-limit. Root cause was a two-sided keep-alive race, invisible when each
side is tested alone:

- The sim's `BaseHTTPRequestHandler` spoke **HTTP/1.0** (close-after-response)
  while Bun's fetch pools HTTP/1.1 keep-alive sockets — the PATCH could ride a
  socket the server had just closed.
- The platform's `mikrotikFetch` had **no transport retry** — one dropped
  socket failed the whole MIKROTIK_API dispatch (recorded FAILED per BR-037,
  but it was a transport flake, not a real NAS refusal).

Fixes (both small, both now permanent):

| Side | Fix |
| --- | --- |
| Bench sim (`scripts/dev/mikrotik-nas-sim.py`) | both handlers are proper **HTTP/1.1 keep-alive** (all responses already carried `Content-Length`; idle threads retire after 30 s). Real RouterOS REST is HTTP/1.1 too, so this is the faithful stand-in |
| Platform (`src/lib/gateway.ts` `mikrotikFetch`) | transport errors get **exactly one clean retry** (PATCH/DELETE are value-idempotent); HTTP error responses are authoritative RouterOS answers and are never retried |

Result: **18/18 PASS, twice back-to-back** (run A and run B, `FAILED: 0` both),
tsc clean, unit suite 127/127 — refreshed evidence in
`download/nas-wiring-acceptance.log` and `download/nas-sim-transcript.log`.
Lesson for the real box: if the hAP's REST ever drops a socket mid-dispatch,
the platform now absorbs one blip; two in a row still surfaces as a FAILED
enforcement row with the genuine error — exactly what an operator wants to see.

### Physical bring-up pack — superseded

The historical NAS-LKK-01 paste pack contained stale addressing, a hardcoded portal redirect and a committed RADIUS credential. It is removed from the current tree and must not be used.

For the current DB-managed NAS flow, follow `docs/runbooks/nas-managed-hotspot.md` and render the RouterOS login template from the Admin-managed NAS record. The live appliance configuration remains a separate operator action. Production FreeRADIUS now renders its client allowlist from all ONLINE NASDevice rows and their encrypted per-NAS credentials. Admin changes are not hot-reloaded: rerun `radius-client-render` and restart FreeRADIUS in a controlled window. The physical RB5009 acceptance gates still remain before cutting traffic over.

## 24. Voucher device binding (BR-016) — a used code works only on the device that used it (2026-11-23)

**Ask**: "User or device should not use/load the same voucher/code already
used. If someone uses a code and walks away, and someone else picks up the
voucher paper and enters it, that is unauthorized use." FR-VCH-010 already
pins redemption to once (BR-015); BR-016 closes the remaining hole: while the
plan is live, the SAME code previously logged ANY device back in (the RECONNECT
branch never compared devices) — the second person rode the first device's
subscription for free. Now the code is bound to the device that redeemed it.

### The two gates (defence in depth)

| Gate | File | Behaviour |
| --- | --- | --- |
| Portal (explained refusal) | `src/lib/hotspot.ts` `connectVoucher` | RECONNECT compares the incoming device identity with the redeeming service's `networkIdentity`; mismatch → audited `HOTSPOT_DEVICE_MISMATCH` + 422 `DEVICE_MISMATCH` with the one-code-one-device message. REDEEM is unchanged — first activation IS the binding. |
| RADIUS wire (backstop) | `src/lib/aaa/radius.ts` `authorizeRadius` | A device that bypasses the portal and hits the NAS login directly sends its MAC as Calling-Station-Id; if it differs from the bound MAC → `VOUCHER_DEVICE_MISMATCH` → Access-Reject (generic "Access denied" body, full reason in the RADIUS_AUTH_REJECT audit row). |

The pure predicate `voucherDeviceMatches(incoming, bound)` (unit-tested):

| bound \ incoming | MAC | `IP-<addr>` | `PORTAL-<random>` |
| --- | --- | --- | --- |
| **MAC** | canonical compare (dialects collapse) | reject | reject |
| **`IP-<addr>`** | reject | verbatim compare | reject |
| **`PORTAL-<random>`** | reject | reject | allow |

Tolerances, both deliberate: a **`PORTAL-<random>` bound identity** (lab
direct visits with no NAS params — `deviceIdentity` last resort) has nothing
to bind to, so the gate stays open; production NAS visits always carry a MAC.
A NAS that **omits Calling-Station-Id** on the wire cannot be bound — the
request is allowed (same tolerance as the subscriber path's NAS-scope binding;
verified: the bare `radius_lab_client.py` probe still gets Access-Accept).

### Verification (all live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **133/133** (6 new BR-016: dialect-equivalent MACs match, foreign MAC/IP/portal identities never do, `PORTAL-` bound lab identity stays open, message text) |
| Bench acceptance (`verify-nas-wiring.ts`) | **21/21 PASS** — 18 previous legs + 3 new: portal refusal 422 `DEVICE_MISMATCH` (fresh XFF device `AA-BB-CC-DD-EE-F1`), `HOTSPOT_DEVICE_MISMATCH` audit row carries bound vs attempted device, NAS `/login?…&mac=<foreign>` → real UDP Access-Reject |
| Legitimate device unaffected | same-device RECONNECT leg still passes (no false rejection), fresh hand-back, no second redemption |
| No-CSID tolerance | `radius_lab_client.py auth` (no Calling-Station-Id) → Access-Accept |
| Sim capability | `mikrotik-nas-sim.py` `/login` accepts `mac=` override to simulate a second physical device (bench-only; real boxes send their own CSID) |

Mid-run note: the first acceptance attempt in this round failed 9 legs with
"no reply from the RADIUS server" — a sandbox recycle had killed FreeRADIUS
mid-turn (`/tmp/freeradius.log` gone, app unreachable minutes later). Not a
code regression: after `boot-portal-lab.sh` the identical suite went 21/21.

### Reproduce

```bash
bash scripts/dev/boot-portal-lab.sh
bun scripts/dev/verify-nas-wiring.ts NAS-BENCH-01        # leg 9b = BR-016
# manual: sell a code, connect device A, then
curl -X POST http://127.0.0.1:3000/api/hotspot/connect -H 'Content-Type: application/json' \
  -d '{"code":"<live-code>","mac":"11-22-33-44-55-66","ip":"10.5.50.99","nas":"NAS-BENCH-01"}'
#   → 422 {"error":{"code":"DEVICE_MISMATCH","message":"This code is already active on the device that first used it. …"}}
```

## 25. Portal self-registration — a walk-in can claim an account, and the device goes with it (2026-11-23)

**Ask**: "Can hotspot user create/register for account?" — and, after the
previous section's device binding, "continue with portal registration UI on
/hotspot (linking walk-ins to accounts)". The hotspot plane is account-less by
design (device MAC = identity, §21); registration existed only on the customer
plane (mobile app `POST /api/mobile/auth/register`). Now the captive portal
itself carries a third tab — **Code / Buy / Account** — where a walk-in creates
a real customer account and, in the same request, the device's HOTSPOT service
moves from the shared walk-in record (`HFX-C-HOTSPOT`) into that account.

### Surfaces

| Surface | File | Behaviour |
| --- | --- | --- |
| Portal tab | `src/components/isp/captive-portal-view.tsx` | Third tab with name/email/phone(optional)/password; success panel shows the account number, the linked device, and the verification-code note (dev OTP echo only behind the gate). Unlinked case (no NAS MAC) points to `/portal` sign-in. |
| Public API | `src/app/api/hotspot/register/route.ts` | 5/min per IP + 4/min per email rate limits; reuses `registerCustomerIdentity` verbatim (scrypt hash, atomic Customer+Account+Wallet, OTP); type pinned to `HOTSPOT`; device linking is MAC-backed only — IP/`PORTAL-` lab identities never link. |
| Linking engine | `src/lib/hotspot.ts` `ensureWalkinProvision` | Optional `owner` param: a device WITHOUT a service gets one provisioned straight under the new account; a device with a walk-in-owned service gets it re-parented (audited `HOTSPOT_DEVICE_CLAIM`); a service owned by a REAL account is never re-parented — a second registration cannot steal another customer's device. Without `owner` the §21 walk-in rail is byte-identical. |
| Sequence fix | `src/lib/customer-auth.ts` `registerCustomerIdentity` | LATENT BUG (found live): the next-customer-code scan took the lexicographically-highest `HFX-C-` code — since §21 that is `HFX-C-HOTSPOT`, so `parseInt("HOTSPOT")` = NaN reset every new registration to seq 1 → five P2002 collisions → 503 "Could not allocate a customer code". Any self-registration after §21 would have failed. The scan now derives the max NUMERIC suffix from the recent window and skips special codes. |

**Economics of the link**: after claiming, `connectVoucher` finds the device's
service by `networkIdentity` under the real account, so every later voucher
activation and portal purchase lands in the customer's own history — usage,
FUP counters and reports follow the person, not the shared walk-in record.

### Verification (all live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **133/133** (linking is DB-level; covered live below, pure BR-016 suite untouched) |
| E2E (`scripts/dev/verify-portal-register.ts`) | **25/25 PASS, back-to-back ×2** — connect-first claim (service re-parented + audit row), register-first provision, next voucher lands under HER account, no-MAC account links nothing, second registration cannot steal device A, same-device RECONNECT + foreign-device `DEVICE_MISMATCH` regressions, duplicate email 409, short password VALIDATION |
| Browser UI (agent-browser 420×900) | Account tab form → registered device `AA:BB:CC:DD:EE:C1` → "Account created HFX-A-0129" + linked-device panel (evidence `download/h04-portal-register-form.png`, `download/h05-portal-register-success.png`) |
| Harness determinism | first acceptance runs tripped two HARNESS bugs, both fixed in the driver: per-IP register buckets collided back-to-back (run-unique XFF now), and the run-unique MAC originally took high timestamp bits that roll every 65 s/4.7 h → MACs repeated across runs minutes apart; low bytes (1–256 ms granularity) now |

Evidence: `download/portal-register-acceptance.log` (25/25), screenshots above.

### Reproduce

```bash
bash scripts/dev/boot-portal-lab.sh
bun scripts/dev/verify-portal-register.ts          # 25/25, idempotent back-to-back
# manual: open http://127.0.0.1:3000/hotspot?nas=NAS-LKK-01&mac=AA-BB-CC-DD-EE-0A&ip=10.5.50.77
#   → Account tab → fill form → "Account created … This device (…) is linked to your account"
curl -X POST http://127.0.0.1:3000/api/hotspot/register -H 'Content-Type: application/json' \
  -d '{"name":"Test","email":"t@x.ng","password":"password123","mac":"AA-BB-CC-DD-EE-0A","nas":"NAS-LKK-01"}'
#   → 201 {"data":{"accountNumber":"HFX-A-…","device":"AA:BB:CC:DD:EE:0A","linked":true, …}}
```

### The journey closes at the portal (2026-11-23, same lifecycle)

The §25 success panel promises "enter it in the app or portal to verify your
contact" — the portal half of that promise is now real, and the whole walk-in
journey is verified end to end:

| Surface | File | Behaviour |
| --- | --- | --- |
| Contact verification UI | `src/app/portal/page.tsx` `VerifyContactCard` | Home-tab card shown while `contactVerified` is false: 6-digit input (numeric-only, one-time-code autocomplete) → the SAME hardened `/api/mobile/auth/verify` the app uses (per-IP + per-account caps, attempt budget); success toast + reload removes the card and flips `contactVerified` + `verifiedEmail/verifiedPhone` on the customer row. |
| Login footer | same file | "Register from the Heedfx mobile app — or the Account tab of any Heedfx hotspot portal — then sign in here." |
| Journey driver | `scripts/dev/verify-register-to-portal.ts` | Register at hotspot → linked device redeems → portal login (same `/api/mobile/*` rail) → home shows HER HOTSPOT service + active Day Pass + wallet → wrong code refused → real code verifies → home aggregate + customer row flip. |

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **133/133** |
| Journey E2E | **16/16 PASS** (`download/register-to-portal-journey.log`) |
| Browser UI (agent-browser 420×900) | fresh walk-in `HFX-A-0132` signs in at `/portal` → verify card with her email → code `238932` → card gone (evidence `download/p01-portal-walkin-verify.png`, `download/p02-portal-walkin-verified.png`) |


## 26. PPPoE one-device rule (BR-043) — subscriber credentials, RouterOS only-one style (2026-11-23)

**Ask**: "Continue developing and same one-device rule on PPPoE subscriber
credentials (RouterOS only-one-style)". §24 bound hotspot VOUCHERS to the
device that redeemed them (BR-016); the PPPoE plane still had no device
discipline — a harvested username/password could be dialed from any CPE on any
NAS, and one credential could hold live sessions across the whole estate.
BR-043 extends the same one-device principle to PPPoE subscriber credentials,
with the RouterOS `only-one` semantics an operator expects: the credentials
live on the CPE that first brought them up, and they carry one live session.

### The rule — three parts

1. **Device binding (first use wins).** The first fully-accepted authorize
   binds the Calling-Station-Id (the CPE MAC a RouterOS NAS always sends on
   PPPoE) to `Service.boundDeviceIdentity` (canonical `AA:BB:CC:DD:EE:FF`,
   with `boundDeviceAt`). Any later auth from a different MAC is rejected on
   the wire and audited `PPPOE_DEVICE_MISMATCH` with bound vs attempted
   device. The bind write is a conditional flip of the still-null column —
   two racing first-uses cannot both bind; the loser gets the same MISMATCH
   reject. The bind happens only AFTER every other gate (password, NAS scope,
   service/customer status, subscription, FUP) — a failed auth never poisons
   the binding, and a thief without the password still just sees BAD_PASSWORD
   (checked first, so the reject path cannot be used to probe binding state).
2. **Only-one concurrency (cross-NAS).** While a session on the credentials
   is demonstrably alive — reported within 2 × interim interval, floored at
   10 minutes (BR-021 pacing 300 s → 600 s) — the same credentials cannot
   open a session on a DIFFERENT known NAS: `PPPOE_ONLY_ONE` reject + audit
   naming the live NAS vs the attempted one. Same-NAS re-auths stay allowed
   (the NAS that owns the wire is authoritative for its own sessions;
   RouterOS enforces only-one per box itself), and unresolvable NAS
   identifiers are logged but not refused — the same tolerance doctrine as
   the existing NAS-scope binding gate.
3. **Self-heal — never a permanent lockout.** A session silent past the
   freshness window (power cut, lost Accounting-Stop, NAS reboot) is a
   zombie, not a live session: the next authorize reaps it `ACTIVE → STALE`
   (the schema state provisioned for exactly this and never set before) and
   the customer reconnects. A late acct Stop still closes a reaped row
   cleanly. A NAS that omits Calling-Station-Id entirely is tolerated
   without rebinding — the BR-016 doctrine verbatim: a NAS that omits the
   attribute cannot be bound (RouterOS always sends it for PPPoE, so
   production enforcement is unaffected).

| Surface | File | Behaviour |
| --- | --- | --- |
| Pure decisions | `src/lib/aaa/radius.ts` `pppoeDeviceVerdict` / `pppoeFreshnessWindowSec` / `splitFreshSessions` | BIND / MATCH / MISMATCH / UNBINDABLE verdicts with MAC-dialect collapse; liveness window (≥ 10 min, 2 × interim); fresh vs stale split with `lastUpdateAt ?? startedAt` baseline |
| Wire enforcement | same file, `authorizeRadius` subscriber path | `type === "PPPOE"` only — the voucher path, MAC-auth HOTSPOT services and STARLINK_KIT/DEDICATED are untouched; reject reasons `PPPOE_DEVICE_MISMATCH` / `PPPOE_ONLY_ONE`, HTTP body stays generic (AX-44 anti-oracle), full detail in `RADIUS_AUTH_REJECT` + `PPPOE_*` audit rows |
| Storage | `prisma/schema.prisma` + init migration | `Service.boundDeviceIdentity` / `Service.boundDeviceAt`; Postgres variant regenerated from the canonical schema |
| Support path | `POST /api/services/[id]/device` `{action:"RESET_DEVICE_BINDING"}` | `services.write` RBAC, audited `SERVICE_DEVICE_RESET` (before/after) — the legitimate CPE-replacement flow. Deliberately NOT reachable by customers: a stolen credential must not be able to unbind itself |
| Lab client | `scripts/dev/radius_lab_client.py` | `auth <user> <password> [calling-station-id]` sends attribute 31; `RADIUS_LAB_NAS` overrides the NAS-Identifier for cross-NAS legs |
| Acceptance | `scripts/dev/verify-pppoe-one-device.ts` | 15 legs live over real UDP through FreeRADIUS (fixture chain created and deleted per run, audit rows kept as evidence) |

Found live while wiring the harness: the platform keys RadiusSessions on the
FreeRADIUS-derived `Acct-Unique-Session-Id`, not the raw `Acct-Session-Id` the
lab client pins — session lookups go by username + reporting NAS.

### Verification (all live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **145/145** (12 new BR-043 pure tests: verdicts, dialect collapse, IP/junk CSID → UNBINDABLE, freshness floors, zombie baseline, boundary `<=`) |
| BR-043 acceptance (`verify-pppoe-one-device.ts`) | **15/15 PASS, back-to-back ×2** — first use binds + audit; dialect MATCH without re-bind; foreign MAC rejected + audit + binding untouched; REST body generic; no-CSID tolerated; acct Start lands; same-NAS re-auth allowed; cross-NAS only-one rejected + audit; zombie reaped STALE; Stop closes the reaped row |
| §23 bench regression (`verify-nas-wiring.ts NAS-BENCH-01`) | **21/21 PASS** — hotspot voucher rail, BR-016 legs and CoA flows untouched |
| Adversarial suite (`verify-adversarial.ts`) | **62/62 PASS** — AX-43/44/45 AAA behavior unchanged |
| Demo PPPoE subscriber | `radius_lab_client.py auth abayoj.lek1 labpass123` → Access-Accept with the §10.3 attribute set (no-CSID tolerance on a real subscriber) |

Evidence: `download/pppoe-one-device-acceptance.log` (15/15, twice).

### Reproduce

```bash
bash scripts/dev/boot-portal-lab.sh
bun scripts/dev/verify-pppoe-one-device.ts            # 15/15 over real UDP
# manual legs on the demo subscriber:
python3 scripts/dev/radius_lab_client.py auth abayoj.lek1 labpass123 AA-BB-CC-DD-EE-0A   # 1st use → Accept + binds
python3 scripts/dev/radius_lab_client.py auth abayoj.lek1 labpass123 AA-BB-CC-DD-EE-0B   # other CPE → Access-Reject
# support flow when a customer replaces their CPE (staff session):
curl -X POST http://127.0.0.1:3000/api/services/<serviceId>/device \
  -H 'Content-Type: application/json' -b 'hfx_session=<staff token>' \
  -d '{"action":"RESET_DEVICE_BINDING"}'
#   → binding cleared (audited SERVICE_DEVICE_RESET); the next authorize re-binds the new CPE
```

## 27. My connection — the PPPoE customer plane sees its own line (2026-11-24)

**Ask**: "Implement all the gaps adversarially." §26 built the BR-043 wire
rule; the customer plane stayed blind — the portal showed usage and plan state
but not the dial-in username, never the secret, neither the one-device binding
nor whether the line is actually online, and a customer whose credentials
leaked had no self-service recovery path (only staff could touch the line, and
the only staff action was the binding reset). §27 closes exactly that gap set
with the house doctrine split kept intact: **the customer may handle the
SECRET; the customer may never touch the BINDING.**

### The gaps, closed

| Gap | Was | Now |
| --- | --- | --- |
| Dial-in username | shipped in the services payload since Phase 4 but rendered nowhere | visible (with copy) in a **My connection** block on every PPPOE service card |
| Dial-in secret | never surfaced anywhere; no customer path existed | shown as a flag (`hasPassword`) in summaries; the secret itself only moves through the audited credentials endpoint — reveal (owner-only) and rotate (generate-only) |
| Device binding (BR-043) | invisible to the owner | bound CPE MAC + since-date shown; unbound lines explain the first-connect-claims rule; "move to a new router" points at support (reset stays staff-only) |
| Live session state | invisible | ONLINE/OFFLINE from the same freshness window the RADIUS authorize path enforces (2× interim, ≥10 min floor), with framed IP + reporting NAS |
| Leaked-secret recovery | none | one-tap rotation: a generated 16-char unambiguous secret, returned exactly once, the binding deliberately untouched, live sessions not killed (PPPoE sessions persist; the next re-auth uses the new secret) |

### New pieces

| Surface | File | Behaviour |
| --- | --- | --- |
| Secret generator | `src/lib/pppoe-secret.ts` | CSPRNG (`randomInt`), 16 chars, unambiguous alphabet (no 0/O/1/l/I — typed from a phone into a router page); rotation never accepts user input, so a generated secret cannot be weak, reused or previously leaked |
| Connection projection | `src/lib/customer-view.ts` `PppoeConnection` / `buildPppoeConnection` / `livePppoeSession` | PPPOE-only block on the service summary: username, `hasPassword` flag (the secret NEVER rides a summary), bound device, live-session view; reuses `pppoeFreshnessWindowSec` + `splitFreshSessions` so portal and wire cannot disagree about "online" |
| Credentials endpoint | `POST /api/mobile/services/[id]/credentials` | `REVEAL_PASSWORD` / `ROTATE_PASSWORD`; ownership 404 BEFORE anything action-specific (foreign id ≡ missing id — no cross-account existence oracle); PPPOE-only (VALIDATION otherwise); the staff-only `RESET_DEVICE_BINDING` action is not reachable here |
| Portal UI | `src/app/portal/page.tsx` `ConnectionPanel` | My connection block: username copy, masked secret with Show/Hide/Rotate (rotate behind a confirm dialog disclosing the "shown once / router must be updated / binding stays" semantics), binding row, session row with the doctrine footnote |

### Security posture (adversarial discipline, AX-style)

- **Secret exposure budget.** The dial-in secret exists in exactly three places:
  the DB column (plaintext by TAD §10.2 design — `Cleartext-Password` on the
  wire), the credentials response body (owner session, one call at a time), and
  nowhere else. Summaries carry `hasPassword` only; **audit rows never carry
  the secret** — `PPPOE_CREDENTIALS_VIEWED` logs `provisioned:true/false`,
  `PPPOE_CREDENTIALS_ROTATED` logs `hadPreviousSecret` + a note.
- **Reveal is an oracle if abused** — a harvested customer session must not be
  able to mine the estate. Triple rate limit (per-IP 20/h, per-account 10/h,
  per-line 5/h) with the per-line cap sized to trip first for a single-line
  owner; 429 `RATE_LIMITED` envelope. Rotation is tighter (per-IP 12/day,
  per-account 6/day, per-line 4/day).
- **Customer-plane identity gates.** `requireCustomer` (suspended accounts
  rejected), ownership scoped `findFirst` → 404 for foreign/missing ids,
  `type === "PPPOE"` gate keeps HOTSPOT/MAC-auth lines outside the plane.
- **Doctrine split preserved (BR-043).** Rotation replaces the SECRET, never
  the BINDING and never the live session; a stolen credential still cannot
  unbind itself — the portal copy says so, and the staff-only reset stays the
  only CPE-replacement path.
- **No brand-new schema.** The projection is derived from existing columns
  (`Service.radiusSecret/boundDeviceIdentity/boundDeviceAt`, `RadiusSession`)
  — no migration, no new secret-bearing surface.

### Found live while verifying: the AX-47 landmine (fixed)

The adversarial suite failed AX-47 (zero-drift tripwire) with a deterministic
−₦500 per run — not §27's doing. `HFX-SUB-100005`, a seed-era "Day Pass 24h"
with `autoRenew=true` on the shared fixture account `HFX-A-0001`, sat past
expiry: every processor pass re-newed one 24h catch-up cycle and debited the
wallet, landing between AX-47's entry/exit snapshots. Neutralised by turning
auto-renew off on that subscription (exactly the portal's toggle semantics;
audited `SUBSCRIPTION_AUTORENEW_DISABLED`). The suite is deterministic again.

### Follow-up: per-service usage history panel (same day)

The `/portal` Home tab now projects each active service current plan, remaining
paid data, allowance, total usage and expiry alongside the wallet summary. The
same per-service Usage history panel is available from Home and Services & usage;
its lazy 14-day and monthly views remain backed by the authenticated
`/api/mobile/services/[id]` endpoint.

**Ask**: "…see usage history" per service. The detail endpoint
(`GET /api/mobile/services/[id]`) already projected the last 10 RADIUS
sessions ownership-checked (FR-CUS-010), with `sessionKey` and every secret
field excluded from the projection — but the portal never rendered it (the
mobile app was the intended consumer). The portal's Services & usage tab now
carries a **Usage history** toggle on every service card:

- **Lazy fetch** — the panel loads only when expanded, and every expand
  refetches: usage is live accounting, not a snapshot worth caching.
- **Session rows** — status badge (ACTIVE / STOPPED / STALE), start time,
  duration ("· ongoing" while no stop has arrived), framed IP, and combined
  data volume (input + output octets — the mobile app's labelling
  convention, which sidesteps the RADIUS-perspective up/down ambiguity).
- **Tri-state inside** — spinner, error + Retry (a failed fetch must never
  read as "no sessions"), and a distinct empty state for a line that has
  not dialled in yet.
- **The accounting-delay note renders verbatim** at the foot of the list —
  usage stays "as of the last interim update", never presented as live
  (UI-UX §6.10).

No new endpoint, no schema change: the panel consumes the existing verified
surface, so the only new code is presentation.

Verified live this lifecycle: `tsc --noEmit` clean; unit suite 171/171 (no
new tests needed — the endpoint was already pinned); portal walk-through on
the lab stack — the demo account's panels list the lab's STOPPED/STALE
sessions with durations, IPs and volumes plus the delay footnote;
screenshots `download/portal-usagehistory-h01.png` / `h02.png`.

### Follow-up: per-day usage chart on the same endpoint (same day)

**Ask**: "per-day usage chart behind the same endpoint." The detail response
now carries `dailyUsage: { days[14], truncated, timeZone, derivedNote }`,
and the panel renders a stacked bar chart (down emerald / up sky) above the
session list — recharts, the dashboard-view convention, no new dependency.

Design — derived from the accounting rail, never fabricated:

- `src/lib/usage-daily.ts` walks each session's `RadiusAccounting` rows
  oldest→newest and credits `max(0, cumulative_now − cumulative_prev)` to
  the Lagos day of the row — **the exact delta convention
  `processAccountingEvent` uses to credit subscriptions**, so the chart and
  the FUP totals cannot disagree by construction. Counter resets clamp at 0
  (matching `COUNTER_RESET` handling); pre-window rows advance the baseline
  without bucketing, so a carry-over session never dumps its whole
  cumulative onto the first charted day; future-dated rows are DROPPED
  beyond a 5-minute skew — a NAS with a fast clock fabricates nothing.
- **Day keys are Africa/Lagos** (fixed UTC+1, no DST): computed by shifting
  the instant +60 min and reading the UTC date part — deterministic on any
  host regardless of its TZ setting; pinned by unit tests at the 23:30Z
  boundary.
- **The down/up mapping follows RFC 2866 and MikroTik's RADIUS manual**:
  `Acct-Input-Octets → uploadUsedMb` (bytes received from the client) and
  `Acct-Output-Octets → downloadUsedMb` (bytes sent to the client). Daily and
  monthly charts use the same direction mapping as subscription/FUP accounting.
- **Historical directional counters:** before this correction, stored
  `downloadUsedMb` and `uploadUsedMb` (and their promotional split fields)
  may have been accumulated with the directions reversed. `dataUsedMb` and
  total quota consumption were not reversed. Before relying on historical
  download/upload splits, reconcile existing rows from the retained RADIUS
  accounting events; do not blindly swap counters where manual adjustments
  may exist.
- **Bounded by caps, honestly degraded.** 200 most recent sessions
  (walk-in services are the high-cardinality case) and 5000 accounting
  rows fetched OLDEST-FIRST so every baseline is real — a DESC fetch would
  invent baselines and fabricate spikes; showing less beats showing wrong.
  Hitting either cap sets `truncated` and the UI discloses "Partial view —
  very high event volume truncated the oldest accounting rows". Cap
  detection costs one indexed COUNT only when the cap is actually hit.
- **Zero rows → zero-filled 14-day array** — gaps are visible as gaps, not
  dropped; the API note states today's bar updates at each interim interval.

Two engineering bugs found live and fixed while verifying:

1. **`RadiusSession` had no index on `serviceId`** — the detail endpoint's
   session query (and now the rollup) was a full table scan on every
   expand. Added `@@index([serviceId])` (pushed to the dev SQLite, the
   Postgres mirror regenerated via `db:postgres:build` / `--check` clean).
2. **The Y-axis clipped its own labels** — "312.5G" rendered as "12.5G"
   because the tick overflowed the 36 px gutter and recharts cut the
   leading digits. The tick formatter now compacts big values ("313G")
   and the gutter is 44 px.

Verified live this lifecycle: `tsc --noEmit` clean; unit suite **182/182**
(11 new `usage-daily` tests: Lagos day-key boundary, multi-day split,
carry-over baseline, counter-reset clamp, future-dated drop, zero/NaN
safety, array shape, degenerate day count, 1-dp rounding); endpoint
walked on the live stack (14-day shape, `truncated:false`, deltas
matching the lab's load-test sessions); regression suites all green —
adversarial **62/62**, negatives, §26 one-device **15/15**, §27 connection
(FAILED: 0); portal walk-through screenshots
`download/portal-usagechart-h01.png` / `h02.png`.

### Verification (all live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **153/153** (8 new §27 tests: secret length/alphabet/unambiguity/CSPRNG distinctness; live-session pick: empty, stale-only, newest-activity, lastUpdateAt→startedAt baseline, boundary `<=`) |
| §27 acceptance (`verify-pppoe-connection.ts`) | **26/26 PASS, back-to-back ×2** — summary flag with no secret anywhere; reveal-null on unprovisioned; rotate generates + stores + returns once; audits present and secret-free; rotated secret accepted on the REAL RADIUS rail and binds the CPE (BR-043 intact); acct Start surfaces as ONLINE with reporting NAS; reveal returns the live secret; 401 unauthenticated; foreign id → 404 with no summary leak; HOTSPOT line rejected; staff-only action unreachable; per-line reveal cap trips 429; second rotation → OLD secret rejected on the wire, NEW accepted on the SAME bound CPE |
| §26 regression (`verify-pppoe-one-device.ts`) | **15/15 PASS** — binding/only-one/self-heal untouched |
| §23 bench regression (`verify-nas-wiring.ts NAS-BENCH-01`) | **21/21 PASS** |
| Adversarial suite (`verify-adversarial.ts`) | **62/62 PASS** (after the AX-47 landmine fix above) |
| Portal UI (agent-browser, 420×900) | panel renders PPPOE-only (hotspot card has none), reveal shows the demo secret with copy/hide/rotate, rotate dialog discloses semantics and cancels cleanly — screenshots `download/portal-myconnection-h01.png` / `h02.png` |

Evidence: `download/pppoe-connection-acceptance.log` (26/26, twice).

### Reproduce

```bash
bash scripts/dev/boot-portal-lab.sh
bun scripts/dev/verify-pppoe-connection.ts             # 26/26, twice
bun scripts/dev/verify-pppoe-one-device.ts             # §26 regression, 15/15
bun test scripts/dev/unit/usage-daily.test.ts          # 11/11 per-day bucketing pins
# per-day chart leg (customer session): expand Usage history on a service card —
#   GET /api/mobile/services/<serviceId> now carries dailyUsage { days[14], truncated }
# customer-plane legs on the demo subscriber (portal → Services & usage → My connection):
#   Show reveals abayoj.lek1 / labpass123 (audited PPPOE_CREDENTIALS_VIEWED)
#   Rotate → confirm → new 16-char secret returned once (audited, binding untouched)
# API leg (customer session):
curl -X POST http://127.0.0.1:3000/api/mobile/services/<serviceId>/credentials \
  -H 'Content-Type: application/json' -H 'Authorization: Bearer <customer token>' \
  -d '{"action":"REVEAL_PASSWORD"}'
```

### Follow-up: per-month usage behind ?months + mobile usage chart (same day)

The same-day follow-up to the per-day chart, answering "per-month view behind a
`?months` param, or a chart in the mobile app's usage screen" — both shipped.

**API — `GET /api/mobile/services/[id]?months=N` (1..24).**

- New `src/lib/usage-monthly.ts`: `monthlyUsageBuckets` (pure) + `buildServiceMonthlyUsage`.
  Lagos month keys (`YYYY-MM`, fixed UTC+1 moves the month boundary too — 23:30Z on
  the last UTC day is already the next Lagos month), year rollover via `Date.UTC`
  overflow (Dec→Jan needs no special case), same delta convention as the daily
  rollup (`delta = max(0, cum − prev)`, baseline 0, resets clamped).
- **Anti-drift refactor**: `usage-daily.ts` now exports the shared
  `walkSessionDeltas` (cumulative-counter delta walk) and
  `fetchServiceAccountingEvents` (bounded DB fetch with cap-detection counts);
  the monthly lib is built ON those. Two copies of delta math would eventually
  drift and make the monthly chart disagree with the daily one and the FUP
  credit path for the same accounting events — impossible now by construction.
- **Gate semantics**: `?months` is absent → the block is omitted entirely and
  the default GET's cost and shape are unchanged for existing consumers (the
  Flutter app parses the old shape untouched). Present-but-bogus → **400
  INVALID_PARAM with a reason, never a silent clamp** — a caller that asked for
  6 months and quietly received 24 would chart the wrong window without ever
  learning its param was dropped. `parseMonthsParam` is strict `^\d{1,3}$` +
  range 1..24, refusing floats ("6.5"), signs, exponent notation, whitespace
  and non-ASCII digits.
- **Caps**: daily row cap raised 5000 → 20000 (still one indexed, narrow
  projection); monthly uses 1000 sessions / 20000 rows — a 24-month window of
  walk-in voucher traffic is far more session-heavy than 14 days. Sessions are
  kept newest-first, accounting rows fetched oldest-first (a DESC row fetch
  would invent baselines and fabricate spikes).
- **Truncation-direction fix (adversarial finding)**: an `asc + take` fetch
  that hits the row cap drops the NEWEST events, so the most recent days can
  be under-counted — yet the old UI note claimed "oldest accounting rows"
  truncated. Disclosures now tell the truth: daily view says "recent activity
  may be under-counted", monthly says "some months may be under-counted".

**Portal — Days/Months toggle in the Usage history panel** (`src/app/portal/page.tsx`):
segmented control (aria-pressed), monthly fetch on demand `?months=6` and
refetched on every switch (live-accounting discipline, same as the expand
refetch), its own tri-state (spinner / error + Retry / chart), month ticks
rendered as "Nov 25" so a window spanning two calendar years stays
unambiguous (a bare "11" would read as two Novembers).

**Mobile — chart in the Flutter usage screen** (`usage_screen.dart`): zero-new-
dependency stacked bar card (down emerald over up sky, same colour semantics as
the portal) fed by the `dailyUsage` block the detail response already carries —
the app needed no param change to chart. Bars scale against the window max, a
zero day renders as a 1px baseline tick, each bar carries a long-press Tooltip
with per-day GB; the server's `derivedNote` renders verbatim and `truncated`
adds the honest partial-view line. Defensive against an older backend: missing
`dailyUsage` → no card; missing fields → 0.

### Verification (per-month + mobile chart, all live this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **198/198** (16 new: Lagos month boundaries incl. 23:30Z→next month + Dec→Jan rollover, month split at the Lagos edge, carry-over baseline, counter reset, future rows dropped, zero-fill/clamps, fractional rounding, monthly-vs-deltas anti-drift, `parseMonthsParam` gate incl. `"0"`, `"25"`, `"6.5"`, `"-1"`, `"1e2"`, `" 6"`, `"٢٤"`, `"６"`) |
| Live endpoint probe (`scripts/dev/verify-monthly-param.ts`) | **20/20 PASS** — default GET omits `monthlyUsage` entirely (old shape byte-compatible); `?months=6` → 6 ascending `YYYY-MM` buckets with current month last + `timeZone`/`derivedNote`/`truncated`; Nov daily-sum ≤ Nov monthly bucket (daily window ⊆ month); seven bogus params → 400 INVALID_PARAM; non-owned service + `?months=6` → 404 (param never bypasses ownership); no `sessionKey`/secret/`acctUniqueId` in the monthly block |
| Lint | new/changed lib + route files clean; the 2 errors + 2 warnings in `portal/page.tsx` are pre-existing (verified identical on the stashed pre-change version — setState-in-effect loader pattern + stale disables), left untouched |
| Portal UI (agent-browser) | Days view: 14 stacked bars + note; Months view: Jun–Nov bars, "last 6 months", verbatim per-month note — screenshots `download/portal-usage-monthly-d1-days.png` / `d2-months.png` |
| Dart compile | NOT verified in this environment (no Flutter SDK in the sandbox) — code mirrors existing screen patterns; run `flutter analyze` on a machine with the SDK before the next app build |

### Reproduce

```bash
bun test scripts/dev/unit/usage-monthly.test.ts           # 16/16 monthly + param pins
bun test scripts/dev/unit/                                # 198/198
bun scripts/dev/verify-monthly-param.ts                   # live 20/20 (boots its own assumptions off the demo customer)
# portal: Services & usage → expand Usage history → toggle Days / Months
# API: GET /api/mobile/services/<serviceId>?months=6       (Authorization: Bearer <customer token>)
```

### Full regression sweep + canonical one-shot rail (same day, post-monthly-follow-up)

Queue correction found while continuing: the carried "Task A — portal
registration UI on /hotspot" was ALREADY LANDED as §25 (2026-11-23) — Account
tab + `registerSelf` live in `captive-portal-view.tsx`, evidence screenshots
`h04/h05` on disk. Nothing to redo; Task B (physical NAS paste-in) stays
blocked on hardware. So the continuation became the standing adversarial
mandate: prove today's `usage-daily.ts` shared-core refactor regressed nothing
across the WHOLE stack, then close the tooling gap the sweep exposed.

**Tooling gap**: `scripts/dev/verify-all.sh` was still the Phase-2/3 rail
(payments/mobile-journey) — none of the current lifecycle suites ran in it.
Modernized into the canonical post-refactor gate: env self-heal → dev server →
FreeRADIUS → RADIUS wire tests (auth OK / REJECT / voucher / accounting
start-interim-dup-stop) → `tsc --noEmit` → unit suite → every per-feature
suite §21-§28 + the `?months` probe, each gated on exit code with a
`--> PASS/FAIL` verdict and a non-zero script exit on any failure. Stale
Phase-2/3 rails stay runnable standalone but are out of the canonical rail.

**Sweep result (one shot, `bash scripts/dev/verify-all.sh`)**:

| Suite | Verdict |
| --- | --- |
| RADIUS wire tests (lab NAS path) | auth OK, wrong-password REJECT, voucher auth, acct start/interim/dup/stop all on the wire |
| `tsc --noEmit` | clean |
| Unit suite | 198/198 |
| Adversarial suite | 62 PASS / 0 FAIL (incl. AX-62 P2002 purchase-collision retry, AX-47 zero fixture drift) |
| §23 NAS wiring bench (NAS-BENCH-01) | FAILED: 0 (Start → Interim → CoA speed → CoA Stop) |
| §25 portal register ×2 | E2E COMPLETE — ALL PASS, idempotent back-to-back |
| §25 register→portal journey | JOURNEY COMPLETE — ALL PASS |
| §26 PPPoE one-device (BR-043) | FAILED: 0 (bind / foreign MAC / cross-NAS / zombie reap) |
| §27 PPPoE connection + usage history | FAILED: 0 (summary/reveal/rotate/caps/rotation-over-UDP) |
| §28 BR-044 OTP delivery | ALL CHECKS PASS (WhatsApp dispatch rows recorded) |
| §27 follow-up `?months` probe | ALL CHECKS PASSED (20/20) |

Zero regressions from the shared-core refactor. Evidence: `/tmp/sweep.log`
(lifecycle log; re-run `bash scripts/dev/verify-all.sh` any time — it boots
what is missing first).

## 28. Real OTP delivery — WhatsApp + email via Commtunnel (BR-044) (2026-11-24)

Until this section, a verification code was minted, stored, and verified — but
it never LEFT the server. `registerCustomerIdentity` and `requestPasswordReset`
generated a CSPRNG 6-digit code into `SystemSetting` (`portal_verify:<email>`),
the routes echoed it only under the dev OTP gate (`HFX_EXPOSE_OTP_IN_RESPONSE`
/ non-production builds), and every comment said the same thing: "production
delivers it over the contact channel". Nothing did. In production a walk-in
who registered through the captive portal received no code anywhere, and the
password-reset flow had the same hole. BR-044 closes it: codes ride the
customer's own contacts — **WhatsApp and email through the Commtunnel gateway**
(the request named "Commtunnel.colud"; read as the .cloud domain typo it is —
`COMMTUNNEL_API_BASE` defaults to `https://api.commtunnel.cloud`; production
is pinned to that HTTPS origin to prevent bearer-key exfiltration to an arbitrary host).

### Design — three modules, one doctrine

| Module | Role |
| --- | --- |
| `src/lib/otp.ts` | Pure wire format: `codeDigestHmac` (keyed digest at rest), `h2:` storage rows + legacy-plaintext normalisation, `maskPhone`/`maskEmail`, outbound message copy (`otpOutboundText`/`otpEmailSubject`), and `otpLogBody` — the log-side builder whose signature has NO code parameter, so the inbox/audit structurally cannot leak a code |
| `src/lib/commtunnel.ts` | The gateway adapter, wired like every other provider (Resend/Termii): environment-gated, honest `{ sent: false, detail: "… not configured (COMMTUNNEL_API_KEY)" }` failures, defensive ack parsing, bearer auth, and a hard `AbortSignal.timeout` (default 10 s) — a hung gateway must never stall a registration response |
| `src/lib/otp-delivery.ts` | Orchestration: channel policy (WhatsApp when a phone is on file, email always — the reset flow is keyed on email), per-RECIPIENT send budgets, code-free Notification + audit rows, masked recipients in every response |

Channel policy and guards:

- **Budgets are per recipient, not per caller.** The route-level limits cap
  per-IP and per-email request rates; an attacker rotating emails against one
  phone (or IPs against one email) is stopped by `otp-wa:<phone>` (3/hour) and
  `otp-email:<email>` (6/hour) — WhatsApp terminates cost real money, so the
  budget trips BEFORE the provider call and the blocked leg makes no request.
- **Codes are now real credentials, so they are hashed at rest.**
  `SystemSetting` rows are `h2:<hmac-sha256>:<expiryMs>:<attempts>`; a dump of the
  settings table yields no usable OTP. Older `h1:` and pre-BR-044 plaintext rows normalise on
  read and die within one 15-minute TTL — no migration, no in-flight code
  breaks across the deploy. The failed-attempt counter rewrites only the last
  segment (`lastIndexOf(":")`), which is format-safe for both layouts.
- **Dispatch never throws and never un-creates.** `dispatchOtp` runs AFTER the
  identity is durable; a messaging outage degrades the response's `delivery`
  summary (each leg reports `sent` + masked `to` + honest detail), it never
  500s a registration that already succeeded, and never fails an account that
  exists. Unconfigured gateway → both legs `FAILED` with the named env var.
- **The dev echo contract is unchanged in shape, moved in mechanism.** Codes
  are hashed at rest, so the old storage-peek (`peekStoredVerifyCode`) is
  impossible and deleted; the plaintext is now echoed at ISSUE time — the
  register/reset routes return `devVerificationCode` only under the dev gate,
  and production responses carry the masked `delivery` summary instead.
- **Every leg is booked, both directions of honesty.** SENT and FAILED each
  write a Notification row (`OTP_<PURPOSE>` template, code-free body) and an
  audit row (`OTP_WHATSAPP` / `OTP_EMAIL` / `…_FAILED`, masked recipient in
  `afterJson`, `source: otp_delivery`).
- **No schema change.** `Notification.channel` is a String — "WHATSAPP" rows
  need no migration; `SystemSetting` values gained a format prefix, not a
  column.

Surfaces touched: `src/app/api/mobile/auth/register`, `…/auth/reset`,
`src/app/api/hotspot/register` (all three pass the masked `delivery` summary
through), the portal's registration success card (shows "We sent a
verification code to WhatsApp +234•••678 and email a•••@…" — or the honest
"could not deliver" copy when no leg succeeded), and the notification engine
(`sendNotification` gained the WHATSAPP channel through the same adapter, so
any future caller can request WhatsApp delivery; its Resend/Termii fetches got
the same hard timeout). The mobile app's copy stays truthful as-is because the
email leg always fires.

### Found live while verifying: the h1 row was four segments, not three

The first parser draft split the value and demanded exactly 3 segments — but
`h1:<digest>:<expiry>:<attempts>` is FOUR (the prefix is its own segment), so
every fresh row parsed as `null`, and `recordVerifyFailure`'s three-way destructure
would have rebuilt rows as `h1:<digest>:<n>` — silently DROPPING the expiry and
corrupting the attempts counter. Caught by the unit suite before any deploy; the
parser now branch-tests on the `h1:` prefix and the counter rewrites only the
tail segment, with a regression test pinning both.

### Environment (all optional — unset simply means the OTP legs report FAILED honestly)

| Variable | Default | Purpose |
| --- | --- | --- |
| `COMMTUNNEL_API_KEY` | — | bearer token; the adapter's on/off switch |
| `COMMTUNNEL_API_BASE` | `https://api.commtunnel.cloud` | production is pinned to the official HTTPS origin; local non-production may use loopback for tests |
| `COMMTUNNEL_FROM_EMAIL` | `NOTIFICATIONS_FROM_EMAIL` → platform default | email envelope from |
| `COMMTUNNEL_TIMEOUT_MS` | `10000` | hard fetch timeout (1000–60000 clamped) |

Compose passthrough is present in both stacks (root + `infra/production`), including `COMMTUNNEL_FROM_EMAIL`; configuration is documented in `.env.example`. The adapter follows the supplied CommTunnel Public API OpenAPI 3.0.3 contract: WhatsApp `POST /v1/public/whatsapp/send` with `{ to, body, idempotencyKey }` (HTTP 200 duplicate / 201 handed to Meta Graph), and email `POST /v1/public/emails/send` with `{ from, to, subject, text, idempotencyKey }` (HTTP 202 queued). These are acceptance states, not recipient delivery confirmation. Endpoint paths are pinned in code; production API traffic must use `https://api.commtunnel.cloud`.

### Verification (live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **171/171** (18 new §28 tests: digest vector + determinism, h1 round-trip + 4-segment format + legacy normalisation + malformed rejection, tail-segment counter rewrite, masking degradation, outbound copy carries code/TTL/safety line, log body structurally code-free) |
| §28 acceptance (`verify-otp-delivery.ts`) | **30/30 PASS, back-to-back ×2** — masked delivery summary; wire shape (Bearer key, documented endpoint paths and payload fields, raw recipients only in provider requests, code in message body/text); redaction (code row keyed-HMAC `h2:`, inbox/audit rows code-free + masked); wrong-code reject + attempt bump + right-code verify + row delete; legacy plaintext row still verifies; anti-enumeration silence; reset dispatch reaches the phone on file; 4th WhatsApp send budget-blocked with NO provider call; unconfigured → honest FAILED legs; engine WHATSAPP channel routes through Commtunnel |
| Lab DB | cleaned up after every run (customer/account/portal user/wallet/inbox/audit/code rows deleted) |

Evidence: `download/otp-delivery-acceptance.log` (30/30, twice).

### Reproduce

```bash
bun test scripts/dev/unit/otp.test.ts          # 18/18 wire-format pins
bun scripts/dev/verify-otp-delivery.ts         # 30/30 — stub gateway + lab DB, back-to-back
# real gateway: set COMMTUNNEL_API_KEY (+ optional COMMTUNNEL_FROM_EMAIL) and
# register through the portal — the success card names the masked recipients
```

---

## 29. Portal ticket detail + payment history (2026-11-24)

Ask: "Detail ticket and payment history." The portal's Support tab could create
and list tickets but had no conversation surface, and the payment list lived
inside the Wallet tab with no dates, purpose or failure reasons — below the
UI-UX §6.13 field set. The backing endpoints (`GET/POST /api/mobile/support/[id]`,
`GET /api/mobile/payments`) were already verified, so the deliverable is the
portal surface plus an adversarial sweep of the touched API surface.

Surfaces touched:

- **Support tab → ticket detail** (`src/app/portal/page.tsx`): each ticket row is
  now an expandable disclosure (`aria-expanded`, chevron, ring highlight) that
  lazily fetches `GET /api/mobile/support/[id]` and renders the conversation —
  customer bubbles right (emerald), staff left with the author's name, SYSTEM
  left in sky. Reply box (4000-char counter, send disabled while empty/busy)
  posts to the verified reply endpoint, then refetches BOTH the thread and the
  list (so the row's "Latest:" preview updates) — live data, never a snapshot.
  One ticket open at a time; a synchronous `openIdRef` guards against
  out-of-order detail responses when the user switches tickets mid-flight.
  Tri-state discipline throughout: spinner / ErrorNote+Retry / empty, and a
  resolved-status honesty note ("you can still reply, status only changes when
  the team reopens it") on RESOLVED/CLOSED tickets.
- **Payments tab** (new, sixth nav tab — the header comment had promised a
  Payments section for a while): full §6.13 history — mono provider reference,
  humanized provider · purpose, initiated + confirmed stamps (or "awaiting
  provider confirmation"), amount, status badge, inline failure reason. The row
  copy distinguishes receipts from wallet ledger entries (the ledger stays in
  Wallet). Cap honesty: when the 50-row cap is hit the section says "only the
  most recent 50 are listed"; otherwise it says the history is complete — never
  a silently cut-off list presented as whole.
- **Wallet tab**: its payment list is now a 3-row preview with a
  "View all N payments" jump to the Payments tab (matching the mobile app's
  wallet-vs-payments split, §6.8 vs §6.13).

### Adversarial sweep of the touched surface

- **Rate limits added** — `POST /api/mobile/support` (5 / 10 min / account) and
  `POST …/support/[id]` (20 / 10 min / account) were the only state-changing
  mobile POSTs without a limiter; a stolen cookie could flood tickets (each
  create allocates a unique reference). Keyed by the server-resolved account id
  ONLY — `x-forwarded-for` is client-controlled before the edge proxy, so an
  IP-keyed bucket would be defeated by rotating the header. Reads are not
  throttled (verified: GET still 200s while the reply bucket is exhausted).
- **Whitespace-only input rejected** — subject/description/body were only
  falsy-checked, so `" "` was stored verbatim; everything is trimmed and
  re-required now (create + reply).
- **Reference sequence** — `count()+1` is the same collision bug class fixed in
  §21 for customer codes: once a ticket is ever deleted the count drops below
  the highest issued suffix and creates collide on `TKT-####` (unhandled P2002
  → 500). Sequence now derives from the highest NUMERIC suffix of recent
  references (skipping NaN codes) with a 5× P2002 retry, then 503 honestly.
- **`lastMessage` correctness** — the list endpoint fetched `orderBy asc, take 1`
  for a field NAMED lastMessage, i.e. it returned the opening description. Now
  `desc, take 1` (probe pins: list preview == latest thread message).
- **List caps + truncation flags** — ticket list serves the newest 100 with a
  `truncated` flag (take 101 so detection is a length compare); payments already
  capped at 50 and now carries `truncated` too. Both flags are additive — the
  mobile app reads explicit keys and ignores them.
- **Redaction verified live** — staff internal notes (`internal: true`) never
  appear in the customer detail response; payment rows expose no
  `providerRef`/`checkoutUrl`/`idempotencyKey`.

### Verification (live, this lifecycle)

| Check | Result |
| --- | --- |
| `tsc --noEmit` | clean |
| Unit suite | **198/198** (0 new tests — the changed behaviour is route-level, covered live below; no lib logic moved) |
| `eslint` touched files | pre-existing baseline restored exactly: 2 errors + 2 warnings (lines 87/790 loader pattern + stale disables), **0 new** — the new mount-loaders use the promise-callback form the rule blesses |
| §29 probe (`verify-detail-history.ts`) | **34/34 PASS** — payments shape (§6.13 fields, ≤50 rows, newest-first, statuses from the SRS 6.3 set, no provider internals) + `truncated` flags on both lists; internal note absent from detail while the staff reply is present; whitespace create/reply → 400; create → 201 with the exact expected next reference; thread reply lands last + list preview matches; cross-account read AND reply → 404; fresh-account empty lists report `truncated: false`; reply flood → 19×201 then **429 RATE_LIMITED** on the 21st POST with GETs unaffected |
| Browser walkthrough | ticket thread expand (staff reply visible, author-stamped bubbles), live portal reply (thread + "Latest:" preview update without reload), resolved-note path verified in code; Payments tab ("33 payments shown — that's your complete payment history.", failure reasons inline); Wallet 3-row preview + "View all 33 payments" jump; no console/page errors |

Evidence: `download/portal-ticket-thread-t1.png`, `portal-ticket-thread-t2-reply.png`,
`portal-payments-h1.png`, `portal-payments-h2-rows.png`, `portal-wallet-preview-w1.png`.

Notes: the mobile app already had the thread + payments screens (§14-era work),
so no Dart changed this round and the `flutter analyze` follow-up from §27 is
unchanged. The §29 probe registers one throwaway `probe.detail.<ts>@heedfx.test`
customer and one demo fixture ticket ("Portal detail verification") per run —
the demo customer's own reply step is not idempotent across reruns (an extra
"Portal reply — thread detail verified." bubble accumulates per run; harmless,
documented).

### Reproduce

```bash
bash scripts/dev/boot-portal-lab.sh
bun scripts/dev/verify-detail-history.ts      # 34/34 — shapes, redaction, 404s, 429
npx tsc --noEmit && bun test scripts/dev/unit/
npx eslint src/app/portal/page.tsx            # baseline: 2 errors + 2 warnings, all pre-existing
# browser: /portal → demo.customer@heedfx.test / demo-pass-2026 → Support → expand TKT
#   → reply; Payments tab → full history; Wallet → preview + View all
```

---

## 30. End-to-end adversarial review of hotspot, admin and portal — sweep round 3 (2026-11-24)

Ask: "Do end to end adversarial review of the hotspot, admin, portal features
and functionalities. Fix all issues encountered and deepen and enhance all
features and functionalities adversarially." Three parallel audit passes over
the hotspot, admin/staff and customer-portal/mobile surfaces produced ~35
verified findings; everything below is fixed, tested and probed live. Unit
baseline moved from 198 to **228 tests** (`scripts/dev/unit/sweep3.test.ts`
pins the new pure guards); `npx tsc --noEmit` stays clean.

### Money paths (highest severity first)

- **Admin secret leaks — CRITICAL.** `GET /api/subscriptions/[id]` returned the
  RAW `nasDevice` row (apiSecret/coaSecret/apiUsername — BR-025 write-only
  credentials) and the raw service row (radiusSecret = the subscriber's PPPoE
  password) to every `subscriptions.read` holder incl. SUPPORT_AGENT; the same
  leak ran through `GET /api/customers/[id]` (services rows + embedded
  subscription service rows). New `src/lib/redact.ts` `stripSecretsDeep()`
  nulls credential fields (`radiusSecret`, `apiSecret`, `coaSecret`,
  `apiUsername`, `apiBaseUri`, `passwordHash`) wherever they appear, at any
  depth, case-insensitively — applied to both responses, pinned by unit tests
  and probed live (no secret substring in either payload).
- **Refund rail redesigned.** The old atomic claim flipped
  `SUCCESSFUL → REFUNDED` even for PARTIAL refunds, permanently locking the
  remainder (the Σ-refund cap was dead code), and the provider rail ran BEFORE
  the wallet credit — a credit failure after a provider acceptance reverted the
  status while the provider had already paid out (double-payout on retry). New
  design (`src/app/api/payments/refund/route.ts` +
  `src/lib/payments/refund-math.ts`): the UNIQUE LEDGER ROW is the claim, with
  sequence references (`REF-<ref>`, then `REF-<ref>-2`, `-3`…) and a retry loop
  that re-reads the Σ cap after each collision; wallet credit FIRST, provider
  rail second; the payment flips to REFUNDED only when Σ refunds reaches the
  capture. Live probe: ₦50 partial → still SUCCESSFUL with bare `REF-` row →
  over-cap rejected → completion uses `REF-…-2` → flips REFUNDED → further
  refunds refused. Boundary guard `isRefRowFor()` stops `REF-PAY-0001234` rows
  from counting toward PAY-000123's cap (the test suite caught this one before
  any data did).
- **Stock TOCTOU — paid buyer stranded.** Portal purchase initiation gated on a
  count-only stock check while the unit was claimed only at settlement: two
  buyers could both pay against the last unit and the loser sat SUCCESSFUL
  forever. Initiation now RESERVES one central unit (`AVAILABLE → RESERVED`,
  documented SRS 6.2 status) and pins it with a `PORTAL_RESERVED` transaction
  note; settlement claims the pinned unit first (AVAILABLE fallback retained
  for rescue paths); every non-settlement path releases it — provider
  initiation failure, settlement FAILED/EXPIRED, the stale-payment sweep
  (`expireStalePayments`), and pin-creation failure (release-by-id primitive,
  since the marker row may not exist yet).
- **Sale-vs-funding double book.** A settled `VOUCHER_PURCHASE` payment used to
  credit the shared walk-in wallet AND sell the voucher — unspendable balance
  on a login-less account, funding liability growing while the sale never
  became revenue. `settlePayment` now skips the wallet credit, the FUND-<ref>
  ledger row and the "Wallet funded" notification for portal sales (audited as
  `portalSale: true`); the refund route explains the correct reversal path
  (voucher inventory + provider console) when asked to refund a sale.
- **NO_STOCK honesty.** If activation still fails at settlement (near-
  impossible with reservations), the payment flips to REVERSED with an operator
  instruction instead of sitting SUCCESSFUL with neither code nor refund path;
  the buyer-facing poll translates it via `buyerSafeFailureReason()` — an
  allow-list translator so raw adapter errors (IPs, secrets) never reach the
  buyer (unit-pinned).
- **Webhook amount-mismatch capture.** A verified capture with a mismatched
  amount used to be marked FAILED and strand the payer's money (no FUND row →
  unrefundable). The webhook now attempts the provider refund rail
  automatically (signature-verified capture → conservative give-money-back) and
  marks REVERSED when accepted, with `PAYMENT_MISMATCH_REFUND` audit.
- **Payment reference races.** `count()+1` + unique reference 500'd concurrent
  initiations — hotspot purchase, admin wallet funding, support tickets,
  customer creates all retry through P2002 with max-suffix re-sync now
  (customer registration's §21 pattern), hotspot purchasing AFTER the stock
  reservation is taken (released on failure).

### Hotspot surface

- **DOM open redirect/XSS.** The "start browsing" fallback navigated to the RAW
  `?dst=` query value (`javascript:` URLs executed after connect). Client-side
  `safeBrowsingTarget()` (`src/lib/portal-url.ts`, dependency-free so the
  client bundle stays clean) mirrors the server's `safeDst` for both the
  receipt URL and the fallback.
- **Chilli hand-back trust.** Browser-supplied `uamip` and `uamport` are not
  controller identity. `chilliHandbackTrusted()` and `buildNasRedirect()` require the browser-supplied
  private IPv4 address and UAM port to match the selected NAS's registered
  `hotspotAddress`. A registered address without a port defaults to `3990`;
  an explicit registered port must match exactly. Arbitrary RFC1918 hosts,
  public targets, IPv6, malformed values and port mismatches are rejected so
  voucher credentials cannot be sent to another LAN service.
  `ipAddress` and `hotspotAddress` are supplied from the selected DB-registered NAS. If the UAM tuple is untrusted, it is discarded and the redirect uses only the registered NAS fallback (or no redirect if no safe address exists).
- **Poll resilience.** Persistent poll errors were swallowed forever; the buy
  panel now surfaces flaky connections after 5 consecutive failures, offers
  "Check payment again" + "Start over", persists the ref+token in sessionStorage
  so a refresh mid-checkout RESUMES the poll instead of re-paying, terminal
  outcomes clear the mirror, REVERSED is surfaced. Verified in the browser:
  initiate → reload → poll resumed → settle → check-again → code + receipt.
- **Buy-tab loading honesty** — the plan board showed "unavailable" while still
  loading; tri-state spinner/error+retry now. Plans GET capped at `take: 100`.
- **Registration claim race** — concurrent device-claim registrations
  last-write-won; guarded `updateMany` on the walk-in ownership now. HOTSPOT
  service codes derive from the highest issued `HFX-S-` suffix (the §21 bug
  class: 5 deletions used to brick provisioning with REF_EXHAUSTED). Register
  response no longer discloses the internal `accountId`.
- Receipt got a copy-code button; the device status card auto-refreshes every
  60 s while online.

### Admin surface

- **Last-admin guard (server-side).** Demoting or suspending the last ACTIVE
  SUPER_ADMIN now 409s ("promote another admin first"); the UI's fragile
  hardcoded-email disable is gone. **Duplicate resolution confirm dialog** —
  the irreversible CONFIRMED_DUPLICATE/DISMISSED buttons were one misclick
  from suspending a customer; both go through ConfirmActionDialog now.
- **Unbounded queries capped:** support queue (take 200 + true total), network
  live sessions (500), wallets (500), reports voucher margin walk (50 000),
  finance CSV window clamped to 366 days with invalid dates falling back (not
  500ing). `num()`-based `take` routes got `takeCap()` (negative take 500'd
  Prisma). Wallet funding gained the ₦50M per-entry cap the agent rail already
  had.
- **Validation gaps closed:** gateway policy kbps must be positive integers
  (negatives/NaN 500'd), priority bounded, status enum-checked; FUP thresholdGb
  positive + postAction enum-checked (a free-text postAction SILENTLY DISABLED
  enforcement), postSpeedKbps positive; promotion dates valid + ordered and
  budget positive; subscription scheduledActivationTime + invoice dueAt
  validated; notifications `since` validated. Subscription PATCH
  TOGGLE_AUTO_RENEW and the mobile equivalent use guarded claims (concurrent
  toggles collapsed before).
- **Staff demo roster gated** behind `NODE_ENV !== "production"` (the
  unauthenticated login page used to advertise 8 staff emails + the demo
  password).

### Subscription engine

- `runExpiryProcessor` wrote EXPIRED unconditionally (could resurrect a
  terminal CANCELLED via renewal) — guarded write, lost races skip the
  rollover/notification cascade that pass. `activateSubscriptionInternal`
  guarded too (a concurrent cancel during activation was resurrected to
  ACTIVE; a lost race now re-reads and returns idempotently when the winner
  activated). `purchaseSubscription` moves the wallet debit and the PURCHASED
  event in ONE transaction (`debitWalletInTx`) and deletes the DRAFT row on
  failure — no more orphan DRAFT subscriptions. Location-restricted products
  no longer bypass eligibility when the customer has NO area on file (mobile
  promotions same fix).

### Customer portal + mobile API

- **Login per-IP bucket** — the two per-email buckets allowed unlimited
  password spraying across address pairs; `login:portal-ip:<ip>` (30/min)
  caps the aggregate. Probed: a 35-account spray gets 429s.
- **Session tokens hashed at rest** — staff AND customer sessions stored
  plaintext 32-byte tokens (a DB dump yielded usable 14-day credentials);
  `src/lib/session-token.ts` stores `s1:<sha256>`, lookups digest-first with a
  transparent legacy-row upgrade on first successful read — no forced logout
  on deploy. Logout paths match both forms.
- **OTP slots purpose-scoped** — registration and reset codes shared one
  storage key per email (a reset request silently killed a pending
  registration code); keys are `portal_verify:{register,reset}:<email>` with a
  legacy fallback read.
- **Mobile services POST** was the only unauthenticated-cost mutation with
  neither rate limit nor cap — 5/min per account, 12-service cap, P2002-
  recovering sequence, provisional networkIdentity no longer derived from the
  shared counter. **Unbounded lists capped + truncated flags:** mobile
  subscriptions (50), home services/entitlements (100), promotions (100),
  support thread (newest 200), wallet ledger truncated flag; **notifications
  `unread` is a whole-set COUNT** (it was computed from the capped 50-row
  page and lied past the cap); **wallet missing = 404 NO_WALLET** (was a
  500); fractional-naira funding amounts rejected (cent-drift).
- **Ads:** customer and captive browsers fetch only same-origin
  `/uploads/ads/` creative images; legacy external image URLs are suppressed
  to prevent third-party tracking and browser-side requests to private hosts.
  Click destinations are revalidated against DNS/public-host policy at redirect
  time. **Portal page:** `window.open` noopener; demo
  credentials gated by NODE_ENV; wallet preview reads the payments
  `truncated` flag honestly.

### Deepening (new features shipped in the same sweep)

- **Payment receipt detail** — `GET /api/mobile/payments/[id]` (ownership-
  scoped, foreign ids are an indistinguishable 404): provider ref, timestamps,
  purpose, failure reason, account number, plus the wallet ledger rows that
  prove where the money landed (FUND/REF rows of THAT payment only). The
  portal Payments tab expands each row into this receipt (chevron, lazy fetch,
  tri-state).
- **Wallet statement CSV** — `GET /api/mobile/wallet/statement`: ownership-
  scoped, default 30-day window hard-capped at 366 days and 5000 rows,
  Content-Disposition attachment, garbage dates fall back. Portal Wallet tab
  has the download button.
- **Notifications read-state UI** — the portal never called the mark-read
  endpoint; Home now embeds a dedicated feed block: whole-set unread badge,
  unread-row highlight, mark-all-read, tri-state loading.
- Hotspot: copy-code receipt, 60-second session-card auto-refresh, purchase
  resume-after-refresh (sessionStorage) with manual check/cancel affordances.

### Verification

```
npx tsc --noEmit                                  # clean
bun test scripts/dev/unit/                        # 228 pass / 0 fail (16 files)
bun scripts/dev/verify-portal-purchase.ts         # E2E: reserve→settle→poll→connect, no FUND row on sales
bun scripts/dev/verify-sweep3.ts                  # 28/28 live probes (secrets, refunds, receipt, CSV, bucket, chilli)
bunx eslint src/app/portal/page.tsx src/components/isp/captive-portal-view.tsx
#   portal/page.tsx: 2 errors + 2 warnings — verified pre-existing via git stash
# browser: /hotspot → buy → refresh-resume → settle → check-again → receipt+Copy
#          /portal → home badge + mark-all-read → Payments receipt expand → Wallet CSV
```

## 31. Agent-area adversarial review — /agent, payouts, agent reports (2026-11-24)

Ask: "Do the same for /agent as well" — the §30 sweep discipline (end-to-end
adversarial review, fix everything, deepen) applied to the agent surface:
`/agent` standalone app, `agent-portal-view`, `/api/agents`, `/api/agents/
payouts`, `/api/reports/agent` and the voucher wholesale/retail rails the
portal drives. Everything below is fixed, unit-pinned and probed live; unit
baseline moved from 228 to **249 tests** (`scripts/dev/unit/agent-sweep.test.ts`
pins the new pure guards); `npx tsc --noEmit` stays clean.

### Findings and fixes (highest severity first)

- **Agents could not see their own payout history at all (BR-016 gap).**
  `GET /api/agents/payouts` demanded `agents.read`, which the AGENT role does
  not have — the finance team's settlement ledger was invisible to the very
  agents it pays. Agents now get a FORCED self-scoped read (query `?agentId=`
  is ignored for them, rows are pinned to the session's agent) while staff
  keep the full view. Internal staff names (`recordedBy`) redact to
  "Heedfx finance" on the agent path — a field role does not need the finance
  roster. Probed: agent `?agentId=<foreign>` returns only self rows.
- **Payout summary leaked all-agent totals into a filtered view.** The status
  summary was a GLOBAL groupBy even when `?agentId=` filtered the list, so a
  scoped view still showed the network-wide money out. Summary and list now
  share one where-clause; the 200-row window discloses `truncated` + `total`.
- **Payout POST accepted garbage money.** No cap (wallet funding has ₦50M),
  `Number("1e999")` → Infinity kobo, 3-decimal amounts rounded silently,
  free-text `periodKey` (400-char strings, "dec backlog", month 13) written
  into the ledger, unbounded notes. New shared guards in
  `src/lib/agent-params.ts`: `payoutKoboFromNaira` (positive, ≤ ₦50M, integer
  kobo, 2-decimal), `parsePeriodKey` (strict `YYYY-MM`, month 01–12), note
  sliced to 200. Probed: 9-item validation battery all 400 VALIDATION.
- **Payout reference race → duplicate key 500.** `nextPayoutRef` kept the
  serial in module memory: two concurrent POSTs shared the counter and one
  died on the unique reference; a malformed stored reference produced
  `parseInt` NaN → "PAY-AG-NaN" forever poisoning the sequence. The serial is
  now re-derived from the database on each attempt with P2002 retry (the §30
  reference-race pattern), `payoutRefSeq` degrades malformed refs to 0, and
  exhaustion is an honest 409 CONFLICT after 3 attempts.
- **Agent-report range/groupBy params reached Prisma raw.** `?from=banana`
  built an Invalid Date that 500'd, groupBy was free text, inverted ranges and
  multi-year windows hit the database, and a manager drilling into a bogus
  agentId got a 500 (bare Error). `parseAgentReportRange` validates all four
  (ISO dates, `to ≥ from`, ≤ 366-day window, day|week|month) → 400
  INVALID_PARAM with reasons; unknown agent is 404 NOT_FOUND. Param
  validation runs BEFORE the authz scoping decision (house pattern).
- **Purchase KPIs under-counted from the 51st purchase.** The report fetched
  `take: 50` transactions and computed `wholesalePurchasesNaira` and
  sell-through from that display list — 224 units sold against 319 real
  purchases rendered sell-through ≈ 448% (impossible) and a purchases total
  missing most of the window. Units now come from an exact COUNT, the cost
  total from a bounded id-walk (20k ids) into a voucher `_sum` aggregate,
  `purchases.truncated` discloses the (rare) cap. Live probe after fix:
  sell-through **70.2%** with the exact denominator.
- **`stock.rows` shipped one JSON row per unsold voucher.** An agent holding
  thousands of codes pulled megabytes per report load for a table the UI
  renders 6 rows of. Display rows are now risk-first (soonest expiry, then
  oldest stock — `orderStockRiskFirst`), bounded at 200 (`STOCK_ROW_CAP`),
  totals stay exact over the FULL unsold set, `stock.truncated` disclosed,
  and the report tables print the honesty note when the window bites.
- **Wallet + agent-code creation races (§30 bug class, agent flavour).**
  `FUND_AGENT_WALLET` did findUnique→create on the wallet (two concurrent
  fundings of a wallet-less agent → unique agentId P2002 → 500): now upsert.
  Agent onboarding derived the code from `count()+1` (two concurrent onboards
  → same AG-xxx → P2002 500; deletions shrink the count and can collide with
  a live code): now re-derives inside a retry loop, P2002 re-syncs the
  serial, exhaustion 409s.
- **PATCH payouts transition note.** MARK_PAID / CANCEL accept an optional
  bounded note recorded with the audit entry — the terminal-state guard
  (only RECORDED → PAID/CANCELLED) unchanged and re-probed.

### What was already right (verified, not fixed)

`/api/vouchers` AGENT_PURCHASE / AGENT_SELL enforce `body.agentId === user.
agentId` (403 otherwise) — the portal's buy/sell dialogs pass the agent id
from shared state, so the trust boundary holds. Both rails run guarded
claims inside one transaction (status-guarded updateMany, wallet debit
in-tx, optimistic FR-AGT-007 limit accumulator), custom sale prices are
bounded server-side by the product's [min,max] window inside the commit
transaction, and full codes appear ONLY on the sale receipt — every list API
ships masked codes.

### Deepening (new features shipped in the same sweep)

- **Agent Payouts page** — fifth portal tab (`/agent`): the agent-facing
  mirror of the finance settlement ledger. Per-status summary cards
  (Paid/Recorded/Cancelled naira + counts), the settlement rows (reference,
  kind, period, recorded-by redaction, paid-at) and the truncated/total
  footer. Tri-state (spinner / error / empty with hint), backed by the
  forced self-scoped GET above.
- **Report honesty notes** — the portal surfaces `purchases.truncated` /
  `stock.truncated` inline ("totals above cover the whole window"), and the
  stock table now shows the most urgent codes first instead of generation
  order.

### Verification

```
npx tsc --noEmit                                  # clean
bun test scripts/dev/unit/                        # 249 pass / 0 fail (17 files)
bun scripts/dev/verify-agent-sweep.ts             # 46/46 live probes (self-scope, redaction, 9-item
#                                                   validation battery, 404 drill, truncation, leak regex,
#                                                   staff-only 403s, PATCH terminal guard)
# browser: /agent → dashboard → Payouts (new) → Sales report
#          evidence: download/a31-agent-dash.png, a31-agent-payouts.png, a31-agent-report.png
#          report sell-through renders 70.2% (exact denominator) after the KPI fix
```

## 32. Agent login + portal header — mobile responsiveness pass (2026-11-27)

User directive: "The agent login should be mobile responsive."

### Findings and fixes

- **Gate nested in a card** — `/agent` wrapped the full-screen `LoginGate`
  (it owns a `min-h-screen` dark layout) inside `mx-auto max-w-md pt-10` with
  no horizontal padding: phones got a cramped, double-padded panel, and on
  desktop the viewport-based `lg:` breakpoint squeezed the console marketing
  panel into the 28rem column. The gate now owns the viewport directly
  (`min-h-dvh`, safe-area-aware bottom padding), and the role-mismatch hint
  ("Signed in as ROLE — this app is for agents") rides on top via a new
  full-width `notice` slot rendered above the card instead of a card below it.
- **Agent-specific brand copy** — `LoginGate` gained
  `variant?: "console" | "agent"` (default `console` renders byte-identical,
  verified against `/`): `/agent` now brands itself "Heedfx Agent App —
  Channel partner sign-in" on mobile and shows agent bullets (BR-016 ledger
  isolation, wallet-funded purchases) on the desktop brand panel instead of
  console marketing.
- **Mobile-first form targets** — email/password inputs are `h-11` with
  `text-base sm:text-sm` (44px touch target; 16px on phones stops iOS
  auto-zoom on focus), `h-11` submit button, email keyboard hints
  (`inputMode="email"`, `autoCapitalize="none"`, `autoCorrect="off"`,
  `spellCheck={false}`), demo-roster buttons `min-h-[44px]` with `active:`
  touch feedback, gap-2 spacing and a taller scroll region (`max-h-60`).
  Form panel padding `p-5 sm:p-8 lg:p-10` for tight phones.
- **Portal header overflow (caught in the same walkthrough)** — the signed-in
  portal's action row (status chip + refresh + Buy wholesale stock + Record
  sale) measured 433px on a 390px viewport → 76px page-level horizontal
  overflow. Fixed with `flex-wrap` on the row; buttons now wrap inside the
  identity card. Document-level overflow re-measured 0.

### Verification

```
npx tsc --noEmit                                        # clean
bun run lint                                            # no new issues in touched files
# agent-browser walkthrough (public preview URL):
#   390x844  /agent gate       → renders, overflow 0   download/agent-login-mobile-390.png
#   390x844  signed-in portal  → 76px overflow found → flex-wrap fix → 0
#                                                        download/agent-portal-mobile-390.png
#   1366x900 /agent gate       → agent variant brand panel
#                                                        download/agent-login-desktop-1366.png
#   360x740  /agent gate       → overflow 0 (narrow Android width)
#   staff role on /agent       → amber notice banner above gate, overflow 0
#   console / gate             → default variant unchanged (console copy verified)
```

## 33. Mobile pass (/portal, /hotspot) + agent-report deepening round (2026-11-27)

Ask: "Run the mobile pass over /portal and /hotspot logins, and resume the
queued /agent adversarial deepening."

### Part A — mobile touch-target pass on the customer surfaces

Evidence-first: /portal and /hotspot already had **zero horizontal overflow**
at 390/360px and 16px input fonts (no iOS auto-zoom) — the gap was touch
targets at 32–36px. All controls on both login screens now meet the same
44px standard set on /agent (§32):

- **/portal sign-in** — email/password inputs and the Sign in button → `h-11`
  (`src/app/portal/page.tsx`).
- **/hotspot captive card** (`captive-portal-view.tsx`) — the Code/Buy/Account
  tab buttons (32px → 44px), voucher-code input, plan `<select>` (native,
  de-py'd to hold 44px), Connect / Buy & pay securely / Register buttons, and
  all four Account-tab registration inputs → `h-11`.

Verified live (agent-browser): every input/select/button on both surfaces
measures 44px, document overflow 0 at 390px and 360px; screenshots
`download/portal-login-mobile-360.png`, `hotspot-login-mobile-390-v2.png`,
`hotspot-account-mobile-390.png`.

### Part B — /agent adversarial deepening (report builder + poller)

Re-read of `buildAgentReport` after §31 found three genuine gaps in the
report's data layer — §31 bounded the DISPLAY tables but not the fetches:

- **Lifetime voucher fetch (cost/memory bug class).** The opener ran
  `db.voucher.findMany({ ownerAgentId })` — the agent's LIFETIME voucher set
  WITH product+batch joins — on every report load, then filtered in JS. The
  builder is now window-bounded: exact KPIs from `count`/`aggregate` queries
  (sold count, sold sums, redeemed count, unsold count + cost), display
  tables from bounded `take` fetches, per-period tables from a lean
  `{soldAt, status, retailPrice, wholesaleCost}` window walk. KPI semantics
  are unchanged (live: 224 units / 70.2% sell-through reproduced).
- **Date-only `to` dropped the whole end day (correctness bug).**
  `new Date("2026-11-23")` is midnight UTC, so `lte: to` excluded the entire
  end Lagos day from every query. `parseAgentReportRange` now anchors
  date-only bounds to Lagos days (`from` at Lagos midnight, `to` inclusive
  through 23:59:59.999 Lagos; full ISO timestamps keep exact semantics).
  **Live proof**: sold(2026-10-01→2026-11-23) − sold(→2026-11-22) = **59
  units** that any report "through Nov 23" silently lost before the fix
  (`scripts/dev/verify-endday-proof.sh`).
- **purchases.rows came from the mixed newest-100 activity list**, so a
  sale-heavy window thinned the purchase table with no disclosure. It has its
  own bounded query and `purchases.truncated` now covers display partiality
  as well as the id-walk cap.
- **Period buckets follow Lagos days** (`lagosPeriodKeyOf` in agent-params,
  reusing the §27 Lagos clock helpers): the old UTC buckets put a 00:30
  Lagos sale on the previous day's row. Day/week(Lagos-Monday)/month keys
  unit-pinned.
- **Drive-by (console, found via dev.log evidence):** the 30s
  `/api/notifications` poller looped 401s forever after session death. It now
  sets a back-off flag on `UNAUTHENTICATED` and stops polling until a fresh
  mount (transient errors keep polling).

### Verification

```
npx tsc --noEmit                                  # clean
bun test scripts/dev/unit/                        # 256 pass / 0 fail (7 new pins:
#                                                   Lagos period keys, date-only anchoring,
#                                                   end-day inclusivity, 366-day cap parity)
bun scripts/dev/verify-agent-sweep.ts             # 46/46 (validation battery, self-scope,
#                                                   shape flags, leak regex — regression green)
bun scripts/dev/verify-endday-proof.sh            # to=2026-11-23 → 224 sold, last bucket
#                                                   2026-11-23; to=2026-11-22 → 165 (Δ59 = the
#                                                   end-day units the old code dropped)
# browser: /agent → Sales report tab at 1366x900 and 390x844 (overflow 0),
#          evidence: download/agent-report-lagos-desktop.png, agent-report-mobile-390.png
```

### Environment incident (disclosed, resolved)

The pre-existing-lint attribution step (`git stash` / `git stash pop`) swapped
`db/custom.db` under the running dev server mid-turn; SQLite then refused
writes ("attempt to write a readonly database", code 1032) — logins 500'd
until the dev server was restarted and the connection reopened the file.
Lesson applied: attribute lint debt with a file-scoped lint config instead of
`git stash` while a live SQLite server holds the database open.


---

## 34. KPI-parity probe — agent reports vs finance ledger (+ ticket/payment detail verification)

Directive: "Continue with the folded-in ticket/payment detail views, and a
KPI-parity probe (report and finance ledger) across all agents."

### Part A — ticket + payment detail views (verified already landed)

The folded-in ask was already on disk from the sweep-round-3 deepening —
verified, not rebuilt: `/api/mobile/support/[id]` (conversation thread, 200-cap
with honest `truncated`, reply rate-limited 20/10min per account) and
`/api/mobile/payments/[id]` (full receipt + this-payment-only ledger rows;
non-owned ids are an indistinguishable 404 — no id enumeration). Portal UI
expands rows on demand (tri-state, stale-response guard, refetch-after-reply).

One honest-copy gap fixed while verifying: a SUCCESSFUL wallet funding that
predates wallet-linked receipts (`Payment.walletId = null`, settled under the
old `WLT-000001` reference convention) rendered "No wallet ledger row yet —"
which implies the rows will appear. The route now returns `linkedToWallet` and
the portal explains: "This payment is not linked to a wallet record — it was
recorded before wallet-linked receipts existed." Evidence:
`download/a33-portal-payment-receipt-unlinked.png`.

### Part B — the parity probe

`scripts/dev/probe-agent-kpi-parity.ts` reconciles, for EVERY agent, over
LIFETIME and TRAILING-30D windows, four independent sources that must agree:

- path 0 — this probe's own raw table aggregates (third opinion);
- path 1 — `buildAgentReport` (exact count/aggregate + id-walk cost totals);
- path 2 — `buildAgentsLeague` (in-memory JS filter over the voucher set);
- path 3 — the finance ledger of record: WalletLedger committed rows
  (zero-drift replay, chain head, continuity, non-negativity, counter
  derivations), AGENT_STOCK window sums vs report wholesale purchases,
  BR-012 spend accumulator vs current-month txn cost, AgentPayout sums,
  and finance-report cross-checks (`agentWholesaleNaira`,
  `channelSalesRecordedNaira` with its platform-wide scope asserted).

### Findings and fixes

1. **CODE BUG — league `purchasedInRange` counted generation, not purchase.**
   `buildAgentsLeague` filtered vouchers by `voucher.createdAt` (batch
   GENERATION date) instead of `VoucherTransaction.createdAt` (purchase date):
   stock generated in a window but purchased later inflated the old window and
   deflated the current one (live: AG-001 league=381 vs report=319; AG-002
   71 vs 15), corrupting `sellThroughPct` league-wide and contradicting the
   per-agent report, finance §6.6, AND the league's own header
   `wholesalePurchasesNaira` (all transaction-based). Fixed: per-agent purchase
   counts from a `voucherTransaction.groupBy` (PURCHASED_BY_AGENT, window).
2. **DATA DRIFT — agent wallets never settled for seed purchases.**
   Production contract (`agentPurchase`): accumulator + AGENT_STOCK debit +
   inventory transfer in ONE transaction, so Σ AGENT_STOCK debits == Σ purchase
   txn cost always. Lab seed bypassed it: AG-001 purchased ₦385,300 but only
   ₦82,300 left the wallet (gap ₦303,000), AG-002 purchased ₦22,500 with ₦0
   debited; AG-001 `totalSpent` was ₦6,800 short of its own ledger; accumulators
   stale (AG-001 ₦211,600 vs ₦385,300 true; AG-002 spendMonth=null with residual
   counter). Repair (`scripts/dev/adhoc/repair-agent-wallet-parity.ts`):
   compensating AGENT_STOCK debits THROUGH the engine (guarded update + ledger
   row + audit), counters re-derived from committed ledger sums, BR-012
   accumulator re-derived from current-month txns. Idempotent (re-run no-ops).
3. **DATA DRIFT — customer wallet HFX-A-0001 (found while verifying the
   receipt): balance ₦12,700 vs replay ₦22,300.** Root cause: two concurrent
   runs of `verify-implemented-rules.ts` interleaved their TEST-* adjustment
   writes — amounts always landed (atomic increments), the recorded
   balanceAfter metadata went stale (one row implies a negative prior balance,
   impossible through the engine's guarded update). LESSON (general): **the
   balance↔replay gap is INVARIANT under appended ledger rows** — each new row
   shifts the replay target by its own delta, so a recon credit can never
   converge; the first repair attempt was mis-applied and is REVERSED in-ledger
   (WLT-RECON-…-REV), not deleted. Correct repair: counter re-materialization
   (balance := replay), audited, no phantom money, no history rewrite.
   `scripts/dev/adhoc/repair-customer-wallet-replay.ts` — idempotent;
   post-condition: finance integrity zero drift across ALL 174 wallets.
4. **Probe self-corrections (disclosed).** Accrual formula bug (÷100 made the
   payouts advisory 100× small); the truncated-id-walk advisory conflated the
   100-row display cap with the 20k id-walk cap (`PURCHASE_ID_CAP` now exported
   from the builder); the channelSales delta was mischaracterized — the finance
   total is PLATFORM-wide (agent channel + direct sales), now asserted as its
   own check with the agent-channel slice compared separately.

### Verification

```
bun scripts/dev/probe-agent-kpi-parity.ts      # 147 PASS / 0 FAIL / 1 WARN
#   WARN (legit, disclosed): AG-001 lifetime PAID ₦20,000 vs lifetime accrual
#   ₦7,596 at current rate — seed-era settlements ahead of margin; flagged for
#   settlement-approval review, not auto-repaired.
#   evidence: download/agent-kpi-parity-probe-2026-11-27.txt
bun scripts/dev/adhoc/repair-agent-wallet-parity.ts      # COMPLETE; re-run no-op
bun scripts/dev/adhoc/repair-customer-wallet-replay.ts   # COMPLETE; re-run no-op
npx tsc --noEmit                                         # clean
bun run lint                                             # 0 problems in changed files
#   (31 pre-existing problems elsewhere: portal page, agent-portal-view,
#    products-view, advertising/redact disables, report-doc generators)
bun test scripts/dev/unit/                               # 256 pass / 0 fail
# browser (1366x900 + 390x844, overflow 0 before and after expanding):
#   payment receipt (failed / successful-unlinked / ledger-carrying),
#   ticket conversation thread with reply box:
#   download/a33-portal-payment-receipt-failed.png
#   download/a33-portal-payment-receipt-unlinked.png
#   download/a33-portal-ticket-detail.png
#   download/a33-portal-payments-mobile-390.png
#   download/a33-portal-ticket-mobile-390.png
```

### Round 2 (2026-11-27) — the WARN became a guard: payouts ceiling + probe deepening

Directive continuation: "Continue with the folded-in ticket/payment detail
views, and a KPI-parity probe (report and finance ledger) across all agents."
Round 1's WARN (AG-001 PAID ₦20,000 vs accrual ₦7,596) was treated as the
lead, not noise.

**Part A re-verified, not rebuilt.** `verify-detail-history.ts` live:
34/34 checks PASS — payments shape (§6.13 fields, cap flag, newest-first, no
provider internals), ticket thread round trip (internal notes never leak,
cross-account 404s, reply rate limit 20/window → 429, reads never throttled).

**Finding 1 — CODE BUG: payouts had NO accrual ceiling.** Any `agents.write`
staff could record a COMMISSION payout far above what the agent earned
(probe data proved the class: ₦20,000 released against ₦7,596 accrued).
Fixed in `POST /api/agents/payouts`:
- `commissionAccrualKobo(margin, rate)` (agent-params) — ONE accrual
  definition shared by the league table, the ceiling and the probe
  (margin kobo × rate, rounded to the kobo);
- pre-create check: RECORDED+PAID COMMISSION against lifetime accrual
  (CANCELLED rows release nothing); over-ceiling → 422 `CEILING_EXCEEDED`
  with the full breakdown (accrual / released / headroom);
- post-create re-assertion for the same-agent concurrency window: an
  over-ceiling slip auto-cancels ITS OWN row (guarded `updateMany` on
  RECORDED — never a row already marked PAID), audited as
  `AGENT_PAYOUT_CEILING_CANCEL`;
- `WHOLESALE_SETTLEMENT` has no accrual identity to contradict — single-entry
  cap remains its only bound (disclosed in the route header).
Live evidence (SUPER_ADMIN session): AG-001 COMMISSION ₦1 → 422 with
"accrual ₦7596.00 … already released ₦20000.00 … headroom ₦0.00";
AG-003 (accrual ₦0) COMMISSION ₦1 → 422; WHOLESALE_SETTLEMENT ₦5,000 → 201
then cleanly CANCELLED; zero RECORDED residue on both agents.

**Finding 2 — CODE BUG: finance AGENT_SPEND_DRIFT compared windows that
never match.** `buildFinanceIntegrity` summed LIFETIME
PURCHASED_BY_AGENT cost against the CURRENT-MONTH accumulator — every agent
with purchases in two different months would flag as drifted on every finance
load. Month-bounded the transaction sum (UTC month key matching the
accumulator); current lab data never tripped it (all purchases are current
month) — fixed before it could misfire.

**Probe round-2 extensions** (`probe-agent-kpi-parity.ts`, now 163 checks):
- payouts per kind (COMMISSION vs WHOLESALE_SETTLEMENT) + HARD invariant
  `RECORDED commission ≤ max(0, accrual − PAID)` — the ceiling's mirror;
  the PAID-over-accrual legacy overhang stays a WARN (pre-ceiling data,
  disclosed, not auto-repaired);
- ledger ↔ transaction cross-link hunt: every ref-carrying purchase settles
  against a committed AGENT_STOCK row; per-reference money matches exactly;
  **money-level double-settle guard** Σ AGENT_STOCK == Σ purchase-txn cost
  (row-level note linkage is legacy-shaped on seed data — 40 ref-linked /
  135 legacy rows on AG-001 — so the money identity, not notes, is truth);
  repair rows must settle EXACTLY the unclaimed remainder (no over-settle);
- agent wallets currency == NGN (the ledger is single-currency kobo).

### Verification (round 2)

```
bun scripts/dev/verify-detail-history.ts      # ALL CHECKS PASSED (34)
bun scripts/dev/probe-agent-kpi-parity.ts     # 163 PASS / 0 FAIL / 1 WARN (legacy overhang, disclosed)
npx tsc --noEmit                              # clean
bun run lint                                  # 0 problems in changed files (27+4 pre-existing elsewhere, attributed)
bun test scripts/dev/unit/                    # 258 pass / 0 fail (commissionAccrualKobo suite added)
bun scripts/dev/adhoc/finance-smoke.ts        # 0 exceptions, zero-drift 0/175 wallets, no AGENT_SPEND_DRIFT
bun scripts/dev/adhoc/ceiling-live-test.ts    # 422 CEILING_EXCEEDED ×2, settlement 201→CANCELLED, residue 0
```

### Round 3 (2026-11-27) — receipt honesty on every plane + payment-cycle parity

Directive continuation: "Continue with the folded-in ticket/payment detail
views, and a KPI-parity probe (report and finance ledger) across all agents."

**Part A — three receipt/truth gaps found and fixed:**

1. **CODE BUG (honesty): the mobile payment receipt's ledger window silently
   dropped rows 21+.** `take: 20` with no flag — a funding + multiple
   refunds/reversals could outgrow the window and the receipt would under-show
   without saying so. The route now fetches one past the cap and returns
   `ledgerTruncated`; the portal renders "Showing the first 20 rows — more
   ledger entries exist for this payment."
2. **CODE BUG (honesty): the ticket thread's `truncated` flag was served but
   never rendered.** `/api/mobile/support/[id]` has always returned `truncated`
   with the 200-message window; the portal ignored it, showing a clipped
   thread as complete. Now: amber banner "Showing the newest 200 messages —
   older replies exist in the full thread but are not shown here." New
   `verify-thread-truncation.ts` proves the whole chain: 202-message fixture →
   API returns `truncated=true` with EXACTLY the newest slice (msg 2..201 of
   202 — the opening message is dropped, backlog 1 with it) → banner renders
   live, overflow 0 at 390×844.
3. **CODE BUG (honesty): "No wallet ledger row yet" shown for payments that
   can never have one.** Portal voucher sales keep `walletId` set (the
   initiation pinned a wallet) but settle with NO credit by design
   (sale-vs-funding, sweep-3) — both the customer receipt and the new staff
   receipt said "yet — funding settlements and refunds appear here" for them.
   Both empty-states are now purpose-aware: "Direct portal voucher sale —
   settles as a sale, not a wallet funding, so no FUND-/REF- ledger rows exist
   by design; the voucher activation record is the sale's money-proof."

**NEW — staff payment receipt, folded into the finance table.** Staff had
confirm/refund actions but no per-payment money-proof (they had to hunt the
wallet detail for ledger rows). `GET /api/payments/[id]` (finance.read):
- **INVALID_PARAM before authz** (house pattern): a printability/length guard
  (1-64 printable ASCII) runs BEFORE `requirePermission` — oversized and
  control-character ids 400 with NO session, proven live;
- receipt = payment fields + **this-payment-only** ledger rows: FUND-/REF-
  rows matched with the production `isRefRowFor` boundary matcher (REF-PAY-
  000028-mwm7s6xu's free-form suffix included), cap 50 + `ledgerTruncated`;
- reference-pattern attribution works even for legacy `walletId=null`
  payments (ledger references are globally unique);
- PII discipline: customer name + code + account number ONLY (the fields the
  payments table already renders) — never checkoutUrl (token-bearing),
  idempotencyKey, email or phone; unknown ids are an indistinguishable 404;
- finance-view rows expand in place (tri-state: spinner / ErrorNote+retry /
  receipt) with the portal's stale-response guard, so a slow reply for a
  collapsed row never paints another payment's money-proof.

**Part B — probe round 3 (now 289 checks): payment-cycle parity across ALL
payments.** The three sale rails and where their money must land:
agent cash retail (no ledger row BY DESIGN — off-platform, finance
channelSalesNote), portal direct sale (`#ref#` activation txn is the proof,
NEVER a FUND- row), wallet funding (EXACTLY ONE FUND-<ref> COMMITTED credit,
amount == payment.amount). New sections:
- **portal-sale rail**: exactly one activation txn per successful payment;
  activated voucher.retailPrice == payment.amount; NO FUND- row (regression
  tripwire for the sweep-3 fix); REVERSED payments must have neither
  activation nor credit; reverse direction — every activation maps to a
  SUCCESSFUL VOUCHER_PURCHASE payment;
- **funding rail**: 1:1 FUND- row ↔ settlement with exact amounts; no FUND row
  on INITIATED/PENDING/FAILED/EXPIRED payments; reverse — every FUND row maps
  to a settled (SUCCESSFUL or REFUNDED) non-portal payment;
- **refund rail**: every REF- row attaches to a real payment, is a COMMITTED
  CREDIT REFUND, Σ refunds ≤ original, REFUNDED ⇒ Σ == original;
- **phantom ledger types**: `VOUCHER_SALE` and `REVERSAL` have NO writer in
  v1 — probe asserts zero rows exist AND that the finance revenue table never
  implies activity that cannot exist (finance.ts now carries an honest note on
  the VOUCHER_SALE row, rendered muted in the reports view);
- **currency + ownership**: every wallet (customer AND agent) is NGN with
  exactly one owner;
- **TRAILING-30D finance cross-check** (the LIFETIME check could never catch a
  window bug): funding/revenue/provider-settlement KPIs recomputed raw in the
  30-day window; plus the **initiatedAt vs ledger-createdAt straddle**
  disclosure — funding KPI reads ledger time, funnel reads initiated time, so
  a payment settled after midnight lands in different windows on the two
  clocks (counted as WARN when present, never "fixed" into a double-count).

**Probe-model corrections (disclosed, made WHILE confronting real data):**
REF- parsing was stricter than the production matcher (the free-form
`REF-<ref>-<hex>` suffix from the outage-compensation test row would have
falsely failed — now aligned with `isRefRowFor` over known payment refs);
REFUNDED payments legitimately carry FUND rows (money in, then refunded out —
the first draft wrongly demanded SUCCESSFUL); legacy rows (pre-sweep-3 epoch,
2026-11-24) are WARNed with full evidence instead of FAILed: 5 portal sales
double-booked under the old convention (PAY-000046..054), 2 fixture EXPIRED
payments carrying FUND credits (PAY-000025/026), 7 pre-linkage WLT-era
fundings with no attributable row. Post-epoch rows enforce strictly — any NEW
anomaly fails the probe.

### Verification (round 3)

```
bun scripts/dev/verify-detail-history.ts      # ALL CHECKS PASSED (52 checks:
#   + ledgerTruncated flag, boundary-safe ledger attribution, no
#   checkoutUrl/idempotencyKey, cross-account 404; staff receipt 401/403/404,
#   INVALID_PARAM-before-authz ×2, AGENT role → 403 FORBIDDEN)
bun scripts/dev/verify-thread-truncation.ts   # ALL CHECKS PASSED (8 checks; 202-msg
#   fixture → truncated=true, newest-200 slice exact, banner renders)
bun scripts/dev/probe-agent-kpi-parity.ts     # 289 PASS / 0 FAIL / 9 WARN
#   (all 9 WARNs are legacy disclosures with evidence — sweep-3 epoch split)
#   evidence: download/agent-kpi-parity-probe-2026-11-27.txt
npx tsc --noEmit                              # clean
bun run lint                                  # 0 problems in changed files
#   (31 pre-existing elsewhere, attributed: portal page 2e+2w, agent-portal-view,
#   products-view, advertising/redact disables, report-doc generators)
bun test scripts/dev/unit/                    # 258 pass / 0 fail
# browser: staff receipt w/ ledger rows + honest portal-sale copy (1366×900,
#   overflow 0), finance VOUCHER_SALE note, portal receipt + truncated-thread
#   banner (390×844, overflow 0):
#   download/a34-staff-payment-receipt-ledger-1366.png
#   download/a34-finance-report-vouchersale-note-1366.png
#   download/a34-portal-receipt-390.png
#   download/a34-portal-ticket-thread-390.png
#   download/a34-portal-thread-truncated-banner-390.png
```


---

## 35. /agent deepening round 3 — suspension enforcement end-to-end (FR-AGT-003)

Continuation of the queued "resume the /agent adversarial deepening" (§31
→ §33 Part B → this round). Adversarial question: **what does suspending an
agency actually stop?** Answer before the fix: almost nothing.

### Findings and fixes (one finding, four layers)

**A suspended agent kept full portal access.** `getSessionUser` checked
`user.status` but never the linked `Agent.status`; the login route checked
`user.status` only; and the SELL rail (`agentSellVoucher`) — unlike its
purchase twin — never looked at agency status at all. Net effect: a
SUSPENDED/TERMINATED agency could log straight back in, keep a live session
until its 30-minute expiry, and keep dispensing FULL voucher codes from held
stock. Suspension was a report-side label, not an enforcement boundary.

Four layers now make FR-AGT-003 real:

1. **Login refuses non-ACTIVE agencies** (`/api/auth/login`): role AGENT +
   agency missing/SUSPENDED/TERMINATED/PENDING → 403 `AGENT_INACTIVE`
   ("Agency account is suspended — contact Heedfx support"), recorded as a
   `LOGIN_BLOCKED` auth event with the agency status.
2. **Live sessions die on their next request** (`getSessionUser`): the user
   include now carries `agent { status }`; role AGENT with a non-ACTIVE
   agency returns null — the same effect as revocation, even for a session
   minted in the race window. Staff roles (no linked agent) are unaffected.
3. **Suspension mass-revokes immediately** (`PATCH /api/agents/[id]`): a
   status change revokes every live `UserSession` of the agency's portal
   users ("sign out everywhere" for the agency) and records `revokedSessions`
   in the AGENT_UPDATE audit entry.
4. **Sell rail parity** (`agentSellVoucher`): non-ACTIVE agency →
   422 `AGENT_INACTIVE`, mirroring `agentPurchase`. Redemption of
   ALREADY-sold codes deliberately stays open — the customer's money already
   changed hands; blocking it would punish buyers for agent misconduct.

Drive-by parity fix: `FUND_AGENT_WALLET` used `Math.round(Number*100)` —
a 3-decimal amount (100.999) silently funded a DIFFERENT amount than typed.
Now the shared `money2dp` guard (money-in gets the same integer-kobo
discipline as payouts; ₦50M cap unchanged).

### Fixture discipline (regression-round fix)

The §31 sweep seeded its happy-path settlement onto the DEMO agent (AG-001)
— each run left another PAID ₦2,500 row growing the disclosed legacy
overhang, and the §34 ceiling now (correctly) rejects new COMMISSION payouts
for that agent outright, breaking 6 sweep checks. The sweep now seeds on a
dedicated idempotent fixture: agent **AG-901** ("Payout Sweep Probe") with
its own wallet (so the per-agent KPI-parity loop stays green) and its own
AGENT-role user (`probe.payouts@heedfx.test`) for the BR-016 visibility
check; kind switched to WHOLESALE_SETTLEMENT (no accrual identity → never
ceiling-blocked). Demo settlement history is untouched from here on.
The suspension probe likewise uses a dedicated user
(`probe.agent@heedfx.test` → AG-002) and always restores the fixture status.

### Verification

```
bun scripts/dev/verify-agent-suspension.ts    # 15/15: PATCH mass-revoke (audit revokedSessions),
#   live session → 401 on next request, login → 403 AGENT_INACTIVE + auth event,
#   sell rail AGENT_INACTIVE (direct, defense-in-depth), funding 3-decimal → 400 ×4,
#   restore ACTIVE → login + self-scope work again
bun scripts/dev/verify-agent-sweep.ts         # ALL CHECKS PASSED (fixture-scoped; demo ledger untouched)
bun scripts/dev/probe-agent-kpi-parity.ts     # 289 PASS / 0 FAIL / 9 WARN — re-verified 2026-11-27
#   with §36 on disk. (Correction: this line first said "215 / 1 WARN" — an
#   intermediate probe state captured before the §34 round-3 extension set
#   landed; the current truth is the round-3 count with the 9 legacy-epoch
#   disclosures. Check counts below §34 always refer to the latest probe.)
npx tsc --noEmit                              # clean
bun test scripts/dev/unit/                    # 258 pass / 0 fail
# browser (390×844): suspended AG-002 → /agent login shows
#   "Agency account is suspended — contact Heedfx support" (alert slot);
#   restore → probe login succeeds. Evidence: download/a35-agent-login-suspended-390.png
```

---

## 36. BR-045 — concurrent session cap + self-service "sign out everywhere" (2026-11-27)

Continuation of the queued /agent adversarial-deepening candidate (§31 queue →
§33 Part B → §35): **per-user concurrent session limit + a session-management
screen**. The data was ready (CustomerSession has carried deviceLabel + IP
since sweep round 3), but two holes remained:

- **No cap.** A credential could mint UNLIMITED live sessions — 14-day
  customer rows and 30-min staff rows alike. A password-guessing win, a
  shared household login or a runaway kiosk accumulated dozens of invisible
  sessions; nothing bounded them and nothing told the owner they existed.
- **No middle rail.** The only customer revocation paths were "logout THIS
  device" and "password reset nukes everything" — nothing between "I lost my
  tablet" and "I want to rotate my password".

### The policy (one module, three consumers)

`src/lib/session-policy.ts` — pure, unit-pinned, so the cap is the SAME
number everywhere:

- caps: **customer 8, staff/agent 5** (the household pattern — TV + 3 phones
  + 2 tablets — needs 6 live customer sessions; 8 leaves headroom), clamped
  1..32 so a bad settings write can never disable the policy;
- oldest-wins: minting a session revokes the oldest active rows beyond the
  cap (newest-wins);
- **pinned session**: the freshly minted (or caller's in-use) session is
  NEVER evicted, even when legacy pre-cap flood data would push it out of the
  newest window — worst case cap+1 rows, an honest safety exception, not a
  hidden second cap.

Enforcement:

1. `loginCustomer` — create + trim ATOMICALLY in one transaction (a
   concurrent login can never see more than cap+1 rows even momentarily);
   the eviction count rides the response (`evictedSessions`) AND the
   PORTAL_LOGIN audit `afterJson` — a phone that was "signed out by itself"
   has an explanation, not a mystery.
2. `createSession` (staff/agent) — same trim after mint; `/api/auth/login`
   discloses `evictedSessions` and records it in the LOGIN_SUCCESS auth
   event.
3. Login UI — the portal sign-in toasts the disclosure when it fires.

### Self-service device sessions (customer plane)

`GET/POST /api/mobile/auth/sessions`:

- GET — the caller's own live sessions only (device label, IP, created/
  expires stamps, which row is THIS device, cap echoed). No token material
  ever leaves the table (hashed at rest since sweep round 3).
- POST `REVOKE_ONE` — revoking the CURRENT session is refused with explicit
  copy ("use sign out instead"); unknown AND foreign-user ids are the same
  indistinguishable 404 (no session-id enumeration), and the foreign row is
  provably untouched.
- POST `REVOKE_OTHERS` — signs out every other live session and KEEPS the
  caller's session: "sign out everywhere" that locks the phone you are
  holding would be a self-lockout bug. The password reset stays the true
  kill-everything rail.
- Mutations rate-limited 10/10min per portal user (server-resolved id);
  audited `PORTAL_SESSION_REVOKE` / `PORTAL_SESSIONS_REVOKE_OTHERS`
  (customer-plane audit convention — direct rows, actorType CUSTOMER).

Portal UI — **"Devices & sign-in"** card on Home (tri-state: spinner /
ErrorNote+Retry / content): honest cap line ("the newest 8 stay signed in; a
new device signs out the oldest"), per-row Sign out (never on the current
row), and "Sign out other devices (n)" behind a ConfirmActionDialog whose
consequence text states the rail discipline — THIS device stays signed in;
if a device was not yours, also rotate the password, because this action
alone does not change the credential.

### Design decision — why caps, not single-session

Multi-device is a FEATURE here (the household guide relies on it: one
account, one session per device). Single-session enforcement would lock a
family out of itself and break RECONNECT flows. The cap bounds the abuse
window (a sprayer cannot stockpile sessions) while keeping every legitimate
device alive; the screen turns the remaining risk into a visible, revocable
list.

### Harness lessons (disclosed, no product-code bug this round)

- The staff plane authenticates via httpOnly cookie ONLY — `/api/auth/me`
  ignores Bearer and answers `{ok:true, user:null}` for anonymous callers.
  The verify harness now captures each login's Set-Cookie.
- In-memory rate-limit buckets are shared across re-runs of a verify script
  (10/10min portal-sessions window outlived the script); the harness retries
  once past the disclosed window, and the recorded clean run follows a dev
  server restart (which resets buckets).
- `Response.clone()` needed for the 429-peek helper — consuming the body to
  sniff the code broke every caller's second read (UNPARSEABLE).

### Verification

```
npx tsc --noEmit                              # clean
bun run lint                                  # 0 problems in changed files
#   (31 pre-existing elsewhere, attributed file-scoped per the §33 lesson:
#    portal page 2e+2w, agent-portal-view, products-view, redact disables,
#    report-doc generators)
bun test scripts/dev/unit/                    # 267 pass / 0 fail (9 new: clamp,
#   oldest-wins eviction, pinned session, dead-row ignorance, empty plan)
bun scripts/dev/verify-session-sessions.ts    # ALL CHECKS PASSED (36): staff cap 6th
#   login evicts 1 + dead /api/auth/me + live current; customer cap with 8 seeds
#   evicts exactly d1, disclosure === 1, list shape (cap echoed, no token
#   material, current flag exact); REVOKE_ONE guards ×3 (current refused,
#   unknown 404, foreign 404 + row untouched); REVOKE_OTHERS 7/kept-current,
#   no-op honesty, current-follows-newest-token, old token dead, newest alive;
#   audits (PORTAL_LOGIN disclosure 1-and-0, REVOKE, REVOKE_OTHERS)
bun scripts/dev/probe-agent-kpi-parity.ts     # 289 PASS / 0 FAIL / 9 WARN (unchanged
#   — session work touches no agent/finance data)
# browser (1366×900 + 390×844, document overflow 0 both; 390 offenders are
#   the by-design scrollable tab bar + clipped header icons, none from the card):
#   desktop card with 8 live rows (current + 2 labeled + 5 legacy Unnamed),
#   consequence dialog, post-REVOKE_OTHERS "No other devices signed in",
#   per-device revoke refreshed to 1 session, mobile card layout:
#   download/a36-devices-card-desktop-1366.png
#   download/a36-devices-card-list-1366.png
#   download/a36-signout-others-confirm-1366.png
#   download/a36-devices-card-after-revoke-1366.png
#   download/a36-devices-card-revoke-one-toast-1366.png
#   download/a36-devices-card-mobile-390.png
```

---

## 37. BR-045 agent portal — self-service "Devices & sign-in" (2026-11-27)

Operator directive: fold the §36 customer session screen into the agent
portal, then hold Task B (physical NAS paste-in, §line "Task B … stays
blocked on hardware") until the NAS-LKK-01 hardware lands. Task B untouched
this round.

### The gap

§36 gave the CUSTOMER plane the full screen (cap 8 + self-service revoke) and
wired the staff/agent cap (5) into `createSession` — but the 30-minute
staff/agent rows stayed invisible to their owner. The only rails were
"Sign out" (kills only the presenting token), the SUPER_ADMIN session
administration screen (FR-IAM-008 — other people's sessions), and password
reset (revokes everything). An agent spotting an unfamiliar sign-in had no
way to see or kill it.

### Route — `GET/POST /api/auth/sessions` (staff/agent plane, self-service)

- **GET** — the caller's own live `UserSession` rows only (`userId = caller`),
  cap 5 echoed (imported `STAFF_SESSION_CAP` — the UI renders the policy, not
  a magic number), `current` flag resolved against the caller's session id,
  `LIST_TAKE 64` (bounds legacy pre-cap floods). The stored userAgent string
  rides as `deviceLabel` (this plane's device description; customers get a
  deviceLabel from the app, staff logins record the browser UA). No token
  material ever leaves the table (hashed at rest since sweep round 3).
- **POST `REVOKE_ONE`** — revoking the CURRENT session refused with explicit
  copy ("use sign out instead"); unknown AND foreign-user ids are the same
  indistinguishable 404 (no session-id enumeration), foreign row provably
  untouched.
- **POST `REVOKE_OTHERS`** — every other live session dies, the caller's
  session survives (no self-lockout); password reset stays the true
  kill-everything rail (AX-40).
- Mutations rate-limited `staff-sessions:<userId>` 10/10min (server-resolved
  id); audited `SESSION_REVOKE_SELF` (after: ip + device of the revoked row)
  and `SESSIONS_REVOKE_OTHERS_SELF` (after: revoked count + keptCurrent) via
  the staff-plane `audit()` helper — actorType resolves AGENT/STAFF from the
  role, so the agent app's actions land in the audit trail as AGENT.
- The route serves ANY staff-plane user: the agent portal and the console
  render the identical `AgentPortalView`, so the same screen covers staff
  sign-ins too (verified for SUPER_ADMIN in the probe).

### UI — `AgentSessionsCard` on the agent dashboard

Folded into `AgentPortalView` between the wallet ledger and the traceability
footnote — one implementation, two surfaces (the standalone `/agent` app and
the console's agent view). Parity with the §36 portal card: tri-state
(spinner / ErrorNote+Retry / content), honest cap line ("the newest 5 stay
signed in; a new sign-in signs out the oldest"), per-row Sign out (never on
the current row), "Sign out other devices (n)" behind a ConfirmActionDialog
whose consequence text states the rail discipline — THIS device stays signed
in; the action does NOT change the password; if a sign-in was not yours, also
ask a Heedfx administrator to rotate the credential.

Device labels: staff rows store the raw browser UA, so the card shortens
honestly (`shortDeviceLabel` → "Browser · OS") with a raw-prefix fallback
("Bun/1.3.14") for non-browser clients; the full UA stays in the row's
`title` attribute — display sugar only, the underlying data is never faked.

### Harness lessons (disclosed — no product-code bug this round)

- The 10-minute `staff-sessions` rate-limit bucket outlives script re-runs
  (§36 lesson, re-confirmed): after two probe runs the agent's mutation
  budget was exhausted and a third run 429'd through its retry window. The
  recorded clean run follows a dev-server restart (in-memory buckets reset).
- **§36 suite fixture staleness** (fixed in `verify-session-sessions.ts`, §36
  product code untouched): the cross-user isolation fixture used
  `findFirst` WITHOUT a `revokedAt` filter and grabbed the demo customer's
  REVOKED historical row (signed out 11:50, long before the run) — its
  `revokedAt === null` assertion then failed for fixture reasons even though
  the route correctly 404'd and wrote nothing. The fixture now prefers a LIVE
  foreign row; the create-fallback still covers the no-rows case.
- Bun's fetch records `user-agent: Bun/1.3.14`, and `createSession` stores
  it verbatim — verify-harness sessions surface in the card as the honest
  raw-prefix label instead of a browser name.

### Verification

```
npx tsc --noEmit                              # clean
npx eslint src/app/api/auth/sessions/route.ts # 0 problems
npx eslint src/components/isp/agent-portal-view.tsx
#   1 pre-existing error only (AgentSalesReport set-state-in-effect, HEAD
#   lineage — attributed per the §33 file-scoped discipline; the §37 card
#   uses the await-deferred mount pattern and adds 0)
bun test scripts/dev/unit/                    # 267 pass / 0 fail
bun scripts/dev/verify-agent-session-screens.ts  # ALL CHECKS PASSED (28):
#   fixture + logins (evictedSessions 0/0), GET shape (cap 5, 4 rows, one
#   current, seeded labels surface, no token material, exact row shape,
#   ownership), REVOKE_ONE guards ×3 (+ foreign row untouched), success path
#   (old cookie dead on /api/auth/me, newest alive), REVOKE_OTHERS (2
#   revoked, 1 left, honest 0 no-op, unknown action VALIDATION), audit rows
#   (delta ≥ 3, actorType AGENT, device metadata, 2-and-0 disclosures),
#   staff parity (cap 5 echo, current flag, self-refusal)
bun scripts/dev/verify-session-sessions.ts    # ALL CHECKS PASSED (36) — §36
#   suite re-run green after the foreign-fixture live-row fix
bun scripts/dev/probe-agent-kpi-parity.ts     # 289 PASS / 0 FAIL / 9 WARN
#   (unchanged — session screens touch no agent/finance data; 289/9 is the
#   §34 round-3 ground truth, see the correction note above §36)
# browser (1366×900 + 390×844, document overflow 0 both):
#   agent dashboard card with 4 live rows (Chrome · Linux "This device",
#   Bun/1.3.14 raw label, Firefox · Linux, Chrome · Windows), per-row Sign
#   out, "Sign out other devices (3)" + consequence dialog with the full
#   three-rail copy:
#   download/a37-agent-devices-card-desktop-1366.png
#   download/a37-agent-signout-others-confirm-1366.png
#   download/a37-agent-devices-card-mobile-390.png
```

---

## 38. /hotspot — searchable plan picker + plan-board search (2026-11-27)

Operator directive: "Add search to pick a plan and pay online select and
plans you can as codes on /hotspot" — both plan surfaces on the public
captive portal get search. No server-side change: `/api/hotspot/plans`,
`/api/hotspot/purchase`, the checkout/poll/auto-connect rail and the code
issuance flow are untouched.

### What changed (`src/components/isp/captive-portal-view.tsx` only)

- **Buy tab — "Pick a plan and pay online"**: the raw native `<select>`
  dropdown (unsearchable once the board grew, and it hid the speed/data
  details) is replaced by a **searchable picker**: a search input ("Search
  plans — name, speed, data, price…") above a scrollable radiogroup of plan
  rows (name, naira badge, speed/data/validity line). Tapping a row selects
  it (`aria-checked`, sky ring + badge), a **Selected summary line** names
  the exact plan/price/validity the checkout will charge — honest even when
  the plan is currently filtered out of view — and the empty-search state
  says the truth ("No plan matches … — clear the search to see all N plans")
  instead of a blank box. `planSel` semantics unchanged, so `startPurchase`
  and the whole payment rail are byte-identical.
- **"Plans you can buy as codes" board**: same matcher as a filter above the
  list, with a live count badge ("7", or "1 of 7" while filtering) and the
  same honest no-match state.
- **One matcher, two surfaces** — `planMatches()` (pure, top-level): every
  whitespace-separated term must hit the plan's name, category, validity
  label, price string, or the speed/data numbers ("15" finds Weekly Surf
  15GB, Home Plus ₦15,000 AND any plan with 15 Mbps ↑; "monthly" finds the
  30-day plan). Label a11y fixed with the swap (`htmlFor` now points at the
  search input).

### Verification

```
npx tsc --noEmit                              # clean
npx eslint src/components/isp/captive-portal-view.tsx  # 0 problems (the
#   file was not on the §33 debt list; it stays clean)
# browser (dev server, 1366×900 + 390×844, document overflow 0 both):
#   Buy tab: search "15" filters 7 → 3 (name, ₦15,000 price string and
#   15 Mbps ↑ all match), Weekly Surf 15GB row click → aria-checked +
#   "Selected: …" summary + Buy button enabled; board search "monthly" →
#   "1 of 7" badge; mobile 390 picker/keyboard usable:
#   download/a38-hotspot-buy-search-select-1366.png
#   download/a38-hotspot-buy-search-mobile-390.png
# untouched rails: /api/hotspot/purchase (server price + provider checkout),
#   status poll, auto-connect on SUCCESS, code display/copy — no probe
#   regression possible from a view-only change (KPI probe 289/0/9 stands)
# re-verified 2026-11-29 (closure audit of the queued directive): BOTH halves
#   are on disk — Buy-tab searchable picker (planMatches + buyQuery, "Pick a
#   plan and pay online") AND the code-board search (boardQuery, "Plans you
#   can buy as codes"); the online-payment rail itself pre-existed and is
#   coherent end-to-end on disk: POST /api/hotspot/purchase (server price,
#   per-IP and per-plan rate limits, no caller-supplied amount) → Flutterwave
#   hosted checkout when keyed, labelled simulation otherwise → token-authed
#   rate-limited GET /api/hotspot/purchase/status (128-bit purchase token as
#   FR-PAY-004 idempotency key, generic 404, self-heal activation on
#   SUCCESSFUL) → full voucher code disclosed only on SUCCESS + return-leg
#   (?pay=&ptok=) and sessionStorage resume. Gates: tsc clean; eslint
#   captive-portal-view.tsx 0; bun unit 291/291. No code change — the
#   directive was fully delivered by this section as written.
```

---

## 39. Searchable product pickers — retail-sale + wholesale-purchase dialogs (2026-11-27)

Operator directive: "Add search to select product select options on Record
retail sales and wholesale purchase modal." Both flows exist on TWO surfaces
(agent portal + staff console), so four unsearchable product `<Select>`
dropdowns got the §38 treatment. View-only round: no server route, no RBAC,
no data shape changed — every submit path is byte-identical.

### The gap

The wholesale options rail (`/api/vouchers/purchase-options`) serves every
wholesale-priced ACTIVE plan and the sell-order stock feed
(`/api/vouchers/inventory`) serves one row per in-stock product — both grow
with the catalogue, but the dialogs offered a plain dropdown: no typing to
filter, detail lines (stock counts, prices) only visible while the list was
open, and nothing prevented buying/selling against a selection you could no
longer see. Exactly the problem §38 solved for the captive-portal plan board.

### What changed

- **NEW `src/lib/option-search.ts`** — pure `optionMatches(o, query)` +
  `PickerOption` type: every whitespace-separated term must hit the option's
  title / detail / badge / keywords (AND semantics, mirrors §38 `planMatches`).
  `keywords` carries the non-displayed searchable text: product code, stock
  count and the RAW naira digits (`"5000"` finds ₦5,000 — the formatted badge
  "₦5,000" would not). Kept out of the component so bun test can pin it
  without loading React.
- **NEW `src/components/isp/searchable-picker.tsx`** — `SearchableOptionPicker`:
  search input (Search icon, `id` wired to the dialog Label's `htmlFor` —
  a11y bonus the old Select never had) above a scrollable radiogroup of rows
  (title + naira badge + detail line; emerald ring + tint when selected, to
  match the dialogs' emerald accent). Honesty rules carried from §38:
  empty-search state says the truth ("No product matches "zzz" — clear the
  search to see all 7 options"); when the CURRENT selection is filtered out
  of view a summary line names it ("Selected: Flex Fiber 30GB Monthly —
  ₦4,200 (hidden by the current search …)") because the Buy/Record buttons
  keep acting on the real selection; with zero options the list box is not
  rendered at all — each dialog keeps its own retry / admin-set-price copy.
  A `disabled` prop renders a muted non-interactive stub ("Select agent
  first") for the staff sell dialog's agent-first gate.
- **Agent portal** (`agent-portal-view.tsx`): `AgentBuyDialog` (Wholesale
  purchase) and `AgentSellDialogInline` (Record retail sale) select → picker.
  The products state shapes changed from `{id,label}` strings to structured
  `{id,name,wholesaleNaira}` so rows can show name + badge + detail; FIFO /
  allowed-price-window helper lines below unchanged.
- **Staff console**: `AgentSellDialog` in `vouchers-view.tsx` (Record agent
  retail sale — disabled stub until an agent is chosen, same gate as before)
  and `AgentPurchaseDialog` in `agents-view.tsx` (Wholesale purchase —
  {businessName}). One picker, both surfaces — the §37 "one implementation,
  two surfaces" pattern.
- NOT touched (not named by the directive): `GenerateBatchDialog` product
  select, `RedeemDialog` service select, staff "Record agent sale" agent
  select, agent-sales-report group-by select. Same pattern is available if
  wanted later.

### Verification

```
npx tsc --noEmit                              # clean
npx eslint src/lib/option-search.ts src/components/isp/searchable-picker.tsx
npx eslint src/components/isp/agent-portal-view.tsx
#   1 pre-existing error only (AgentSalesReport set-state-in-effect, HEAD
#   lineage — §33 file-scoped discipline; this round adds 0)
npx eslint src/components/isp/vouchers-view.tsx src/components/isp/agents-view.tsx
#   0 problems (both files were clean at HEAD and stay clean)
bun test scripts/dev/unit/                    # 274 pass / 0 fail
#   (267 + 7 new option-search tests: AND semantics, raw-digits-via-keywords,
#   case-insensitivity, empty/whitespace query, no false positives, optional
#   fields)
bun scripts/dev/probe-agent-kpi-parity.ts     # 289 PASS / 0 FAIL / 9 WARN
#   (unchanged §34 round-3 ground truth — after a dev-server restart per the
#   §36/§37 rate-limit-bucket discipline)
# browser (agent-browser, scripts/dev/ui-verify6.sh + ui-verify6b.sh; all
#   icon-button clicks driven via eval — the CLI's find text engine does not
#   match buttons whose text node follows an svg icon):
#   agent portal wholesale: 7 rows → "gb" filters to 2 (Flex Fiber 30GB
#     Monthly, Weekly Surf 15GB) → row click selects (aria-checked, emerald
#     ring, Buy enabled) → "zzz" honest no-match + "Selected: … (hidden by
#     the current search)" line:
#     download/a39-agent-wholesale-picker-1366.png
#     download/a39-agent-wholesale-search-gb-1366.png
#     download/a39-agent-wholesale-selected-1366.png
#     download/a39-agent-wholesale-nomatch-1366.png
#   agent portal retail: 2 in-stock products (Day Pass 24h ₦500 · 4 in stock,
#     Weekly Surf 15GB ₦2,000 · 101 in stock) → "500" → 1 row → selected
#     state switches the FIFO + max-quantity helper lines, Record sale
#     enabled; 390×844 dialog overflow 0:
#     download/a39-agent-retail-picker-1366.png
#     download/a39-agent-retail-search-500-1366.png
#     download/a39-agent-retail-selected-1366.png
#     download/a39-agent-retail-picker-mobile-390.png
#   staff console (SUPER_ADMIN form login): Agents → Buy stock → same 7→2
#     filter; Voucher Inventory → Record agent sale → disabled "Select agent
#     first" stub → agent chosen → picker 2 rows → "500" → 1 row; overflow 0:
#     download/a39-staff-wholesale-picker-1366.png
#     download/a39-staff-retail-stub-1366.png
#     download/a39-staff-retail-picker-1366.png
#     download/a39-staff-retail-search-500-1366.png
# fixture prep (disclosed): scripts/dev/adhoc/ensure-agent-a39-stock.ts —
#   idempotent; the demo agent already held 105 unsold codes (an earlier
#   probe-era purchase), so it bought nothing; API wrappers are
#   {ok,data:{…}} — the first draft read bare fields and "saw" nothing
# re-verified 2026-11-29 (closure spot-check of the queued directive): all
#   four pickers on disk — agent portal AgentBuyDialog (Wholesale purchase) +
#   AgentSellDialogInline (Record retail sale); staff console
#   AgentPurchaseDialog (agents-view) + AgentSellDialog (vouchers-view) —
#   over the shared optionMatches/SearchableOptionPicker. Gates: tsc clean;
#   eslint option-search.ts, searchable-picker.tsx, vouchers-view.tsx,
#   agents-view.tsx → 0; agent-portal-view.tsx → 0 (the §39-era pre-existing
#   set-state-in-effect error is GONE — resolved in a later round);
#   bun unit 291/291 including the 7 option-search tests. No code change.
```

---

## 40. /hotspot → customer-portal sign-in link (2026-11-27)

Operator directive: "Add portal login link to /hotspot where existing can
click to login or redirected to portal page for login." The captive portal
always MENTIONED the customer portal in prose, but never linked it — an
existing customer landing on /hotspot had to know the /portal URL by heart.

### What changed (`src/components/isp/captive-portal-view.tsx` only)

- One shared anchor style (`portalLinkClass`, sky-700 underline) + four real
  `<a href="/portal">` links replacing prose-only mentions:
  1. **Code tab (default view)** — new LogIn-icon note under the agent-shop
     line: "Already have a Heedfx account? Sign in at the customer portal to
     manage your subscription, wallet and support — this page stays the way
     to get this device online." This is the discoverable exit: every NAS-
     redirected visitor sees the Code tab first, and the copy keeps the
     voucher flow framed as the way to get ONLINE (the portal manages the
     account; it does not connect this device).
  2. **Account tab footer** — "Already registered? Sign in at the customer
     portal — no need to create another account."
  3. **Register result, device NOT linked** — "Sign in at the customer
     portal from any browser…" (the parenthetical "(the /portal page, same
     web address)" is dropped — the link now performs the navigation).
  4. **Register result, device linked** — trailing "Sign in at the customer
     portal." is now the link.
- No server change: /portal already renders `CustomerLoginCard`
  (POST /api/mobile/auth/login, BR-045 cap-eviction disclosure) and an
  existing portal session cookie lands the visitor straight in the portal
  app — both behaviors unchanged. Params (mac/ip/nas/dst) are intentionally
  NOT carried across: the portal manages the account, the device's internet
   access still happens on /hotspot via voucher or online purchase.

### Verification

```
npx tsc --noEmit                                    # clean
npx eslint src/components/isp/captive-portal-view.tsx  # 0 problems (the file
#   was already clean after §38; the §40 links add 0)
# browser (scripts/dev/ui-verify7.sh):
#   /hotspot Code tab: exactly one a[href="/portal"], text "Sign in at the
#     customer portal"; click → URL /portal + customer login card
#     (#portal-email + Sign in) rendered;
#   Account tab footer link present with the same text;
#   overflow 0 at 1366×900 and 390×844; console errors none:
#     download/a40-hotspot-code-link-1366.png
#     download/a40-portal-login-after-click-1366.png
#     download/a40-hotspot-account-link-1366.png
#     download/a40-hotspot-code-link-mobile-390.png
# view-only round: no probe regression possible (KPI 289/0/9 stands)
```



---

## 41. Agent wallet funding instructions — payee details on the agent dashboard (2026-11-27)

Operator directive: "I can see bank account details on agent dashboard.
Review the current codebase and implementation, troubleshoot potential issues,
and continue improving the engineering details adversarially."

### Investigation first

A full sweep found NO bank-account data anywhere — not in the Prisma schema
(`Agent`/`Wallet`/`AgentPayout` carry no bank fields), not in the seed, not in
`SystemSetting`, not in any agent-facing payload (`/api/agents`,
`/api/agents/payouts`, `/api/auth/sessions`, `/api/reports/agent`). So there
was no leak to fix: the finding was a PRODUCT GAP. The agent wallet card said
funding is "recorded by Heedfx staff against bank transfer references" while
nowhere telling the agent WHERE to send the money — the payee details lived
out-of-band in staff chat. Reading confirmed as a feature request: make the
funding destination visible on the agent dashboard.

### What changed

- **`src/lib/funding.ts` (new, pure)** — single source of truth for the four
  FUNDING settings keys (`funding_bank_name`, `funding_account_name`,
  `funding_account_number`, `funding_account_note`), their admin labels, the
  fictional demo defaults, `validateFundingSetting` (the PATCH guard) and
  `fundingConfigured`. Zero imports so the seed and the unit suite share it.
- **`src/app/api/agents/funding-account/route.ts` (new)** — GET,
  `requireUser` (agent + staff sessions; anonymous → 401). Reads the DB
  FRESH with an exact-key projection (`key in [4 keys]`) — never a category
  query (a future FUNDING key cannot join the payload by naming accident) and
  deliberately NOT through `getSetting`'s module cache (see findings).
  Missing rows are lazily created with the FUNDING category + human label;
  `configured` is computed server-side so a half-published account renders an
  honest empty state, not missing fields.
- **`src/app/api/settings/route.ts`** — two adversarial fixes:
  1. `funding_*` keys now pass through `validateFundingSetting`: the account
     number is canonicalised to bare 10 digits (spaces/dashes stripped, NUBAN
     enforced) so what agents copy is always copy-safe; free-text fields are
     length-bounded (80/80/300); empty = unpublish. Unknown `funding_*` keys
     are rejected (no pass-through). Rejected writes audit nothing.
  2. PATCH now calls `invalidateSetting(key)` after every setting update —
     previously the 30s `getSetting` cache served STALE values after an admin
     edit (probe-proven across routes).
- **`src/components/isp/agent-portal-view.tsx`** — new `FundingInstructions`
  card on the dashboard, between the wallet ledger and Devices & sign-in:
  bank / account name / account number (mono + Copy button with toast), the
  operator note, and a footer ("share the bank reference with Heedfx finance
  — staff record the funding against it, duplicate-proof"). Unconfigured →
  "Funding details not published yet" empty state pointing at
  Settings → FUNDING. Wallet empty-state copy now points at the card.
- **`prisma/seed.ts`** — seeds the four FUNDING rows from the shared module
  (fictional demo details, like the rest of the seed).
- **`src/app/layout.tsx` — pre-existing bug found by the browser round**: the
  root layout mounted only the radix/shadcn `Toaster` while 19 console/portal
  components fire `toast.*` from **sonner** — every toast in the app
  (funding confirmations, copy confirmations, session revocations, funding
  records) was a silent no-op. Layout now mounts sonner's `<Toaster
  richColors />`; the radix toaster files stay in place unused.
- Pre-existing lint debt in `agent-portal-view.tsx` (three
  `useEffect(() => { load(); })` sites predating the §37 idiom) normalised to
  the file's own `void Promise.resolve().then(load)` pattern so the file is
  lint-clean.

### Probe findings that changed the design (§38-style adversarial loop)

1. **Per-route module cache duplication**: the first pass read funding values
   through `getSetting` and PATCH invalidated the cache — the probe proved an
   admin edit still served the OLD value for 30s: the settings route's
   `invalidateSetting` cannot reach the funding route's own copy of the
   module-level Map. Funding details are money-adjacent and low-traffic, so
   the endpoint now reads the DB fresh per request; PATCH-time invalidation
   remains for the other `getSetting` consumers.
2. **Lazy rows misfiled**: the first lazy-create path filed the rows under
   category GENERAL with the raw key as label (would have misfiled them in
   the admin Settings view). The endpoint and seed now always create with
   `category: FUNDING` + spec label; the probe repairs any pre-fix rows.
3. **Validator order**: the length bound initially fired before NUBAN
   canonicalisation, so a legitimately spaced `0123 456 789` was rejected.
   Unit-pinned: canonicalise FIRST, then bound on digits.

### Security posture

- Agents CANNOT write any funding field: the only write path is
  PATCH /api/settings under `settings.write` (SUPER_ADMIN-only per rbac.ts),
  audited as `SETTING_UPDATE`. Probe: AGENT PATCH → 403, FINANCE_MANAGER
  PATCH → 403, SUPER_ADMIN allowed; AGENT cannot unpublish either.
- The endpoint is `requireUser`, not public: company payment instructions are
  for authenticated sessions, not a scraping target.
- Values are trimmed server-side; `configured` is decided server-side.

### Verification

```
bun test scripts/dev/unit/funding.test.ts       # 10 pass (validator, specs, configured)
bun test scripts/dev/unit/                      # 284 pass (whole suite, no regressions)
bunx tsc --noEmit                               # clean
npx eslint <7 touched files>                    # 0 problems
bun scripts/dev/verify-agent-funding.ts         # ALL PASS — 33 checks:
#   401 anonymous; agent/staff GET shape (exactly 5 fields, NUBAN digits,
#   configured=true); AGENT+FINANCE PATCH → 403; letters/11-digit/301-char/
#   unknown-key PATCH rejected with zero audit rows; spaced NUBAN stored
#   canonicalised and visible to the agent GET IMMEDIATELY (cache proof);
#   unpublish → configured=false server-side; SETTING_UPDATE audited;
#   FUNDING rows visible + categorised in /api/settings; demo values restored.
# browser: /agent dashboard renders the card (bank/payee/NUBAN + Copy);
#   Copy click → sonner toast "Account number copied to clipboard" (proves
#   the Toaster fix); / console → Settings shows the FUNDING category with
#   the four labelled rows.
```

### Operational note (NOT fiction-safe)

The seeded/demo values are placeholders consistent with the demo dataset.
Before real money moves, a SUPER_ADMIN must set the real payee account in
Settings → FUNDING (audited); agents see the change on their next dashboard
load. Clearing any core field unpublishes the card (honest empty state).

## 42. Funding payee hardening — read-only GET, no demo resurrection, no-store (2026-11-27)

Continuation of §41 under the same operator directive ("review … troubleshoot
potential issues … adversarially"): the feature shipped, this round attacks
its edges. No new product surface — two integrity/transport fixes plus a
probe extension.

### What the bank details on the agent dashboard ARE (scoping note)

They are the COMPANY pay-in account for wallet funding (§41): bank / payee /
NUBAN published deliberately to authenticated staff and agents, because an
agent cannot fund a wallet without knowing the destination. Re-verified this
round: the Agent model and AgentPayout carry no bank fields (payouts settle
out-of-band), the only account-number payload on the agent plane is this
payee card, and the customer session plane cannot reach the endpoint (the
funding route reads the `hfx_session` staff cookie only). So: correct
exposure, no masking needed — the residual risks are integrity (stale or
fictional data) and transport (caching), both closed below.

### What changed

- **`src/app/api/agents/funding-account/route.ts` — strictly read-only GET.**
  §41's revision lazily RE-CREATED a hard-deleted FUNDING row with the
  FICTIONAL demo defaults and served it to every agent as "where to send
  money" — a deleted payee would silently resurrect as a demo NUBAN with no
  admin action and no audit row (`updatedBy: "system"`), and the GET wrote DB
  state. Missing rows now mean "not published": the value reads as empty,
  `configured=false`, and the dashboard shows the honest contact-finance
  empty state. Row creation belongs to the seed (bootstrap) and the verify
  harness (fixture repair) — never to a GET. Out-of-box demo behaviour is
  unchanged (the seed creates all four rows).
- **Same route — `Cache-Control: no-store`.** The payee NUBAN is sensitive
  financial data; neither browsers nor shared proxies may retain it (matches
  the mobile wallet statement export, the codebase's existing no-store
  precedent for financial payloads).
- **`src/lib/api.ts`** — `ok()` gained an optional `headers` argument
  (backwards-compatible) so JSON routes can attach response headers without
  hand-rolling `NextResponse.json`.
- **`scripts/dev/verify-agent-funding.ts`** — probe #9 pins the new
  semantics: hard-delete `funding_bank_name` → agent GET shows
  `configured=false` with an EMPTY bank name (not the demo value); a second
  read still leaves the row absent in the DB (no resurrection, no read-path
  write); DB upsert restores the row and the GET shows the demo payee again.
  Cleanup restores via DB upsert because PATCH /api/settings 404s on a
  missing row — itself a reason GET-side resurrection was the wrong repair
  path.

### Verification

```
bun test scripts/dev/unit/                 # 284 pass (no regressions)
bunx tsc --noEmit                          # clean
npx eslint <3 touched files>               # 0 problems
bun scripts/dev/verify-agent-funding.ts    # ALL PASS — 37 checks (33 §41
#   + 4 new §42 deleted-row checks)
curl (agent session) → cache-control: no-store on the funding payload
```

### Security posture (delta vs §41)

- Read path is now side-effect-free: a GET can no longer create rows, so no
  unaudited `updatedBy: "system"` writes from the agent plane.
- Fictional-demo exposure closed: the only writers of FUNDING rows are the
  seed (bootstrap demo) and the SUPER_ADMIN PATCH path (audited) — a deleted
  payee degrades to "contact finance", never to a fabricated account.
- Transport: no-store on the money-adjacent payload.


---

## 43. Advertising live on the public surfaces — /hotspot banner + the data that finally serves (2026-11-29)

Operator directive: "I can't see advert on the /hotspot or /portal". Two
independent causes, one per surface:

### The gap

- **/hotspot — the CAPTIVE_PORTAL surface had NO consumer at all.** The
  schema has listed `CAPTIVE_PORTAL | CUSTOMER_APP | SMS_FOOTER` since the
  BR-042 Stage-8 closure, and the impression pixel (`/api/ads/[id]`) has been
  public since then, but nothing ever SERVED the captive surface: no endpoint
  and no client component. A walk-in visitor could never see an ad.
- **/portal — wiring complete, data unservable.** The AdSlot, consent toggle,
  pixel-counting and honesty rules all existed (verified §12-era). What
  failed was the data: the only LIVE campaign ("December Gadget Fair") was
  seeded with `startsAt: daysAhead(10)` — outside its own effective window
  FOREVER from the moment of seeding — and its placements carried no
  creativeTitle/creativeBody, so even in-window there was nothing to render.
  (Consent is OFF by default and stays opt-in — that part is by design.)

### What changed

- **`src/lib/ad-serving.ts`**: `pickCaptivePlacement(now)` — CAPTIVE_PORTAL
  picker mirroring `pickSmsFooter`: untargeted BY DESIGN (a walk-in visitor
  carries no customer/account context; documented in-file), every other gate
  enforced server-side (placement ACTIVE · campaign LIVE · advertiser ACTIVE
  · effective window · budget headroom), weighted rotation. Title falls back
  to the placement name; body/image/target pass through
  `publicHttpUrlOrNull()` — the shared strip-to-plain-http guard (512 cap)
  also now applied to the CUSTOMER_APP image URL, so legacy rows predating
  write-time validation can never push `javascript:`/`data:` URLs at a
  browser from either serve path.
- **NEW `GET /api/ads/captive`** — public serve endpoint: rate-limited
  20/min/IP (generous for NAT'd walk-ins), never counts an impression itself
  (the client fetches `/api/ads/[id]`, which rate-limits per IP+placement),
  returns creative + impression/click URLs or an honest
  `{ ad: null, reason: "NO_CAMPAIGN" }`.
- **`captive-portal-view.tsx`**: `CaptiveAdBanner` — a Sponsored strip between
  the device-status card and the voucher card, visible on all three tabs.
  Honesty rules carried from the /portal AdSlot: renders NOTHING unless the
  endpoint returns a servable creative, the impression pixel is fetched once
  per shown placement (ad-blocked viewers never bill), clicks go through the
  platform redirect tracker (`rel="noopener noreferrer sponsored"`), and a
  serving outage degrades to silence — never a broken portal.
- **`prisma/seed.ts`** — camp1 now `startsAt: daysAgo(1), endsAt: daysAhead(28)`
  and both placements carry creative titles/bodies, so a FRESH install serves
  immediately. `targetUrl`/`creativeImageUrl` stay null honestly — invented
  URLs would 404. CPM stays unset → derived spend 0 → budget never blocks the
  demo. camp2 remains PENDING_APPROVAL (the approval-gate demo story).
- **NEW `scripts/dev/adhoc/ensure-live-ads-a43.ts`** — idempotent fixture for
  databases seeded BEFORE this fix: aligns the campaign window + creatives
  (create-if-missing), and ensures a portal verify user
  (`ads-verify@heedfx.ng` / demo123, contactVerified) on an ACTIVE seeded
  account with NO existing portal user (customerAccountId is UNIQUE on
  CustomerPortalUser — never touch an existing user's credentials) with
  `adConsent=true`, so `/api/ads/serve` can be probed end-to-end.
- **6 new unit tests** pin `publicHttpUrlOrNull` (scheme strip, protocol-
  relative strip, trim, null/blank, 512 truncation).
- NB (tooling): bun's relative resolver currently answers "Cannot find
  module" for NEW files under scripts/dev/adhoc importing
  `../../src/lib/db` (older siblings keep resolving off a warm cache); the
  a43 fixture uses the `@/lib/db` tsconfig alias instead (NB comment in-file).

### Verification

```
npx tsc --noEmit                              # clean
npx eslint src/lib/ad-serving.ts src/app/api/ads/captive/route.ts \
  src/components/isp/captive-portal-view.tsx prisma/seed.ts \
  scripts/dev/adhoc/ensure-live-ads-a43.ts scripts/dev/unit/advertising.test.ts
#   0 problems
bun test scripts/dev/unit/                    # 297 pass / 0 fail (291 + 6)
# wire (fresh dev server):
#   GET /api/ads/captive → 200, rotates between the servable placements
#     ("December Gadget Fair" fixture + a pre-existing test placement);
#   GET /api/ads/serve anonymous → 401; with the fixture portal session →
#     200 CUSTOMER_APP tile ("TechWave Gadget Fair");
#   GET /api/ads/<id> → 200 image/gif 42B; click → 302 to the target;
#   burst 25 → 16×200 then 9×429 (the 20/min bucket, honest 429s).
# browser (scripts/dev/ui-verify8.sh):
#   /hotspot: exactly 1 "Sponsored" badge, banner title rendered, overflow 0
#     at 1366×900 — download/a43-hotspot-banner-1366.png
#   /portal: fixture login (ads-verify@heedfx.ng) → home renders the AdSlot
#     tile with "TechWave Gadget Fair" + Turn off control, overflow 0 —
#     download/a43-portal-adslot-1366.png, a43-portal-adslot-scrolled-1366.png
# trap disclosed: the first "restart" silently failed (EADDRINUSE — a §42-era
#   server still held :3000 and answered the readiness poll, so the browser
#   round hit the OLD bundle and showed no banner); killed the stale PIDs and
#   re-booted fresh before the passing round above.
```

### Security posture delta

- New public surface (serve endpoint) exposes ONLY creative text/URLs — no
  counters, no advertiser identity, no PII; untargeted by design (no viewer
  context exists to target against); every gate still server-side.
- `publicHttpUrlOrNull` now guards BOTH serve paths (captive + CUSTOMER_APP
  image URL), closing the legacy-row poisoned-creative hole end-to-end.
- Billing honesty unchanged: no impression is ever counted by a serve
  endpoint; pixels only count when a banner is actually shown.

---

## 44. GitHub repo "ISP" — plugin cannot create repos; push fully prepared (2026-11-29)

Operator directive: "create repository call ISP for this project and push the
code to it".

### What happened

- The GitHub plugin's authorization does NOT include repository creation:
  `POST /user/repos` → 403 "Resource not accessible by integration" — a token
  grant limitation, not an account/network fault; reconnecting cannot fix it.
  Per the failure guidance this was NOT retried.
- Verified no existing target: `user:olanrewaju111 ISP in:name` search → 0
  results; direct probe `GET /repos/olanrewaju111/ISP` → 404. The account is
  `olanrewaju111` (Saheed).
- No git CLI path either: no credential helper, no `~/.git-credentials`, no
  token env vars — and reading/using hidden credentials is out of bounds
  anyway. The plugin (server-side auth) is the only sanctioned write path.

### What is ready (once the repo exists)

- **`README.md`** written at the project root: layout table, dev + Docker run
  instructions, demo logins, and the repo-hygiene disclosure below.
- **`scripts/dev/build-isp-push-manifest.py`** builds the complete push
  payload under `scripts/dev/isp-push/`: `manifest.json`, `excluded.json`
  (every deliberate exclusion WITH reason), and 11 `batches/bNN.json` files
  (≤ 40 files / ≤ 800 KB each) for the contents-API push.
- **Manifest audited (second pass caught a real leak):** the builder walks
  the FILESYSTEM, not git — the first run had the gitignored local **`.env`**
  (live secrets) in the include list. Fixed and re-audited:
  - hard exclusion of `.env` / `.env.*` ("REAL env file — never pushed");
  - `skills/`, `scripts/dev/isp-push/` (own output), `__pycache__`/`.pyc`
    excluded — sandbox tooling is not project code;
  - final: **437 files / 3.67 MB / 11 batches**; excluded 1054 (`.freeradius-lab/`
    vendored distro payload, `download/` artifacts, `tool-results/`,
    `upload/` input PDFs, `.zscripts/`, binaries, junk);
  - included secrets-adjacent files re-checked: `check-radius-secret.ts`,
    `rotate-radius-secret.sh`, `pppoe-secret.ts`, `session-token.ts`,
    `[id]/credentials/route.ts` — all code, no materialized secrets; the
    committed LAB REST secret in `infra/freeradius/etc/sites-enabled/heedfx`
    is the documented dev/lab credential (compose overwrites it at boot,
    rotate script provided) — disclosed in the README hygiene section.
- Binary limitation disclosed: the contents API path carries text only, so
  `public/` images, fonts, `db/custom.db` and the .deb payloads are absent
  from the manifest (listed in `excluded.json` with reasons).

### Next step (operator)

Create the empty repo **`ISP`** on github.com (Private recommended, NO
auto-init README — the push writes one), then say the word: the 11 batches
push in order onto `main` and the repo is verified with a final
`get_file_contents` spot check + RUNBOOK §44 closure note.

### §43 re-fix (2026-11-29, same directive, second pass) — creative-less placements no longer serve

Live re-verification with a real browser surfaced TWO further reasons the
operator still saw "no advert", on top of §43's original causes:

- **/hotspot — a creative-less test placement polluted the rotation.** The
  operator had created placements from the Advertising console during
  testing, one of which ("Captive banner Nov") carried NEITHER
  creativeTitle NOR creativeBody. `pickCaptivePlacement`'s title fallback
  (`?? placement.name`) made that row serve as a bare internal label —
  1-in-3 draws rendered "Sponsored / Captive banner Nov" with no ad copy,
  which reads to a walk-in as "this is not an advert". The CREATE_PLACEMENT
  API legitimately allows empty creatives (sanitize → null), so the gap was
  in serving, not in the console.
- **/portal — the demo login account had consent OFF.** The portal login the
  operator uses (`demo.customer@heedfx.test`) maps to account HFX-A-0001
  with `adConsent=0`, so the AdSlot rendered the honest opt-in strip
  ("Sponsored content is off for this account"), never an advert. That part
  is BR-042 working as designed — the fix was to run the REAL consent flow,
  not to bypass it.

### What changed (this pass)

- **`src/lib/advertising.ts`** — NEW pure helper `hasCreativeText(title,
  body)`: a placement is servable only when at least one creative text field
  survives sanitisation (markup-only/control-char-only fields collapse to
  null and do NOT count).
- **`src/lib/ad-serving.ts`** — `pickCaptivePlacement` candidate filter now
  drops rows with no creative text (same honesty rule as `pickSmsFooter`'s
  null-text bail-out). A creative-less placement re-serves automatically the
  moment the operator fills its creative title/body in the console — no
  status juggling.
- **`src/app/api/ads/serve/route.ts`** — the CUSTOMER_APP candidate filter
  applies the same gate, so the /portal tile can never render a bare
  internal label either.
- **3 new unit tests** pin the gate (no-creative → false; title-only /
  body-only / padded → true; control/markup-only → false). The
  `"<b></b>"` expectation was corrected during authoring: markup stripping
  leaves letters ("bb"), which IS surviving text — the sanitiser's contract
  is XSS-safety, not copywriting judgement.
- **Demo consent** flipped ON for HFX-A-0001 via the real API flow (POST
  /api/mobile/auth/login → PATCH /api/mobile/ad-consent `{adConsent:true}`,
  which stamps `adConsentAt` and audits) — no raw DB write. The "Turn on"
  button on the AdSlot strip remains the operator-facing path.

### Verification (this pass)

```
npx tsc --noEmit                              # clean
npx eslint src/lib/ad-serving.ts src/lib/advertising.ts \
  src/app/api/ads/serve/route.ts scripts/dev/unit/advertising.test.ts
#   0 errors, 1 pre-existing warning (unused no-control-regex disable at
#   advertising.ts:185 — HEAD debt on untouched lines, attributed, not new)
bun test scripts/dev/unit/                    # 300 pass / 0 fail (297 + 3)
# wire: /api/ads/serve as demo.customer → CONSENT_REQUIRED → PATCH consent →
#   200 tile "TechWave Gadget Fair" (adConsentAt stamped 2026-11-29T05:40:55Z)
# browser: /hotspot 6 reloads → EVERY draw carries real ad copy ("December
#   Gadget Fair…" or "Go live / cloud 9"); the bare "Captive banner Nov"
#   label never recurs. /portal login as demo.customer@heedfx.test → home
#   renders the emerald Sponsored tile with the TechWave creative + Turn off.
```

---

### §44 push executed (2026-11-29) — olanrewaju111/ISP is live

The operator created the empty repo `olanrewaju111/ISP` on GitHub and sent
the standard first-push commands (`git remote add origin …/ISP.git`,
`git branch -M main`, `git push -u origin main`). The sandbox still has no
git credentials (no helper / credentials file / token env), so the plugin's
contents API remains the sanctioned write path — the three commands map onto
it as: seed `main` with the initial commit (the Contents API creates the
branch on an empty repo), then push the prepared batches onto `main` (the
API equivalent of the push onto an empty remote).

- **Payload regenerated for this push** (`build-isp-push-manifest.py` after
  the §43 re-fix so batches carry the final RUNBOOK + fix):
  **438 files / ≈3.68 MB / 11 batches** (≤ 40 files / ≤ 800 KB each);
  batch freshness verified 438/438 against disk before pushing.
- **Manifest change:** `.env.example` is now INCLUDED — the previous run
  excluded it under the real-env label, a mislabel: the file is the
  placeholder-only template (every value `<generate: …>` or empty, re-verified
  before inclusion). `.env` stays hard-excluded (1055 exclusions now list it
  alone with that reason).
- **Push shape:** commit 1 = `README.md` (branch-creating seed; README is
  removed from its batch payload so the seed is the only write of it),
  commits 2–12 = batches b01–b11 in manifest order onto `main`.
- **Post-push verification:** `get_file_contents` spot checks — README
  renders, `docs/RUNBOOK.md` tail carries the §43 re-fix + this §44 note,
  `src/lib/advertising.ts` carries `hasCreativeText`, `package.json` matches
  disk, `.env` / `db/custom.db` / `scripts/dev/isp-push/` ABSENT — plus
  per-directory file counts reconciled against the manifest.
- **Hygiene (unchanged, restated):** `.env` never leaves the machine;
  `db/custom.db` (live dev data) and all binaries stay out of the API push
  (contents path is text-only); the lab REST secret in
  `infra/freeradius/etc/sites-enabled/heedfx` remains the documented dev/lab
  credential, disclosed in the README hygiene section.

---

### §45 approval-flow completion (2026-11-29) — "Can't approve Advertiser, placement, campaign"

The operator reported approval actions failing across all three advertising
entities. Diagnosis on the live API + DB pinned THREE distinct root causes,
one per entity; all three are now fixed and the review process is completed
end-to-end (advertiser → campaign → placement), not just unblocked.

#### Root causes (all three reproduced against the live server before fixing)

1. **Advertiser — no console affordance at all.** `UPDATE_ADVERTISER` existed
   server-side, but the view rendered NO status control: "Lagos Eats
   Delivery" and "Zobo" sat in PROSPECT forever, so campaigns could never be
   created for them (CREATE_CAMPAIGN requires an ACTIVE advertiser). The API
   also accepted any status jump (PROSPECT → TERMINATED returned 200) and
   could not edit name/contact/notes.
2. **Campaign — four-eyes deadlock with zero guidance.** The BR-042 four-eyes
   rule is correct, but the only advertising.write holders are SUPER_ADMIN
   (Adebayo) and MARKETING_MANAGER (Amaka). Every campaign the operator
   created as Adebayo was un-approvable BY HIM, the UI still showed the
   Approve button, and the 409 `SELF_APPROVAL_FORBIDDEN` arrived only after
   the click — no hint that a second reviewer exists or who it is.
3. **Placement — there was no approval stage to fail.** CREATE_PLACEMENT
   landed rows straight in ACTIVE: creative copy went live on the public
   captive portal with zero review (reproduced: 201 → status ACTIVE), there
   was no way to fix a typo'd creative (no update action), and no creator
   tracking, so four-eyes was impossible for placements by construction.

#### Changes

- **`src/lib/advertising.ts`** — `ADVERTISER_TRANSITIONS`
  (PROSPECT→ACTIVE/TERMINATED, ACTIVE→PAUSED/TERMINATED, PAUSED→ACTIVE/
  TERMINATED, TERMINATED terminal) + `isLegalAdvertiserTransition`;
  `PLACEMENT_STATUSES` (PENDING_APPROVAL | ACTIVE | PAUSED | REJECTED) +
  `PLACEMENT_TRANSITIONS` + `isLegalPlacementTransition`;
  `isApprovalGradePlacementTransition(from,to)` = ONLY PENDING→ACTIVE (resume
  of an already-approved placement is a management action, not a re-approval);
  `PLACEMENT_EDITABLE_CAMPAIGN_STATUSES` (PENDING_APPROVAL/APPROVED/PAUSED —
  LIVE campaigns freeze placement content; pause first);
  `campaignContentBlockers()` — refuses campaign approval with no creative
  placement (it would serve nothing — honesty-gate coherence).
- **`prisma/schema.prisma`** (+ `prisma db push`) — reviewer stamps:
  `AdvertisingCampaign.approvedBy/approvedAt`,
  `AdvertisementPlacement.createdBy (default "system")/approvedBy/approvedAt`;
  placement default status is now PENDING_APPROVAL. Legacy rows keep their
  stored status and read as "system" (same exemption as campaigns).
- **`src/app/api/advertising/route.ts`** — CREATE_ADVERTISER forces PROSPECT
  (activation is the separate audited step); UPDATE_ADVERTISER walks the
  transition machine + edits name/contactEmail/notes; CREATE_PLACEMENT stamps
  `createdBy` and rejects explicit non-PENDING statuses; SET_PLACEMENT_STATUS
  = legal transitions + four-eyes on PENDING→ACTIVE + creative-text
  precondition + approvedBy/At stamps; NEW UPDATE_PLACEMENT (content/weight/
  name edits; URL re-guarded; any content change resets an approved placement
  to PENDING_APPROVAL; frozen on LIVE campaigns); SET_STATUS campaigns:
  APPROVED requires content readiness + stamps approvedBy/At; REJECTED
  accepts `reviewNote` into notes; GET returns the new fields (incl.
  placement targetUrl/weight for the edit dialog).
- **`src/components/isp/advertising-view.tsx`** — advertiser cards gained
  Activate / Pause / Reactivate / Terminate (confirm-guarded); campaign
  Approve + Go live are hidden for the creator with an amber "your
  submission — a second reviewer (e.g. MARKETING_MANAGER) must approve this
  step" hint (Reject stays allowed — not approval-grade); placements render
  as a review list (status chip + creative preview or the amber "no creative
  text — cannot be approved" warning) with Approve/Reject (four-eyes aware,
  "your creative — …" note for the author), Pause/Resume, and Edit (dialog
  reuses AdCreateDialog in edit-placement mode, sends only changed fields so
  weight-only tweaks don't invalidate approvals); "approved by <id> · <date>"
  shown once stamped.
- **`scripts/dev/unit/advertising.test.ts`** — +9 tests (advertiser/placement
  transition machines, approval-grade classification, content blockers,
  editable-window membership). One expectation fixed during authoring:
  `"<></>"` strips to `"/"` which survives by sanitiser contract (XSS-safety,
  not copy judgement) — control-chars input used instead.

#### Verification

```
prisma db push                                # new nullable columns + default
npx tsc --noEmit                              # clean
npx eslint <4 changed files>                  # 0 errors; same single pre-existing
#   warning (unused no-control-regex disable, HEAD debt, line shift only)
bun test scripts/dev/unit/                    # 309 pass / 0 fail (300 + 9)
scripts/dev/adhoc/verify-approval-flow.py     # 22/22 live-API checks:
#   creation-time status refused · illegal advertiser jumps refused · name/
#   email edits · activation · campaign PENDING + no-creative approval block ·
#   409 self-approval (campaign AND placement) · placement approval with/without
#   creative · second-reviewer approve → go live · approvedBy stamps = reviewer
#   · pause/resume not approval-grade · ACTIVE→ACTIVE refused · content edit
#   resets to PENDING_APPROVAL (reReview=true) · re-approval after edit ·
#   content edit FROZEN on LIVE campaign · Toronto go-live by Amaka (deadlock broken)
# browser (agent-browser, 1366px):
#   S1 creator view  — Approve/Go-live replaced by the amber second-reviewer
#                      hint; placement shows "your creative — …"; Activate on
#                      PROSPECT cards (download/approval-s1-creator-view.png)
#   S2 reviewer view — Approve/Reject on placement + campaign as Amaka
#                      (download/approval-s2-reviewer-view.png)
#   S3 after chain   — placement ACTIVE + campaign LIVE + "approved by
#                      cmwjwn9bj… · 29 Nov 2026" stamp + "Campaign live" toast
#                      (download/approval-s3-approved-live.png)
```

#### Process notes / operator guidance

- **The second reviewer already exists in this deployment:** Amaka Eze
  (MARKETING_MANAGER) holds `advertising.read` + `advertising.write`. The
  four-eyes deadlock was never a system impossibility — the console now says
  so at the exact point of confusion, and the login gate's demo-account
  buttons make switching trivial.
- **Operator's stuck items resolved:** "Toronto" (created by Adebayo) was
  go-lived by Amaka during verification and is now LIVE. "Zobo" and
  "Lagos Eats Delivery" remain PROSPECT by choice — Activate is now one
  click on the advertiser card.
- **Legacy placements** (created before this change) keep status ACTIVE with
  `createdBy = "system"` — still gated by every serving honesty check
  (creative text, window, budget, advertiser/campaign status), so a
  creative-less legacy row still cannot render.
- **dev-server note:** after `prisma db push` + `prisma generate`, the running
  `next dev` server must be RESTARTED — it holds the pre-push Prisma client
  in memory and 500s on the new columns (observed: CREATE_PLACEMENT 500
  until restart).
- QA rows created during verification were removed from the DB afterwards;
  audit-log lines remain (append-only by design).

---

### §46 Caddy edge removed from the Docker stack + migrate-gate repair (2026-12-01) — "Remove caddy"

Operator directive. The unified compose no longer ships an edge reverse
proxy: the app is the direct HTTP entrypoint on `${HFX_APP_PORT:-3000}` and
TLS termination becomes an external concern (reverse proxy or cloud LB in
front of the app).

#### What changed

- **`docker-compose.yml`** — `caddy` service deleted (the only consumer of
  port 80), named volumes `caddydata`/`caddyconfig` deleted, header service
  list updated with the direct-entrypoint note. Boot chain untouched:
  postgres → redis → migrate → app → freeradius (+ adminer
  `--profile tools`).
- **`infra/production/Caddyfile` deleted** — it existed only to be mounted
  by the `caddy` service.
- **`scripts/dev/validate-production-stack.py`** — three edge checks removed
  (caddy service-set membership + Caddyfile mount/depends, HTTP-only port
  binding, Caddyfile content); expected named volumes are now
  `pgdata`/`redisdata`; the migration gate now counts CREATE TABLE across
  the WHOLE chain (it previously read only the newest file, which would
  have broken with the new second migration) and a NEW check pins §45
  parity (approvedBy/approvedAt on both tables, placement PENDING_APPROVAL
  default, createdBy 'system' twice). Board: **38 checks**.
- **Latent repair 1 — the validator has been broken since the Paystack
  strip:** its `providers` list still demanded `PAYSTACK_SECRET_KEY`, so the
  unified env-coverage check FAILED (the app env had stopped declaring it)
  and the cross-stack consistency check CRASHED
  (`KeyError: 'PAYSTACK_SECRET_KEY'`) — every validator run since the
  adapter strip died at section C. Provider list + the inert
  `PAYSTACK_BASE_URL` allowlist entries removed (src has zero Paystack env
  reads; Flutterwave is the sole processor).
- **Latent repair 2 — the Docker migration path was pre-§45.** The
  staleness gate proved `prisma/schema.postgres.prisma` stale vs canonical:
  the §45 approval round changed `schema.prisma` (reviewer stamps +
  placement PENDING_APPROVAL default) but never regenerated the Postgres
  variant, so a Docker build generated a client whose columns the
  `migrate deploy` schema lacked — approval actions would 500 AND the
  ACTIVE placement default would silently resurrect the approval-gate
  bypass on Postgres. Fixed: `schema.postgres.prisma` regenerated (builder
  proven deterministic — two runs byte-identical; `prisma validate` OK;
  delta vs the committed variant is exactly the §45 columns) plus a NEW
  incremental migration **`prisma/migrations/20261129000000_ad_approval_stamps`**
  (the committed init migration predates §45: no approvedBy/approvedAt, no
  placement createdBy, status default ACTIVE; SQL generated via
  `prisma migrate diff --from-schema-datamodel … --to-schema-datamodel …
  --script`). Rewriting the init migration was rejected on purpose: hosts
  that already applied it would drift; an additive migration serves fresh
  AND existing deployments.
- **Docs** — README (infra row, Docker-stack section + TLS note),
  `infra/production/README.md` (title, intro, file table, stack rationale,
  bring-up, port-override list), `.env.example` (`HFX_HTTP_PORT` dropped —
  no consumer left), `build-readiness-doc.js` (S3 row reworded: TLS
  termination is now an external reverse proxy / cloud LB), websocket
  example comments ("fronting reverse proxy"), and the two stale
  "Paystack" provider-list mentions in the READMEs. §15's shipped-caddy
  description above is history and stays as written.

#### Verification

```
python3 scripts/dev/validate-production-stack.py   # 38 PASS / 0 FAIL (exit 0)
bun scripts/dev/build-postgres-schema.ts --check   # variant up to date
DATABASE_URL=… bunx prisma validate --schema prisma/schema.postgres.prisma
#   "The schema at prisma/schema.postgres.prisma is valid"
yaml.safe_load(docker-compose.yml)
#   services = adminer/app/freeradius/migrate/postgres/redis; volumes = pgdata/redisdata
rg -i "caddy|Caddyfile"                            # zero outside §15 journal history
```

#### Operator migration (existing hosts)

```bash
git pull && docker compose up -d --remove-orphans   # recreates without caddy;
#   --remove-orphans retires the old heedfx-caddy-1 container
docker volume rm heedfx_caddydata heedfx_caddyconfig   # optional cleanup of the
#   abandoned edge store — NEVER `compose down -v` blindly (pgdata lives there)
```

Reach the platform on `http://<host>:${HFX_APP_PORT:-3000}` (default 3000);
put TLS in front before exposing it beyond a private network.

---

### §47 Full CRUD on the advertising entities (2026-12-01) — "I can't edit, update and delete advertiser, campaign and placement"

Operator report. §45 shipped the approval machinery but left the CRUD surface
half-built: the console never called UPDATE_CAMPAIGN, advertisers had no edit
dialog at all, and NO delete existed for any of the three entities (API or
UI). This round completes create/read/update/delete for advertiser, campaign
and placement, with the same state-machine + four-eyes + audit discipline as
§45.

#### What shipped

- **API deletes** (`DELETE_ADVERTISER` / `DELETE_CAMPAIGN` /
  `DELETE_PLACEMENT`) — hard delete behind referential guards, every refusal
  naming the exact dependency:
  - advertiser: blocked while campaigns remain (`advertiser still has N
    campaign(s)` — delete them first);
  - campaign: blocked while LIVE (`pause it first`) or while placements
    remain;
  - placement: blocked while its campaign is LIVE and **blocked forever once
    it carries serving history** — FR-ADV-004 billing derives spend from the
    impression/click counters (`derivedSpendKobo`), so deleting a served
    placement would corrupt the billing trail; pause/reject is the offered
    path. All three audit `*_DELETE` with a full `before` payload.
- **Campaign edit un-dead-ended** — UPDATE_CAMPAIGN previously refused
  PAUSED campaigns, so "pause it first" was a lie (the paused state was also
  uneditable). PAUSED is now editable (`CAMPAIGN_EDITABLE_STATUSES`); LIVE
  and ENDED stay closed. Also: `budgetNaira: null` now CLEARS the cap
  (uncapped) — `Number(null)` is 0, and the old path would have silently
  booked a zero budget that exhausts instantly.
- **Four-eyes re-review on campaign edits** (`campaignEditReset`) — a
  material change (name, budget, window, pricing, targeting) to an APPROVED
  or PAUSED campaign resets it to PENDING_APPROVAL, exactly like §45's
  placement content rule: an approver always reviews what WILL serve, not
  what served yesterday. Serving stops immediately (serving requires LIVE).
  PENDING/REJECTED campaigns have no approval to invalidate and don't reset.
- **Console UI** — advertiser cards gained **Edit** (dialog: name, contact
  email, internal notes) and **Delete**; campaign cards gained **Edit**
  (prefilled dialog: name/budget/window/pricing/targeting, with the amber
  re-review note) and **Delete**; placement rows gained **Delete** beside
  Edit. One shared confirm dialog carries the dependency context ("N
  campaign(s) attached — the delete will be refused") and the API re-checks
  at execution time, so a stale confirm can never orphan anything. Edit
  dialogs send only CHANGED fields — a no-op save cannot trigger a re-review.
- **Unit tests** — 5 new tests (editability sets, re-review matrix, all
  three delete-guard blockers). Board: **628 pass / 0 fail**.
- **Live probe** — `scripts/dev/adhoc/verify-ad-crud.py`: **26 PASS / 0
  FAIL** against the dev server (advertiser edit reflected on GET; delete
  refused with 1 campaign; APPROVED edit → re-review reset + re-approval;
  budget clear → uncapped; LIVE edit/delete refusals; PAUSED editability;
  serving-history refusal on the REAL TechWave placement — 48,230 impr /
  1,290 clicks; cleanup chain placement→campaign→advertiser with a 404 on
  double-delete; dependency refusal on real TechWave Media).

#### Verification

```
npx tsc --noEmit                              # clean
npx eslint <4 changed files>                  # 0 errors (3 pre-existing warnings, HEAD debt)
bun test scripts/dev/unit/                    # 628 pass / 0 fail (623 + 5)
python3 scripts/dev/adhoc/verify-ad-crud.py   # 26 PASS / 0 FAIL (dev server)
browser (agent-browser): sign-in → Advertising → golden path on a throwaway
  row: create via dialog → Edit (prefilled) → "Advertiser updated" →
  Delete → confirm → "Advertiser deleted"; zero page errors. The first
  probe run crashed before cleanup and left one QA advertiser orphan —
  removed through the new delete path itself (200), DB re-checked clean.
```

## 45. Lost-voucher recovery and revocable hotspot credentials (2026-12-19)

The original printed voucher remains immutable and is never disclosed by a
recovery endpoint. Recovery is available only when the voucher-created active
subscription belongs to a HOTSPOT service under a customer account with a
verified customer-portal email. Anonymous shared walk-in subscriptions cannot
be recovered until the customer claims the device through the existing
`/api/hotspot/register` flow and verifies the account contact.

### Flow

1. The captive portal's **Recover access securely** link carries the current
   RouterOS MAC/NAS/CHAP context to `/hotspot/recover`.
2. The customer enters the verified account email and the active subscription
   reference shown in the customer portal.
3. `POST /api/hotspot/recovery/request` returns the same public response for
   eligible and ineligible references. An eligible account receives a
   10-minute, six-digit OTP through the configured Commtunnel delivery path.
   The OTP is HMAC-digested with `HFX_HOTSPOT_RECOVERY_PEPPER`; five failed
   guesses exhaust the challenge. An unconsumed, unexpired challenge is not replaced by another public request; this prevents an attacker with a subscription reference from invalidating a code already delivered. A new code can be requested after the challenge expires, is consumed, or exhausts its five attempts.
4. `POST /api/hotspot/recovery/verify` verifies contact ownership, the active
   subscription, the original device MAC and the registered NAS. It consumes
   the challenge atomically, revokes prior credentials for that subscription,
   and issues a new random `HFXD-…` RADIUS identity.
5. The raw credential is kept in an HttpOnly, Secure-in-production,
   SameSite=Lax cookie. The database stores a SHA-256 verifier and an
   AES-256-GCM encrypted secret; the encryption key is not stored in the DB.
   The encrypted form is needed because FreeRADIUS CHAP must receive the
   original secret for local challenge-response verification.
   The MAC binding is an additional constraint, not cryptographic hardware
   attestation: client MACs can be spoofed. The cookie is the bearer proof,
   TLS is mandatory in production, and FreeRADIUS must receive the NAS-observed
   Calling-Station-Id and the exact registered NAS identity.
6. `POST /api/hotspot/mikrotik/reconnect` validates the cookie, device, NAS,
   subscription and challenge, then returns only the one-time RouterOS CHAP
   response. The raw reconnect secret is not returned to JavaScript.
7. FreeRADIUS authorizes `HFXD-…` only while the credential is unrevoked,
   unexpired, bound to the presented Calling-Station-Id and exact NAS, and its
   parent subscription/service/customer remain active. PAP is verified against
   the digest; CHAP uses the decrypted secret. Accounting usernames resolve
   back to the original subscription, so usage and FUP remain continuous.

### NAS and public-status enforcement

- A hotspot service is bound to the registered NAS that serves its first
  voucher redemption. Reconnect and RADIUS authorization require that exact
  NAS binding; the MikroTik `NAS-Identifier` must match the platform's
  `NASDevice.code`. Do not use an arbitrary client-supplied NAS name.
- Accounting accepts only pre-registered NAS identifiers. Unknown accounting
  senders are rejected; accounting packets never auto-create NAS records or
  change an administratively OFFLINE/MAINTENANCE NAS back to ONLINE.
- The unauthenticated captive-portal status probe returns only an online
  boolean. It matches the NAS-provided client IP + MAC + NAS code/IP to a fresh
  RADIUS session; it does not compare a private HotSpot framed IP with the
  portal server public Starlink/NAT source IP. The liveness query selects only
  active/renewal-grace entitlement fields rather than loading full subscription
  rows, and every response path (including rate-limit and internal errors) is
  marked `Cache-Control: no-store, private`. A session timestamp may be at most
  two minutes ahead of the application clock; older-than-15-minute or
  implausibly future-dated accounting updates are treated as offline. Keep NAS,
  RADIUS and application clocks synchronized (NTP). MAC/IP query values never
  authorize plan or balance disclosure.
- The private `/api/hotspot/account` projection requires the HttpOnly
  `mwc_hotspot_reconnect` bearer cookie, its stored digest, unexpired and
  unrevoked credential, exact device MAC/service/NAS binding, active customer
  account, and a RADIUS Accounting session for the same subscription/service/NAS.
  Voucher connect reuses or issues the cookie before the NAS login, but the
  account endpoint discloses no plan/history until Accounting-Start proves a
  successful NAS authentication; while waiting it returns only a pending flag.
  The optional MAC/NAS query selectors can narrow the request but never grant
  access; omitting them supports direct `/hotspot` bookmarks without weakening
  the cookie and accounting-session checks. Recovery rotates the credential. The credential secret is encrypted at rest
  and is never returned in JSON, URLs, logs or browser JavaScript. `history=1`
  is opt-in and performs the bounded 14-day accounting rollup only when the
  customer expands history. Do not restore public MAC/IP-only balance/history disclosure.
- Authenticated RADIUS REST traffic is budgeted at 6,000 authorize requests and
  12,000 accounting events per minute per application process. Invalid shared
  secrets have separate per-source and global failure gates. These counters
  are currently in-memory; before horizontally scaling the app, move the
  authenticated RADIUS budgets to a shared Redis-backed limiter so each
  replica enforces one aggregate limit.
8. `POST /api/hotspot/reconnect/revoke` requires proof of the cookie secret,
   revokes the credential, clears the cookie and attempts a live
   Disconnect-Request for active sessions. Missing CoA/RouterOS adapter
   configuration is recorded as a failed/pending enforcement—not reported as
   a successful disconnect.

### Required secrets

Generate independent per-environment keys; do not reuse the RADIUS shared
secret:

```sh
openssl rand -hex 32       # HFX_HOTSPOT_RECOVERY_PEPPER
openssl rand -base64 32    # HFX_HOTSPOT_CREDENTIAL_KEY
```

Both are required by the production Compose app service. Losing or rotating
`HFX_HOTSPOT_CREDENTIAL_KEY` makes existing encrypted reconnect secrets
unusable; affected customers must recover again. Keep both values in the
deployment secret manager and never commit them.

### Verification

```sh
bun test scripts/dev/unit/hotspot-credentials.test.ts
# Full local integration journey (requires seeded agent/NAS, dev OTP echo,
# HFX_HOTSPOT_RECOVERY_PEPPER, HFX_HOTSPOT_CREDENTIAL_KEY and RADIUS_REST_SECRET):
bun scripts/dev/verify-register-to-portal.ts
```

The integration journey exercises OTP digest storage, concurrent OTP replay,
credential issuance, RouterOS hand-back, RADIUS PAP, cross-device rejection,
accounting Start/Interim/Stop, credential rotation and revocation. It is a
local integration script; it does not substitute for a physical MikroTik /
FreeRADIUS staging run with real clients. Do not approve production until the
live NAS CHAP path, Calling-Station-Id, Disconnect-ACK and subscriber balances
are confirmed on staging.

## Payment initiation reconciliation worker

Both Compose stacks include a private payment-reconcile worker. It polls the app every five minutes with a batch limit of 10. It considers real Flutterwave and OPay payments stale after two minutes in INITIATED or ten minutes in PENDING.

The worker calls each provider's server-to-server status API using the immutable local payment reference. It never trusts a browser redirect and never creates a second checkout. A provider-confirmed success goes through the existing atomic settlement engine, including captured amount, currency and provider-reference checks. Explicit provider terminal failures can move the payment to FAILED. Pending, not-found, unknown and provider-error responses do not fail or expire a payment.

Provider initiation errors are also classified conservatively: local preflight/configuration failures and explicit provider 4xx rejections may mark a payment FAILED; transport timeouts, 5xx responses, malformed provider replies and unknown exceptions leave it INITIATED and emit PAYMENT_INITIATION_OUTCOME_UNKNOWN for reconciliation. Staff and mobile funding clients must reuse their same idempotency key after an ambiguous response. A new key represents a new funding intent.

Each payment has a compare-and-swap lease/cooldown stored in SystemSetting. This prevents concurrent app replicas from polling the same payment at once; a crashed worker's lease expires automatically. A five-minute cooldown bounds repeated provider calls. A successful provider response with missing or mismatched reconciliation fields is audited and left for finance review; it is never credited.

### Secret

The worker accepts PAYMENT_RECONCILE_CRON_SECRET when configured. If unset, it uses the existing HOTSPOT_ENFORCEMENT_CRON_SECRET shared with private internal workers. Prefer a dedicated independent value:

```sh
openssl rand -hex 32  # PAYMENT_RECONCILE_CRON_SECRET
```

Keep the secret only in the deployment environment. Never expose the endpoint publicly through the customer portal or browser.

### Manual verification

```sh
curl --fail --silent --show-error -X POST \
  -H "Authorization: Bearer $PAYMENT_RECONCILE_CRON_SECRET" \
  "http://127.0.0.1:3000/api/cron/payment-reconcile?limit=10"
```

Expected response contains examined, claimed, settled, failed, pending, mismatched, skipped and errors counters. The operation is safe to repeat. Do not manually change payment statuses or wallet ledger rows to clear a reconciliation exception; use the finance reconciliation process and preserve the provider evidence reference.

The worker cannot recreate a lost hosted-checkout URL. An INITIATED payment that the provider cannot find remains unchanged for later polling/manual review; this is deliberate to avoid unsafe duplicate checkout creation. Provider idempotency semantics and a dedicated recovery UX remain a separate follow-up.
