"use client";

import L from "leaflet";
import { useEffect, useRef } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import { unwrap } from "@/lib/ui/format";

const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas";
const YELLOW = "#e9d23b";

/** Altitude → color for spaghetti trajectories (low = blue, high = magenta). */
function altColor(alt: number) {
  const f = Math.max(0, Math.min(1, (alt - 8000) / 14000));
  const hue = 200 + f * 120;
  return `hsl(${hue}, 70%, 65%)`;
}

interface Props {
  fleet: FleetResponse | null;
  selected: string | null;
  detail: BalloonDetail | null;
  onSelect: (id: string) => void;
  onDeselect: () => void;
  launchMode: boolean;
  launchPoint: [number, number] | null;
  onPickLaunch: (p: [number, number]) => void;
  showSpaghetti: boolean;
}

export default function FleetMap({ fleet, selected, detail, onSelect, onDeselect, launchMode, launchPoint, onPickLaunch, showSpaghetti }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const fleetLayer = useRef<L.LayerGroup | null>(null);
  const selLayer = useRef<L.LayerGroup | null>(null);
  const launchLayer = useRef<L.LayerGroup | null>(null);
  const cb = useRef({ onSelect, onDeselect, onPickLaunch, launchMode });
  cb.current = { onSelect, onDeselect, onPickLaunch, launchMode };
  const centered = useRef<string | null>(null);

  useEffect(() => {
    if (!el.current || map.current) return;
    const m = L.map(el.current, { zoomControl: false, worldCopyJump: true, minZoom: 2, maxZoom: 16 }).setView([30, -30], 3);
    L.control.zoom({ position: "topright" }).addTo(m);
    L.tileLayer(`${ESRI}/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
      maxZoom: 16,
      attribution: "Esri, HERE, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors",
    }).addTo(m);
    L.tileLayer(`${ESRI}/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 16 }).addTo(m);
    fleetLayer.current = L.layerGroup().addTo(m);
    selLayer.current = L.layerGroup().addTo(m);
    launchLayer.current = L.layerGroup().addTo(m);
    // Balloon markers don't bubble clicks, so a map click means empty space: pick a launch point, or deselect.
    m.on("click", (e) => {
      if (cb.current.launchMode) cb.current.onPickLaunch([+e.latlng.lat.toFixed(4), +L.Util.wrapNum(e.latlng.lng, [-180, 180], true).toFixed(4)]);
      else cb.current.onDeselect();
    });
    map.current = m;
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    if (el.current) el.current.style.cursor = launchMode ? "crosshair" : "";
  }, [launchMode]);

  // Fleet: flown tracks and markers. Forecasts are drawn for the selected balloon only (below).
  useEffect(() => {
    const g = fleetLayer.current;
    if (!g || !fleet) return;
    g.clearLayers();
    for (const b of fleet.balloons) {
      const sel = b.id === selected;
      const landed = b.status === "landed";
      if (!(sel && detail)) {
        L.polyline(unwrap(b.track), {
          color: landed && !sel ? "#8a96a3" : YELLOW,
          weight: sel ? 2.5 : 1.8,
          opacity: landed ? (sel ? 0.9 : 0.4) : sel ? 1 : 0.75,
          interactive: false,
        }).addTo(g);
      }
      const endLon = unwrap(b.track).at(-1)?.[1] ?? b.lon;
      L.circleMarker([b.lat, endLon], {
        radius: sel ? 6 : 4,
        color: sel ? "#5fd37a" : landed ? "#4a5562" : "#8fa0b1",
        weight: 1.5,
        fillColor: sel ? "#e8eef3" : landed ? "#6b7682" : "#2a3a4c",
        fillOpacity: 1,
        bubblingMouseEvents: false,
      })
        .on("click", () => cb.current.onSelect(b.id))
        .addTo(g);
      L.marker([b.lat, endLon], {
        icon: L.divIcon({ className: "", html: `<span class="lbl${sel ? " sel" : landed ? " landed" : ""}">${b.id}${landed ? " · LANDED" : ""}</span>`, iconAnchor: [-8, 8] }),
        keyboard: false,
      })
        .on("click", () => cb.current.onSelect(b.id))
        .addTo(g);
    }
  }, [fleet, selected, detail]);

  // Selected balloon: full-resolution track, GFS forecast (ascent/descent emphasized), GFS spaghetti.
  useEffect(() => {
    const g = selLayer.current;
    if (!g) return;
    g.clearLayers();
    if (!detail || detail.id !== selected) return;
    const tr = unwrap(detail.track.map((p) => [p[1], p[2]] as [number, number]));
    const endLon = tr.at(-1)?.[1] ?? detail.state.lon;
    const shiftFor = (pts: [number, number][]) => (pts.length ? endLon - pts[0][1] : 0);
    L.polyline(tr, { color: YELLOW, weight: 2.5, interactive: false }).addTo(g);
    for (const sp of showSpaghetti ? (detail.prediction?.spaghetti ?? []) : []) {
      const pts = unwrap(sp.path.map((p) => [p[1], p[2]] as [number, number]));
      const sh = shiftFor(pts);
      const shifted = pts.map(([a, b]) => [a, b + sh] as [number, number]);
      L.polyline(shifted, { color: altColor(sp.alt), weight: 1.2, opacity: 0.8, interactive: false }).addTo(g);
      const last = shifted.at(-1);
      if (last) {
        L.marker(last, {
          icon: L.divIcon({ className: "", html: `<span class="spag-lbl">${(sp.alt / 1000).toFixed(1)} km</span>`, iconAnchor: [-4, 6] }),
          interactive: false,
        }).addTo(g);
      }
    }

    // Forecast: dense dashes where the balloon is climbing/sinking, sparse dashes at float,
    // plus a tick every 2 km of altitude crossed (hover for altitude and time).
    const fp = detail.prediction?.path ?? [];
    if (detail.state.status !== "landed" && fp.length > 1) {
      const pts = unwrap(fp.map((p) => [p[1], p[2]] as [number, number]));
      const sh = shiftFor(pts);
      const ll = pts.map(([a, b]) => [a, b + sh] as [number, number]);
      let seg: [number, number][] = [ll[0]];
      let segVertical: boolean | null = null;
      const flush = () => {
        if (seg.length > 1) {
          L.polyline(seg, segVertical
            ? { color: YELLOW, weight: 2.6, opacity: 1, dashArray: "1 4", interactive: false }
            : { color: YELLOW, weight: 2, opacity: 0.9, dashArray: "2 7", interactive: false }).addTo(g);
        }
      };
      for (let i = 1; i < fp.length; i++) {
        const rate = Math.abs(fp[i][3] - fp[i - 1][3]) / Math.max(1, (fp[i][0] - fp[i - 1][0]) / 1000);
        const vertical = rate > 0.5;
        if (segVertical !== null && vertical !== segVertical) {
          flush();
          seg = [ll[i - 1]];
        }
        segVertical = vertical;
        seg.push(ll[i]);
        const band = (z: number) => Math.floor(z / 2000);
        if (vertical && band(fp[i][3]) !== band(fp[i - 1][3])) {
          const z = Math.max(band(fp[i][3]), band(fp[i - 1][3])) * 2000;
          const mins = Math.round((fp[i][0] - fp[0][0]) / 60000);
          L.circleMarker(ll[i], { radius: 2.5, color: YELLOW, weight: 1, fillColor: "#0e1a26", fillOpacity: 1, bubblingMouseEvents: false })
            .bindTooltip(`${(z / 1000).toFixed(0)} km · T+${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")}`, { direction: "top", className: "fc-tip" })
            .addTo(g);
        }
      }
      flush();
    }

    if (centered.current !== detail.id && map.current) {
      centered.current = detail.id;
      map.current.panTo([detail.state.lat, endLon]);
    }
  }, [detail, selected, showSpaghetti]);

  useEffect(() => {
    if (!selected) centered.current = null;
  }, [selected]);

  // Launch point marker.
  useEffect(() => {
    const g = launchLayer.current;
    if (!g) return;
    g.clearLayers();
    if (launchMode && launchPoint) {
      L.circleMarker(launchPoint, { radius: 7, color: "#5fd37a", weight: 2, fillOpacity: 0 }).addTo(g);
      L.circleMarker(launchPoint, { radius: 2, color: "#5fd37a", fillOpacity: 1 }).addTo(g);
    }
  }, [launchMode, launchPoint]);

  return <div id="map" ref={el} />;
}
