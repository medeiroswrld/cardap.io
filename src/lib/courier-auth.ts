import { createHash } from "node:crypto";

// 32 random bytes in base64url = 43 characters. The token itself is never stored or logged: only its hash.
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function parseBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match && TOKEN.test(match[1]) ? match[1] : null;
}

export function courierTokenHash(request: Request): string {
  const token = parseBearer(request.headers.get("authorization"));
  if (!token) throw new Error("COURIER_TOKEN_INVALID");
  return createHash("sha256").update(token).digest("hex");
}
