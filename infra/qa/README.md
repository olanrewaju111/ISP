# Isolated QA environment

This stack is intentionally separate from the live `heedfx` Compose project:
- Compose project: `mwc-qa`
- PostgreSQL database: `mwc_qa`
- PostgreSQL volume: `mwc-qa_qa_pgdata`
- App: `127.0.0.1:13000`
- PostgreSQL operator port: `127.0.0.1:15432`
- No production proxy, RADIUS listener, customer data, or production secrets are shared.

## Deploy on the host

Run from `/opt/myworldconnect/ISP`. These commands do not recreate or stop production services.

```bash
cd /opt/myworldconnect/ISP
cp infra/qa/.env.qa.example .env.qa
chmod 600 .env.qa
# Replace every REPLACE_WITH value with an independent random secret.
# Example generator (run once per secret):
openssl rand -hex 32
```

Use 48 hex characters for `QA_RADIUS_REST_SECRET`; use 64 hex characters for the other key values. Keep `.env.qa` out of Git and do not copy values from production.

Validate and start only the QA project:

```bash
docker compose --env-file .env.qa -p mwc-qa -f infra/qa/docker-compose.yml config --quiet
docker compose --env-file .env.qa -p mwc-qa -f infra/qa/docker-compose.yml up -d --build
docker compose --env-file .env.qa -p mwc-qa -f infra/qa/docker-compose.yml ps
curl --fail http://127.0.0.1:13000/api/health
```

The QA application is loopback-only. Do not add it to public Nginx, DNS, or firewall ingress.

## Create 30 QA staff identities

The provisioner creates exactly three synthetic identities for each of the ten roles, plus three isolated QA agencies for the AGENT role. It uses unique random passwords, invalid-domain email addresses, and revokes sessions on repeat provisioning. It never reads or writes the production database.

```bash
# Generate a Prisma client for the PostgreSQL schema.
DATABASE_URL='postgresql://mwcqa:<QA_POSTGRES_PASSWORD>@127.0.0.1:15432/mwc_qa' \
  npx prisma generate --schema prisma/schema.postgres.prisma

# Provision. Use the exact same QA password and URL from .env.qa.
set -a; . ./.env.qa; set +a
export DATABASE_URL="postgresql://mwcqa:${QA_POSTGRES_PASSWORD}@127.0.0.1:${QA_POSTGRES_PORT:-15432}/mwc_qa"
export QA_PROVISION_CONFIRM=CREATE_30_QA_USERS
node scripts/qa/provision-staff.mjs
```

The provisioner writes the generated credentials to a new CSV file with mode `0600`. Import it into a password manager and securely delete the CSV. Do not paste credentials into chat, tickets, or logs.

## QA acceptance gates

- Health endpoint returns HTTP 200.
- Exactly three `@mwc.invalid` users exist for each role (30 total).
- Three AGENT users map one-to-one to three active QA agencies.
- All 30 credentials can authenticate over the loopback QA app.
- Role access is checked against server-side authorization, not just hidden navigation.
- Cross-agency access is denied; suspended users cannot authenticate; role/password changes revoke sessions.
- Confirm the production user count and production Compose project remain unchanged.

This is an application QA environment, not a substitute for isolated MikroTik/FreeRADIUS hardware staging.
