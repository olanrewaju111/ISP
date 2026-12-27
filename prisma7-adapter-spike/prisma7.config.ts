import { defineConfig } from "@prisma/prisma7/config";

export default defineConfig({
  schema: "prisma/schema.sqlite.prisma",
  datasource: {
    url: process.env.DATABASE_URL ?? "file:./prisma7-adapter-spike.sqlite.db",
  },
});
