# Prisma 7 dual-runtime adapter spike

Isolated compatibility proof only. This package is deliberately not wired into the ISP app, its schemas, migrations, Docker images, or production runtime.

- Prisma ORM 7 CLI: `@prisma/prisma7@7.10.1` (`prisma7` binary).
- Generated client: `@prisma/client@7.10.1`, ESM output per provider.
- Bun + SQLite: `@prisma/adapter-libsql` + `@libsql/client`.
- Node 22 + PostgreSQL: `@prisma/adapter-pg` + `pg`, explicit pool limits.
- Two narrow Prisma CLI transitive overrides are under test: `effect@3.22.1` (the Prisma config dependency pin) and `mysql2@3.25.0` (the Prisma CLI's vulnerable MySQL driver). The latter is the upstream Prisma v7 fix for GHSA-f763-mv98-7rv9. CI must prove the exact resolved graph, Prisma CLI operation, and clean audit; neither override is accepted merely because it is declared.

Run from this directory with Node 22, npm 11.21.3 and Bun:

```sh
npm install --package-lock-only --ignore-scripts --no-audit --no-fund
npm ci
DATABASE_URL='file:./prisma7-adapter-spike.sqlite.db' npm run generate:sqlite
DATABASE_URL='file:./prisma7-adapter-spike.sqlite.db' npm run generate:postgres
npm run smoke:sqlite
PRISMA7_POSTGRES_URL='postgresql://...' npm run smoke:postgres
npm audit --audit-level=moderate
```

The PostgreSQL smoke test uses the Prisma schema to create only its dedicated `AdapterProbe` table in the CI service database. Never point it at a production or shared database.

The CI-generated `package-lock.json` and machine-readable npm audit report are uploaded as run artifacts; the workflow does not push generated files back to the branch.

This spike validates only the isolated adapter/client API: separate SQLite and PostgreSQL schemas, CRUD across DateTime/Float/integer/string fields, query events, transaction rollback (including nested service-helper writes through the caller's TransactionClient), and bounded PostgreSQL pool lifecycle. It does not validate the full application schema, production migrations, production query load, or deployment readiness.
