import { withRequestLogging } from "@/lib/observability/logger";
import { apiError, noStore } from "@/lib/server-security";
import { serviceClient } from "@/lib/supabase/server";
import { paymentDeps } from "@/lib/payments/server";
import { paymentSetup } from "@/lib/payments/setup";

// Anyone may open this address: Mercado Pago and the database are asked at most once a minute.
const FRESH_MS = 60_000;
let last: { at: number; answer: ReturnType<typeof paymentSetup> } | null = null;

// What is wrong with the keys and migrations of the menu's payments: names and codes only (lib/payments/setup.ts).
async function handleGET() {
  try {
    if (!last || Date.now() - last.at > FRESH_MS) last = { at: Date.now(), answer: paymentSetup(paymentDeps(), serviceClient()) };
    return Response.json(await last.answer, { headers: noStore });
  } catch (error) {
    last = null;
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/payments/mercadopago/setup", handleGET);
