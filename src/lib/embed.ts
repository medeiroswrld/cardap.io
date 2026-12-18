// PostgREST returns an embedded relation as an array unless it can prove the
// relation is one-to-one. Backstop for one-to-one embeds such as order_addresses.
export function firstOrNull<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function withOrderAddress<T extends { order_addresses?: unknown }>(order: T) {
  return { ...order, order_addresses: firstOrNull(order.order_addresses) };
}

type EmbeddedRun = {
  status: string;
  courier_id: string;
  couriers: { name: string } | { name: string }[] | null;
};

// Board orders: address as one object, and the run's courier flattened next to the order.
export function withCourierRun<T extends { order_addresses?: unknown; delivery_runs?: unknown }>(order: T) {
  const { delivery_runs, ...rest } = order;
  const run = firstOrNull(delivery_runs as EmbeddedRun | EmbeddedRun[] | null);
  return {
    ...withOrderAddress(rest),
    run_status: run?.status ?? null,
    courier_id: run?.courier_id ?? null,
    courier_name: firstOrNull(run?.couriers)?.name ?? null,
  };
}
