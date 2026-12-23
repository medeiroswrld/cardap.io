"use client";
import { OrderChoices } from "./order-choices";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Check, Clock3, Utensils } from "lucide-react";
import type { RealOrder } from "@/lib/connected-types";
import {
  customerSteps,
  fulfillmentLabel,
  paymentLabel,
  paysFirst,
  statusLabel,
  statusTone,
} from "@/lib/order-flow";
import { money } from "@/lib/utils";
import { ApiRequestError, requestJson } from "@/lib/client-api";
import { loadGuestOrders } from "@/lib/guest-orders";
import { GoogleReviewInvite, ProductFeedbackModal } from "./product-feedback";
import { CardPayment } from "./card-payment";
import { PixPayment } from "./pix-payment";
import { paidByCard, pixCustomerNote, pixPaid } from "@/lib/pix-state";
import { ModeToggle } from "./mode-toggle";
import { useMenuTheme } from "./use-menu-theme";
import { hasOwnStyle, type MenuTheme } from "@/lib/menu-theme";
import { LiveMap } from "./map/live-map";
import { expectedBy } from "@/lib/courier";

const STALE_MS = 3 * 60 * 1000;

function arrivalText(order: RealOrder) {
  const by = expectedBy(order);
  return by
    ? `Chega até ${by.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`
    : "";
}

function ageText(seconds: number) {
  return seconds < 60 ? `Atualizado há ${seconds} s` : `Atualizado há ${Math.floor(seconds / 60)} min`;
}

// Money that has to come back to the customer, after the order was paid.
function PixNote({ order }: { order: RealOrder }) {
  const note = order.status === "aguardando_pagamento" ? null : pixCustomerNote(order, money(order.total_cents));
  if (!note) return null;
  return (
    <div className="notice pix-note" role="status">
      <p>{note.text}</p>
      {note.help && order.pix_whatsapp && (
        <a className="button button-outline" href={order.pix_whatsapp} target="_blank" rel="noopener noreferrer">
          Falar com o restaurante
        </a>
      )}
    </div>
  );
}

// Courier on the map while the order is out for delivery. Without a recent position only the ETA shows.
function DeliveryProgress({ order }: { order: RealOrder }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const courier = order.courier ?? null;
  const arrival = arrivalText(order);
  const age = courier ? Math.max(0, Math.round((now - new Date(courier.last_seen_at).getTime()) / 1000)) : 0;
  const recent = courier !== null && age * 1000 <= STALE_MS;
  const markers = useMemo(
    () =>
      courier && recent
        ? [
            ...(courier.restaurant
              ? [{ id: "restaurant", ...courier.restaurant, label: "Restaurante", kind: "restaurant" as const }]
              : []),
            { id: "courier", lat: courier.lat, lng: courier.lng, label: courier.first_name, kind: "courier" as const },
          ]
        : [],
    [courier, recent],
  );
  const fitKey = `${order.id}:${recent ? "on" : "off"}:${courier?.restaurant ? "pin" : "nopin"}`;
  if (!arrival && !recent) return null;
  return (
    <section className="delivery-progress" aria-label="Acompanhamento da entrega">
      {recent && courier && (
        <>
          <LiveMap markers={markers} height={200} fitKey={fitKey} follow />
          <p>
            <strong>{courier.first_name}</strong> está a caminho
          </p>
        </>
      )}
      <p className="delivery-progress-meta">
        {[recent ? ageText(age) : "", arrival].filter(Boolean).join(" · ")}
      </p>
    </section>
  );
}
export function ConnectedTracking({
  restaurantId,
  slug,
  id,
  theme,
  returned = false,
}: {
  restaurantId: string;
  slug: string;
  id?: string;
  theme?: MenuTheme;
  // Back from Mercado Pago's page, after paying by card.
  returned?: boolean;
}) {
  useMenuTheme(theme);
  const [orders, setOrders] = useState<RealOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [feedbackProduct, setFeedbackProduct] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const refresh = useCallback(async () => {
    try {
      const load = (orderId: string) =>
        requestJson<RealOrder>(
          `/api/restaurants/${restaurantId}/orders/${orderId}`,
        );
      if (id) {
        setOrders([await load(id)]);
        setError("");
        return;
      }
      const key = `menu:${restaurantId}:orders`;
      const stored = (): string[] =>
        JSON.parse(localStorage.getItem(key) || "[]");
      const { orders: found, gone } = await loadGuestOrders(stored(), load);
      setOrders(found);
      setError("");
      // Read again: another tab may have added an order in the meantime.
      if (gone.length)
        localStorage.setItem(
          key,
          JSON.stringify(stored().filter((orderId) => !gone.includes(orderId))),
        );
    } catch (err) {
      setError(
        // Mercado Pago's app opens the phone's own browser to come back, which may not be the one of the order.
        returned && err instanceof ApiRequestError && err.status === 401
          ? "Se o pagamento foi aprovado, o restaurante já recebeu o seu pedido. Para acompanhar, volte ao navegador ou aplicativo em que você fez o pedido."
          : (err as Error).message,
      );
    } finally {
      setLoading(false);
    }
  }, [restaurantId, id, returned]);
  useEffect(() => {
    queueMicrotask(() => void refresh());
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);
  // Whoever comes back from paying is not at a table, even when the order cannot be shown here.
  const away = returned || orders.some((o) => o.fulfillment !== "mesa");
  return (
    <main className="standalone connected-tracking">
      <div className="tracking-top">
        <Link href={`/r/${slug}`} className="back-link">
          <ArrowLeft size={18} /> Voltar ao cardápio
        </Link>
        {!hasOwnStyle(theme) && <ModeToggle compact className="tracking-mode-toggle" />}
      </div>
      <span className="eyebrow">
        {away ? "Da cozinha para você" : "Da cozinha para sua mesa"}
      </span>
      <h1>{id ? "Acompanhe seu pedido" : "Meus pedidos"}</h1>
      <p>
        Atualização automática a cada 5 segundos.
        {away ? "" : " Pagamento no local."}
      </p>
      {loading && <p role="status">Buscando seu pedido…</p>}
      {error && (
        <div className="notice" role="alert">
          {error}{" "}
          <button
            className="button button-secondary"
            onClick={() => void refresh()}
          >
            Tentar novamente
          </button>
        </div>
      )}
      {!loading && !error && !orders.length && (
        <div className="empty-state">
          <Utensils />
          <h2>Nenhum pedido por aqui.</h2>
          <p>Os pedidos desta sessão aparecem aqui após a confirmação.</p>
        </div>
      )}
      {orders.map((order) => (
        <article className="panel connected-order" key={order.id}>
          <div className="panel-heading">
            <h2>Pedido #{order.number}</h2>
            <span className={`status-pill tone-${statusTone(order.status)}`}>
              {statusLabel(order.status, order.fulfillment)}
            </span>
          </div>
          <p>
            {fulfillmentLabel({
              fulfillment: order.fulfillment,
              table: order.dining_tables?.number,
              zone: order.order_addresses?.zone_name,
            })}{" "}
            · {new Date(order.created_at).toLocaleString("pt-BR")}
          </p>
          {order.status === "cancelado" || order.status === "recusado" ? (
            <div className="notice">
              {order.status === "recusado" ? "Recusado" : "Cancelado"}:{" "}
              {order.cancellation_reason}
            </div>
          ) : (
            <ol className="connected-steps">
              {customerSteps(order.fulfillment, paysFirst(order)).map((status, index, steps) => (
                <li
                  key={status}
                  className={
                    index <= steps.indexOf(order.status) ? "complete" : ""
                  }
                >
                  <Check size={17} />
                  {statusLabel(status, order.fulfillment)}
                </li>
              ))}
            </ol>
          )}
          {order.status === "saiu_para_entrega" && <DeliveryProgress order={order} />}
          {order.status === "aguardando_pagamento" &&
            (paidByCard(order) ? (
              <CardPayment order={order} restaurantId={restaurantId} returned={returned} onChange={refresh} />
            ) : (
              <PixPayment order={order} />
            ))}
          {order.status !== "aguardando_pagamento" && paysFirst(order) &&
            !["cancelado", "recusado"].includes(order.status) &&
            (order.pix_state === "pago" || !pixPaid(order.pix_state)) && (
              <p className="notice" role="status">
                {order.pix_state === "pago" ? "Pagamento confirmado." : "Pagamento confirmado pelo restaurante."}
              </p>
            )}
          <PixNote order={order} />
          {order.order_addresses && (
            <p>
              Entregar em {order.order_addresses.street},{" "}
              {order.order_addresses.number}
              {order.order_addresses.complement
                ? ` (${order.order_addresses.complement})`
                : ""}{" "}
              · {order.order_addresses.zone_name}
            </p>
          )}
          {order.payment_method && order.payment_method !== "online" && (
            <p>
              Pagamento: {paymentLabel(order.payment_method, paysFirst(order))}
              {order.change_for_cents
                ? ` · troco para ${money(order.change_for_cents)}`
                : ""}
            </p>
          )}
          {order.estimate_minutes && (
            <p>
              <Clock3 size={16} /> Estimativa informada pela equipe:{" "}
              {order.estimate_minutes} minutos.
            </p>
          )}
          <div className="checkout-summary">
            {order.order_items.map((item) => (
              <div key={item.id}>
                <span>
                  {item.quantity}× {item.product_name}
                  <OrderChoices
                    removed={item.removed_ingredients}
                    additions={item.add_ons}
                  />
                  {item.note && <small> — {item.note}</small>}
                </span>
                <strong>{money(item.quantity * item.unit_price_cents)}</strong>
              </div>
            ))}
            {(order.discount_cents ?? 0) > 0 && (
              <div className="discount-row">
                <span>Desconto{order.coupon_code ? ` (${order.coupon_code})` : ""}</span>
                <strong>−{money(order.discount_cents ?? 0)}</strong>
              </div>
            )}
            {order.delivery_fee_cents > 0 && (
              <div>
                <span>Taxa de entrega</span>
                <strong>{money(order.delivery_fee_cents)}</strong>
              </div>
            )}
            <div className="total-row">
              <span>Total</span>
              <strong>{money(order.total_cents)}</strong>
            </div>
          </div>
          {order.status === "entregue" && (
            <section className="delivered-feedback">
              {order.feedback_enabled !== false && (
                <>
                  <h3>Seu pedido chegou. Conta pra gente?</h3>
                  <p>Curta e comente os pratos que você provou.</p>
                  <div className="feedback-product-buttons">
                    {Array.from(
                      new Map(
                        // Guest tracking only shows own orders, whose items always have a product.
                        order.order_items.flatMap((item) =>
                          item.product_id ? [[item.product_id, { ...item, product_id: item.product_id }] as const] : [],
                        ),
                      ).values(),
                    ).map((item) => (
                      <button
                        key={item.product_id}
                        className="button button-outline"
                        onClick={() =>
                          setFeedbackProduct({
                            id: item.product_id,
                            name: item.product_name,
                          })
                        }
                      >
                        Avaliar {item.product_name}
                      </button>
                    ))}
                  </div>
                </>
              )}
              <GoogleReviewInvite url={order.google_review_url} />
            </section>
          )}
        </article>
      ))}
      <ProductFeedbackModal
        restaurantId={restaurantId}
        product={feedbackProduct}
        onClose={() => setFeedbackProduct(null)}
      />
    </main>
  );
}
