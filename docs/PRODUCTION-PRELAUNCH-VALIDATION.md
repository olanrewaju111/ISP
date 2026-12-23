# myWorldConnect Production-Prelaunch Validation Runbook

**Purpose:** validate the single existing production environment before the first real customer is admitted. There is no separate staging server and no live customer traffic is expected. This is a controlled prelaunch exercise, not permission to treat production data, secrets, or network configuration as disposable.

**Release status:** NOT APPROVED FOR CUSTOMER LAUNCH until every mandatory gate in this document has evidence and an owner sign-off.

## Operating rules

1. Use the existing production host only. Do not create a second environment merely to satisfy a staging checklist.
2. Use clearly named internal test accounts, test vouchers, dedicated test devices, and a reserved test NAS identity. Keep test traffic distinguishable in audit, payment, RADIUS, and finance records.
3. Use provider sandbox credentials and test endpoints wherever available. Do not run real-money payment/refund tests without an explicitly approved amount, destination, and reconciliation plan.
4. Never paste secrets, full payment credentials, customer PII, or unredacted environment files into tickets, logs, Git, or chat.
5. Do not run demo seed scripts, destructive resets, `prisma db push`, or ad-hoc SQL against the production database.
6. The unified root Compose stack includes a one-shot Prisma migration service. A normal `docker compose up -d --build` can apply pending migrations. Do not run it until the backup, migration review, and maintenance-window gates below are complete.
7. Do not use `prisma migrate reset`, `docker compose down -v`, volume deletion, forced Git operations, or database rollback migrations as a routine recovery strategy.
8. Keep the candidate code in reviewed pull requests until the release owner explicitly approves the production change window. A green CI run is necessary but does not prove NAS, provider, or physical-client behaviour.

## Gate 0 — establish the actual production baseline

Record the date, operator, host, deployed Git commit, Compose project, active containers, public URL, database type, NAS identity/IP, RouterOS version, FreeRADIUS version, and current customer count.

Run read-only inspection first:

```bash
cd /opt/myworldconnect/ISP
git status --short --branch
git rev-parse HEAD
docker compose ps
docker compose config --quiet
docker volume ls
```

- Confirm the deployed commit and repository state before changing anything.
- Confirm that the expected production stack is the root unified Compose stack; do not mix it with `infra/production/docker-compose.yml` because both declare the same Compose project name.
- Confirm that application, PostgreSQL, Redis, FreeRADIUS, reverse proxy, and the physical MikroTik are reachable as expected.
- Confirm public app access is HTTPS and app/PostgreSQL/Redis/Adminer ports are not publicly exposed. RADIUS UDP 1812/1813 must be restricted to approved NAS source addresses.
- Confirm there are no unknown active subscribers, active subscriptions, payment transactions, or live sessions. If any are found, stop and classify them before tests.
- Do not print environment variable values. Verify required variable names are present without displaying their contents.

**Stop condition:** any unexplained dirty working tree, unknown deployment commit, unexpected container, unknown active session, public database/cache port, or missing backup capability.

## Gate 1 — secrets and configuration readiness

Verify presence and correct injection of the following values without displaying them:

- `POSTGRES_PASSWORD`
- `RADIUS_REST_SECRET` (48 hexadecimal characters; platform ↔ FreeRADIUS REST)
- Per-NAS RADIUS/CoA shared secret (64 hexadecimal characters, unique per NAS, stored encrypted in Admin → Network)
- `HFX_HOTSPOT_RECOVERY_PEPPER`
- `HFX_PORTAL_OTP_PEPPER` (dedicated HMAC key for customer registration/password-reset OTPs)
- `HFX_HOTSPOT_CREDENTIAL_KEY` (base64-encoded 32-byte key)
- `HOTSPOT_ENFORCEMENT_CRON_SECRET`
- Provider credentials for the intended payment rail, initially sandbox/test mode
- `HFX_PUBLIC_BASE_URL` set to the canonical HTTPS origin

Requirements:

- Keep each secret independent; do not reuse RADIUS, recovery, provider, or enforcement secrets.
- Ensure recovery secrets are backed up securely before enabling recovery. Losing or rotating the credential encryption key can make previously issued reconnect credentials unusable.
- Ensure the private `hotspot-enforcement` worker is enabled and the app and worker receive the same enforcement secret.
- Verify Flutterwave/OPay are not unintentionally configured for live money movement during prelaunch tests.
- Confirm webhook signatures and callback URLs are configured for the selected test environment.

**Stop condition:** missing, placeholder, duplicated, exposed, or mismatched secrets; unknown encryption-key custody; or a provider unexpectedly in live mode.

## Gate 2 — database backup and migration review

Before any candidate deployment that can run migrations:

1. Announce a maintenance window and stop test writers/background jobs that could mutate financial or subscription state.
2. Take a PostgreSQL logical backup using the approved credential path. Example (adapt container/service and secret handling to the actual deployment; do not put passwords on the command line):

   ```bash
   umask 077
   mkdir -p /var/backups/myworldconnect
   docker compose exec -T postgres sh -lc 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
     > "/var/backups/myworldconnect/prelaunch-$(date -u +%Y%m%dT%H%M%SZ).dump"
   ```

3. Verify the backup is non-empty and run `pg_restore --list` against the resulting file.
4. Ensure the backup is copied to the approved encrypted/off-host backup destination. A backup on the same disk is not sufficient.
5. Back up the deployment configuration and Compose files through the approved secret-safe process. Never put raw `.env` in Git or ordinary backup storage.
6. Review every migration introduced by the candidate branch, including SQL, indexes, uniqueness constraints, foreign keys, defaults, data backfills, lock duration, and compatibility with the deployed app.
7. Confirm migration ordering and that the generated PostgreSQL schema is current.
8. Agree on recovery: for an unsafe/failed migration, restore the verified pre-change database backup and redeploy the matching previous application image/commit. Do not assume a down migration exists or is safe.

**Stop condition:** no verified off-host backup, failed restore-list check, unreviewed SQL, unresolved migration conflict, or no tested recovery owner.

## Gate 3 — candidate code and CI

For each release candidate:

- Review PR diff against its exact base and head commit.
- Confirm the PR head commit matches the CI run being cited.
- Require PostgreSQL schema consistency, SQLite and PostgreSQL Prisma validation, unit tests, TypeScript, targeted lint, production build, and security-relevant integration tests to pass.
- Treat repository-wide lint warnings/errors separately; do not represent an advisory baseline as a clean lint pass.
- Confirm no test secrets, demo passwords, generated databases, dumps, or production data are committed.
- Confirm all new environment variables are documented in `.env.example` and the Compose runtime.
- Confirm the migration list matches the schema changes.
- Keep the release candidate immutable after approval; any new commit restarts review and CI acceptance.

## Gate 4 — controlled application and database rollout

Only after Gates 0–3 are signed off:

1. Put the application into the agreed maintenance/read-only state if supported; otherwise stop traffic and background workers using the documented procedure.
2. Verify the backup filename, size, restore-list output, and off-host copy.
3. Pull/checkout only the approved immutable commit. Do not deploy a moving branch name.
4. Build the application and infrastructure images.
5. Run the migration service once under observation, or use the unified Compose startup only when the operator has confirmed its migration behaviour and the exact migration set.
6. Inspect migration logs and `_prisma_migrations`; verify each expected migration is applied exactly once and none failed or was edited after application.
7. Start/replace app, FreeRADIUS, and enforcement worker in the documented order.
8. Verify health endpoints, container health, application logs, PostgreSQL connectivity, Redis connectivity, FreeRADIUS startup/config parse, and enforcement-worker activity.
9. Keep external customer acquisition and live payment mode disabled until acceptance tests pass.

Do not run two competing deployment methods or both Compose files.

## Gate 5 — controlled customer and voucher journey

Use only internal test identities and dedicated test MAC addresses:

- Register/login and verify customer contact using the approved test email/SMS route.
- Purchase a voucher through a sandbox payment or a controlled internal issuance path.
- Verify duplicate requests, webhook replay, invalid signature, wrong amount, delayed callback, failed payment, and idempotent settlement.
- Redeem once; verify second redemption is rejected and cannot create a second subscription.
- Authenticate against the actual MikroTik → FreeRADIUS path, not only a mocked REST endpoint.
- Verify active plan, expiry, download/upload allowance, and remaining balance in the captive portal.
- Exercise interim and stop accounting; reconcile octets including gigawords to the subscription balance.
- Recover a lost voucher using verified contact and OTP. Verify generic public responses, rate limits, expiry, lockout, replay prevention, and no original voucher disclosure.
- Rotate/revoke reconnect credentials and verify old credentials cannot authenticate.
- Verify the customer's active plan and balance reflect authoritative accounting rather than stale browser state.

Record timestamps, correlation IDs, anonymized test identities, expected results, actual results, and evidence location.

## Gate 6 — refunds and entitlement enforcement

Use provider sandbox transactions or an explicitly approved low-value controlled test:

- Confirm refund request idempotency and concurrent reservation behaviour.
- Test provider accepted/submitted, rejected, timeout/unknown, duplicate callback, and delayed reconciliation.
- Verify a submitted/accepted request is not represented as money returned until provider confirmation/reconciliation proves it.
- Test amount mismatch: no wallet credit and no voucher activation; refund must reconcile to the captured amount and original method as required.
- Verify refunded/reserved/captured amounts never exceed captured funds.
- Verify refund revokes the relevant voucher, subscription, reconnect credentials, and unused promotional entitlements exactly once.
- Verify consumed promotional usage is not incorrectly deducted or re-granted.
- Verify disconnect jobs are durable, idempotent, leased, retried, and escalated after the configured maximum.
- Verify finance history and audit records expose enough evidence without leaking secrets or internal-only notes.

OPay manual reconciliation must remain in manual review until independently verified evidence is recorded.

## Gate 7 — physical NAS and RADIUS acceptance

Perform with a dedicated test device and the real MikroTik:

- Correct credentials → Access-Accept; wrong password, wrong MAC/device, wrong NAS, expired/revoked credential → Access-Reject.
- Verify PAP and the actual RouterOS CHAP hand-back flow where applicable.
- Verify accounting Start, Interim-Update, duplicate Interim, and Stop. Confirm duplicate accounting is idempotent and usage is reconciled.
- Verify rate-limit, session timeout, idle timeout, and plan expiry enforcement on the router.
- Trigger a refund/revocation while the test device is connected.
- Capture and verify a real Disconnect-ACK and confirm the session disappears from RouterOS.
- Exercise Disconnect-NAK, timeout, unreachable NAS, retry, lease recovery after worker restart, and escalation/manual retry.
- Confirm the platform never marks a disconnect successful solely because a job was queued or an HTTP request was accepted.
- Verify RouterOS REST mutations against the real device: returned record IDs use `.id`, literal `*` is preserved in item paths, and successful DELETE/204 is followed by a fresh read proving the exact session/rule is absent.
- Exercise the three typed REST disconnect paths independently: PPPoE username, HotSpot username, and HotSpot MAC. Confirm a HotSpot MAC disconnect cannot delete a PPP session with a coincidentally matching identity.
- Confirm RADIUS CoA uses the actual `User-Name` plus `Acct-Session-Id`; never substitute a device MAC for the RADIUS username.
- For SOCIAL bundles, confirm the managed IPv4 rules are read-back verified at the head of the RouterOS `forward` chain before existing accept/fasttrack rules. Disable IPv6 on that subscriber path or deploy and verify equivalent IPv6 policy; the current ruleset does not constrain IPv6 and TLS SNI filtering remains best-effort where ECH/CDN behaviour applies.
- Confirm the configured NAS API URL is an HTTPS origin only (no embedded credentials, path, query, or fragment), uses the exact IPv4 literal registered on that NAS row, and has a certificate trusted by the application host with the NAS IP in its SAN. The pinned transport supports a private RFC1918 address only when it exactly matches the registered NAS IP; it rejects hostnames, DNS aliases, alternate addresses and redirects, and TLS verification must remain enabled. Before enabling the API adapter, review and apply the dedicated app-container egress allowlist for only the registered NAS management endpoints (RouterOS REST TCP 443 and the configured CoA UDP port), preserving required Compose database/cache traffic and denying other private/link-local/CGNAT IPv4 egress. The egress script is opt-in, refuses dual-stack app/dependency networks without equivalent IPv6 controls, and must be run against the Compose file actually deployed on the host. Follow `docs/runbooks/nas-managed-hotspot.md` for exact commands and rollback. HTTP Basic credentials must never traverse public plaintext HTTP.

No customer launch while any disconnect path can silently report success without confirmed NAS session termination, or while a SOCIAL bundle is sold as exclusive access on an IPv6-capable path without equivalent IPv6 enforcement.

## Gate 8 — security, resilience, and operational readiness

- Verify role-based access for super admin, finance, network admin, agent, support, and customer.
- Verify IDOR/cross-account access, CSRF/session protections, rate limits, brute-force controls, and safe error messages.
- Verify HTTPS, secure cookies, trusted proxy headers, CORS, CSP/security headers, and firewall exposure.
- Verify PostgreSQL backup restore procedure, disk/volume capacity, monitoring, log retention, alerting, time synchronization, and incident contacts.
- Run bounded load tests with test data only; monitor CPU, memory, database connections, queue depth, RADIUS latency, and packet loss.
- Verify restart/recovery of app, worker, FreeRADIUS, Redis, and PostgreSQL without duplicate financial or entitlement effects.
- Verify support/finance/network staff can identify a test payment, subscription, RADIUS session, refund, and disconnect job end to end.

## Gate 9 — launch authorization

Launch only when all are true:

- All mandatory gates have dated evidence and named sign-off.
- No unresolved critical/high security issue or financial/accounting discrepancy remains.
- No unexplained database migration state, failed background job, or escalated disconnect remains.
- Payment provider live-mode configuration has been explicitly reviewed and verified.
- Customer-facing support, refund, privacy, terms, and incident procedures are ready.
- Monitoring and alerting are active and the on-call owner is identified.
- A final backup exists and the rollback/recovery owner is available.

The release owner must explicitly approve enabling customer onboarding and live payment collection. Until then, keep the service in prelaunch mode.

## Evidence register

Maintain one record per gate with:

| Field | Required value |
| --- | --- |
| Gate | Gate number and title |
| Commit | Exact immutable Git SHA |
| Operator | Person executing the check |
| Date/time | UTC timestamp |
| Test identity | Internal anonymized account/device/NAS |
| Expected | Expected behaviour |
| Actual | Observed behaviour |
| Evidence | Redacted logs, screenshots, query output, provider reference |
| Result | PASS / FAIL / BLOCKED |
| Reviewer | Independent reviewer |
| Notes | Defect, remediation PR, retest reference |

**Current known blockers from the refund/recovery implementation:** PostgreSQL-backed concurrent refund/reconciliation tests; real provider sandbox refund outcomes; real MikroTik/FreeRADIUS CHAP and Disconnect-ACK/NAK/timeout tests; real-client accounting reconciliation; and verification of production secret injection and worker operation. CI success alone does not close these blockers.
