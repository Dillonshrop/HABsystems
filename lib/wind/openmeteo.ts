import { GLOBAL_MODELS, LEVELS, modelsFor, PRED_LEVELS, predChainFor, PREDICTION_MODEL, type ModelDef } from "./models";

const WX_LEVELS = LEVELS.filter((l) => l >= 200); // where cloud and precipitation happen
import type { WindNode } from "./types";
import { lambertIndexer } from "../wx/grib";
import { HRRR_GRID } from "../wx/models";
import { blockUntil, refusal, spend, type Tier } from "./ledger";

const hrrrIndex = lambertIndexer(HRRR_GRID);
/** Inside HRRR's actual (Lambert conformal) grid, a few cells in from the edge. */
function inHrrr(lat: number, lon: number) {
  const [i, j] = hrrrIndex(lat, lon);
  const m = 10;
  return i >= m && j >= m && i <= HRRR_GRID.nx - 1 - m && j <= HRRR_GRID.ny - 1 - m;
}
/** Forecast chain at a node: the rectangle test in models.ts, refined by HRRR's real grid outline. */
function chainAt(lat: number, lon: number) {
  return predChainFor(lat, lon).filter((m) => m.id !== "ncep_hrrr_conus" || inHrrr(lat, lon));
}

const KEY = process.env.OPEN_METEO_API_KEY;
const BASE = KEY ? "https://customer-api.open-meteo.com" : "https://api.open-meteo.com";
const BATCH = 40;

export type NodeKind = "truth" | "pred" | "sugg";
/** truth: multi-model actual winds; pred: HRRR→ECMWF·GFS·ICON forecast (prediction and suggestions); sugg: unused. */
export const GRID = { truth: 1, pred: 3, sugg: 3 } as const; // degrees
export const PRED_FORECAST_HOURS = 123; // up to a 120 h prediction horizon

export function nodeKey(kind: NodeKind, lat: number, lon: number) {
  return `${kind}:${GRID[kind]}:${lat}:${lon}`;
}

export function parseKey(key: string) {
  const [kind, , lat, lon] = key.split(":");
  return { kind: kind as NodeKind, lat: Number(lat), lon: Number(lon) };
}

function round1(x: number | null | undefined) {
  return x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10;
}

/**
 * Per-instance request budget (Open-Meteo weighs a request by locations × ⌈variables/10⌉; the free tier
 * allows 600 per minute). Requests that would exceed it are skipped, and callers fall back to cached data.
 */
const BUDGET_PER_MIN = KEY ? 5000 : 450;
const spent: { at: number; w: number }[] = [];
export class RateLimited extends Error {}
function take(weight: number) {
  const now = Date.now();
  while (spent.length && now - spent[0].at > 60_000) spent.shift();
  const used = spent.reduce((a, x) => a + x.w, 0);
  if (used + weight > BUDGET_PER_MIN) throw new RateLimited(`request budget exhausted (${used}/${BUDGET_PER_MIN} this minute)`);
  spent.push({ at: now, w: weight });
}
let blockedUntil = 0;
/** Share of this minute's request budget still free (0..1); background users (the wind map) leave the rest to the sim. */
export function budgetFree() {
  const now = Date.now();
  if (now < blockedUntil) return 0;
  const used = spent.filter((x) => now - x.at <= 60_000).reduce((a, x) => a + x.w, 0);
  return Math.max(0, 1 - used / BUDGET_PER_MIN);
}

async function getJson(url: string, weight: number, tier: Tier, tries = 2): Promise<unknown> {
  if (Date.now() < blockedUntil) throw new RateLimited("Open-Meteo rate limit, backing off");
  // The free tier's hourly and daily allowances, shared across instances and kept for the live flight first.
  if (!KEY) {
    const no = await refusal(tier, weight);
    if (no) throw new RateLimited(no);
  }
  take(weight);
  spend(weight, tier);
  for (let i = 0; ; i++) {
    const res = await fetch(url, { cache: "no-store" });
    if (res.ok) return res.json();
    if (res.status === 429) {
      const body = await res.clone().text();
      blockedUntil = Date.now() + (/hourly/i.test(body) ? 10 * 60_000 : /daily/i.test(body) ? 60 * 60_000 : 60_000);
      await blockUntil(blockedUntil);
      throw new RateLimited(`Open-Meteo 429: ${(await res.text()).slice(0, 120)}`);
    }
    if (i >= tries - 1 || res.status < 500) throw new Error(`Open-Meteo ${res.status}: ${(await res.text()).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
}

interface OMLocation {
  hourly: Record<string, (number | null)[]> & { time: number[] };
}

/**
 * Fetch grid nodes. Truth nodes get every global model plus any regional model covering them
 * (for the multi-model median); forecast nodes get the HRRR→ECMWF·GFS·ICON chain merged into one series.
 */
/** tier: whose budget it comes from (default: live for actual winds, forecast for the rest). */
export async function fetchNodes(keys: string[], tier?: Tier): Promise<WindNode[]> {
  const groups = new Map<string, { models: ModelDef[]; keys: string[] }>();
  for (const key of keys) {
    const { kind, lat, lon } = parseKey(key);
    const models = kind === "truth" ? modelsFor(lat, lon) : chainAt(lat, lon);
    const sig = `${kind}|${models.map((m) => m.id).join(",")}`;
    if (!groups.has(sig)) groups.set(sig, { models, keys: [] });
    groups.get(sig)!.keys.push(key);
  }

  // Returns what it could fetch; stops at the request budget (callers keep using cached nodes).
  const out: WindNode[] = [];
  try {
    for (const [sig, g] of groups) {
      const kind = sig.split("|")[0] as NodeKind;
      // Forecast batches make one request per chain model, so they're smaller to fit the per-minute budget.
      const size = kind === "truth" ? BATCH : 15;
      for (let i = 0; i < g.keys.length; i += size) {
        const batch = g.keys.slice(i, i + size).map(parseKey);
        out.push(...(await fetchBatch(kind, batch, g.models, tier ?? (kind === "truth" ? "live" : "forecast"))));
      }
    }
  } catch (e) {
    if (!(e instanceof RateLimited) || !out.length) throw e;
    console.warn(`fetchNodes: ${(e as Error).message}; got ${out.length}/${keys.length}`);
  }
  return out;
}

function buildUrl(pts: { lat: number; lon: number }[], models: ModelDef[], vars: string[], kind: NodeKind) {
  const url = new URL(`${BASE}/v1/forecast`);
  url.searchParams.set("latitude", pts.map((p) => p.lat).join(","));
  url.searchParams.set("longitude", pts.map((p) => p.lon).join(","));
  url.searchParams.set("hourly", vars.join(","));
  url.searchParams.set("models", models.map((m) => m.id).join(","));
  url.searchParams.set("wind_speed_unit", "ms");
  url.searchParams.set("timeformat", "unixtime");
  url.searchParams.set("past_hours", "3");
  url.searchParams.set("forecast_hours", kind === "truth" ? "12" : String(PRED_FORECAST_HOURS));
  url.searchParams.set("cell_selection", "nearest");
  if (KEY) url.searchParams.set("apikey", KEY);
  return url.toString();
}

async function getLocations(url: string, weight: number, tier: Tier) {
  const json = await getJson(url, weight, tier);
  return (Array.isArray(json) ? json : [json]) as OMLocation[];
}

/**
 * Two requests per batch to keep API weight down: GFS with wind + temperature + geopotential height,
 * then the other models with wind only.
 */
async function fetchBatch(kind: NodeKind, pts: { lat: number; lon: number }[], models: ModelDef[], tier: Tier) {
  if (kind !== "truth") return fetchChainBatch(kind, pts, models, tier);
  const gfs = GLOBAL_MODELS[0];
  const others = models.filter((m) => m.id !== gfs.id);
  const windVars = LEVELS.flatMap((l) => [`wind_speed_${l}hPa`, `wind_direction_${l}hPa`]);
  const thermoVars = LEVELS.flatMap((l) => [`temperature_${l}hPa`, `geopotential_height_${l}hPa`]);
  // Humidity and cloud only where weather happens (troposphere / lower stratosphere).
  const moistVars = WX_LEVELS.flatMap((l) => [`relative_humidity_${l}hPa`, `cloud_cover_${l}hPa`]);
  const surfaceVars = ["precipitation", "cape"];
  const gfsVars = [...windVars, ...thermoVars, ...moistVars, ...surfaceVars];
  const w = (n: number) => pts.length * Math.ceil(n / 10);

  const gfsLocs = await getLocations(buildUrl(pts, [gfs], gfsVars, kind), w(gfsVars.length), tier);
  const otherLocs = others.length ? await getLocations(buildUrl(pts, others, windVars, kind), w(windVars.length * others.length), tier) : [];
  const now = Date.now();

  return gfsLocs.map((gloc, idx): WindNode => {
    const times = gloc.hourly.time;
    const tIndex = new Map(times.map((t, i) => [t, i]));
    const levelSeries = (h: OMLocation["hourly"], v: string, suffix: string) =>
      LEVELS.map((l) => h[`${v}_${l}hPa${suffix}`] ?? []);

    const toUV = (h: OMLocation["hourly"], suffix: string) => {
      const spd = levelSeries(h, "wind_speed", suffix);
      const dir = levelSeries(h, "wind_direction", suffix);
      const u: (number | null)[][] = times.map(() => LEVELS.map(() => null));
      const v: (number | null)[][] = times.map(() => LEVELS.map(() => null));
      let any = false;
      h.time.forEach((t, hi) => {
        const ti = tIndex.get(t);
        if (ti === undefined) return;
        for (let li = 0; li < LEVELS.length; li++) {
          const s = spd[li][hi];
          const d = dir[li][hi];
          if (s == null || d == null) continue;
          const rad = (d * Math.PI) / 180; // meteorological: direction the wind comes FROM
          u[ti][li] = round1(-s * Math.sin(rad));
          v[ti][li] = round1(-s * Math.cos(rad));
          any = true;
        }
      });
      return any ? { u, v } : null;
    };

    const modelsOut: WindNode["models"] = {};
    const g = toUV(gloc.hourly, "");
    if (g) modelsOut[gfs.id] = g;
    const oloc = otherLocs[idx];
    if (oloc) {
      for (const m of others) {
        const suffix = others.length === 1 ? "" : `_${m.id}`;
        const mv = toUV(oloc.hourly, suffix);
        if (mv) modelsOut[m.id] = mv;
      }
    }

    const byTime = (perLevel: (number | null)[][], f: (x: number) => number) =>
      times.map((_, ti) => perLevel.map((arr) => (arr[ti] == null ? null : f(arr[ti] as number))));

    const p = pts[idx];
    return {
      key: nodeKey(kind, p.lat, p.lon),
      kind,
      lat: p.lat,
      lon: p.lon,
      fetchedAt: now,
      times,
      levels: LEVELS,
      gph: byTime(levelSeries(gloc.hourly, "geopotential_height", ""), Math.round),
      temp: byTime(levelSeries(gloc.hourly, "temperature", ""), (x) => Math.round((x + 273.15) * 10) / 10),
      rh: byTime(levelSeries(gloc.hourly, "relative_humidity", ""), Math.round),
      cloud: byTime(levelSeries(gloc.hourly, "cloud_cover", ""), Math.round),
      precip: times.map((_, ti) => round1(gloc.hourly.precipitation?.[ti])),
      cape: times.map((_, ti) => (gloc.hourly.cape?.[ti] == null ? null : Math.round(gloc.hourly.cape[ti] as number))),
      models: modelsOut,
    };
  });
}

/** Latest run availability time (ms) per model, from Open-Meteo metadata. */
export async function fetchModelRuns(models: ModelDef[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  await Promise.all(
    models.map(async (m) => {
      for (let attempt = 0; attempt < 2 && !out[m.id]; attempt++) {
        try {
          const res = await fetch(`https://api.open-meteo.com/data/${m.meta}/static/meta.json`, { cache: "no-store" });
          if (!res.ok) continue;
          const j = (await res.json()) as { last_run_availability_time?: number };
          if (j.last_run_availability_time) out[m.id] = j.last_run_availability_time * 1000;
        } catch {
          /* metadata is advisory; a failure just means no refresh signal for that model this poll */
        }
      }
    }),
  );
  return out;
}

/** Terrain height (m) from Open-Meteo's 90 m DEM. */
export async function fetchElevation(lat: number, lon: number): Promise<number> {
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`, { cache: "no-store" });
    const j = (await res.json()) as { elevation?: number[] };
    return Math.max(0, j.elevation?.[0] ?? 0);
  } catch {
    return 0;
  }
}

/** Terrain heights for many points at once (Open-Meteo accepts up to 100 per call). */
export async function fetchElevations(pts: { lat: number; lon: number }[]): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < pts.length; i += 100) {
    const b = pts.slice(i, i + 100);
    try {
      const res = await fetch(
        `https://api.open-meteo.com/v1/elevation?latitude=${b.map((p) => p.lat.toFixed(3)).join(",")}&longitude=${b.map((p) => p.lon.toFixed(3)).join(",")}`,
        { cache: "no-store" },
      );
      const j = (await res.json()) as { elevation?: number[] };
      b.forEach((_, k) => out.push(Math.max(0, j.elevation?.[k] ?? 0)));
    } catch {
      b.forEach(() => out.push(0));
    }
  }
  return out;
}


type Grid = (number | null)[][]; // [time][level over LEVELS]
/** Global models whose winds join ECMWF's in the long-range forecast consensus. */
const CONSENSUS_EXTRA: ModelDef[] = GLOBAL_MODELS.filter((m) => m.id !== "ecmwf_ifs025");

const med = (xs: number[]) => {
  const a = [...xs].sort((p, q) => p - q);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]);
};

/** Replace the global tier's winds by the per-level median of it and the extra models (where they have data). */
function consensus(u: Grid, v: Grid, times: number[], h: OMLocation["hourly"], extra: ModelDef[]) {
  const tIndex = new Map(h.time.map((t, i) => [t, i]));
  times.forEach((t, ti) => {
    const hi = tIndex.get(t);
    if (hi === undefined) return;
    LEVELS.forEach((l, li) => {
      const us: number[] = [];
      const vs: number[] = [];
      if (u[ti][li] != null && v[ti][li] != null) {
        us.push(u[ti][li] as number);
        vs.push(v[ti][li] as number);
      }
      for (const m of extra) {
        const sfx = extra.length === 1 ? "" : `_${m.id}`;
        const sp = h[`wind_speed_${l}hPa${sfx}`]?.[hi];
        const dir = h[`wind_direction_${l}hPa${sfx}`]?.[hi];
        if (sp == null || dir == null) continue;
        const rad = (dir * Math.PI) / 180;
        us.push(-sp * Math.sin(rad));
        vs.push(-sp * Math.cos(rad));
      }
      if (us.length < 2) return;
      u[ti][li] = round1(med(us));
      v[ti][li] = round1(med(vs));
    });
  });
}

const BLEND_H = 6; // hours over which a higher-priority model hands over to the next at the end of its run

/** Fill gaps between published levels (e.g. 70 hPa between 100 and 50) linearly in log-pressure. */
function fillLevels(g: Grid) {
  const lp = LEVELS.map((l) => Math.log(l));
  for (const row of g) {
    for (let li = 0; li < row.length; li++) {
      if (row[li] != null) continue;
      let a = li - 1;
      while (a >= 0 && row[a] == null) a--;
      let b = li + 1;
      while (b < row.length && row[b] == null) b++;
      if (a < 0 || b >= row.length) continue;
      const f = (lp[li] - lp[a]) / (lp[b] - lp[a]);
      row[li] = Math.round(((row[a] as number) + f * ((row[b] as number) - (row[a] as number))) * 10) / 10;
    }
  }
  return g;
}

/**
 * Forecast nodes: one request per model in the chain (each asking only for the levels it publishes),
 * then a per-hour, per-level merge taking the first model in priority order that has a value: HRRR for
 * as long as its run goes (inside its domain), ECMWF after that and everywhere else.
 */
async function fetchChainBatch(kind: NodeKind, pts: { lat: number; lon: number }[], models: ModelDef[], tier: Tier) {
  const w = (n: number) => pts.length * Math.ceil(n / 10);
  const per: { locs: OMLocation[] }[] = [];
  for (const m of models) {
    const lv = PRED_LEVELS[m.id] ?? LEVELS;
    const vars = [
      ...lv.flatMap((l) => [`wind_speed_${l}hPa`, `wind_direction_${l}hPa`, `temperature_${l}hPa`, `geopotential_height_${l}hPa`]),
      ...lv.filter((l) => l >= 200).flatMap((l) => [`relative_humidity_${l}hPa`, `cloud_cover_${l}hPa`]),
      "precipitation",
      "cape",
    ];
    try {
      per.push({ locs: await getLocations(buildUrl(pts, [m], vars, kind), w(vars.length), tier) });
    } catch (e) {
      // A higher-priority model that refuses these points (e.g. "no data for this location") is skipped;
      // the global model at the end of the chain must succeed.
      if (m === models[models.length - 1] || e instanceof RateLimited) throw e;
      console.warn(`forecast chain: ${m.id} skipped for ${pts.length} nodes: ${(e as Error).message.slice(0, 100)}`);
    }
  }
  // Beyond the regional model: the consensus of the global models (per-level median of ECMWF, GFS and
  // ICON winds), what the actual winds come out as, rather than one model's drift days out. One extra
  // request (winds only) for the other two.
  const extra = CONSENSUS_EXTRA.filter((m) => !models.some((x) => x.id === m.id));
  const extraVars = LEVELS.flatMap((l) => [`wind_speed_${l}hPa`, `wind_direction_${l}hPa`]);
  let extraLocs: OMLocation[] = [];
  if (extra.length) {
    try {
      extraLocs = await getLocations(buildUrl(pts, extra, extraVars, kind), w(extraVars.length * extra.length), tier);
    } catch (e) {
      if (e instanceof RateLimited) throw e;
      console.warn(`forecast consensus: ${extra.map((m) => m.id).join("+")} skipped: ${(e as Error).message.slice(0, 100)}`);
    }
  }
  const now = Date.now();
  const base = per[per.length - 1].locs; // the global model sets the time axis
  return base.map((bloc, idx): WindNode => {
    const times = bloc.hourly.time;
    const nT = times.length;
    const empty = (): Grid => times.map(() => LEVELS.map(() => null));
    const fields = ["u", "v", "T", "z", "rh", "cloud"] as const;
    const merged: Record<(typeof fields)[number], Grid> = { u: empty(), v: empty(), T: empty(), z: empty(), rh: empty(), cloud: empty() };
    const precip: (number | null)[] = times.map(() => null);
    const cape: (number | null)[] = times.map(() => null);
    // Lowest priority first; each higher model overwrites where it has data, easing in over the last
    // hours of its run so the hand-over (e.g. HRRR's end at +18/48 h) has no step.
    for (const { locs } of [...per].reverse()) {
      const h = locs[idx]?.hourly;
      if (!h) continue;
      const tIndex = new Map(h.time.map((t, i) => [t, i]));
      const g: Record<(typeof fields)[number], Grid> = { u: empty(), v: empty(), T: empty(), z: empty(), rh: empty(), cloud: empty() };
      const gp: (number | null)[] = times.map(() => null);
      const gc: (number | null)[] = times.map(() => null);
      for (let ti = 0; ti < nT; ti++) {
        const hi = tIndex.get(times[ti]);
        if (hi === undefined) continue;
        LEVELS.forEach((l, li) => {
          const sp = h[`wind_speed_${l}hPa`]?.[hi];
          const dir = h[`wind_direction_${l}hPa`]?.[hi];
          if (sp != null && dir != null) {
            const rad = (dir * Math.PI) / 180; // meteorological: direction the wind comes FROM
            g.u[ti][li] = round1(-sp * Math.sin(rad));
            g.v[ti][li] = round1(-sp * Math.cos(rad));
          }
          const T = h[`temperature_${l}hPa`]?.[hi];
          if (T != null) g.T[ti][li] = Math.round((T + 273.15) * 10) / 10;
          const z = h[`geopotential_height_${l}hPa`]?.[hi];
          if (z != null) g.z[ti][li] = Math.round(z);
          const rh = h[`relative_humidity_${l}hPa`]?.[hi];
          if (rh != null) g.rh[ti][li] = Math.round(rh);
          const cl = h[`cloud_cover_${l}hPa`]?.[hi];
          if (cl != null) g.cloud[ti][li] = Math.round(cl);
        });
        gp[ti] = h.precipitation?.[hi] ?? null;
        gc[ti] = h.cape?.[hi] ?? null;
      }
      for (const k of ["u", "v", "T", "z"] as const) fillLevels(g[k]);
      if (locs === base && extraLocs[idx]) consensus(g.u, g.v, times, extraLocs[idx].hourly, extra);
      let last = -1;
      g.u.forEach((row, ti) => row.some((x) => x != null) && (last = ti));
      const weight = (ti: number) => Math.min(1, (last - ti + 1) / BLEND_H);
      const mix = (lo: number | null, hi: number | null, ti: number) =>
        hi == null ? lo : lo == null ? hi : lo + weight(ti) * (hi - lo);
      for (const k of fields) {
        for (let ti = 0; ti < nT; ti++) for (let li = 0; li < LEVELS.length; li++) {
          const x = mix(merged[k][ti][li], g[k][ti][li], ti);
          merged[k][ti][li] = x == null ? null : k === "u" || k === "v" || k === "T" ? Math.round(x * 10) / 10 : Math.round(x);
        }
      }
      for (let ti = 0; ti < nT; ti++) {
        precip[ti] = round1(mix(precip[ti], gp[ti], ti));
        const c = mix(cape[ti], gc[ti], ti);
        cape[ti] = c == null ? null : Math.round(c);
      }
    }
    const p = pts[idx];
    return {
      key: nodeKey(kind, p.lat, p.lon),
      kind,
      lat: p.lat,
      lon: p.lon,
      fetchedAt: now,
      times,
      levels: LEVELS,
      gph: merged.z,
      temp: merged.T,
      rh: merged.rh,
      cloud: merged.cloud,
      precip,
      cape,
      models: { [PREDICTION_MODEL.id]: { u: merged.u, v: merged.v } },
      sources: [...models.map((m) => m.id), ...(extraLocs[idx] ? extra.map((m) => m.id) : [])],
    };
  });
}
