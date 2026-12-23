import { ApiRequestError } from "./client-api";

// "Meus pedidos" keeps up to 30 order ids on the phone, but only the guest session that placed an
// order (12 h) can read it. Ids from an older session answer 404 and come back in `gone`, so the
// page drops them instead of hiding the current order. Any other failure rejects.
export async function loadGuestOrders<T>(ids: string[], load: (id: string) => Promise<T>) {
  const gone: string[] = [];
  const results = await Promise.all(
    ids.map((id) =>
      load(id).then(
        (order) => ({ order }),
        (error: unknown) => {
          if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
          gone.push(id);
          return null;
        },
      ),
    ),
  );
  return { orders: results.flatMap((result) => (result ? [result.order] : [])), gone };
}
