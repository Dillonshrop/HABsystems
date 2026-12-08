"use client";

import L from "leaflet";
import { useEffect, useRef } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import { unwrap } from "@/lib/ui/format";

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

  // Basemap: Esri dark gray canvas (navy-tinted) or Esri World Imagery with boundary/place labels.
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
      L.tileLayer(`${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`, { pane: "labels", maxZoom: 18 }).addTo(g);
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
    for (const sg of showSpaghetti ? (detail.prediction?.suggestions ?? []) : []) {
      const pts = unwrap(sg.path.map((p) => [p[1], p[2]] as [number, number]));
      const sh = shiftFor(pts);
      const shifted = pts.map(([a, b]) => [a, b + sh] as [number, number]);
      const on = sg.id === selectedSuggestion;
      L.polyline(shifted, { color: altColor(sg.cruise), weight: on ? 3 : 1.2, opacity: on ? 1 : selectedSuggestion ? 0.3 : 0.75, bubblingMouseEvents: false })
        .on("click", () => cb.current.onPickSuggestion(on ? null : sg.id))
        .bindTooltip(`${(sg.cruise / 1000).toFixed(0)} km cruise · ${sg.soundings} soundings`, { sticky: true, className: "fc-tip" })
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
  }, [detail, selected, showSpaghetti, selectedSuggestion]);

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
