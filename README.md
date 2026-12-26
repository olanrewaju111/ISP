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
```

Also set `HFX_RADIUS_BIND_IP` to the host's private address, `HFX_PUBLIC_BASE_URL` to the canonical HTTPS origin, and any optional payment, SMS, email or messaging provider credentials required by the launch. Keep production logging redaction enabled (`HFX_LOG_REDACT_SENSITIVE=true`). The application and FreeRADIUS REST module must receive the same `RADIUS_REST_SECRET`. The NAS credential encryption key must remain stable across restarts and backups; losing it prevents decryption of stored NAS secrets.

### 3. Deploy the application and database

Build and start PostgreSQL, Redis, the one-shot migration service and the application:

```bash
docker compose config --quiet
docker compose up -d --build postgres redis migrate app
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
add address=<RADIUS_SERVER_PRIVATE_IP> secret="<THIS_NAS_64_HEX_SECRET>" \\
    service=hotspot,ppp authentication-port=1812 accounting-port=1813 \\
    timeout=1s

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
