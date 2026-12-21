import { createHash, timingSafeEqual } from "node:crypto";
import { logger, withRequestLogging } from "@/lib/observability/logger";
import { errorCode } from "@/lib/observability/core";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { purgeEventsBestEffort } from "@/lib/marketplaces/http";

const digest = (value: string) => createHash("sha256").update(value).digest();

async function handleGET(request: Request) {
  try {
    const secret = process.env.CRON_SECRET;
    const given = request.headers.get("authorization") ?? "";
    if (!secret || !timingSafeEqual(digest(given), digest(`Bearer ${secret}`)))
      return Response.json({ error: "Entre na sua conta para continuar." }, { status: 401, headers: noStore });
    const { data, error } = await serviceClient().rpc("purge_courier_locations");
    if (error) throw error;
    // Safety net for the 7-day raw marketplace events (the reconcile cron also purges them).
    // Best effort: the courier purge must not fail because of it (e.g. 024 not applied yet).
    const events = await purgeEventsBestEffort(
      () => serviceClient().rpc("purge_marketplace_events"),
      (failure) => logger.warn("dependency.failed", { operation: "marketplace.sync", errorCode: errorCode(failure) }),
    );
    return Response.json({ deleted: data ?? 0, events }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/cron/purge-courier-locations", handleGET);
