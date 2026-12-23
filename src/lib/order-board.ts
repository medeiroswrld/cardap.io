import { nextAction, statusLabel, type Fulfillment, type OrderStatus } from "./order-flow";
import { acceptDeadline, deadlineState } from "./marketplaces/status";
import { allows, stateBlocks, type Plan } from "./plans";
import { waitsForPix, type PixState } from "./pix-state";

const OPEN: OrderStatus[] = [
  "aguardando_pagamento",
  "aguardando_aceite",
  "recebido",
  "em_preparo",
  "pronto",
  "saiu_para_entrega",
];
const HISTORY: OrderStatus[] = ["entregue", "recusado", "cancelado"];

// Columns that only exist for online orders are hidden while empty.
const ONLINE_ONLY: OrderStatus[] = ["aguardando_pagamento", "aguardando_aceite", "saiu_para_entrega"];
export function boardColumns(orders: { status: string }[], history: boolean) {
  if (history) return HISTORY;
  return OPEN.filter(
    (column) => !ONLINE_ONLY.includes(column) || orders.some((o) => o.status === column),
  );
}

export function columnTitle(column: OrderStatus) {
  return column === "aguardando_aceite"
    ? "Aguardando aceite"
    : statusLabel(column, "mesa");
}

export type ModalKind = "accept" | "refuse" | "cancel" | "preparing" | "confirm";

export function modalKind(from: OrderStatus, to: OrderStatus): ModalKind {
  if (to === "recusado") return "refuse";
  if (to === "cancelado") return "cancel";
  if (from === "aguardando_aceite" && to === "recebido") return "accept";
  if (to === "em_preparo") return "preparing";
  return "confirm";
}

export function minutesWaiting(createdAt: string, now: number) {
  return Math.max(0, Math.floor((now - Date.parse(createdAt)) / 60000));
}

type BoardOrder = {
  id: string;
  status: string;
  fulfillment: string;
  run_id?: string | null;
  run_status?: string | null;
  courier_id?: string | null;
  channel?: string | null;
  external_logistics?: boolean | null;
};

// Courier shape returned by GET /couriers (only what the board needs).
export type BoardCourier = { id: string; name: string; phone: string | null; active: boolean };

const OPEN_RUN = ["atribuida", "em_rota"];

// "Despachar" is the primary action of a ready delivery order that has no run yet,
// as long as there is at least one active courier to choose.
export function canDispatch(order: BoardOrder, couriers: { active: boolean }[]) {
  return (
    !collectsOnPlatform(order) &&
    order.fulfillment === "entrega" &&
    order.status === "pronto" &&
    !order.run_id &&
    couriers.some((c) => c.active)
  );
}

// Other ready delivery orders that can ride in the same run.
export function dispatchCandidates<T extends BoardOrder>(orders: T[], exceptId: string): T[] {
  return orders.filter(
    (o) =>
      o.id !== exceptId &&
      !collectsOnPlatform(o) &&
      o.fulfillment === "entrega" &&
      o.status === "pronto" &&
      !o.run_id,
  );
}

// Couriers that already have an open run ("em rota"): they cannot take another one.
export function busyCourierIds(orders: BoardOrder[]) {
  return new Set(
    orders
      .filter((o) => o.courier_id && o.run_status && OPEN_RUN.includes(o.run_status))
      .map((o) => o.courier_id as string),
  );
}

// "Desfazer" exists only until the courier leaves.
export function canUnassign(order: BoardOrder) {
  return !!order.run_id && order.run_status === "atribuida" && order.status === "pronto";
}

export type CardAlert = { kind: "atrasado" | "sem_sinal" | "problema"; courierId: string; orderId?: string };

// Alerts that belong on one card: its own (late, problem) plus the courier's "sem sinal".
// The courier tag only applies to cards still in an open run (pronto/saiu_para_entrega with a run), never finished orders.
export function alertsForOrder(
  alerts: CardAlert[],
  order: { id: string; courier_id?: string | null; status?: string; run_id?: string | null },
) {
  const kinds = new Set<CardAlert["kind"]>();
  const inOpenRun = !!order.run_id && (order.status === "pronto" || order.status === "saiu_para_entrega");
  for (const a of alerts) {
    if (a.orderId === order.id) kinds.add(a.kind);
    else if (a.kind === "sem_sinal" && inOpenRun && a.courierId === order.courier_id) kinds.add(a.kind);
  }
  return [...kinds];
}

export const alertLabels: Record<CardAlert["kind"], string> = {
  atrasado: "Atrasado",
  sem_sinal: "Sem sinal do entregador",
  problema: "Problema na entrega",
};

// ---- Platform orders (iFood, 99Food). Own orders (channel 'propria' or absent) get null/false everywhere.
export type PlatformChannel = "ifood" | "99food";
export const channelNames: Record<PlatformChannel, string> = { ifood: "iFood", "99food": "99Food" };

type ChannelOrder = { channel?: string | null };
export function platformChannel(order: ChannelOrder): PlatformChannel | null {
  return order.channel === "ifood" || order.channel === "99food" ? order.channel : null;
}

// Delivered by the platform's own courier: the board stops at "pronto" (NULL counts as false).
export function collectsOnPlatform(order: ChannelOrder & { external_logistics?: boolean | null; fulfillment: string }) {
  return !!platformChannel(order) && order.external_logistics === true && order.fulfillment === "entrega";
}

export function waitingPickupLabel(
  order: ChannelOrder & { external_logistics?: boolean | null; fulfillment: string; status: string },
) {
  const channel = platformChannel(order);
  return channel && order.status === "pronto" && collectsOnPlatform(order)
    ? `Aguardando coleta (${channelNames[channel]})`
    : null;
}

// The board's main step: none while a platform courier is coming (the platform concludes the order) or
// while the order waits for a Pix that confirms itself (the card shows "Conferir Pix" instead).
export function boardNextAction(
  order: ChannelOrder & {
    external_logistics?: boolean | null;
    fulfillment: Fulfillment;
    status: OrderStatus;
    pix_state?: PixState | null;
  },
) {
  if (collectsOnPlatform(order) && (order.status === "pronto" || order.status === "saiu_para_entrega")) return null;
  if (waitsForPix(order)) return null;
  const next = nextAction(order.status, order.fulfillment);
  // The money is in, only not the amount of the order.
  return next && order.status === "aguardando_pagamento" && order.pix_state === "divergente"
    ? { ...next, label: "Confirmar pedido" }
    : next;
}

export function platformBadge(order: ChannelOrder & { external_display_id?: string | null }) {
  const channel = platformChannel(order);
  if (!channel) return null;
  return { name: channelNames[channel], displayId: order.external_display_id ? `#${order.external_display_id}` : null };
}

export function scheduledLabel(order: ChannelOrder & { scheduled_for?: string | null }, timeZone?: string) {
  if (!platformChannel(order) || !order.scheduled_for) return null;
  const time = new Date(order.scheduled_for).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone });
  return `Agendado para ${time}`;
}

// The platform's own order type (external_payload keeps only { orderType }), shown only when it is
// neither plain delivery nor takeout.
const ORIGINAL_TYPES: Record<string, string | null> = { DELIVERY: null, TAKEOUT: null, INDOOR: "Consumo no local" };
export function originalTypeLabel(order: ChannelOrder & { external_payload?: unknown }) {
  if (!platformChannel(order)) return null;
  const payload = order.external_payload as { orderType?: unknown } | null | undefined;
  const type = typeof payload?.orderType === "string" ? payload.orderType.trim() : "";
  if (!type) return null;
  return Object.hasOwn(ORIGINAL_TYPES, type) ? ORIGINAL_TYPES[type] : type.slice(0, 40);
}

export function onlinePaymentLabel(channel: PlatformChannel) {
  return `Pago online no ${channelNames[channel]}`;
}

type DeadlineOrder = ChannelOrder & { id: string; status: string; created_at: string; external_created_at?: string | null };

// Deadlines count from the platform placement time (external_created_at), falling back to created_at.
function deadlineOf(order: DeadlineOrder) {
  const channel = platformChannel(order);
  if (!channel || order.status !== "aguardando_aceite") return null;
  return { channel, deadline: acceptDeadline(order.external_created_at || order.created_at, channel) };
}

// Screen readers hear the countdown only when its state changes, never every second.
export function countdownAnnouncement(order: DeadlineOrder, now: number) {
  const c = acceptCountdown(order, now);
  const channel = platformChannel(order);
  if (!c || !channel || c.state === "ok") return "";
  return c.state === "expired"
    ? `Prazo do ${channelNames[channel]} esgotado para o pedido`
    : `Prazo do ${channelNames[channel]} acabando: aceite ou recuse o pedido`;
}

export function acceptCountdown(order: DeadlineOrder, now: number) {
  const d = deadlineOf(order);
  if (!d) return null;
  const state = deadlineState(new Date(now), d.deadline);
  if (state === "expired") return { state, label: `Prazo do ${channelNames[d.channel]} esgotado` };
  const seconds = Math.ceil((d.deadline.getTime() - now) / 1000);
  return { state, label: `Aceite em ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` };
}

// Platform orders past the warning mark (3 minutes left, or expired): the alert plays once more for each.
export function deadlineWarningIds(orders: DeadlineOrder[], now: number) {
  return orders.filter((o) => (acceptCountdown(o, now)?.state ?? "ok") !== "ok").map((o) => o.id);
}

export function autoAcceptedIds(orders: (ChannelOrder & { id: string; auto_accepted?: boolean })[]) {
  return orders.filter((o) => platformChannel(o) && o.auto_accepted === true).map((o) => o.id);
}

// " Responda até 18:09." for a customer's dispute: without an answer the platform applies its own
// timeout action (often a refund). Empty when the platform sent no deadline.
export function answerDeadline(expiresAt: string | null | undefined, timeZone?: string): string {
  const at = Date.parse(expiresAt ?? "");
  if (Number.isNaN(at)) return "";
  const time = new Date(at).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone });
  return ` Responda até ${time}.`;
}

// ---- Cancellation requests (orders.cancel_request, see apply_platform_event in 024).
type CancelOrder = ChannelOrder & {
  cancel_request?: { kind?: string | null; reason?: string | null; platform_reason?: string | null } | null;
};
export type CancelRequestKind = "customer" | "merchant" | "merchant_refused";
export function cancelRequestKind(order: CancelOrder): CancelRequestKind | null {
  if (!platformChannel(order) || !order.cancel_request) return null;
  const kind = order.cancel_request.kind;
  // An early refusal (the platform's answer seen before any request of ours) stays hidden.
  if (kind === "merchant_refused" && (order.cancel_request as { early?: unknown }).early === true) return null;
  if (kind === "merchant" || kind === "merchant_refused") return kind;
  return kind ? null : "customer";
}

// A restaurant cancellation with no platform answer after 15 minutes. Nothing closes it on its
// own (SQL never cancels without the platform): staff check the portal and decide on the card.
export const STALE_CANCEL_MS = 15 * 60_000;
type StaleOrder = CancelOrder & {
  id: string;
  number: number | string;
  status: string;
  cancel_request?: (CancelOrder["cancel_request"] & { requested_at?: string | null }) | null;
};
export function isStaleCancel(order: StaleOrder, now: number) {
  if (cancelRequestKind(order) !== "merchant" || !OPEN_STATUSES.has(order.status)) return false;
  const at = Date.parse(order.cancel_request?.requested_at ?? "");
  return Number.isFinite(at) && now - at >= STALE_CANCEL_MS;
}
export function staleCancelText(order: StaleOrder) {
  const channel = platformChannel(order);
  return `Sem resposta do ${channel ? channelNames[channel] : "app"} há 15 min — confira no portal`;
}
// One board alert per order: `seen` holds the ids already alerted (the caller keeps it).
export function staleCancelNotices(orders: StaleOrder[], now: number, seen: Set<string>): PlatformNotice[] {
  const out: PlatformNotice[] = [];
  for (const o of orders) {
    if (seen.has(o.id) || !isStaleCancel(o, now)) continue;
    seen.add(o.id);
    out.push({ id: `stale:${o.id}`, text: `Pedido #${o.number}: ${staleCancelText(o)}.` });
  }
  return out;
}

// Delivered by the platform's courier, but the platform never concluded it: a manual way out.
export function canMarkDelivered(order: ChannelOrder & { external_logistics?: boolean | null; fulfillment: string; status: string }) {
  return collectsOnPlatform(order) && (order.status === "pronto" || order.status === "saiu_para_entrega");
}

const OPEN_STATUSES = new Set<string>(OPEN);
const BEFORE_KITCHEN = new Set(["aguardando_pagamento", "aguardando_aceite"]);

type WatchedOrder = CancelOrder & { id: string; number: number | string; status: string; cancellation_reason?: string | null };
export type PlatformWatch = Map<string, { status: string; cancelKind: CancelRequestKind | null }>;
export type PlatformNotice = { id: string; text: string };

/**
 * Board alerts for what the platform decided on its own: an open order cancelled by the platform
 * or the customer, and a restaurant cancellation the platform refused. `previous` is null on the
 * first load (nothing alerts then); each change alerts once, as it is seen.
 * A cancellation the restaurant itself asked for is not news when it lands.
 */
export function watchPlatformOrders(previous: PlatformWatch | null, orders: WatchedOrder[]) {
  const next: PlatformWatch = new Map();
  const notices: PlatformNotice[] = [];
  for (const order of orders) {
    const channel = platformChannel(order);
    if (!channel) continue;
    const cancelKind = cancelRequestKind(order);
    next.set(order.id, { status: order.status, cancelKind });
    const before = previous?.get(order.id);
    if (!before) continue;
    const name = channelNames[channel];
    if (order.status === "cancelado" && OPEN_STATUSES.has(before.status) && before.cancelKind !== "merchant") {
      const reason = order.cancellation_reason?.trim().replace(/[.!]+$/, "") || "sem motivo informado";
      const separate = BEFORE_KITCHEN.has(before.status) ? "" : " Separe o pedido se já estiver em preparo.";
      notices.push({ id: `cancel:${order.id}`, text: `Pedido #${order.number} do ${name} cancelado: ${reason}.${separate}` });
    } else if (cancelKind === "merchant_refused" && before.cancelKind !== "merchant_refused" && OPEN_STATUSES.has(order.status)) {
      const why = order.cancel_request?.platform_reason?.trim();
      notices.push({
        id: `refused:${order.id}`,
        text: `O ${name} recusou o cancelamento do pedido #${order.number}.${why ? ` ${why}` : ""}`,
      });
    }
  }
  return { next, notices };
}

// marketplace_status rows (workspace response).
export type MarketplaceLink = {
  channel: PlatformChannel;
  external_store_id: string;
  status: "ativo" | "erro" | "desvinculado";
  last_event_at?: string | null;
  last_error?: string | null;
  pending_orders: number;
  failed_orders: number;
};

export function hasActiveLink(links: MarketplaceLink[]) {
  return links.some((l) => l.status !== "desvinculado");
}

export function platformNotices(links: MarketplaceLink[]) {
  const notices: string[] = [];
  for (const l of links) {
    if (l.status === "desvinculado") continue;
    const name = channelNames[l.channel];
    if (l.pending_orders > 0) notices.push(`Pedido do ${name} chegando…`);
    if (l.failed_orders > 0) notices.push(`Um pedido do ${name} não pôde ser importado. Confira no portal do ${name}.`);
  }
  return notices;
}

// Linked store outside the plan (or billing blocked): orders keep arriving, with a fixed notice.
export function planBanner(links: MarketplaceLink[], plan: Plan, billingState: string) {
  const active = links.filter((l) => l.status !== "desvinculado");
  if (!active.length || (allows(plan, "marketplace_orders") && !stateBlocks(billingState))) return null;
  const names = [...new Set(active.map((l) => channelNames[l.channel]))].join(" e ");
  return `Os pedidos do ${names} continuam entrando. Regularize o plano Profissional para manter a integração.`;
}
