"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { contactPhone } from "@/lib/phone";
import { MAX_LOCATION_POINTS } from "@/lib/courier";
import { paymentNames } from "@/lib/order-flow";
import { money } from "@/lib/utils";

// Tokens live here: never log them or put them in a URL.
const STORAGE_KEY = "fomeplay:courier:v1";
const POLL_MS = 20000;
const SEND_EVERY_MS = 15000;
const SEND_AFTER_METERS = 50;
const MIN_GAP_MS = 3000;
const BUFFER_CAP = 200;

type Pairing = { restaurantId: string; name: string; token: string };
type CourierOrder = {
  id: string;
  number: number;
  status: string;
  customer_name: string | null;
  customer_phone: string | null;
  street: string | null;
  address_number: string | null;
  complement: string | null;
  reference: string | null;
  zone_name: string | null;
  payment_method: string | null;
  total_cents: number;
  change_for_cents: number | null;
  pix_paid: boolean;
  delivery_issue: string | null;
  // Migration 026 (absent before it). iFood asked for the customer's delivery code.
  delivery_code_required?: boolean;
  // Platform delivery instructions ("Deixar na portaria").
  delivery_notes?: string | null;
  // Platform cash amount to collect, when the platform sent one (else the order total).
  cash_due_cents?: number | null;
};
type Me = {
  restaurant: { id: string; name: string };
  courier: { name: string };
  tracking: boolean;
  run: { id: string; status: string; orders: CourierOrder[] } | null;
};
type Point = { lat: number; lng: number; accuracy_m: number | null; recorded_at: string };

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readPairings(): Pairing[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is Pairing =>
        !!p && typeof p.restaurantId === "string" && typeof p.name === "string" && typeof p.token === "string",
    );
  } catch {
    return [];
  }
}

function writePairings(list: Pairing[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Private mode / full storage: the session still works until the page closes.
  }
}

async function api<T>(path: string, token: string | null, init?: { method?: string; body?: unknown }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: init?.method ?? "GET",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
    });
  } catch {
    throw new ApiError(0, "Sem internet. Tente de novo quando o sinal voltar.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && typeof data.error === "string" ? data.error : "Não foi possível concluir. Tente de novo.";
    throw new ApiError(response.status, message);
  }
  return data as T;
}

function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}

function addressOf(o: CourierOrder): string {
  const line = [o.street, o.address_number].filter(Boolean).join(", ");
  return [line, o.zone_name].filter(Boolean).join(" - ");
}

// Tracks the courier while the run is out: buffers fixes, sends every 15 s or after 50 m, 50 per request,
// never closer than 3 s, and keeps unsent points across failures. Everything stops on cleanup.
function useTracking(opts: {
  enabled: boolean;
  token: string;
  runId: string | null;
  onRevoked: () => void;
  onNotice: (message: string | null) => void;
  onRunGone: () => void;
}) {
  const { enabled, token, runId, onRevoked, onNotice, onRunGone } = opts;
  const callbacks = useRef({ onRevoked, onNotice, onRunGone });
  useEffect(() => {
    callbacks.current = { onRevoked, onNotice, onRunGone };
  });

  useEffect(() => {
    if (!enabled || !runId) return;
    let stopped = false;
    let buffer: Point[] = [];
    let inFlight = false;
    let lastAttempt = 0;
    let lastSent = 0;
    let lastSentPos: { lat: number; lng: number } | null = null;
    let lastPos: { lat: number; lng: number } | null = null;
    let watchId: number | null = null;
    let wakeLock: { release: () => Promise<void> } | null = null;

    async function flush() {
      const now = Date.now();
      if (stopped || inFlight || buffer.length === 0 || now - lastAttempt < MIN_GAP_MS) return;
      inFlight = true;
      lastAttempt = now;
      const batch = buffer.slice(0, MAX_LOCATION_POINTS);
      try {
        await api("/api/courier/locations", token, { method: "POST", body: { run_id: runId, points: batch } });
        buffer = buffer.slice(batch.length);
        lastSent = Date.now();
        lastSentPos = lastPos;
      } catch (error) {
        if (stopped) return;
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 401) {
          stopped = true;
          callbacks.current.onRevoked();
        } else if (status === 403 || status === 409) {
          // Plan without tracking or the run is no longer open: these points will never be accepted.
          buffer = [];
          callbacks.current.onNotice(error instanceof Error ? error.message : null);
          if (status === 409) callbacks.current.onRunGone();
        }
        // 429, network and 5xx: keep the points and try again on the next tick.
      } finally {
        inFlight = false;
      }
    }

    function onPosition(position: GeolocationPosition) {
      callbacks.current.onNotice(null);
      const here = { lat: position.coords.latitude, lng: position.coords.longitude };
      lastPos = here;
      buffer.push({
        lat: here.lat,
        lng: here.lng,
        accuracy_m: Number.isFinite(position.coords.accuracy) ? Math.round(position.coords.accuracy) : null,
        recorded_at: new Date(position.timestamp || Date.now()).toISOString(),
      });
      if (buffer.length > BUFFER_CAP) buffer = buffer.slice(buffer.length - BUFFER_CAP);
      const moved = lastSentPos ? distanceMeters(lastSentPos, here) : Infinity;
      if (moved >= SEND_AFTER_METERS || Date.now() - lastSent >= SEND_EVERY_MS) void flush();
    }

    function onError(error: GeolocationPositionError) {
      callbacks.current.onNotice(
        error.code === error.PERMISSION_DENIED
          ? "A localização está bloqueada. As entregas continuam, mas o restaurante não vê o seu trajeto. Libere a localização nas configurações do navegador."
          : "Sem sinal de localização por enquanto. Vamos tentar de novo.",
      );
    }

    async function acquireWakeLock() {
      const api = (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } })
        .wakeLock;
      if (!api || document.visibilityState !== "visible" || wakeLock) return;
      try {
        const lock = await api.request("screen");
        if (stopped) void lock.release().catch(() => {});
        else wakeLock = lock;
      } catch {
        // Battery saver or unsupported: the notice already asks to keep the screen open.
      }
    }
    function releaseWakeLock() {
      const lock = wakeLock;
      wakeLock = null;
      if (lock) void lock.release().catch(() => {});
    }
    function onVisibility() {
      if (document.visibilityState === "visible") void acquireWakeLock();
      else releaseWakeLock();
    }

    if (navigator.geolocation) {
      watchId = navigator.geolocation.watchPosition(onPosition, onError, {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 30000,
      });
    } else {
      callbacks.current.onNotice("Este navegador não informa a localização. As entregas continuam sem o trajeto.");
    }
    const timer = window.setInterval(() => {
      if (Date.now() - lastSent >= SEND_EVERY_MS) void flush();
    }, 5000);
    document.addEventListener("visibilitychange", onVisibility);
    void acquireWakeLock();

    return () => {
      stopped = true;
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      releaseWakeLock();
    };
  }, [enabled, token, runId]);
}

function PairScreen({
  notice,
  onPaired,
  onCancel,
}: {
  notice: string | null;
  onPaired: (pairing: Pairing) => void;
  onCancel: (() => void) | null;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!/^\d{6}$/.test(code)) {
      setError("Digite os 6 números do código.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const data = await api<{ token: string; restaurant: { id: string; name: string } }>("/api/courier/pair", null, {
        method: "POST",
        body: { code, platform: "web" },
      });
      onPaired({ restaurantId: data.restaurant.id, name: data.restaurant.name, token: data.token });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível conectar.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-5 px-5 py-8">
      <h1 className="text-3xl font-extrabold">Minhas entregas</h1>
      <p className="text-base" style={{ color: "var(--muted)" }}>
        Peça ao restaurante o código de 6 números e digite abaixo.
      </p>
      {notice && (
        <p role="alert" className="rounded-xl p-4 text-base font-semibold" style={{ background: "var(--soft)" }}>
          {notice}
        </p>
      )}
      <form onSubmit={submit} className="flex flex-col gap-4">
        <label className="flex flex-col gap-2 text-base font-semibold">
          Código de 6 dígitos
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            placeholder="000000"
            className="h-16 rounded-xl border px-4 text-center text-3xl font-extrabold tracking-[0.4em]"
            style={{ borderColor: "var(--border)", background: "var(--surface)" }}
          />
        </label>
        {error && (
          <p role="alert" className="text-base font-semibold" style={{ color: "#a32929" }}>
            {error}
          </p>
        )}
        <button className="button button-primary !min-h-16 !text-base" disabled={busy || code.length !== 6}>
          {busy ? "Conectando..." : "Conectar"}
        </button>
        {onCancel && (
          <button type="button" className="button button-ghost !min-h-14 !text-base" onClick={onCancel}>
            Voltar
          </button>
        )}
      </form>
    </main>
  );
}

function OrderCard({
  order,
  out,
  busy,
  onFinish,
}: {
  order: CourierOrder;
  out: boolean;
  busy: boolean;
  onFinish: (result: "entregue" | "problema", reason?: string, code?: string) => Promise<boolean>;
}) {
  const [mode, setMode] = useState<"idle" | "confirm" | "problem">("idle");
  const [reason, setReason] = useState("");
  const [code, setCode] = useState("");
  const address = addressOf(order);
  const phone = contactPhone(order.customer_phone ?? "");
  const big = "button !min-h-14 !text-base flex-1";
  const reasonOk = reason.trim().length >= 3 && reason.trim().length <= 200;
  const needsCode = order.delivery_code_required === true;
  const codeOk = /^\d{4,8}$/.test(code);
  const cashDue = order.cash_due_cents ?? order.total_cents;
  const toBring = order.change_for_cents && order.change_for_cents > cashDue ? order.change_for_cents - cashDue : 0;

  return (
    <li className="flex flex-col gap-3 rounded-2xl border p-4" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
      <div className="flex items-baseline justify-between gap-3">
        <strong className="text-xl">#{order.number}</strong>
        <span className="text-base font-semibold">{order.customer_name}</span>
      </div>
      <p className="text-lg font-semibold">{address || "Endereço não informado"}</p>
      {(order.complement || order.reference) && (
        <p className="text-base" style={{ color: "var(--muted)" }}>
          {[order.complement, order.reference].filter(Boolean).join(" · ")}
        </p>
      )}
      <p className="text-base font-semibold">
        {order.payment_method === "dinheiro"
          ? `Cobrar ${money(cashDue)} em dinheiro${order.change_for_cents ? ` (troco para ${money(order.change_for_cents)}${toBring ? `: levar ${money(toBring)}` : ""})` : ""}`
          : order.pix_paid || order.payment_method === "pix"
            ? "Pix: já pago"
            : order.payment_method === "online"
              ? "Pago online na plataforma: não cobrar"
              : `Pagamento: ${(order.payment_method && (paymentNames as Record<string, string>)[order.payment_method]) || "no local"}`}
      </p>
      {order.delivery_notes && (
        <p className="rounded-lg p-3 text-base" style={{ background: "var(--soft)" }}>
          Obs. da entrega: {order.delivery_notes}
        </p>
      )}
      {needsCode && <p className="text-base font-semibold">Peça o código de entrega ao cliente.</p>}
      {order.delivery_issue && (
        <p className="rounded-lg p-3 text-base" style={{ background: "var(--soft)" }}>
          Problema informado: {order.delivery_issue}
        </p>
      )}
      {address && (
        <div className="flex gap-2">
          <a
            className={`${big} button-outline`}
            href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Abrir no Maps
          </a>
          <a
            className={`${big} button-outline`}
            href={`https://waze.com/ul?q=${encodeURIComponent(address)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Waze
          </a>
        </div>
      )}
      {phone.localizer && <p className="text-base">Código para a ligação: {phone.localizer}</p>}
      {phone.tel && (
        <div className="flex gap-2">
          <a className={`${big} button-outline`} href={`tel:${phone.tel}`}>
            Ligar
          </a>
          {phone.whatsapp && (
            <a
              className={`${big} button-outline`}
              href={`https://wa.me/${phone.whatsapp}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              WhatsApp
            </a>
          )}
        </div>
      )}
      {out && mode === "idle" && (
        <div className="flex gap-2">
          <button className={`${big} button-primary`} onClick={() => setMode("confirm")} disabled={busy}>
            Entreguei
          </button>
          <button className={`${big} button-outline`} onClick={() => setMode("problem")} disabled={busy}>
            Tive um problema
          </button>
        </div>
      )}
      {out && mode === "confirm" && (
        <div className="flex flex-col gap-2">
          {needsCode && (
            <label className="flex flex-col gap-2 text-base font-semibold">
              Código de entrega do cliente
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
                inputMode="numeric"
                autoComplete="off"
                className="rounded-xl border p-3 text-lg"
                style={{ borderColor: "var(--border)", background: "var(--surface)" }}
              />
            </label>
          )}
          <div className="flex gap-2">
            <button
              className={`${big} button-primary`}
              disabled={busy || (needsCode && !codeOk)}
              onClick={async () => {
                const done = await onFinish("entregue", undefined, needsCode ? code : undefined);
                // A wrong code stays on this step, to type it again.
                if (!done && !needsCode) setMode("idle");
              }}
            >
              Confirmar entrega
            </button>
            <button className={`${big} button-outline`} onClick={() => setMode("idle")} disabled={busy}>
              Voltar
            </button>
          </div>
        </div>
      )}
      {out && mode === "problem" && (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-2 text-base font-semibold">
            O que aconteceu?
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value.slice(0, 200))}
              rows={3}
              className="rounded-xl border p-3 text-base"
              style={{ borderColor: "var(--border)", background: "var(--surface)" }}
            />
          </label>
          <div className="flex gap-2">
            <button
              className={`${big} button-danger`}
              disabled={busy || !reasonOk}
              onClick={async () => {
                if (await onFinish("problema", reason.trim())) {
                  setMode("idle");
                  setReason("");
                }
              }}
            >
              Enviar problema
            </button>
            <button className={`${big} button-outline`} onClick={() => setMode("idle")} disabled={busy}>
              Voltar
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

function Deliveries({
  pairing,
  onRevoked,
  onRemove,
  onAdd,
}: {
  pairing: Pairing;
  onRevoked: () => void;
  onRemove: () => void;
  onAdd: () => void;
}) {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trackingNotice, setTrackingNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const token = pairing.token;

  const load = useCallback(async () => {
    try {
      const data = await api<Me>("/api/courier/me", token);
      setMe(data);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onRevoked();
      else setError(e instanceof Error ? e.message : "Não foi possível atualizar.");
    }
  }, [token, onRevoked]);

  useEffect(() => {
    // Poll on a timer; the first load is a microtask so no state is set synchronously in the effect.
    const first = window.setTimeout(() => void load(), 0);
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [load]);

  const run = me?.run ?? null;
  const out = run?.status === "em_rota";
  const tracking = !!me?.tracking && out;
  useTracking({
    enabled: tracking,
    token,
    runId: run?.id ?? null,
    onRevoked,
    onNotice: setTrackingNotice,
    onRunGone: () => void load(),
  });

  async function act(fn: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onRevoked();
      else {
        setError(e instanceof Error ? e.message : "Não foi possível concluir.");
        // Stale screen (409): refresh the run, but keep the message and the pairing.
        if (e instanceof ApiError && e.status === 409) void load().then(() => setError(e.message));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col gap-4 px-4 py-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-extrabold">{me?.restaurant.name ?? pairing.name}</h1>
        <p className="text-base" style={{ color: "var(--muted)" }}>
          Minhas entregas{me ? ` · ${me.courier.name}` : ""}
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-xl p-4 text-base font-semibold" style={{ background: "var(--soft)" }}>
          {error}
        </p>
      )}

      {out && tracking && (
        <p className="rounded-xl p-4 text-base font-bold" style={{ background: "var(--soft)" }}>
          Mantenha esta tela aberta para o restaurante acompanhar a entrega.
        </p>
      )}
      {out && tracking && trackingNotice && (
        <p role="alert" className="rounded-xl p-4 text-base font-semibold" style={{ background: "var(--soft)" }}>
          {trackingNotice}
        </p>
      )}

      {!me && !error && <p className="text-base">Carregando...</p>}
      {me && !run && (
        <p className="rounded-xl p-5 text-center text-lg font-semibold" style={{ background: "var(--soft)" }}>
          Nenhuma entrega no momento
        </p>
      )}
      {run && !out && (
        <button
          className="button button-primary !min-h-16 !text-lg"
          disabled={busy}
          onClick={() => void act(() => api(`/api/courier/runs/${run.id}/start`, token, { method: "POST" }))}
        >
          Saí
        </button>
      )}
      {run && (
        <ul className="flex flex-col gap-3">
          {run.orders.map((order) => (
            <OrderCard
              key={order.id}
              order={order}
              out={!!out}
              busy={busy}
              onFinish={(result, reason, code) =>
                act(() =>
                  api(`/api/courier/orders/${order.id}/finish`, token, {
                    method: "POST",
                    body: result === "problema" ? { result, reason } : code ? { result, code } : { result },
                  }),
                )
              }
            />
          ))}
        </ul>
      )}

      <footer className="mt-4 flex flex-col gap-2">
        <button className="button button-outline !min-h-14 !text-base" onClick={onAdd}>
          Conectar outro restaurante
        </button>
        <button className="button button-ghost !min-h-14 !text-base" onClick={onRemove}>
          Desconectar este restaurante
        </button>
      </footer>
    </main>
  );
}

export function CourierWebApp() {
  const [pairings, setPairings] = useState<Pairing[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const list = readPairings();
      setPairings(list);
      setActiveId(list[0]?.restaurantId ?? null);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const remove = useCallback((restaurantId: string) => {
    setPairings((current) => {
      const next = (current ?? []).filter((p) => p.restaurantId !== restaurantId);
      writePairings(next);
      return next;
    });
    setActiveId((current) => (current === restaurantId ? null : current));
  }, []);

  if (pairings === null) return <main className="mx-auto max-w-md px-5 py-10 text-base">Carregando...</main>;

  const active = pairings.find((p) => p.restaurantId === activeId) ?? pairings[0] ?? null;

  if (!active || adding) {
    return (
      <PairScreen
        notice={notice}
        onCancel={active ? () => setAdding(false) : null}
        onPaired={(pairing) => {
          const next = [...pairings.filter((p) => p.restaurantId !== pairing.restaurantId), pairing];
          writePairings(next);
          setPairings(next);
          setActiveId(pairing.restaurantId);
          setAdding(false);
          setNotice(null);
        }}
      />
    );
  }

  return (
    <>
      {pairings.length > 1 && (
        <nav
          aria-label="Restaurantes"
          className="mx-auto flex max-w-md gap-2 overflow-x-auto px-4 pt-4"
        >
          {pairings.map((p) => (
            <button
              key={p.restaurantId}
              className={`button !min-h-12 !text-base ${p.restaurantId === active.restaurantId ? "button-primary" : "button-outline"}`}
              aria-pressed={p.restaurantId === active.restaurantId}
              onClick={() => setActiveId(p.restaurantId)}
            >
              {p.name}
            </button>
          ))}
        </nav>
      )}
      <Deliveries
        key={active.restaurantId}
        pairing={active}
        onAdd={() => {
          setNotice(null);
          setAdding(true);
        }}
        onRemove={() => remove(active.restaurantId)}
        onRevoked={() => {
          setNotice(`Este celular foi desconectado de ${active.name}. Peça um novo código ao restaurante.`);
          remove(active.restaurantId);
        }}
      />
    </>
  );
}
