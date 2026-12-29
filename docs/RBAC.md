# RBAC permission source of truth

## Authority

The database-backed RolePermission table is the runtime source of truth for staff authorization:
- `requirePermission` and `assertPermission` resolve the current role grants from the database for each request. Unknown roles and unknown permission codes fail closed.
- `/api/auth/me` returns the same persisted grants used by API guards, and derives console modules from those grants. Navigation remains a presentation hint; it never authorizes an API request.
- Permission changes are applied atomically, audited in the same transaction, and revoke active sessions for every user assigned to the changed role. The new grants apply on the next sign-in.
- The permission catalog is read-only in the console. A permission code must first be implemented and enforced by application code before it can be assigned to a role.
- `SUPER_ADMIN` is an immutable break-glass role. Its wildcard access cannot be reduced through the role editor; role-permission administration is restricted to active Super Admin sessions.

The Role, Permission and RolePermission tables are now operational authorization data rather than a reporting-only mirror. The static policy in `src/lib/rbac.ts` remains the seed/bootstrap baseline and test fixture; it is not consulted by runtime API authorization.

## Role invariants

- `SUPER_ADMIN` is immutable and always retains platform-wide access.
- `AGENT` is an external agency-scoped identity. Its only grant is the required `agent.portal` capability; self-scoped API paths also enforce that capability. Remove individual access by suspending or deactivating the user, not by broadening or deleting the role grant.
- `AUDITOR` remains read-only and cannot receive the agency-scoped `agent.portal` capability. The API rejects any write, approve, admin or agent-portal grant even if stale database rows exist.
- Other staff roles can be moderated against the existing permission catalog. Granting a capability does not create a new API capability: application routes must already enforce that permission code.
- User deletion is a soft deactivation (`DEACTIVATED`), preserving the identity and audit history while revoking active sessions. The final active Super Admin cannot be demoted, suspended or deactivated.


## Seed consistency

prisma/seed.ts imports ROLE_PERMISSION_MAP and expands it through permissionCodesForSeed. SUPER_ADMIN's wildcard is materialized as every permission in the catalog. Missing permission metadata throws during seeding rather than silently omitting a grant.

The catalog includes the runtime-only permissions finance.invoice, fup.write and hotspot.service_bind so the persisted mirror matches the current runtime policy.

## Production catalogue provisioning

Use the dedicated provisioner; never run the demo seed against production.

```bash
# Read-only preflight (default; no writes)
bun scripts/production/provision-rbac-catalog.mjs

# Explicitly apply missing catalogue rows
bun scripts/production/provision-rbac-catalog.mjs --apply
```

The first apply creates the canonical role and permission catalogue and baseline grants only when the database contains exactly one `SUPER_ADMIN` role and has zero `Permission` and `RolePermission` rows. It rechecks that condition inside a serializable transaction.

On any already-initialized or partially initialized catalogue, apply is additive for missing Role/Permission rows only. It never changes existing role metadata or grants, never restores revoked permissions, and never creates users or demo data. Review the preflight output and take the normal verified database backup before any production apply. The provisioner writes a system audit event for an apply.

## Security tests

scripts/dev/unit/rbac.test.ts covers:
- unknown role denial,
- finance/network/auditor/agent role boundaries,
- SUPER_ADMIN wildcard expansion,
- duplicate-free persisted grants,
- missing catalog metadata rejection.

Do not replace server-side guards with UI module checks. Do not introduce a second static permission map in a route or frontend.
