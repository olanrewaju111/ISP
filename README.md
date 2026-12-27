# MyWorldConnect — Internet Service Platform

MyWorldConnect internet service and operations platform: captive portal + hotspot access,
RADIUS AAA (FreeRADIUS ⇄ REST bridge), customer portal & mobile app, agent
voucher distribution, invoicing/wallets, fair-usage policies, notifications
and an advertiser console with consent-gated ad serving (BR-042).

Next.js (App Router, TypeScript) · Prisma · SQLite in dev / Postgres in the
Docker stack · Tailwind + shadcn/ui · Bun tests · FreeRADIUS + MikroTik/Coova
lab harness.

## Layout

| Path | What it is |
| --- | --- |
| `src/app/api/` | ~90 REST endpoints (aaa, hotspot, agents, advertising, payments, mobile/…) |
| `src/components/isp/` | console + public surfaces (captive-portal-view, agent portal, staff console) |
| `src/lib/` | domain logic (hotspot-purchase, ad-serving, advertising, customer-auth, rbac…) |
| `prisma/` | schema + full demo seed (staff, agents, customers, NAS, campaigns…) |
| `scripts/dev/` | verify harnesses, unit tests (`scripts/dev/unit/`), adhoc fixtures |
| `mobile/customer-app/` | Flutter customer app |
| `infra/` | production compose, FreeRADIUS lab config |
| `docs/RUNBOOK.md` | the engineering journal — every feature round versioned with gates & verification |

## Run (dev)

```bash
bun install
cp .env.example .env          # fill RADIUS_REST_SECRET + DATABASE_URL
bunx prisma db push && bunx prisma db seed
bun run dev                   # http://localhost:3000
bun test scripts/dev/unit/    # unit gates
```

Demo logins are seeded with password `demo123` (staff console `/console`,
agent portal `/agent`, customer portal `/portal` self-registration or the
`ads-verify@heedfx.ng` fixture from `scripts/dev/adhoc/ensure-live-ads-a43.ts`).

## Docker stack

`docker-compose.yml` and `infra/production/docker-compose.yml` use independently encrypted per-NAS secrets.
Only the isolated `infra/freeradius` lab stack and `scripts/dev/nas-wiring.ts` use the lab-only
`NAS_RADIUS_SECRET`. Both production-capable stacks provide
platform + FreeRADIUS (1812/1813 UDP) + Adminer only in the tools profile. The app binds to host
loopback on `${HFX_APP_PORT:-3000}`; use the provided Nginx site example in
`infra/production/nginx-site.conf` for public HTTPS. Only publish ports 80/443
through the host firewall; allow RADIUS UDP ports only from authorized NASes.
Required production env: `POSTGRES_PASSWORD`, `RADIUS_REST_SECRET`, `HFX_NAS_CREDENTIAL_KEY`,
`HFX_HOTSPOT_RECOVERY_PEPPER`, `HFX_HOTSPOT_CREDENTIAL_KEY`, the enforcement cron secret, and the independent SeaweedFS S3 application access key/secret and admin password.
Each ONLINE NAS must have its own 64-character hexadecimal RADIUS/CoA secret saved in Admin → Network;
that exact per-device value must match the router's `/radius` entry and incoming CoA configuration.
The lab Compose profile continues to use `NAS_RADIUS_SECRET` for its isolated fixture.
Provider keys (Flutterwave, Termii, Resend, Commtunnel)
are optional and degrade honestly.


### Advertising object storage (SeaweedFS)

Both Compose stacks start a private SeaweedFS backend and an Nginx S3-only gateway. The app can reach only the gateway; master, filer, volume and admin endpoints stay on a separate backend-only network, and no SeaweedFS ports are published on the host. The initial storage topology is a single node with persistent `seaweedfs-data`. New advertising uploads are stored in the `mwc-ad-creatives` bucket by default and served through the app at `/api/ads/creative/<generated-key>`. SeaweedFS starts with the configured `-bucket`; mini provisions the bucket after its components are ready. The entrypoint waits for the actual filer bucket path before reporting healthy, because the filer readiness probe can succeed before that post-start provisioning finishes. It does not issue a second `s3.bucket.create` command: repeated creates can replace bucket metadata. S3 auto-create remains disabled, so the application cannot provision arbitrary buckets. It writes a mode-0600 S3 IAM config granting the application only bucket-scoped `Read` and `Write`; the application has no bucket-administration rights. The smoke tests verify that the app cannot create buckets or upload into a missing, unapproved bucket. The separate admin password protects the storage administration interface. A separate 256-bit filer signing key protects SeaweedFS IAM gRPC operations; the startup check rejects a missing or malformed key.

Generate independent storage credentials before running Compose:

```bash
openssl rand -hex 20  # SEAWEEDFS_S3_ACCESS_KEY
openssl rand -hex 32  # SEAWEEDFS_S3_SECRET_KEY
openssl rand -hex 32  # SEAWEEDFS_ADMIN_PASSWORD
openssl rand -hex 32  # SEAWEEDFS_FILER_SIGNING_KEY
openssl rand -hex 32  # SEAWEEDFS_FILER_SIGNING_KEY
```

Set those values in the protected `.env` file together with `SEAWEEDFS_S3_BUCKET=mwc-ad-creatives`. Both Compose stacks pin SeaweedFS and Nginx to immutable multi-platform image digests; these image references are intentionally not configurable through `.env`. To upgrade either image, review the publisher signature/provenance, select and verify the new digest, update both Compose files and CI verification, then run the full infrastructure and application validation. The app connects to the internal S3-only gateway at `http://seaweedfs-s3-proxy:8333`; the gateway forwards to SeaweedFS on the private backend network.

The legacy `aduploads` volume remains mounted while existing creative files are migrated. Run the isolated Compose migration runner in dry-run mode with `docker compose -p heedfx --profile maintenance run --rm storage-migrate`; inspect its output, then apply with `docker compose -p heedfx --profile maintenance run --rm storage-migrate -- --apply`. For the production Compose file, use `-f infra/production/docker-compose.yml` and keep the same `-p` project name as the running stack (`heedfx` on this deployment). The dedicated image contains Bun and the Prisma PostgreSQL client, mounts `aduploads` read-only, and is not started with the normal app stack. It uploads, SHA-256 verifies and switches database references. The migration utility does not delete source files. Back up the `aduploads` volume before applying; the legacy cleanup job may remove migrated local files after its 30-day unreferenced-file grace period, so keep that backup for rollback. Back up `seaweedfs-data` together with PostgreSQL. The current Compose topology is not multi-node HA; add and test redundant masters, filers and volume servers before claiming node-failure resilience. Automatic deletion of orphaned SeaweedFS objects remains disabled until the database/file cleanup race is fixed.


## Production deployment: application, FreeRADIUS, NAS and MikroTik

The production deployment is a coordinated chain: **host/network preparation → application and PostgreSQL → first administrator → NAS registration → MikroTik RADIUS configuration → generated FreeRADIUS clients → end-to-end acceptance**. Do not start FreeRADIUS before at least one valid NAS has been registered and rendered. The database is the source of truth for production NAS clients; do not maintain a hand-edited production `clients.conf`.

> **Choose one Compose project only.** The recommended unified deployment uses the repository-root `docker-compose.yml`. Do not start it together with `infra/production/docker-compose.yml` on the same host; both use the Compose project name `heedfx`. The core stack is for operators intentionally managing migrations separately.

### 1. Prepare the host and network

- Use a supported Linux Docker host with Docker Engine and the Docker Compose v2 plugin.
- Set a stable private IPv4 address on the host that will run FreeRADIUS. The default binding in the unified Compose file is `10.22.32.10`; change `HFX_RADIUS_BIND_IP` in `.env` if the actual interface address differs.
- Ensure every NAS can route to this private address without unexpected source NAT. Register the exact source IPv4 address that FreeRADIUS will see, not merely the router's management address.
- Create the host's external proxy network before starting the unified stack if it does not already exist:
  ```bash
  docker network create myworldconnect-proxy
  ```
- Publish only TCP 80/443 through the public firewall for the HTTPS application. Keep TCP 3000, PostgreSQL 5432, Redis 6379 and Adminer private. Permit UDP 1812/1813 only from the exact NAS source IPs. Permit the RADIUS host to reach each router's CoA listener (normally UDP 3799); do not expose router management services to the public Internet.
- Configure host time synchronisation, persistent storage, backups and monitoring before onboarding paying subscribers.

### 2. Generate configuration and production secrets

From the repository root, refresh/check the generated PostgreSQL Prisma schema and create a protected `.env` file. Never commit it or paste real values into tickets or logs.

```bash
bun scripts/dev/build-postgres-schema.ts
bun scripts/dev/build-postgres-schema.ts --check
umask 077
touch .env
chmod 600 .env
```

At minimum, generate independent secrets for the database, app cryptographic functions, RADIUS REST bridge and cron authentication. The following shell commands generate values; put each value into the matching key in `.env` (do not reuse one value for multiple purposes):

```bash
openssl rand -hex 32  # POSTGRES_PASSWORD
openssl rand -hex 24  # RADIUS_REST_SECRET (48 hex characters)
openssl rand -hex 32  # HFX_NAS_CREDENTIAL_KEY (64 hex characters)
openssl rand -hex 32  # HFX_HOTSPOT_RECOVERY_PEPPER
openssl rand -hex 32  # HFX_PORTAL_OTP_PEPPER
openssl rand -hex 32  # HFX_HOTSPOT_CREDENTIAL_KEY
openssl rand -hex 32  # HOTSPOT_ENFORCEMENT_CRON_SECRET
openssl rand -hex 20  # SEAWEEDFS_S3_ACCESS_KEY
openssl rand -hex 32  # SEAWEEDFS_S3_SECRET_KEY
openssl rand -hex 32  # SEAWEEDFS_ADMIN_PASSWORD
```

Also set `HFX_RADIUS_BIND_IP` to the host's private address, `HFX_PUBLIC_BASE_URL` to the canonical HTTPS origin, and any optional payment, SMS, email or messaging provider credentials required by the launch. Keep production logging redaction enabled (`HFX_LOG_REDACT_SENSITIVE=true`). The application and FreeRADIUS REST module must receive the same `RADIUS_REST_SECRET`. The NAS credential encryption key must remain stable across restarts and backups; losing it prevents decryption of stored NAS secrets.

### 3. Deploy the application and database

Build and start PostgreSQL, Redis, the one-shot migration service and the application:

```bash
docker compose config --quiet
docker compose up -d --build postgres redis migrate seaweedfs app
docker compose ps
docker compose logs --tail=100 postgres migrate app
curl --fail http://127.0.0.1:${HFX_APP_PORT:-3000}/api/health
```

The unified stack waits for PostgreSQL/Redis health and for `prisma migrate deploy` to complete before the app starts. **Do not run `prisma db push` against production.** Use the committed migration history. Confirm the app health endpoint succeeds before continuing.

Create the first production administrator with the one-shot bootstrap service:

```bash
docker compose --profile bootstrap run --build --rm bootstrap-admin
```

Enter the administrator identity and a unique password of at least 16 characters when prompted. The bootstrap service is not part of normal startup and refuses to create a second active `SUPER_ADMIN`. Never run the demo seed against production.

### 4. Register each physical NAS in the application

Sign in as the administrator over HTTPS and open **Admin → Network**. For each physical router/NAS:

1. Create a distinct NAS record with vendor `MIKROTIK`.
2. Enter the exact IPv4 address from which that router's RADIUS packets will arrive at the server.
3. Set the record to `ONLINE` only when it is ready to be admitted.
4. Generate a unique 64-character hexadecimal RADIUS/CoA shared secret for this NAS and save it in the NAS record.
5. Record the secret securely for the router configuration. The application encrypts the stored value using `HFX_NAS_CREDENTIAL_KEY`; do not put the plaintext secret in Git, shell history, screenshots or logs.

Every NAS must have its **own** secret. The same per-device secret is used by that router's outbound RADIUS client and its inbound CoA/Disconnect trust configuration. The application database is the source of truth for the production FreeRADIUS client allowlist.

### 5. Configure the MikroTik RouterOS NAS

Perform this on the router through a trusted management path, using the RouterOS version and interface names appropriate to that device. Replace every placeholder; these are configuration examples, not commands to paste unchanged:

```routeros
/radius
add address=<RADIUS_SERVER_PRIVATE_IP> secret="<THIS_NAS_64_HEX_SECRET>" service=hotspot,ppp authentication-port=1812 accounting-port=1813 timeout=1s

/radius incoming
set accept=yes port=3799
```

Enable RADIUS authentication and accounting on the relevant Hotspot and/or PPP profiles, and configure interim accounting updates. For example, enable `use-radius` on the Hotspot profile used by subscribers and enable RADIUS accounting/interim updates for PPP if PPPoE is in use. Do not enable a RADIUS service that the NAS is not intended to provide.

On the router firewall, allow inbound UDP 3799 from the FreeRADIUS server's private IP only. On the server firewall, allow outbound CoA/Disconnect traffic to the router and inbound UDP 1812/1813 only from that NAS's registered packet-source IP. Keep Winbox, SSH, API and web management restricted to the management network/VPN; RADIUS is not a router-management channel.

Before production cutover, verify the router's actual RADIUS source address, routing in both directions, Hotspot/PPP profile binding, interim-update behavior and that the configured secret exactly matches the NAS record. A router behind NAT must be registered using the post-NAT source address seen by FreeRADIUS.

### 6. Render the production FreeRADIUS clients and start AAA

After the NAS record is saved and marked `ONLINE`, render the production client allowlist and start FreeRADIUS:

```bash
docker compose up -d --force-recreate radius-client-render
docker compose logs --no-color radius-client-render
docker compose up -d freeradius hotspot-enforcement fup-reconcile
docker compose ps
docker compose logs --tail=150 freeradius
```

The renderer reads ONLINE NAS rows from PostgreSQL, decrypts each per-NAS secret, validates addresses and credentials, and writes the Git-ignored `infra/freeradius/etc/clients.generated.conf` with restrictive permissions. FreeRADIUS validates its runtime configuration before starting and fails closed if the generated client list is missing, empty or invalid. The REST module calls the application using the separate `RADIUS_REST_SECRET`.

After any NAS create/update/disable/delete, rerun the renderer and restart FreeRADIUS in a controlled window so its in-memory client registry matches the database:

```bash
docker compose up -d --force-recreate radius-client-render
docker compose restart freeradius
```

Do not edit `clients.generated.conf` by hand or commit/copy it into source control. If rendering or validation fails, stop and correct the NAS record/key/configuration; do not bypass the fail-closed checks.

### 7. Configure HTTPS and verify the application

Install and adapt [the Nginx site example](infra/production/nginx-site.conf) with the real hostname and certificate paths. Validate and reload Nginx:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

The Next.js app remains bound to host loopback; Nginx is the public TLS entrypoint. Confirm the public HTTPS health endpoint, sign-in, staff authorization boundaries and customer portal before enabling customer traffic. Keep provider callbacks and `HFX_PUBLIC_BASE_URL` aligned with the canonical HTTPS hostname.

### 8. End-to-end NAS / RADIUS acceptance gate

Do not declare a NAS production-ready from a green container health check alone. For each router, test and record:

- A known valid subscriber authentication produces Access-Accept.
- An invalid credential produces Access-Reject.
- Accounting Start, Interim-Update and Stop reach the platform and are correlated to the correct NAS/session.
- A controlled CoA and Disconnect reaches the intended router and receives the expected acknowledgement; verify the subscriber session is actually updated/disconnected.
- Router management reachability/probe status is distinct from RADIUS authentication/accounting activity.
- RouterOS syslog reaches the intended private log collector, if syslog forwarding is deployed.
- Restart/re-render recovery works, and an unknown source IP or incorrect shared secret is rejected.
- Logs do not expose voucher codes, subscriber passwords, shared secrets, CHAP material or sensitive URL/query values.

Use the staging smoke test for application-level checks:

```bash
BASE=https://<staging-host> EXPECT_OTP_ECHO=0 bash scripts/dev/staging-smoke.sh
```

Supply the required staff/customer/agent test credentials from a trusted secret source; the script does not create production users. CI's FreeRADIUS lab validates the software integration but does **not** prove physical MikroTik authentication, accounting, CoA/Disconnect acknowledgement or RouterOS syslog delivery. Those require a controlled real-router acceptance test.

### 9. Backups, upgrades and rollback

Back up PostgreSQL, the encrypted NAS records, the stable encryption keys and the application-upload volume. Protect backups as production secrets and test restoration. Before an upgrade, review migrations and release notes, take a verified backup, deploy the tested commit, let the migration service complete, then verify application health and the NAS/RADIUS acceptance checks. Do not roll back by restoring an old application image against a newer schema unless the release explicitly supports that downgrade; use a tested database restore/recovery plan.

For the full command-by-command production runbook, firewall installer details, core-stack alternative, secret rotation and recovery procedures, see [infra/production/README.md](infra/production/README.md).

## Payment provider setup, sandbox testing and production go-live

The platform has two real payment adapters:

- **Flutterwave** — hosted checkout and verified webhook at `/api/payments/flutterwave/webhook`.
- **OPay** — hosted OPay Cashier/app hand-off and verified webhook at `/api/payments/opay/webhook`.

Provider credentials are merchant-specific. There are no universal production credentials and the repository does not contain test merchant accounts. Create/activate a merchant account with each provider, obtain its **test-mode** keys from that provider's dashboard, and keep the values in the server's ignored `.env` or the deployment secret manager. Never put credentials in Git, browser/mobile configuration, screenshots, tickets, or logs.

### Flutterwave — test account and sandbox

1. Create or sign in to a Flutterwave business account: https://app.flutterwave.com/.
2. In the dashboard, select **Test mode** and open **Settings → API Keys**. Copy the test **Secret Key**. Test keys carry the `_TEST` marker and end in `-X`; the adapter reports TEST mode from this suffix.
3. In **Settings → Webhooks**, configure the HTTPS callback URL:
   `https://<your-public-host>/api/payments/flutterwave/webhook`.
4. Set a strong random webhook secret hash in the dashboard and the same value in `FLUTTERWAVE_SECRET_HASH`. Flutterwave sends it in the `verif-hash` header; the application rejects missing or mismatched hashes.
5. Use Flutterwave's published test cards/bank accounts only while Test mode and test keys are active: https://developer.flutterwave.com/docs/testing. Choose both successful and declined/pending scenarios. These mock instruments do not move real funds.

Required server environment:
```dotenv
FLUTTERWAVE_SECRET_KEY=FLWSECK_TEST-<your-test-secret>-X
FLUTTERWAVE_SECRET_HASH=<long-random-webhook-secret>
# Optional API origin override; normally leave unset (default https://api.flutterwave.com).
# FLUTTERWAVE_BASE_URL=https://api.flutterwave.com
HFX_PUBLIC_BASE_URL=https://<your-public-host>
```

The integration uses Flutterwave's standard API origin for both modes; the **test key**, not a different host, selects the sandbox account. Keep the secret key server-side only. The public callback must be reachable by Flutterwave over HTTPS; localhost and 127.0.0.1 are not valid provider webhook destinations. For local testing, expose the local app through a temporary HTTPS tunnel and remove it afterward.

### OPay — test merchant and staging

1. Create/sign in to an OPay merchant account through https://merchant.opaycheckout.com/ and request/enable the online payment/Cashier integration for the business if it is not already enabled.
2. Switch the merchant dashboard to **Sandbox/Test Mode**. Obtain that environment's Merchant ID, Public Key and Private/Secret Key from **Account Details** and **API Keys & Webhooks**. Do not substitute live-mode keys.
3. Set the staging API base to `https://testapi.opaycheckout.com/api/v1/international`. The live endpoint is `https://liveapi.opaycheckout.com/api/v1/international`; do not use it during test acceptance.
4. Configure the callback URL in the OPay merchant dashboard if required by the account, and ensure the public HTTPS application origin is configured. This adapter also sends its callback URL when creating the Cashier order:
   `https://<your-public-host>/api/payments/opay/webhook`.
5. Use only the OPay test instruments and scenario values in its official End-to-End Testing guide: https://documentation.opaycheckout.com/end-to-end-testing.html. The guide includes success, failure, pending, insufficient-balance, bank-account, OPay Wallet and QR scenarios. These values work only against OPay staging; real cards are not accepted there.

Required server environment:
```dotenv
OPAY_MERCHANT_ID=<sandbox-merchant-id>
OPAY_PUBLIC_KEY=<sandbox-public-key>
OPAY_PRIVATE_KEY=<sandbox-private-secret>
OPAY_BASE_URL=https://testapi.opaycheckout.com/api/v1/international
OPAY_COUNTRY=NG
OPAY_PAY_METHOD=OPay
OPAY_EVOKE_APP=1
HFX_PUBLIC_BASE_URL=https://<your-public-host>
```

The create-Cashier call uses the OPay Public Key and Merchant ID. The adapter uses the Private Key for authenticated status verification and callback verification. OPay amounts are sent in minor units (kobo for NGN). Do not change the key roles or bypass server-to-server verification.

### Docker and production environment variables

The root `docker-compose.yml` and `infra/production/docker-compose.yml` pass the payment variables below into the app container. Put values in the host-side `.env`; Compose does not read values from `.env.example`.

| Variable | Provider | Required | Purpose |
| --- | --- | --- | --- |
| `FLUTTERWAVE_SECRET_KEY` | Flutterwave | Yes, when enabled | Test or live server-side secret key |
| `FLUTTERWAVE_SECRET_HASH` | Flutterwave | Yes, when enabled | Webhook `verif-hash` verification secret |
| `FLUTTERWAVE_BASE_URL` | Flutterwave | No | API origin override; default `https://api.flutterwave.com` |
| `OPAY_MERCHANT_ID` | OPay | Yes, when enabled | Merchant ID header |
| `OPAY_PUBLIC_KEY` | OPay | Yes, when enabled | Cashier create authentication |
| `OPAY_PRIVATE_KEY` | OPay | Yes, when enabled | Status request signing and callback verification |
| `OPAY_BASE_URL` | OPay | No, but set explicitly per environment | Staging or production API base |
| `OPAY_COUNTRY` | OPay | No | Country code; defaults to `NG` |
| `OPAY_PAY_METHOD` | OPay | No | Defaults to `OPay`; `ALL` allows all cashier methods |
| `OPAY_EVOKE_APP` | OPay | No | Defaults to `1`; set `0` for web-only cashier flow |
| `HFX_PUBLIC_BASE_URL` | Both / platform | Required for OPay | Canonical HTTPS origin used for absolute return/callback URLs |

Unset provider credentials leave that provider unconfigured; they must not be treated as a successful simulated payment. Generate independent webhook hashes and never reuse database, RADIUS, NAS, OTP, or other application secrets.

### End-to-end payment acceptance checklist

Run against the deployed QA/prelaunch candidate with provider **test** keys and internal test customers only. Do not use production keys, real customer wallets, live voucher sales, or real refunds for this exercise.

- [ ] Provider configuration status reports the expected provider and TEST mode; no secret value is exposed by the finance UI or API.
- [ ] Initiate a wallet-funding payment and verify the amount, NGN currency, customer, local reference and provider reference are persisted correctly.
- [ ] Complete a successful sandbox checkout; verify the browser return alone does not credit the wallet.
- [ ] Deliver a valid provider webhook; verify signature, then independently query/verify the transaction server-to-server before settlement.
- [ ] Verify the exact amount, currency, local reference, provider reference and successful provider status. Any mismatch must fail closed without wallet credit or entitlement activation.
- [ ] Replay the same webhook and repeat the confirmation request; wallet credit and ledger entries must remain idempotent.
- [ ] Test invalid/missing webhook signature, unknown reference, provider mismatch, wrong amount/currency, pending, declined, cancelled, timed-out and delayed callback cases.
- [ ] Verify a provider timeout or ambiguous response is reconciled rather than marked paid or failed prematurely.
- [ ] Verify payment audit records and structured logs include safe correlation/provider references but never credentials, card data, OTPs or full webhook secrets.
- [ ] Exercise sandbox refund lifecycle separately: accepted/submitted is not proof of a completed refund; reconcile final provider status before marking funds returned.
- [ ] Confirm the customer wallet, payment history, finance console and any purchased voucher/subscription agree after success, failure and replay.

Repository test-coverage caveat: `scripts/dev/unit/opay.test.ts` covers OPay's pure payload/signature helpers, but there is no dedicated Flutterwave provider unit-test file in the current unit suite. `scripts/dev/verify-payments.sh` is a legacy, non-canonical harness: it creates a simulated payment and changes a seeded wallet balance, so run it only against a disposable local/dev database after inspecting its fixture assumptions. It does not complete a real Flutterwave or OPay sandbox transaction. `scripts/dev/verify-flw-live-path.ts` is a historical placeholder-key request-path probe, not sandbox acceptance. The canonical unit gate is `bun run test:unit`; then run real provider sandbox transactions to validate external checkout, webhook delivery and provider status APIs. Unit tests and mocked webhooks do not replace provider sandbox acceptance.

### Production activation and operational requirements

Do not switch a provider to live mode until its sandbox checklist is signed off. Before live collection:

1. Complete the provider's merchant onboarding, business/KYC review, account approval and settlement-bank configuration required by that provider. Obtain the live Merchant ID/keys from the live dashboard; never promote test credentials.
2. Register the production HTTPS webhook URL in the live dashboard and set/confirm the production webhook secret/hash. Test signature rejection and valid delivery against the live configuration using the provider's approved verification procedure.
3. Set `OPAY_BASE_URL=https://liveapi.opaycheckout.com/api/v1/international` for OPay. Flutterwave uses its normal API origin with the live Secret Key (not a `_TEST` key).
4. Store live credentials in the production secret manager or protected host `.env` with least-privilege access and restrictive file permissions. Do not echo them in shell output, Compose diagnostics, CI logs or support tickets.
5. Verify HTTPS, correct public DNS, callback reachability, clock synchronization, outbound HTTPS, webhook retry handling, monitoring, alerting, reconciliation ownership and finance support procedures.
6. Approve a controlled low-value live transaction only after written finance/release-owner authorization, with a named operator, customer consent, amount cap and settlement reconciliation plan. No live charge/refund is part of routine CI.
7. Record provider, mode, deployment commit, webhook URL, credential rotation owner, test evidence, settlement account verification and sign-off. Keep the platform's launch gate closed until the release owner approves live collection.

Official references: [OPay merchant onboarding](https://merchant.opaycheckout.com/), [OPay Cashier API](https://documentation.opaycheckout.com/cashier-create.html), [OPay authentication](https://documentation.opaycheckout.com/payment-authentication.html), [OPay end-to-end testing](https://documentation.opaycheckout.com/end-to-end-testing.html), [Flutterwave quickstart](https://developer.flutterwave.com/docs/quickstart), [Flutterwave authentication](https://developer.flutterwave.com/docs/authentication), [Flutterwave testing](https://developer.flutterwave.com/docs/testing), [Flutterwave webhooks](https://developer.flutterwave.com/docs/webhooks).

## Repo hygiene

This repository was populated via the GitHub contents API; the following
local-only trees are deliberately absent:

- `.freeradius-lab/` — vendored FreeRADIUS distro payload (debs + docs, 865 files)
- `download/`, `tool-results/`, `upload/` — artifacts, tool output, input PDFs
- `skills/`, `.zscripts/` — sandbox tooling, not project code
- all binaries (`public/` images, `db/custom.db`, fonts) — the API path carries text only
- `.env` — real secrets never leave the machine; `.env.example` is the template
- FreeRADIUS tracked configuration carries placeholders for both the REST API
  secret and the physical NAS shared secret. Compose injects local `.env`
  values at container startup. Previously committed credentials remain
  compromised and must be rotated; sanitizing current files does not erase Git history.

See `docs/RUNBOOK.md` for per-section gates (tsc / eslint / unit / harness /
browser rounds) and the adversarial sweep history.
