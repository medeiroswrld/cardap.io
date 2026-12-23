import { withRequestLogging } from "@/lib/observability/logger";
import { apiError, noStore } from "@/lib/server-security";
import { bodyTooLarge } from "@/lib/marketplaces/http";
import { handlePaymentWebhook } from "@/lib/payments/http";
import { paymentDeps } from "@/lib/payments/server";

// Mercado Pago says a charge changed (event "Order"). Only the signed id counts: the situation is read
// from Mercado Pago before anything is applied. An error answer makes it send the notice again.
async function handlePOST(request: Request) {
  try {
    // Refuse a declared oversized body before reading it; handlePaymentWebhook checks the read size too.
    if (bodyTooLarge(request.headers))
      return Response.json({ error: "PAYLOAD_TOO_LARGE" }, { status: 413, headers: noStore });
    const result = await handlePaymentWebhook(request.url, await request.text(), request.headers, paymentDeps());
    return Response.json(result.body, { status: result.status, headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/payments/mercadopago/webhook", handlePOST);

export const maxDuration = 60;
