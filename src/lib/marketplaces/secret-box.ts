/**
 * Seals short secrets (a restaurant's platform tokens) for storage: AES-256-GCM with a key derived
 * (HKDF-SHA256) from a server secret, bound to a context (restaurant and field), so a stored value
 * opens only on the server and only for the row and field it was written for. A database dump
 * alone yields no usable token. Format: "v1.<iv>.<ciphertext + tag>", base64url.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const VERSION = "v1";
const INFO = "fomeplay/marketplace-credentials/v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function keyFrom(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), INFO, 32));
}

export function sealSecret(plain: string, secret: string, context: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return [VERSION, iv.toString("base64url"), body.toString("base64url")].join(".");
}

/** The sealed value, or null when it is malformed, altered, or sealed with another key or context. */
export function openSecret(sealed: string | null | undefined, secret: string, context: string): string | null {
  if (typeof sealed !== "string") return null;
  const [version, ivText, bodyText, ...rest] = sealed.split(".");
  if (version !== VERSION || !ivText || !bodyText || rest.length > 0) return null;
  try {
    const iv = Buffer.from(ivText, "base64url");
    const body = Buffer.from(bodyText, "base64url");
    if (iv.length !== IV_BYTES || body.length < TAG_BYTES) return null;
    const decipher = createDecipheriv("aes-256-gcm", keyFrom(secret), iv);
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
