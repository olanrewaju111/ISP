# RBAC permission source of truth

## Authority

The server-side policy in src/lib/rbac.ts is the single source of truth for staff authorization:
- requirePermission and direct assertPermission guards evaluate ROLE_PERMISSION_MAP.
- /api/auth/me returns the same role permission map and modulesForRole output for UI navigation.
- Sidebar modules are presentation hints only; hiding or showing a module never authorizes an API request.
- Unknown roles and unknown permissions fail closed.

The Role, Permission and RolePermission database tables are a persisted mirror used for reporting, administration and seed consistency. They are not an independent authorization source. There is currently no runtime role-permission mutation API; any future role editor must update the authoritative policy through reviewed code/configuration and must not silently mutate only the database mirror.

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
