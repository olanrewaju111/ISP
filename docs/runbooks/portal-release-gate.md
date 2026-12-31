# Customer portal release gate and production deployment

## Release-blocking scope

The following are release blockers: customer portal login, logout/session revocation, authenticated home/services/products loading, and customer voucher redemption. A failed item blocks release even if the production image builds successfully.

The required automated evidence is collected by the `ISP validation` workflow:

| Area | Automated evidence |
|---|---|
| Customer login | Browser journey logs in through the disposable TLS Nginx reverse proxy |
| Origin protection | Same-origin reaches credential validation; cross-origin is rejected |
| Proxy headers | Host / X-Forwarded-Host mismatch and list-valued X-Forwarded-Proto are rejected |
| Session | Browser asserts HttpOnly cookie, authenticated home, cookie clearing and post-logout 401 |
| Authorization | Existing staff role journeys, customer-owned service/voucher checks and cross-account isolation |
| Logout | Successful logout revokes the server-side session; simulated revocation failure must leave the customer authenticated in the UI |
| Voucher redemption | A disposable SOLD voucher is redeemed by its owning customer onto its own active service; replay is rejected |
| Rate limiting | Existing adversarial login/reset rate-limit tests and strict Redis fail-closed tests |
| Diagnostics | Proxy integration checks structured origin-rejection events and confirms test credentials are absent from logs |
| RADIUS | FreeRADIUS lab journey exercises real UDP Access-Accept/Reject and accounting response paths |
| Regression | Full `ISP validation` workflow, TypeScript, unit/integration suites, Docker production build and browser journeys |

The Nginx integration harness is intentionally disposable, loopback-bound and CI-only. It terminates TLS, forwards the browser host and HTTPS protocol to the internal HTTP Next.js listener, and exercises the actual portal login, logout and voucher-redemption routes. Its separate voucher-fixture ingress preserves synthetic test client IPs only to isolate rate-limit buckets; that test-only behavior is not a production proxy configuration. It must not be pointed at production.

## Physical RADIUS acceptance is a separate evidence item

The CI FreeRADIUS test proves the application/FreeRADIUS integration over UDP using a simulated NAS. It does **not** prove the physical RB5009's NAS source address, shared secret, Access-Accept/Reject, Accounting-Response, or RouterOS accounting delivery. The real-router acceptance evidence must be recorded separately before a production release is approved. Never substitute a CI lab result for the physical NAS test.

## Production deployment workflow

The `.github/workflows/production-deploy.yml` workflow is manual-only. It:

1. Requires the exact 40-character release SHA.
2. Refuses a SHA that is not the current `main` head.
3. Requires a successful `ISP validation` run for that exact SHA.
4. Waits at the GitHub `production` environment protection gate.
5. Builds the app image from the exact checked-out SHA and labels it with `org.opencontainers.image.revision`.
6. Replaces only the application container; it does not recreate PostgreSQL, Redis, FreeRADIUS, Nginx, or scheduled workers.
7. Runs HTTPS proxy smoke journeys with both curl and real Chromium: browser login, HttpOnly cookie, protected home/services/products, voucher redemption panel/catalogue loading, logout, and replayed-session denial.
8. Restores the previous application image if the post-deploy health or portal smoke step fails; the deployment remains failed for investigation even if rollback succeeds.

This portal fix has no schema migration. The deployment workflow intentionally does not run schema migrations or alter the production `.env`. In particular, it preserves the existing `AUTH_COOKIE_SECURE=false` setting.

### Required GitHub configuration

Before enabling production deployment, a repository administrator must configure the GitHub `production` environment with:

- Required reviewers (at least one independent approver).
- Prevent self-review, where supported.
- Deployment branch restriction to `main`.
- Environment secrets `PORTAL_SMOKE_EMAIL` and `PORTAL_SMOKE_PASSWORD` for a dedicated, active, non-privileged customer smoke identity with at least one active service line. Do not use a staff account or a real customer's credentials.

The deployment runner must be the self-hosted Linux x64 runner on the production host and must be able to read `/opt/myworldconnect/ISP/.env`, access Docker, and reach `https://portal.int.heedfx.com` through the configured private proxy. The smoke probes bind to the approved infrastructure source address `10.22.32.10` and route the portal hostname to that host's NPM ingress so the private-proxy allowlist is exercised from an approved VLAN identity.

A workflow file referencing an environment does not itself create reviewer protection. Deployment remains blocked until the environment protection rules and secrets above are configured and verified.

## Approval rule

Do not dispatch production deployment until all automated checks are green for the exact main SHA, the live physical RADIUS acceptance evidence is recorded, and the release owner explicitly authorizes the deployment. A failed production smoke check blocks completion and requires investigation; do not weaken origin protection, authorization, or rate limiting to make the smoke pass.
