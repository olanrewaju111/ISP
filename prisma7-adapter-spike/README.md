# Prisma 7 dual-runtime adapter spike

Isolated compatibility proof only. This package is deliberately not wired into the ISP app, its schemas, migrations, Docker images, or production runtime.

- Prisma ORM 7 CLI: `@prisma/prisma7@7.10.1` (`prisma7` binary).
- Generated client: `@prisma/client@7.10.1`, ESM output per provider.
- Bun + SQLite: `@prisma/adapter-libsql` + `@libsql/client`.
- Node 22 + PostgreSQL: `@prisma/adapter-pg` + `pg`, explicit pool limits.
- A narrow `effect@3.22.1` override is included only to test the current Prisma 7.10.1 CLI dependency graph against the outstanding advisory. CI must prove the actual resolved graph and audit result; the override is not considered accepted merely because it is declared.

Run from this directory with Node 22, npm 11.21.3 and Bun:

```sh
npm ci
DATABASE_URL='file:./prisma7-adapter-spike.sqlite.db' npm run generate:sqlite
DATABASE_URL='file:./prisma7-adapter-spike.sqlite.db' npm run generate:postgres
npm run smoke:sqlite
PRISMA7_POSTGRES_URL='postgresql://...' npm run smoke:postgres
npm audit --audit-level=moderate
```

The PostgreSQL smoke test creates only its dedicated `AdapterProbe` table in the CI service database. Never point it at a production or shared database.

This spike intentionally tests only the adapter/client API, basic CRUD, DateTime/Float/integer/string fields, query events, and bounded PostgreSQL pool lifecycle. It does not validate the full app schema, migrations, transaction behavior, production query load, or deployment readiness.
