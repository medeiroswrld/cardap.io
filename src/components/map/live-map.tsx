"use client";

import dynamic from "next/dynamic";
import type { LiveMapProps } from "./live-map-inner";

// Leaflet touches `window`, so it is loaded client-side only.
export const LiveMap = dynamic<LiveMapProps>(() => import("./live-map-inner"), {
  ssr: false,
  loading: () => null,
});
