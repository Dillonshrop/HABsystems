import { GLOBAL_MODELS, LEVELS, modelsFor, PREDICTION_MODEL, type ModelDef } from "./models";
import type { WindNode } from "./types";

const KEY = process.env.OPEN_METEO_API_KEY;
const BASE = KEY ? "https://customer-api.open-meteo.com" : "https://api.open-meteo.com";
const BATCH = 40;

export const GRID = { truth: 1, pred: 2 } as const; // degrees

export function nodeKey(kind: "truth" | "pred", lat: number, lon: number) {
  return `${kind}:${GRID[kind]}:${lat}:${lon}`;
}

export function parseKey(key: string) {
  const [kind, , lat, lon] = key.split(":");
  return { kind: kind as "truth" | "pred", lat: Number(lat), lon: Number(lon) };
}

function round1(x: number | null | undefined) {
  return x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10;
}

async function getJson(url: string, tries = 3): Promise<unknown> {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { cache: "no-store" });
    if (res.ok) return res.json();
    if (i >= tries - 1 || (res.status !== 429 && res.status < 500)) {
      throw new Error(`Open-Meteo ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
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

  const out: WindNode[] = [];
  for (const [sig, g] of groups) {
    const kind = sig.split("|")[0] as "truth" | "pred";
    for (let i = 0; i < g.keys.length; i += BATCH) {
      const batch = g.keys.slice(i, i + BATCH).map(parseKey);
      out.push(...(await fetchBatch(kind, batch, g.models)));
    }
  }
  return out;
}

function buildUrl(pts: { lat: number; lon: number }[], models: ModelDef[], vars: string[], kind: "truth" | "pred") {
  const url = new URL(`${BASE}/v1/forecast`);
  url.searchParams.set("latitude", pts.map((p) => p.lat).join(","));
  url.searchParams.set("longitude", pts.map((p) => p.lon).join(","));
  url.searchParams.set("hourly", vars.join(","));
  url.searchParams.set("models", models.map((m) => m.id).join(","));
  url.searchParams.set("wind_speed_unit", "ms");
  url.searchParams.set("timeformat", "unixtime");
  url.searchParams.set("past_hours", "3");
  url.searchParams.set("forecast_hours", kind === "truth" ? "12" : "40");
  url.searchParams.set("cell_selection", "nearest");
  if (KEY) url.searchParams.set("apikey", KEY);
  return url.toString();
}

async function getLocations(url: string) {
  const json = await getJson(url);
  return (Array.isArray(json) ? json : [json]) as OMLocation[];
}

/**
 * Two requests per batch to keep API weight down: GFS with wind + temperature + geopotential height,
 * then the other models with wind only.
 */
async function fetchBatch(kind: "truth" | "pred", pts: { lat: number; lon: number }[], models: ModelDef[]) {
  const gfs = GLOBAL_MODELS[0];
  const others = models.filter((m) => m.id !== gfs.id);
  const windVars = LEVELS.flatMap((l) => [`wind_speed_${l}hPa`, `wind_direction_${l}hPa`]);
  const thermoVars = LEVELS.flatMap((l) => [`temperature_${l}hPa`, `geopotential_height_${l}hPa`]);

  const gfsLocs = await getLocations(buildUrl(pts, [gfs], [...windVars, ...thermoVars], kind));
  const otherLocs = others.length ? await getLocations(buildUrl(pts, others, windVars, kind)) : [];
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
