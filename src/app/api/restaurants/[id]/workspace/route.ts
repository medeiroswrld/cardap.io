import { withRequestLogging } from "@/lib/observability/logger";
import { logger } from "@/lib/observability/logger";
import { errorCode } from "@/lib/observability/core";
import { syncVideoAsset } from "@/lib/sync-video";
import { z } from "zod";
import { requireMember, serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { withCourierRun } from "@/lib/embed";
import { readBilling } from "@/lib/billing-server";
import { allows } from "@/lib/plans";
import { syncRestaurant } from "@/lib/marketplaces/process";
import { afterResponse, marketplaceDeps } from "@/lib/marketplaces/server";
import { isTestRestaurant } from "@/lib/payments/connection";
import { mercadoPagoAvailable } from "@/lib/payments/mercadopago";
import { chargeProblem } from "@/lib/payments/setup";
import { sweepOpenPix } from "@/lib/payments/server";
import { PIX_PROBLEMS, pixOpen } from "@/lib/pix-state";
// external_payload holds only { orderType } (024); kept narrow here too, for rows stored before that.
function withPlatformType<T extends object>(order: T): T {
  const raw = (order as { external_payload?: unknown }).external_payload as { orderType?: unknown } | null | undefined;
  if (!raw) return order;
  return { ...order, external_payload: typeof raw.orderType === "string" ? { orderType: raw.orderType } : null };
}

// Migration 030 not applied yet: payment_status or orders.pix_state is missing.
const beforePix = (error: { code?: string }) => ["PGRST202", "42703"].includes(error.code ?? "");

// Why the latest charge was not created: a help for the owner, whose admin opens without it.
async function lastChargeProblem(orders: Parameters<typeof chargeProblem>[1], connectedAt: string) {
  try {
    return await chargeProblem(serviceClient(), orders, connectedAt);
  } catch {
    logger.warn("dependency.failed", { operation: "supabase.workspace", errorCode: "DATABASE_ERROR" });
    return null;
  }
}

async function handleGET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const id = z.uuid().parse((await params).id);
    const { supabase, role } = await requireMember(id);
    // Effective plan and billing state, computed by the database. Staff only learn the state (they need
    // it to see that orders are paused); the owner also gets the plan and the subscription summary.
    // A failing billing read degrades to profissional/ativo (logged), never to a 500 for the whole admin.
    const { plan, state: billing_state } = await readBilling(id, supabase);
    const [
      restaurant,
      categories,
      products,
      media,
      tables,
      orders,
      options,
      optionLinks,
      zones,
      marketplaceStatus,
      paymentStatus,
      pixProblems,
    ] = await Promise.all([
      supabase.from("restaurants").select("*").eq("id", id).single(),
      supabase
        .from("categories")
        .select("*")
        .eq("restaurant_id", id)
        .order("position"),
      supabase
        .from("products")
        .select("*")
        .eq("restaurant_id", id)
        .eq("archived", false)
        .order("position"),
      supabase
        .from("product_media")
        .select("*")
        .eq("restaurant_id", id)
        .order("created_at", { ascending: false }),
      supabase
        .from("dining_tables")
        .select("*")
        .eq("restaurant_id", id)
        .order("number"),
      supabase
        .from("orders")
        .select(
          "*,dining_tables(number),order_addresses(zone_name,street,number,complement,reference),order_items(*),order_status_events(status,created_at),delivery_runs(status,courier_id,couriers(name))",
        )
        .eq("restaurant_id", id)
        .order("created_at", { ascending: false })
        .limit(200),
      supabase
        .from("product_options")
        .select("*")
        .eq("restaurant_id", id)
        .order("name"),
      supabase
        .from("product_option_links")
        .select("product_id,option_id")
        .eq("restaurant_id", id),
      supabase
        .from("delivery_zones")
        .select("*")
        .eq("restaurant_id", id)
        .order("position"),
      // iFood/99Food links for the board notices ([] without a link).
      supabase.rpc("marketplace_status", { p_restaurant: id }),
      // The restaurant's payment account and the money still to be settled with a customer, whatever the
      // age of the order: its card may no longer be among the 200 above.
      supabase.rpc("payment_status", { p_restaurant: id }),
      supabase
        .from("orders")
        .select("id,number,total_cents,pix_state,payment_method")
        .eq("restaurant_id", id)
        .in("pix_state", PIX_PROBLEMS)
        .order("created_at")
        .limit(20),
    ]);
    if (
      [
        restaurant,
        categories,
        products,
        media,
        tables,
        orders,
        options,
        optionLinks,
        zones,
      ].some((r) => r.error)
    )
      throw new Error("DATABASE_ERROR");
    // Auto-accepted orders skip "aguardando_aceite", so new online orders in
    // "recebido" get the first-order badge too.
    const pendingOnline = (orders.data || []).filter(
      (o) =>
        o.status === "aguardando_pagamento" ||
        o.status === "aguardando_aceite" ||
        (o.status === "recebido" && o.fulfillment !== "mesa"),
    );
    await Promise.all(
      pendingOnline.map(async (order) => {
        // Phone is "" after CRM erasure: nothing to match, so not a first order.
        // Platform orders never take part in customer matching.
        if (order.customer_phone === "" || (order.channel && order.channel !== "propria")) {
          order.first_order = false;
          return;
        }
        const { count, error } = await supabase
          .from("orders")
          .select("id", { count: "exact", head: true })
          .eq("restaurant_id", id)
          .eq("customer_phone", order.customer_phone)
          .not("status", "in", "(recusado,cancelado,aguardando_pagamento)")
          .lt("created_at", order.created_at);
        if (error) throw new Error("DATABASE_ERROR");
        order.first_order = count === 0;
      }),
    );
    if (role === "owner") {
      const pending = (media.data || [])
        .filter(
          (asset) =>
            ["uploading", "processing"].includes(asset.state) &&
            asset.provider_asset_id,
        )
        .slice(0, 5);
      await Promise.all(
        pending.map(async (asset) => {
          try {
            Object.assign(asset, await syncVideoAsset(id, asset));
          } catch (error) {
            logger.warn("video.sync_deferred", {
              operation: "video.sync",
              errorCode: errorCode(error),
            });
          }
        }),
      );
    }
    let metrics: unknown[] = [];
    let photoMetrics: unknown[] = [];
    let feedback: unknown[] = [];
    let pix: unknown = null;
    let coupons: unknown[] = [];
    let origins: unknown[] = [];
    let billing: unknown = null;
    if (role === "owner") {
      // Data of Profissional features is not even read on Essencial.
      const locked = Promise.resolve({ data: [] as never[], error: null });
      const [problem, m, photos, reviews, pixRow, couponRows, originRows, billingRow] = await Promise.all([
        paymentStatus.data?.connected ? lastChargeProblem(orders.data || [], paymentStatus.data.connected_at) : null,
        !allows(plan, "metrics") ? locked : supabase
          .from("video_view_sessions")
          .select(
            "product_id,media_id,media_version,watched_seconds,coverage,qualified,created_at",
          )
          .eq("restaurant_id", id)
          .gte("created_at", new Date(Date.now() - 30 * 86400000).toISOString())
          .limit(10000),
        !allows(plan, "metrics") ? locked : supabase
          .from("photo_view_sessions")
          .select("product_id,photo_url,visible_seconds,qualified,created_at")
          .eq("restaurant_id", id)
          .gte("created_at", new Date(Date.now() - 30 * 86400000).toISOString())
          .order("created_at", { ascending: false })
          .limit(10000),
        !allows(plan, "reviews") ? locked : supabase
          .from("product_feedback")
          .select(
            "id,product_id,liked,comment,comment_hidden,updated_at,products(name)",
          )
          .eq("restaurant_id", id)
          .or("liked.eq.true,comment.neq.")
          .order("updated_at", { ascending: false })
          .limit(200),
        supabase
          .from("restaurant_pix")
          .select("pix_key,merchant_name,merchant_city")
          .eq("restaurant_id", id)
          .maybeSingle(),
        !allows(plan, "coupons") ? locked : supabase
          .from("coupons")
          .select("*")
          .eq("restaurant_id", id)
          .order("created_at", { ascending: false }),
        !allows(plan, "origin") ? locked : supabase
          .from("order_origins")
          .select("*")
          .eq("restaurant_id", id)
          .order("created_at"),
        // Never the Asaas ids: only what the plan screen shows.
        supabase
          .from("restaurant_billing")
          .select("plan,cycle,status,founder,price_cents,current_period_end,overdue_since,cancel_at,pending_plan,pending_cycle")
          .eq("restaurant_id", id)
          .maybeSingle(),
      ]);
      if (m.error || photos.error || reviews.error || couponRows.error || originRows.error)
        throw new Error("DATABASE_ERROR");
      if (problem) paymentStatus.data.problem = problem;
      // The subscription summary is optional here: a failed read must not break the owner's admin.
      if (billingRow.error)
        logger.warn("billing.state_unavailable", { operation: "supabase.billing", errorCode: "DATABASE_ERROR" });
      billing = billingRow.error ? null : billingRow.data;
      coupons = couponRows.data;
      origins = originRows.data;
      // Pix is optional: a failed read must not break the owner's admin.
      if (pixRow.error)
        logger.warn("dependency.failed", {
          operation: "supabase.workspace",
          errorCode: "DATABASE_ERROR",
        });
      metrics = m.data;
      photoMetrics = photos.data;
      feedback = reviews.data;
      pix = pixRow.error ? null : pixRow.data;
    }
    // The link status is optional here: a failed read must not break the board.
    if (marketplaceStatus.error)
      logger.warn("dependency.failed", { operation: "supabase.workspace", errorCode: "DATABASE_ERROR" });
    // The automatic Pix is optional here too, and does not exist before migration 030.
    for (const { error } of [paymentStatus, pixProblems])
      if (error && !beforePix(error))
        logger.warn("dependency.failed", { operation: "supabase.workspace", errorCode: "DATABASE_ERROR" });
    // Same reason as for the platforms, below: an open Pix never depends on the cron alone.
    if ((orders.data || []).some((o) => pixOpen(o.pix_state)))
      afterResponse(() => sweepOpenPix({ restaurantId: id, minAgeSeconds: 30, budgetMs: 10_000 }));
    // An open board doubles as the sync trigger for its own restaurant, after the response, so
    // confirming platform orders never depends on the Supabase cron alone: due auto-accepts, due
    // outbound actions, then the reconcile. SQL claims keep it cheap and idempotent across boards
    // (due rows are claimed once, with backoff; the reconcile runs at most every 5 minutes).
    // Skipped without an active link (a failed status read still tries: the claims decide).
    const links = (marketplaceStatus.data ?? []) as { status?: string }[];
    if (marketplaceStatus.error || links.some((l) => l.status !== "desvinculado"))
      afterResponse(() => syncRestaurant(id, marketplaceDeps()));
    return Response.json(
      {
        restaurant: restaurant.data,
        role,
        billing_state,
        ...(role === "owner" ? { plan, billing } : {}),
        categories: categories.data,
        options: options.data,
        optionLinks: optionLinks.data,
        products: products.data,
        media: media.data,
        tables: tables.data,
        zones: zones.data,
        orders: (orders.data || []).map((order) => withPlatformType(withCourierRun(order))),
        marketplace_status: marketplaceStatus.error ? [] : (marketplaceStatus.data ?? []),
        ...(paymentStatus.error ? {} : { payments: { available: mercadoPagoAvailable(process.env), test: isTestRestaurant(id, process.env), ...paymentStatus.data } }),
        pix_problems: pixProblems.data ?? [],
        metrics,
        photoMetrics,
        feedback,
        pix,
        coupons,
        origins,
      },
      { headers: noStore },
    );
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging(
  "/api/restaurants/[id]/workspace",
  handleGET,
);

// The platform and Pix syncs run after the response.
export const maxDuration = 60;
