import "server-only";
import { logFailure } from "@/lib/observability/logger";
import { orderTxid, pixHelpLink, pixPayload, pixReceiptLink } from "@/lib/pix";
import { paidByCard, pixCustomerNote, waitsForPix, type PixState } from "@/lib/pix-state";
import type { serviceClient } from "@/lib/supabase/server";

type Client = ReturnType<typeof serviceClient>;
type PaidOrder = { id: string; number: number; status: string; payment_method: string | null; total_cents: number };

/**
 * What the customer pays on the menu and who to call about it; null when the order is paid some other way.
 * The automatic Pix brings its own code and the card its page at the provider, both with the time left. With
 * the fixed key the code is made here and the customer sends the receipt.
 */
export async function paymentForCustomer(client: Client, restaurantId: string, order: PaidOrder) {
  const card = paidByCard(order);
  if (order.payment_method !== "pix" && !card) return null;
  // Read apart from the order: the column only exists after migration 030 (42703 until then). Any other
  // failure ends the answer: taken for "no automatic Pix", it would show the fixed key next to a live QR.
  const { data: row, error } = await client.from("orders").select("pix_state").eq("id", order.id).maybeSingle();
  if (error && error.code !== "42703") throw error;
  const pix_state: PixState | null = row?.pix_state ?? null;
  const waiting = order.status === "aguardando_pagamento";
  if (!waiting && !pixCustomerNote({ status: order.status, pix_state }, "")?.help) return { pix_state };
  const automatic = card || (pix_state !== null && pix_state !== "manual");
  const none = Promise.resolve({ data: null, error: null });
  const [charge, key, restaurant] = await Promise.all([
    waitsForPix({ status: order.status, pix_state })
      ? client.from("order_payments").select("qr_code,external_id,expires_at").eq("order_id", order.id).maybeSingle()
      : none,
    waiting && !automatic
      ? client.from("restaurant_pix").select("pix_key,merchant_name,merchant_city").eq("restaurant_id", restaurantId).maybeSingle()
      : none,
    client.from("restaurants").select("name,phone").eq("id", restaurantId).single(),
  ]);
  for (const read of [charge, key, restaurant]) if (read.error) logFailure(read.error, "supabase.orders");
  const name = restaurant.data?.name ?? "";
  const phone = restaurant.data?.phone;
  const message = { phone: phone ?? "", number: order.number, totalCents: order.total_cents, restaurantName: name, card };
  const answer = {
    pix_state,
    restaurant_name: name,
    // Counted here: the phone's clock may be wrong. Negative: how long ago the time ended.
    pix_seconds_left: charge.data ? Math.round((Date.parse(charge.data.expires_at) - Date.now()) / 1000) : null,
    pix_whatsapp: !phone ? null : automatic ? pixHelpLink(message) : pixReceiptLink(message),
  };
  if (card)
    return {
      ...answer,
      // A refused card ended its page: another try gets another one.
      card_url: pix_state === "pendente" ? (charge.data?.qr_code ?? null) : null,
      card_opened: Boolean(charge.data?.external_id),
    };
  return {
    ...answer,
    // Amount comes from the order saved by the server, never from the client.
    pix_code: automatic
      ? (charge.data?.qr_code ?? null)
      : key.data
        ? pixPayload({
            key: key.data.pix_key,
            name: key.data.merchant_name,
            city: key.data.merchant_city,
            amountCents: order.total_cents,
            txid: orderTxid(order.number),
          })
        : null,
  };
}
