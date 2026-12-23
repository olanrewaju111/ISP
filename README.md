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
