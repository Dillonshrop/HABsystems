"use client";

import L from "leaflet";
import { zoneAim } from "@/lib/sim/guidance";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import type { PathPoint } from "@/lib/store/types";
import { fmtAltShort, healthColor, healthText, isSilent, unwrap, type Units } from "@/lib/ui/format";
import { framesAt, MercImageLayer, type ModelFrames, type ModelLayer } from "@/lib/ui/precip";
import { activeAt, areaColor, type Indexed } from "@/lib/ui/airspace";
import { trackAt } from "@/lib/ui/live";
import { multiAt, multiColor } from "./MultiPlanner";
import { FT, windCovers, WindSlice, type WindGrid } from "@/lib/ui/wind";
import { WindCanvasLayer } from "@/lib/ui/windLayer";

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
  /** The planner draft's landing zone ([lat, lon]; null = none): shown in place of the active one. */
  zoneDraft?: [number, number][] | null;
  /** Drawing the draft's zone: map clicks add corners. */
  zoneDrawing?: boolean;
  /** The planner draft's other landing zones (from a KML file): it may land in any of them. */
  zoneSet?: [number, number][][] | null;
  onZonePoint?: (p: [number, number]) => void;
  /** Overfly points (planner only: the draft's, or the active ones with how many are passed). */
  pois?: { points: [number, number][]; passed?: number } | null;
  /** Placing the draft's overfly points: map clicks add them. */
  poiPlacing?: boolean;
  onPoiPoint?: (p: [number, number]) => void;
  /** The selected balloon's landing-zone guidance: zone, predicted touchdown, phase. */
  landing?: import("@/lib/sim/guidance").LandingState | null;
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
  modelCloud: boolean; // model cloud cover overlay at scrubT (low opacity)
  onPrecipInfo?: (text: string | null) => void;
  units: Units;
  sites: { id: string; name: string; lat: number; lon: number }[]; // launch sites: subtle green rings
  showAllTracks: boolean; // flown tracks of every balloon aloft (else only the selected one)
  showLanded: boolean; // landed balloons on the map (their tracks only when selected)
  airspace: Indexed[] | null; // shown when the planner's AIRSPACE toggle is on
  previewPath: PathPoint[] | null; // planner live preview of a draft plan
  replayT: number | null;
  /** Planner wind map: forecast winds at this altitude (ft) and time, shaded by speed with barbs. */
  wind?: { altFt: number; t: number } | null;
  onWindInfo?: (info: { model: string; t: number; missing: number; nodes: number } | null) => void;
  /** Multiselect: the picked balloons, their details (forecasts) and the shared forecast time. */
  multi?: { ids: string[]; details: Record<string, BalloonDetail>; t: number | null } | null; // landed flight being replayed: marker at this time, track flown so far highlighted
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

/** Copy of a vector layer moved by `off` degrees of longitude, with the same style, handlers and tooltip. */
function shiftedCopy(l: L.Layer, off: number): L.Layer | null {
  const sh = (ll: L.LatLng) => L.latLng(ll.lat, ll.lng + off);
  const deep = (x: unknown): unknown => (Array.isArray(x) ? x.map(deep) : sh(x as L.LatLng));
  let c: L.Layer;
  if (l instanceof L.Polygon) c = L.polygon(deep(l.getLatLngs()) as L.LatLng[][], l.options);
  else if (l instanceof L.Polyline) c = L.polyline(deep(l.getLatLngs()) as L.LatLng[], l.options);
  else if (l instanceof L.CircleMarker) c = L.circleMarker(sh(l.getLatLng()), l.options);
  else if (l instanceof L.Marker) c = L.marker(sh(l.getLatLng()), l.options);
  else return null;
  // The operator's own handlers (click etc.); Leaflet's internal tooltip handlers are re-made by bindTooltip.
  const events = (l as unknown as { _events?: Record<string, { fn: L.LeafletEventHandlerFn; ctx?: unknown }[]> })._events ?? {};
  for (const [type, list] of Object.entries(events)) for (const e of list) if (e.ctx !== l) c.on(type, e.fn, e.ctx);
  const tip = l.getTooltip();
  if (tip) c.bindTooltip(tip.getContent() as string, tip.options);
  return c;
}

/**
 * A layer group drawn on the neighbouring world copies too (±360°), so balloons and tracks near the date
 * line show on both sides of it and a track crossing 180° continues seamlessly into the next copy.
 */
class WorldGroup extends L.LayerGroup {
  addLayer(layer: L.Layer): this {
    super.addLayer(layer);
    if (!(layer as { _worldCopy?: boolean })._worldCopy) {
      for (const off of [-360, 360]) {
        const c = shiftedCopy(layer, off);
        if (!c) continue;
        (c as { _worldCopy?: boolean })._worldCopy = true;
        super.addLayer(c);
      }
    }
    return this;
  }
}

const hourOf = (t: number) => Math.floor(t / 3600_000) * 3600_000;

export default function FleetMap(props: Props) {
  const { fleet, selected, detail, onSelect, onDeselect, launchMode, launchPoint, onPickLaunch, showSpaghetti, selectedSuggestion, mapStyle, radar, clouds, units } = props;
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const fleetLayer = useRef<L.LayerGroup | null>(null);
  const selLayer = useRef<L.LayerGroup | null>(null);
  const launchLayer = useRef<L.LayerGroup | null>(null);
  const baseLayer = useRef<L.LayerGroup | null>(null);
  const radarLayer = useRef<L.TileLayer | null>(null);
  const cloudLayer = useRef<L.LayerGroup | null>(null);
  const scrubLayer = useRef<L.LayerGroup | null>(null);
  const siteLayer = useRef<L.LayerGroup | null>(null);
  const airLayer = useRef<L.LayerGroup | null>(null);
  const draftLayer = useRef<L.LayerGroup | null>(null);
  const multiLayer = useRef<L.LayerGroup | null>(null);
  const replayLayer = useRef<L.LayerGroup | null>(null);
  const precipModel = useRef<MercImageLayer | null>(null);
  const cloudModel = useRef<MercImageLayer | null>(null);
  const [frames, setFrames] = useState<ModelFrames | null>(null);
  const [frameInfo, setFrameInfo] = useState<{ precip?: string; cloud?: string }>({});
  const cb = useRef({ onSelect, onDeselect, onPickLaunch, launchMode, onPickSuggestion: props.onPickSuggestion, zoneDrawing: false, onZonePoint: props.onZonePoint, poiPlacing: false, onPoiPoint: props.onPoiPoint });
  cb.current = { onSelect, onDeselect, onPickLaunch, launchMode, onPickSuggestion: props.onPickSuggestion, zoneDrawing: !!props.zoneDrawing, onZonePoint: props.onZonePoint, poiPlacing: !!props.poiPlacing, onPoiPoint: props.onPoiPoint };
  const centered = useRef<string | null>(null);
  // Wind map: the grid for the view (whole columns, so the altitude slider needs no new request), drawn
  // as one altitude slice on a canvas in the weather pane.
  const windLayer = useRef<WindCanvasLayer | null>(null);
  const [windGrid, setWindGrid] = useState<WindGrid | null>(null);
  const windOn = !!props.wind;
  // The scrub bar's time, to 5 min: the slice is interpolated between the grid's hourly columns, so
  // scrubbing (and play) redraws at once; a new window is fetched only when the time leaves this one.
  const windT = props.wind ? Math.round(props.wind.t / 300_000) * 300_000 : 0;
  const windTRef = useRef(windT);
  windTRef.current = windT;
  const windGridRef = useRef<WindGrid | null>(null);
  windGridRef.current = windGrid;
  const windLoad = useRef<((force?: boolean) => void) | null>(null);
  const windAsked = useRef(0); // hour of the last window requested
  const windInfo = useRef(props.onWindInfo);
  windInfo.current = props.onWindInfo;
  useEffect(() => {
    const m = map.current;
    if (!m || !windOn) {
      setWindGrid(null);
      windInfo.current?.(null);
      return;
    }
    let alive = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let box: L.LatLngBounds | null = null;
    let step = Infinity;
    // One request at a time: a scrub or play past the window asks again only once the last answer is in
    // (a burst of these starved the database and timed out the fleet and the cron).
    let busy = false;
    let again = false;
    // Grid step the server would use for a box (it thins wide views to ~260 nodes).
    const stepFor = (b: L.LatLngBounds) => 3 * Math.max(1, Math.ceil(Math.sqrt((((b.getNorth() - b.getSouth()) / 3 + 2) * ((b.getEast() - b.getWest()) / 3 + 2)) / 260)));
    const load = async (force = false) => {
      const view = m.getBounds();
      const pad = view.pad(0.3);
      if (!force && box && box.contains(view) && stepFor(pad) >= step && windCovers(windGridRef.current, windTRef.current)) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      // Whole degrees and the hour: the same view asks the same URL, which the CDN can answer.
      const q = new URLSearchParams({
        s: String(Math.floor(pad.getSouth())),
        n: String(Math.ceil(pad.getNorth())),
        w: String(Math.floor(pad.getWest())),
        e: String(Math.ceil(pad.getEast())),
        t: String(hourOf(windTRef.current)),
      });
      windAsked.current = hourOf(windTRef.current);
      clearTimeout(retry);
      try {
        const r = await fetch(`/api/wind?${q}`, { cache: "no-store" });
        if (!r.ok) throw new Error(`wind ${r.status}`);
        const g = (await r.json()) as WindGrid;
        if (!alive) return;
        box = pad;
        step = g.step;
        setWindGrid(g);
        windInfo.current?.({ model: g.model, t: g.t, missing: g.missing, nodes: g.nodes.length });
        if (g.missing > 0) retry = setTimeout(() => alive && load(true), 8_000); // the rest of the grid, as it's fetched
      } catch {
        if (alive) retry = setTimeout(() => alive && load(true), 20_000);
      } finally {
        busy = false;
        if (again && alive) {
          again = false;
          load(true);
        }
      }
    };
    const onMove = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => load(), 350);
    };
    windLoad.current = (force) => load(force);
    load(true);
    m.on("moveend", onMove);
    return () => {
      alive = false;
      windLoad.current = null;
      clearTimeout(retry);
      clearTimeout(debounce);
      m.off("moveend", onMove);
    };
  }, [windOn]);
  // Scrubbed out of the fetched window: get the window around the new time (the old one shows meanwhile).
  useEffect(() => {
    if (windOn && windGrid && !windCovers(windGrid, windT) && windAsked.current !== hourOf(windT)) windLoad.current?.(true);
  }, [windOn, windT, windGrid]);
  const windAltFt = props.wind?.altFt ?? 0;
  const windSlice = useMemo(() => (windGrid ? new WindSlice(windGrid, windAltFt * FT, windT) : null), [windGrid, windAltFt, windT]);
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (!windOn) {
      windLayer.current?.remove();
      windLayer.current = null;
      return;
    }
    if (!windLayer.current) windLayer.current = new WindCanvasLayer().addTo(m);
    windLayer.current.setSlice(windSlice);
  }, [windOn, windSlice]);
  const replaying = props.replayT != null;
  // Follow mode (double-click a balloon): the map keeps it in view as new fixes arrive.
  const [follow, setFollow] = useState<string | null>(null);
  const followRef = useRef(follow);
  followRef.current = follow;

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
    airLayer.current = L.layerGroup().addTo(m);
    siteLayer.current = new WorldGroup().addTo(m);
    fleetLayer.current = new WorldGroup().addTo(m);
    selLayer.current = new WorldGroup().addTo(m);
    launchLayer.current = new WorldGroup().addTo(m);
    scrubLayer.current = new WorldGroup().addTo(m);
    draftLayer.current = new WorldGroup().addTo(m);
    replayLayer.current = new WorldGroup().addTo(m);
    multiLayer.current = new WorldGroup().addTo(m);
    // Balloon markers don't bubble clicks, so a map click means empty space: pick a launch point, or deselect.
    m.on("dragstart", () => setFollow(null)); // panning by hand ends follow mode
    m.on("click", (e) => {
      if (cb.current.zoneDrawing) cb.current.onZonePoint?.([+e.latlng.lat.toFixed(5), +L.Util.wrapNum(e.latlng.lng, [-180, 180], true).toFixed(5)]);
      else if (cb.current.poiPlacing) cb.current.onPoiPoint?.([+e.latlng.lat.toFixed(5), +L.Util.wrapNum(e.latlng.lng, [-180, 180], true).toFixed(5)]);
      else if (cb.current.launchMode) cb.current.onPickLaunch([+e.latlng.lat.toFixed(4), +L.Util.wrapNum(e.latlng.lng, [-180, 180], true).toFixed(4)]);
      else cb.current.onDeselect();
    });
    map.current = m;
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    if (el.current) el.current.style.cursor = launchMode || props.zoneDrawing || props.poiPlacing ? "crosshair" : "";
  }, [launchMode, props.zoneDrawing, props.poiPlacing]);

  // Overfly points (only while the planner is open): numbered diamonds in order, passed ones dimmed.
  const poiLayer = useRef<L.LayerGroup | null>(null);
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (!poiLayer.current || !m.hasLayer(poiLayer.current)) poiLayer.current = L.layerGroup().addTo(m);
    const g = poiLayer.current;
    g.clearLayers();
    const P = props.pois;
    if (!P?.points.length) return;
    const CYAN = "#39d0ff";
    const passed = P.passed ?? 0;
    if (P.points.length >= 2) L.polyline(P.points, { color: CYAN, weight: 1, dashArray: "2 6", opacity: 0.6, interactive: false }).addTo(g);
    P.points.forEach((p, i) => {
      const col = i < passed ? "#8a96a3" : CYAN;
      L.marker(p, {
        icon: L.divIcon({
          className: "",
          html: `<svg width="16" height="16" viewBox="0 0 16 16" style="display:block"><path d="M8 1L15 8L8 15L1 8Z" fill="#0c1622" stroke="${col}" stroke-width="2"/></svg><span class="lbl" style="position:absolute;left:18px;top:0;color:${col}">${i + 1}</span>`,
          iconSize: [16, 16],
          iconAnchor: [8, 8],
        }),
        keyboard: false,
      })
        .bindTooltip(`overfly point ${i + 1}${i < passed ? " (passed)" : ""}`, { className: "fc-tip" })
        .addTo(g);
    });
  }, [props.pois]);

  // The zone's aim point (farthest from every edge): a small crosshair.
  const aimMarker = (g: L.LayerGroup, zone: [number, number][], col: string) => {
    const p = zoneAim(zone);
    L.marker(p, {
      icon: L.divIcon({ className: "", html: `<svg width="14" height="14" viewBox="0 0 14 14" style="display:block"><circle cx="7" cy="7" r="4" fill="none" stroke="${col}" stroke-width="1.5"/><path d="M7 0v4M7 10v4M0 7h4M10 7h4" stroke="${col}" stroke-width="1.5"/></svg>`, iconSize: [14, 14], iconAnchor: [7, 7] }),
      keyboard: false,
    })
      .bindTooltip("aim point: farthest from every edge", { className: "fc-tip" })
      .addTo(g);
  };

  // Landing zone: the polygon being drawn (dashed, with its corners), and the selected balloon's active zone
  // with the predicted touchdown.
  const zoneLayer = useRef<L.LayerGroup | null>(null);
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (!zoneLayer.current || !m.hasLayer(zoneLayer.current)) zoneLayer.current = L.layerGroup().addTo(m);
    const g = zoneLayer.current;
    g.clearLayers();
    const draft = props.zoneDraft;
    const Lz = props.landing;
    const ORANGE = "#ff9f43";
    const set = props.zoneSet ?? [];
    set.forEach((z, i) => {
      L.polygon(z, { color: ORANGE, weight: 2, dashArray: "6 4", fillOpacity: 0.1, interactive: true, bubblingMouseEvents: true })
        .bindTooltip(`landing zone ${i + 1} of ${set.length}`, { className: "fc-tip", sticky: true })
        .addTo(g);
      aimMarker(g, z, ORANGE);
    });
    if (draft || set.length) {
      if (!draft) return;
      if (draft.length >= 2) L.polygon(draft, { color: ORANGE, weight: 2, dashArray: "6 4", fillOpacity: 0.12, interactive: false }).addTo(g);
      draft.forEach((p, i) => L.circleMarker(p, { radius: i === 0 ? 5 : 4, color: ORANGE, weight: 2, fillColor: "#0c1622", fillOpacity: 1, interactive: false }).addTo(g));
      if (draft.length >= 3) aimMarker(g, draft, ORANGE);
      return;
    }
    if (!Lz) return;
    const col = Lz.phase === "waved_off" ? "#f2d43a" : Lz.phase === "landed" ? "#8a96a3" : ORANGE;
    // Several zones: the others faint, the one it is steering for (or landed in) solid.
    const all = Lz.zones && Lz.zones.length > 1 ? Lz.zones : [];
    all.forEach((z, i) => {
      if (z === Lz.zone || JSON.stringify(z) === JSON.stringify(Lz.zone)) return;
      L.polygon(z, { color: col, weight: 1, opacity: 0.5, dashArray: "4 4", fillOpacity: 0.04 })
        .bindTooltip(`landing zone ${i + 1} of ${all.length} (not chosen)`, { className: "fc-tip", sticky: true })
        .addTo(g);
    });
    const at = all.findIndex((z) => JSON.stringify(z) === JSON.stringify(Lz.zone));
    L.polygon(Lz.zone, { color: col, weight: 2, fillOpacity: 0.1 })
      .bindTooltip(all.length ? `landing zone ${at + 1} of ${all.length} (chosen)` : "landing zone", { className: "fc-tip", sticky: true })
      .addTo(g);
    if (Lz.phase !== "landed") aimMarker(g, Lz.zone, col);
    if (Lz.predicted) {
      const p: [number, number] = [Lz.predicted.lat, Lz.predicted.lon];
      L.circleMarker(p, { radius: 6, color: col, weight: 2, fill: false, interactive: false }).addTo(g);
      L.marker(p, {
        icon: L.divIcon({ className: "", html: `<span class="lbl" style="color:${col}">${Lz.phase === "landed" ? "touchdown" : "predicted touchdown"}${Lz.predicted.miss > 0 ? ` · ${(Lz.predicted.miss / 1000).toFixed(1)} km out` : ""}</span>`, iconAnchor: [-9, 8] }),
        keyboard: false,
        interactive: false,
      }).addTo(g);
    }
  }, [props.zoneDraft, props.zoneSet, props.landing]);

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

  // Launch sites: subtle green rings (name on hover).
  useEffect(() => {
    const g = siteLayer.current;
    if (!g) return;
    g.clearLayers();
    for (const s of props.sites) {
      L.circleMarker([s.lat, s.lon], { radius: 6, color: "#5fd37a", weight: 1.2, opacity: 0.55, fill: false, bubblingMouseEvents: false })
        .bindTooltip(s.name, { direction: "top", className: "fc-tip" })
        .addTo(g);
    }
  }, [props.sites]);

  // Airspace (planner toggle): restricted / prohibited areas and TFRs active over the next few days.
  useEffect(() => {
    const g = airLayer.current;
    if (!g) return;
    g.clearLayers();
    const t = Date.now();
    for (const a of props.airspace ?? []) {
      if (a.to != null && a.to < t) continue;
      const c = areaColor(a);
      const soon = activeAt(a, t);
      const lim = (z: number) => (units === "imperial" ? `${Math.round(z * 3.28084).toLocaleString()} ft` : `${Math.round(z).toLocaleString()} m`);
      const when = a.from ? ` · ${new Date(a.from).toISOString().slice(5, 16).replace("T", " ")}Z–${a.to ? new Date(a.to).toISOString().slice(5, 16).replace("T", " ") + "Z" : "?"}` : a.times ? ` · ${a.times}` : "";
      L.polygon(a.rings.map((r) => r.map(([x, y]) => [y, x] as [number, number])), {
        color: c,
        weight: a.kind === "TFR" ? 1.4 : 0.8,
        opacity: soon ? 0.9 : 0.5,
        fillColor: c,
        fillOpacity: a.kind === "TFR" ? 0.14 : 0.07,
        dashArray: soon ? undefined : "4 3",
        bubblingMouseEvents: false,
      })
        .bindTooltip(`${a.kind === "TFR" ? `${a.sub ?? ""} TFR ${a.name}` : a.name} · ${lim(a.lo)}–${lim(a.hi)}${when}`, { sticky: true, className: "fc-tip" })
        .addTo(g);
    }
  }, [props.airspace, units]);

  // Planner live preview of the plan being edited.
  useEffect(() => {
    const g = draftLayer.current;
    if (!g) return;
    g.clearLayers();
    const fp = props.previewPath;
    if (!fp || fp.length < 2 || !detail) return;
    const pts = unwrap(fp.map((q) => [q[1], q[2]] as [number, number]));
    const tr = unwrap(detail.track.map((q) => [q[1], q[2]] as [number, number]));
    const sh = (tr.at(-1)?.[1] ?? detail.state.lon) - pts[0][1];
    L.polyline(pts.map(([a, b]) => [a, b + sh] as [number, number]), { color: "#ff7ad9", weight: 2.4, opacity: 0.95, dashArray: "6 5", interactive: false }).addTo(g);
  }, [props.previewPath, detail]);

  // Fleet: markers for balloons aloft (and landed ones if enabled); flown tracks for the selected balloon,
  // or for every balloon aloft when "all tracks" is on. Landed balloons show a track only when selected.
  useEffect(() => {
    const g = fleetLayer.current;
    if (!g || !fleet) return;
    g.clearLayers();
    for (const b of fleet.balloons) {
      const sel = b.id === selected;
      const landed = b.status === "landed";
      if (landed && !sel && !props.showLanded) continue;
      if (!sel && isSilent(b, fleet.now)) continue; // not heard from for 6 h: off the map until it talks again
      const drawTrack = sel ? !detail : !landed && props.showAllTracks;
      if (drawTrack) {
        L.polyline(unwrap(b.track), {
          color: landed && !sel ? "#8a96a3" : YELLOW,
          weight: sel ? 2.5 : 1.8,
          opacity: landed ? (sel ? 0.9 : 0.4) : sel ? 1 : 0.75,
          interactive: false,
        }).addTo(g);
      }
      const endLon = unwrap(b.track).at(-1)?.[1] ?? b.lon;
      const mi = props.multi?.ids.indexOf(b.id) ?? -1;
      if (mi >= 0) L.circleMarker([b.lat, endLon], { radius: 10, color: multiColor(mi), weight: 2.5, fill: false, interactive: false }).addTo(g);
      // Green in service, yellow on a low battery, red below the floor; the selected one gets a white ring.
      L.circleMarker([b.lat, endLon], {
        radius: sel ? 7 : 5,
        color: sel ? "#ffffff" : landed ? "#4a5562" : "#0c1622",
        weight: sel ? 2.5 : 1.5,
        fillColor: landed ? "#6b7682" : healthColor(b.health),
        fillOpacity: 1,
        bubblingMouseEvents: false,
      })
        .bindTooltip(`${b.id} · ${b.presumed ? "presumed landed: silent a day, forecast to be down here" : landed ? "landed" : healthText(b)}`, { className: "fc-tip", direction: "top", offset: [0, -6] })
        .on("click", () => cb.current.onSelect(b.id))
        .on("dblclick", (e) => {
          L.DomEvent.stop(e);
          cb.current.onSelect(b.id);
          setFollow(b.id);
        })
        .addTo(g);
      L.marker([b.lat, endLon], {
        icon: L.divIcon({ className: "", html: `<span class="lbl${sel ? " sel" : landed ? " landed" : ""}">${b.id}${b.presumed ? " · LANDED?" : landed ? " · LANDED" : ""}</span>`, iconAnchor: [-8, 8] }),
        keyboard: false,
      })
        .on("click", () => cb.current.onSelect(b.id))
        .addTo(g);
    }
  }, [fleet, selected, detail, props.showAllTracks, props.showLanded, props.multi?.ids]);

  // Multiselect: each picked balloon's forecast (dashed, in its colour) and where it is at the shared time.
  // Replaying history (a time before now): its flown track up to that time instead, solid.
  useEffect(() => {
    const g = multiLayer.current;
    if (!g) return;
    g.clearLayers();
    const mu = props.multi;
    if (!mu) return;
    const now = Date.now();
    const past = mu.t != null && mu.t < now;
    mu.ids.forEach((id, i) => {
      const d = mu.details[id];
      if (!d) return;
      const c = multiColor(i);
      // Unwrapped [t, lat, lon] for the part being shown (flown so far, or the forecast).
      const pts: [number, number, number][] = past
        ? d.track.filter((x) => x[0] <= mu.t!).map((x) => [x[0], x[1], x[2]])
        : d.state.status === "landed"
          ? []
          : (d.prediction?.path ?? []).map((x) => [x[0], x[1], x[2]]);
      const ll = unwrap(pts.map((x) => [x[1], x[2]] as [number, number]));
      if (ll.length > 1) L.polyline(ll, past ? { color: c, weight: 2.5, opacity: 0.95, interactive: false } : { color: c, weight: 2, opacity: 0.8, dashArray: "6 5", interactive: false }).addTo(g);
      if (mu.t == null) return;
      const q = multiAt(d, mu.t, now);
      if (!q) return;
      let k = pts.findIndex((x) => x[0] >= mu.t!);
      if (k < 0) k = pts.length - 1;
      const lon = k >= 0 && ll[k] ? ll[k][1] + (((q[2] - pts[k][2] + 540) % 360) - 180) : q[2];
      L.circleMarker([q[1], lon], { radius: 7, color: "#e8eef3", weight: 2, fillColor: c, fillOpacity: 0.9, interactive: false }).addTo(g);
      L.marker([q[1], lon], {
        icon: L.divIcon({ className: "", html: `<span class="lbl" style="color:${c}">${id} · ${fmtAltShort(q[3], units)}</span>`, iconAnchor: [-10, 8] }),
        interactive: false,
      }).addTo(g);
    });
  }, [props.multi, units]);

  // Follow mode: keep the followed balloon centred (in the part of the map the panels leave visible).
  useEffect(() => {
    if (follow && selected !== follow) setFollow(null);
  }, [selected, follow]);
  useEffect(() => {
    const m = map.current;
    const b = fleet?.balloons.find((x) => x.id === follow);
    if (!m || !b) return;
    const endLon = unwrap(b.track).at(-1)?.[1] ?? b.lon;
    const pt = m.project([b.lat, endLon]).subtract([props.leftInset / 2, -props.bottomInset / 2]);
    m.panTo(m.unproject(pt), { animate: true, duration: 0.6 });
  }, [follow, fleet, props.leftInset, props.bottomInset]);

  // Selected balloon: full-resolution track, GFS forecast (ascent/descent emphasized), GFS spaghetti.
  useEffect(() => {
    const g = selLayer.current;
    if (!g) return;
    g.clearLayers();
    if (!detail || detail.id !== selected) return;
    const tr = unwrap(detail.track.map((p) => [p[1], p[2]] as [number, number]));
    const endLon = tr.at(-1)?.[1] ?? detail.state.lon;
    const shiftFor = (pts: [number, number][]) => (pts.length ? endLon - pts[0][1] : 0);
    L.polyline(tr, { color: YELLOW, weight: 2.5, opacity: replaying ? 0.3 : 1, interactive: false }).addTo(g);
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
          sg.kind === "fixed" ? `${fmtAltShort(sg.cruise, units)} fixed altitude` : `${fmtAltShort(sg.cruise, units)} cruise · ${sg.soundings} sounding dips`,
          { sticky: true, className: "fc-tip" },
        )
        .addTo(g);
      const last = shifted.at(-1);
      if (last) {
        L.marker(last, {
          icon: L.divIcon({ className: "", html: `<span class="spag-lbl"${on ? ' style="color:#7dff9a"' : ""}>${fmtAltShort(sg.cruise, units)}</span>`, iconAnchor: [-4, 6] }),
          interactive: false,
        }).addTo(g);
      }
    }

    // Forecast: dense dashes where the balloon is climbing/sinking, sparse dashes at float,
    // plus a tick every 2 km / 5,000 ft of altitude crossed (hover for altitude and time).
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
        const step = units === "imperial" ? 5000 / 3.28084 : 2000;
        const band = (z: number) => Math.floor(z / step);
        if (vertical && band(fp[i][3]) !== band(fp[i - 1][3])) {
          const z = Math.max(band(fp[i][3]), band(fp[i - 1][3])) * step;
          const mins = Math.round((fp[i][0] - fp[0][0]) / 60000);
          L.circleMarker(ll[i], { radius: 2.5, color: YELLOW, weight: 1, fillColor: "#0e1a26", fillOpacity: 1, bubblingMouseEvents: false })
            .bindTooltip(`${units === "imperial" ? `${Math.round(z * 3.28084).toLocaleString()} ft` : `${(z / 1000).toFixed(0)} km`} · T+${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")}`, { direction: "top", className: "fc-tip" })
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
  }, [detail, selected, showSpaghetti, selectedSuggestion, props.suggestKind, replaying]);

  // Flight replay: the track flown up to replayT, bright, with the balloon's marker and altitude there.
  useEffect(() => {
    const g = replayLayer.current;
    if (!g) return;
    g.clearLayers();
    const t = props.replayT;
    if (t == null || !detail || detail.id !== selected || detail.track.length < 2) return;
    const q = trackAt(detail.track, t);
    if (!q) return;
    const flown = detail.track.filter((p) => p[0] <= t);
    const ll = unwrap([...flown.map((p) => [p[1], p[2]] as [number, number]), [q[1], q[2]]]);
    L.polyline(ll, { color: YELLOW, weight: 3, interactive: false }).addTo(g);
    const at = ll[ll.length - 1];
    L.circleMarker(at, { radius: 7, color: "#e8eef3", weight: 2, fillColor: YELLOW, fillOpacity: 0.9, interactive: false }).addTo(g);
    const mins = Math.round((t - detail.launchedAt) / 60000);
    L.marker(at, {
      icon: L.divIcon({ className: "", html: `<span class="lbl sel">T+${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")} · ${fmtAltShort(q[3], units)}</span>`, iconAnchor: [-10, 8] }),
      interactive: false,
    }).addTo(g);
  }, [props.replayT, detail, selected, units]);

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

  const trackEndLon = useMemo(() => {
    if (!detail) return 0;
    const tr = unwrap(detail.track.map((p) => [p[1], p[2]] as [number, number]));
    return tr.at(-1)?.[1] ?? detail.state.lon;
  }, [detail]);

  // Time scrubber: the balloon's forecast position (and each visible suggestion's) at scrubT.
  useEffect(() => {
    const g = scrubLayer.current;
    if (!g) return;
    g.clearLayers();
    const { scrubT } = props;
    if (!detail || detail.id !== selected || scrubT == null) return;
    const fp = detail.prediction?.path ?? [];
    const endLon = trackEndLon; // unwrapped once per track update, not per marker per scrub step
    const displayShift = (path: PathPoint[]) => (path.length ? endLon - path[0][2] : 0);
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
        icon: L.divIcon({ className: "", html: `<span class="lbl sel">T${h >= 0 ? "+" : ""}${h}h · ${fmtAltShort(q[3], units)}</span>`, iconAnchor: [-10, 8] }),
        interactive: false,
      }).addTo(g);
    }
    // Where the draft being edited would put the balloon at the same time.
    const dp = props.previewPath;
    if (dp && dp.length > 1) {
      const upd = unwrapPath(dp);
      const r = pathAt(upd, scrubT);
      if (r) {
        const ll: [number, number] = [r[1], r[2] + displayShift(upd)];
        L.circleMarker(ll, { radius: 7, color: "#ff7ad9", weight: 2, fillColor: "#ff7ad9", fillOpacity: 0.35, interactive: false }).addTo(g);
        L.marker(ll, {
          icon: L.divIcon({ className: "", html: `<span class="lbl" style="color:#ff7ad9">draft · ${fmtAltShort(r[3], units)}</span>`, iconAnchor: [-10, -10] }),
          interactive: false,
        }).addTo(g);
      }
    }
  }, [detail, trackEndLon, selected, props.scrubT, props.previewPath, showSpaghetti, selectedSuggestion, props.suggestKind, units]);

  // Model precipitation / cloud at scrubT, global: ECMWF 0.25° everywhere, HRRR 3 km over the US where its
  // runs reach that hour. Frames are full-resolution Mercator images drawn into map tiles.
  useEffect(() => {
    if (!props.modelPrecip && !props.modelCloud) return;
    let stop = false;
    const load = () =>
      fetch("/api/wx/frames")
        .then((r) => (r.ok ? r.json() : null))
        .then((f: ModelFrames | null) => !stop && f && !("error" in f) && setFrames(f))
        .catch(() => {});
    load();
    const id = setInterval(load, 10 * 60_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [props.modelPrecip, props.modelCloud]);

  useEffect(() => {
    const m = map.current;
    if (!m) return;
    const { scrubT, onPrecipInfo } = props;
    const t = scrubT ?? Date.now();
    const apply = (ref: React.MutableRefObject<MercImageLayer | null>, on: boolean, layer: ModelLayer, opacity: number, z: number) => {
      if (!on || !frames) {
        ref.current?.remove();
        ref.current = null;
        return;
      }
      if (!ref.current) ref.current = new MercImageLayer({ pane: "wx", opacity, zIndex: z, tileSize: 256, updateWhenZooming: false }).addTo(m);
      const list = framesAt(frames, t, layer);
      const name = layer === "precip" ? "precip" : "cloud";
      const vt = (ms: number) => `${new Date(ms).toISOString().slice(5, 13).replace("T", " ")}Z`;
      if (!list.length) setFrameInfo((s) => ({ ...s, [layer]: `no model ${layer} for this time` }));
      // Say straight away which frame is coming, rather than leaving the previous valid time up.
      else if (!MercImageLayer.ready(list)) setFrameInfo((s) => ({ ...s, [layer]: `${name}: loading valid ${vt(list[list.length - 1].validAt)}…` }));
      ref.current.setFrames(list, (ok, current) => {
        const models = [...new Set(ok.map((x) => (x.model === "HRRR" ? "HRRR 3 km" : "ECMWF 0.25°")))].join(" + ");
        const v = ok[ok.length - 1]?.validAt; // HRRR (hourly) when present, else ECMWF
        if (!current) return;
        setFrameInfo((s) => ({ ...s, [layer]: ok.length ? `${name}: ${models} · valid ${vt(v)}` : `no model ${layer} for this time` }));
        // Once settled, warm the next few hours (and the one before) so stepping and playback hit cached frames.
        for (const k of [1, 2, 3, -1, 6]) MercImageLayer.prefetch(framesAt(frames, t + k * 3600_000, layer));
      });
    };
    apply(cloudModel, props.modelCloud, "cloud", 0.3, 1);
    apply(precipModel, props.modelPrecip, "precip", 0.85, 2);
    if (!props.modelPrecip && !props.modelCloud) onPrecipInfo?.(null);
    else if (!frames) onPrecipInfo?.("loading model runs…");
  }, [props.scrubT, props.modelPrecip, props.modelCloud, frames]);

  useEffect(() => {
    if (!frames || (!props.modelPrecip && !props.modelCloud)) return;
    const txt = [props.modelPrecip ? frameInfo.precip : "", props.modelCloud ? frameInfo.cloud : ""].filter(Boolean).join(" · ");
    props.onPrecipInfo?.(txt || "loading model frame…");
  }, [frameInfo, frames, props.modelPrecip, props.modelCloud]);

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

  const followed = fleet?.balloons.find((x) => x.id === follow);
  return (
    <>
      <div id="map" ref={el} />
      {followed && (
        <div className="follow-chip" style={{ left: `calc(50% + ${props.leftInset / 2}px)` }}>
          FOLLOWING {followed.id}
          <button onClick={() => setFollow(null)} aria-label="Stop following" title="Stop following">✕</button>
        </div>
      )}
    </>
  );
}
