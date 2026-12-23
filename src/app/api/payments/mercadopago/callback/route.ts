import { NextResponse } from "next/server";
import { errorCode } from "@/lib/observability/core";
import { logger, setLogUser, withRequestLogging } from "@/lib/observability/logger";
import { requireMember, serverClient } from "@/lib/supabase/server";
import { invalidateCatalog } from "@/lib/catalog-cache";
import { finishPaymentConnect, takePaymentConnect } from "@/lib/payments/connection";
import { paymentDeps } from "@/lib/payments/server";
import type { PendingConnect } from "@/lib/payments/types";
import { pixReturnQuery } from "@/lib/pix-state";

// Where Mercado Pago sends the owner back (lib/payments/connection.ts, steps 2 and 3). It always goes on
// to the admin, which says how it went (pixReturnQuery). Never log the address: it carries the code.
async function handleGET(request: Request) {
  const url = new URL(request.url);
  const go = (path: string) => NextResponse.redirect(new URL(path, url.origin));
  let pending: PendingConnect | null = null;
  try {
    const client = await serverClient();
    const {
      data: { user },
    } = await client.auth.getUser();
    if (!user) return go("/login");
    setLogUser(user.id);
    const deps = paymentDeps();
    const state = url.searchParams.get("state");
    pending = await takePaymentConnect(state, user.id, deps);
    if (!pending) return go(`/gestao${pixReturnQuery("expirado", state ? "unknown_state" : "no_state")}`);
    const { supabase } = await requireMember(pending.restaurantId, true);
    const code = url.searchParams.get("code");
    // Without a code the owner did not authorize, or Mercado Pago did not let them.
    if (!code) return go(`/gestao/${pending.restaurantId}${pixReturnQuery("cancelado", url.searchParams.get("error"))}`);
    const { result, reason } = await finishPaymentConnect(pending, code, deps);
    if (result === "conectado") await invalidateCatalog(supabase, pending.restaurantId);
    return go(`/gestao/${pending.restaurantId}${pixReturnQuery(result, reason)}`);
  } catch (error) {
    logger.warn("dependency.failed", { operation: "payments.sync", errorCode: errorCode(error) });
    return go(`/gestao${pending ? `/${pending.restaurantId}` : ""}${pixReturnQuery("erro", (error as { reason?: unknown } | null)?.reason)}`);
  }
}

export const GET = withRequestLogging("/api/payments/mercadopago/callback", handleGET);

// Two calls to Mercado Pago, and its code works only once.
export const maxDuration = 60;
