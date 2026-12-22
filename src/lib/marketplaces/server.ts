import "server-only";
import { after } from "next/server";
import { errorCode } from "@/lib/observability/core";
import { logger } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { getAdapter, type AdapterScope, type MarketplaceAdapter } from "./adapter";
import { createCredentialStore, scopedIfoodAdapter, type ConnectDeps } from "./connect";
import { createMarketplaceDb, type JobDeps } from "./process";
import type { Channel } from "./types";

const env = () => process.env as Record<string, string | undefined>;

/** Service-role dependencies of Conectar iFood. Throws when Supabase is not configured. */
export function connectDeps(): ConnectDeps {
  return {
    fetch: (url, init) => fetch(url, init),
    env: env(),
    now: () => Date.now(),
    store: createCredentialStore(serviceClient()),
  };
}

/**
 * The adapter for a restaurant (or a store's restaurant): iFood calls of a restaurant that
 * connected its store (Conectar iFood) use its own authorization, the others the app's token.
 * Without a scope, the app's adapter (no database lookup).
 */
export function adapterFor(channel: Channel, scope?: AdapterScope): MarketplaceAdapter {
  if (channel !== "ifood" || !(scope?.restaurantId || scope?.storeId)) return getAdapter(channel);
  // Looked up even when this server lacks the Conectar iFood keys: a restaurant that connected then
  // waits (unavailable) instead of calling with the app's token, which iFood refuses for its store
  // (a refused new order would not be fetched again).
  return scopedIfoodAdapter(scope, connectDeps());
}

/** Service-role dependencies of the processing services. Throws when Supabase is not configured. */
export function marketplaceDeps(): JobDeps {
  return { db: createMarketplaceDb(serviceClient()), adapterFor };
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
