"use client";

import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { useEffect, useRef } from "react";
import { needsRefit } from "@/lib/courier";

export type LiveMapMarker = {
  id: string;
  lat: number;
  lng: number;
  label: string;
  kind: "restaurant" | "courier" | "courier-stale";
};

export type LiveMapProps = {
  markers: LiveMapMarker[];
  trails?: [number, number][][];
  height: number;
  fitKey: string;
  // Re-fit when a courier marker leaves the visible area (customer tracking).
  follow?: boolean;
  // When set, a click on the map reports the point (used to place the restaurant pin).
  onPick?: (lat: number, lng: number) => void;
};

const TILES_URL = process.env.NEXT_PUBLIC_MAP_TILES_URL;
const ATTRIBUTION = process.env.NEXT_PUBLIC_MAP_TILES_ATTRIBUTION ?? "";

const KIND_COLOR: Record<LiveMapMarker["kind"], string> = {
  restaurant: "var(--brand)",
  courier: "var(--green)",
  "courier-stale": "var(--muted)",
};

function markerIcon(m: LiveMapMarker) {
  const el = document.createElement("div");
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", m.label);
  el.title = m.label;
  Object.assign(el.style, {
    width: "22px",
    height: "22px",
    borderRadius: m.kind === "restaurant" ? "6px" : "50%",
    background: KIND_COLOR[m.kind],
    border: "3px solid var(--surface)",
    boxShadow: "0 1px 4px rgba(0,0,0,.35)",
  });
  return L.divIcon({
    html: el,
    className: "",
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

function reducedMotion() {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export default function LiveMapInner({ markers, trails, height, fitKey, follow, onPick }: LiveMapProps) {
  const host = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const lastFit = useRef<string | null>(null);
  const pick = useRef(onPick);
  useEffect(() => {
    pick.current = onPick;
  }, [onPick]);

  useEffect(() => {
    if (!TILES_URL || !host.current) return;
    const m = L.map(host.current, {
      zoomControl: true,
      attributionControl: true,
      ...(reducedMotion() ? { zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false } : {}),
    });
    L.tileLayer(TILES_URL, { attribution: ATTRIBUTION, maxZoom: 19 }).addTo(m);
    layer.current = L.layerGroup().addTo(m);
    m.setView([-14.2, -51.9], 4);
    m.on("click", (e: L.LeafletMouseEvent) => pick.current?.(e.latlng.lat, e.latlng.lng));
    map.current = m;
    return () => {
      m.remove();
      map.current = null;
      layer.current = null;
      lastFit.current = null;
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    const group = layer.current;
    if (!m || !group) return;
    group.clearLayers();
    for (const line of trails ?? []) {
      if (line.length > 1)
        L.polyline(line, { color: "#33704d", weight: 3, opacity: 0.7 }).addTo(group);
    }
    for (const mk of markers) {
      L.marker([mk.lat, mk.lng], { icon: markerIcon(mk), keyboard: false }).addTo(group);
    }
    const points: L.LatLngTuple[] = markers.map((x) => [x.lat, x.lng]);
    const b = m.getBounds();
    const drifted =
      !!follow &&
      lastFit.current === fitKey &&
      needsRefit(
        { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() },
        markers.filter((x) => x.kind !== "restaurant"),
      );
    if (lastFit.current !== fitKey || drifted) {
      lastFit.current = fitKey;
      const animate = !reducedMotion();
      if (points.length === 1) m.setView(points[0], 15, { animate });
      else if (points.length > 1)
        m.fitBounds(L.latLngBounds(points), { padding: [32, 32], maxZoom: 16, animate });
    }
  }, [markers, trails, fitKey, follow]);

  if (!TILES_URL)
    return (
      <div
        role="status"
        style={{ height }}
        className="grid place-items-center rounded-[var(--radius)] border border-[var(--border)] bg-[var(--soft)] text-sm text-[var(--muted)]"
      >
        Mapa indisponível
      </div>
    );
  return (
    <div
      ref={host}
      style={{ height }}
      className="w-full overflow-hidden rounded-[var(--radius)] border border-[var(--border)]"
    />
  );
}
