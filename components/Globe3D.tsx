"use client";

import { useEffect, useRef, useState } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import type { PathPoint } from "@/lib/store/types";
import { fmtAltShort, healthColor, isSilent, type Units } from "@/lib/ui/format";
import { trackAt } from "@/lib/ui/live";
import { multiAt, multiColor } from "./MultiPlanner";

/**
 * 3D mode: the fleet on a CesiumJS globe with Esri ArcGIS imagery and ArcGIS world elevation. Cesium is
 * loaded from the CDN only when 3D is switched on (no bundling of its workers/assets), and every Cesium
 * widget is off: no timeline, animation dial, pickers, home/help/fullscreen buttons, info box or credit bar
 * (Esri is attributed in our own corner label instead).
 */

const CESIUM_VER = "1.148.1";
const CDN = `https://cdn.jsdelivr.net/npm/cesium@${CESIUM_VER}/Build/Cesium`;
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services";
const YELLOW = "#e9d23b";
const PINK = "#ff7ad9";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Cesium = any;
declare global {
  interface Window {
    Cesium?: Cesium;
    CESIUM_BASE_URL?: string;
  }
}

let loading: Promise<Cesium> | null = null;
function loadCesium(): Promise<Cesium> {
  if (window.Cesium) return Promise.resolve(window.Cesium);
  if (loading) return loading;
  window.CESIUM_BASE_URL = `${CDN}/`;
  loading = new Promise((resolve, reject) => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = `${CDN}/Widgets/widgets.css`;
    document.head.appendChild(css);
    const s = document.createElement("script");
    s.src = `${CDN}/Cesium.js`;
    s.async = true;
    s.onload = () => (window.Cesium ? resolve(window.Cesium) : reject(new Error("Cesium did not load")));
    s.onerror = () => {
      loading = null;
      reject(new Error("could not load Cesium from the CDN"));
    };
    document.head.appendChild(s);
  });
  return loading;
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
  mapStyle: "dark" | "hybrid";
  units: Units;
  showLanded: boolean;
  scrubT: number | null;
  previewPath: PathPoint[] | null;
  replayT: number | null;
  sites: { id: string; name: string; lat: number; lon: number }[];
  /** Multiselect: the picked balloons, their details (forecasts) and the shared forecast time. */
  multi?: { ids: string[]; details: Record<string, BalloonDetail>; t: number | null } | null;
}

function pathAt(path: PathPoint[], t: number): PathPoint | null {
  if (!path.length || t < path[0][0] || t > path[path.length - 1][0]) return null;
  let i = 1;
  while (i < path.length - 1 && path[i][0] < t) i++;
  const a = path[i - 1];
  const b = path[i];
  const f = (t - a[0]) / Math.max(1, b[0] - a[0]);
  let dl = b[2] - a[2];
  if (dl > 180) dl -= 360;
  if (dl < -180) dl += 360;
  return [t, a[1] + f * (b[1] - a[1]), a[2] + f * dl, a[3] + f * (b[3] - a[3])];
}

export default function Globe3D(p: Props) {
  const el = useRef<HTMLDivElement>(null);
  const viewer = useRef<Cesium>(null);
  const [C, setC] = useState<Cesium>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ready, setReady] = useState(false); // first globe tiles drawn
  const handlers = useRef(p);
  handlers.current = p;
  // Follow mode (double-click a balloon): the camera stays locked on it, orbit/zoom around it.
  const [follow, setFollow] = useState<string | null>(null);
  const followRef = useRef(follow);
  followRef.current = follow;
  // One entity collection per concern, rebuilt only when its inputs change.
  const groups = useRef<Record<string, Cesium>>({});

  // Viewer: created once, with every widget off.
  useEffect(() => {
    let dead = false;
    loadCesium()
      .then((Cs) => {
        if (dead || !el.current) return;
        Cs.Ion.defaultAccessToken = undefined;
        const v = new Cs.Viewer(el.current, {
          baseLayer: false,
          animation: false,
          timeline: false,
          baseLayerPicker: false,
          geocoder: false,
          homeButton: false,
          sceneModePicker: false,
          navigationHelpButton: false,
          fullscreenButton: false,
          infoBox: false,
          selectionIndicator: false,
          vrButton: false,
          projectionPicker: false,
          creditContainer: document.createElement("div"), // Cesium's credit bar goes nowhere
          requestRenderMode: true,
          maximumRenderTimeChange: Infinity,
          skyAtmosphere: new Cs.SkyAtmosphere(),
        });
        v.cesiumWidget.creditContainer.style.display = "none";
        v.scene.globe.baseColor = Cs.Color.fromCssColorString("#0e1a26");
        // Day and night: the globe and the sky are lit by the sun at the clock's time (real UTC, or the
        // scrubbed / replayed time), with the terminator where it really is. Lighting stays on at every
        // zoom (Cesium fades it out close to the ground by default).
        v.scene.globe.enableLighting = true;
        v.scene.globe.dynamicAtmosphereLighting = true;
        v.scene.globe.dynamicAtmosphereLightingFromSun = true;
        v.scene.globe.lightingFadeOutDistance = 1;
        v.scene.globe.lightingFadeInDistance = 2;
        v.scene.globe.nightFadeOutDistance = 1;
        v.scene.globe.nightFadeInDistance = 2;
        v.scene.skyAtmosphere.perFragmentAtmosphere = true;
        v.clock.shouldAnimate = false;
        v.clock.currentTime = Cs.JulianDate.fromDate(new Date());
        // Double-click is ours (follow a balloon), not Cesium's default track-entity zoom.
        v.cesiumWidget.screenSpaceEventHandler.removeInputAction(Cs.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
        v.scene.backgroundColor = Cs.Color.fromCssColorString("#05090e");
        v.scene.screenSpaceCameraController.minimumZoomDistance = 500;
        v.camera.setView({ destination: Cs.Cartesian3.fromDegrees(-100, 35, 12_000_000) });
        for (const k of ["fleet", "sel", "draft", "scrub", "site", "launch", "multi"]) {
          const ds = new Cs.CustomDataSource(k);
          v.dataSources.add(ds);
          groups.current[k] = ds.entities;
        }
        const h = new Cs.ScreenSpaceEventHandler(v.scene.canvas);
        h.setInputAction((e: { position: unknown }) => {
          const hp = handlers.current;
          const picked = v.scene.pick(e.position);
          const id: string | undefined = picked?.id?.id;
          if (hp.launchMode) {
            const ray = v.camera.getPickRay(e.position);
            const pos = ray && v.scene.globe.pick(ray, v.scene);
            if (pos) {
              const c = Cs.Cartographic.fromCartesian(pos);
              hp.onPickLaunch([Cs.Math.toDegrees(c.latitude), Cs.Math.toDegrees(c.longitude)]);
            }
            return;
          }
          if (id?.startsWith("b:")) {
            if (followRef.current && followRef.current !== id.slice(2)) setFollow(null);
            hp.onSelect(id.slice(2));
          } else {
            setFollow(null);
            hp.onDeselect();
          }
        }, Cs.ScreenSpaceEventType.LEFT_CLICK);
        h.setInputAction((e: { position: unknown }) => {
          const hp = handlers.current;
          if (hp.launchMode) return;
          const id: string | undefined = v.scene.pick(e.position)?.id?.id;
          if (!id?.startsWith("b:")) return;
          hp.onSelect(id.slice(2));
          setFollow(id.slice(2));
        }, Cs.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
        viewer.current = v;
        // Render on demand (saves battery), but redraw as imagery/terrain tiles stream in.
        v.scene.globe.tileLoadProgressEvent.addEventListener((queued: number) => {
          v.scene.requestRender();
          if (queued === 0) setReady(true);
        });
        setTimeout(() => setReady(true), 4000); // don't hold the message while the last tiles trickle in
        setC(Cs);
        // Elevation arrives in the background; the globe and imagery show at once on the ellipsoid.
        Cs.ArcGISTiledElevationTerrainProvider.fromUrl("https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer")
          .then((tp: Cesium) => {
            if (!dead && !v.isDestroyed()) v.terrainProvider = tp;
          })
          .catch(() => {
            /* smooth ellipsoid if the elevation service is unavailable */
          });
      })
      .catch((e) => setErr((e as Error).message));
    return () => {
      dead = true;
      if (viewer.current && !viewer.current.isDestroyed()) viewer.current.destroy();
      viewer.current = null;
      groups.current = {};
    };
  }, []);

  const redraw = () => viewer.current?.scene.requestRender();

  // Basemap: Esri imagery (SAT) or Esri dark gray canvas (DARK), Esri reference labels on top.
  useEffect(() => {
    const v = viewer.current;
    if (!C || !v) return;
    v.imageryLayers.removeAll();
    const tiles = (path: string, max: number) =>
      new C.UrlTemplateImageryProvider({ url: `${ESRI}/${path}/MapServer/tile/{z}/{y}/{x}`, maximumLevel: max, credit: "Esri" });
    if (p.mapStyle === "hybrid") {
      v.imageryLayers.addImageryProvider(tiles("World_Imagery", 19));
      const lbl = v.imageryLayers.addImageryProvider(tiles("Reference/World_Boundaries_and_Places", 16));
      lbl.alpha = 0.75;
    } else {
      v.imageryLayers.addImageryProvider(tiles("Canvas/World_Dark_Gray_Base", 16));
      v.imageryLayers.addImageryProvider(tiles("Canvas/World_Dark_Gray_Reference", 16));
    }
    redraw();
  }, [C, p.mapStyle]);

  const color = (css: string, a = 1) => C.Color.fromCssColorString(css).withAlpha(a);
  const label = (text: string, css: string, offY = -16) => ({
    text,
    font: "11px ui-monospace, Consolas, monospace",
    fillColor: color(css),
    showBackground: true,
    backgroundColor: color("#0c1622", 0.85),
    backgroundPadding: new C.Cartesian2(5, 3),
    pixelOffset: new C.Cartesian2(0, offY),
    verticalOrigin: C.VerticalOrigin.BOTTOM,
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
  });
  const pos = (lat: number, lon: number, alt: number) => C.Cartesian3.fromDegrees(lon, lat, Math.max(0, alt));
  const line = (pts: [number, number, number][]) => C.Cartesian3.fromDegreesArrayHeights(pts.flatMap(([la, lo, z]) => [lo, la, Math.max(0, z)]));

  // Fleet: a point at each balloon's true altitude with a drop line to the ground.
  useEffect(() => {
    const g = groups.current.fleet;
    if (!C || !g || !p.fleet) return;
    g.removeAll();
    for (const b of p.fleet.balloons) {
      const landed = b.status === "landed";
      const sel = b.id === p.selected;
      if (landed && !sel && !p.showLanded) continue;
      if (!sel && isSilent(b, p.fleet.now)) continue; // not heard from for 6 h: off the globe until it talks again
      const c = landed ? "#6b7682" : healthColor(b.health);
      const mi = p.multi?.ids.indexOf(b.id) ?? -1;
      g.add({
        id: `b:${b.id}`,
        position: pos(b.lat, b.lon, b.alt),
        point: {
          pixelSize: sel || mi >= 0 ? 13 : 9,
          color: color(c),
          outlineColor: color(mi >= 0 ? multiColor(mi) : sel ? "#ffffff" : "#0c1622"),
          outlineWidth: mi >= 0 ? 3 : 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: label(b.id, sel ? "#0c1622" : "#c8d3dc"),
      });
      if (sel) g.getById(`b:${b.id}`).label.backgroundColor = color("#5fd37a", 0.95);
      if (!landed)
        g.add({
          polyline: { positions: line([[b.lat, b.lon, 0], [b.lat, b.lon, b.alt]]), width: 1, material: color(c, 0.45), arcType: C.ArcType.NONE },
        });
    }
    redraw();
  }, [C, p.fleet, p.selected, p.showLanded, p.multi?.ids]);

  // Multiselect: each picked balloon's forecast (dashed, in its colour) and where it is at the shared time.
  useEffect(() => {
    const g = groups.current.multi;
    if (!C || !g) return;
    g.removeAll();
    const mu = p.multi;
    const now = Date.now();
    const past = mu?.t != null && mu.t < now;
    if (mu)
      mu.ids.forEach((id, i) => {
        const d = mu.details[id];
        if (!d) return;
        const c = multiColor(i);
        // Forecast (dashed), or when replaying history the flown track up to the replayed time (solid).
        const pts: [number, number, number][] = past
          ? d.track.filter((x) => x[0] <= mu.t!).map((x) => [x[1], x[2], x[3]])
          : d.state.status === "landed"
            ? []
            : (d.prediction?.path ?? []).map((q) => [q[1], q[2], q[3]]);
        if (pts.length > 1)
          g.add({
            polyline: {
              positions: line(pts),
              width: past ? 2.5 : 2,
              material: past ? color(c, 0.95) : new C.PolylineDashMaterialProperty({ color: color(c, 0.85), dashLength: 14 }),
              arcType: C.ArcType.NONE,
            },
          });
        const q = mu.t != null ? multiAt(d, mu.t, now) : null;
        if (q)
          g.add({
            position: pos(q[1], q[2], q[3]),
            point: { pixelSize: 12, color: color(c, 0.6), outlineColor: color(c), outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
            label: label(`${id} · ${fmtAltShort(q[3], p.units)}`, c),
          });
      });
    redraw();
  }, [C, p.multi, p.units]);

  // Selected balloon: flown track and forecast in 3D, with a faint curtain to the ground under the track.
  useEffect(() => {
    const g = groups.current.sel;
    if (!C || !g) return;
    g.removeAll();
    const d = p.detail;
    if (!d || d.id !== p.selected) return redraw();
    const tr = d.track.map((q) => [q[1], q[2], q[3]] as [number, number, number]);
    const replaying = p.replayT != null;
    if (tr.length > 1) {
      g.add({ polyline: { positions: line(tr), width: 2.5, material: color(YELLOW, replaying ? 0.3 : 1), arcType: C.ArcType.NONE } });
      g.add({
        wall: { positions: line(tr), minimumHeights: tr.map(() => 0), material: color(YELLOW, 0.08), outline: false },
      });
    }
    const fp = d.prediction?.path ?? [];
    if (fp.length > 1 && d.state.status !== "landed")
      g.add({
        polyline: {
          positions: line(fp.map((q) => [q[1], q[2], q[3]])),
          width: 2,
          material: new C.PolylineDashMaterialProperty({ color: color(YELLOW, 0.85), dashLength: 14 }),
          arcType: C.ArcType.NONE,
        },
      });
    if (replaying) {
      const q = trackAt(d.track, p.replayT!);
      if (q) {
        const flown = d.track.filter((x) => x[0] <= p.replayT!).map((x) => [x[1], x[2], x[3]] as [number, number, number]);
        if (flown.length > 1) g.add({ polyline: { positions: line([...flown, [q[1], q[2], q[3]]]), width: 3, material: color(YELLOW), arcType: C.ArcType.NONE } });
        const mins = Math.round((q[0] - d.launchedAt) / 60_000);
        g.add({
          position: pos(q[1], q[2], q[3]),
          point: { pixelSize: 12, color: color(YELLOW, 0.5), outlineColor: color(YELLOW), outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: label(`T+${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")} · ${fmtAltShort(q[3], p.units)}`, YELLOW),
        });
      }
    }
    redraw();
  }, [C, p.detail, p.selected, p.replayT, p.units]);

  // Fly to a newly selected balloon, looking at it from the south-ish at a slant.
  const flown = useRef<string | null>(null);
  useEffect(() => {
    const v = viewer.current;
    const d = p.detail;
    if (!C || !v || !d || d.id !== p.selected) {
      if (!p.selected) flown.current = null;
      return;
    }
    if (flown.current === d.id) return;
    flown.current = d.id;
    if (followRef.current === d.id) return; // follow mode positions the camera itself
    const target = C.Cartesian3.fromDegrees(d.state.lon, d.state.lat, Math.max(0, d.state.alt));
    v.camera.flyToBoundingSphere(new C.BoundingSphere(target, 1), {
      offset: new C.HeadingPitchRange(0, C.Math.toRadians(-30), 450_000),
      duration: 1.8,
    });
  }, [C, p.detail, p.selected]);

  // Sun at the right time: now (refreshed each minute), or the scrubbed forecast / replayed history time.
  useEffect(() => {
    const v = viewer.current;
    if (!C || !v) return;
    const set = () => {
      const t = p.replayT ?? p.scrubT ?? Date.now();
      v.clock.currentTime = C.JulianDate.fromDate(new Date(t));
      v.scene.requestRender();
    };
    set();
    if (p.replayT != null || p.scrubT != null) return;
    const id = setInterval(set, 60_000);
    return () => clearInterval(id);
  }, [C, p.replayT, p.scrubT]);
  useEffect(() => {
    const v = viewer.current;
    if (!C || !v) return;
    v.scene.globe.showGroundAtmosphere = p.mapStyle === "hybrid"; // the dark basemap stays dark (night side darker still)
    v.scene.requestRender();
  }, [C, p.mapStyle]);

  // Follow: lock the camera onto the followed balloon, keeping the operator's own viewing angle and range
  // as it moves (the camera works in the balloon's local frame, so dragging orbits around it).
  const followFrame = useRef<string | null>(null);
  useEffect(() => {
    if (follow && p.selected !== follow) setFollow(null);
  }, [p.selected, follow]);
  useEffect(() => {
    const v = viewer.current;
    if (!C || !v) return;
    const b = p.fleet?.balloons.find((x) => x.id === follow);
    if (!follow || !b) {
      if (followFrame.current) {
        v.camera.lookAtTransform(C.Matrix4.IDENTITY);
        followFrame.current = null;
        v.scene.requestRender();
      }
      return;
    }
    const q = p.replayT != null && p.detail?.id === follow ? trackAt(p.detail.track, p.replayT) : null;
    const target = q ? pos(q[1], q[2], q[3]) : pos(b.lat, b.lon, b.alt);
    const frame = C.Transforms.eastNorthUpToFixedFrame(target);
    v.camera.cancelFlight();
    if (followFrame.current === follow) {
      // Same balloon, new fix: carry the camera's offset (in the balloon's frame) over to the new position.
      v.camera.lookAtTransform(frame, C.Cartesian3.clone(v.camera.position));
    } else {
      v.camera.lookAtTransform(frame, new C.HeadingPitchRange(v.camera.heading, C.Math.toRadians(-25), 250_000));
      followFrame.current = follow;
    }
    v.scene.requestRender();
  }, [C, follow, p.fleet, p.replayT, p.detail]);

  // Planner live preview of a draft plan.
  useEffect(() => {
    const g = groups.current.draft;
    if (!C || !g) return;
    g.removeAll();
    const fp = p.previewPath;
    if (fp && fp.length > 1)
      g.add({
        polyline: {
          positions: line(fp.map((q) => [q[1], q[2], q[3]])),
          width: 2.4,
          material: new C.PolylineDashMaterialProperty({ color: color(PINK, 0.95), dashLength: 12 }),
          arcType: C.ArcType.NONE,
        },
      });
    redraw();
  }, [C, p.previewPath]);

  // Time scrubber: forecast (and draft) positions at the scrubbed time.
  useEffect(() => {
    const g = groups.current.scrub;
    if (!C || !g) return;
    g.removeAll();
    const d = p.detail;
    const t = p.scrubT;
    if (!d || d.id !== p.selected || t == null) return redraw();
    const h = Math.round((t - Date.now()) / 3600_000);
    const q = pathAt(d.prediction?.path ?? [], t);
    if (q)
      g.add({
        position: pos(q[1], q[2], q[3]),
        point: { pixelSize: 12, color: color(YELLOW, 0.4), outlineColor: color(YELLOW), outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: label(`T${h >= 0 ? "+" : ""}${h}h · ${fmtAltShort(q[3], p.units)}`, YELLOW),
      });
    const r = p.previewPath ? pathAt(p.previewPath, t) : null;
    if (r)
      g.add({
        position: pos(r[1], r[2], r[3]),
        point: { pixelSize: 12, color: color(PINK, 0.4), outlineColor: color(PINK), outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: label(`draft · ${fmtAltShort(r[3], p.units)}`, PINK, 16),
      });
    if (r) g.values.at(-1).label.verticalOrigin = C.VerticalOrigin.TOP;
    redraw();
  }, [C, p.detail, p.selected, p.scrubT, p.previewPath, p.units]);

  // Launch sites (ops only, like the 2D rings) and the picked launch point.
  useEffect(() => {
    const g = groups.current.site;
    if (!C || !g) return;
    g.removeAll();
    for (const s of p.sites)
      g.add({
        position: pos(s.lat, s.lon, 0),
        ellipse: { semiMajorAxis: 6000, semiMinorAxis: 6000, material: color("#5fd37a", 0.12), outline: true, outlineColor: color("#5fd37a", 0.7), height: 0 },
      });
    redraw();
  }, [C, p.sites]);
  useEffect(() => {
    const g = groups.current.launch;
    if (!C || !g) return;
    g.removeAll();
    if (p.launchMode && p.launchPoint)
      g.add({
        position: pos(p.launchPoint[0], p.launchPoint[1], 0),
        point: { pixelSize: 11, color: color("#5fd37a"), outlineColor: color("#0c1622"), outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: label("launch here", "#5fd37a"),
      });
    redraw();
  }, [C, p.launchMode, p.launchPoint]);

  return (
    <div className="globe3d">
      <div ref={el} className="globe3d-canvas" />
      {(!C || !ready) && <div className="globe3d-msg k">{err ?? "Loading 3D globe…"}</div>}
      {follow && (
        <div className="follow-chip" style={{ left: "50%" }}>
          FOLLOWING {follow}
          <button onClick={() => setFollow(null)} aria-label="Stop following" title="Stop following">✕</button>
        </div>
      )}
      <div className="globe3d-attr">Esri, Maxar, Earthstar Geographics · Elevation © Esri</div>
    </div>
  );
}
