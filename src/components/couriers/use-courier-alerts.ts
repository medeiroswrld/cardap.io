"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiRequestError, apiErrorCode, apiErrorMessages, requestJson } from "@/lib/client-api";
import { alertsFor, type CourierAlert, type CouriersLive } from "@/lib/courier";
import { chime, MUTE_KEY } from "../use-order-alerts";

export type Alert = CourierAlert & { key: string };

const POLL_MS = 10000;

export function alertKey(a: CourierAlert) {
  return `${a.kind}:${a.courierId}:${a.orderId ?? ""}`;
}

// Polls /couriers/live every 10 s while the tab is visible and chimes once per new alert key
// (kind:courierId:orderId). With `enabled` false (Essencial, other pages) it makes no requests.
export function useCourierAlerts(restaurantId: string, enabled: boolean) {
  const [live, setLive] = useState<CouriersLive | null>(null);
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const stopped = useRef(false);
  const ticket = useRef(0);
  const audio = useRef<AudioContext | null>(null);
  const seen = useRef<Set<string> | null>(null);

  const refresh = useCallback(async () => {
    const mine = ++ticket.current;
    try {
      const data = await requestJson<CouriersLive>(`/api/restaurants/${restaurantId}/couriers/live`);
      if (mine !== ticket.current) return;
      stopped.current = false;
      setLocked(false);
      setLive(data);
      setError("");
      setNow(Date.now());
    } catch (err) {
      if (mine !== ticket.current) return;
      // A plan without tracking will not change by itself: stop asking.
      // The API sends the Portuguese text of PLAN_REQUIRED, so requestJson cannot attach the code.
      const planLocked =
        apiErrorCode(err) === "PLAN_REQUIRED" ||
        (err instanceof ApiRequestError && err.status === 403 && err.message.startsWith(apiErrorMessages.PLAN_REQUIRED));
      if (planLocked) {
        stopped.current = true;
        setLocked(true);
      }
      setError((err as Error).message);
    }
  }, [restaurantId]);

  useEffect(() => {
    if (!enabled) return;
    stopped.current = false;
    queueMicrotask(() => void refresh());
    const requests = ticket;
    const poll = () => {
      if (!document.hidden && !stopped.current) void refresh();
    };
    const timer = setInterval(poll, POLL_MS);
    document.addEventListener("visibilitychange", poll);
    return () => {
      requests.current++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [enabled, refresh]);

  // Browsers block audio until a gesture: the context is created on the first click or key press.
  useEffect(() => {
    if (!enabled) return;
    const unlock = () => {
      try {
        audio.current ??= new AudioContext();
        audio.current.resume().catch(() => {});
      } catch {}
    };
    window.addEventListener("pointerdown", unlock, { once: true });
    window.addEventListener("keydown", unlock, { once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, [enabled]);

  const current = enabled ? live : null;
  const alerts = useMemo<Alert[]>(() => {
    if (!current) return [];
    const at = new Date(now);
    return current.couriers.flatMap((c) => alertsFor(c, at)).map((a) => ({ ...a, key: alertKey(a) }));
  }, [current, now]);

  useEffect(() => {
    if (!enabled || !current) {
      seen.current = null;
      return;
    }
    const keys = alerts.map((a) => a.key);
    const before = seen.current;
    seen.current = new Set(keys);
    if (before === null) return; // the first load is not "new"
    if (!keys.some((k) => !before.has(k))) return;
    try {
      if (localStorage.getItem(MUTE_KEY) === "1") return;
      if (audio.current) chime(audio.current);
    } catch {}
  }, [alerts, current, enabled]);

  return { live: current, alerts, error: enabled ? error : "", locked: !enabled || locked, now, refresh };
}
