"use client";

import L from "leaflet";
import { useEffect, useRef } from "react";
import type { FleetResponse } from "@/lib/ui/types";

const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services";

/**
 * /landed: where the landed balloons are (touchdown, or presumed: silent a day and forecast to be down) on an
 * interactive map. Marker and name only. Refreshes every minute.
 */
export default function LandedMap() {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!el.current) return;
    const m = L.map(el.current, { worldCopyJump: true, minZoom: 2, maxZoom: 16 }).setView([30, -30], 3);
    L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
      maxZoom: 16,
      attribution: "Esri, HERE, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors",
    }).addTo(m);
    L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 16 }).addTo(m);
    const g = L.layerGroup().addTo(m);
    let fitted = false;
    let stop = false;
    const load = async () => {
      try {
        const r = await fetch("/api/fleet?cached=1", { cache: "no-store" });
        if (!r.ok || stop) return;
        const fleet = (await r.json()) as FleetResponse;
        const landed = fleet.balloons.filter((b) => b.status === "landed");
        g.clearLayers();
        for (const b of landed) {
          L.circleMarker([b.lat, b.lon], { radius: 6, color: "#0c1622", weight: 1.5, fillColor: "#9fb0bf", fillOpacity: 1, interactive: false }).addTo(g);
          L.marker([b.lat, b.lon], {
            icon: L.divIcon({ className: "", html: `<span class="lbl">${b.id}</span>`, iconAnchor: [-9, 8] }),
            keyboard: false,
            interactive: false,
          }).addTo(g);
        }
        if (!fitted && landed.length) {
          fitted = true;
          m.fitBounds(L.latLngBounds(landed.map((b) => [b.lat, b.lon] as [number, number])).pad(0.3), { maxZoom: 8 });
        }
      } catch {
        /* offline: keep what is shown */
      }
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      stop = true;
      clearInterval(id);
      m.remove();
    };
  }, []);
  return <div ref={el} style={{ position: "fixed", inset: 0, background: "#0b1520" }} />;
}
