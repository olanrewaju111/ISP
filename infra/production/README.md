# infra/production — production data layer (review item 15)

Per TRD §16: PostgreSQL stores the authoritative business records, Redis is the
cache/rate-limit broker (never financial truth), FreeRADIUS serves AAA. TLS
termination is provided by the host Nginx service. Both Compose stacks bind the
app to host loopback only; do not publish port 3000 publicly. The dev sandbox
keeps SQLite + in-process rate limits; this directory carries the production
path.

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Production core stack: PostgreSQL + Redis + app (Next.js standalone) + one-shot DB-backed FreeRADIUS client renderer + FreeRADIUS + bootstrap/enforcement/FUP workers |
| `Dockerfile` | Multi-stage build → `.next/standalone`; a `migrate` target (Prisma CLI + migrations) for the one-shot migration service; non-root runtime user |
| `nginx-site.conf` | Host Nginx HTTPS reverse-proxy example; replace the example hostname and certificate paths before enabling. |
| `../../docker-compose.yml` | **Unified full stack** — the same core 4 + one-shot `migrate` + optional Adminer (tools profile). Prefer this for bring-up. |

## Two stacks, one project name

Both compose files declare `name: heedfx`, so a mixed bring-up of the two is
refused by Compose — pick one file per host:

- **Unified (root `docker-compose.yml`)** — full platform: database →
  migration → app → AAA, chained by healthchecks. One command.
- **Core (`infra/production/docker-compose.yml`)** — the audited production
  stack when migrations are managed elsewhere (external proxy/LB in front of
  the app, externally run migrations). Includes the bootstrap, enforcement,
  FUP and NAS-client-rendering one-shot services.

## Prisma 7 runtime and connection budget

The application uses Prisma ORM 7.10.1 with separate generated clients:
SQLite through libSQL for Bun/dev/QA, and PostgreSQL through the pg adapter for
Node production. The root `prisma.config.ts` supplies the CLI datasource URL;
schema files intentionally do not embed credentials.

Before a local build or schema change, regenerate both clients with
`npm run db:generate`. The production Docker build does this automatically.
Production migration commands must continue to target
`prisma/schema.postgres.prisma` and use `prisma migrate deploy`; never run
`db push` against production.

`HFX_DATABASE_POOL_MAX` controls the PostgreSQL pool size **per Node process**
(default 10, valid 1–50). Budget the sum across app replicas and any concurrent
one-shot Node utilities against PostgreSQL `max_connections`, leaving capacity
for administration and maintenance. Driver connection timeout is 5 seconds
and idle timeout is 10 seconds.

`AUTH_COOKIE_SECURE` explicitly controls the authentication-cookie Secure attribute. The Compose
and `.env.example` default is `true`; set it to `false` only for an intentionally HTTP-only
installation. With `true`, every relevant application hostname must use end-to-end HTTPS and the
cookie/session browser journeys must pass. Changing this default does not alter an existing host's
`.env`; verify that file and the resolved Compose configuration during each environment rollout.

## Advertising object storage (SeaweedFS)

Both Compose stacks include a single-node SeaweedFS deployment with a persistent `seaweedfs-data` volume. The SeaweedFS backend is isolated on an internal network; only the Nginx S3 gateway joins the app's private storage network. No SeaweedFS master, filer, volume, admin or S3 ports are published on the host.

Set these independent values in the project-root `.env` before starting either stack:

- `SEAWEEDFS_S3_BUCKET` (default `mwc-ad-creatives`)
- `SEAWEEDFS_S3_REGION` (default `us-east-1`)
- `SEAWEEDFS_S3_ACCESS_KEY` (40 hex characters)
- `SEAWEEDFS_S3_SECRET_KEY` (64 hex characters)
- `SEAWEEDFS_ADMIN_PASSWORD`
- `SEAWEEDFS_FILER_SIGNING_KEY` (64 hex characters)

The application identity receives only bucket-scoped Read/Write permissions. It must not receive List or bucket-administration privileges. Browser clients never receive S3 credentials; creative objects are served through the same-origin Next.js route.

Legacy local creatives remain on `aduploads`. The maintenance-profile migration container mounts that volume read-only, runs a dry-run by default, verifies object bytes by SHA-256 and changes only rows that still reference the original local path. It never removes source files.

```bash
# Review candidates and reference counts; no writes or DB updates.
docker compose --profile maintenance run --rm storage-migrate

# Only after reviewing output and taking a coordinated backup:
docker compose --profile maintenance run --rm storage-migrate --apply
```

Before applying, take and verify a coordinated backup of PostgreSQL, `seaweedfs-data`, and `aduploads`. The migration utility is not a substitute for a staging restore drill. Automatic S3 orphan deletion is disabled until a database-coordinated delete/attach concurrency design is proven. This initial topology is single-node and must not be described as HA.

## Coordinated backup and restore procedure

SeaweedFS creatives, legacy local creatives, and PostgreSQL references form one recovery set. A database-only backup is insufficient: it can restore placement rows whose objects are absent. Do not treat the automated CI restore test as a substitute for a staging rehearsal against the deployment's actual Compose configuration and secrets.

### Create a coordinated backup

Run from the repository root using the unified Compose file (do not combine it with the core production Compose file). Schedule a maintenance window first. Stop application and scheduled writers so no creative upload, migration, cleanup, or database reference update can race the storage snapshot.

```bash
set -Eeuo pipefail
umask 077
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="/opt/myworldconnect/backups/seaweedfs-$STAMP"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# Do not snapshot while an operator migration is running.
if [ -n "$(docker compose --profile maintenance ps -q storage-migrate)" ]; then
  echo "storage-migrate is running; wait for it to finish before backing up" >&2
  exit 1
fi

# Always attempt to restore service availability if any backup step fails.
# Set the flag before stopping so a partial stop is also recovered.
SERVICES_STOPPED=1
restore_services() {
  local rc=$?
  if [ "$SERVICES_STOPPED" -eq 1 ]; then
    echo "Restoring Compose service availability..." >&2
    docker compose up -d || echo "WARNING: automatic service restart failed; run 'docker compose up -d' manually" >&2
  fi
  return "$rc"
}
trap restore_services EXIT

# Quiesce all application and scheduled writers before taking the snapshots.
docker compose stop app hotspot-enforcement fup-reconcile ad-creative-cleanup radius-client-render

# PostgreSQL custom-format dump; keep credentials inside the container.
docker compose exec -T postgres pg_dump -U heedfx -d heedfx -Fc > "$BACKUP_DIR/postgres.dump"
test -s "$BACKUP_DIR/postgres.dump"

# Resolve the actual named volumes from their container mounts; do not guess
# volume names because Compose project names may differ between environments.
SEAWEEDFS_CID="$(docker compose ps -aq seaweedfs | head -n1)"
APP_CID="$(docker compose ps -aq app | head -n1)"
test -n "$SEAWEEDFS_CID" && test -n "$APP_CID"
SEAWEEDFS_VOLUME="$(docker inspect "$SEAWEEDFS_CID" --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}')"
ADUPLOADS_VOLUME="$(docker inspect "$APP_CID" --format '{{range .Mounts}}{{if eq .Destination "/app/public/uploads/ads"}}{{.Name}}{{end}}{{end}}')"
test -n "$SEAWEEDFS_VOLUME" && test -n "$ADUPLOADS_VOLUME"

# Stop SeaweedFS cleanly before archiving its single-node data directory.
docker compose stop seaweedfs
docker run --rm -v "$SEAWEEDFS_VOLUME:/source:ro" -v "$BACKUP_DIR:/backup" busybox:1.36 \
  sh -ec 'tar -czf /backup/seaweedfs-data.tar.gz -C /source .'
docker run --rm -v "$ADUPLOADS_VOLUME:/source:ro" -v "$BACKUP_DIR:/backup" busybox:1.36 \
  sh -ec 'tar -czf /backup/aduploads.tar.gz -C /source .'

# Hash every recovery artifact and verify the hashes immediately.
(
  cd "$BACKUP_DIR"
  sha256sum postgres.dump seaweedfs-data.tar.gz aduploads.tar.gz > SHA256SUMS
  sha256sum -c SHA256SUMS
)
chmod 600 "$BACKUP_DIR"/*
echo "Coordinated backup created: $BACKUP_DIR"

# Restore service availability only after all three artifacts verify.
docker compose up -d
SERVICES_STOPPED=0
trap - EXIT
```

Protect the backup directory as production data. Store an encrypted off-host copy and retain the exact application image/commit plus the matching `SEAWEEDFS_FILER_SIGNING_KEY`, S3 credentials, database credentials, and other deployment secrets in the approved secret manager. Never put `.env` or plaintext secrets in the backup archive or Git.

### Restore rehearsal and acceptance

1. Use a separate staging host or isolated Compose project, isolated database, and fresh named volumes. Never test restore by overwriting the live production volumes.
2. Restore `postgres.dump` into the staging PostgreSQL database with `pg_restore`; restore `seaweedfs-data.tar.gz` into the staging SeaweedFS `/data` volume while SeaweedFS is stopped; restore `aduploads.tar.gz` into the legacy uploads volume.
3. Use the same filer signing key and compatible SeaweedFS image digest as the source deployment. Keep the restored environment private and do not expose its S3 or control-plane ports.
4. Start the stack and wait for PostgreSQL, SeaweedFS bucket readiness, S3 proxy health, app health, and FreeRADIUS readiness.
5. Verify representative migrated and legacy creative URLs through the same-origin application route; compare object bytes/SHA-256 with the backup manifest where available.
6. Verify the database placement rows, campaign/placement status, upload audit trail, customer/staff login, and RADIUS authentication/accounting before declaring the rehearsal successful.
7. Record backup age, restore duration, object/reference counts, checksums, image digests, and any missing objects. Do not resume migration or enable S3 orphan deletion if any check fails.

The CI workflow performs a disposable coordinated PostgreSQL + SeaweedFS + legacy-volume cold restore and verifies a creative survives a fresh volume and container. The staging rehearsal above is still required before production cutover because it validates the real deployment host, volume names, credentials, operational backup retention, and application traffic.
 
### Image provenance gate

Both runtime images are pinned by digest, and CI verifies SeaweedFS's Sigstore release signature. The Nginx S3 gateway is also digest-pinned and exercised by the CI healthcheck and signed S3 round-trip, but the current workflow does not cryptographically verify Nginx publisher provenance. Treat that as an explicit pre-production supply-chain gate: verify a publisher signature/attestation for the exact Nginx digest, or evaluate a signed alternative such as Chainguard or Docker Hardened Images and rerun the proxy compatibility tests before changing the pin. A digest pin proves artifact identity, not who built or published it.

## Bring-up sequence (unified stack)

1. **Refresh the PostgreSQL schema variant** (regenerate after every canonical
   schema change):
   ```bash
   bun scripts/dev/build-postgres-schema.ts          # writes prisma/schema.postgres.prisma
   bun scripts/dev/build-postgres-schema.ts --check  # CI-style staleness gate
   ```
2. **Set secrets** in the project-root `.env`: `POSTGRES_PASSWORD`,
   `RADIUS_REST_SECRET` (48 hex chars), and `HFX_NAS_CREDENTIAL_KEY` (64 hex chars),
   plus the hotspot recovery/credential keys and enforcement cron secret. The
   app and renderer require the NAS credential key. Each ONLINE NAS must have
   its own unique 64-hex RADIUS/CoA secret entered in Admin → Network; configure
   that same value in the router's `/radius` entry and incoming CoA listener.
   The production stack does not read the lab-only `NAS_RADIUS_SECRET`. `REDIS_URL` is wired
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
   for it to exit successfully. The app remains available while the initial
   administrator and NAS are provisioned.
4. **Create the initial administrator** using the bootstrap procedure below.
5. **Create the physical NAS** under Admin → Network. Set its exact IPv4
   RADIUS source address, vendor `MIKROTIK`, status `ONLINE`, and enter a
   unique 64-hex RADIUS/CoA shared secret. The API encrypts it in the NAS row;
   configure the identical value in that router's `/radius` entry and incoming
   CoA listener. Do not reuse another NAS's secret.
6. **Render and start FreeRADIUS**:
   ```bash
   docker compose up -d --force-recreate radius-client-render
   docker compose up -d freeradius hotspot-enforcement fup-reconcile
   ```
   The renderer reads only `ONLINE` `NASDevice` rows, decrypts each shared
   secret using `HFX_NAS_CREDENTIAL_KEY`, rejects duplicate/non-routable
   source addresses and duplicate shared secrets, and writes a mode-0600
   `clients.generated.conf` ignored by Git. FreeRADIUS includes that file,
   validates its runtime configuration, and refuses to start if no client was
   rendered.
7. **Smoke it**: `BASE=http://127.0.0.1:3000 bash scripts/dev/staging-smoke.sh`
   — 11 read-only/auth checks (reachability, staff+customer logins,
   catalogue, authz walls, OTP-echo gate, RADIUS wire pair). Set
   `EXPECT_OTP_ECHO=0` (default) on staging: the register response must NOT
   echo the verification code.

### Create the initial production administrator

The normal stack does not run the demo seed. After step 3 has brought up the
PostgreSQL-backed app (before starting FreeRADIUS), create the first
administrator with the isolated, one-shot bootstrap service:

```bash
# Unified stack:
docker compose --profile bootstrap run --build --rm bootstrap-admin

# Core stack:
docker compose -f infra/production/docker-compose.yml --profile bootstrap run --build --rm bootstrap-admin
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

The FreeRADIUS allowlist is generated from the `ONLINE` NAS rows in
PostgreSQL; there is no checked-in production NAS IP or shared secret. Set
`MWC_RADIUS_NAS_IPV4S` to the comma-separated exact private IPv4 source
addresses of those ONLINE rows before installing the firewall. The default
`10.22.32.1` is only a legacy example and must be verified against the
actual NAS records and packet source seen by FreeRADIUS.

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
docker compose -f infra/production/docker-compose.yml up -d --build app
```

After the app is healthy, bootstrap the first administrator using the
documented production bootstrap procedure, then create the first ONLINE NAS
record in Admin → Network. Set its exact RADIUS source IPv4 and encrypted
CoA/RADIUS credential. Then render the client allowlist and start AAA:

```bash
docker compose -f infra/production/docker-compose.yml up -d --build --force-recreate radius-client-render
docker compose -f infra/production/docker-compose.yml up -d freeradius hotspot-enforcement fup-reconcile
```

After any NAS create/update/disable/delete, repeat the renderer command and
restart FreeRADIUS so its in-memory client registry matches the database.
The renderer is fail-closed: no ONLINE NAS row, plaintext/malformed secret,
duplicate IP or reused per-NAS RADIUS/CoA secret blocks FreeRADIUS startup.

(`migrate deploy` is the audited path — `prisma/migrations/` now carries the
generated init migration, one table per model. `prisma db push` is the
dev-style clone and must NOT be used against a deployment that later runs
`deploy`, or drift accumulates.)

## DB-backed FreeRADIUS clients and runtime configuration

The production `clients.conf` contains only an include for
`clients.generated.conf`. The `radius-client-render` one-shot Compose service
queries PostgreSQL for ONLINE NAS rows, decrypts each `coaSecret` using the
stable `HFX_NAS_CREDENTIAL_KEY`, validates source IPs/vendor/client names and
writes the generated allowlist with mode 0600 into
`infra/freeradius/etc/clients.generated.conf`. This generated file is
Git-ignored and must never be committed, copied into backups, or printed to
logs. The FreeRADIUS container copies the mounted configuration into a
private runtime directory, injects only the REST shared secret into the
virtual server, validates the complete configuration with `freeradius -C`,
then starts the daemon.

After adding, changing, disabling, or removing a NAS in Admin → Network,
reconcile the DB-backed allowlist with the maintenance script. It requires
root, a readable Compose environment file, an existing non-empty generated
allowlist, and an already-running FreeRADIUS service. It serializes concurrent
runs, validates the selected Compose stack, snapshots the current allowlist,
renders the candidate, validates the candidate configuration, restarts
FreeRADIUS, and verifies the daemon's runtime configuration plus UDP 1812 and
1813 listeners. Any failure after candidate installation triggers rollback;
if rollback or recovery readiness fails, the protected snapshot is retained
and the script reports its path for manual recovery.

For the established root Compose stack:

```bash
sudo env \
  MWC_ENV_FILE=/opt/myworldconnect/ISP/.env \
  /opt/myworldconnect/ISP/scripts/maintenance/reconcile-freeradius-clients.sh
```

For the separate core stack, select its Compose file explicitly while keeping
the repository-root environment file:

```bash
sudo env \
  MWC_ENV_FILE=/opt/myworldconnect/ISP/.env \
  MWC_COMPOSE_FILE=infra/production/docker-compose.yml \
  /opt/myworldconnect/ISP/scripts/maintenance/reconcile-freeradius-clients.sh
```

Do not run the renderer and daemon restart as separate manual commands for an
existing installation; that bypasses the reconciliation lock, rollback, and
readiness checks. The host lock serializes reconciliation invocations only;
it does not block concurrent Admin → Network writes. Freeze NAS create,
update, and status changes for the entire reconciliation window, then verify
the intended NAS inventory before resuming edits. If the generated allowlist
does not yet exist or FreeRADIUS is not already running, stop and use a
separately reviewed first-start procedure rather than bypassing these
preconditions.

The rollback snapshot is a transaction-recovery artifact, not a long-term
backup. It is deleted after the new daemon passes configuration and listener
readiness; it is retained only when recovery fails. Readiness does not prove
that a real NAS can authenticate, send accounting, or accept CoA. Those checks
remain mandatory in staging before production sign-off. For a change requiring
a post-reconciliation rollback window, take a separately protected backup
before running the script and define its retention and restore procedure.

**Secret rotation (Runbook §14 gate).** `RADIUS_REST_SECRET` must rotate
on both sides in the same change window: the app environment and the
FreeRADIUS `sites-enabled/heedfx` REST header. For each MikroTik, the
encrypted NAS `coaSecret` is the per-device RADIUS/CoA secret and must match
that router's `/radius` shared secret and incoming CoA configuration. Rotate
one NAS at a time: update the router and Admin → Network record in the same
maintenance window, then reconcile using the script above. Do not reuse
another NAS's secret or any historical lab literal. A one-sided REST secret
edit produces `401 BAD_SHARED_SECRET`; a one-sided NAS secret edit produces
unknown-client drops or failed CoA. The lab procedure
`scripts/dev/rotate-radius-secret.sh` is for the isolated lab stack only.
Flutterwave live keys rotate in the provider dashboard; the platform picks
them up from `.env` at restart.

## What Redis changes (and what it does not)

- Login/register/reset rate limits (`src/lib/rate-limit.ts`) move from
  per-process memory to Redis fixed-window counters (`hfx:rl:*`), so limits
  hold across instances and survive restarts. A Redis outage degrades to the
  in-process store (logged once) rather than locking users out.
- Sessions, wallets, subscriptions — everything financial and lifecycle-related —
  stay in PostgreSQL. Redis holds nothing authoritative (TRD §14.1).

## Verification gates

```bash
python3 scripts/dev/validate-production-stack.py                    # static invariants for both stacks
bash tests/compose-entrypoint-proof.sh                              # runtime secret/URI injection proofs
DATABASE_URL="postgresql://u:p@h:5432/db" bunx prisma validate --schema prisma/schema.postgres.prisma
bun test scripts/dev/unit/                                          # complete unit suite
bash scripts/dev/verify-all.sh                                      # full integration re-baseline (lab profile)
```

Build-context hygiene: `.dockerignore` keeps `.env`, `db/`, `node_modules`
and the other non-build trees out of the build context (the final image only
copies `.next/standalone` + `prisma`, but the CONTEXT would otherwise carry
secrets into daemon cache). The Dockerfile itself is force-included —
excluding it from its own context breaks `docker build` outright.
