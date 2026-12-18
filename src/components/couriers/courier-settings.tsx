"use client";
import { useState } from "react";
import { requestJson } from "@/lib/client-api";
import type { RestaurantRow } from "@/lib/connected-types";
import { LiveMap } from "../map/live-map";
import { Button } from "../ui/button";

type Pin = { lat: number; lng: number };

function Switch({
  label,
  help,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  help: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="courier-switch">
      <button
        type="button"
        className={`switch ${checked ? "checked" : ""}`}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span />
      </button>
      <div>
        <strong>{label}</strong>
        <p className="field-help">{help}</p>
      </div>
    </div>
  );
}

// Owner-only rules for the courier settlement and the restaurant pin used by the live map.
export function CourierSettings({
  restaurantId,
  restaurant,
  onChanged,
}: {
  restaurantId: string;
  restaurant: RestaurantRow;
  onChanged: () => void;
}) {
  const url = `/api/restaurants/${restaurantId}/courier-settings`;
  const [rules, setRules] = useState({
    fee_from_cash: restaurant.courier_fee_from_cash ?? false,
    paid_failed_runs: restaurant.courier_paid_failed_runs ?? true,
  });
  const saved: Pin | null =
    restaurant.location_lat != null && restaurant.location_lng != null
      ? { lat: restaurant.location_lat, lng: restaurant.location_lng }
      : null;
  const [pin, setPin] = useState<Pin | null>(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  async function post(body: unknown, done: string) {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await requestJson(url, body);
      setNote(done);
      onChanged();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function toggle(key: keyof typeof rules, value: boolean) {
    const next = { ...rules, [key]: value };
    setRules(next);
    if (!(await post({ rules: next }, "Regra salva."))) setRules(rules);
  }

  const dirty = (pin?.lat ?? null) !== (saved?.lat ?? null) || (pin?.lng ?? null) !== (saved?.lng ?? null);
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  const place = (lat: number, lng: number) => setPin({ lat: round(lat), lng: round(lng) });

  function useMyLocation() {
    if (!navigator.geolocation) return setError("Este navegador não informa a localização.");
    navigator.geolocation.getCurrentPosition(
      (p) => place(p.coords.latitude, p.coords.longitude),
      () => setError("Não foi possível obter a localização. Toque no mapa para marcar o restaurante."),
      { timeout: 10000 },
    );
  }

  return (
    <section className="admin-panel connected-panel form-stack courier-settings">
      <h2>Entregadores</h2>
      <Switch
        label="O motoboy desconta a taxa do dinheiro que recebeu"
        help="Ligado: ele devolve o dinheiro recebido menos as taxas do dia. Desligado: devolve tudo e recebe as taxas à parte."
        checked={rules.fee_from_cash}
        disabled={busy}
        onChange={(v) => void toggle("fee_from_cash", v)}
      />
      <Switch
        label="Pagar a taxa quando o pedido sai e é cancelado"
        help="Vale para pedidos cancelados depois que o motoboy saiu, por exemplo cliente que não atendeu. Pedido que volta para a loja não conta."
        checked={rules.paid_failed_runs}
        disabled={busy}
        onChange={(v) => void toggle("paid_failed_runs", v)}
      />
      <p className="field-help">O acerto usa as regras do momento em que você clica em Acertar e guarda quais foram usadas.</p>

      <h3>Marque o restaurante no mapa</h3>
      <p className="field-help">
        Toque no mapa para colocar o pino. Sem ele, o mapa ao vivo centraliza no primeiro motoboy em rota.
      </p>
      <LiveMap
        markers={pin ? [{ id: "restaurant", lat: pin.lat, lng: pin.lng, label: restaurant.name, kind: "restaurant" }] : []}
        height={300}
        fitKey={`${restaurantId}|${saved ? "pin" : "nopin"}`}
        onPick={place}
      />
      <div className="connected-toolbar">
        <Button disabled={busy || !pin || !dirty} onClick={() => pin && void post({ location: pin }, "Local do restaurante salvo.")}>
          Salvar local
        </Button>
        <Button variant="outline" disabled={busy} onClick={useMyLocation}>
          Usar minha localização
        </Button>
        {saved && (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={async () => {
              if (await post({ location: { lat: null, lng: null } }, "Local do restaurante removido.")) setPin(null);
            }}
          >
            Remover pino
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {note && <p role="status">{note}</p>}
    </section>
  );
}
