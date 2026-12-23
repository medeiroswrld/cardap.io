"use client";
import { useCallback, useEffect, useState } from "react";
import { ShoppingBag } from "lucide-react";
import type { RealOrder } from "@/lib/connected-types";
import {
  canCancel,
  fulfillmentLabel,
  staffPaymentLabel,
  statusLabel,
  statusTone,
  type OrderStatus,
} from "@/lib/order-flow";
import {
  acceptCountdown,
  alertLabels,
  alertsForOrder,
  boardColumns,
  boardNextAction,
  busyCourierIds,
  cancelRequestKind,
  canDispatch,
  canMarkDelivered,
  canUnassign,
  answerDeadline,
  channelNames,
  columnTitle,
  countdownAnnouncement,
  isStaleCancel,
  minutesWaiting,
  modalKind,
  onlinePaymentLabel,
  originalTypeLabel,
  platformBadge,
  platformChannel,
  platformNotices,
  planBanner,
  scheduledLabel,
  staleCancelText,
  waitingPickupLabel,
  type BoardCourier,
  type MarketplaceLink,
  type PlatformNotice,
} from "@/lib/order-board";
import type { Plan } from "@/lib/plans";
import {
  cancelRefunds,
  paidByCard,
  paymentNoun,
  pixStuck,
  pixTeamNote,
  pixWaitingNote,
  waitsForPix,
  type PixState,
} from "@/lib/pix-state";
import { whatsappConfirmationLink } from "@/lib/online-order";
import { money } from "@/lib/utils";
import { benefitLine, changeToBring, documentLabel, needsDeliveryCode, readOrderInfo } from "@/lib/marketplaces/info";
import { ApiRequestError, requestJson } from "@/lib/client-api";
import { Button } from "./ui/button";
import { Modal } from "./ui/dialog";
import { OrderChoices } from "./order-choices";
import { DispatchDialog } from "./couriers/dispatch-dialog";
import { useCourierAlerts } from "./couriers/use-courier-alerts";
import { PlatformCancelDialog, platformError } from "./platform-cancel-dialog";

const NO_LINKS: MarketplaceLink[] = [];
const NO_NOTICES: PlatformNotice[] = [];
type PixProblem = { id: string; number: number; total_cents: number; pix_state: PixState; payment_method?: string | null };
const NO_PROBLEMS: PixProblem[] = [];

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
  marketplaceLinks = NO_LINKS,
  plan = "profissional",
  billingState = "ativo",
  autoAccepted = [],
  onDismissAutoAccepted,
  timeZone,
  platformAlerts = NO_NOTICES,
  onDismissPlatformAlert,
  pixProblems = NO_PROBLEMS,
  pixDisconnected = false,
  cardDisconnected = false,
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
  // iFood/99Food: link status (notices), plan and billing (fixed banner), auto-accepted order ids.
  marketplaceLinks?: MarketplaceLink[];
  plan?: Plan;
  billingState?: string;
  autoAccepted?: string[];
  onDismissAutoAccepted?: () => void;
  // Restaurant timezone (scheduled times); the browser's when absent.
  timeZone?: string;
  // Platform cancellations and refused cancellations seen while the board is open.
  platformAlerts?: PlatformNotice[];
  onDismissPlatformAlert?: (id: string) => void;
  // Paid on the menu, by Pix or card: money still to be settled with a customer, and an account that needs
  // connecting again (the card leaves the menu meanwhile).
  pixProblems?: PixProblem[];
  pixDisconnected?: boolean;
  cardDisconnected?: boolean;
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
  const [platformDetail, setPlatformDetail] = useState("");
  const [platformCancel, setPlatformCancel] = useState<{ order: RealOrder; refuse: boolean } | null>(null);
  // What Mercado Pago answered the last time the team checked an order's payment, by order.
  const [pixAnswers, setPixAnswers] = useState<Record<string, string>>({});
  // Ticks every second only while a platform order waits for acceptance (countdown) or for the
  // platform's answer to our cancellation (stale after 15 minutes).
  const counting = orders.some(
    (o) => platformChannel(o) && (o.status === "aguardando_aceite" || cancelRequestKind(o) === "merchant"),
  );
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!counting) return;
    // Resuming after a pause: start from the real time, not the last tick.
    queueMicrotask(() => setNow(Date.now()));
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [counting]);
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
    setPlatformDetail("");
    try {
      await run();
      await onChanged();
    } catch (err) {
      const failure = platformError(err);
      setNotice(failure.message);
      setPlatformDetail(failure.platformMessage ?? "");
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
    setPlatformDetail("");
    // Platform orders are cancelled or refused on the platform first, with its own reasons.
    if (platformChannel(order) && (to === "cancelado" || to === "recusado")) {
      setPlatformCancel({ order, refuse: to === "recusado" });
      return;
    }
    setSelected(order);
    setStatus(to);
  };
  const platformPost = (order: RealOrder, key: string, body: unknown) =>
    void act(`${key}:${order.id}`, async () => {
      await requestJson(`/api/restaurants/${restaurantId}/orders/${order.id}/platform`, body);
    });
  const pixPost = (id: string, action: "check" | "refund" | "resolved") =>
    requestJson<Pick<RealOrder, "status" | "pix_state">>(`/api/restaurants/${restaurantId}/orders/${id}/pix`, { action });
  // The order is only confirmed by hand after Mercado Pago did not say it was paid, or did not answer.
  const checkPix = (order: RealOrder) =>
    void act(`pix:${order.id}`, async () => {
      const answer = await pixPost(order.id, "check").then(
        (now) =>
          !waitsForPix(now)
            ? ""
            : paidByCard(order)
              ? "O Mercado Pago ainda não mostra este pagamento como aprovado."
              : "O Mercado Pago ainda não mostra este Pix como pago.",
        (err: Error) => err.message,
      );
      setPixAnswers((prev) => ({ ...prev, [order.id]: answer }));
    });
  const settlePix = (problem: PixProblem, action: "refund" | "resolved") => {
    const total = money(problem.total_cents);
    const question =
      action === "refund"
        ? `Devolver ${total} ao cliente do pedido #${problem.number} pelo Mercado Pago?`
        : `O cliente do pedido #${problem.number} já recebeu os ${total} de volta?`;
    if (!window.confirm(question)) return;
    void act(`pix:${problem.id}`, async () => {
      const now = await pixPost(problem.id, action);
      if (now.pix_state === "devolvido") setNotice(`Pedido #${problem.number}: ${total} devolvidos ao cliente.`);
      if (now.pix_state === "devolver")
        setNotice(`Pedido #${problem.number}: devolução pedida ao Mercado Pago. Se ele não concluir, o aviso volta aqui.`);
    });
  };
  const topNotices = history ? [] : platformNotices(marketplaceLinks);
  const banner = planBanner(marketplaceLinks, plan, billingState);
  const autoAcceptedOrders = orders.filter((o) => autoAccepted.includes(o.id));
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
      {banner && (
        <p role="status" className="notice">
          {banner}
        </p>
      )}
      {topNotices.length > 0 && (
        <div className="platform-notices" role="status">
          {topNotices.map((text) => (
            <p key={text} className="notice">
              {text}
            </p>
          ))}
        </div>
      )}
      {pixDisconnected && (
        <p role="status" className="notice">
          O Mercado Pago foi desconectado e o Pix parou de se confirmar sozinho
          {cardDisconnected && ", e o cartão saiu do cardápio"}. O dono precisa conectar de novo em Configurações.
        </p>
      )}
      {pixProblems.length > 0 && (
        <div role="alert" className="platform-notices">
          {pixProblems.map((problem) => (
            <div key={problem.id} className="notice delivery-issue">
              <p>
                <strong>Pedido #{problem.number}:</strong>{" "}
                {pixTeamNote({ ...problem, status: "cancelado" }, money(problem.total_cents))?.text}
              </p>
              <div className="connected-order-actions">
                <Button
                  variant="outline"
                  disabled={busy || !!acting}
                  aria-label={`Devolver o ${paymentNoun(problem)} do pedido #${problem.number}`}
                  onClick={() => settlePix(problem, "refund")}
                >
                  {acting === `pix:${problem.id}` ? "Enviando…" : `Devolver ${paymentNoun(problem)}`}
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy || !!acting}
                  aria-label={`O ${paymentNoun(problem)} do pedido #${problem.number} já foi resolvido com o cliente`}
                  onClick={() => settlePix(problem, "resolved")}
                >
                  Já resolvi
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {autoAcceptedOrders.length > 0 && (
        <div role="alert" className="notice">
          {autoAcceptedOrders.map((o) => {
            const badge = platformBadge(o);
            return (
              <p key={o.id}>
                <strong>Aceito automaticamente:</strong> pedido #{o.number}
                {badge && ` do ${badge.name}${badge.displayId ? ` (${badge.displayId})` : ""}`}
              </p>
            );
          })}
          {onDismissAutoAccepted && (
            <Button variant="ghost" onClick={onDismissAutoAccepted}>
              Entendi
            </Button>
          )}
        </div>
      )}
      {platformAlerts.length > 0 && (
        <div role="alert" className="platform-notices">
          {platformAlerts.map((n) => (
            <div key={n.id} className="notice delivery-issue">
              <p>{n.text}</p>
              {onDismissPlatformAlert && (
                <Button variant="ghost" onClick={() => onDismissPlatformAlert(n.id)} aria-label={`Dispensar aviso: ${n.text}`}>
                  Entendi
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {notice && (
        <div role="alert" className="notice">
          <p>{notice}</p>
          {platformDetail && <p className="platform-message">{platformDetail}</p>}
        </div>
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
                  const next = boardNextAction(order);
                  const online = order.fulfillment !== "mesa";
                  const channel = platformChannel(order);
                  const badge = platformBadge(order);
                  const scheduled = scheduledLabel(order, timeZone);
                  const cancelKind = cancelRequestKind(order);
                  const typeLabel = originalTypeLabel(order);
                  const countdown = acceptCountdown(order, now);
                  const pickup = waitingPickupLabel(order);
                  const address = order.order_addresses;
                  const dispatchable = canDispatch(order, couriers);
                  const issue = order.status === "saiu_para_entrega" ? order.delivery_issue : null;
                  const cardAlerts = alertsForOrder(alerts, order);
                  // iFood/99Food display data (026): null for own orders and older platform orders.
                  const info = channel ? readOrderInfo(order.external_info) : null;
                  const paymentLabel =
                    order.payment_method === "online"
                      ? onlinePaymentLabel(channel ?? "ifood")
                      : order.payment_method
                        ? staffPaymentLabel(order.payment_method, order.order_status_events, order.pix_state)
                        : "";
                  const autoPix = waitsForPix(order);
                  const stuckPix = pixStuck(order, Date.now());
                  const pixNote = pixTeamNote(order, money(order.total_cents));
                  const toBring = changeToBring(order.change_for_cents, info?.cashDueCents ?? order.total_cents);
                  return (
                    <article
                      className={`order-card${countdown && countdown.state !== "ok" ? " order-card-deadline" : ""}`}
                      key={order.id}
                    >
                      <div className="panel-heading">
                        <strong>#{order.number}</strong>
                        {badge && (
                          <span className="status-pill platform-badge">
                            {badge.name}
                            {badge.displayId && ` ${badge.displayId}`}
                          </span>
                        )}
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
                        {typeLabel && <span className="status-pill">{typeLabel}</span>}
                      </div>
                      {scheduled && <p className="status-pill">{scheduled}</p>}
                      {countdown && (
                        <>
                          <p
                            className={`live-tag ${countdown.state === "ok" ? "" : "live-tag-danger"}`}
                            role="timer"
                            aria-live="off"
                          >
                            {countdown.label}
                          </p>
                          {/* Changes only with the state (ok, warning, expired), so it is announced once each. */}
                          <span className="sr-only" role="status">
                            {countdownAnnouncement(order, now)}
                          </span>
                        </>
                      )}
                      {channel && order.auto_accepted && order.status === "recebido" && (
                        <p className="live-tag live-tag-warn">Aceito automaticamente</p>
                      )}
                      <p>
                        {order.customer_name || "Sem nome"} ·{" "}
                        {new Date(order.created_at).toLocaleTimeString(
                          "pt-BR",
                          { hour: "2-digit", minute: "2-digit" },
                        )}
                      </p>
                      {order.status === "aguardando_pagamento" && (
                        <p className="status-pill">
                          {paidByCard(order) ? "Cartão ·" : "Pix de"} {money(order.total_cents)} · esperando há{" "}
                          {minutesWaiting(order.created_at, Date.now())} min
                        </p>
                      )}
                      {autoPix && (
                        <p role="status" className={stuckPix ? "notice" : undefined}>
                          {/* A refused card says so itself, also after the team asked. */}
                          {(order.pix_state !== "recusado" && pixAnswers[order.id]) || pixWaitingNote(order, Date.now())}
                        </p>
                      )}
                      {pixNote && (
                        <div className={pixNote.attention ? "notice delivery-issue" : "notice"}>
                          <p>{pixNote.text}</p>
                        </div>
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
                      {info?.deliveryNotes && (
                        <p>
                          <strong>Obs. da entrega:</strong> {info.deliveryNotes}
                        </p>
                      )}
                      {online && order.payment_method && (
                        <p>
                          Pagamento: {paymentLabel}
                          {info?.paymentDetail && info.paymentDetail !== paymentLabel ? ` · ${info.paymentDetail}` : ""}
                          {order.change_for_cents
                            ? ` · troco para ${money(order.change_for_cents)}${toBring ? ` (levar ${money(toBring)})` : ""}`
                            : ""}
                        </p>
                      )}
                      {info?.document && <p>Nota fiscal: {documentLabel(info.document)}</p>}
                      {info?.pickupCode && (
                        <p>
                          Código de coleta: <strong>{info.pickupCode}</strong>
                        </p>
                      )}
                      {info?.notes && (
                        <p>
                          <strong>Obs. do pedido:</strong> {info.notes}
                        </p>
                      )}
                      {needsDeliveryCode(order) && (order.status === "pronto" || order.status === "saiu_para_entrega") && (
                        <p className="live-tag">Entrega com código do cliente</p>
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
                            {item.details && <small>{item.details}</small>}
                          </li>
                        ))}
                      </ul>
                      {order.delivery_fee_cents > 0 && (
                        <p>Taxa {money(order.delivery_fee_cents)}</p>
                      )}
                      {info && info.benefits.length > 0
                        ? info.benefits.map((benefit, i) => (
                            <p key={i} className="discount-note">
                              {benefitLine(benefit, money)}
                            </p>
                          ))
                        : (order.discount_cents ?? 0) > 0 && (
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
                      {pickup && <p className="live-tag live-tag-ok">{pickup}</p>}
                      {channel && cancelKind === "merchant" && !history && !isStaleCancel(order, now) && (
                        <p className="live-tag live-tag-warn">
                          Cancelamento solicitado ao {channelNames[channel]}
                        </p>
                      )}
                      {channel && cancelKind === "merchant" && !history && isStaleCancel(order, now) && (
                        <div className="notice delivery-issue" role="alert">
                          <p>
                            <strong>{staleCancelText(order)}</strong>
                          </p>
                          <div className="connected-order-actions">
                            <Button
                              variant="outline"
                              disabled={busy || !!acting}
                              aria-label={`Pedido #${order.number} foi cancelado no ${channelNames[channel]}`}
                              onClick={() => platformPost(order, "stale-cancelled", { action: "confirm_cancelled" })}
                            >
                              Foi cancelado
                            </Button>
                            <Button
                              variant="ghost"
                              disabled={busy || !!acting}
                              aria-label={`Seguir com o pedido #${order.number}`}
                              onClick={() => platformPost(order, "stale-keep", { action: "keep_order" })}
                            >
                              Seguir com o pedido
                            </Button>
                          </div>
                        </div>
                      )}
                      {channel && cancelKind === "merchant_refused" && !history && (
                        <div className="notice delivery-issue">
                          <p>
                            <strong>O {channelNames[channel]} recusou o cancelamento.</strong>
                            {order.cancel_request?.platform_reason && ` ${order.cancel_request.platform_reason}`}
                          </p>
                          <div className="connected-order-actions">
                            <Button
                              variant="ghost"
                              disabled={busy || !!acting}
                              aria-label={`Dispensar a recusa do cancelamento do pedido #${order.number}`}
                              onClick={() => platformPost(order, "refused-ok", { action: "keep_order" })}
                            >
                              Entendi
                            </Button>
                          </div>
                        </div>
                      )}
                      {channel && cancelKind === "customer" && order.cancel_request && !history && (
                        <div className="notice delivery-issue" role="alert">
                          <p>
                            <strong>Cliente pediu para cancelar</strong>
                            {order.cancel_request.reason && `: ${order.cancel_request.reason}`}
                            {order.cancel_request.dispute_id
                              ? answerDeadline(order.cancel_request.expires_at, timeZone)
                              : ` Responda no portal do ${channelNames[channel]}.`}
                          </p>
                          {order.cancel_request.dispute_id && (
                          <div className="connected-order-actions">
                            <Button
                              variant="outline"
                              disabled={busy || !!acting}
                              aria-label={`Aceitar o cancelamento do pedido #${order.number}`}
                              onClick={() => platformPost(order, "answer-yes", { action: "answer_cancel", accept: true })}
                            >
                              Aceitar
                            </Button>
                            <Button
                              variant="ghost"
                              disabled={busy || !!acting}
                              aria-label={`Recusar o cancelamento do pedido #${order.number}`}
                              onClick={() => platformPost(order, "answer-no", { action: "answer_cancel", accept: false })}
                            >
                              Recusar
                            </Button>
                          </div>
                          )}
                        </div>
                      )}
                      {channel && order.sync_error && !history && (
                        <div className="notice delivery-issue" role="alert">
                          <p>
                            <strong>Não sincronizado com o {channelNames[channel]}</strong>
                          </p>
                          <div className="connected-order-actions">
                            <Button
                              variant="outline"
                              disabled={busy || !!acting}
                              aria-label={`Tentar sincronizar de novo o pedido #${order.number}`}
                              onClick={() => platformPost(order, "sync", { action: "retry_sync" })}
                            >
                              Tentar de novo
                            </Button>
                          </div>
                        </div>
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
                              aria-label={`Tentar de novo a entrega do pedido #${order.number}`}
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
                              {cancelRefunds(order.pix_state) ? `Cancelar e devolver o ${paymentNoun(order)}` : "Cancelar"}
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
                          {autoPix && (
                            <Button
                              variant="outline"
                              disabled={busy || !!acting}
                              aria-label={`Conferir o ${paymentNoun(order)} do pedido #${order.number}`}
                              onClick={() => checkPix(order)}
                            >
                              {acting === `pix:${order.id}` ? "Conferindo…" : `Conferir ${paymentNoun(order)}`}
                            </Button>
                          )}
                          {autoPix && (pixAnswers[order.id] || stuckPix) && (
                            <Button
                              variant="outline"
                              disabled={busy || !!acting}
                              aria-label={`Confirmar à mão o ${paymentNoun(order)} do pedido #${order.number}`}
                              onClick={() => open(order, "recebido")}
                            >
                              Confirmar à mão
                            </Button>
                          )}
                          {next && !(cancelKind === "merchant" && order.status === "aguardando_aceite") && (
                            <Button
                              variant={dispatchable ? "outline" : "default"}
                              disabled={busy}
                              onClick={() => open(order, next.status)}
                            >
                              {next.label}
                            </Button>
                          )}
                          {order.status === "aguardando_aceite" && cancelKind !== "merchant" && (
                            <Button
                              variant="outline"
                              disabled={busy}
                              aria-label={`Recusar o pedido #${order.number}`}
                              onClick={() => open(order, "recusado")}
                            >
                              Recusar
                            </Button>
                          )}
                          {canMarkDelivered(order) && (
                            <Button
                              variant="ghost"
                              disabled={busy}
                              aria-label={`Marcar o pedido #${order.number} como entregue`}
                              onClick={() => open(order, "entregue")}
                            >
                              Marcar como entregue
                            </Button>
                          )}
                          {online &&
                            !channel &&
                            (order.status === "aguardando_aceite" ||
                              order.status === "recebido") && (
                              <Button asChild variant="outline">
                                <a
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  href={whatsappConfirmationLink({
                                    ...order,
                                    // Own orders only (platform cards hide this button).
                                    payment_method: order.payment_method === "online" ? null : order.payment_method,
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
                          {canCancel(order.status) && !issue && cancelKind !== "merchant" && (
                            <Button
                              variant="ghost"
                              disabled={busy}
                              onClick={() => open(order, "cancelado")}
                            >
                              {cancelRefunds(order.pix_state) ? `Cancelar e devolver o ${paymentNoun(order)}` : "Cancelar pedido"}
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
      <PlatformCancelDialog
        restaurantId={restaurantId}
        order={platformCancel?.order ?? null}
        refuse={platformCancel?.refuse ?? false}
        onClose={() => setPlatformCancel(null)}
        onDone={onChanged}
      />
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
              const code = String(form.get("code") || "").trim();
              setSubmitting(true);
              try {
                if (status === "entregue" && code && needsDeliveryCode(selected)) {
                  // iFood checks the customer's code and concludes the order; then it is delivered here.
                  await requestJson(`/api/restaurants/${restaurantId}/orders/${selected.id}/platform`, {
                    action: "deliver_with_code",
                    code,
                  });
                  await onChanged();
                } else {
                  await change(
                    selected,
                    status,
                    String(form.get("reason") || "") || undefined,
                    form.get("estimate")
                      ? Number(form.get("estimate"))
                      : undefined,
                  );
                }
                setSelected(null);
              } catch (err) {
                if (err instanceof ApiRequestError && err.status === 409) {
                  // Stale status (e.g. iFood concluded the order meanwhile): the action no longer
                  // applies; the list is reloaded so the card shows where the order is now.
                  setSelected(null);
                  setNotice(err.message);
                  await onChanged();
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
                {cancelRefunds(selected.pix_state) && (
                  <small className="field-help">
                    O {paymentNoun(selected)} volta para o cliente pelo Mercado Pago.
                  </small>
                )}
              </label>
            ) : (
              <>
                <p>
                  Atualizar para{" "}
                  <strong>{statusLabel(status, selected.fulfillment)}</strong>.
                </p>
                {waitsForPix(selected) && (
                  <p className="notice">
                    {paidByCard(selected)
                      ? "O Mercado Pago não mostra este pagamento como aprovado. Confirme só se o dinheiro já entrou de outro jeito: a página do cartão deste pedido deixa de valer."
                      : "O Mercado Pago não mostra este Pix como pago. Confirme só se o dinheiro já entrou de outro jeito: o código deste pedido deixa de valer."}
                  </p>
                )}
                {kind === "accept" && (
                  <label className="form-label">
                    {platformChannel(selected)
                      ? "Tempo estimado em minutos (opcional)"
                      : "Tempo estimado em minutos"}
                    <input
                      type="number"
                      name="estimate"
                      required={!platformChannel(selected)}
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
                {status === "entregue" && needsDeliveryCode(selected) && (
                  <label className="form-label">
                    Código de entrega do cliente
                    <input
                      name="code"
                      inputMode="numeric"
                      autoComplete="off"
                      pattern="[0-9]{4,8}"
                      maxLength={8}
                      title="Só números, de 4 a 8 dígitos"
                    />
                    <small className="field-help">
                      O iFood pede o código que o cliente recebeu no app para concluir o pedido. Sem o
                      código, o pedido fica entregue só aqui no quadro.
                    </small>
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
