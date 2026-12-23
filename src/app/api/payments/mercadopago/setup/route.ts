import { withRequestLogging } from "@/lib/observability/logger";
import { apiError, noStore } from "@/lib/server-security";
import { serviceClient } from "@/lib/supabase/server";
import { paymentSetup } from "@/lib/payments/setup";

// Which keys and migrations of the menu's payments are still missing: names only (lib/payments/setup.ts).
async function handleGET() {
  try {
    return Response.json(await paymentSetup(process.env, serviceClient()), { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/payments/mercadopago/setup", handleGET);
