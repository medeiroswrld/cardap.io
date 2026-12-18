import { statusLabel, type OrderStatus } from "./order-flow";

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
};

// Courier shape returned by GET /couriers (only what the board needs).
export type BoardCourier = { id: string; name: string; phone: string | null; active: boolean };

const OPEN_RUN = ["atribuida", "em_rota"];

// "Despachar" is the primary action of a ready delivery order that has no run yet,
// as long as there is at least one active courier to choose.
export function canDispatch(order: BoardOrder, couriers: { active: boolean }[]) {
  return (
    order.fulfillment === "entrega" &&
    order.status === "pronto" &&
    !order.run_id &&
    couriers.some((c) => c.active)
  );
}

// Other ready delivery orders that can ride in the same run.
export function dispatchCandidates<T extends BoardOrder>(orders: T[], exceptId: string): T[] {
  return orders.filter(
    (o) => o.id !== exceptId && o.fulfillment === "entrega" && o.status === "pronto" && !o.run_id,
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
