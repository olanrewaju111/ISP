# syntax=docker/dockerfile:1.7
# Production image — Next.js standalone output (package.json "build" already
# assembles .next/standalone). Prisma client generation runs at build time
# against the PostgreSQL schema variant.
FROM node:22-alpine AS deps
WORKDIR /app
RUN npm install --global npm@11.21.3 --no-audit --no-fund
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund --fetch-retries=5 --fetch-retry-mintimeout=20000 --fetch-retry-maxtimeout=120000 --fetch-timeout=600000

# One-shot migration target (compose `migrate` service): Prisma CLI + the
# prisma/ tree (schema.postgres.prisma + migrations/) — no Next build needed.
# `migrate deploy` is idempotent: first boot applies migrations/, later boots
# exit immediately ("No pending migrations"), so it is safe on every `up`.
FROM deps AS migrate
WORKDIR /app
COPY prisma.config.ts ./
COPY prisma ./prisma
CMD ["npx", "prisma", "migrate", "deploy", "--schema", "prisma/schema.postgres.prisma"]

# Restricted one-shot first-admin utility. It is only exposed through the
# Compose `bootstrap` profile and reuses the app's shared password hash module.
FROM deps AS bootstrap
WORKDIR /app
COPY prisma.config.ts ./
COPY prisma ./prisma
COPY scripts/production/bootstrap-super-admin.mjs ./scripts/production/
COPY src/lib/password-hash.mjs ./src/lib/
COPY src/lib/prisma-client.ts ./src/lib/
RUN DATABASE_URL=file:./.prisma-generate.sqlite.db npx prisma generate --schema prisma/schema.prisma \
 && DATABASE_URL=postgresql://prisma:prisma@127.0.0.1:5432/prisma npx prisma generate --schema prisma/schema.postgres.prisma
CMD ["node", "--import", "tsx", "scripts/production/bootstrap-super-admin.mjs"]

# One-shot renderer for the production FreeRADIUS client allowlist. It
# decrypts each ONLINE NAS's per-record credential and writes a mode-0600
# runtime-only clients file into the shared raddb bind mount.
FROM deps AS radius-config
WORKDIR /app
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
COPY prisma.config.ts ./
COPY prisma ./prisma
COPY scripts/maintenance/render-freeradius-clients.mjs ./scripts/maintenance/
COPY src/lib/prisma-client.ts ./src/lib/
RUN npx prisma generate --schema prisma/schema.prisma \
 && npx prisma generate --schema prisma/schema.postgres.prisma
CMD ["node", "--import", "tsx", "scripts/maintenance/render-freeradius-clients.mjs"]

# Explicit operator-only migration of legacy advertising creatives to SeaweedFS.
# Keep the Prisma 7 adapters and generated clients identical to the app runtime.
FROM oven/bun:1.5.0-alpine AS storage-migrate
WORKDIR /app
ENV NODE_ENV=production
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
COPY scripts/maintenance/migrate-ad-creatives-to-seaweedfs.ts ./scripts/maintenance/
RUN DATABASE_URL=file:./.prisma-generate.sqlite.db bunx prisma generate --schema prisma/schema.prisma \
 && DATABASE_URL=postgresql://build:build@localhost:5432/build bunx prisma generate --schema prisma/schema.postgres.prisma
ENTRYPOINT ["bun", "run", "storage:migrate:seaweedfs"]

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# DATABASE_URL is only needed at runtime; a dummy value satisfies prisma generate.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
RUN npm run build

FROM node:22-alpine AS run
WORKDIR /app
ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision=$VCS_REF
LABEL org.opencontainers.image.source="https://github.com/olanrewaju111/ISP"
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
RUN addgroup -S heedfx && adduser -S heedfx -G heedfx
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/prisma ./prisma
# Ad creatives are written at runtime; the Compose named volume mounts here.
# Pre-create the directory with the unprivileged runtime user's ownership.
RUN mkdir -p /app/public/uploads/ads && chown -R heedfx:heedfx /app/public/uploads
USER heedfx
EXPOSE 3000
# Migrations are applied with `prisma migrate deploy --schema prisma/schema.postgres.prisma`
# before first boot (see infra/production/README.md) — the app starts read-only-safe.
CMD ["node", "server.js"]
