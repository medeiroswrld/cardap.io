import { pixStuck, pixUnpaid, type PixState } from "./pix-state";

// Pure rule for the management alert: chime on new orders and keep chiming
// while any online order still waits for acceptance.
export const ALERT_REPEAT_MS = 20000;

// The orders that count as news. One waiting for a Pix that confirms itself only becomes an order for
// the team when it is paid (or needs someone), and chimes then; one nobody paid never does.
export function newsIds(orders: { id: string; status: string; created_at: string; pix_state?: PixState | null }[], now: number) {
  return orders.filter((o) => !pixUnpaid(o) || pixStuck(o, now)).map((o) => o.id);
}

export function pendingCount(orders: { status: string }[]) {
  return orders.filter((o) => o.status === "aguardando_aceite").length;
}

export function shouldPlayAlert(input: {
  pending: number;
  newOrderIds: string[];
  lastPlayedAt: number | null;
  now: number;
  muted: boolean;
}) {
  if (input.muted) return false;
  if (input.newOrderIds.length > 0) return true;
  if (input.pending === 0) return false;
  return (
    input.lastPlayedAt === null || input.now - input.lastPlayedAt >= ALERT_REPEAT_MS
  );
}
