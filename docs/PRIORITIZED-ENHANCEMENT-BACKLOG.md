# Prioritized Enhancement Backlog

This document tracks the security and reliability follow-ups identified in the adversarial review. Status is evidence-based: code added to a branch is not treated as complete until the relevant CI and integration gates pass.

## P0 — payment integrity and recoverability

### P0.1 Durable provider-initiation recovery — OPEN
- Persist a durable initiation intent before calling the provider.
- Distinguish definite provider rejection from ambiguous outcomes (timeout, connection reset, process crash after provider acceptance).
- Never blindly create a second checkout for an ambiguous intent.
- Reconcile by the immutable merchant reference through the provider's server-to-server status API.
- Use bounded retries, a lease/claim mechanism, idempotent state transitions, and an operator-visible exception queue.
- Acceptance: crash/timeout injected before send, after provider acceptance, and before local persistence; no duplicate wallet credit, no lost successful payment, no automatic re-initiation while outcome is unknown.

### P0.2 Payment reconciliation — IMPLEMENTED IN PR #118; CI / PROVIDER SANDBOX PENDING
Existing safeguards include provider webhook signature validation, server-to-server verification, amount/currency/reference checks, atomic settlement, duplicate callback handling, and refund reconciliation with reservations.
Remaining:
- PR #118 adds a private five-minute worker for stale INITIATED / PENDING Flutterwave and OPay payments, provider server-to-server verification, CAS leases/cooldowns, and safe atomic settlement.
- Pending/unknown/not-found provider responses remain non-terminal; amount/reference mismatches are audited and never credited.
- Remaining: provider sandbox acceptance and richer finance exception/recovery UX.
- Acceptance: CI is green and provider sandbox confirms success, failure, pending, timeout, mismatch, duplicate and concurrent worker cases.

## P1 — customer operations and release confidence

### P1.1 Mobile funding idempotency — IMPLEMENTED ON THIS BRANCH; CI PENDING
- Server derives an account-scoped digest from a client key; raw keys are not persisted.
- Replays are accepted only for the exact same account, wallet, amount, provider, purpose, and currency.
- Conflicting reuse returns HTTP 409.
- Portal keys persist in sessionStorage and Flutter keys in SharedPreferences, so an unchanged intent reuses the same key across page reloads and app-process restarts. Keys are cleared after a terminal result or a completed initiation with a usable checkout/known pending state.
- Acceptance: same-key concurrent requests create one payment; changed intent with same key conflicts; lost response retry returns the original payment.

### P1.2 Customer session lifecycle — IMPLEMENTED ON THIS BRANCH; CI PENDING
GET/POST /api/mobile/auth/sessions provides owner-scoped session listing, revoke-one and revoke-others, audit records, and rate limits. The Flutter Account tab now exposes signed-in devices, per-device revoke and revoke-others while protecting the current session. Password reset remains the kill-all-sessions path.
- Remaining: staging verification across multiple real devices and device-label quality checks.

### P1.3 Liveness/readiness probes — IMPLEMENTED ON THIS BRANCH; CI PENDING
- /api/live is dependency-free process liveness.
- /api/ready checks primary database readiness and returns 503 when unavailable.
- /api/health remains backward-compatible for existing container health checks.
- Acceptance: production runtime CI validates live and ready responses; dependency outage makes readiness fail without turning liveness into a restart loop.

### P1.4 Flutter CI and ESLint — IMPLEMENTED ON THIS BRANCH; CI PENDING
- Add a Flutter stable-channel analysis and unit-test job, including cryptographically secure funding-key tests.
- Add blocking targeted ESLint for changed server, portal and test modules.
- Acceptance: both jobs pass; repository-wide lint debt is separately measured and progressively made blocking rather than hidden behind a permanently non-blocking baseline.

## P2 — identity and authorization architecture

### P2.1 RBAC permission-source consistency — IMPLEMENTED IN PR #119; CI GREEN
- Runtime guards and /api/auth/me use the static server-side role policy as the authority; UI modules remain navigation hints only.
- Prisma seed now derives persisted RolePermission mirror rows from that same map, expands SUPER_ADMIN wildcard grants, and fails if any permission lacks catalog metadata.
- Added tests for unknown-role denial, sensitive role boundaries, wildcard expansion and missing catalog metadata.
- PR #119 application, infrastructure, unit-test, TypeScript and refund validation CI passed. Existing production DB mirror rows still require an approved seed run to refresh.

### P2.2 Asynchronous scrypt — IMPLEMENTED ON THIS BRANCH; CI PENDING
- Staff and customer password hashing/verification use asynchronous Node scrypt APIs, avoiding synchronous CPU work on the request event loop.
- Legacy SHA-256 verification remains supported for transparent upgrade-on-login.
- Malformed current-format hashes fail closed.
- Acceptance: unit tests, TypeScript, full auth/session concurrency journeys, and production build pass; reset/login compare-and-swap behavior remains intact.

## Cross-cutting hardening — OPEN / CONTINUOUS

- Observability: structured lifecycle events for payment initiation/reconciliation, mobile sessions, OTP provider delivery, RADIUS/NAS/MikroTik and workers; verify redaction and correlation end-to-end.
- Load/concurrency: repeat high-contention funding, settlement, refund, session-cap, voucher and RADIUS accounting journeys against PostgreSQL/Redis.
- Test quality: maintain blocking targeted lint, measure coverage by critical domain, and close route-level negative-path gaps.
- Accessibility: keyboard, screen-reader, contrast, focus, and mobile form validation review across customer and staff journeys.
- Backup/restore: scheduled encrypted off-host backups, integrity verification, restore drills, and documented RPO/RTO evidence.

## Release gates

- No item is production-complete solely because code exists or a pull request is mergeable.
- P0 payment integrity items must pass failure-injection and concurrency tests before release.
- PR CI must be green, including production build and integration journeys.
- Staging must exercise real provider sandbox callbacks and real MikroTik/FreeRADIUS sessions before production rollout.
- Merge and deployment remain explicit approval steps.
