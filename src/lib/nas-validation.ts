/**
 * Validate the NAS RADIUS/CoA UDP port entered in the network editor.
 * Accept decimal digits only and the complete UDP port range.
 */
export function isValidCoaPort(value: string): boolean {
  if (!/^\d+$/.test(value)) return false;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
