import { createDecipheriv } from "node:crypto";
import { chmod, copyFile, lstat, rename, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { PrismaClient } from "../../src/lib/prisma-client.ts";

const PREFIX = "enc:v1:";
const AAD_PREFIX = "myWorldConnect:nas-credential:v1:";
const db = new PrismaClient();

function decryptCoaSecret(value, code, key) {
  if (!value || !value.startsWith(PREFIX)) {
    throw new Error(`NAS ${code} has no encrypted RADIUS shared secret; configure it in Admin → Network`);
  }
  const parts = value.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error(`NAS ${code} has malformed credential ciphertext`);
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error(`NAS ${code} has malformed credential ciphertext`);
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(AAD_PREFIX + code + ":coa", "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

const outputArg = process.argv.indexOf("--output");
const outputPath = outputArg >= 0 ? process.argv[outputArg + 1] : "/runtime/raddb/clients.generated.conf";
if (!outputPath || outputPath.startsWith("--")) throw new Error("--output requires a path");
const keyHex = (process.env.HFX_NAS_CREDENTIAL_KEY ?? "").trim();
if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error("HFX_NAS_CREDENTIAL_KEY must be a 64-character hex key");
const key = Buffer.from(keyHex, "hex");
try {
  const nasRows = await db.nASDevice.findMany({
    where: { status: "ONLINE" },
    select: { code: true, vendor: true, ipAddress: true, coaSecret: true, capabilitiesJson: true },
    orderBy: { code: "asc" },
  });
  if (nasRows.length === 0) throw new Error("No ONLINE NAS records exist; refusing to start production FreeRADIUS without an explicit client allowlist");

  const ips = new Set();
  const secrets = new Set();
  const clientNames = new Set();
  const blocks = [];
  for (const nas of nasRows) {
    let capabilities;
    try {
      capabilities = JSON.parse(nas.capabilitiesJson || "{}");
      // Reject legacy double-encoded JSON rather than letting a string-valued
      // benchSim marker bypass the production exclusion.
      if (typeof capabilities === "string") capabilities = JSON.parse(capabilities);
    } catch {
      throw new Error(`NAS ${nas.code} has malformed capabilitiesJson; refusing to render an ambiguous client record`);
    }
    if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
      throw new Error(`NAS ${nas.code} capabilities must be a JSON object`);
    }
    if (capabilities.benchSim === true) {
      throw new Error(`Bench/simulator NAS ${nas.code} must be OFFLINE before production FreeRADIUS client rendering`);
    }
    if (!/^[A-Z0-9][A-Z0-9._-]{1,59}$/.test(nas.code)) throw new Error(`NAS ${nas.code} has an invalid client identifier`);
    if (isIP(nas.ipAddress) !== 4) throw new Error(`NAS ${nas.code} must use a bare IPv4 RADIUS source address`);
    const octets = nas.ipAddress.split(".").map(Number);
    const [a, b, c, d] = octets;
    const isRfc1918 =
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
    const networkOrBroadcast =
      (a === 10 && ((b === 0 && c === 0 && d === 0) || (b === 255 && c === 255 && d === 255))) ||
      (a === 172 && b === 16 && c === 0 && d === 0) ||
      (a === 172 && b === 31 && c === 255 && d === 255) ||
      (a === 192 && b === 168 && c === 0 && d === 0) ||
      (a === 192 && b === 168 && c === 255 && d === 255);
    if (!isRfc1918 || networkOrBroadcast) {
      throw new Error(`NAS ${nas.code} must use a usable RFC1918 private IPv4 RADIUS source address`);
    }
    if (ips.has(nas.ipAddress)) throw new Error(`Duplicate ONLINE NAS source address ${nas.ipAddress}`);
    ips.add(nas.ipAddress);
    const clientName = "mwc_" + nas.code.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    if (clientNames.has(clientName)) throw new Error(`NAS client name collision for ${nas.code}`);
    clientNames.add(clientName);

    const vendor = String(nas.vendor).toUpperCase();
    if (!["MIKROTIK", "OPNSENSE", "CISCO", "OTHER"].includes(vendor)) {
      throw new Error(`NAS ${nas.code} has an unsupported vendor value`);
    }
    const secret = decryptCoaSecret(nas.coaSecret, nas.code, key);
    if (!/^[0-9a-fA-F]{64}$/.test(secret)) throw new Error(`NAS ${nas.code} RADIUS secret must be 64 hexadecimal characters`);
    const platformSecrets = [
      process.env.HFX_NAS_CREDENTIAL_KEY,
      process.env.RADIUS_REST_SECRET,
    ].filter((value) => typeof value === "string" && value.length > 0)
      .map((value) => value.toLowerCase());
    if (platformSecrets.includes(secret.toLowerCase())) {
      throw new Error(`NAS ${nas.code} reuses a platform security secret; rotate it before rendering`);
    }
    if (secrets.has(secret.toLowerCase())) {
      throw new Error(`NAS ${nas.code} reuses a RADIUS/CoA secret assigned to another NAS; use a unique per-device secret`);
    }
    secrets.add(secret.toLowerCase());
    // The per-NAS encrypted secret is shared by RouterOS /radius and its
    // incoming CoA listener, but is independent of every other NAS.
    const nasType = vendor === "MIKROTIK" ? "mikrotik" : "other";
    const requireMessageAuthenticator = vendor === "MIKROTIK" ? "yes" : "no";
    blocks.push(`client ${clientName} {\n        ipaddr = ${nas.ipAddress}\n        secret = ${secret}\n        shortname = ${nas.code}\n        nas_type = ${nasType}\n        require_message_authenticator = ${requireMessageAuthenticator}\n}`);
  }

  const content = "# Generated from ONLINE NASDevice rows. DO NOT EDIT OR COMMIT.\n" +
    "# Regenerate with the radius-client-render Compose service after NAS changes.\n\n" +
    blocks.join("\n\n") + "\n";
  const tmp = outputPath + ".tmp-" + process.pid;
  let hasPrevious = false;
  try {
    const existing = await lstat(outputPath);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error("RADIUS generated client output must be a regular file");
    hasPrevious = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (hasPrevious) {
    const backupPath = outputPath + ".bak";
    try {
      const backup = await lstat(backupPath);
      if (backup.isSymbolicLink() || !backup.isFile()) throw new Error("RADIUS generated client backup must be a regular file");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const backupTmp = backupPath + ".tmp-" + process.pid;
    await copyFile(outputPath, backupTmp);
    await chmod(backupTmp, 0o600);
    await rename(backupTmp, backupPath);
  }
  try {
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600);
    await rename(tmp, outputPath);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  process.stdout.write(`Rendered ${blocks.length} ONLINE NAS RADIUS clients to protected runtime configuration. No secrets were logged.\n`);
} finally {
  await db.$disconnect();
}
