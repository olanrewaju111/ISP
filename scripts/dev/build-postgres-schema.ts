// Production data layer — PostgreSQL schema variant (review item 15).
//
// TRD §16.4: "PostgreSQL shall store transactional business records." The
// canonical development schema (prisma/schema.prisma) targets SQLite so the
// lab profile runs with zero external services. This script derives the
// production variant (prisma/schema.postgres.prisma) from the canonical one:
//   • datasource provider swapped sqlite -> postgresql
//   • a header comment naming the derivation (regenerate after schema edits)
//   • guards that reject SQLite-only constructs that would not port cleanly
// The model block is copied verbatim — String state fields, integer-kobo
// money, Float MB counters and DateTime instants are all portable as-is.
//
// Usage:
//   bun scripts/dev/build-postgres-schema.ts          # write the variant
//   bun scripts/dev/build-postgres-schema.ts --check  # exit 1 if stale
// Verify: DATABASE_URL="postgresql://u:p@h:5432/db" bunx prisma validate \
//   --schema prisma/schema.postgres.prisma
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const SRC = "prisma/schema.prisma";
const OUT = "prisma/schema.postgres.prisma";

const src = readFileSync(SRC, "utf8");

// Guard: nothing SQLite-specific may leak into the generated variant.
const sqliteOnly = [
  { re: /@db\./, why: "SQLite-only native type attribute (@db.*) — remove or port explicitly" },
  { re: /simple-strings|simple_decls/, why: "SQLite-only pragma construct" },
];

for (const g of sqliteOnly) {
  if (g.re.test(src)) {
    console.error(`ABORT: canonical schema contains ${g.why}. Fix prisma/schema.prisma first.`);
    process.exit(1);
  }
}

const header = `// GENERATED from prisma/schema.prisma by scripts/dev/build-postgres-schema.ts — DO NOT EDIT.
// Regenerate after every change to the canonical schema.
// Production data layer (TRD §16.4): PostgreSQL stores the authoritative
// business records; Redis fronts rate-limit counters (REDIS_URL) and is never
// the source of financial truth. Money stays integer kobo; state fields stay
// validated strings (the app-layer enums are unchanged on PostgreSQL).
`;

// Layout guard: the canonical file is header comment -> generator -> datasource
// -> first section banner -> models. The variant keeps every model verbatim and
// swaps the datasource for the postgresql one; BOTH blocks must survive — the
// previous regex strip silently dropped generator+datasource (they sit between
// the header and the first banner), which broke `prisma generate` and
// `prisma migrate *` against this variant (latent: no Docker build ever ran).
const BANNER = "\n// ============================================================";
const firstBanner = src.indexOf(BANNER);
if (firstBanner < 0) {
  console.error("ABORT: first section banner not found — schema layout changed.");
  process.exit(1);
}
const head = src.slice(0, firstBanner);
if (!/generator client \{[^}]*\}/.test(head) || !/datasource db \{[^}]*\}/.test(head)) {
  console.error(
    "ABORT: generator/datasource not found before the first banner — schema layout changed; update this builder.",
  );
  process.exit(1);
}

const out =
  header +
  `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma/postgres"
  moduleFormat = "esm"
}

datasource db {
  provider = "postgresql"
}

` +
  src.slice(firstBanner + 1);

if (process.argv.includes("--check")) {
  if (!existsSync(OUT)) {
    console.error("STALE: prisma/schema.postgres.prisma does not exist — run the builder.");
    process.exit(1);
  }
  const current = readFileSync(OUT, "utf8");
  // Compare only everything after the generated banner (banner dates nothing —
  // content is deterministic, so a straight compare is fine).
  if (current !== out) {
    console.error("STALE: prisma/schema.postgres.prisma differs from the canonical schema — regenerate.");
    process.exit(1);
  }
  console.log("postgres schema variant is up to date");
  process.exit(0);
}

writeFileSync(OUT, out);
console.log(`written ${OUT} (${out.split("\n").length} lines) — validate with:
  DATABASE_URL="postgresql://user:pass@host:5432/db" bunx prisma validate --schema ${OUT}`);
