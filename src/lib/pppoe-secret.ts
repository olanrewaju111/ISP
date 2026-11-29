// PPPoE dial-in secret generation — customer-plane self-service (Runbook §27).
// The portal lets a customer rotate the PPPoE password on their own line; the
// replacement is generated here, never typed by the user and never accepted as
// input — a generated secret cannot be weak, reused or a previously-leaked one.
import { randomInt } from "node:crypto";

// Unambiguous alphabet: no 0/O/1/l/I — the customer reads this secret off the
// portal screen and types it into a router configuration page, often on a phone.
const ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** CSPRNG dial-in secret. Math.random() is state-recoverable — house doctrine (§9). */
export function generatePppoeSecret(len = 16): string {
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[randomInt(0, ALPHABET.length)];
  return out;
}
