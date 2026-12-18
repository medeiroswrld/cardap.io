"use client";
import { useState } from "react";
import { requestJson } from "@/lib/client-api";
import { dispatchWhatsAppLink } from "@/lib/courier";
import { dispatchCandidates, type BoardCourier } from "@/lib/order-board";
import type { RealOrder } from "@/lib/connected-types";
import { money } from "@/lib/utils";
import { Button } from "../ui/button";
import { Modal } from "../ui/dialog";

// Pick a courier and, optionally, other ready delivery orders for the same run.
export function DispatchDialog({
  restaurantId,
  order,
  orders,
  couriers,
  busyIds,
  onClose,
  onDone,
}: {
  restaurantId: string;
  order: RealOrder | null;
  orders: RealOrder[];
  couriers: BoardCourier[];
  busyIds: Set<string>;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const [courierId, setCourierId] = useState("");
  const [extra, setExtra] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState<{ courier: BoardCourier; orders: RealOrder[] } | null>(null);
  const active = couriers.filter((c) => c.active);
  const others = order ? dispatchCandidates(orders, order.id) : [];

  const close = () => {
    if (submitting) return;
    setCourierId("");
    setExtra([]);
    setError("");
    setSent(null);
    onClose();
  };

  async function confirm() {
    if (!order) return;
    const courier = active.find((c) => c.id === courierId);
    if (!courier) {
      setError("Escolha o entregador.");
      return;
    }
    const picked = [order, ...others.filter((o) => extra.includes(o.id))];
    setSubmitting(true);
    setError("");
    try {
      await requestJson(`/api/restaurants/${restaurantId}/runs`, {
        courier_id: courier.id,
        order_ids: picked.map((o) => o.id),
      });
      setSent({ courier, orders: picked });
      await onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={!!order}
      onOpenChange={(isOpen) => {
        if (!isOpen) close();
      }}
      title={order ? `Despachar pedido #${order.number}` : "Despachar"}
      description="Escolha quem leva e, se quiser, junte outros pedidos prontos na mesma saída."
    >
      {order && sent && (
        <div className="form-stack">
          <p role="status">
            Saída atribuída a <strong>{sent.courier.name}</strong>:{" "}
            {sent.orders.map((o) => `#${o.number}`).join(", ")}.
          </p>
          {sent.courier.phone && (
            <Button asChild variant="outline">
              <a
                target="_blank"
                rel="noopener noreferrer"
                href={dispatchWhatsAppLink(
                  sent.courier.phone,
                  sent.courier.name,
                  sent.orders.map((o) => ({ number: o.number, zone_name: o.order_addresses?.zone_name ?? null })),
                )}
              >
                Avisar no WhatsApp
              </a>
            </Button>
          )}
          <Button onClick={close}>Concluir</Button>
        </div>
      )}
      {order && !sent && (
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void confirm();
          }}
        >
          <fieldset className="form-stack dispatch-couriers">
            <legend className="form-label">Entregador</legend>
            {active.map((courier) => {
              const busy = busyIds.has(courier.id);
              return (
                <label key={courier.id} className="checkbox-label">
                  <input
                    type="radio"
                    name="courier"
                    value={courier.id}
                    checked={courierId === courier.id}
                    disabled={busy}
                    onChange={() => setCourierId(courier.id)}
                  />{" "}
                  {courier.name}
                  {busy && <small> · em rota</small>}
                </label>
              );
            })}
          </fieldset>
          <fieldset className="form-stack dispatch-others">
            <legend className="form-label">Outros pedidos prontos para entrega</legend>
            {others.length === 0 ? (
              <p className="field-help">Nenhum outro pedido pronto para entrega.</p>
            ) : (
              others.map((other) => (
                <label key={other.id} className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={extra.includes(other.id)}
                    onChange={(e) =>
                      setExtra((prev) => (e.target.checked ? [...prev, other.id] : prev.filter((id) => id !== other.id)))
                    }
                  />{" "}
                  #{other.number} · {other.order_addresses?.zone_name ?? "Entrega"} · {money(other.total_cents)}
                </label>
              ))
            )}
          </fieldset>
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <Button type="submit" disabled={submitting || !courierId}>
            {submitting ? "Despachando…" : "Confirmar despacho"}
          </Button>
        </form>
      )}
    </Modal>
  );
}
