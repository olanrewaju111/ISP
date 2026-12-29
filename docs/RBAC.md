# RBAC permission source of truth

## Authority

The database-backed RolePermission table is the runtime source of truth for staff authorization:
- `requirePermission` and `assertPermission` resolve the current role grants from the database for each request. Unknown roles and unknown permission codes fail closed.
- `/api/auth/me` returns the same persisted grants used by API guards, and derives console modules from those grants. Navigation remains a presentation hint; it never authorizes an API request.
- Permission changes are applied atomically, audited in the same transaction, and revoke active sessions for every user assigned to the changed role. The new grants apply on the next sign-in.
- The permission catalog is read-only in the console. A permission code must first be implemented and enforced by application code before it can be assigned to a role.
- `SUPER_ADMIN` is an immutable break-glass role. Its wildcard access cannot be reduced through the role editor; role-permission administration is restricted to active Super Admin sessions.

The Role, Permission and RolePermission tables are now operational authorization data rather than a reporting-only mirror. The static policy in `src/lib/rbac.ts` remains the seed/bootstrap baseline and test fixture; it is not consulted by runtime API authorization.

## Seed consistency

prisma/seed.ts imports ROLE_PERMISSION_MAP and expands it through permissionCodesForSeed. SUPER_ADMIN's wildcard is materialized as every permission in the catalog. Missing permission metadata throws during seeding rather than silently omitting a grant.

The catalog includes the runtime-only permissions finance.invoice, fup.write and hotspot.service_bind so the persisted mirror matches the current runtime policy.

## Security tests

scripts/dev/unit/rbac.test.ts covers:
- unknown role denial,
- finance/network/auditor/agent role boundaries,
- SUPER_ADMIN wildcard expansion,
- duplicate-free persisted grants,
- missing catalog metadata rejection.

Do not replace server-side guards with UI module checks. Do not introduce a second static permission map in a route or frontend.
