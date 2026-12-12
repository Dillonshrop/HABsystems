import { standardAtmosphere, envAt, type EnvColumn } from "./atmosphere";
import {
  applyCommand,
  resumeIfDue,
  planResumeAt,
  terminateIfDue,
  DEFAULT_PARAMS,
  RADIOSONDE_NECK_LIFT,
  RADIOSONDE_PARAMS,
  RADIOSONDE_100_PARAMS,
  KAYMONT_100_NECK_LIFT,
  derived,
  initialState,
  planAlt,
  step,
  type BalloonParams,
  type BalloonState,
  type Command,
  type StepWx,
} from "./balloon";
import { autoPlan, AUTO_BAND, bandFloor, clampCruise, seriesAt, soundingsPerDay, STRAT_BALLAST, STRAT_BAND, STRAT_PARAMS, type Series } from "./autonomy";
import { GAS, R_EARTH } from "./constants";
import { solarElevation } from "./solar";
import { FRESH_PACKET_MS, landingOf, presumedLanding } from "./landing";
import { landingGuidance, zoneRadius, type WindSource } from "./guidance";
import { overflyGuidance, parsePois } from "./overfly";
import {
  getStore,
  FRAME_STATUS,
  type Frame,
  WIND_DZ,
  WIND_TOP,
  type WindProfile,
  type AltPoint,
  type BalloonRecord,
  type CommandRecord,
  type Packet,
  type PathPoint,
  type Prediction,
  type SoundingSample,
  type Suggestion,
  type TrackPoint,
} from "../store";
import { WindField, sharedField } from "../wind/field";
import { ALL_MODELS, PRED_RUN_MODEL, PREDICTION_MODEL } from "../wind/models";
import { fetchModelRuns, fetchNodes } from "../wind/openmeteo";
import { groundAt, groundMaxNear, prefetchTiles } from "../terrain/tiles";
import { safeFloor, wxAt, type Wx } from "../wx/hazards";
import { dbzToRate, radarDbz } from "../wx/radar";

/** Free lift (fraction of balloon + payload) for a given neck lift in kg (Kaymont 600 + RS41 by default). */
export const sondeFreeLift = (neckKg: number, params: BalloonParams = RADIOSONDE_PARAMS) =>
  (neckKg - params.payloadMass) / (params.envelopeMass + params.payloadMass);
/** Default: 810 g neck lift. */
export const RADIOSONDE_FREE_LIFT = sondeFreeLift(RADIOSONDE_NECK_LIFT);
const MIN = 60_000;
const H = 3600_000;
const DT = 1; // s, truth integration step
const MAX_CATCHUP_MS = 6 * H;
/** Radiosondes are simulated this far ahead of the clock, so 1 s frames are always on hand to reveal. */
export const RADIOSONDE_LEAD = 2 * MIN;
export const DEFAULT_HORIZON_H = 72;
const LANDED_RETENTION_MS = 10 * 86400_000;
const SUGGEST_ALTS = [9000, 10000, 11000, 12000, 13000, 14000, 15000, 16000, 17000, 18000, 19000, 20000, 21000, 22000];
const SUGGEST_EVERY_MS = 15 * MIN;

const SOLAR_PEAK_W = 15;
/** Battery fitted to balloons launched from now on (Wh): several nights at the full link rate (balloons
 * launched before keep their 50 Wh pack). */
export const LAUNCH_BATTERY_WH = 200;
/** Below this battery level (%) the balloon starts talking less often; above it, every minute. */
export const LINK_SAVE_PCT = 20;
// Load: avionics + heaters (always on), and the satcom radio, the big consumer: each pass wakes the modem,
// acquires the satellite and transmits, so its average draw scales with how often the balloon talks.
// Every minute 2.2 W in all; every 5 min 0.92 W; every 10 min 0.76 W; hourly 0.63 W (3.5x less).
const BASE_W = 0.6;
const RADIO_W = 1.6; // average at one pass a minute
/** Average load (W) aloft when talking every linkMin minutes. */
export const loadW = (linkMin: number) => BASE_W + RADIO_W / Math.max(1, linkMin);

// Satcom link discipline: the balloon talks every minute down to LINK_SAVE_PCT of battery; below that it
// stretches the interval as the battery runs down, more so when sunrise (panels out-producing the load) is far off.
const LINK_LEVELS = [1, 2, 5, 10, 20, 30, 60]; // minutes between passes

/** Hours until the panels out-produce the load (at the current position and altitude); null if not within 36 h. */
export function hoursToSun(s: BalloonState) {
  for (let h = 0; h <= 36; h += 0.25) {
    const t = s.t + h * H;
    if (solarPower({ ...s, t }) > BASE_W + RADIO_W) return h;
  }
  return null;
}

/** Minutes between satcom passes for this battery level and time to sunrise. */
export function linkInterval(batteryWh: number, capacityWh: number, sunInH: number | null) {
  const pct = (100 * batteryWh) / capacityWh;
  if (pct >= LINK_SAVE_PCT) return LINK_LEVELS[0];
  let level = pct >= 15 ? 1 : pct >= 10 ? 2 : pct >= 6 ? 3 : pct >= 3 ? 4 : 5;
  if (sunInH !== 0) {
    // Until the sun is back: the fastest rate whose load the battery carries there with 30 % to spare.
    const hours = sunInH ?? 36;
    while (level < LINK_LEVELS.length - 1 && batteryWh < 1.3 * hours * loadW(LINK_LEVELS[level])) level++;
  }
  return LINK_LEVELS[Math.min(LINK_LEVELS.length - 1, level)];
}

// ---------------------------------------------------------------- terrain

// Ground height from the AWS terrain tiles (lib/terrain/tiles). `fallback` is used where a tile couldn't
// be fetched (e.g. keep the last known ground).
async function terrain(lat: number, lon: number, fallback = 0) {
  const z = (await groundAt([{ lat, lon }]))[0];
  return Number.isNaN(z) ? fallback : z;
}
async function terrainMany(pts: { lat: number; lon: number }[]) {
  return (await groundAt(pts)).map((z) => (Number.isNaN(z) ? 0 : z));
}
/** Highest ground within ±0.1° of each point; NaN → the last known terrain floor is kept by callers. */
async function terrainMaxNear(pts: { lat: number; lon: number }[]) {
  return groundMaxNear(pts, 0.1);
}

// Terrain avoidance: the floor is the highest ground under the track for the next 90 minutes (projected on
// the current wind) plus clearance, so the balloon starts climbing before the mountains, not over them.
// Each sample takes the highest ground within ±0.1° (~11 km), so a peak beside the track isn't missed.
export const TERRAIN_CLEAR = 1500;
const LOOK_AHEAD_MIN = [0, 10, 20, 30, 45, 60, 75, 90];
const TERRAIN_LOW = 12000; // above this no terrain on Earth (+ clearance) matters; skip the live lookups
const wrap = (lat: number, lon: number) => ({ lat: Math.max(-85, Math.min(85, lat)), lon: ((((lon + 180) % 360) + 360) % 360) - 180 });

/** Highest ground under the next 90 min of drift on wind (u, v); NaN if the terrain couldn't be read. */
async function terrainAhead(lat: number, lon: number, u: number, v: number) {
  const z = await terrainMaxNear(LOOK_AHEAD_MIN.map((m) => wrap(...advect(lat, lon, u, v, m * 60))));
  return z.some(Number.isNaN) ? NaN : Math.max(0, ...z);
}

/** Terrain floor for the balloon now: the forecast's look-ahead series, and live look-ahead when low. */
async function updateTerrainFloor(rec: BalloonRecord, s: BalloonState, col: EnvColumn | null) {
  if (rec.params.latex || s.status === "landed") return;
  let f = Math.max(s.ground + TERRAIN_CLEAR, seriesAt(rec.prediction?.terrain, s.t, 0));
  if (s.alt < TERRAIN_LOW) {
    const e = envAt(col, s.alt);
    const ahead = await terrainAhead(s.lat, s.lon, e.u, e.v);
    // Terrain unreadable just now: keep the floor from the last good look-ahead rather than dropping it.
    f = Math.max(f, Number.isNaN(ahead) ? (s.terrainFloor ?? 0) : ahead + TERRAIN_CLEAR);
  }
  s.terrainFloor = Math.round(f / 100) * 100;
}

/**
 * Terrain floor along a path: ground sampled every ~10 min (with ±0.1° around each point), then for
 * each hour the highest ground over [t − 15 min, t + 90 min], plus clearance.
 */
async function terrainAlong(path: PathPoint[]): Promise<{ hourly: AltPoint[]; ground: number[]; at: (t: number) => number }> {
  if (!path.length) return { hourly: [], ground: [], at: () => 0 };
  const samples: PathPoint[] = [];
  for (const p of path) if (!samples.length || p[0] - samples[samples.length - 1][0] >= 10 * MIN) samples.push(p);
  if (samples[samples.length - 1] !== path[path.length - 1]) samples.push(path[path.length - 1]);
  const ground = (await terrainMaxNear(samples.map((p) => wrap(p[1], p[2])))).map((z) => (Number.isNaN(z) ? 0 : z));
  const at = (t: number) => {
    let m = 0;
    samples.forEach((p, i) => {
      if (p[0] >= t - 15 * MIN && p[0] <= t + 90 * MIN) m = Math.max(m, ground[i]);
    });
    return m;
  };
  const hourly: AltPoint[] = [];
  for (let t = path[0][0]; t <= path[path.length - 1][0]; t += H) hourly.push([t, Math.round((at(t) + TERRAIN_CLEAR) / 100) * 100]);
  return { hourly, ground, at };
}

// ---------------------------------------------------------------- packets, power, soundings

function modeOf(s: BalloonState): NonNullable<Packet["mode"]> {
  if (s.status === "landed") return "landed";
  if (s.status === "terminated") return "terminated";
  if (s.landing && (s.landing.phase === "approach" || s.landing.phase === "descent")) return "landing";
  // Overfly steering is reported as whatever it is standing in for (the operator's plan or autonomy).
  const plan = s.overfly && s.overfly.phase !== "done" ? s.overfly.plan0 : s.plan;
  if (s.overfly && s.overfly.phase !== "done" && !plan) return "auto";
  if (plan?.source === "auto") return "auto";
  if (plan?.source === "suggested") return "suggested";
  if (plan) return plan.aggressive ? "maneuver" : plan.points.length === 1 ? "hold" : "plan";
  return s.auto?.enabled ? "auto" : "free";
}

function makePacket(rec: BalloonRecord, col: EnvColumn | null, models: string[], wx: Wx | null): Packet {
  const s = rec.state;
  const d = derived(s, rec.params, col);
  const next = s.plan?.source === "auto" ? (s.plan.dips ?? []).find((x) => x.synoptic >= s.t)?.synoptic ?? null : null;
  return {
    t: s.t,
    lat: s.lat,
    lon: s.lon,
    alt: s.alt,
    ground: Math.round(s.ground),
    vz: s.vz,
    status: s.status,
    P: d.P,
    T: d.T,
    windU: d.u,
    windV: d.v,
    volume: d.volume,
    fill: d.fill,
    freeLift: d.freeLift,
    ballast: s.ballast,
    ballastDropped: s.ballastDropped,
    ballastPct: ballastPct(s),
    ballastQueue: s.ballastQueue,
    gasMass: s.gasMass,
    gasT: s.gasT,
    batteryPct: (100 * rec.power.batteryWh) / rec.power.capacityWh,
    solarW: solarPower(s),
    loadW: s.status === "landed" ? 0.3 : loadW(rec.power.linkMin ?? 1),
    sunElev: d.sunElev,
    models,
    hold: s.plan && s.plan.points.length === 1 ? { target: s.plan.points[0][1], band: s.plan.band } : null,
    ventRemaining: s.ventRemaining,
    superpressure: Math.round(d.superpressure),
    ice: +(s.ice ?? 0).toFixed(3),
    water: +(s.water ?? 0).toFixed(3),
    precip: wx ? +wx.precip.toFixed(2) : 0,
    precipSurface: wx ? +wx.precipSurface.toFixed(2) : 0,
    radarDbz: wx?.radarDbz ?? null,
    inCloud: wx?.inCloud ?? false,
    icing: wx?.icing ?? 0,
    cloudTop: wx ? Math.round(wx.cloudTop) : 0,
    rh: wx && Number.isFinite(wx.rh) ? Math.round(wx.rh) : undefined,
    floor: Math.round(s.floor ?? s.ground + 1500),
    mode: modeOf(s),
    nextSounding: next,
    linkMin: rec.power.linkMin ?? 1,
    nextPass: rec.power.nextPass,
    sunInH: hoursToSun(s),
  };
}

function ballastPct(s: BalloonState) {
  return s.ballast + s.ballastDropped > 0 ? (100 * s.ballast) / (s.ballast + s.ballastDropped) : 0;
}

function solarPower(s: Pick<BalloonState, "status" | "lat" | "lon" | "t" | "alt">) {
  if (s.status === "landed") return 0;
  const sin = Math.sin(solarElevation(s.lat, s.lon, s.t));
  const clear = Math.min(1, Math.max(0.3, s.alt / 10000)); // clouds below ~10 km
  return Math.max(0, SOLAR_PEAK_W * sin * clear);
}

function updatePower(rec: BalloonRecord, seconds: number) {
  const load = rec.state.status === "landed" ? 0.3 : loadW(rec.power.linkMin ?? 1);
  const net = solarPower(rec.state) - load;
  rec.power.batteryWh = Math.min(rec.power.capacityWh, Math.max(0, rec.power.batteryWh + (net * seconds) / 3600));
}

const SOUNDING_DZ = 50; // m between samples while climbing or descending
const SOUNDING_DZ_OLD = 150; // older soundings are thinned to this (keeps the record small)

/**
 * Fine vertical structure a radiosonde resolves but model levels don't: thin warm/cool and moist/dry
 * layers (a few tenths of a kelvin, a few % RH) at 100 m – 2 km scales, fixed for each sounding.
 */
function microstructure(z: number, seed: number): [number, number] {
  let dT = 0;
  let dR = 0;
  for (let k = 0; k < 5; k++) {
    const lam = 110 * 1.9 ** k;
    const r = Math.sin(seed * 12.9898 + k * 78.233) * 43758.5453;
    const ph = (r - Math.floor(r)) * 2 * Math.PI;
    dT += (Math.sin((2 * Math.PI * z) / lam + ph) * 0.22) / Math.sqrt(k + 1);
    dR += (Math.sin((2 * Math.PI * z) / (lam * 1.3) + 1.7 * ph) * 2.6) / Math.sqrt(k + 1);
  }
  return [dT, dR];
}

const sample = (z: number, e: ReturnType<typeof envAt>, seed?: number): SoundingSample => {
  const [dT, dR] = seed == null ? [0, 0] : microstructure(z, seed);
  return [
    Math.round(z),
    +(e.T + dT).toFixed(2),
    +e.u.toFixed(2),
    +e.v.toFixed(2),
    Math.round(e.P),
    Number.isFinite(e.rh) ? Math.round(Math.max(1, Math.min(100, e.rh * (1 + dR / 50) + dR + (Math.random() - 0.5) * 2))) : undefined,
  ];
};

function thin(samples: SoundingSample[], dz: number) {
  const out: SoundingSample[] = [];
  for (const x of samples) if (!out.length || Math.abs(x[0] - out[out.length - 1][0]) >= dz) out.push(x);
  if (samples.length && out[out.length - 1] !== samples[samples.length - 1]) out.push(samples[samples.length - 1]);
  return out;
}

/** Profiles measured on every climb or descent (sounding dips, launch ascent, night sag), every 50 m. */
function recordSounding(rec: BalloonRecord, col: EnvColumn | null, t: number) {
  const s = rec.state;
  const kind = s.vz > 0.2 ? "ascent" : s.vz < -0.2 ? "descent" : null;
  if (!kind || s.status === "landed") return;
  let cur = rec.soundings[rec.soundings.length - 1];
  const fresh = !cur || cur.kind !== kind || t - (cur.end ?? cur.start) > 30 * MIN;
  if (!fresh) {
    const last = cur.samples[cur.samples.length - 1];
    cur.end = t;
    if (last && Math.abs(last[0] - s.alt) < SOUNDING_DZ) return;
  } else {
    cur = { kind, start: t, end: t, lat: +s.lat.toFixed(3), lon: +s.lon.toFixed(3), samples: [] };
    rec.soundings.push(cur);
    // Keep the last few profiles that spanned at least 1.5 km (plus the one in progress); thin older ones.
    const deep = (x: typeof cur) => x.samples.length > 1 && Math.abs(x.samples[x.samples.length - 1][0] - x.samples[0][0]) > 1500;
    rec.soundings = rec.soundings.filter((x, i, a) => i === a.length - 1 || deep(x)).slice(-6);
    rec.soundings.forEach((x, i, a) => {
      if (i < a.length - 2) x.samples = thin(x.samples, SOUNDING_DZ_OLD);
    });
  }
  if (cur.samples.length >= 3000) return;
  cur.samples.push(sample(s.alt, envAt(col, s.alt), cur.start / MIN));
  // GFS below the lowest measured point, so the parcel can be lifted from the surface.
  const lowest = Math.min(...cur.samples.map((x) => x[0]));
  if (col && (!cur.fill || s.alt <= lowest)) {
    cur.fill = col.z.filter((z) => z < lowest - 50).map((z) => sample(z, envAt(col, z)));
  }
}

// ---------------------------------------------------------------- autonomy

function floorFor(rec: BalloonRecord, t: number) {
  const fallback = rec.state.ground + 1500;
  const band = rec.state.auto?.band;
  if (rec.floorOverride?.length) return bandFloor(seriesAt(rec.floorOverride, t, fallback), band);
  return bandFloor(seriesAt(rec.prediction?.floor, t, fallback), band);
}

function isFull(s: BalloonState, p: BalloonParams, col: EnvColumn | null) {
  const P = envAt(col, s.alt).P;
  return (s.gasMass * GAS[p.gas].R * s.gasT) / P >= p.vMax * 0.99;
}

/**
 * Autonomous flight: cruise at the balloon's natural ceiling (full envelope — stable and free), which
 * rises as ballast is used, and dip for soundings at 00Z/12Z above the safe floor. The plan is rebuilt
 * each minute so it tracks the floor forecast; dips already under way are kept.
 */
function runAutonomy(rec: BalloonRecord, s: BalloonState, col: EnvColumn | null, horizonEnd: number) {
  const a = s.auto;
  if (!a?.enabled || s.status === "terminated" || s.status === "landed") return;
  const full = isFull(s, rec.params, col);
  if (a.cruise == null) {
    if (s.status !== "float" || s.t - rec.launchedAt < 30 * MIN) return;
    a.cruise = clampCruise(Math.round(s.alt / 100) * 100, a.band);
  }
  const inDip = s.plan?.source === "auto" && (s.plan.dips ?? []).some((d) => d.start <= s.t && d.end >= s.t);
  if (full && !inDip && Math.abs(s.vz) < 0.3) a.cruise = clampCruise(Math.round(s.alt / 100) * 100, a.band);
  const ap = autoPlan({
    from: s.t,
    to: horizonEnd,
    cruise: a.cruise,
    lon: s.lon,
    perDay: soundingsPerDay(a, ballastPct(s)),
    floorAt: (t) => floorFor(rec, t),
    band: a.band,
    keep: s.plan?.source === "auto" ? s.plan.dips : undefined,
  });
  s.plan = { points: ap.points, dips: ap.dips, band: AUTO_BAND, aggressive: false, source: "auto" };
}

// ---------------------------------------------------------------- landing-zone guidance

/** Forecast winds and terrain for landing guidance, from the shared field and the terrain tiles. */
function landingWinds(field: WindField): WindSource {
  const model = PREDICTION_MODEL.id;
  const opts = { model };
  return {
    ensure: (pts, t) => field.ensure(pts.flatMap((p) => field.keysFor("pred", p.lat, p.lon)), t, opts),
    column: (lat, lon, t) => field.column("pred", lat, lon, t, model),
    ground: async (pts) => (await groundAt(pts)).map((z) => (Number.isFinite(z) ? z : NaN)),
  };
}

function stepWx(w: Wx): StepWx {
  return { precip: w.precip, phase: w.phase, lwc: w.lwc, rh: w.rh, inCloud: w.inCloud };
}

// ---------------------------------------------------------------- truth simulation

function deliverDue(rec: BalloonRecord, cmds: CommandRecord[], at: number) {
  for (const c of cmds) {
    if (c.balloonId === rec.id && c.status === "queued" && c.deliverAt <= at) {
      if (rec.state.status !== "landed") applyCommand(rec.state, c.command);
      c.status = rec.state.status === "landed" ? "cancelled" : "executed";
      c.executedAt = at;
    }
  }
}

/** A random, non-empty subset of the models available here — a different blend for every packet. */
function randomBlend(models: string[]) {
  const pick = models.filter(() => Math.random() < 0.5);
  if (!pick.length && models.length) pick.push(models[Math.floor(Math.random() * models.length)]);
  return pick;
}

/**
 * Advance one balloon to `target` (ms). Winds: median of a random subset of the available models,
 * re-drawn every packet. Weather: GFS precipitation/cloud/icing plus RainViewer's live radar.
 */
async function advanceBalloon(rec: BalloonRecord, target: number, field: WindField, cmds: CommandRecord[], deadline: number) {
  const track: TrackPoint[] = [];
  const s = rec.state;
  if (target - s.t > MAX_CATCHUP_MS) {
    // Too far behind (e.g. scheduler was off): fly the most recent 6 h only.
    s.t = target - MAX_CATCHUP_MS;
  }
  // Start from the last wind it flew on (this instance), so a tick that can't load any wind here keeps it
  // moving on that instead of stepping it with no wind at all.
  let col = lastColumn.get(rec.id) ?? null;
  let blend: string[] = [];
  let stale = false;
  let wx: Wx | null = null;
  const horizonEnd = target + (rec.horizonH ?? DEFAULT_HORIZON_H) * H;
  const sonde = !!rec.params.latex;
  // Keep frames still ahead of (or just behind) the clock from earlier ticks, then add this run's.
  const frames: Frame[] = sonde ? (rec.lastPacket?.frames ?? []).filter((f) => f[0] > target - RADIOSONDE_LEAD - 2 * MIN && f[0] <= s.t) : [];
  while (s.t < target && Date.now() < deadline) {
    const chunkEnd = Math.min(target, Math.floor(s.t / MIN) * MIN + MIN);
    try {
      await field.ensure(field.keysFor("truth", s.lat, s.lon), s.t);
    } catch (e) {
      console.error(`wind fetch failed for ${rec.id}:`, (e as Error).message);
    }
    blend = randomBlend(field.modelsAt(s.lat, s.lon));
    // If the grid nodes here couldn't be fetched (rate limit), keep flying on the last column we had.
    const fresh = field.column("truth", s.lat, s.lon, (s.t + chunkEnd) / 2, blend);
    if (fresh) lastColumn.set(rec.id, fresh);
    else stale = true;
    col = fresh ?? col;

    // Ground under the balloon at any height (for AGL; tiles are cached, so this is cheap).
    if (s.status !== "landed") s.ground = await terrain(s.lat, s.lon, s.ground);

    // Live radar where the balloon is low enough for precipitation to matter.
    let radar: { dbz: number | null; rate: number } | undefined;
    if (s.status !== "landed" && s.alt < 16000) {
      const r = await radarDbz(s.lat, s.lon);
      radar = { dbz: r.dbz, rate: dbzToRate(r.dbz) };
    }
    wx = wxAt(col, s.alt, radar);
    await updateTerrainFloor(rec, s, col);
    s.floor = rec.floorOverride?.length
      ? floorFor(rec, s.t)
      : Math.max(floorFor(rec, s.t), bandFloor(safeFloor(col, s.ground, radar?.rate ?? 0), s.auto?.band), s.terrainFloor ?? 0);
    terminateIfDue(s); // a planned termination: vent all the gas
    resumeIfDue(s); // a manual / suggested plan that has reached its end hands back to autonomy
    try {
      if (s.overfly && !rec.params.latex) await overflyGuidance(s, landingWinds(field), true);
    } catch (e) {
      console.error(`overfly guidance for ${rec.id}:`, (e as Error).message);
    }
    try {
      await landingGuidance(s, landingWinds(field), true, !!rec.params.latex);
    } catch (e) {
      console.error(`landing guidance for ${rec.id}:`, (e as Error).message);
    }
    runAutonomy(rec, s, col, horizonEnd);

    const seconds = (chunkEnd - s.t) / 1000;
    const n = Math.max(1, Math.round(seconds / DT));
    const w = stepWx(wx);
    for (let i = 0; i < n; i++) {
      step(s, rec.params, col, seconds / n, w);
      recordSounding(rec, col, s.t);
      if (sonde) {
        const d = derived(s, rec.params, col);
        const t = Math.round(s.t / 1000) * 1000;
        const r = (x: number, k: number) => Math.round(x * k) / k;
        frames.push([t, r(s.lat, 1e5), r(s.lon, 1e5), r(s.alt, 10), r(s.vz, 100), r(d.T, 100), Math.round(d.P * 10) / 10, r(d.u, 10), r(d.v, 10), r(d.volume, 100), r(s.gasT, 100), FRAME_STATUS.indexOf(s.status)]);
        if (t % MIN !== 0) track.push({ balloonId: rec.id, t, lat: s.lat, lon: s.lon, alt: s.alt, vz: s.vz, coarse: false });
      }
    }
    s.t = chunkEnd;
    updatePower(rec, seconds);

    // Satcom pass: the only time the ground hears from the balloon (a position fix and a telemetry packet)
    // and the only time queued commands go up. A flat battery means no link at all. Radiosondes transmit
    // continuously.
    if (s.t % MIN === 0 && (sonde || (s.t >= (rec.power.nextPass ?? 0) && rec.power.batteryWh > 0))) {
      deliverDue(rec, cmds, s.t);
      track.push({ balloonId: rec.id, t: s.t, lat: s.lat, lon: s.lon, alt: s.alt, vz: s.vz, coarse: sonde || (s.t / MIN) % 10 === 0 });
      rec.power.linkMin = sonde || s.status === "landed" ? 1 : linkInterval(rec.power.batteryWh, rec.power.capacityWh, hoursToSun(s));
      rec.power.nextPass = s.t + rec.power.linkMin * MIN;
      rec.lastPacket = makePacket(rec, col, blend, wx);
      if (sonde) rec.lastPacket.frames = frames;
    }
  }
  rec.updatedAt = Date.now();
  if (stale) console.warn(`${rec.id}: no wind loaded at ${s.lat.toFixed(2)}, ${s.lon.toFixed(2)}; ${col ? "flying on its last wind" : "no wind at all"}`);
  return track;
}

/** The last wind column each balloon flew on (per instance; bounded by the fleet size). */
const lastColumn = new Map<string, EnvColumn>();

// Each balloon's forecast is recomputed every 5 min in the tick (at once after a command, a status change
// or a settings change). Every minute for every balloon rewrote megabytes a minute: the database's disk IO.
export const FORECAST_EVERY_MS = 5 * MIN;

/** Is this balloon's forecast due in the tick? forced: a command went up or its status changed this tick. */
export function forecastDue(rec: BalloonRecord, now: number, forced = false) {
  if (rec.state.status === "landed") return false;
  if (forced || !rec.prediction || rec.params.latex) return true; // radiosondes: short, fast flights
  return now - rec.prediction.computedAt >= FORECAST_EVERY_MS - 30_000;
}

/** Called every minute by the scheduler (and lazily by page requests). */
export async function tick(now = Date.now()) {
  const store = getStore();
  if (!(await store.tryLock("tick", 55_000))) return { skipped: true };
  try {
    const started = Date.now();
    const deadline = started + 35_000;
    const target = Math.floor(now / MIN) * MIN;
    const goal = (b: BalloonRecord) => (b.params.latex ? target + RADIOSONDE_LEAD : target);
    const balloons = (await store.getBalloons({ active: true })).filter((b) => b.state.t < goal(b));
    const cmds = await store.getQueuedCommands(balloons.map((b) => b.id));
    const field = sharedField();
    const track: TrackPoint[] = [];
    const forced = new Set<string>();
    const soundingsChanged = new Set<string>();
    for (const b of balloons) {
      const status = b.state.status;
      const snd = JSON.stringify(b.soundings.at(-1) ?? null) + b.soundings.length;
      track.push(...(await advanceBalloon(b, goal(b), field, cmds, deadline)));
      if (b.state.status !== status) forced.add(b.id);
      if (JSON.stringify(b.soundings.at(-1) ?? null) + b.soundings.length !== snd) soundingsChanged.add(b.id);
    }
    for (const c of cmds) if (c.status !== "queued") forced.add(c.balloonId);
    // Save the flight first: a slow forecast (cold wind cache after a deploy) must never cost the packets.
    // Only what changed: the flight for all, the soundings where a sounding ran; the forecast below.
    await store.saveBalloons(balloons.filter((b) => !soundingsChanged.has(b.id)), { prediction: false, soundings: false });
    await store.saveBalloons(balloons.filter((b) => soundingsChanged.has(b.id)), { prediction: false, soundings: true });
    await store.addTrack(track);
    await store.updateCommands(cmds.filter((c) => c.status !== "queued"));
    await store.setMeta("last_tick", Date.now());
    // Fresh GFS forecast for the balloons that are due (oldest first, so they spread over the minutes). Hard
    // stop well inside the 60 s function limit; a balloon whose forecast didn't finish keeps its previous one.
    const t0 = Date.now();
    const due = balloons
      .filter((b) => forecastDue(b, t0, forced.has(b.id)))
      .sort((a, b) => (a.prediction?.computedAt ?? 0) - (b.prediction?.computedAt ?? 0));
    const before = new Map(due.map((b) => [b.id, b.prediction?.computedAt]));
    const predicted = await repredict(due, field, cmds, started + 48_000);
    // Only the balloons that got a new forecast (one that ran out of time keeps the saved one).
    await store.saveBalloons(due.filter((b) => b.prediction?.computedAt !== before.get(b.id)), { prediction: true, soundings: false });
    return { skipped: false, advanced: balloons.length, predicted, points: track.length, nodesFetched: field.fetchedCount };
  } finally {
    await store.unlock("tick");
  }
}

// ---------------------------------------------------------------- GFS prediction

function advect(lat: number, lon: number, u: number, v: number, dt: number): [number, number] {
  const la = Math.max(-89.9, Math.min(89.9, lat + ((v * dt) / R_EARTH) * (180 / Math.PI)));
  let lo = lon + ((u * dt) / (R_EARTH * Math.cos((lat * Math.PI) / 180))) * (180 / Math.PI);
  lo = ((((lo + 180) % 360) + 360) % 360) - 180;
  return [la, lo];
}

/** A balloon is "in transit" when it is climbing or sinking, or about to (valve open, ballast pending). */
function inTransit(s: BalloonState) {
  return s.status === "ascending" || s.status === "descending" || s.status === "terminated" || Math.abs(s.vz) > 0.25 || s.ventRemaining > 0 || s.ballastQueue > 0;
}

const pp = (t: number, lat: number, lon: number, z: number): PathPoint => [t, +lat.toFixed(4), +lon.toFixed(4), Math.round(z)];

/** Safe floor along a path, hourly, from the GFS column and terrain; smoothed with a ±1 h max. */
async function floorAlong(path: PathPoint[], field: WindField, model: string): Promise<{ floor: AltPoint[]; winds: WindProfile[]; terrain: AltPoint[] }> {
  if (!path.length) return { floor: [], winds: [], terrain: [] };
  const pts = hourlyAlong(path);
  // Ground for the floor is the highest terrain ahead (look-ahead window), not just the point below.
  const ter = await terrainAlong(path);
  const ground = pts.map((p) => ter.at(p[0]));
  const cols = pts.map((p) => field.column("pred", p[1], p[2], p[0], model));
  const raw = pts.map((_, i) => safeFloor(cols[i], ground[i]));
  const floor = pts.map((p, i) => [p[0], Math.max(raw[i], raw[i - 1] ?? 0, raw[i + 1] ?? 0)] as AltPoint);
  return { floor, winds: windProfiles(pts, cols), terrain: ter.hourly };
}

/** Hourly points along a path (the first point at or after each hour). */
function hourlyAlong(path: PathPoint[]): PathPoint[] {
  const pts: PathPoint[] = [];
  for (let t = path[0][0]; t <= path[path.length - 1][0]; t += H) {
    const i = path.findIndex((p) => p[0] >= t);
    pts.push(path[Math.max(0, i)]);
  }
  return pts;
}

/** Forecast wind profiles (the planner's wind panel) at hourly points along a path, from columns already loaded. */
function windsAlong(path: PathPoint[], field: WindField, model: string): WindProfile[] {
  if (!path.length) return [];
  const pts = hourlyAlong(path);
  return windProfiles(pts, pts.map((p) => field.column("pred", p[1], p[2], p[0], model)));
}

function windProfiles(pts: PathPoint[], cols: (EnvColumn | null)[]): WindProfile[] {
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const winds: WindProfile[] = [];
  pts.forEach((p, i) => {
    const c = cols[i];
    if (!c) return;
    const u: number[] = [];
    const v: number[] = [];
    for (let z = 0; z <= WIND_TOP; z += WIND_DZ) {
      const e = envAt(c, z);
      u.push(r1(e.u));
      v.push(r1(e.v));
    }
    winds.push({ t: p[0], lat: r1(p[1]), lon: r1(p[2]), u, v });
  });
  return winds;
}

/**
 * Suggested flights: cruise at each altitude, flown kinematically (plan-following at up to 1 m/s) through
 * GFS winds. Two sets: "dips" with the autonomous sounding dips (at least one a day unless soundings are
 * switched off), and "fixed" holding the altitude. These are the paths the operator can pick from.
 */
async function suggest(rec: BalloonRecord, field: WindField, end: number, model: string, opts: { minFetchedAt?: number; model?: string }): Promise<Suggestion[]> {
  const s0 = rec.state;
  const start = s0.t;
  const band = s0.auto?.band ?? null;
  const explicit = s0.auto?.soundings;
  const perDay = explicit === 0 ? 0 : (Math.max(1, soundingsPerDay(s0.auto, ballastPct(s0))) as 1 | 2);
  const alts = [...new Set(SUGGEST_ALTS.map((a) => clampCruise(a, band)))];
  const sets: { kind: "dips" | "fixed"; perDay: 0 | 1 | 2 }[] = [
    { kind: "dips", perDay },
    { kind: "fixed", perDay: 0 },
  ];
  const tracks = sets.flatMap(({ kind, perDay: pd }) =>
    alts.map((cruise) => {
      const ap = autoPlan({ from: start, to: end, cruise, lon: s0.lon, perDay: pd, band, floorAt: (t) => floorFor(rec, t) });
      return {
        kind,
        cruise,
        ap,
        plan: { points: ap.points, band: AUTO_BAND, aggressive: false, source: "auto" as const },
        z: s0.alt,
        lat: s0.lat,
        lon: s0.lon,
        col: null as EnvColumn | null,
        ascended: false,
        lastOut: start,
        path: [pp(start, s0.lat, s0.lon, s0.alt)],
      };
    }),
  );
  const dt = 120;
  for (let t = start; t < end; t += dt * 1000) {
    // Suggested flights spread wide: their winds come from the background allowance (after the live flight
    // and the forecasts); tracks past the loaded winds keep flying on their last column.
    if ((t - start) % (30 * MIN) === 0) await field.ensure(tracks.flatMap((x) => field.keysFor("pred", x.lat, x.lon)), t + 15 * MIN, { ...opts, tier: "background" });
    for (const x of tracks) {
      const target = planAlt(x.plan, t + dt * 500);
      // Initial ascent at a free-lift climb rate (~5 m/s), then plan-following at up to 1 m/s.
      if (!x.ascended && (s0.status !== "ascending" || Math.abs(target - x.z) < 150)) x.ascended = true;
      const maxDz = (x.ascended ? 1 : 5) * dt;
      const zNext = x.z + Math.max(-maxDz, Math.min(maxDz, target - x.z));
      const zMid = 0.5 * (x.z + zNext);
      // Missing grid nodes (request budget) fall back to the last column this track had.
      const c1 = field.column("pred", x.lat, x.lon, t, model) ?? x.col;
      if (!c1) throw new Error("no suggestion winds available yet");
      x.col = c1;
      const e1 = envAt(c1, zMid);
      const [mlat, mlon] = advect(x.lat, x.lon, e1.u, e1.v, dt / 2);
      const e2 = envAt(field.column("pred", mlat, mlon, t + dt * 500, model) ?? c1, zMid);
      [x.lat, x.lon] = advect(x.lat, x.lon, e2.u, e2.v, dt);
      x.z = zNext;
      const tn = t + dt * 1000;
      if (tn - x.lastOut >= (x.ascended ? 15 * MIN : 4 * MIN) || tn >= end) {
        x.path.push(pp(tn, x.lat, x.lon, x.z));
        x.lastOut = tn;
      }
    }
  }
  return tracks.map((x) => ({
    id: `${x.kind === "dips" ? "d" : "f"}${x.cruise / 100}`,
    kind: x.kind,
    cruise: x.cruise,
    soundings: x.ap.dips.filter((d) => d.synoptic > start && d.synoptic <= end).length,
    profile: x.ap.points.filter((p, i, a) => p[0] <= end || (i > 0 && a[i - 1][0] < end)),
    path: x.path,
  }));
}

/**
 * GFS forecast for one balloon over its horizon: full physics with the autopilot, the current plan
 * (autonomous or operator), queued commands, and forecast precipitation/icing loading. Also the safe
 * floor along the path and (every 15 min, or when forced) the suggested flights.
 */
async function predict(
  rec: BalloonRecord,
  field: WindField,
  cmds: CommandRecord[],
  gfsRun: number | null,
  withSuggestions: boolean | "never",
  pathOnly = false, // planner live preview: skip the floor/wind profiles (terrain lookups along the path)
  deadline = Infinity, // give up (keeping the previous prediction) past this time
  inc?: Incremental, // planner live preview: resume from a snapshot, and record snapshots along the way
): Promise<Prediction> {
  const model = PREDICTION_MODEL.id;
  // Forecast nodes are refetched every other ECMWF run (12 h): halves Open-Meteo usage for a few hours' staleness.
  const opts = { model, ...(gfsRun ? { minFetchedAt: gfsRun - 6 * H - 30 * MIN } : {}) };
  const horizonH = rec.horizonH ?? DEFAULT_HORIZON_H;
  const start = rec.state.t;
  const end = start + horizonH * H;

  const from = inc?.from;
  const s: BalloonState = structuredClone(from ? from.snap.s : rec.state);
  if (from) from.patch(s);
  const queued = from ? [] : cmds.filter((c) => c.balloonId === rec.id && c.status === "queued").sort((a, b) => a.deliverAt - b.deliverAt);
  const path: PathPoint[] = from ? from.path.slice(0, from.snap.pathLen) : [pp(s.t, s.lat, s.lon, s.alt)];
  let col: EnvColumn | null = from ? from.snap.col : null;
  let colAt = from ? from.snap.colAt : -Infinity;
  let lastOut = from ? from.snap.lastOut : s.t;
  let w: StepWx | null = from ? from.snap.w : null;
  let lastSnap = from ? from.snap.t : -Infinity;
  let steps = 0;
  while (s.t < end && s.status !== "landed") {
    if (++steps % 200 === 0) {
      if (inc?.signal?.aborted) throw new Error("preview superseded");
      if (Date.now() > deadline) throw new Error("out of time (keeping the previous prediction)");
    }
    // Snapshots for the next live preview (once every queued command, the draft included, has gone up).
    if (inc && !queued.length && s.t - lastSnap >= SNAP_EVERY) {
      inc.snaps.push({ t: s.t, s: structuredClone(s), col, colAt, lastOut, w, pathLen: path.length });
      lastSnap = s.t;
    }
    while (queued.length && queued[0].deliverAt <= s.t) applyCommand(s, queued.shift()!.command);
    if (s.terminateAt != null && s.t >= s.terminateAt) {
      terminateIfDue(s);
      colAt = -Infinity;
    }
    if (s.plan && s.plan.source !== "auto" && s.t >= (planResumeAt(s) ?? Infinity)) {
      resumeIfDue(s);
      colAt = -Infinity; // build the autonomous plan straight away
    }
    // Overfly guidance: the forecast flies its choices too (searched less often than live).
    if (s.overfly && s.overfly.phase !== "done" && !rec.params.latex) {
      const plan = s.plan;
      await overflyGuidance(s, landingWinds(field), false);
      if (s.plan !== plan) colAt = -Infinity;
    }
    // Landing-zone guidance: the forecast flies the latest approach choice, then the descent and its checks.
    if (s.landing && (s.landing.phase === "following" || s.landing.phase === "approach" || s.landing.phase === "descent")) {
      const before = s.landing.phase;
      await landingGuidance(s, landingWinds(field), false, !!rec.params.latex);
      if (s.landing?.phase !== before) colAt = -Infinity;
    }
    const vertical = inTransit(s);
    const refresh = vertical ? 2 * MIN : 10 * MIN;
    if (s.t - colAt >= refresh || !col) {
      await field.ensure(field.keysFor("pred", s.lat, s.lon), s.t, opts);
      col = field.column("pred", s.lat, s.lon, s.t + refresh / 2, model) ?? col;
      if (!col) throw new Error("no forecast winds available yet (keeping the previous prediction)");
      colAt = s.t;
      if (s.alt < s.ground + 5000 && s.status !== "ascending") s.ground = (await terrainMany([{ lat: s.lat, lon: s.lon }]))[0];
      await updateTerrainFloor(rec, s, col);
      s.floor = rec.floorOverride?.length ? floorFor(rec, s.t) : Math.max(floorFor(rec, s.t), s.terrainFloor ?? 0);
      w = stepWx(wxAt(col, s.alt));
      if (!s.plan || s.plan.source === "auto") runAutonomy(rec, s, col, end + 12 * H);
    }
    // Light latex trains fall fast with stiff drag: 1 s steps keep the integration stable (flights are short).
    step(s, rec.params, col, rec.params.latex ? 1 : vertical ? 5 : 10, w);
    if (s.t - lastOut >= (vertical ? MIN : 10 * MIN) || (s.status as string) === "landed") {
      path.push(pp(s.t, s.lat, s.lon, s.alt));
      lastOut = s.t;
    }
  }

  // Touched down under landing guidance: its look after touchdown records where (inside the zone or not).
  if (s.landing && s.status === "landed") await landingGuidance(s, landingWinds(field), false);
  if (inc) inc.landing = s.landing ? structuredClone(s.landing) : null;
  if (inc) inc.overfly = s.overfly ? structuredClone(s.overfly) : null;
  const { floor, winds, terrain } = pathOnly ? { floor: [], winds: [], terrain: rec.prediction?.terrain } : await floorAlong(path, field, model);
  const prev = rec.prediction;
  const stale = !prev?.suggestions || Date.now() - (prev.suggestionsAt ?? 0) > SUGGEST_EVERY_MS || prev.horizonH !== horizonH;
  let suggestions = prev?.suggestions ?? [];
  let suggestionsAt = prev?.suggestionsAt ?? 0;
  // Suggested flights are the expensive part (many tracks, many wind cells): only with time to spare.
  const roomForSuggestions = Date.now() < deadline - 15_000;
  if (rec.state.status !== "landed" && !rec.params.latex && withSuggestions !== "never" && (withSuggestions || stale) && roomForSuggestions) {
    try {
      suggestions = await suggest(rec, field, end, model, opts);
      suggestionsAt = Date.now();
    } catch (e) {
      console.warn(`suggestions for ${rec.id}: ${(e as Error).message}`);
    }
  }
  return { computedAt: Date.now(), model, modelRun: gfsRun, horizonH, path, floor, terrain, suggestions, suggestionsAt, winds };
}

/** Recompute GFS predictions in place; stops early (leaving older predictions) if the deadline passes. */
async function repredict(
  recs: BalloonRecord[],
  field = sharedField(),
  cmds?: CommandRecord[],
  deadline = Infinity,
  withSuggestions = false,
) {
  const store = getStore();
  const runs = (await store.getMeta<Record<string, number>>("model_runs")) ?? {};
  cmds ??= await store.getQueuedCommands(recs.map((r) => r.id));
  const queued = cmds.filter((c) => c.status === "queued");
  // Several at a time (oldest first): most of a forecast is waiting on winds, terrain and the store, and one
  // slow balloon then holds up only its own lane instead of every balloon queued behind it.
  const todo = recs.filter((r) => r.state.status !== "landed");
  let n = 0;
  // The parts after the flight (suggested flights, the terrain profile) don't watch the deadline: a forecast
  // still busy with them shortly after it is dropped, so the tick can save and answer inside the 60 s limit.
  const hardStop = deadline + PREDICT_GRACE_MS;
  const lane = async () => {
    for (let r = todo.shift(); r; r = todo.shift()) {
      if (Date.now() > deadline) return;
      const t0 = Date.now();
      try {
        const p = await predict(r, field, queued, runs[PRED_RUN_MODEL] ?? null, withSuggestions, false, deadline);
        if (Date.now() > hardStop) throw new Error("finished after the tick moved on (keeping the previous prediction)");
        r.prediction = p;
        // What the ground expects from here: kept only from forecasts made while it was hearing the balloon.
        if (r.lastPacket && Date.now() - r.lastPacket.t < FRESH_PACKET_MS) r.state.predLanding = landingOf(r.prediction.path, r.prediction.horizonH);
        n++;
      } catch (e) {
        console.error(`prediction failed for ${r.id} after ${((Date.now() - t0) / 1000).toFixed(1)} s:`, (e as Error).message);
      }
    }
  };
  const lanes = Promise.all(Array.from({ length: Math.min(PREDICT_LANES, todo.length) }, lane));
  if (!Number.isFinite(deadline)) await lanes;
  else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([lanes, new Promise<void>((ok) => (timer = setTimeout(ok, Math.max(0, hardStop - Date.now()))))]);
    clearTimeout(timer);
  }
  return n;
}

/** Forecasts computed side by side in one tick. */
const PREDICT_LANES = 4;
/** How long past the deadline the tick waits for forecasts finishing their last parts. */
const PREDICT_GRACE_MS = 2_000;

// ---------------------------------------------------------------- 15-minute weather poll

/**
 * Poll Open-Meteo model metadata; refetch any wind node near an active balloon that predates the
 * newest run of one of its models.
 */
/** How old the actual winds under a balloon may get before the weather poll refreshes them. */
const TRUTH_REFRESH_MS = 12 * H;

export async function refreshWeather() {
  const store = getStore();
  if (!(await store.tryLock("weather", 5 * MIN))) return { skipped: true };
  try {
    const prev = (await store.getMeta<Record<string, number>>("model_runs")) ?? {};
    const runs = { ...prev, ...(await fetchModelRuns(ALL_MODELS)) };
    await store.setMeta("model_runs", runs);

    const balloons = await store.getBalloons({ active: true });
    const field = sharedField();
    const keys = [...new Set(balloons.flatMap((b) => field.keysFor("truth", b.state.lat, b.state.lon)))];
    const nodes = await store.getNodes(keys);
    const have = new Map(nodes.map((n) => [n.key, n]));
    // Actual winds under the balloons are refreshed every 12 h (they carry 12 h ahead; a balloon moving into a
    // new grid cell fetches that cell fresh anyway), not on every new model
    // run: HRRR alone runs hourly, and refetching every node each time spent the free tier's daily allowance
    // by mid-morning, after which every request (the live flight's too) was refused.
    const stale = keys.filter((k) => {
      const n = have.get(k);
      return !n || Date.now() - n.fetchedAt > TRUTH_REFRESH_MS;
    });
    let refetched = 0;
    if (stale.length) {
      // From the forecast allowance: a bulk refresh must never use up what the live flight needs.
      const fresh = await fetchNodes(stale, "forecast").catch((e) => {
        console.warn("weather refresh:", (e as Error).message);
        return [];
      });
      await store.saveNodes(fresh);
      refetched = fresh.length;
      for (const n of fresh) field.nodes.set(n.key, n);
    }
    // Predictions pick up the new run on the next minute tick (predict() refetches GFS nodes older than it).
    await store.setMeta("last_weather", Date.now());
    return { skipped: false, runs, truthNodesRefetched: refetched, predNodesFetched: field.fetchedCount };
  } finally {
    await store.unlock("weather");
  }
}

/** Run overdue scheduled work inline (local dev, or if the platform scheduler is late). */
export async function catchUp() {
  const store = getStore();
  const now = Date.now();
  const lastTick = (await store.getMeta<number>("last_tick")) ?? 0;
  const lastWx = (await store.getMeta<number>("last_weather")) ?? 0;
  // With the platform scheduler (production) this is only a fallback for a stalled cron, so a page load never
  // waits on a full tick; without it (local dev) it is the scheduler.
  const scheduled = Boolean(process.env.CRON_SECRET);
  if (now - lastTick > (scheduled ? 3 * MIN : 0) && Math.floor(now / MIN) > Math.floor(lastTick / MIN)) await tick(now);
  if (now - lastWx > (scheduled ? 35 : 16) * MIN) await refreshWeather();
}

// ---------------------------------------------------------------- launch + commands

export interface LaunchInput {
  site?: string;
  lat: number;
  lon: number;
  freeLift?: number; // fraction, e.g. 0.25
  ballast?: number; // kg
  payloadMass?: number; // kg
  envelopeMass?: number; // kg
  vMax?: number; // m³
  gas?: "He" | "H2";
  holdAltitude?: number; // m, optional hold engaged at launch
  soundings?: 0 | 1 | 2 | null; // autonomous soundings per day (null = by ballast)
  /** strat: big envelope kept within 9–24 km; radiosonde: Kaymont 600 + RS41-SGP; radiosonde100: Kaymont 100 + 83 g. */
  profile?: "standard" | "strat" | "radiosonde" | "radiosonde100";
}

function num(x: unknown, lo: number, hi: number, def: number) {
  const n = typeof x === "number" && Number.isFinite(x) ? x : def;
  if (!Number.isFinite(n)) throw new Error("missing or invalid number");
  if (n < lo || n > hi) throw new Error(`value ${n} out of range [${lo}, ${hi}]`);
  return n;
}

/** Vehicle, initial state and record for a launch at time `t` (shared by launch and the pre-launch preview). */
async function buildLaunch(input: LaunchInput, id: string, t: number, kind: "truth" | "pred") {
  const lat = num(input.lat, -85, 85, NaN);
  const lon = num(input.lon, -180, 180, NaN);
  const strat = input.profile === "strat";
  const small = input.profile === "radiosonde100";
  const sonde = input.profile === "radiosonde" || small;
  const sondeParams = small ? RADIOSONDE_100_PARAMS : RADIOSONDE_PARAMS;
  const base = strat ? { ...DEFAULT_PARAMS, ...STRAT_PARAMS } : DEFAULT_PARAMS;
  const params: BalloonParams = sonde
    ? { ...sondeParams, gas: input.gas === "H2" ? "H2" : "He" }
    : {
        ...base,
        gas: input.gas === "H2" ? "H2" : "He",
        payloadMass: clampNum(input.payloadMass, 0.2, 10, base.payloadMass),
        envelopeMass: clampNum(input.envelopeMass, 0.5, 20, base.envelopeMass),
        vMax: clampNum(input.vMax, 5, 500, base.vMax),
      };
  const ballast = sonde ? 0 : clampNum(input.ballast, 0, 20, strat ? STRAT_BALLAST : 4);
  const freeLift = clampNum(input.freeLift, 0.05, sonde ? 6 : 1, small ? sondeFreeLift(KAYMONT_100_NECK_LIFT, RADIOSONDE_100_PARAMS) : sonde ? RADIOSONDE_FREE_LIFT : 0.25);

  const ground = await terrain(lat, lon);
  const field = sharedField();
  try {
    await field.ensure(field.keysFor(kind, lat, lon), t, kind === "pred" ? { model: PREDICTION_MODEL.id } : {});
  } catch (e) {
    console.error("launch wind fetch failed:", (e as Error).message);
  }
  const col = field.column(kind, lat, lon, t, kind === "truth" ? "median" : PREDICTION_MODEL.id);
  const groundT = col ? envAt(col, ground).T : standardAtmosphere(ground).T;

  const state = initialState({ t, lat, lon, ground, params, ballast, freeLift, groundT });
  if (sonde) state.auto = { enabled: false, cruise: null, soundings: 0 };
  else if (input.holdAltitude) applyCommand(state, { type: "hold", altitude: clampNum(input.holdAltitude, 0, 40000, 15000) });
  if (input.soundings !== undefined && state.auto) state.auto.soundings = input.soundings;
  if (strat && state.auto) state.auto.band = { ...STRAT_BAND };

  const rec: BalloonRecord = {
    id,
    launchedAt: t,
    launchSite: { name: (input.site ?? "").slice(0, 60) || `${lat.toFixed(2)}, ${lon.toFixed(2)}`, lat, lon, elevation: ground },
    params,
    state,
    power: { batteryWh: LAUNCH_BATTERY_WH * 0.95, capacityWh: LAUNCH_BATTERY_WH },
    lastPacket: null,
    prediction: null,
    soundings: [],
    updatedAt: Date.now(),
  };
  rec.lastPacket = makePacket(rec, col, kind === "truth" ? field.modelsAt(lat, lon) : [PREDICTION_MODEL.id], wxAt(col, ground));
  return { rec, field };
}

export async function launch(input: LaunchInput) {
  const store = getStore();
  const now = Date.now();
  num(input.lat, -85, 85, NaN);
  num(input.lon, -180, 180, NaN);
  const nextId = ((await store.getMeta<number>("next_id")) ?? 1000) + 1;
  await store.setMeta("next_id", nextId);
  const { rec, field } = await buildLaunch(input, `H-${nextId}`, now, "truth");
  await store.saveBalloons([rec]);
  await store.addTrack([{ balloonId: rec.id, t: now, lat: rec.state.lat, lon: rec.state.lon, alt: rec.state.ground, vz: 0, coarse: true }]);
  await repredict([rec], field, [], Infinity, true);
  await store.saveBalloons([rec]);
  return rec;
}

/**
 * Pre-launch prediction: the same vehicle and autonomy a launch would get, flown on GFS from `launchAt`
 * (now to +72 h) over `horizonH`, with the suggested flights. Nothing is stored.
 */
export async function previewLaunch(input: LaunchInput & { launchAt?: number; horizonH?: number; suggestions?: boolean }) {
  const now = Date.now();
  const t = Math.round(num(input.launchAt, now - 5 * MIN, now + 72 * H, now) / MIN) * MIN;
  // Terrain around the site in one parallel batch (the ascent's terrain look-ahead would otherwise load it tile by tile).
  const tilesReady = prefetchTiles(num(input.lat, -85, 85, NaN), num(input.lon, -180, 180, NaN), 2.5).catch(() => {});
  const { rec, field } = await buildLaunch(input, "PREVIEW", Math.max(now, t), "pred");
  await tilesReady;
  rec.horizonH = Math.round(num(input.horizonH, 6, 120, DEFAULT_HORIZON_H));
  const runs = (await getStore().getMeta<Record<string, number>>("model_runs")) ?? {};
  // suggestions: false = the forecast track alone (fast); the suggested flights follow in a second request.
  rec.prediction = await predict(rec, field, [], runs[PRED_RUN_MODEL] ?? null, input.suggestions === false ? "never" : true);
  return rec;
}

function soundingsArg(x: unknown): 0 | 1 | 2 | null | undefined {
  if (x === undefined) return undefined;
  if (x === null || x === "auto") return null;
  const n = clampNum(x, 0, 2, NaN);
  return Number.isFinite(n) ? (Math.round(n) as 0 | 1 | 2) : null;
}

/** Manual commands have full authority: numbers are clamped to what the hardware can do, never rejected. */
function clampNum(x: unknown, lo: number, hi: number, def: number) {
  const n = typeof x === "number" ? x : typeof x === "string" && x.trim() ? Number(x) : NaN;
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
}

/** Most landing zones one plan may offer (a KML with several polygons). */
export const MAX_ZONES = 10;

/** The zones of a request: `zones` (several, it picks) or `zone` (one). The first is the zone it starts with. */
function parseZones(b: Record<string, unknown>): { zone: [number, number][]; zones?: [number, number][][] } | null {
  if (Array.isArray(b.zones) && b.zones.length) {
    if (b.zones.length > MAX_ZONES) throw new Error(`at most ${MAX_ZONES} landing zones`);
    const zones = (b.zones as unknown[]).map((z, i) => {
      try {
        return parseZone(z);
      } catch (e) {
        throw new Error(`landing zone ${i + 1}: ${(e as Error).message}`);
      }
    });
    return zones.length > 1 ? { zone: zones[0], zones } : { zone: zones[0] };
  }
  return b.zone != null ? { zone: parseZone(b.zone) } : null;
}

/** A landing-zone polygon from a request: 3–200 [lat, lon] corners, ~600 m to ~1000 km across. */
function parseZone(x: unknown): [number, number][] {
  const raw = Array.isArray(x) ? (x as unknown[]) : [];
  const zone = raw
    .filter((p): p is unknown[] => Array.isArray(p) && p.length >= 2)
    .map((p) => [clampNum(p[0], -85, 85, NaN), clampNum(p[1], -180, 180, NaN)] as [number, number])
    .filter(([la, lo]) => Number.isFinite(la) && Number.isFinite(lo))
    .map(([la, lo]) => [+la.toFixed(5), +lo.toFixed(5)] as [number, number])
    .slice(0, 200);
  if (zone.length < 3) throw new Error("a landing zone needs at least 3 points");
  const r = zoneRadius(zone);
  if (r < 300) throw new Error("the landing zone is too small (draw it at least ~600 m across)");
  if (r > 500_000) throw new Error("the landing zone is too large");
  return zone;
}

export function parseCommand(body: unknown): Command {
  const b = body as Record<string, unknown>;
  switch (b?.type) {
    case "vent":
      return { type: "vent", seconds: clampNum(b.seconds, 1, 600, 10) };
    case "ballast":
      return { type: "ballast", grams: clampNum(b.grams, 1, 20000, 50) };
    case "hold":
      return { type: "hold", altitude: clampNum(b.altitude, 0, 40000, 15000), band: clampNum(b.band, 50, 3000, 300), aggressive: b.aggressive === true };
    case "release_hold":
      return { type: "release_hold" };
    case "plan": {
      const now = Date.now();
      const raw = Array.isArray(b.points) ? (b.points as unknown[]) : [];
      const points = raw
        .filter((p): p is unknown[] => Array.isArray(p) && p.length >= 2)
        .map((p) => [clampNum(p[0], now - 6 * H, now + 10 * 86400_000, NaN), clampNum(p[1], 0, 40000, NaN)] as [number, number])
        .filter(([t, z]) => Number.isFinite(t) && Number.isFinite(z))
        .slice(0, 400);
      if (!points.length) throw new Error("the plan has no points");
      const resumeAt = clampNum(b.resumeAt, now, now + 10 * 86400_000, NaN);
      const terminateAt = clampNum(b.terminateAt, now, now + 10 * 86400_000, NaN);
      return {
        resumeAt: Number.isFinite(resumeAt) ? Math.round(resumeAt) : undefined,
        terminateAt: Number.isFinite(terminateAt) ? Math.round(terminateAt) : undefined,
        type: "plan",
        points,
        band: clampNum(b.band, 100, 5000, 800),
        aggressive: b.aggressive === true,
        source: b.source === "suggested" ? "suggested" : "manual",
        terrainRisk: b.terrainRisk === true,
        ...(parseZones(b) ?? {}),
        ...(b.pois != null && (b.pois as unknown[]).length ? { pois: parsePois(b.pois) } : {}),
      };
    }
    case "auto":
      return {
        type: "auto",
        soundings: soundingsArg(b.soundings),
        cruise: b.cruise === undefined ? undefined : b.cruise === null ? null : clampNum(b.cruise, 1000, 40000, 15000),
      };
    case "soundings":
      return { type: "soundings", perDay: soundingsArg(b.perDay) ?? null };
    case "terminate":
      return { type: "terminate" };
    case "land":
      return { type: "land", ...(parseZones(b) ?? { zone: parseZone(b.zone) }) };
    default:
      throw new Error("unknown command type");
  }
}

/** Queue a command for the next satellite pass (the next whole minute) and refresh the forecast. */
export async function queueCommand(id: string, command: Command) {
  const store = getStore();
  const rec = await store.getBalloon(id);
  if (!rec) throw new Error("no such balloon");
  if (rec.state.status === "landed") throw new Error("balloon has landed");
  const now = Date.now();
  const cmd = await store.addCommand({
    balloonId: id,
    command,
    createdAt: now,
    deliverAt: Math.max(Math.floor(now / MIN) * MIN + MIN, rec.power.nextPass ?? 0),
    status: "queued",
    executedAt: null,
  });
  await repredict([rec], sharedField(), undefined, Infinity, command.type === "plan" || command.type === "auto");
  await store.saveBalloons([rec]);
  return cmd;
}

/**
 * What-if forecast for a draft plan (planner live preview): the balloon's current state with the draft
 * uplinked at the next pass, after anything already queued. Nothing is stored.
 */
/**
 * Planner opening: get the balloon, its queue, the forecast winds along its current forecast and the terrain
 * under it into this instance, so the first live preview does not wait on them.
 */
export async function previewWarm(id: string) {
  const base = await previewBaseFor(id);
  const path = base.rec.prediction?.path ?? [];
  const field = sharedField();
  const pts: PathPoint[] = [];
  for (const q of path) if (!pts.length || q[0] - pts[pts.length - 1][0] >= H) pts.push(q);
  await Promise.all([
    ...pts.map((q) => field.ensure(field.keysFor("pred", q[1], q[2]), q[0], { model: PREDICTION_MODEL.id }).catch(() => {})),
    terrainAlong(path).catch(() => {}),
  ]);
}

/** Edits arrive a few a second: reuse the balloon, its queue and the model runs for a few seconds. */
async function previewBaseFor(id: string) {
  const store = getStore();
  const now = Date.now();
  let base = previewBase.get(id);
  if (!base || now - base.at > 10_000) {
    const [rec, cmds, runs] = await Promise.all([store.getBalloon(id), store.getQueuedCommands([id]), store.getMeta<Record<string, number>>("model_runs")]);
    if (!rec) throw new Error("no such balloon");
    base = { at: now, rec, queued: cmds.filter((c) => c.status === "queued"), runs: runs ?? {} };
    previewBase.set(id, base);
    if (previewBase.size > 50) previewBase.clear();
  }
  return base;
}

export async function previewPlan(id: string, command: Command, signal?: AbortSignal) {
  const now = Date.now();
  const { rec, queued, runs } = await previewBaseFor(id);
  if (rec.state.status === "landed") throw new Error("balloon has landed");
  const draft: CommandRecord = {
    id: -1,
    balloonId: id,
    command,
    createdAt: now,
    deliverAt: Math.max(Math.floor(now / MIN) * MIN + MIN, rec.power.nextPass ?? 0, ...queued.map((c) => c.deliverAt)),
    status: "queued",
    executedAt: null,
  };
  // Re-fly only from where this draft starts to differ from the previous one (less a margin for the
  // autopilot's look-ahead), from the snapshot the previous preview left there.
  const gfsRun = runs[PRED_RUN_MODEL] ?? null;
  const key = `${rec.state.t}|${draft.deliverAt}|${queued.map((c) => c.id).join(",")}|${gfsRun}|${rec.horizonH ?? ""}`;
  const sim = previewSims.get(id);
  let fromSnap: Incremental["from"];
  if (sim && sim.key === key) {
    const cut = divergence(sim.command, command, rec.state, draft.deliverAt) - PREVIEW_MARGIN;
    const snap = [...sim.snaps].reverse().find((x) => x.t <= cut);
    if (snap) {
      const ref = structuredClone(rec.state);
      ref.t = draft.deliverAt;
      applyCommand(ref, command);
      fromSnap = {
        snap,
        path: sim.path,
        // The new draft's plan in place of the old one (it is still flying it: the snapshot is before both
        // drafts' resume and terminate points).
        patch: (x) => {
          x.plan = ref.plan ? structuredClone(ref.plan) : x.plan;
          x.terminateAt = ref.terminateAt ?? null;
        },
      };
    }
  }
  const snaps = fromSnap ? sim!.snaps.filter((x) => x.t <= fromSnap!.snap.t) : [];
  const inc: Incremental = { from: fromSnap, snaps, signal };
  const p = await predict(rec, sharedField(), [...queued, draft], gfsRun, "never", true, Infinity, inc);
  previewSims.set(id, { key, command, snaps, path: p.path });
  if (previewSims.size > 20) previewSims.delete(previewSims.keys().next().value!);
  return {
    path: p.path,
    computedAt: p.computedAt,
    resumedAt: fromSnap?.snap.t ?? null,
    landing: inc.landing ?? null,
    overfly: inc.overfly ?? null,
    winds: () => windsAlong(p.path, sharedField(), PREDICTION_MODEL.id),
    terrain: () => terrainCheck(p.path, command),
  };
}
/**
 * Where an operator's line runs under the terrain floor along the previewed path: the planner warns about
 * mountainous terrain and asks the operator to accept the crash risk (avoidance off) or keep avoidance.
 */
async function terrainCheck(path: PathPoint[], command: Command) {
  const ter = await terrainAlong(path);
  if (command.type !== "plan" || command.source === "suggested") return { floor: ter.hourly, conflicts: [] as AltPoint[], peak: Math.max(0, ...ter.ground) };
  const plan = { points: [...command.points].sort((a, b) => a[0] - b[0]), band: 800, aggressive: false, source: "manual" as const };
  const conflicts: AltPoint[] = []; // [t, terrain floor] where the line is below it
  for (const q of path) {
    if (q[0] < plan.points[0][0]) continue;
    if (command.resumeAt && q[0] >= command.resumeAt) break; // autonomy (with terrain avoidance) from there
    if (command.terminateAt && q[0] >= command.terminateAt) break; // terminated: coming down on purpose
    const f = ter.at(q[0]) + TERRAIN_CLEAR;
    if (planAlt(plan, q[0]) < f && (!conflicts.length || q[0] - conflicts[conflicts.length - 1][0] >= 10 * MIN)) conflicts.push([q[0], Math.round(f)]);
  }
  return { floor: ter.hourly, conflicts: conflicts.slice(0, 60), peak: Math.max(0, ...ter.ground) };
}

const previewBase = new Map<string, { at: number; rec: BalloonRecord; queued: CommandRecord[]; runs: Record<string, number> }>();

// ---------------------------------------------------------------- incremental live preview

/** A point in a preview's flight to resume from: the sim state and the loop's own bookkeeping. */
interface Snap {
  t: number;
  s: BalloonState;
  col: EnvColumn | null;
  colAt: number;
  lastOut: number;
  w: StepWx | null;
  pathLen: number;
}
interface Incremental {
  from?: { snap: Snap; path: PathPoint[]; patch: (s: BalloonState) => void };
  snaps: Snap[];
  signal?: AbortSignal;
  /** Out: the landing-zone guidance at the end of the flight (where it left the plan, the touchdown). */
  landing?: BalloonState["landing"];
  /** Out: overfly guidance at the end of the flight (each point's closest approach). */
  overfly?: BalloonState["overfly"];
}
const SNAP_EVERY = 30 * MIN;
/** The autopilot looks up to ~2 h ahead along the schedule (and smooths ±10 min): resume this far before. */
const PREVIEW_MARGIN = 2.5 * H;
/** The last preview per balloon: its draft, snapshots and path (valid while the balloon state is the same). */
const previewSims = new Map<string, { key: string; command: Command; snaps: Snap[]; path: PathPoint[] }>();

/**
 * Earliest time two drafts can make the balloon behave differently: the start of the leg leading to the
 * first point that differs (the autopilot steers for the end of the current leg), the earlier of differing
 * resume / terminate points, or the uplink itself if anything else (manoeuvre, terrain risk, source) differs.
 */
function divergence(a: Command, b: Command, state: BalloonState, deliverAt: number): number {
  if (a.type !== "plan" || b.type !== "plan") return deliverAt;
  // A landing zone: where it branches off depends on the whole plan ahead, so the whole flight is redone.
  // So do overfly points.
  if (a.zone || b.zone || a.zones || b.zones || state.landing || a.pois || b.pois || state.overfly) return deliverAt;
  if (!!a.aggressive !== !!b.aggressive || !!a.terrainRisk !== !!b.terrainRisk || (a.source ?? "manual") !== (b.source ?? "manual") || (a.band ?? 800) !== (b.band ?? 800)) return deliverAt;
  const norm = (c: typeof a) => {
    const x = structuredClone(state);
    x.t = deliverAt;
    applyCommand(x, c);
    return { pts: x.plan!.points, resume: x.plan!.resumeAt ?? Infinity, term: x.terminateAt ?? Infinity };
  };
  const A = norm(a);
  const B = norm(b);
  let t = Infinity;
  const n = Math.min(A.pts.length, B.pts.length);
  let i = 0;
  while (i < n && A.pts[i][0] === B.pts[i][0] && A.pts[i][1] === B.pts[i][1]) i++;
  if (i < A.pts.length || i < B.pts.length) t = i > 0 ? A.pts[i - 1][0] : deliverAt;
  if (A.resume !== B.resume) t = Math.min(t, A.resume, B.resume);
  if (A.term !== B.term) t = Math.min(t, A.term, B.term);
  return Math.max(deliverAt, t);
}

export async function cancelCommand(id: string, commandId: number) {
  const store = getStore();
  const c = (await store.getCommands(id)).find((x) => x.id === commandId);
  if (!c || c.status !== "queued") throw new Error("command is not queued");
  c.status = "cancelled";
  await store.updateCommands([c]);
  const rec = await store.getBalloon(id);
  if (rec) {
    await repredict([rec]);
    await store.saveBalloons([rec]);
  }
}

/** Ground-side settings: prediction horizon and an operator safe floor (null = automatic). */
export async function updateSettings(id: string, body: unknown) {
  const b = body as Record<string, unknown>;
  const store = getStore();
  const rec = await store.getBalloon(id);
  if (!rec) throw new Error("no such balloon");
  if (b.horizonH !== undefined) rec.horizonH = Math.round(num(b.horizonH, 6, 120, NaN));
  if (b.floorOverride !== undefined) {
    if (b.floorOverride === null) rec.floorOverride = null;
    else {
      if (!Array.isArray(b.floorOverride) || b.floorOverride.length < 1 || b.floorOverride.length > 200) throw new Error("floor needs 1–200 points");
      rec.floorOverride = (b.floorOverride as unknown[])
        .map((p) => {
          if (!Array.isArray(p) || p.length !== 2) throw new Error("floor points are [t ms, altitude m]");
          return [clampNum(p[0], 0, 4e12, 0), clampNum(p[1], 0, 40000, 0)] as AltPoint;
        })
        .sort((x, y) => x[0] - y[0]);
    }
  }
  if (rec.state.status !== "landed") await repredict([rec], sharedField(), undefined, Infinity, true);
  await store.saveBalloons([rec]);
  return { horizonH: rec.horizonH ?? DEFAULT_HORIZON_H, floorOverride: rec.floorOverride ?? null };
}

// ---------------------------------------------------------------- launch sites

export interface LaunchSite {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

export async function getSites(): Promise<LaunchSite[]> {
  return (await getStore().getMeta<LaunchSite[]>("launch_sites")) ?? [];
}

export async function saveSite(body: unknown) {
  const b = body as Record<string, unknown>;
  const name = String(b?.name ?? "").trim().slice(0, 60);
  if (!name) throw new Error("site needs a name");
  const site: LaunchSite = { id: `s${Date.now().toString(36)}`, name, lat: num(b.lat, -85, 85, NaN), lon: num(b.lon, -180, 180, NaN) };
  const sites = (await getSites()).filter((x) => x.name.toLowerCase() !== name.toLowerCase());
  sites.push(site);
  await getStore().setMeta("launch_sites", sites.slice(-100));
  return site;
}

export async function deleteSite(id: string) {
  const sites = (await getSites()).filter((x) => x.id !== id);
  await getStore().setMeta("launch_sites", sites);
  return sites;
}

// ---------------------------------------------------------------- views

export async function fleetView() {
  const store = getStore();
  const now = Date.now();
  // Landed balloons stay on the map (greyed) for 10 days after touchdown, then drop off.
  const [all, lastTick, lastWeather, modelRuns] = await Promise.all([
    store.getBalloons({ lite: true }),
    store.getMeta<number>("last_tick"),
    store.getMeta<number>("last_weather"),
    store.getMeta<Record<string, number>>("model_runs"),
  ]);
  // Silent a day and forecast (when last heard) to be down by now: presumed landed there.
  const presumed = new Map(all.map((b) => [b.id, presumedLanding(b.lastPacket?.status ?? b.state.status, b.lastPacket?.t ?? null, b.state.predLanding, now)] as const));
  const balloons = all.filter((b) => {
    const pl = presumed.get(b.id);
    if (pl) return now - pl.t < LANDED_RETENTION_MS;
    if (b.state.status !== "landed") return true;
    const landedAt = b.state.landedAt ?? b.lastPacket?.t ?? b.updatedAt;
    return now - landedAt < LANDED_RETENTION_MS;
  });
  // Whole flights (coarse, every 10 min), capped at 30 days back.
  const since = Math.max(now - 30 * 86400_000, Math.min(now, ...balloons.map((b) => b.launchedAt)));
  const tracks = await store.getCoarseTracks(balloons.map((b) => b.id), since);
  const byId = new Map<string, [number, number][]>();
  for (const p of tracks) {
    if (p.t > now) continue; // radiosondes run ahead of the clock
    if (!byId.has(p.balloonId)) byId.set(p.balloonId, []);
    byId.get(p.balloonId)!.push([+p.lat.toFixed(3), +p.lon.toFixed(3)]);
  }
  return {
    now: Date.now(),
    lastTick,
    lastWeather,
    modelRuns,
    balloons: balloons.map((b) => {
      const tr = byId.get(b.id) ?? [];
      // What the ground last heard: the latest packet (balloons on a low battery talk less often).
      const pk = b.lastPacket;
      const at = pk && pk.t <= now ? pk : b.state.t <= now ? b.state : null;
      if (at) tr.push([+at.lat.toFixed(3), +at.lon.toFixed(3)]);
      const batteryPct = pk?.batteryPct ?? (100 * b.power.batteryWh) / b.power.capacityWh;
      const status = pk?.status ?? b.state.status;
      const alt = pk?.alt ?? b.state.alt;
      const floor = pk?.floor ?? b.state.floor;
      // Marker colour: red below the safe floor (not during the launch climb, which starts below it),
      // yellow on a low battery (< 20 %: talking less), green otherwise.
      const pl = presumed.get(b.id);
      if (pl) {
        tr.push([+pl.lat.toFixed(3), +pl.lon.toFixed(3)]);
        return {
          id: b.id,
          status: "landed",
          presumed: true,
          lat: pl.lat,
          lon: pl.lon,
          alt: 0,
          vz: 0,
          batteryPct: Math.round(batteryPct),
          health: null,
          linkMin: pk?.linkMin ?? 1,
          ballast: b.lastPacket?.ballast ?? b.state.ballast,
          launchedAt: b.launchedAt,
          packetAt: b.lastPacket?.t ?? null,
          landedAt: pl.t,
          track: tr,
        };
      }
      const health: "ok" | "low" | "floor" | null =
        status === "landed" || status === "terminated" ? null : status !== "ascending" && floor != null && alt < floor ? "floor" : batteryPct < LINK_SAVE_PCT ? "low" : "ok";
      return {
        id: b.id,
        status,
        lat: pk?.lat ?? b.state.lat,
        lon: pk?.lon ?? b.state.lon,
        alt,
        vz: pk?.vz ?? b.state.vz,
        batteryPct: Math.round(batteryPct),
        health,
        linkMin: pk?.linkMin ?? 1,
        ballast: b.lastPacket?.ballast ?? b.state.ballast,
        launchedAt: b.launchedAt,
        packetAt: b.lastPacket?.t ?? null,
        landedAt: b.state.landedAt ?? (b.state.status === "landed" ? (b.lastPacket?.t ?? b.updatedAt) : null),
        track: tr,
        frames: b.lastPacket?.frames?.map((f) => [f[0], f[1], f[2], f[3], f[4]] as [number, number, number, number, number]),
      };
    }),
  };
}

/**
 * The detail as the public sees it: no overfly points and no landing zone (operator-only), neither in the
 * state (the zone, where it leaves the plan, the predicted touchdown) nor in the commands.
 */
export function publicDetail<T extends { state: BalloonState; commands: CommandRecord[] }>(d: T): T {
  const { overfly: _o, landing: _l, ...state } = d.state;
  const commands = d.commands.map((c) => {
    if ((c.command.type === "plan" && (c.command.pois || c.command.zone)) || c.command.type === "land") {
      const { pois: _p, zone: _z, zones: _zs, ...command } = c.command as Command & { pois?: unknown; zone?: unknown; zones?: unknown };
      return { ...c, command: command as Command };
    }
    return c;
  });
  return { ...d, state, commands };
}

/** Remove a balloon for good (track and commands too). Waits out a running tick so it can't save it back. */
export async function deleteBalloon(id: string) {
  const store = getStore();
  if (!(await store.getBalloon(id))) throw new Error(`no balloon ${id}`);
  const until = Date.now() + 50_000;
  while (!(await store.tryLock("tick", 55_000))) {
    if (Date.now() > until) throw new Error("the fleet is busy; try again in a minute");
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  try {
    await store.deleteBalloon(id);
  } finally {
    await store.unlock("tick");
  }
  return { ok: true, id };
}

/** ops: the operator (ops token) also gets the overfly points. */
export async function balloonDetail(id: string, ops = false) {
  const store = getStore();
  const rec = await store.getBalloon(id);
  if (!rec) return null;
  // The whole flight (up to 30 days) so it can be replayed, landed or still flying: every fix for a landed
  // flight; in flight, every fix over the last 48 h and the 10-minute fixes before that.
  const landed = rec.state.status === "landed";
  const from = Math.max(rec.launchedAt, rec.state.t - 30 * 86400_000) - 60_000;
  const recent = rec.state.t - 48 * 3600_000;
  const track = landed || from >= recent
    ? await store.getTrack(id, from)
    : [...(await store.getTrack(id, from, true)).filter((p) => p.t < recent), ...(await store.getTrack(id, recent))];
  const commands = await store.getCommands(id);

  // Wind column by model at the balloon's position, for the flight-control desk.
  const field = sharedField();
  let windColumn: { level: number; z: number; models: Record<string, { spd: number; dir: number }>; median: { spd: number; dir: number } }[] = [];
  try {
    const keys = field.keysFor("truth", rec.state.lat, rec.state.lon);
    await field.ensure(keys, rec.state.t);
    const models = field.modelsAt(rec.state.lat, rec.state.lon);
    const med = field.column("truth", rec.state.lat, rec.state.lon, rec.state.t, "median");
    const per = Object.fromEntries(models.map((m) => [m, field.column("truth", rec.state.lat, rec.state.lon, rec.state.t, m)]));
    const sd = (u: number, v: number) => ({ spd: +Math.hypot(u, v).toFixed(1), dir: Math.round(((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360) });
    if (med) {
      windColumn = med.z.map((z, i) => {
        const level = Math.round(med.P[i] / 100);
        const m: Record<string, { spd: number; dir: number }> = {};
        for (const [id2, c] of Object.entries(per)) {
          const j = c?.P.findIndex((p) => Math.round(p / 100) === level) ?? -1;
          if (c && j >= 0) m[id2] = sd(c.u[j], c.v[j]);
        }
        return { level, z: Math.round(z), models: m, median: sd(med.u[i], med.v[i]) };
      });
    }
  } catch (e) {
    console.error("wind column failed:", (e as Error).message);
  }

  const d = {
    ...rec,
    track: track.map((p) => [p.t, +p.lat.toFixed(4), +p.lon.toFixed(4), Math.round(p.alt), +p.vz.toFixed(2)]),
    commands,
    windColumn,
  };
  return ops ? d : publicDetail(d);
}
