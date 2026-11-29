# Production image — Next.js standalone output (package.json "build" already
# assembles .next/standalone). Prisma client generation runs at build time
# against the PostgreSQL schema variant.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json ./
RUN npm install

# One-shot migration target (compose `migrate` service): Prisma CLI + the
# prisma/ tree (schema.postgres.prisma + migrations/) — no Next build needed.
# `migrate deploy` is idempotent: first boot applies migrations/, later boots
# exit immediately ("No pending migrations"), so it is safe on every `up`.
FROM deps AS migrate
WORKDIR /app
COPY prisma ./prisma
CMD ["npx", "prisma", "migrate", "deploy", "--schema", "prisma/schema.postgres.prisma"]

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# DATABASE_URL is only needed at runtime; a dummy value satisfies prisma generate.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
RUN npx prisma generate --schema prisma/schema.postgres.prisma \
 && npm run build

FROM node:22-alpine AS run
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
RUN addgroup -S heedfx && adduser -S heedfx -G heedfx
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/prisma ./prisma
USER heedfx
EXPOSE 3000
# Migrations are applied with `prisma migrate deploy --schema prisma/schema.postgres.prisma`
# before first boot (see infra/production/README.md) — the app starts read-only-safe.
CMD ["node", "server.js"]
