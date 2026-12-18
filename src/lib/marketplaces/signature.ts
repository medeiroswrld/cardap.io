import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Checks the HMAC-SHA256 (hex) of the exact raw request body against the header,
 * in constant time. Both platforms currently use the same scheme; the parameter
 * is kept so a divergence only touches this function. Never throws.
 */
export function verifySignature(
  rawBody: string,
  header: string | null,
  secret: string,
  scheme: "ifood" | "99food",
): boolean {
  void scheme;
  if (!header || !secret) return false;
  const received = header.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(received)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(received, "hex"));
}
