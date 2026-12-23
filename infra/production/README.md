# infra/production — production data layer (review item 15)

Per TRD §16: PostgreSQL stores the authoritative business records, Redis is the
cache/rate-limit broker (never financial truth), FreeRADIUS serves AAA. TLS
termination is provided by the host Nginx service. Both Compose stacks bind the
app to host loopback only; do not publish port 3000 publicly. The dev sandbox
keeps SQLite + in-process rate limits; this directory carries the production
path.

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Minimal core stack: `postgres:16` + `redis:7` + app (Next.js standalone) + DB-backed FreeRADIUS client renderer + FreeRADIUS (runtime config validated before start) |
| `Dockerfile` | Multi-stage build → `.next/standalone`; a `migrate` target (Prisma CLI + migrations) for the one-shot migration service; non-root runtime user |
| `nginx-site.conf` | Host Nginx HTTPS reverse-proxy example; replace the example hostname and certificate paths before enabling. |
| `../../docker-compose.yml` | **Unified full stack** — the same core 4 + one-shot `migrate` + optional Adminer (tools profile). Prefer this for bring-up. |

## Two stacks, one project name

Both compose files declare `name: heedfx`, so a mixed bring-up of the two is
refused by Compose — pick one file per host:

- **Unified (root `docker-compose.yml`)** — full platform: database →
  migration → app → AAA, chained by healthchecks. One command.
- **Core (`infra/production/docker-compose.yml`)** — the audited minimal
  four-service core when migrations are managed elsewhere (external
  proxy/LB in front of the app, externally run migrations). Requires the
  manual migrate step below.

## Bring-up sequence (unified stack)

1. **Refresh the PostgreSQL schema variant** (regenerate after every canonical
   schema change):
   ```bash
   bun scripts/dev/build-postgres-schema.ts          # writes prisma/schema.postgres.prisma
   bun scripts/dev/build-postgres-schema.ts --check  # CI-style staleness gate
   ```
2. **Set secrets** in the project-root `.env`: `POSTGRES_PASSWORD`,
   `RADIUS_REST_SECRET` (48 hex chars) and `NAS_RADIUS_SECRET` (64 hex chars).
   All are `:?`-gated. Generate the RADIUS pair with
   `bash scripts/dev/rotate-radius-secret.sh`; update the MikroTik `/radius`
   client secret to the generated `NAS_RADIUS_SECRET` before restarting. `REDIS_URL` is wired
   to `redis://redis:6379` automatically. Optional provider keys
   (Flutterwave/Termii/Resend, `AD_VIEWER_SALT`) pass through the
  `app` service; unset simply means the provider is not configured. Set
  `HFX_PUBLIC_BASE_URL` to the canonical HTTPS origin before enabling
  Flutterwave or OPay; checkout return URLs are restricted to that origin.
   Set `HOTSPOT_ENFORCEMENT_CRON_SECRET` to a fresh secret generated with
   `openssl rand -hex 32`. The app and both Compose workers require it:
   `hotspot-enforcement` reconciles durable disconnect jobs every 30 seconds,
   while `fup-reconcile` runs the FUP sweep every 60 seconds. The FUP worker
   catches up threshold enforcement if the immediate post-accounting FUP call
   failed after usage committed. Do not reuse RADIUS/provider secrets.
3. **Bring up the application and database first** (schema migration is automatic):
   ```bash
   docker compose up -d --build postgres redis migrate app
   ```
   The one-shot `migrate` service applies `prisma/migrations/`; the app waits
   for it to exit successfully. This staged first boot lets you create the
   initial administrator and register the NAS in the database before
   FreeRADIUS builds its allowlist.
4. **Create the initial administrator**, then create the physical NAS under
   Admin → Network. Set its exact IPv4 RADIUS source address, vendor
   `MIKROTIK`, status `ONLINE`, and ensure its CoA secret is encrypted in the
   NAS row. For MikroTik, the API defaults this encrypted value from
   `NAS_RADIUS_SECRET`; the router's `/radius` shared secret must be identical.
5. **Render and start FreeRADIUS**:
   ```bash
   docker compose up -d --force-recreate radius-client-render
   docker compose up -d freeradius hotspot-enforcement fup-reconcile
   ```
   The renderer reads only `ONLINE` `NASDevice` rows, decrypts each shared
   secret using `HFX_NAS_CREDENTIAL_KEY`, rejects duplicate/non-routable
   source addresses and secret mismatches, and writes a mode-0600
   `clients.generated.conf` ignored by Git. FreeRADIUS includes that file,
   validates its runtime configuration, and refuses to start if no client was
   rendered. The app remains available if no NAS has yet been registered.
4. **Smoke it**: `BASE=http://127.0.0.1:3000 bash scripts/dev/staging-smoke.sh`
   — 11 read-only/auth checks (reachability, staff+customer logins,
   catalogue, authz walls, OTP-echo gate, RADIUS wire pair). Set
   `EXPECT_OTP_ECHO=0` (default) on staging: the register response must NOT
   echo the verification code.

### Create the initial production administrator

The normal stack does not run the demo seed. After the unified stack is up,
create the first administrator with the isolated, one-shot bootstrap service:

```bash
docker compose --profile bootstrap run --build --rm bootstrap-admin
```

Enter the administrator's name and email when prompted, then enter and confirm
a unique password of at least 16 characters. Password input is hidden. The
service connects to PostgreSQL over the private Compose network, takes a
transaction-scoped lock on the SUPER_ADMIN role row, and refuses to proceed if an ACTIVE
`SUPER_ADMIN` already exists. It creates the role row if necessary, stores the
password using the same scrypt hash function as application login, and writes
a `SUPER_ADMIN_BOOTSTRAP` system audit event without including the password.
The bootstrap service is profile-gated and is not started by normal `up`.

After successful creation, sign in through the HTTPS production URL and verify
the account. If it reports an existing ACTIVE `SUPER_ADMIN`, use that
administrator to provision additional staff through Settings instead. Never
run `prisma/seed.ts` against production.

Optional DB inspection: `docker compose --profile tools up -d` adds Adminer on
`http://127.0.0.1:8081` (engine: PostgreSQL, server: `postgres`, user/pass
from your `.env`). Host port overrides live in `.env` (`HFX_APP_PORT`,
`HFX_RADIUS_AUTH_PORT`, `HFX_RADIUS_ACCT_PORT`, `HFX_ADMINER_PORT`).

### FreeRADIUS LAN-only ingress

The unified and core Compose stacks bind UDP 1812/1813 to
`HFX_RADIUS_BIND_IP` (default `10.22.32.10`, the server's private LAN
address), rather than wildcard IPv4/IPv6 interfaces. Binding is an interface
restriction, not a source allowlist; install the host firewall rules too.

The checked-in FreeRADIUS client configuration identifies the physical
`NAS-LKK-01` source as `10.22.32.1`. The firewall defaults to that exact
private IPv4 address. If additional NAS devices are introduced, supply a
comma-separated list of their exact private IPv4 addresses.

Review the scripts, then apply on the Docker host:

```bash
sudo bash scripts/security/install-radius-firewall.sh
```

The installer requires typing `APPLY-RADIUS-FIREWALL`. It installs a
systemd-persistent policy in both host INPUT (Docker userland-proxy path) and
Docker DOCKER-USER (DNAT/forward path): only listed NAS source addresses may
reach UDP 1812/1813 on the server LAN address; all other IPv4 sources are
dropped. IPv6 RADIUS ingress is dropped because no IPv6 NAS is configured.
It does not enable UFW, restart Docker/FreeRADIUS, or change other ports.
The rule script changes only its own named chains. To remove only this policy:

```bash
sudo bash scripts/security/remove-radius-firewall.sh
```

Set matching `HFX_RADIUS_BIND_IP` in the project `.env` before the next
planned Compose recreation. Compose's new explicit IPv4 binding prevents
wildcard/IPv6 publication. Do not run `docker compose up` merely to apply
this firewall: first install the host policy, verify NAS auth and accounting
remain healthy, then schedule a controlled recreation to apply the narrower
port binding. A different LAN host should no longer be able to reach the
RADIUS ports. Keep SSH and the management path available throughout.

If the server LAN IP or NAS addresses change, update the Compose `.env`
override and firewall service allowlist together. The installer supports
`MWC_RADIUS_BIND_IPV4` and comma-separated `MWC_RADIUS_NAS_IPV4S`
environment overrides.
### Host Nginx and firewall

Install the provided [Nginx site example](nginx-site.conf), replace its
hostname and certificate paths, validate it with `nginx -t`, then reload Nginx.
The app listens on `127.0.0.1:3000`; Nginx overwrites `X-Real-IP` and
`X-Forwarded-For`, and the app trusts only `X-Real-IP` from this loopback-only
upstream. Expose TCP 80/443 as required for ACME/HTTPS; keep TCP 3000, Postgres,
Redis, and Adminer unavailable from the public network. Restrict UDP 1812/1813
to the configured NAS addresses at the host/cloud firewall. Do not install or
enable the removed Caddy configuration. The staging smoke test no longer
contains demo defaults: supply its six STAFF/CUSTOMER/AGENT email/password
variables from a trusted secret source and use non-demo accounts on staging.

## Bring-up sequence (core stack — manual migration)

```bash
docker compose -f infra/production/docker-compose.yml up -d postgres redis
DATABASE_URL="postgresql://heedfx:$POSTGRES_PASSWORD@localhost:5432/heedfx" \
  bunx prisma migrate deploy --schema prisma/schema.postgres.prisma
docker compose -f infra/production/docker-compose.yml up -d --build
```

(`migrate deploy` is the audited path — `prisma/migrations/` now carries the
generated init migration, one table per model. `prisma db push` is the
dev-style clone and must NOT be used against a deployment that later runs
`deploy`, or drift accumulates.)

## Boot-time injection in the FreeRADIUS container

The mounted raddb tree (`infra/freeradius/etc`) is shared by the lab and
production compose stacks. It carries placeholders for the REST and physical
NAS secrets and the bridge-mode REST upstream `http://app:3000`. In a
bridge network that upstream dead-ends on the container itself, so the
container entrypoint injects BOTH values at boot (idempotent, proven by
`tests/compose-entrypoint-proof.sh`):

- `X-RADIUS-SECRET` header lines ← `$RADIUS_REST_SECRET` — the swap matches
  **through** the closing quote and restores exactly one. A replacement that
  adds a quote after a quote-preserving match doubles it (`value""`) and a
  real `radiusd` refuses to boot on the stray token — the mirror image of the
  original Unterminated-string bug (G2). The rotation script also carries a
  doubled-quote tripwire that aborts before sync.
- `clients.conf` physical `NAS-LKK-01` secret ← `$NAS_RADIUS_SECRET`.
- `connect_uri` ← `http://app:3000` (bridge service name). The lab compose
  pins `127.0.0.1:3000` back on every lab boot, so switching stacks never
  leaves a dead upstream in the shared tree.

**Secret rotation (Runbook §14 gate).** The REST shared secret must rotate on BOTH sides in the same change window —
the app's `.env` copy and the FreeRADIUS `sites-enabled/heedfx` header. The
physical NAS secret must also be changed in the MikroTik `/radius` entry and
FreeRADIUS `clients.conf`. Restart the app and FreeRADIUS only after both sides
match
(the secret is read at process start; a one-sided edit produces the
documented `401 BAD_SHARED_SECRET` signature). The lab procedure is
scripted: `bash scripts/dev/rotate-radius-secret.sh` (generate → both sides →
restart both → wire proof). Flutterwave live keys rotate in the Flutterwave
dashboard; the platform picks them up from `.env` at restart.

## What Redis changes (and what it does not)

- Login/register/reset rate limits (`src/lib/rate-limit.ts`) move from
  per-process memory to Redis fixed-window counters (`hfx:rl:*`), so limits
  hold across instances and survive restarts. A Redis outage degrades to the
  in-process store (logged once) rather than locking users out.
- Sessions, wallets, subscriptions — everything financial and lifecycle-related —
  stay in PostgreSQL. Redis holds nothing authoritative (TRD §14.1).

## Verification gates

```bash
python3 scripts/dev/validate-production-stack.py                    # 38 static checks, both stacks
bash tests/compose-entrypoint-proof.sh                              # runtime secret/URI injection proofs
DATABASE_URL="postgresql://u:p@h:5432/db" bunx prisma validate --schema prisma/schema.postgres.prisma
bun test scripts/dev/unit/                                          # 88 unit checks
bash scripts/dev/verify-all.sh                                      # full integration re-baseline (lab profile)
```

Build-context hygiene: `.dockerignore` keeps `.env`, `db/`, `node_modules`
and the other non-build trees out of the build context (the final image only
copies `.next/standalone` + `prisma`, but the CONTEXT would otherwise carry
secrets into daemon cache). The Dockerfile itself is force-included —
excluding it from its own context breaks `docker build` outright.
