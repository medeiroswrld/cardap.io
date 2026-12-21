import "server-only";
import { after } from "next/server";
import { errorCode } from "@/lib/observability/core";
import { logger } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { getAdapter } from "./adapter";
import { createMarketplaceDb, type JobDeps } from "./process";

/** Service-role dependencies of the processing services. Throws when Supabase is not configured. */
export function marketplaceDeps(): JobDeps {
  return { db: createMarketplaceDb(serviceClient()), adapterFor: getAdapter };
}

/**
 * Runs platform work after the response is sent (Next.js `after`), so it never delays or fails
 * the response. Failures are logged by code only: no payload, header or secret.
 */
export function afterResponse(work: () => Promise<unknown>) {
  after(async () => {
    try {
      await work();
    } catch (error) {
      logger.warn("dependency.failed", { operation: "marketplace.sync", errorCode: errorCode(error) });
    }
  });
}
