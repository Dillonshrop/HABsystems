import { GLOBAL_MODELS, LEVELS, modelsFor, PREDICTION_MODEL, type ModelDef } from "./models";

const WX_LEVELS = LEVELS.filter((l) => l >= 200); // where cloud and precipitation happen
import type { WindNode } from "./types";

const KEY = process.env.OPEN_METEO_API_KEY;
const BASE = KEY ? "https://customer-api.open-meteo.com" : "https://api.open-meteo.com";
const BATCH = 40;

export type NodeKind = "truth" | "pred" | "sugg";
/** truth: multi-model actual winds; pred: GFS forecast (prediction and suggestions); sugg: winds-only GFS (unused). */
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

async function getJson(url: string, weight: number, tries = 2): Promise<unknown> {
  if (Date.now() < blockedUntil) throw new RateLimited("Open-Meteo rate limit, backing off");
  take(weight);
  for (let i = 0; ; i++) {
    const res = await fetch(url, { cache: "no-store" });
    if (res.ok) return res.json();
    if (res.status === 429) {
      const body = await res.clone().text();
      blockedUntil = Date.now() + (/hourly/i.test(body) ? 10 * 60_000 : /daily/i.test(body) ? 60 * 60_000 : 60_000);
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
 * (for the multi-model median); prediction nodes get GFS only.
 */
export async function fetchNodes(keys: string[]): Promise<WindNode[]> {
  const groups = new Map<string, { models: ModelDef[]; keys: string[] }>();
  for (const key of keys) {
    const { kind, lat, lon } = parseKey(key);
    const models = kind === "truth" ? modelsFor(lat, lon) : [PREDICTION_MODEL];
    const sig = `${kind}|${models.map((m) => m.id).join(",")}`;
    if (!groups.has(sig)) groups.set(sig, { models, keys: [] });
    groups.get(sig)!.keys.push(key);
  }

  // Returns what it could fetch; stops at the request budget (callers keep using cached nodes).
  const out: WindNode[] = [];
  try {
    for (const [sig, g] of groups) {
      const kind = sig.split("|")[0] as NodeKind;
      for (let i = 0; i < g.keys.length; i += BATCH) {
        const batch = g.keys.slice(i, i + BATCH).map(parseKey);
        out.push(...(await fetchBatch(kind, batch, g.models)));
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

async function getLocations(url: string, weight: number) {
  const json = await getJson(url, weight);
  return (Array.isArray(json) ? json : [json]) as OMLocation[];
}

/**
 * Two requests per batch to keep API weight down: GFS with wind + temperature + geopotential height,
 * then the other models with wind only.
 */
async function fetchBatch(kind: NodeKind, pts: { lat: number; lon: number }[], models: ModelDef[]) {
  const gfs = GLOBAL_MODELS[0];
  const others = models.filter((m) => m.id !== gfs.id);
  const windVars = LEVELS.flatMap((l) => [`wind_speed_${l}hPa`, `wind_direction_${l}hPa`]);
  const thermoVars = LEVELS.flatMap((l) => [`temperature_${l}hPa`, `geopotential_height_${l}hPa`]);
  // Humidity and cloud only where weather happens (troposphere / lower stratosphere).
  const moistVars = kind === "sugg" ? [] : WX_LEVELS.flatMap((l) => [`relative_humidity_${l}hPa`, `cloud_cover_${l}hPa`]);
  const surfaceVars = kind === "sugg" ? [] : ["precipitation", "cape"];
  const gfsVars = [...windVars, ...thermoVars, ...moistVars, ...surfaceVars];
  const w = (n: number) => pts.length * Math.ceil(n / 10);

  const gfsLocs = await getLocations(buildUrl(pts, [gfs], gfsVars, kind), w(gfsVars.length));
  const otherLocs = others.length ? await getLocations(buildUrl(pts, others, windVars, kind), w(windVars.length * others.length)) : [];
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
      ...(kind === "sugg"
        ? {}
        : {
            rh: byTime(levelSeries(gloc.hourly, "relative_humidity", ""), Math.round),
            cloud: byTime(levelSeries(gloc.hourly, "cloud_cover", ""), Math.round),
            precip: times.map((_, ti) => round1(gloc.hourly.precipitation?.[ti])),
            cape: times.map((_, ti) => (gloc.hourly.cape?.[ti] == null ? null : Math.round(gloc.hourly.cape[ti] as number))),
          }),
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

/**
 * Hourly surface precipitation (mm/h) from one model on a set of points: { times (s), values[point][time] }.
 * Weight = number of points. Used for the planner's model precipitation overlay.
 */
export async function fetchPrecip(pts: { lat: number; lon: number }[], model: string, hours: number) {
  const url = new URL(`${BASE}/v1/forecast`);
  url.searchParams.set("latitude", pts.map((p) => p.lat).join(","));
  url.searchParams.set("longitude", pts.map((p) => p.lon).join(","));
  url.searchParams.set("hourly", "precipitation");
  url.searchParams.set("models", model);
  url.searchParams.set("timeformat", "unixtime");
  url.searchParams.set("forecast_hours", String(Math.min(PRED_FORECAST_HOURS, Math.max(1, Math.round(hours)))));
  url.searchParams.set("cell_selection", "nearest");
  if (KEY) url.searchParams.set("apikey", KEY);
  const locs = await getLocations(url.toString(), pts.length);
  const times = locs[0]?.hourly.time ?? [];
  return { times, values: locs.map((l) => (l.hourly.precipitation ?? []) as (number | null)[]) };
}
