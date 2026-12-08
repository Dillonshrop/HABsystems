"use client";

import L from "leaflet";
import { useEffect, useRef, useState } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import type { PathPoint } from "@/lib/store/types";
import type { PrecipWindow } from "@/lib/wx/precip";
import { unwrap } from "@/lib/ui/format";
import { renderPrecip, tilesFor } from "@/lib/ui/precip";

const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services";
const GIBS = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best";
const YELLOW = "#e9d23b";
const GEO_IR = ["GOES-East_ABI_Band13_Clean_Infrared", "GOES-West_ABI_Band13_Clean_Infrared", "Himawari_AHI_Band13_Clean_Infrared"];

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
  selectedSuggestion: string | null;
  onPickSuggestion: (id: string | null) => void;
  mapStyle: "dark" | "hybrid";
  radar: boolean;
  clouds: boolean;
  bottomInset: number;
  leftInset: number;
  suggestKind: "dips" | "fixed";
  scrubT: number | null; // planner time scrubber: show where the balloon (and suggestions) would be
  modelPrecip: boolean; // model precipitation overlay at scrubT
  onPrecipInfo?: (text: string | null) => void;
}

/** Position on a forecast path at time t (linear between points), or null outside it. */
function pathAt(path: PathPoint[], t: number): PathPoint | null {
  if (!path.length || t < path[0][0] || t > path[path.length - 1][0]) return null;
  for (let i = 1; i < path.length; i++) {
    if (t <= path[i][0]) {
      const a = path[i - 1];
      const b = path[i];
      const f = (t - a[0]) / Math.max(1, b[0] - a[0]);
      let dl = b[2] - a[2];
      if (dl > 180) dl -= 360;
      if (dl < -180) dl += 360;
      return [t, a[1] + f * (b[1] - a[1]), a[2] + f * dl, a[3] + f * (b[3] - a[3])];
    }
  }
  return path[path.length - 1];
}

export default function FleetMap(props: Props) {
  const { fleet, selected, detail, onSelect, onDeselect, launchMode, launchPoint, onPickLaunch, showSpaghetti, selectedSuggestion, mapStyle, radar, clouds } = props;
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const fleetLayer = useRef<L.LayerGroup | null>(null);
  const selLayer = useRef<L.LayerGroup | null>(null);
  const launchLayer = useRef<L.LayerGroup | null>(null);
  const baseLayer = useRef<L.LayerGroup | null>(null);
  const radarLayer = useRef<L.TileLayer | null>(null);
  const cloudLayer = useRef<L.LayerGroup | null>(null);
  const scrubLayer = useRef<L.LayerGroup | null>(null);
  const precipLayers = useRef(new Map<string, L.ImageOverlay>());
  const [viewTick, setViewTick] = useState(0);
  const precipCache = useRef(new Map<string, { at: number; w: PrecipWindow | null; loading: boolean }>());
  const [precipTick, setPrecipTick] = useState(0);
  const cb = useRef({ onSelect, onDeselect, onPickLaunch, launchMode, onPickSuggestion: props.onPickSuggestion });
  cb.current = { onSelect, onDeselect, onPickLaunch, launchMode, onPickSuggestion: props.onPickSuggestion };
  const centered = useRef<string | null>(null);

  useEffect(() => {
    if (!el.current || map.current) return;
    const m = L.map(el.current, { zoomControl: false, worldCopyJump: true, minZoom: 2, maxZoom: 16 }).setView([30, -30], 3);
    L.control.zoom({ position: "topright" }).addTo(m);
    // Panes: basemap (tinted when dark) < weather overlays < labels < vectors.
    m.createPane("base").style.zIndex = "200";
    m.createPane("wx").style.zIndex = "300";
    m.createPane("labels").style.zIndex = "350";
    m.getPane("labels")!.style.pointerEvents = "none";
    baseLayer.current = L.layerGroup().addTo(m);
    fleetLayer.current = L.layerGroup().addTo(m);
    selLayer.current = L.layerGroup().addTo(m);
    launchLayer.current = L.layerGroup().addTo(m);
    scrubLayer.current = L.layerGroup().addTo(m);
    // Balloon markers don't bubble clicks, so a map click means empty space: pick a launch point, or deselect.
    m.on("click", (e) => {
      if (cb.current.launchMode) cb.current.onPickLaunch([+e.latlng.lat.toFixed(4), +L.Util.wrapNum(e.latlng.lng, [-180, 180], true).toFixed(4)]);
      else cb.current.onDeselect();
    });
    m.on("moveend", () => setViewTick((n) => n + 1));
    map.current = m;
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    if (el.current) el.current.style.cursor = launchMode ? "crosshair" : "";
  }, [launchMode]);

  // Basemap: Esri dark gray canvas (navy-tinted), or Esri World Imagery with the dark-gray canvas's
  // reference labels: soft place names and faint country lines, no bright borders or county lines.
  useEffect(() => {
    const g = baseLayer.current;
    if (!g) return;
    g.clearLayers();
    el.current?.classList.toggle("map-dark", mapStyle === "dark");
    if (mapStyle === "dark") {
      L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
        pane: "base",
        maxZoom: 16,
        attribution: "Esri, HERE, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors",
      }).addTo(g);
      L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { pane: "labels", maxZoom: 16 }).addTo(g);
    } else {
      L.tileLayer(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, {
        pane: "base",
        maxZoom: 18,
        attribution: "Esri, Maxar, Earthstar Geographics, USDA, USGS, AeroGRID, IGN, GIS user community",
      }).addTo(g);
      // Light, sparse labels (no boundary clutter) from Esri's dark gray canvas reference layer.
      L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { pane: "labels", maxZoom: 16, attribution: "Labels © Esri" }).addTo(g);
    }
  }, [mapStyle]);

  // RainViewer radar mosaic: newest frame, refreshed every 5 minutes.
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const j = await (await fetch("https://api.rainviewer.com/public/weather-maps.json", { cache: "no-store" })).json();
        const f = j.radar?.past?.at(-1);
        if (alive && f) {
          const url = `${j.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`;
          if (radarLayer.current) radarLayer.current.setUrl(url);
          else radarLayer.current = L.tileLayer(url, { pane: "wx", opacity: 0.75, maxNativeZoom: 7, maxZoom: 18, attribution: "Radar © RainViewer" }).addTo(m);
        }
      } catch {
        /* radar is optional */
      }
      if (alive) timer = setTimeout(load, 5 * 60_000);
    };
    if (radar) load();
    else if (radarLayer.current) {
      radarLayer.current.remove();
      radarLayer.current = null;
    }
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [radar]);

  // Infrared cloud imagery: GOES-East/West and Himawari (NASA GIBS), Meteosat (EUMETSAT WMS).
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    cloudLayer.current?.remove();
    cloudLayer.current = null;
    if (!clouds) return;
    const g = L.layerGroup();
    for (const layer of GEO_IR) {
      L.tileLayer(`${GIBS}/${layer}/default/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`, {
        pane: "wx",
        opacity: 0.55,
        maxNativeZoom: 6,
        maxZoom: 18,
        attribution: "Imagery NASA GIBS / NOAA / JMA",
      }).addTo(g);
    }
    L.tileLayer
      .wms("https://view.eumetsat.int/geoserver/wms", {
        layers: "msg_fes:ir108",
        format: "image/png",
        transparent: true,
        pane: "wx",
        opacity: 0.55,
        attribution: "EUMETSAT",
      } as L.WMSOptions)
      .addTo(g);
    g.addTo(m);
    cloudLayer.current = g;
  }, [clouds]);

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
    // Suggested flights (cruise + sounding dips on GFS): click one to pick it for the planner.
    const kindOf = (k?: string) => k ?? "dips";
    for (const sg of showSpaghetti ? (detail.prediction?.suggestions ?? []).filter((x) => kindOf(x.kind) === props.suggestKind) : []) {
      const pts = unwrap(sg.path.map((p) => [p[1], p[2]] as [number, number]));
      const sh = shiftFor(pts);
      const shifted = pts.map(([a, b]) => [a, b + sh] as [number, number]);
      const on = sg.id === selectedSuggestion;
      L.polyline(shifted, { color: altColor(sg.cruise), weight: on ? 3 : 1.2, opacity: on ? 1 : selectedSuggestion ? 0.3 : 0.75, bubblingMouseEvents: false })
        .on("click", () => cb.current.onPickSuggestion(on ? null : sg.id))
        .bindTooltip(
          sg.kind === "fixed" ? `${(sg.cruise / 1000).toFixed(1)} km fixed altitude` : `${(sg.cruise / 1000).toFixed(1)} km cruise · ${sg.soundings} sounding dips`,
          { sticky: true, className: "fc-tip" },
        )
        .addTo(g);
      const last = shifted.at(-1);
      if (last) {
        L.marker(last, {
          icon: L.divIcon({ className: "", html: `<span class="spag-lbl"${on ? ' style="color:#7dff9a"' : ""}>${(sg.cruise / 1000).toFixed(0)} km</span>`, iconAnchor: [-4, 6] }),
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
        const vertical = rate > 0.25;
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
      // Centre in the part of the map not covered by the side panel / planner sheet.
      const m = map.current;
      const pt = m.project([detail.state.lat, endLon]).subtract([props.leftInset / 2, -props.bottomInset / 2]);
      m.panTo(m.unproject(pt));
    }
  }, [detail, selected, showSpaghetti, selectedSuggestion, props.suggestKind]);

  useEffect(() => {
    if (!selected) centered.current = null;
  }, [selected]);

  // Display longitude offset that lines forecast paths up with the unwrapped flown track.
  const displayShift = (path: PathPoint[]) => {
    if (!detail || !path.length) return 0;
    const tr = unwrap(detail.track.map((p) => [p[1], p[2]] as [number, number]));
    const endLon = tr.at(-1)?.[1] ?? detail.state.lon;
    return endLon - path[0][2];
  };

  // Time scrubber: the balloon's forecast position (and each visible suggestion's) at scrubT.
  useEffect(() => {
    const g = scrubLayer.current;
    if (!g) return;
    g.clearLayers();
    const { scrubT } = props;
    if (!detail || detail.id !== selected || scrubT == null) return;
    const fp = detail.prediction?.path ?? [];
    const unwrapPath = (path: PathPoint[]) => {
      const ll = unwrap(path.map((p) => [p[1], p[2]] as [number, number]));
      return path.map((p, i) => [p[0], ll[i][0], ll[i][1], p[3]] as PathPoint);
    };
    if (showSpaghetti) {
      for (const sg of (detail.prediction?.suggestions ?? []).filter((x) => (x.kind ?? "dips") === props.suggestKind)) {
        const up = unwrapPath(sg.path);
        const q = pathAt(up, scrubT);
        if (!q) continue;
        const on = sg.id === selectedSuggestion;
        L.circleMarker([q[1], q[2] + displayShift(up)], { radius: on ? 5 : 3, color: altColor(sg.cruise), weight: 1.5, fillColor: "#0e1a26", fillOpacity: 1, interactive: false }).addTo(g);
      }
    }
    const up = unwrapPath(fp);
    const q = pathAt(up, scrubT);
    if (q) {
      const ll: [number, number] = [q[1], q[2] + displayShift(up)];
      L.circleMarker(ll, { radius: 7, color: "#e9d23b", weight: 2, fillColor: "#e9d23b", fillOpacity: 0.35, interactive: false }).addTo(g);
      const h = Math.round((scrubT - Date.now()) / 3600_000);
      L.marker(ll, {
        icon: L.divIcon({ className: "", html: `<span class="lbl sel">T${h >= 0 ? "+" : ""}${h}h · ${(q[3] / 1000).toFixed(1)} km</span>`, iconAnchor: [-10, 8] }),
        interactive: false,
      }).addTo(g);
    }
  }, [detail, selected, props.scrubT, showSpaghetti, selectedSuggestion, props.suggestKind]);

  // Model precipitation at scrubT across the map: every precipitation tile in view (up to 8, nearest the
  // balloon's forecast position first), so precipitation can be compared with where the balloon will be.
  useEffect(() => {
    const m = map.current;
    const layers = precipLayers.current;
    const clearAll = () => {
      for (const l of layers.values()) l.remove();
      layers.clear();
    };
    const { scrubT, modelPrecip, onPrecipInfo } = props;
    if (!m || !modelPrecip || !detail || detail.id !== selected) {
      clearAll();
      onPrecipInfo?.(null);
      return;
    }
    const t = scrubT ?? Date.now();
    const fp = detail.prediction?.path ?? [];
    const ll = unwrap(fp.map((p) => [p[1], p[2]] as [number, number]));
    const up = fp.map((p, i) => [p[0], ll[i][0], ll[i][1], p[3]] as PathPoint);
    const q = pathAt(up, t) ?? up[0] ?? [t, detail.state.lat, detail.state.lon, 0];
    const b = m.getBounds();
    const tiles = tilesFor(b.getSouth(), b.getWest(), b.getNorth(), b.getEast(), q[1], q[2] + displayShift(up));
    const cache = precipCache.current;
    // Fetch one missing/stale tile at a time (the server spends a shared request budget).
    const inflight = [...cache.values()].some((c) => c.loading);
    const want = new Set<string>();
    const sources = new Set<string>();
    let validAt = 0;
    let waiting = 0;
    let fetchedOne = inflight;
    for (const tl of tiles) {
      const key = `${tl.lat}:${tl.lon}`;
      want.add(key);
      const hit = cache.get(key);
      const stale = !hit || (!hit.loading && (hit.w?.pending ? Date.now() - hit.at > 60_000 : Date.now() - hit.at > 30 * 60_000));
      if (stale && !fetchedOne) {
        fetchedOne = true;
        cache.set(key, { at: Date.now(), w: hit?.w ?? null, loading: true });
        fetch(`/api/wx/precip?lat=${tl.lat}&lon=${tl.lon}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((w: PrecipWindow | null) => cache.set(key, { at: Date.now(), w, loading: false }))
          .catch(() => cache.set(key, { at: Date.now(), w: null, loading: false }))
          .finally(() => setPrecipTick((n) => n + 1));
      }
      const w = cache.get(key)?.w;
      if (!w || w.pending) waiting++;
      const img = w ? renderPrecip(w, t) : null;
      const old = layers.get(key);
      if (!img) {
        old?.remove();
        layers.delete(key);
        continue;
      }
      img.source.split(" + ").forEach((x) => sources.add(x));
      validAt = img.validAt;
      if (old) {
        old.setUrl(img.url);
        old.setBounds(L.latLngBounds(img.bounds));
      } else {
        layers.set(key, L.imageOverlay(img.url, img.bounds, { pane: "wx", opacity: 0.8, interactive: false, attribution: "Model precip: ECMWF, NOAA HRRR via Open-Meteo" }).addTo(m));
      }
    }
    for (const [k, l] of layers) {
      if (!want.has(k)) {
        l.remove();
        layers.delete(k);
      }
    }
    const when = validAt ? ` · valid ${new Date(validAt).toISOString().slice(5, 13).replace("T", " ")}Z` : "";
    const src = sources.size ? `${[...sources].join(" + ")} precip${when}` : "model precipitation";
    onPrecipInfo?.(`${src}${waiting ? ` · loading ${waiting} of ${tiles.length} areas` : ""}`);
    // Pending tiles (request budget) are retried on a timer.
    if (waiting && !fetchedOne) {
      const id = setTimeout(() => setPrecipTick((n) => n + 1), 15_000);
      return () => clearTimeout(id);
    }
  }, [detail, selected, props.scrubT, props.modelPrecip, precipTick, viewTick]);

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
