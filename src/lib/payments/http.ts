/**
 * Mercado Pago's notices, free of Next.js so they run under node --test. Never log or echo the body, the
 * headers or the secret from here.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { bodyTooLarge, MAX_WEBHOOK_BYTES } from "../marketplaces/http";
import type { HandlerResult } from "../marketplaces/http";
import { handleNotice } from "./engine";
import type { PaymentDeps } from "./types";

type Headers = { get(name: string): string | null };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The charge a notice is about, when the notice is really Mercado Pago's; null otherwise. The signature
 * (x-signature: ts=…,v1=…) covers only the id in the address, the request id and the time, so nothing in
 * the body can be trusted.
 */
function signedId(url: URL, headers: Headers, secret: string | undefined): string | null {
  const id = url.searchParams.get("data.id") ?? "";
  if (!secret || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const parts = new Map(
    (headers.get("x-signature") ?? "").split(",").map((part) => {
      const at = part.indexOf("=");
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
    }),
  );
  const ts = parts.get("ts") ?? "";
  const v1 = (parts.get("v1") ?? "").toLowerCase();
  if (!/^\d{1,20}$/.test(ts) || !/^[0-9a-f]{64}$/.test(v1)) return null;
  const requestId = headers.get("x-request-id");
  const rest = `${requestId ? `request-id:${requestId};` : ""}ts:${ts};`;
  // Signed in lower case, says the guide; another project only validated its orders' notices with the id as sent.
  const signed = [id.toLowerCase(), id].some((written) =>
    timingSafeEqual(createHmac("sha256", secret).update(`id:${written};${rest}`).digest(), Buffer.from(v1, "hex")),
  );
  return signed ? id : null;
}

/**
 * Answers 200 once the notice was applied (or is not about a charge of ours). A failure to check it
 * throws, so the route answers with an error and Mercado Pago sends it again; the one-minute routine
 * usually gets there first.
 */
export async function handlePaymentWebhook(address: string, rawBody: string, headers: Headers, deps: PaymentDeps): Promise<HandlerResult> {
  if (bodyTooLarge(headers) || Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_BYTES) {
    return { status: 413, body: { error: "PAYLOAD_TOO_LARGE" } };
  }
  const url = new URL(address);
  const id = signedId(url, headers, deps.env.MERCADOPAGO_WEBHOOK_SECRET);
  if (id === null) return { status: 401, body: { error: "UNAUTHORIZED" } };
  let body: { type?: unknown; data?: { external_reference?: unknown } | null } | null = null;
  try {
    body = JSON.parse(rawBody);
  } catch {
    // Only a hint is read from it.
  }
  if ((url.searchParams.get("type") ?? body?.type) !== "order") return { status: 200, body: { ignored: true } };
  const reference = body?.data?.external_reference;
  await handleNotice(id, typeof reference === "string" && uuid.test(reference) ? reference : undefined, deps);
  return { status: 200, body: { received: true } };
}
