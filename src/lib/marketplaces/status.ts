import type { Channel, OutboxAction } from "./types";

/**
 * Platform call to enqueue when an order enters `status`. Mirrors the outbox block of
 * apply_order_transition (migration 024): ready only for pickup or platform couriers,
 * dispatch never for platform couriers. (The SQL also requires coming from em_preparo
 * for ready; this function has no "from".) Cancel/refuse go through the platform first.
 */
export function outboxAction(
  status: string,
  order: { fulfillment: "entrega" | "retirada"; externalLogistics: boolean },
): OutboxAction | null {
  switch (status) {
    case "recebido":
      return "confirm";
    case "em_preparo":
      return "start_preparation";
    case "pronto":
      return order.fulfillment === "retirada" || order.externalLogistics ? "ready" : null;
    case "saiu_para_entrega":
      return order.externalLogistics ? null : "dispatch";
    default:
      return null;
  }
}

const MINUTE = 60_000;
const ACCEPT_MINUTES: Record<Channel, number> = { ifood: 8, "99food": 8 };
const AUTO_ACCEPT_MINUTES = 6;
const WARNING_MS = 3 * MINUTE;

/**
 * Platform acceptance deadline. `createdAt` is the platform placement time
 * (orders.external_created_at, falling back to created_at), not our receipt time.
 */
export function acceptDeadline(createdAt: string, channel: Channel): Date {
  return new Date(new Date(createdAt).getTime() + ACCEPT_MINUTES[channel] * MINUTE);
}

/** "warning" once 3 minutes or less remain, "expired" at the deadline. */
export function deadlineState(now: Date, deadline: Date): "ok" | "warning" | "expired" {
  const left = deadline.getTime() - now.getTime();
  if (left <= 0) return "expired";
  return left <= WARNING_MS ? "warning" : "ok";
}

/** When an order still in aguardando_aceite is accepted automatically (platform placement time + 6 min). */
export function autoAcceptAt(createdAt: string): Date {
  return new Date(new Date(createdAt).getTime() + AUTO_ACCEPT_MINUTES * MINUTE);
}
