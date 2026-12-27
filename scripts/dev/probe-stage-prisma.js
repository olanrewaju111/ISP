// Legacy standalone-layout probe retained for historical ZCode packaging.
// Prisma 7 no longer emits node_modules/.prisma/client; the generated client
// is now source output under src/generated/prisma and is bundled by Next.
// Use the Prisma 7 adapter smoke tests and production-container CI instead.
console.log("SKIP: legacy node_modules/.prisma probe superseded by Prisma 7 generated-client tests");
