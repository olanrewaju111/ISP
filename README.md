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
`HFX_HOTSPOT_RECOVERY_PEPPER`, `HFX_HOTSPOT_CREDENTIAL_KEY` and the enforcement cron secret.
Each ONLINE NAS must have its own 64-character hexadecimal RADIUS/CoA secret saved in Admin → Network;
that exact per-device value must match the router's `/radius` entry and incoming CoA configuration.
The lab Compose profile continues to use `NAS_RADIUS_SECRET` for its isolated fixture.
Provider keys (Flutterwave, Termii, Resend, Commtunnel)
are optional and degrade honestly.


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
