import { z } from "zod";
import type { OrderStatus } from "./order-flow";
import { normalizePhone } from "./phone";
import { allows, type Plan } from "./plans";
import { money } from "./utils";

// Shapes of the JSON returned by couriers_live() (migration 023_couriers.sql).
export type LiveOrder = {
  id: string;
  number: number;
  status: OrderStatus;
  created_at: string;
  estimate_minutes: number | null;
  out_at: string | null;
  delivery_issue: string | null;
  zone_name: string | null;
};
export type LiveRun = {
  id: string;
  status: "atribuida" | "em_rota" | string;
  started_at: string | null;
  orders: LiveOrder[];
};
export type LiveCourier = {
  id: string;
  name: string;
  last_lat: number | null;
  last_lng: number | null;
  last_seen_at: string | null;
  run: LiveRun | null;
};
export type CouriersLive = {
  restaurant: { lat: number | null; lng: number | null };
  couriers: LiveCourier[];
  trails: { run_id: string; points: [number, number][] }[];
};

export type CourierAlert = { kind: "atrasado" | "sem_sinal" | "problema"; courierId: string; orderId?: string };

const NO_SIGNAL_MS = 3 * 60 * 1000;

// What the courier does about the payment at the door. pix_paid (courier_me) is true only for an
// order paid in advance through the menu; any other Pix order is charged on delivery.
export function chargeText(order: {
  payment_method: string | null;
  total_cents: number;
  change_for_cents: number | null;
  pix_paid: boolean;
  cash_due_cents?: number | null;
}): string {
  if (order.payment_method === "online") return "Pago online na plataforma: não cobrar";
  // It only goes to the kitchen, and so to the courier, after it was paid.
  if (order.payment_method === "cartao_online") return "Cartão: já pago pelo cardápio, não cobrar";
  if (order.payment_method === "pix")
    return order.pix_paid ? "Pix: já pago" : `Cobrar ${money(order.total_cents)} no Pix`;
  if (order.payment_method === "cartao") return `Cobrar ${money(order.total_cents)} na maquininha`;
  if (order.payment_method !== "dinheiro") return "Pagamento: no local";
  const due = order.cash_due_cents ?? order.total_cents;
  const change = order.change_for_cents;
  const bring = change && change > due ? `: levar ${money(change - due)}` : "";
  return `Cobrar ${money(due)} em dinheiro${change ? ` (troco para ${money(change)}${bring})` : ""}`;
}

// "Chega até": created_at + the order's estimate.
export function expectedBy(order: Pick<LiveOrder, "created_at" | "estimate_minutes">): Date | null {
  if (order.estimate_minutes == null) return null;
  const created = new Date(order.created_at).getTime();
  if (Number.isNaN(created)) return null;
  return new Date(created + order.estimate_minutes * 60000);
}

export function isLate(order: LiveOrder, now: Date): boolean {
  if (order.status !== "saiu_para_entrega") return false;
  const expected = expectedBy(order);
  return expected !== null && now.getTime() > expected.getTime();
}

export function isNoSignal(lastSeenAt: string | null, runStatus: string, now: Date): boolean {
  if (runStatus !== "em_rota") return false;
  if (!lastSeenAt) return true;
  const seen = new Date(lastSeenAt).getTime();
  if (Number.isNaN(seen)) return true;
  return now.getTime() - seen > NO_SIGNAL_MS;
}

export function alertsFor(courier: LiveCourier, now: Date): CourierAlert[] {
  const run = courier.run;
  if (!run) return [];
  const alerts: CourierAlert[] = [];
  for (const order of run.orders) {
    if (isLate(order, now)) alerts.push({ kind: "atrasado", courierId: courier.id, orderId: order.id });
    if (order.delivery_issue) alerts.push({ kind: "problema", courierId: courier.id, orderId: order.id });
  }
  if (isNoSignal(courier.last_seen_at, run.status, now)) alerts.push({ kind: "sem_sinal", courierId: courier.id });
  return alerts;
}

export function settlementText(s: {
  deliveries: number;
  fees_cents: number;
  cash_received_cents: number;
  cash_to_return_cents: number;
  fee_per_delivery_cents: number;
}): string {
  const noun = s.deliveries === 1 ? "entrega" : "entregas";
  const settle =
    s.cash_to_return_cents < 0
      ? `pagar ao motoboy ${money(-s.cash_to_return_cents)}`
      : `devolver ${money(s.cash_to_return_cents)}`;
  return [
    `${s.deliveries} ${noun} × ${money(s.fee_per_delivery_cents)} = ${money(s.fees_cents)}`,
    `dinheiro recebido ${money(s.cash_received_cents)}`,
    settle,
  ].join(" · ");
}

export function dispatchWhatsAppLink(
  phone: string,
  courierName: string,
  orders: { number: number; zone_name: string | null }[],
): string {
  const first = courierName.trim().split(/\s+/)[0] ?? "";
  const list = orders.map((o) => (o.zone_name ? `#${o.number} ${o.zone_name}` : `#${o.number}`)).join(", ");
  const text = `Olá ${first}, nova saída: ${list}. Abra o app Fome Play Entregador.`;
  return `https://wa.me/55${normalizePhone(phone)}?text=${encodeURIComponent(text)}`;
}

export const MAX_LOCATION_POINTS = 50;

const pointSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  accuracy_m: z.number().finite().nullish().transform((v) => v ?? null),
  recorded_at: z.string().refine((v) => !Number.isNaN(Date.parse(v))),
});
export type LocationPoint = z.output<typeof pointSchema>;

// Validation gate before courier_push_locations: SQL raises a raw cast error on bad shapes.
// Invalid items are dropped; at most 50 are kept. Time filtering stays in SQL.
export function normalizePoints(points: unknown): LocationPoint[] {
  if (!Array.isArray(points)) return [];
  const out: LocationPoint[] = [];
  for (const item of points) {
    if (out.length >= MAX_LOCATION_POINTS) break;
    const parsed = pointSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

// What the customer may see of the courier: first name and last position, only while the order is out
// for delivery in a run that is em_rota, and only on plans with tracking.
export function courierForCustomer(input: {
  status: OrderStatus;
  runStatus: string | null;
  plan: Plan;
  courier: { name: string; last_lat: number | null; last_lng: number | null; last_seen_at: string | null } | null;
}): { first_name: string; lat: number; lng: number; last_seen_at: string } | null {
  const { status, runStatus, plan, courier } = input;
  if (status !== "saiu_para_entrega" || runStatus !== "em_rota") return null;
  if (!allows(plan, "courier_tracking")) return null;
  if (!courier || courier.last_lat == null || courier.last_lng == null || !courier.last_seen_at) return null;
  const first_name = courier.name.trim().split(/\s+/)[0] ?? "";
  if (!first_name) return null;
  return { first_name, lat: courier.last_lat, lng: courier.last_lng, last_seen_at: courier.last_seen_at };
}

// True when any point lies outside the box (south, west, north, east) shrunk by `pad` (fraction of each side).
export function needsRefit(
  box: { south: number; west: number; north: number; east: number },
  points: { lat: number; lng: number }[],
  pad = 0.1,
): boolean {
  const dLat = (box.north - box.south) * pad;
  const dLng = (box.east - box.west) * pad;
  return points.some(
    (p) =>
      p.lat < box.south + dLat || p.lat > box.north - dLat || p.lng < box.west + dLng || p.lng > box.east - dLng,
  );
}

// Courier info on guest tracking is optional: any failure while loading it (billing RPC, run lookup) must never break the order page.
export async function bestEffort<T>(load: () => Promise<T | null>, onError: (error: unknown) => void): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    onError(error);
    return null;
  }
}
