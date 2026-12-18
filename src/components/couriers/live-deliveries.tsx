"use client";
import { useMemo } from "react";
import { Check, Lock, TriangleAlert } from "lucide-react";
import { isLate, isNoSignal, type LiveCourier, type LiveOrder } from "@/lib/courier";
import { LiveMap } from "../map/live-map";
import type { LiveMapMarker } from "../map/live-map-inner";
import { Button } from "../ui/button";
import { useCourierAlerts } from "./use-courier-alerts";

function minutesSince(iso: string | null, now: number) {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / 60000));
}

function seenText(iso: string | null, now: number) {
  if (!iso) return "sem sinal";
  const seconds = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  return seconds < 60 ? `há ${seconds} s` : `há ${Math.floor(seconds / 60)} min`;
}

function OrderRow({ order, now }: { order: LiveOrder; now: Date }) {
  const done = order.status === "entregue";
  const late = isLate(order, now);
  return (
    <li className="live-order">
      <strong>#{order.number}</strong>
      <span className="live-order-zone">{order.zone_name ?? "Entrega"}</span>
      {done && (
        <span className="live-tag live-tag-ok">
          <Check size={13} aria-hidden="true" /> Entregue
        </span>
      )}
      {late && (
        <span className="live-tag live-tag-warn">
          <TriangleAlert size={13} aria-hidden="true" /> Atraso
        </span>
      )}
      {order.delivery_issue && (
        <span className="live-tag live-tag-danger">Problema: {order.delivery_issue}</span>
      )}
    </li>
  );
}

function CourierCard({ courier, now }: { courier: LiveCourier; now: Date }) {
  const run = courier.run!;
  const onRoute = run.status === "em_rota";
  const minutes = minutesSince(run.started_at, now.getTime());
  const noSignal = isNoSignal(courier.last_seen_at, run.status, now);
  const silent = minutesSince(courier.last_seen_at, now.getTime());
  return (
    <li className="admin-panel live-card">
      <div className="live-card-head">
        <strong>{courier.name}</strong>
        <span className="field-help">
          {onRoute ? `em rota${minutes === null ? "" : ` ${minutes} min`}` : "saída atribuída, ainda não saiu"}
        </span>
        {noSignal && (
          <span className="live-tag live-tag-warn">
            Sem sinal{silent === null ? "" : ` há ${silent} min`}
          </span>
        )}
      </div>
      <ul className="live-orders">
        {run.orders.map((order) => (
          <OrderRow key={order.id} order={order} now={now} />
        ))}
      </ul>
    </li>
  );
}

export function LiveDeliveries({
  restaurantId,
  restaurantName,
  enabled,
}: {
  restaurantId: string;
  restaurantName: string;
  enabled: boolean;
}) {
  const { live, error, locked, now, refresh } = useCourierAlerts(restaurantId, enabled);
  const at = useMemo(() => new Date(now), [now]);

  const { markers, trails, fitKey } = useMemo(() => {
    const list: LiveMapMarker[] = [];
    const ids: string[] = [];
    if (live) {
      const { lat, lng } = live.restaurant;
      if (lat != null && lng != null) list.push({ id: "restaurant", lat, lng, label: restaurantName, kind: "restaurant" });
      for (const c of live.couriers) {
        if (c.run?.status !== "em_rota" || c.last_lat == null || c.last_lng == null) continue;
        const stale = isNoSignal(c.last_seen_at, c.run.status, at);
        list.push({
          id: c.id,
          lat: c.last_lat,
          lng: c.last_lng,
          label: `${c.name} (${seenText(c.last_seen_at, at.getTime())})`,
          kind: stale ? "courier-stale" : "courier",
        });
        ids.push(c.id);
      }
    }
    // The key changes when data first loads and when couriers or the pin appear, so the map refits then
    // and not on every 10 s refresh.
    const pin = live && live.restaurant.lat != null ? "pin" : "nopin";
    return {
      markers: list,
      trails: (live?.trails ?? []).map((t) => t.points),
      fitKey: `${live ? "loaded" : "loading"}|${pin}|${ids.sort().join(",")}`,
    };
  }, [live, at, restaurantName]);

  if (locked)
    return (
      <section className="admin-panel plan-lock" aria-labelledby="live-lock-title">
        <span className="plan-lock-icon" aria-hidden="true">
          <Lock size={22} />
        </span>
        <span className="eyebrow">Disponível no Profissional</span>
        <h2 id="live-lock-title">Ao vivo</h2>
        <p>O mapa das entregas está disponível no plano Profissional. Peça ao dono do restaurante para ativar.</p>
      </section>
    );
  const active = live?.couriers.filter((c) => c.run) ?? [];
  return (
    <section className="live-grid" aria-label="Entregas ao vivo">
      {error && (
        <div role="alert" className="notice">
          {error}{" "}
          <Button variant="outline" onClick={() => void refresh()}>
            Tentar novamente
          </Button>
        </div>
      )}
      {!live && !error && <p role="status">Carregando entregas…</p>}
      {live && (
        <>
          <div className="live-map">
            <LiveMap markers={markers} trails={trails} height={420} fitKey={fitKey} />
            {live.restaurant.lat == null && (
              <p className="field-help">
                O restaurante ainda não está no mapa. O dono marca o local em Configurações, na parte de Entrega.
              </p>
            )}
          </div>
          <div className="live-list">
            {active.length === 0 ? (
              <div className="admin-panel live-empty">
                <h2>Nenhuma saída agora</h2>
                <p>Quando um pedido for despachado para um motoboy, ele aparece aqui com o tempo em rota.</p>
              </div>
            ) : (
              <ul className="live-cards">
                {active.map((c) => (
                  <CourierCard key={c.id} courier={c} now={at} />
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
