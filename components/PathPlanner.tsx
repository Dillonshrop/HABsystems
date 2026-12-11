"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BalloonDetail } from "@/lib/ui/types";
import { WIND_DZ, WIND_TOP, type AltPoint, type PathPoint, type WindProfile } from "@/lib/store/types";
import { altUnit, fmtAlt, fmtAltShort, fmtSpeed, toUserAlt, windDir, type Units } from "@/lib/ui/format";
import { solarElevation } from "@/lib/sim/solar";
import { planResumeAt } from "@/lib/sim/balloon";
import { areaColor, hitsAlong, type Indexed } from "@/lib/ui/airspace";
import { PHASE_TEXT } from "./MissionPanel";
import { parseKmlZones } from "@/lib/ui/kml";

/** Most landing zones one plan may offer (the server's limit). */
const MAX_ZONES = 10;

/**
 * Altitude-vs-time flight planner (wide sheet over the map).
 * - Flown altitude (yellow), HRRR→ECMWF·GFS·ICON forecast with the active plan (white), the active plan (cyan).
 * - Suggested flights (green) when spaghetti is on: click one to highlight it on the map, then
 *   "Use path" to load it into the editor.
 * - Editor: drag points, click empty space to add, double-click a point to delete. Accept uplinks it
 *   as the balloon's flight plan (optionally as an aggressive manoeuvre).
 * - Safe floor (red): automatic from forecast weather and terrain; edit and save to override.
 * - Hover anywhere: the forecast wind profile at that time (panel on the right, same altitude axis) with the
 *   speed and direction at the hovered altitude. Click (view mode) or drag the slider to scrub time: the
 *   map shows where the balloon and suggestions would be then, with model precipitation if enabled.
 */

type Mode = "view" | "plan" | "floor";
const H = 3600_000;
/** Plans hand back to autonomy this long after uplink unless the operator moves the AUTO marker. */
const RESUME_H = 72;
/** A [t, z] line cut off at time te (interpolated there). */
function clipAt(pts: [number, number][], te: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    if (pts[i][0] <= te) {
      out.push(pts[i]);
      continue;
    }
    const a = pts[i - 1];
    if (a) out.push([te, a[1] + ((te - a[0]) / Math.max(1, pts[i][0] - a[0])) * (pts[i][1] - a[1])]);
    break;
  }
  return out;
}

interface Props {
  d: BalloonDetail;
  preview?: boolean; // pre-launch prediction: view, scrub and compare only
  units: Units;
  now: number;
  token: string;
  showSpaghetti: boolean;
  setShowSpaghetti: (v: boolean) => void;
  selectedSuggestion: string | null;
  setSelectedSuggestion: (id: string | null) => void;
  onChanged: () => Promise<void>;
  onClose: () => void;
  suggestKind: "dips" | "fixed";
  setSuggestKind: (k: "dips" | "fixed") => void;
  scrubT: number | null;
  setScrubT: (t: number | null) => void;
  modelPrecip: boolean;
  setModelPrecip: (v: boolean) => void;
  modelCloud: boolean;
  setModelCloud: (v: boolean) => void;
  precipInfo: string | null;
  canCommand: boolean; // verified command code: editing and uplink controls
  airspace: Indexed[] | null; // restricted / prohibited airspace and TFRs (US)
  showAirspace: boolean;
  setShowAirspace: (v: boolean) => void;
  onPreviewPath?: (path: PathPoint[] | null) => void; // live what-if path for the plan being edited (map)
  launchSoundings: "auto" | "0" | "1" | "2"; // pre-launch: the launch form's setting (re-runs the prediction)
  setLaunchSoundings: (v: "auto" | "0" | "1" | "2") => void;
  windOn?: boolean; // wind map (forecast winds at one altitude) on the 2D map
  setWindOn?: (v: boolean) => void;
  /** The draft's landing zone ([lat, lon] corners; null = none), drawn on the map while zoneDrawing. */
  zone: [number, number][] | null;
  setZone: (z: [number, number][] | null) => void;
  zoneDrawing: boolean;
  setZoneDrawing: (v: boolean) => void;
  /** Landing zones from a KML file (several: it lands in whichever works best), alongside a drawn one. */
  zoneFile: { name: string; zones: [number, number][][]; names: string[] } | null;
  setZoneFile: (z: { name: string; zones: [number, number][][]; names: string[] } | null) => void;
  /** The draft's overfly points ([lat, lon], in order; null = not editing), added on the map while poiPlacing. */
  pois: [number, number][] | null;
  setPois: (z: [number, number][] | null) => void;
  poiPlacing: boolean;
  setPoiPlacing: (v: boolean) => void;
}

type SoundingsOpt = "auto" | "0" | "1" | "2";

/** Where the forecast's ascent levels off at float ([t, altitude]): the first stretch climbing slower than
 * 0.5 m/s, well above the ground; null if it doesn't level off in the forecast. */
function floatPoint(forecast: AltPoint[], ground: number): AltPoint | null {
  for (let i = 1; i < forecast.length; i++) {
    const [ta, za] = forecast[i - 1];
    const [tb, zb] = forecast[i];
    if (tb > ta && za > ground + 3000 && (zb - za) / ((tb - ta) / 1000) < 0.5) return [ta, za];
  }
  return null;
}

/** What the preview's landing-zone guidance did: when it left the plan, and where it touched down. */
function landingSummary(L: NonNullable<BalloonDetail["state"]["landing"]>, now: number) {
  const z = (t: number) => `${new Date(t).toISOString().slice(5, 16).replace("T", " ")}Z (T+${((t - now) / H).toFixed(1)}h)`;
  if (L.phase === "following") return L.note;
  const left = L.branchAt != null ? `leaves the plan ${z(L.branchAt)} · ` : "";
  const n = L.zones?.length ?? 0;
  const which = n > 1 ? ` · zone ${L.zones!.findIndex((x) => JSON.stringify(x) === JSON.stringify(L.zone)) + 1} of ${n}` : "";
  return `${left}${L.note}${L.phase === "landed" && L.predicted ? ` ${z(L.predicted.t)}` : ""}${which}`;
}

/** How close it gets to each overfly point (passed: as flown; the rest: the best it found). */
function overflySummary(O: NonNullable<BalloonDetail["state"]["overfly"]>) {
  const z = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";
  const km = (m: number) => (m < 10_000 ? (m / 1000).toFixed(1) : Math.round(m / 1000).toString());
  const parts = O.points.map((_, i) => {
    const pass = O.passes.find((x) => x.i === i);
    if (pass) return `${i + 1}: ${km(pass.dist)} km at ${z(pass.t)}`;
    if (i === O.next && O.predicted) return `${i + 1}: ~${km(O.predicted.dist)} km at ${z(O.predicted.t)}`;
    return `${i + 1}: —`;
  });
  return parts.join(" · ");
}

export default function PathPlanner(p: Props) {
  const { d, units, now, token } = p;
  const pred = d.prediction;
  const horizonH = pred?.horizonH ?? d.horizonH ?? 72;
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState<AltPoint[]>([]);
  const [floorDraft, setFloorDraft] = useState<AltPoint[]>([]);
  const [aggressive, setAggressive] = useState(false);
  const [horizon, setHorizon] = useState(String(horizonH));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [W, setW] = useState(900);
  const [hover, setHover] = useState<{ t: number; z: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  // Where the draft came from: a picked suggestion (or the autonomous plan) stays autonomous with weather
  // avoidance even after edits; a line drawn with NEW PATH (or an edited manual plan) is manual.
  const [origin, setOrigin] = useState<"manual" | "suggested">("manual");
  const [livePath, setLivePath] = useState<PathPoint[] | null>(null);
  const [liveLanding, setLiveLanding] = useState<BalloonDetail["state"]["landing"]>(null);
  const [liveOverfly, setLiveOverfly] = useState<BalloonDetail["state"]["overfly"]>(null);
  const [liveWinds, setLiveWinds] = useState<WindProfile[] | null>(null);
  const [liveBusy, setLiveBusy] = useState(false);
  // Terrain along the previewed draft: the terrain floor, and where the line runs under it.
  const [liveTerrain, setLiveTerrain] = useState<{ floor: AltPoint[]; conflicts: AltPoint[]; peak: number } | null>(null);
  // The operator's decision on the mountainous-terrain banner: accepted = terrain avoidance off for this plan.
  const [terrainAccepted, setTerrainAccepted] = useState(false);
  // When the draft plan ends and autonomy takes over again: 0 = not plotted (72 h after uplink, the default);
  // + AUTO RESUME then a click on the graph plots it, and it can be dragged or removed.
  const [resumeAt, setResumeAt] = useState(0);
  const [dragResume, setDragResume] = useState(false);
  const [placingResume, setPlacingResume] = useState(false);
  // Planned termination: + TERMINATE then a click on the graph; at that time all the gas is vented.
  const [terminateAt, setTerminateAt] = useState(0);
  const [dragTerm, setDragTerm] = useState(false);
  const [placingTerm, setPlacingTerm] = useState(false);

  useEffect(() => setHorizon(String(horizonH)), [horizonH]);
  useEffect(() => {
    const el = svg.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(280, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const HGT = 250;
  const ML = 46;
  const MR = 10;
  const MT = 10;
  const MB = 22;
  const Z_MAX = useMemo(() => {
    const top = Math.max(0, ...(pred?.path ?? []).map((q) => q[3]), ...d.track.map((q) => q[3]));
    return Math.max(25000, Math.ceil((top + 1500) / 5000) * 5000);
  }, [pred, d.track]);
  const t0 = now - 24 * H;
  const t1 = Math.max(now, p.preview ? d.state.t : now) + horizonH * H;
  const x = (t: number) => ML + ((t - t0) / (t1 - t0)) * (W - ML - MR);
  const y = (z: number) => MT + (1 - Math.max(0, Math.min(Z_MAX, z)) / Z_MAX) * (HGT - MT - MB);
  const tOf = (px: number) => t0 + ((px - ML) / (W - ML - MR)) * (t1 - t0);
  const zOf = (py: number) => Math.max(0, Math.min(Z_MAX, (1 - (py - MT) / (HGT - MT - MB)) * Z_MAX));
  const poly = (pts: AltPoint[]) => pts.map(([t, z]) => `${x(t).toFixed(1)},${y(z).toFixed(1)}`).join(" ");

  const flown: AltPoint[] = useMemo(() => d.track.filter((q) => q[0] >= t0).map((q) => [q[0], q[3]]), [d.track, t0]);
  const forecast: AltPoint[] = useMemo(() => (pred?.path ?? []).map((q) => [q[0], q[3]]), [pred]);
  // Editing a plan: the wind panel follows the draft's preview (where the balloon would be), not the forecast.
  const showLive = mode === "plan" && !!livePath && !!liveWinds?.length;
  const windSrc = showLive ? liveWinds! : (pred?.winds ?? []);
  const liveAlt: AltPoint[] = useMemo(() => (livePath ?? []).map((q) => [q[0], q[3]]), [livePath]);
  const windAlt = showLive ? liveAlt : forecast;
  const activePlan = d.state.plan?.points ?? [];
  const autoFloor = pred?.floor ?? [];
  const floor = d.floorOverride?.length ? d.floorOverride : autoFloor;
  const manualActive = d.state.plan?.source === "manual";
  const activeResume = planResumeAt(d.state);
  const activeTerm = d.state.terminateAt != null && d.state.status !== "terminated" && d.state.status !== "landed" ? d.state.terminateAt : null;
  const suggestions = (pred?.suggestions ?? []).filter((s) => (s.kind ?? "dips") === p.suggestKind);
  const hasFixed = (pred?.suggestions ?? []).some((s) => s.kind === "fixed");

  // Scrubber playback: one forecast hour per 250 ms, stopping at the end of the horizon.
  const { scrubT, setScrubT } = p;
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      const t = (scrubT ?? now) + H;
      if (t > t1) {
        setPlaying(false);
        return;
      }
      setScrubT(t);
    }, 250);
    return () => clearInterval(id);
  }, [playing, scrubT, now, t1, setScrubT]);

  // The slider's range sits on a whole-minute grid that only moves once a minute: a range anchored to the
  // ticking clock re-snapped the thumb (and the scrubbed time) every second.
  const sMin = Math.floor(now / 60_000) * 60_000;
  const sMax = Math.ceil(t1 / 60_000) * 60_000;

  const synoptic: number[] = [];
  for (let t = Math.ceil(t0 / (12 * H)) * 12 * H; t <= t1; t += 12 * H) synoptic.push(t);
  const days: number[] = [];
  for (let t = Math.ceil(t0 / (6 * H)) * 6 * H; t <= t1; t += 6 * H) days.push(t);

  // ------------------------------------------------------------------ editing

  function startPlan(from?: AltPoint[], kind?: "manual" | "suggested") {
    setOrigin(kind ?? (d.state.plan && d.state.plan.source !== "manual" ? "suggested" : "manual"));
    const base = from ?? (activePlan.length ? activePlan : [[now, d.state.alt] as AltPoint]);
    let pts = base.filter(([t]) => t >= now - 5 * 60_000 && t <= t1);
    // Still climbing after launch: editing starts where it reaches float (forecast), not down at the ground
    // (a new path still starts at the balloon's present altitude).
    const float = !from && d.state.status === "ascending" ? floatPoint(forecast, d.state.ground ?? 0) : null;
    if (float) pts = [float, ...pts.filter(([t]) => t > float[0] + 10 * 60_000)];
    else if (!pts.length || pts[0][0] > now + 60_000) pts = [[now, Math.round(d.state.alt)], ...pts];
    setDraft(pts.map(([t, z]) => [t, Math.round(z / 50) * 50]));
    // Editing the active plan keeps a resume point the operator plotted (one before the 72 h default).
    const cur = !from ? planResumeAt(d.state) : null;
    const dflt = (d.state.plan?.points[0]?.[0] ?? now) + RESUME_H * H;
    setResumeAt(cur && cur > now + 10 * 60_000 && cur < dflt - 30 * 60_000 ? cur : 0);
    setPlacingResume(false);
    // A planned termination already uplinked stays on the new draft (remove it with ✕ TERMINATE).
    setTerminateAt(d.state.terminateAt && d.state.terminateAt > now + 10 * 60_000 ? d.state.terminateAt : 0);
    setPlacingTerm(false);
    // Editing a plan already flown with terrain avoidance off keeps it off (UNDO on the banner turns it on).
    setTerrainAccepted(!from && d.state.plan?.source === "manual" && d.state.plan.terrainRisk === true);
    // A landing under way stays on the new draft (remove it with ✕ LANDING ZONE).
    const Lz = d.state.landing;
    const going = !!Lz && (Lz.phase === "following" || Lz.phase === "approach" || Lz.phase === "descent");
    // Several zones (from a KML) stay as the zone set; a single one as the drawn zone.
    const many = going && Lz!.zones && Lz!.zones.length > 1;
    p.setZone(going && !many ? Lz!.zone : null);
    p.setZoneFile(many ? { name: "active plan", zones: Lz!.zones!, names: Lz!.zones!.map(() => "") } : null);
    p.setZoneDrawing(false);
    // So do overfly points not yet passed (remove them with ✕ OVERFLY).
    const O = d.state.overfly;
    p.setPois(O && O.phase !== "done" ? O.points.slice(O.next) : []);
    p.setPoiPlacing(false);
    setMode("plan");
    setMsg(null);
  }

  function startFloor() {
    const src = floor.length ? floor : [[now, d.state.ground + 1500] as AltPoint];
    // Thin to ~6-hourly handles.
    const pts: AltPoint[] = [];
    for (let t = now; t <= t1; t += 6 * H) {
      const z = interpAt(src, t);
      pts.push([t, Math.round(z / 100) * 100]);
    }
    setFloorDraft(pts);
    setMode("floor");
    setMsg(null);
  }

  const active = mode === "plan" ? draft : mode === "floor" ? floorDraft : null;
  const setActive = mode === "plan" ? setDraft : setFloorDraft;

  function svgPoint(e: React.PointerEvent | React.MouseEvent) {
    const r = svg.current!.getBoundingClientRect();
    return { px: ((e.clientX - r.left) / r.width) * W, py: ((e.clientY - r.top) / r.height) * HGT };
  }

  function onBgClick(e: React.MouseEvent) {
    if (!active) {
      // View mode: click to scrub to that time.
      const t = tOf(svgPoint(e).px);
      if (t >= now && t <= t1) p.setScrubT(Math.max(now, Math.round(t / 60_000) * 60_000));
      return;
    }
    if (drag !== null) return;
    const { px, py } = svgPoint(e);
    if (placingTerm && mode === "plan") {
      const tr = Math.round(tOf(px) / (10 * 60_000)) * 10 * 60_000;
      if (tr >= now + 10 * 60_000 && tr <= t1) {
        setTerminateAt(tr);
        setPlacingTerm(false);
      }
      return;
    }
    if (placingResume && mode === "plan") {
      const tr = Math.round(tOf(px) / (10 * 60_000)) * 10 * 60_000;
      if (tr >= now + 10 * 60_000 && tr <= t1) {
        setResumeAt(tr);
        setPlacingResume(false);
      }
      return;
    }
    const t = Math.round(tOf(px) / 60_000) * 60_000;
    if (t < now || t > t1) return;
    const z = Math.round(zOf(py) / 50) * 50;
    setActive([...active, [t, z] as AltPoint].sort((a, b) => a[0] - b[0]));
  }

  function onMove(e: React.PointerEvent) {
    const hp = svgPoint(e);
    if (hp.px >= ML && hp.px <= W - MR && hp.py >= MT && hp.py <= HGT - MB) setHover({ t: tOf(hp.px), z: zOf(hp.py) });
    else setHover(null);
    if (dragTerm) {
      setTerminateAt(Math.max(now + 10 * 60_000, Math.min(t1, Math.round(tOf(hp.px) / (10 * 60_000)) * 10 * 60_000)));
      return;
    }
    if (dragResume) {
      setResumeAt(Math.max(now + 10 * 60_000, Math.min(t1, Math.round(tOf(hp.px) / (10 * 60_000)) * 10 * 60_000)));
      return;
    }
    if (drag === null || !active) return;
    const { px, py } = hp;
    const next = [...active];
    const lo = drag > 0 ? next[drag - 1][0] + 60_000 : now;
    const hi = drag < next.length - 1 ? next[drag + 1][0] - 60_000 : t1;
    const t = drag === 0 && mode === "plan" ? next[0][0] : Math.max(lo, Math.min(hi, Math.round(tOf(px) / 60_000) * 60_000));
    next[drag] = [t, Math.round(zOf(py) / 50) * 50];
    setActive(next);
  }

  async function post(url: string, body: unknown, ok: string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-ops-token": token }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `failed (${r.status})`);
      setMsg({ ok: true, text: ok });
      await p.onChanged();
      return true;
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const terrainConflicts = origin === "manual" ? (liveTerrain?.conflicts ?? []) : [];
  const { zone, setZone, zoneDrawing, setZoneDrawing } = p;
  const zoneReady = !!zone && zone.length >= 3 && !zoneDrawing;
  const { zoneFile, setZoneFile } = p;
  // Every zone it may land in: the drawn one first, then the file's.
  const allZones = [...(zoneReady ? [zone!] : []), ...(zoneFile?.zones ?? [])].slice(0, MAX_ZONES);
  const zonesArg = allZones.length ? allZones : undefined;
  const zoneInput = useRef<HTMLInputElement>(null);
  const loadKml = async (f: File) => {
    try {
      const text = await f.text();
      const got = parseKmlZones(text);
      if (got.zones.length > MAX_ZONES) throw new Error(`${got.zones.length} polygons in the file; at most ${MAX_ZONES}`);
      setZoneFile({ name: f.name, zones: got.zones, names: got.names });
      setZoneDrawing(false);
      setMsg({ ok: true, text: `${got.zones.length} landing zone${got.zones.length > 1 ? "s" : ""} from ${f.name}${got.skipped ? ` (${got.skipped} left out: under 3 corners)` : ""}` });
    } catch (e) {
      setMsg({ ok: false, text: `${f.name}: ${(e as Error).message}` });
    }
  };
  const { pois, setPois, poiPlacing, setPoiPlacing } = p;
  const poiReady = !!pois && pois.length >= 1 && !poiPlacing;
  const uplinkPlan = async (terrainRisk: boolean) => {
    const what = (origin === "suggested" ? "Autonomous (suggested) plan" : terrainRisk ? "Manual plan (terrain avoidance OFF)" : "Manual plan") + (allZones.length > 1 ? ` with ${allZones.length} landing zones` : allZones.length ? " with landing zone" : "") + (poiReady ? ` with ${pois!.length} overfly point${pois!.length > 1 ? "s" : ""}` : "");
    if (await post(`/api/balloon/${d.id}/command`, { type: "plan", points: draft, aggressive, source: origin, terrainRisk, resumeAt: resumeAt || undefined, terminateAt: terminateAt || undefined, zones: zonesArg, pois: poiReady ? pois : undefined }, `${what} queued for the next pass`)) setMode("view");
  };
  // A manual line through mountainous terrain keeps terrain avoidance on unless the operator accepted the
  // crash risk on the terrain banner.
  const acceptPlan = () => {
    if (draft.length < 1) return;
    uplinkPlan(terrainConflicts.length > 0 && terrainAccepted);
  };
  useEffect(() => {
    if (mode !== "plan") {
      setTerrainAccepted(false);
      setZone(null);
      setZoneDrawing(false);
      setPois(null);
      setPoiPlacing(false);
    }
  }, [mode, setZone, setZoneDrawing, setPois, setPoiPlacing]);

  const landedNow = d.state.status === "landed";
  // Warm the server when the planner opens (balloon, forecast winds and terrain along its path), so the
  // first live preview doesn't wait on loading them.
  useEffect(() => {
    if (!p.canCommand || p.preview || landedNow) return;
    fetch(`/api/balloon/${d.id}/preview`, { headers: { "x-ops-token": token } }).catch(() => {});
  }, [d.id, p.canCommand, p.preview, token, landedNow]);

  // Live what-if: re-fly the forecast with the draft as you edit. One request at a time; edits made while
  // it runs are coalesced and the newest goes as soon as it answers (so the line keeps up while dragging).
  // The answer streams: the path first (drawn at once), then the terrain check along it.
  const live = useRef<{ busy: boolean; want: string | null; sent: string | null; ctl: AbortController | null }>({ busy: false, want: null, sent: null, ctl: null });
  const [terrainBusy, setTerrainBusy] = useState(false);
  const sendLive = useCallback(async () => {
    const L = live.current;
    if (L.busy || L.want == null || L.want === L.sent) return;
    const body = L.want;
    L.busy = true;
    L.sent = body;
    L.ctl = new AbortController();
    setLiveBusy(true);
    setTerrainBusy(true);
    try {
      const r = await fetch(`/api/balloon/${d.id}/preview`, { method: "POST", headers: { "content-type": "application/json", "x-ops-token": token }, body, signal: L.ctl.signal });
      if (r.ok && r.body) {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = JSON.parse(buf.slice(0, i));
            buf = buf.slice(i + 1);
            const current = live.current.want === body;
            if (line.winds) setLiveWinds(line.winds);
            if (line.path) {
              setLivePath(line.path);
              setLiveLanding(line.landing ?? null);
              setLiveOverfly(line.overfly ?? null);
              if (current) setLiveBusy(false);
            }
            if ("terrain" in line || "terrainError" in line) {
              setLiveTerrain(line.terrain ?? null);
              if (current) setTerrainBusy(false);
            }
          }
        }
      }
    } catch {
      /* the planner closed, or offline */
    } finally {
      L.busy = false;
      L.ctl = null;
      if (L.want !== L.sent) sendLive();
      else {
        setLiveBusy(false);
        setTerrainBusy(false);
      }
    }
  }, [d.id, token]);
  useEffect(() => {
    if (mode !== "plan" || !draft.length || !p.canCommand || p.preview) {
      live.current.ctl?.abort();
      live.current.want = live.current.sent = null;
      setLivePath(null);
      setLiveLanding(null);
      setLiveOverfly(null);
      setLiveWinds(null);
      setLiveTerrain(null);
      return;
    }
    // Crash risk accepted: the preview flies the line as drawn (into the ground, if that is where it goes).
    live.current.want = JSON.stringify({ type: "plan", points: draft, aggressive, source: origin, terrainRisk: origin === "manual" && terrainAccepted, resumeAt: resumeAt || undefined, terminateAt: terminateAt || undefined, zones: zonesArg, pois: poiReady ? pois : undefined });
    const id = setTimeout(sendLive, 40);
    return () => clearTimeout(id);
  }, [mode, draft, aggressive, origin, terrainAccepted, resumeAt, terminateAt, zoneReady, zone, zoneFile, poiReady, pois, p.canCommand, p.preview, sendLive]);
  useEffect(() => () => live.current.ctl?.abort(), []);
  const { onPreviewPath } = p;
  useEffect(() => onPreviewPath?.(mode === "plan" ? livePath : null), [livePath, mode, onPreviewPath]);
  const saveFloor = async () => {
    if (await post(`/api/balloon/${d.id}/settings`, { floorOverride: floorDraft }, "Safe floor saved")) setMode("view");
  };
  const autoFloorReset = () => post(`/api/balloon/${d.id}/settings`, { floorOverride: null }, "Safe floor back to automatic");
  const resumeAuto = () => post(`/api/balloon/${d.id}/command`, { type: "auto" }, "Autonomous flight queued for the next pass");
  const saveHorizon = () => {
    const h = Math.round(Number(horizon));
    if (!(h >= 6 && h <= 120)) return setMsg({ ok: false, text: "Horizon must be 6–120 h" });
    if (h !== horizonH) post(`/api/balloon/${d.id}/settings`, { horizonH: h }, `Predicting ${h} h ahead`);
  };

  // Autonomous soundings per day: pre-launch it's the launch setting; in flight it's uplinked as a
  // command (doesn't change the mode), shown as pending until the balloon reports it.
  const liveSoundings: SoundingsOpt = d.state.auto?.soundings == null ? "auto" : (String(d.state.auto.soundings) as SoundingsOpt);
  const [pendingSoundings, setPendingSoundings] = useState<SoundingsOpt | null>(null);
  useEffect(() => {
    if (pendingSoundings === liveSoundings) setPendingSoundings(null);
  }, [liveSoundings, pendingSoundings]);
  const soundingsValue: SoundingsOpt = p.preview ? p.launchSoundings : (pendingSoundings ?? liveSoundings);
  const pickSoundings = async (v: SoundingsOpt) => {
    if (p.preview) return p.setLaunchSoundings(v);
    if (v === soundingsValue) return;
    if (await post(`/api/balloon/${d.id}/command`, { type: "soundings", perDay: v === "auto" ? null : Number(v) }, `Soundings ${v === "auto" ? "automatic" : `${v}/day`} queued for the next pass`)) setPendingSoundings(v);
  };

  // Local day/night along the flight (flown track, then the forecast path), sampled every 10 minutes.
  const nights = useMemo(() => {
    const pos: [number, number, number][] = [
      ...d.track.map((q) => [q[0], q[1], q[2]] as [number, number, number]),
      ...(pred?.path ?? []).filter((q) => q[0] > (d.track.at(-1)?.[0] ?? -Infinity)).map((q) => [q[0], q[1], q[2]] as [number, number, number]),
    ];
    if (!pos.length) return [] as [number, number][];
    const out: [number, number][] = [];
    let k = 0;
    let start: number | null = null;
    const step = 10 * 60_000;
    for (let t = t0; t <= t1; t += step) {
      while (k < pos.length - 1 && pos[k + 1][0] <= t) k++;
      const q = pos[k];
      const night = solarElevation(q[1], q[2], t) < -0.0145; // sun below the horizon (refraction allowance)
      if (night && start == null) start = t;
      if (!night && start != null) {
        out.push([start, t]);
        start = null;
      }
    }
    if (start != null) out.push([start, t1]);
    return out;
  }, [d.track, pred, t0, t1]);

  // Airspace the forecast (or, while editing, the live preview) passes over.
  const hits = useMemo(() => {
    if (!p.showAirspace || !p.airspace) return [];
    const path = mode === "plan" && livePath ? livePath : (pred?.path ?? []);
    return hitsAlong(path.filter((q) => q[0] >= now - 10 * 60_000), p.airspace);
  }, [p.showAirspace, p.airspace, mode, livePath, pred, now]);
  const conflicts = hits.filter((h) => h.conflict);
  const terrainLine: AltPoint[] = mode === "plan" ? (origin === "manual" ? (liveTerrain?.floor ?? []) : []) : manualActive ? (pred?.terrain ?? []) : [];

  const yTicks = Array.from({ length: Z_MAX / 5000 + 1 }, (_, i) => i * 5000);
  const sel = suggestions.find((s) => s.id === p.selectedSuggestion);
  const landed = d.state.status === "landed";

  return (
    <div className="planner">
      <div className="planner-bar">
        <span className="callsign" style={{ fontSize: 15 }}>{p.preview ? "PRE-LAUNCH PREDICTION" : `PATH PLANNER · ${d.id}`}</span>
        <span className="k" style={{ textTransform: "none" }}>
          mode <b style={{ color: "var(--hi)" }}>{d.lastPacket?.mode ?? "—"}</b>
          {activeTerm != null && <b style={{ color: "var(--red)", marginLeft: 6 }}>· terminates {new Date(activeTerm).toISOString().slice(5, 16).replace("T", " ")}Z</b>}
          {activeResume != null && <span style={{ marginLeft: 6 }}>· autonomy resumes {new Date(activeResume).toISOString().slice(5, 16).replace("T", " ")}Z</span>}
          {manualActive && (d.state.plan?.terrainRisk ? <b style={{ color: "var(--red)", marginLeft: 6 }}>· terrain avoidance OFF</b> : <span style={{ marginLeft: 6 }}>· terrain avoidance on</span>)}
        </span>
        {!p.preview && p.canCommand && <label className="k" style={{ display: "flex", gap: 4, alignItems: "center", textTransform: "none" }}>
          Sim for
          <input className="in" style={{ width: 52 }} value={horizon} onChange={(e) => setHorizon(e.target.value)} onBlur={saveHorizon} onKeyDown={(e) => e.key === "Enter" && saveHorizon()} />h
        </label>}
        <button className={`btn${p.showSpaghetti ? " primary" : ""}`} onClick={() => p.setShowSpaghetti(!p.showSpaghetti)}>
          SUGGESTIONS {p.showSpaghetti ? "ON" : "OFF"}
        </button>
        {p.showSpaghetti && (
          <span className="seg">
            <button className={p.suggestKind === "dips" ? "on" : ""} onClick={() => p.setSuggestKind("dips")} title="Cruise altitudes with the autonomous sounding dips">WITH DIPS</button>
            <button className={p.suggestKind === "fixed" ? "on" : ""} disabled={!hasFixed} onClick={() => p.setSuggestKind("fixed")} title="Hold each altitude, no dips">FIXED ALT</button>
          </span>
        )}
        <button className={`btn${p.showAirspace ? " primary" : ""}`} onClick={() => p.setShowAirspace(!p.showAirspace)} title="US restricted (R) and prohibited (P) airspace, and active TFRs (VIP in red), shown on the map and where the path passes over them">
          AIRSPACE {p.showAirspace ? (p.airspace ? "ON" : "…") : "OFF"}
        </button>
        <button className={`btn${p.modelPrecip ? " primary" : ""}`} onClick={() => p.setModelPrecip(!p.modelPrecip)} title="HRRR over the US for as long as its run goes, ECMWF beyond and elsewhere">
          MODEL PRECIP {p.modelPrecip ? "ON" : "OFF"}
        </button>
        <button className={`btn${p.modelCloud ? " primary" : ""}`} onClick={() => p.setModelCloud(!p.modelCloud)} title="Model total cloud cover at the scrubbed time (faint): HRRR over the US, ECMWF elsewhere">
          MODEL CLOUD {p.modelCloud ? "ON" : "OFF"}
        </button>
        {p.setWindOn && (
          <button className={`btn${p.windOn ? " primary" : ""}`} onClick={() => p.setWindOn!(!p.windOn)} title="Forecast winds on the map at one altitude (slider on the right, 1,000 ft steps): shaded by speed, with wind barbs, at the scrubbed time">
            WIND {p.windOn ? "ON" : "OFF"}
          </button>
        )}
        <span className="k" style={{ textTransform: "none" }} title={p.preview ? "Autonomous soundings per day for this launch; changing it re-runs the prediction" : "Autonomous soundings per day, uplinked on the next pass (doesn't change the flight mode)"}>
          soundings/day
        </span>
        <span className="seg">
          {(["auto", "0", "1", "2"] as SoundingsOpt[]).map((v) => (
            <button key={v} className={soundingsValue === v ? "on" : ""} disabled={busy || landed || (!p.preview && !p.canCommand)} onClick={() => pickSoundings(v)}>
              {v === "auto" ? "AUTO" : v}
            </button>
          ))}
        </span>
        {!p.preview && pendingSoundings && <span className="k" style={{ textTransform: "none", color: "var(--amber)" }}>pending</span>}
        <span style={{ flex: 1 }} />
        {mode === "view" && p.preview && sel && (
          <span className="k" style={{ textTransform: "none", color: "#7dff9a" }}>
            {sel.kind === "fixed" ? `Tip: launch with a hold at ${fmtAlt(sel.cruise, units)} to fly this one` : "Dip paths follow autonomy after launch"}
          </span>
        )}
        {mode === "view" && !p.preview && p.canCommand && (
          <>
            <button className="btn" disabled={landed} onClick={() => startPlan()}>EDIT PLAN</button>
            <button className="btn" disabled={landed} onClick={() => startPlan([[now, Math.round(d.state.alt)]], "manual")}>NEW PATH</button>
            {sel && <button className="btn primary" disabled={landed} onClick={() => startPlan(sel.profile, "suggested")}>USE {fmtAltShort(sel.cruise, units).toUpperCase()} {sel.kind === "fixed" ? "FIXED" : "PATH"}</button>}
            <button className="btn" disabled={landed} onClick={startFloor}>EDIT FLOOR</button>
            {d.floorOverride?.length ? <button className="btn" disabled={busy} onClick={autoFloorReset}>AUTO FLOOR</button> : null}
            <button className="btn" disabled={busy || landed || d.lastPacket?.mode === "auto"} onClick={resumeAuto}>RESUME AUTONOMY</button>
          </>
        )}
        {mode === "plan" && (
          <>
            <span className="k" style={{ textTransform: "none", color: origin === "suggested" ? "#7dff9a" : "#ffb86b" }} title={origin === "suggested" ? "Flown autonomously: lifted clear of the safe floor (weather, terrain), survival ballast on" : "Full authority over weather; terrain is still avoided unless you accept the crash risk when uplinking"}>
              {origin === "suggested" ? "AUTONOMOUS · weather avoidance" : "MANUAL · full authority"}
            </span>
            {resumeAt ? (
              <>
                <span className="k" style={{ textTransform: "none", color: "#5fd37a" }} title="Drag the AUTO marker on the graph to move it">
                  autonomy resumes {new Date(resumeAt).toISOString().slice(5, 16).replace("T", " ")}Z · T+{((resumeAt - now) / H).toFixed(1)}h
                </span>
                <button className="btn ghost" onClick={() => setResumeAt(0)} title="Remove the resume point: the plan hands back to autonomy 72 h after uplink">✕ AUTO RESUME</button>
              </>
            ) : (
              <button
                className={`btn${placingResume ? " primary" : ""}`}
                onClick={() => {
                  setPlacingResume(!placingResume);
                  setPlacingTerm(false);
                }}
                title="Plot where the plan ends and autonomous flight takes over: click this, then click the graph at that time. Without it the plan hands back to autonomy 72 h after uplink."
              >
                {placingResume ? "CLICK THE GRAPH…" : "+ AUTO RESUME"}
              </button>
            )}
            {!resumeAt && !placingResume && <span className="k" style={{ textTransform: "none" }}>autonomy resumes 72 h after uplink</span>}
            {terminateAt ? (
              <>
                <span className="k" style={{ textTransform: "none", color: "var(--red)" }} title="Drag the TERMINATE marker on the graph to move it">
                  terminates {new Date(terminateAt).toISOString().slice(5, 16).replace("T", " ")}Z · T+{((terminateAt - now) / H).toFixed(1)}h
                </span>
                <button className="btn ghost" onClick={() => setTerminateAt(0)} title="Remove the planned termination">✕ TERMINATE</button>
              </>
            ) : (
              <button
                className={`btn${placingTerm ? " primary" : ""}`}
                style={placingTerm ? undefined : { borderColor: "var(--red)", color: "var(--red)" }}
                onClick={() => {
                  setPlacingTerm(!placingTerm);
                  setPlacingResume(false);
                }}
                title="Plot a planned termination: click this, then click the graph at that time. There the balloon vents all its remaining gas and comes down."
              >
                {placingTerm ? "CLICK THE GRAPH…" : "+ TERMINATE"}
              </button>
            )}
            {zoneDrawing ? (
              <>
                <span className="k" style={{ textTransform: "none", color: "#ff9f43" }}>
                  click the map to add corners: {zone?.length ?? 0}{(zone?.length ?? 0) < 3 ? " (at least 3)" : ""}
                </span>
                <button className="btn primary" disabled={!zone || zone.length < 3} onClick={() => setZoneDrawing(false)}>DONE</button>
                <button className="btn" disabled={!zone?.length} onClick={() => setZone(zone!.slice(0, -1))}>UNDO</button>
                <button className="btn ghost" onClick={() => { setZone(null); setZoneDrawing(false); }} title="Discard the landing zone">✕</button>
              </>
            ) : zoneReady ? (
              <>
                <span className="k" style={{ textTransform: "none", color: "#ff9f43" }} title="The balloon flies this plan and leaves it only at the last moment it can still land in the zone (pink preview)">
                  lands in zone · {zone!.length} pts
                </span>
                <button className="btn ghost" onClick={() => { setZone([]); setZoneDrawing(true); }} title="Draw the zone again">REDRAW</button>
                <button className="btn ghost" onClick={() => setZone(null)} title="Remove the landing zone from this plan">✕ LANDING ZONE</button>
              </>
            ) : (
              <button
                className="btn"
                style={{ borderColor: "#ff9f43", color: "#ff9f43" }}
                onClick={() => {
                  setZone([]);
                  setZoneDrawing(true);
                  setPoiPlacing(false);
                  setPlacingResume(false);
                  setPlacingTerm(false);
                }}
                title="Draw a landing zone on the map. The balloon flies this plan for as long as it can, then leaves it at the last moment that still lets it steer with the winds into the zone (or as close as it can), and waves off if the final descent is obviously going to miss."
              >
                + LANDING ZONE
              </button>
            )}
            {zoneFile ? (
              <>
                <span
                  className="k"
                  style={{ textTransform: "none", color: "#ff9f43" }}
                  title={`It may land in any of these and picks the one it gets into best (well inside, then the one that lets it fly this plan longest)${zoneFile.names.some(Boolean) ? `: ${zoneFile.names.map((n, i) => n || `zone ${i + 1}`).join(", ")}` : ""}`}
                >
                  {zoneFile.zones.length} zone{zoneFile.zones.length > 1 ? "s" : ""} · {zoneFile.name}
                </span>
                <button className="btn ghost" onClick={() => setZoneFile(null)} title="Remove the zones from the file">✕ ZONES</button>
              </>
            ) : (
              <button
                className="btn"
                style={{ borderColor: "#ff9f43", color: "#ff9f43" }}
                onClick={() => zoneInput.current?.click()}
                title={`Load landing zones from a KML file (polygons, up to ${MAX_ZONES}). With several, the balloon picks the one it can land in best.`}
              >
                KML ZONES
              </button>
            )}
            <input
              ref={zoneInput}
              type="file"
              accept=".kml,application/vnd.google-earth.kml+xml"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) loadKml(f);
              }}
            />
            {poiPlacing ? (
              <>
                <span className="k" style={{ textTransform: "none", color: "#39d0ff" }}>
                  click the map to add overfly points, in order: {pois?.length ?? 0}
                </span>
                <button className="btn primary" disabled={!pois?.length} onClick={() => setPoiPlacing(false)}>DONE</button>
                <button className="btn" disabled={!pois?.length} onClick={() => setPois(pois!.slice(0, -1))}>UNDO</button>
                <button className="btn ghost" onClick={() => { setPois([]); setPoiPlacing(false); }} title="Discard the overfly points">✕</button>
              </>
            ) : poiReady ? (
              <>
                <span className="k" style={{ textTransform: "none", color: "#39d0ff" }} title="The balloon steers by altitude to pass as close as it can over each point in turn, then returns to this plan">
                  overfly · {pois!.length} pt{pois!.length > 1 ? "s" : ""}
                </span>
                <button className="btn ghost" onClick={() => { setPoiPlacing(true); setZoneDrawing(false); }} title="Add more points (after the last)">+ ADD</button>
                <button className="btn ghost" onClick={() => setPois([])} title="Remove the overfly points from this plan">✕ OVERFLY</button>
              </>
            ) : (
              <button
                className="btn"
                style={{ borderColor: "#39d0ff", color: "#39d0ff" }}
                onClick={() => {
                  setPois([]);
                  setPoiPlacing(true);
                  setZoneDrawing(false);
                  setPlacingResume(false);
                  setPlacingTerm(false);
                }}
                title="Click points on the map for the balloon to fly over, in order. It steers by altitude to pass as close as it can to each, then returns to this plan. Only shown here in the planner."
              >
                + OVERFLY
              </button>
            )}
            <span className="k" style={{ textTransform: "none", color: "#ff7ad9", minWidth: 92 }}>{liveBusy ? "previewing…" : terrainBusy ? "checking terrain…" : livePath ? "preview ready" : ""}</span>
            <label className="k" style={{ display: "flex", gap: 4, alignItems: "center", textTransform: "none" }}>
              <input type="checkbox" checked={aggressive} onChange={(e) => setAggressive(e.target.checked)} /> manoeuvre (aggressive)
            </label>
            <button className="btn primary" disabled={busy || liveBusy || terrainBusy} title={liveBusy || terrainBusy ? "Checking the draft against terrain…" : undefined} onClick={acceptPlan}>ACCEPT &amp; UPLINK</button>
            <button className="btn ghost" onClick={() => setMode("view")}>cancel</button>
          </>
        )}
        {mode === "floor" && (
          <>
            <button className="btn primary" disabled={busy} onClick={saveFloor}>SAVE FLOOR</button>
            <button className="btn ghost" onClick={() => setMode("view")}>cancel</button>
          </>
        )}
        <button className="btn ghost" onClick={p.onClose} aria-label="Close planner">x</button>
      </div>

      {mode === "plan" && allZones.length > 0 && liveLanding && (
        <div className="k" style={{ textTransform: "none", color: liveLanding.phase === "landed" && liveLanding.predicted && liveLanding.predicted.miss <= 0 ? "#ff9f43" : "#f2d43a", margin: "0 0 6px" }}>
          LANDING ZONE (preview) · {landingSummary(liveLanding, now)}
        </div>
      )}
      {mode === "plan" && poiReady && liveOverfly && (
        <div className="k" style={{ textTransform: "none", color: "#39d0ff", margin: "0 0 6px" }}>
          OVERFLY (preview) · closest approach {overflySummary(liveOverfly)}
        </div>
      )}
      {mode === "view" && d.state.overfly && (
        <div className="k" style={{ textTransform: "none", color: d.state.overfly.phase === "done" ? "#8a96a3" : "#39d0ff", margin: "0 0 6px" }}>
          OVERFLY · {d.state.overfly.note} · {overflySummary(d.state.overfly)}
        </div>
      )}
      {mode === "view" && d.state.landing && d.state.landing.phase !== "landed" && (
        <div className="k" style={{ textTransform: "none", color: d.state.landing.phase === "waved_off" ? "#f2d43a" : "#ff9f43", margin: "0 0 6px" }}>
          LANDING ZONE · {PHASE_TEXT[d.state.landing.phase] ?? d.state.landing.phase} · {d.state.landing.note}
        </div>
      )}
      {mode === "plan" && terrainConflicts.length > 0 && (
        <div className="alert red" style={{ margin: "0 0 6px", display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ flex: 1 }}>
            ⚠ {liveTerrain!.peak > 1000 ? "Mountainous terrain" : "Too low over terrain"}: this line goes under the terrain floor (ground up to {fmtAlt(liveTerrain!.peak, units)} + {fmtAlt(1500, units)} clearance) from{" "}
            {new Date(terrainConflicts[0][0]).toISOString().slice(5, 16).replace("T", " ")}Z
            {terrainConflicts.length > 1 ? ` (about ${Math.max(1, Math.round((terrainConflicts.length * 10) / 60))} h of the path)` : ""}.{" "}
            {terrainAccepted ? (
              <b>Crash risk accepted: terrain avoidance OFF for this plan, the line is flown exactly as drawn.</b>
            ) : (
              <>Terrain avoidance stays on: the balloon follows your line but climbs over the terrain where it must (pink preview). Accept to fly the line as drawn.</>
            )}
          </span>
          {terrainAccepted ? (
            <button className="btn" onClick={() => setTerrainAccepted(false)} title="Keep terrain avoidance on for this plan">UNDO</button>
          ) : (
            <button className="btn danger" style={{ borderColor: "var(--red)", color: "var(--red)", whiteSpace: "nowrap" }} onClick={() => setTerrainAccepted(true)} title="Accept the crash risk: terrain avoidance off for this plan">
              ACCEPT · AVOIDANCE OFF
            </button>
          )}
        </div>
      )}
      <div style={{ display: "flex", alignItems: "stretch" }}>
      <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${HGT}`}
          width="100%"
          height={HGT}
          style={{ display: "block", cursor: (placingResume || placingTerm) && mode === "plan" ? "col-resize" : active ? "crosshair" : "default", touchAction: "none" }}
          onPointerMove={onMove}
          onPointerUp={() => setTimeout(() => {
            setDrag(null);
            setDragResume(false);
            setDragTerm(false);
          }, 0)}
          onPointerLeave={() => {
            setDrag(null);
            setDragResume(false);
            setDragTerm(false);
            setHover(null);
          }}
        >
          <rect x={ML} y={MT} width={W - ML - MR} height={HGT - MT - MB} fill="#0f1c29" onClick={onBgClick} />
          {nights.map(([a, b]) => (
            <rect key={`n${a}`} x={x(a)} y={MT} width={Math.max(0, x(b) - x(a))} height={HGT - MT - MB} fill="rgba(1, 4, 10, 0.6)" pointerEvents="none" />
          ))}
          {yTicks.map((z) => (
            <g key={z}>
              <line x1={ML} x2={W - MR} y1={y(z)} y2={y(z)} stroke="#1c2b3b" />
              <text x={ML - 4} y={y(z) + 3} fill="#7d8fa1" fontSize={9} textAnchor="end">
                {units === "imperial" ? `${Math.round(toUserAlt(z, units) / 1000)}k` : `${z / 1000}k`}
              </text>
            </g>
          ))}
          {days.map((t) => (
            <g key={`d${t}`}>
              <line x1={x(t)} x2={x(t)} y1={MT} y2={HGT - MB} stroke={t % (12 * H) === 0 ? "#2d4157" : "#16222f"} strokeDasharray={t % (12 * H) === 0 ? "3 3" : undefined} />
              <text x={x(t)} y={HGT - 8} fill={t % (12 * H) === 0 ? "#9fb0bf" : "#5d6f80"} fontSize={9} textAnchor="middle">
                {new Date(t).toISOString().slice(11, 13)}Z{new Date(t).getUTCHours() === 0 ? ` ${new Date(t).toISOString().slice(5, 10)}` : ""}
              </text>
            </g>
          ))}
          <line x1={x(now)} x2={x(now)} y1={MT} y2={HGT - MB} stroke="#e8eef3" strokeWidth={1} />
          <text x={x(now) + 3} y={MT + 9} fill="#e8eef3" fontSize={9}>NOW</text>

          {/* safe floor */}
          {floor.length > 0 && mode !== "floor" && (
            <polyline points={poly(floor.filter(([t]) => t >= now))} fill="none" stroke="#e05d5d" strokeWidth={1.4} strokeDasharray={d.floorOverride?.length ? undefined : "5 3"} />
          )}
          {floor.length > 0 && mode !== "floor" && (
            <polygon points={`${poly(floor.filter(([t]) => t >= now))} ${x(Math.min(t1, floor[floor.length - 1][0]))},${y(0)} ${x(Math.max(now, floor[0][0]))},${y(0)}`} fill="rgba(224,93,93,0.07)" />
          )}

          {/* terrain floor for a manual line (draft preview, or the active manual plan's forecast) */}
          {terrainLine.length > 1 && (
            <polyline points={poly(terrainLine.filter(([t]) => t >= now - H))} fill="none" stroke="#c8915a" strokeWidth={1.4} strokeDasharray="2 3" pointerEvents="none" />
          )}

          {/* airspace the path passes over: its altitude limits during the overflight */}
          {hits.map((h) => {
            const c = areaColor(h.area);
            const xa = x(h.t0);
            const xb = Math.max(xa + 2, x(h.t1 + 300_000));
            return (
              <g key={`${h.area.id}-${h.t0}`} pointerEvents="none">
                <rect x={xa} y={y(h.area.hi)} width={xb - xa} height={Math.max(1, y(h.area.lo) - y(h.area.hi))} fill={c} fillOpacity={h.conflict ? 0.22 : 0.1} stroke={c} strokeWidth={h.conflict ? 1.4 : 0.6} strokeDasharray={h.conflict ? undefined : "3 2"} />
                {xb - xa > 26 && <text x={xa + 3} y={Math.max(MT + 9, y(h.area.hi) + 10)} fill={c} fontSize={9}>{h.area.kind === "TFR" ? (h.area.sub === "VIP" ? "VIP TFR" : "TFR") : h.area.name}</text>}
              </g>
            );
          })}

          {/* suggestions */}
          {p.showSpaghetti &&
            suggestions.map((s) => (
              <polyline
                key={s.id}
                points={poly(s.profile.filter(([t]) => t <= t1 + 12 * H))}
                fill="none"
                stroke={s.id === p.selectedSuggestion ? "#7dff9a" : "rgba(95,211,122,0.35)"}
                strokeWidth={s.id === p.selectedSuggestion ? 2.4 : 1}
                style={{ cursor: "pointer" }}
                onClick={(e) => {
                  e.stopPropagation();
                  p.setSelectedSuggestion(s.id === p.selectedSuggestion ? null : s.id);
                }}
              />
            ))}

          {/* forecast + active plan + flown */}
          {forecast.length > 1 && <polyline points={poly(forecast)} fill="none" stroke="#e8eef3" strokeWidth={1.2} strokeDasharray="4 3" opacity={0.85} />}
          {activePlan.length > 0 && mode !== "plan" && (
            <polyline points={poly(clipAt(activePlan.length === 1 ? [activePlan[0], [t1, activePlan[0][1]]] : activePlan, Math.min(activeResume ?? t1, activeTerm ?? t1)))} fill="none" stroke="#7fc8ff" strokeWidth={1} opacity={0.7} />
          )}
          {flown.length > 1 && <polyline points={poly(flown)} fill="none" stroke="#e9d23b" strokeWidth={2} />}
          {mode === "plan" && livePath && livePath.length > 1 && (
            <polyline points={poly(livePath.map((q) => [q[0], q[3]] as AltPoint))} fill="none" stroke="#ff7ad9" strokeWidth={1.8} strokeDasharray="6 3" opacity={liveBusy ? 0.45 : 1} pointerEvents="none" />
          )}

          {/* scrub time + hover crosshair */}
          {scrubT != null && scrubT >= t0 && scrubT <= t1 && (
            <g pointerEvents="none">
              <line x1={x(scrubT)} x2={x(scrubT)} y1={MT} y2={HGT - MB} stroke="#e9a23b" strokeWidth={1.5} />
              <text x={x(scrubT) + 3} y={HGT - MB - 4} fill="#e9a23b" fontSize={9}>T+{Math.round((scrubT - now) / H)}h</text>
            </g>
          )}
          {hover && (
            <g pointerEvents="none">
              <line x1={ML} x2={W - MR} y1={y(hover.z)} y2={y(hover.z)} stroke="#9fb0bf" strokeWidth={0.7} strokeDasharray="2 3" />
              <line x1={x(hover.t)} x2={x(hover.t)} y1={MT} y2={HGT - MB} stroke="#9fb0bf" strokeWidth={0.5} strokeDasharray="2 3" />
              <text x={ML + 4} y={y(hover.z) - 3} fill="#c8d3dc" fontSize={9}>{fmtAlt(hover.z, units)}</text>
            </g>
          )}

          {/* editor */}
          {active && active.length > 0 && (
            <>
              <polyline
                points={poly(mode === "plan" ? clipAt([...active, [t1, active[active.length - 1][1]]], Math.min(resumeAt || t1, terminateAt || t1)) : active.length === 1 ? [active[0], [t1, active[0][1]]] : [...active, [t1, active[active.length - 1][1]]])}
                fill="none"
                stroke={mode === "floor" ? "#e05d5d" : "#5fd37a"}
                strokeWidth={2}
              />
              {active.map(([t, z], i) => (
                <circle
                  key={`${i}-${t}`}
                  cx={x(t)}
                  cy={y(z)}
                  r={drag === i ? 7 : 5}
                  fill={mode === "floor" ? "#e05d5d" : "#5fd37a"}
                  stroke="#0a131c"
                  strokeWidth={1.5}
                  style={{ cursor: "grab" }}
                  onPointerDown={(e) => {
                    (e.target as Element).setPointerCapture?.(e.pointerId);
                    setDrag(i);
                  }}
                  onDoubleClick={() => active.length > 1 && i > 0 && setActive(active.filter((_, k) => k !== i))}
                >
                  <title>
                    {new Date(t).toISOString().slice(5, 16).replace("T", " ")}Z · {fmtAlt(z, units)}
                  </title>
                </circle>
              ))}
            </>
          )}
          {/* Where the plan ends and autonomy resumes: draggable while editing, shown on the active plan. */}
          {(() => {
            const rt = mode === "plan" ? resumeAt || null : mode === "view" ? activeResume : null;
            if (rt == null || rt < t0 || (mode === "view" && rt > t1)) return null;
            const past = rt > t1;
            const rx = x(Math.min(rt, t1));
            const edit = mode === "plan";
            return (
              <g>
                <line x1={rx} x2={rx} y1={MT} y2={HGT - MB} stroke="#5fd37a" strokeWidth={edit ? 1.6 : 1.2} strokeDasharray="5 3" pointerEvents="none" />
                <g
                  style={{ cursor: edit ? "ew-resize" : "default" }}
                  onPointerDown={(e) => {
                    if (!edit) return;
                    e.stopPropagation();
                    (e.target as Element).setPointerCapture?.(e.pointerId);
                    setDragResume(true);
                  }}
                >
                  <rect x={rx - (past ? 62 : 31)} y={MT} width={62} height={15} rx={2} fill={dragResume ? "#5fd37a" : "#0a131c"} stroke="#5fd37a" strokeWidth={1} />
                  <text x={rx - (past ? 31 : 0)} y={MT + 11} fill={dragResume ? "#0a131c" : "#5fd37a"} fontSize={9} textAnchor="middle" pointerEvents="none">
                    {past ? "AUTO ▸" : "▸ AUTO"}
                  </text>
                  <title>
                    {`Autonomy resumes ${new Date(rt).toISOString().slice(5, 16).replace("T", " ")}Z (T+${((rt - now) / H).toFixed(1)}h)${edit ? " · drag to move" : ""}`}
                  </title>
                </g>
              </g>
            );
          })()}
          {/* Planned termination: draggable while editing, shown when uplinked. */}
          {(() => {
            const rt = mode === "plan" ? terminateAt || null : mode === "view" ? activeTerm : null;
            if (rt == null || rt < t0 || rt > t1) return null;
            const rx = x(rt);
            const edit = mode === "plan";
            const RED = "#ff5a5a";
            return (
              <g>
                <line x1={rx} x2={rx} y1={MT} y2={HGT - MB} stroke={RED} strokeWidth={edit ? 1.6 : 1.2} strokeDasharray="5 3" pointerEvents="none" />
                <g
                  style={{ cursor: edit ? "ew-resize" : "default" }}
                  onPointerDown={(e) => {
                    if (!edit) return;
                    e.stopPropagation();
                    (e.target as Element).setPointerCapture?.(e.pointerId);
                    setDragTerm(true);
                  }}
                >
                  <rect x={rx - 31} y={MT + 18} width={62} height={15} rx={2} fill={dragTerm ? RED : "#0a131c"} stroke={RED} strokeWidth={1} />
                  <text x={rx} y={MT + 29} fill={dragTerm ? "#0a131c" : RED} fontSize={9} textAnchor="middle" pointerEvents="none">
                    ✕ TERMINATE
                  </text>
                  <title>
                    {`Terminates ${new Date(rt).toISOString().slice(5, 16).replace("T", " ")}Z (T+${((rt - now) / H).toFixed(1)}h): all gas vented${edit ? " · drag to move" : ""}`}
                  </title>
                </g>
              </g>
            );
          })()}
        </svg>
      </div>
      <WindPanel
        winds={windSrc}
        t={hover?.t ?? scrubT ?? now}
        z={hover?.z ?? interpAt(windAlt, hover?.t ?? scrubT ?? now)}
        what={showLive ? "preview" : "forecast"}
        hovering={!!hover}
        now={now}
        units={units}
        HGT={HGT}
        y={y}
        MT={MT}
        MB={MB}
      />
      </div>

      <div className="scrub">
        <button className="btn" onClick={() => {
          if (!playing && (scrubT == null || scrubT >= t1 - H)) setScrubT(now);
          setPlaying(!playing);
        }}>{playing ? "❚❚" : "▶"}</button>
        <input
          type="range"
          min={sMin}
          max={sMax}
          step={60_000}
          value={Math.max(sMin, Math.min(sMax, scrubT ?? now))}
          onChange={(e) => {
            setPlaying(false);
            setScrubT(Math.max(now, Number(e.target.value)));
          }}
        />
        {/* Fixed-width slots: text changing while scrubbing (time, model/valid time) must not resize the slider. */}
        <span className="k scrub-time" style={{ textTransform: "none" }}>
          {scrubT != null ? `T+${((scrubT - now) / H).toFixed(1)}h · ${new Date(scrubT).toISOString().slice(5, 16).replace("T", " ")}Z` : "scrub to see positions on the map"}
        </span>
        <button className="btn ghost" style={{ visibility: scrubT != null ? "visible" : "hidden" }} onClick={() => { setPlaying(false); setScrubT(null); }}>clear</button>
        {(p.modelPrecip || p.modelCloud) && (
          <span className="k scrub-info" style={{ textTransform: "none", color: "#9fd3a9" }} title={p.precipInfo ?? undefined}>{p.precipInfo ?? ""}</span>
        )}
      </div>

      <div className="planner-foot">
        <span><i style={{ background: "#e9d23b" }} /> flown</span>
        <span><i style={{ background: "#e8eef3" }} /> forecast (HRRR→ECMWF·GFS·ICON)</span>
        <span><i style={{ background: "#7fc8ff" }} /> active plan</span>
        <span><i style={{ background: "#ff5a5a" }} /> ✕ TERMINATE: all gas vented</span>
        <span><i style={{ background: "#5fd37a" }} /> ▸ AUTO: plan ends, autonomy resumes{mode === "plan" ? (resumeAt ? " (drag it)" : " (+ AUTO RESUME to plot)") : ""}</span>
        <span><i style={{ background: "#e05d5d" }} /> safe floor {d.floorOverride?.length ? "(operator)" : "(auto)"}</span>
        <span><i style={{ background: "#03070f", height: 8, border: "1px solid #22344a" }} /> local night</span>
        {mode === "plan" && <span><i style={{ background: "#ff7ad9" }} /> preview with this draft</span>}
        {terrainLine.length > 1 && <span><i style={{ background: "#c8915a" }} /> terrain floor (ground ahead + {fmtAlt(1500, units)})</span>}
        {p.showAirspace && <span><i style={{ background: "#b07cff" }} /> restricted · <i style={{ background: "#ff3b3b" }} /> VIP TFR · <i style={{ background: "#ff9f43" }} /> other TFR</span>}
        {conflicts.length > 0 && (
          <span style={{ color: "#ff6b6b" }}>
            ⚠ {mode === "plan" && livePath ? "preview" : "forecast"} enters {conflicts.slice(0, 3).map((h) => `${h.area.kind === "TFR" ? `${h.area.sub ?? "TFR"} TFR` : h.area.name} at ${new Date(h.firstConflict!).toISOString().slice(11, 16)}Z`).join(", ")}{conflicts.length > 3 ? ` +${conflicts.length - 3}` : ""}
          </span>
        )}
        {p.showSpaghetti && <span><i style={{ background: "#5fd37a" }} /> suggestions · click one</span>}
        {mode !== "view" && <span className="k" style={{ textTransform: "none" }}>drag points · click to add · double-click to delete · {altUnit(units)} shown on axis</span>}
        {sel && mode === "view" && (
          <span style={{ color: "#7dff9a" }}>
            cruise {fmtAlt(sel.cruise, units)} · {sel.kind === "fixed" ? "fixed altitude" : `${sel.soundings} sounding${sel.soundings === 1 ? "" : "s"} in ${horizonH} h`}
          </span>
        )}
        {msg && <span className={msg.ok ? "ok" : "err"} style={{ margin: 0 }}>{msg.text}</span>}
      </div>
    </div>
  );
}

function interpAt(s: AltPoint[], t: number) {
  if (!s.length) return 0;
  if (t <= s[0][0]) return s[0][1];
  for (let i = 1; i < s.length; i++) {
    if (t <= s[i][0]) {
      const [a, za] = s[i - 1];
      const [b, zb] = s[i];
      return za + ((t - a) / Math.max(1, b - a)) * (zb - za);
    }
  }
  return s[s.length - 1][1];
}

/**
 * Forecast (HRRR→ECMWF·GFS·ICON) wind profile at the forecast position for time t, on the planner's altitude axis: speed (blue),
 * direction (amber, 0–360° across the panel), a line at the hovered altitude and a compass arrow showing
 * where the wind would carry the balloon there.
 */
function WindPanel(p: {
  winds: WindProfile[];
  what?: "forecast" | "preview";
  t: number;
  z: number;
  hovering: boolean;
  now: number;
  units: Units;
  HGT: number;
  y: (z: number) => number;
  MT: number;
  MB: number;
}) {
  const PW = 240;
  const { winds, t, z, units, HGT, y } = p;
  let prof: WindProfile | null = null;
  for (const w of winds) if (!prof || Math.abs(w.t - t) < Math.abs(prof.t - t)) prof = w;
  if (!prof || Math.abs(prof.t - t) > 2 * H) {
    return (
      <div style={{ width: PW, borderLeft: "1px solid var(--line2)", padding: 8 }} className="k wind-side">
        Wind profile appears once the forecast has winds.
      </div>
    );
  }
  const levels = prof.u.map((u, i) => ({ z: i * WIND_DZ, spd: Math.hypot(u, prof!.v[i]), dir: windDir(u, prof!.v[i]) }));
  const maxSpd = Math.max(30, ...levels.map((l) => l.spd));
  const X0 = 8;
  const X1 = PW - 8;
  const xs = (v: number) => X0 + (v / maxSpd) * (X1 - X0);
  const xd = (d: number) => X0 + (d / 360) * (X1 - X0);
  const zc = Math.max(0, Math.min(WIND_TOP, z));
  const i0 = Math.min(levels.length - 2, Math.floor(zc / WIND_DZ));
  const f = zc / WIND_DZ - i0;
  const u = prof.u[i0] + f * (prof.u[i0 + 1] - prof.u[i0]);
  const v = prof.v[i0] + f * (prof.v[i0 + 1] - prof.v[i0]);
  const spd = Math.hypot(u, v);
  const from = windDir(u, v);
  const to = (from + 180) % 360;
  const rad = (to * Math.PI) / 180;
  const C = 34;
  const L = 24 * Math.min(1, 0.35 + spd / maxSpd);
  // Direction trace: break the line where it wraps across 0/360.
  const dirSegs: string[][] = [[]];
  levels.forEach((l, i) => {
    if (i && Math.abs(l.dir - levels[i - 1].dir) > 180) dirSegs.push([]);
    dirSegs[dirSegs.length - 1].push(`${xd(l.dir).toFixed(1)},${y(l.z).toFixed(1)}`);
  });
  return (
    <svg className="wind-side" width={PW} height={HGT} style={{ display: "block", borderLeft: "1px solid var(--line2)", background: "#081018", flex: "none" }}>
      {[0, 90, 180, 270, 360].map((d) => (
        <line key={d} x1={xd(d)} x2={xd(d)} y1={p.MT} y2={HGT - p.MB} stroke="#132131" />
      ))}
      {dirSegs.map((pts, i) => pts.length > 1 && <polyline key={i} points={pts.join(" ")} fill="none" stroke="#e9a23b" strokeWidth={1} opacity={0.75} />)}
      <polyline points={levels.map((l) => `${xs(l.spd).toFixed(1)},${y(l.z).toFixed(1)}`).join(" ")} fill="none" stroke="#5a7bff" strokeWidth={1.6} />
      <line x1={0} x2={PW} y1={y(zc)} y2={y(zc)} stroke="#e8eef3" strokeWidth={1} />
      <circle cx={PW - C - 6} cy={C + 6} r={C} fill="#0a131c" stroke="#e8eef3" strokeWidth={1.2} />
      <text x={PW - C - 6} y={14} fill="#7d8fa1" fontSize={8} textAnchor="middle">N</text>
      <line
        x1={PW - C - 6 - Math.sin(rad) * L}
        y1={C + 6 + Math.cos(rad) * L}
        x2={PW - C - 6 + Math.sin(rad) * L}
        y2={C + 6 - Math.cos(rad) * L}
        stroke="#e8eef3"
        strokeWidth={1.6}
        markerEnd="url(#wp-arrow)"
      />
      <defs>
        <marker id="wp-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0,0 L10,5 L0,10 z" fill="#e8eef3" />
        </marker>
      </defs>
      <g fontSize={10} fill="#e8eef3">
        <text x={8} y={y(zc) < 80 ? y(zc) + 14 : y(zc) - 44}>{fmtAlt(zc, units)}</text>
        <text x={8} y={y(zc) < 80 ? y(zc) + 27 : y(zc) - 31}>{fmtSpeed(spd, units)} from {String(from).padStart(3, "0")}°</text>
        <text x={8} y={y(zc) < 80 ? y(zc) + 40 : y(zc) - 18} fill="#9fb0bf">
          toward {String(to).padStart(3, "0")}° · T+{((prof.t - p.now) / H).toFixed(0)}h
          {p.what === "preview" && <tspan fill="#ff7ad9"> · preview</tspan>}
        </text>
      </g>
      <text x={PW / 2} y={HGT - 20} fill={p.what === "preview" ? "#ff7ad9" : "#9fb0bf"} fontSize={8} textAnchor="middle" opacity={0.85}>{p.what === "preview" ? "along preview with this draft" : "along forecast"} · {prof.lat.toFixed(1)}, {prof.lon.toFixed(1)}</text>
      <text x={X0} y={HGT - 8} fill="#5a7bff" fontSize={8}>speed 0–{fmtSpeed(maxSpd, units)}</text>
      <text x={X1} y={HGT - 8} fill="#e9a23b" fontSize={8} textAnchor="end">dir 0–360°</text>
    </svg>
  );
}
