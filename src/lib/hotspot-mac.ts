/** Strict validation for a client MAC supplied by the captive-portal NAS redirect. */
export function normalizeHotspotClientMac(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const hex = raw.trim().replace(/[:.\\-\\s]/g, "");
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) return null;
  const canonical = hex.toUpperCase();
  const octets = canonical.match(/.{2}/g);
  if (!octets) return null;
  // Reject all-zero, broadcast and multicast identities. Locally administered
  // unicast MACs remain valid (common with modern mobile devices).
  if (canonical === "000000000000" || canonical === "FFFFFFFFFFFF") return null;
  if ((Number.parseInt(octets[0], 16) & 1) !== 0) return null;
  return octets.join(":");
}
