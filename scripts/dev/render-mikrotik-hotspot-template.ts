// Read-only DB-backed RouterOS login.html renderer.
// bun scripts/dev/render-mikrotik-hotspot-template.ts --code NAS-CODE --portal-origin https://hotspot.int.heedfx.com --output /tmp/login.html
import { chmod, readFile, writeFile } from "node:fs/promises";
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : null;
}
function attr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
try {
  const code = arg("code")?.trim().toUpperCase();
  const raw = arg("portal-origin") ?? process.env.HFX_PUBLIC_BASE_URL ?? "";
  const output = arg("output");
  if (!code || !raw || !output) throw new Error("Required: --code, --portal-origin and --output");
  const origin = new URL(raw);
  if (origin.protocol !== "https:" || origin.hostname.toLowerCase() !== "hotspot.int.heedfx.com" || origin.port !== "" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("portal-origin must be exactly https://hotspot.int.heedfx.com with no port, credentials, path, query or fragment");
  }
  const nas = await db.nASDevice.findUnique({ where: { code } });
  if (!nas || nas.vendor !== "MIKROTIK" || nas.status !== "ONLINE" || !nas.hotspotAddress) {
    throw new Error("NAS must exist in Admin, be ONLINE, be MikroTik and have hotspotAddress configured");
  }
  const template = await readFile("infra/mikrotik/hotspot/login.html", "utf8");
  if (!template.includes("__MWC_NAS_CODE__") || !template.includes("__MWC_PORTAL_ORIGIN__")) {
    throw new Error("Template placeholders missing; refusing partial render");
  }
  await writeFile(output, template.replaceAll("__MWC_NAS_CODE__", attr(nas.code)).replaceAll("__MWC_PORTAL_ORIGIN__", attr(origin.origin)), {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(output, 0o600);
  process.stdout.write(`Rendered ${output} for ${nas.code} (${nas.hotspotAddress}) using ${origin.origin}. Review and upload.\n`);
} finally {
  await db.$disconnect();
}
