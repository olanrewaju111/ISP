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


## Structured application logs

The structured logger writes one JSON event per line to the application container's stdout/stderr. It is disabled by default. Configure these values in the server's untracked `.env` file (never commit real secrets):

```dotenv
HFX_LOG_ENABLED=1
HFX_LOG_REDACT_SENSITIVE=1
HFX_LOG_LEVEL=debug
HFX_LOG_HTTP_ENABLED=1
HFX_LOG_DATABASE_ENABLED=1
HFX_LOG_PROCESS_ENABLED=1
HFX_LOG_CRON_ENABLED=1
HFX_LOG_STACKS=0
HFX_LOG_SERVICE=myworldconnect
```

- `HFX_LOG_ENABLED=1` enables structured logging; `0` disables it.
- `HFX_LOG_LEVEL` accepts `debug`, `info`, `warn`, or `error`.
- Category switches independently enable HTTP, database, process, and cron events.
- `HFX_LOG_REDACT_SENSITIVE=1` is the safe default. Setting it to `0` disables sensitive key and inline credential redaction and can expose passwords, tokens, voucher codes, cookies, session identifiers, and other secrets. Use only for tightly controlled troubleshooting, then restore `1` and restrict/rotate logs created during the opt-out.
- `HFX_LOG_STACKS=1` includes bounded error stack traces. Keep it off in production unless required for incident response.

After changing environment variables, recreate the app container so it receives the new environment:

```bash
cd /opt/myworldconnect/ISP
docker compose up -d --force-recreate app
docker compose ps app
```

### Read logs

Follow the latest 200 lines and continue streaming:

```bash
docker compose logs -f --tail=200 app
```

Include timestamps, or read a recent time window:

```bash
docker compose logs -f --timestamps --tail=200 app
docker compose logs --since=1h app
docker compose logs --since=30m --no-color app
```

Install `jq` once on Ubuntu/Debian to filter the JSON records:

```bash
sudo apt-get update && sudo apt-get install -y jq
```

### Query by category, severity, event, and trace

Docker may prepend metadata to each line, so `jq -R` parses each line independently and ignores non-JSON lines:

```bash
# HTTP request/response events
docker compose logs --no-log-prefix app 2>&1 | jq -R 'fromjson? | select(.category == "http")'

# Database query timings and database warnings/errors
docker compose logs --no-log-prefix app 2>&1 | jq -R 'fromjson? | select(.category == "database")'

# Process and subprocess lifecycle events
docker compose logs --no-log-prefix app 2>&1 | jq -R 'fromjson? | select(.category == "process")'

# Errors across all categories
docker compose logs --no-log-prefix app 2>&1 | jq -R 'fromjson? | select(.level == "error")'

# HotSpot-related event names or categories
docker compose logs --no-log-prefix app 2>&1 | jq -R 'fromjson? | select((.event // "" | ascii_downcase | contains("hotspot")) or (.category // "" | ascii_downcase | contains("hotspot")))'

# Search for a known trace/correlation ID
TRACE_ID="replace-with-trace-id"
docker compose logs --no-log-prefix app 2>&1 | jq -R --arg trace "$TRACE_ID" 'fromjson? | select((.traceId // .correlationId // .mwcTraceId // "") == $trace)'

# Compact output for quick triage
docker compose logs --no-log-prefix app 2>&1 | jq -R 'fromjson? | select(.level == "error") | [.timestamp,.level,.category,.event,.traceId,.correlationId] | @tsv'
```

For a live filtered stream, add `-f` immediately after `logs`, for example:

```bash
docker compose logs -f --no-log-prefix --tail=200 app 2>&1 | jq -R 'fromjson? | select(.level == "error")'
```

### Save and inspect a log window

```bash
sudo install -d -m 0750 /var/log/myworldconnect
docker compose logs --no-color --since=24h app | sudo tee /var/log/myworldconnect/app-$(date +%F-%H%M%S).log >/dev/null
sudo chmod 0640 /var/log/myworldconnect/*.log
```

The file above is a snapshot of the last 24 hours, not a continuous archive. Configure Docker logging-driver rotation or a central log collector for durable retention. Protect exported logs as sensitive operational data even when redaction is enabled.

### Important interpretation notes

- These are application container logs. FreeRADIUS, reverse proxy, cron sidecars, and host services may write to their own containers or system journal; inspect those separately (for example, `docker compose logs -f freeradius` or `sudo journalctl -u isc-stork-server -f` for the Stork service).
- Prisma events record query fingerprints, duration, target, and parameter metadata; raw SQL parameter values are intentionally omitted.
- Not every legacy route, external provider call, worker, cron task, or subprocess is instrumented yet. Absence of an event does not prove the action did not occur.
- Durable database audit records are distinct from stdout/stderr structured logs. The logger is an operational diagnostic stream, not a replacement for audit history.
- The logger is not a general-purpose searchable log database. For long-term querying, retention, alerting, and cross-service correlation, forward JSON stdout/stderr to a protected log collector.
- See [the structured observability runbook](docs/runbooks/structured-observability.md) for instrumentation details and security guidance.
