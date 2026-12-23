import { NextResponse } from "next/server";
import { errorCode } from "@/lib/observability/core";
import { logger, setLogUser, withRequestLogging } from "@/lib/observability/logger";
import { requireMember, serverClient } from "@/lib/supabase/server";
import { invalidateCatalog } from "@/lib/catalog-cache";
import { finishPaymentConnect, takePaymentConnect } from "@/lib/payments/connection";
import { paymentDeps } from "@/lib/payments/server";
import type { PendingConnect } from "@/lib/payments/types";

// Where Mercado Pago sends the owner back (lib/payments/connection.ts, steps 2 and 3). It always goes on
// to the admin, which says how it went (?pix=). Never log the address: it carries the code.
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
    pending = await takePaymentConnect(url.searchParams.get("state"), user.id, deps);
    if (!pending) return go("/gestao?pix=expirado");
    const { supabase } = await requireMember(pending.restaurantId, true);
    const code = url.searchParams.get("code");
    // Without a code the owner did not authorize.
    const result = code ? await finishPaymentConnect(pending, code, deps) : "cancelado";
    if (result === "conectado") await invalidateCatalog(supabase, pending.restaurantId);
    return go(`/gestao/${pending.restaurantId}?pix=${result}`);
  } catch (error) {
    logger.warn("dependency.failed", { operation: "payments.sync", errorCode: errorCode(error) });
    return go(pending ? `/gestao/${pending.restaurantId}?pix=erro` : "/gestao?pix=erro");
  }
}

export const GET = withRequestLogging("/api/payments/mercadopago/callback", handleGET);

// Two calls to Mercado Pago, and its code works only once.
export const maxDuration = 60;
