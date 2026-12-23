import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { handleReconcile } from "@/lib/marketplaces/http";
import { reconcileAll } from "@/lib/marketplaces/process";
import { marketplaceDeps } from "@/lib/marketplaces/server";
import { sweepOpenPix } from "@/lib/payments/server";

// Called every minute by Supabase Cron (pg_cron + pg_net) with Bearer CRON_SECRET.
async function handlePOST(request: Request) {
  try {
    const result = await handleReconcile(request.headers.get("authorization"), {
      secret: process.env.CRON_SECRET,
      run: () => {
        // The automatic Pix goes along (it never fails the run): lost notices, expired charges, refunds.
        const pix = sweepOpenPix({ minAgeSeconds: 45, budgetMs: 25_000 });
        return reconcileAll(marketplaceDeps()).finally(() => pix);
      },
      purge: async () => {
        const { data, error } = await serviceClient().rpc("purge_marketplace_events");
        if (error) throw error;
        return Number(data) || 0;
      },
    });
    return Response.json(
      result.status === 401 ? { error: "Entre na sua conta para continuar." } : result.body,
      { status: result.status, headers: noStore },
    );
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/cron/marketplaces-reconcile", handlePOST);

// The run stops starting work after 45 s; pg_net waits 55 s (025).
export const maxDuration = 60;
