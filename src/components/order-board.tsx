"use client";
import { useCallback, useEffect, useState } from "react";
import { ShoppingBag } from "lucide-react";
import type { RealOrder } from "@/lib/connected-types";
import {
  canCancel,
  fulfillmentLabel,
  nextAction,
  paymentNames,
  paysFirst,
  statusLabel,
  statusTone,
  type OrderStatus,
} from "@/lib/order-flow";
import {
  alertLabels,
  alertsForOrder,
  boardColumns,
  busyCourierIds,
  canDispatch,
  canUnassign,
  columnTitle,
  minutesWaiting,
  modalKind,
  type BoardCourier,
} from "@/lib/order-board";
import { whatsappConfirmationLink } from "@/lib/online-order";
import { money } from "@/lib/utils";
import { ApiRequestError, requestJson } from "@/lib/client-api";
import { Button } from "./ui/button";
import { Modal } from "./ui/dialog";
import { OrderChoices } from "./order-choices";
import { DispatchDialog } from "./couriers/dispatch-dialog";
import { useCourierAlerts } from "./couriers/use-courier-alerts";

type Change = (
  order: RealOrder,
  status: OrderStatus,
  reason?: string,
  estimate?: number,
) => Promise<void>;

export function OrderBoard({
  orders,
  busy,
  change,
  restaurantName,
  onPrint,
  restaurantId,
  trackingEnabled,
  onChanged,
}: {
  orders: RealOrder[];
  busy: boolean;
  change: Change;
  restaurantName: string;
  onPrint?: (order: RealOrder) => void;
  restaurantId: string;
  // Plan with courier_tracking: alerts poll /couriers/live (they play their own sound).
  trackingEnabled: boolean;
  onChanged: () => Promise<void>;
}) {
  const [selected, setSelected] = useState<RealOrder | null>(null);
  const [status, setStatus] = useState<OrderStatus>("em_preparo");
  const [error, setError] = useState("");
  const [history, setHistory] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState("");
  const [couriers, setCouriers] = useState<BoardCourier[]>([]);
  const [dispatching, setDispatching] = useState<RealOrder | null>(null);
  const [acting, setActing] = useState("");
  const [confirmReturn, setConfirmReturn] = useState<string | null>(null);
  const { alerts } = useCourierAlerts(restaurantId, trackingEnabled);
  const loadCouriers = useCallback(async () => {
    try {
      const data = await requestJson<{ couriers: BoardCourier[] }>(`/api/restaurants/${restaurantId}/couriers`);
      setCouriers(data.couriers);
    } catch {
      // Without the list "Despachar" simply does not show; the manual flow keeps working.
      setCouriers([]);
    }
  }, [restaurantId]);
  useEffect(() => {
    queueMicrotask(() => void loadCouriers());
  }, [loadCouriers]);
  const busyIds = busyCourierIds(orders);
  // Runs one card action (Desfazer, Tentar de novo, Voltar para a loja) with its own busy/error state.
  async function act(key: string, run: () => Promise<void>) {
    setActing(key);
    setNotice("");
    try {
      await run();
      await onChanged();
    } catch (err) {
      setNotice((err as Error).message);
      await onChanged();
    } finally {
      setActing("");
    }
  }
  // The order changed elsewhere (realtime or another device) while the modal
  // was open: close it so nobody confirms an action on a stale status.
  const current = selected ? orders.find((o) => o.id === selected.id) : undefined;
  if (selected && !submitting && current?.status !== selected.status) {
    setSelected(null);
    setNotice("Este pedido já foi atualizado por outra pessoa. A lista foi atualizada.");
  }
  const columns = boardColumns(orders, history);
  const kind = selected ? modalKind(selected.status, status) : "confirm";
  const open = (order: RealOrder, to: OrderStatus) => {
    setError("");
    setNotice("");
    setSelected(order);
    setStatus(to);
  };
  return (
    <>
      <div className="connected-toolbar">
        <Button variant="outline" onClick={() => setHistory(!history)}>
          {history
            ? "Ver pedidos em aberto"
            : "Ver entregues, recusados e cancelados"}
        </Button>
        <span className="field-help">
          Tempo real com reconciliação a cada 15 segundos
        </span>
      </div>
      {notice && (
        <p role="alert" className="notice">
          {notice}
        </p>
      )}
      <div className="kanban connected-kanban">
        {columns.map((column) => (
          <section key={column} className="kanban-column">
            <h2>
              {columnTitle(column)}{" "}
              <span>{orders.filter((o) => o.status === column).length}</span>
            </h2>
            <div className="kanban-cards">
              {orders
                .filter((o) => o.status === column)
                .map((order) => {
                  const next = nextAction(order.status, order.fulfillment);
                  const online = order.fulfillment !== "mesa";
                  const address = order.order_addresses;
                  const dispatchable = canDispatch(order, couriers);
                  const issue = order.status === "saiu_para_entrega" ? order.delivery_issue : null;
                  const cardAlerts = alertsForOrder(alerts, order);
                  return (
                    <article className="order-card" key={order.id}>
                      <div className="panel-heading">
                        <strong>#{order.number}</strong>
                        <span className={`status-pill tone-${statusTone(order.status)}`}>
                          {statusLabel(order.status, order.fulfillment)}
                        </span>
                        <span>
                          {fulfillmentLabel({
                            fulfillment: order.fulfillment,
                            table: order.dining_tables?.number,
                            zone: address?.zone_name,
                          })}
                        </span>
                        {order.first_order && (
                          <span className="status-pill">Cliente novo</span>
                        )}
                      </div>
                      <p>
                        {order.customer_name || "Sem nome"} ·{" "}
                        {new Date(order.created_at).toLocaleTimeString(
                          "pt-BR",
                          { hour: "2-digit", minute: "2-digit" },
                        )}
                      </p>
                      {order.status === "aguardando_pagamento" && (
                        <p className="status-pill">
                          Pix de {money(order.total_cents)} · esperando há{" "}
                          {minutesWaiting(order.created_at, Date.now())} min
                        </p>
                      )}
                      {online && order.customer_phone && (
                        <p>Telefone: {order.customer_phone}</p>
                      )}
                      {order.fulfillment === "entrega" && address && (
                        <p>
                          {address.street}, {address.number}
                          {address.complement && ` · ${address.complement}`} ·{" "}
                          {address.zone_name}
                          {address.reference && ` · Ref.: ${address.reference}`}
                        </p>
                      )}
                      {online && order.payment_method && (
                        <p>
                          Pagamento:{" "}
                          {order.payment_method === "pix" && paysFirst(order)
                            ? "Pix (pago pelo cardápio)"
                            : paymentNames[order.payment_method]}
                          {order.change_for_cents
                            ? ` · troco para ${money(order.change_for_cents)}`
                            : ""}
                        </p>
                      )}
                      <ul className="connected-items">
                        {order.order_items.map((item) => (
                          <li key={item.id}>
                            {item.quantity}× {item.product_name}
                            <OrderChoices
                              removed={item.removed_ingredients}
                              additions={item.add_ons}
                            />
                            {item.note && <small>{item.note}</small>}
                          </li>
                        ))}
                      </ul>
                      {order.delivery_fee_cents > 0 && (
                        <p>Taxa {money(order.delivery_fee_cents)}</p>
                      )}
                      {(order.discount_cents ?? 0) > 0 && (
                        <p className="discount-note">
                          Desconto{order.coupon_code ? ` (${order.coupon_code})` : ""}{" "}
                          −{money(order.discount_cents ?? 0)}
                        </p>
                      )}
                      <strong>{money(order.total_cents)}</strong>
                      {order.courier_name && order.run_id && (
                        <p>
                          <span className="live-tag">🛵 {order.courier_name}</span>
                          {order.run_status === "atribuida" && " aguardando sair"}
                        </p>
                      )}
                      {cardAlerts.length > 0 && (
                        <p className="board-alerts">
                          {cardAlerts.map((kind) => (
                            <span
                              key={kind}
                              className={`live-tag ${kind === "atrasado" ? "live-tag-warn" : kind === "problema" ? "live-tag-danger" : "live-tag-warn"}`}
                            >
                              {alertLabels[kind]}
                            </span>
                          ))}
                        </p>
                      )}
                      {issue && (
                        <div className="notice delivery-issue" role="alert">
                          <p>
                            <strong>Problema na entrega:</strong> {issue}
                          </p>
                          <div className="connected-order-actions">
                            <Button
                              variant="outline"
                              disabled={busy || !!acting}
                              onClick={() =>
                                void act(`retry:${order.id}`, async () => {
                                  await requestJson(
                                    `/api/restaurants/${restaurantId}/orders/${order.id}/delivery-issue`,
                                    {},
                                  );
                                })
                              }
                            >
                              Tentar de novo
                            </Button>
                            {confirmReturn === order.id ? (
                              <div className="notice" role="alertdialog" aria-label={`Confirmar voltar pedido #${order.number} para a loja`}>
                                <p>Voltar o pedido #{order.number} para a loja? Ele sai da rota do entregador.</p>
                                <div className="connected-order-actions">
                                  <Button
                                    variant="outline"
                                    disabled={busy || !!acting}
                                    onClick={() => {
                                      setConfirmReturn(null);
                                      void act(`return:${order.id}`, async () => {
                                        await change(order, "pronto", issue);
                                      });
                                    }}
                                  >
                                    Sim, voltar para a loja
                                  </Button>
                                  <Button variant="ghost" onClick={() => setConfirmReturn(null)}>
                                    Manter na rota
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <Button
                                variant="outline"
                                disabled={busy || !!acting}
                                onClick={() => setConfirmReturn(order.id)}
                              >
                                Voltar para a loja
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              disabled={busy || !!acting}
                              onClick={() => open(order, "cancelado")}
                            >
                              Cancelar
                            </Button>
                          </div>
                        </div>
                      )}
                      {order.cancellation_reason && (
                        <p className="notice">{order.cancellation_reason}</p>
                      )}
                      {history && onPrint && (
                        <div className="connected-order-actions">
                          <Button
                            variant="outline"
                            onClick={() => onPrint(order)}
                            aria-label={`Reimprimir pedido #${order.number}`}
                          >
                            Reimprimir
                          </Button>
                        </div>
                      )}
                      {!history && (
                        <div className="connected-order-actions">
                          {onPrint && (
                            <Button
                              variant="outline"
                              onClick={() => onPrint(order)}
                              aria-label={`Imprimir pedido #${order.number}`}
                            >
                              Imprimir
                            </Button>
                          )}
                          {dispatchable && (
                            <Button disabled={busy} onClick={() => setDispatching(order)}>
                              Despachar
                            </Button>
                          )}
                          {canUnassign(order) && (
                            <Button
                              variant="outline"
                              disabled={busy || !!acting}
                              onClick={() =>
                                void act(`undo:${order.id}`, async () => {
                                  await requestJson(`/api/restaurants/${restaurantId}/runs?id=${order.run_id}`, undefined, "DELETE");
                                })
                              }
                            >
                              Desfazer
                            </Button>
                          )}
                          {next && (
                            <Button
                              variant={dispatchable ? "outline" : "default"}
                              disabled={busy}
                              onClick={() => open(order, next.status)}
                            >
                              {next.label}
                            </Button>
                          )}
                          {order.status === "aguardando_aceite" && (
                            <Button
                              variant="outline"
                              disabled={busy}
                              onClick={() => open(order, "recusado")}
                            >
                              Recusar
                            </Button>
                          )}
                          {online &&
                            (order.status === "aguardando_aceite" ||
                              order.status === "recebido") && (
                              <Button asChild variant="outline">
                                <a
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  href={whatsappConfirmationLink({
                                    ...order,
                                    customer_name: order.customer_name ?? "",
                                    customer_phone: order.customer_phone ?? "",
                                    items: order.order_items,
                                    address,
                                    restaurantName,
                                  })}
                                >
                                  Confirmar no WhatsApp
                                </a>
                              </Button>
                            )}
                          {canCancel(order.status) && !issue && (
                            <Button
                              variant="ghost"
                              disabled={busy}
                              onClick={() => open(order, "cancelado")}
                            >
                              Cancelar pedido
                            </Button>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              {!orders.some((o) => o.status === column) && (
                <div className="kanban-empty">
                  <ShoppingBag />
                  <p>Nenhum pedido nesta etapa.</p>
                </div>
              )}
            </div>
          </section>
        ))}
      </div>
      <DispatchDialog
        restaurantId={restaurantId}
        order={dispatching}
        orders={orders}
        couriers={couriers}
        busyIds={busyIds}
        onClose={() => setDispatching(null)}
        onDone={async () => {
          await onChanged();
          await loadCouriers();
        }}
      />
      <Modal
        open={!!selected}
        onOpenChange={(isOpen) => {
          if (!isOpen && !busy) setSelected(null);
        }}
        title={
          kind === "cancel"
            ? "Cancelar pedido"
            : kind === "refuse"
              ? "Recusar pedido"
              : `Pedido #${selected?.number}`
        }
        description="Confirme a atualização para avisar o cliente."
      >
        {selected && (
          <form
            className="form-stack"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              setSubmitting(true);
              try {
                await change(
                  selected,
                  status,
                  String(form.get("reason") || "") || undefined,
                  form.get("estimate")
                    ? Number(form.get("estimate"))
                    : undefined,
                );
                setSelected(null);
              } catch (err) {
                if (err instanceof ApiRequestError && err.status === 409) {
                  // Stale status: the board was refreshed; the action no longer applies.
                  setSelected(null);
                  setNotice(err.message);
                } else setError((err as Error).message);
              } finally {
                setSubmitting(false);
              }
            }}
          >
            {kind === "cancel" || kind === "refuse" ? (
              <label className="form-label">
                {kind === "refuse"
                  ? "Motivo da recusa"
                  : "Motivo do cancelamento"}
                <textarea
                  name="reason"
                  required
                  minLength={3}
                  maxLength={300}
                />
              </label>
            ) : (
              <>
                <p>
                  Atualizar para{" "}
                  <strong>{statusLabel(status, selected.fulfillment)}</strong>.
                </p>
                {kind === "accept" && (
                  <label className="form-label">
                    Tempo estimado em minutos
                    <input
                      type="number"
                      name="estimate"
                      required
                      min={1}
                      max={180}
                    />
                  </label>
                )}
                {kind === "preparing" && (
                  <label className="form-label">
                    Estimativa de preparo em minutos (opcional)
                    <input type="number" name="estimate" min={1} max={180} />
                  </label>
                )}
              </>
            )}
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy}>
              {busy ? "Atualizando…" : "Confirmar atualização"}
            </Button>
          </form>
        )}
      </Modal>
    </>
  );
}
