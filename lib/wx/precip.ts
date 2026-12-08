import { getStore } from "../store";
import { fetchPrecip, PRED_FORECAST_HOURS, RateLimited } from "../wind/openmeteo";

/**
 * Model precipitation for the planner's time scrubber, on fixed global tiles (20° × 30°, 1.5° spacing)
 * so the map can draw every tile in view:
 * ECMWF IFS everywhere, plus HRRR over CONUS (the client uses HRRR where it has data for the hour and
 * ECMWF beyond HRRR's run length or outside the US). Windows are snapped to a fixed grid so every
 * client and instance shares them, and refreshed every 3 hours.
 */

export const WIN_LAT = 10; // tile half-height, degrees
export const WIN_LON = 15; // tile half-width, degrees
export const WIN_STEP = 1.5; // degrees between points (15 × 21 = 315 points a tile)
const REFRESH_MS = 4 * 3600_000;
const CONUS = { s: 24, n: 50, w: -125, e: -67 }; // safely inside the HRRR domain

export interface PrecipGrid {
  model: string;
  lats: number[];
  lons: number[]; // unwrapped (may exceed ±180), matching the window centre
  times: number[]; // ms
  /** [time][iLat * lons.length + iLon]: mm/h × 10, rounded; -1 = no data (outside the model or past its run) */
  v: number[][];
}

export interface PrecipWindow {
  key: string;
  lat: number;
  lon: number;
  fetchedAt: number;
  ecmwf: PrecipGrid | null;
  hrrr: PrecipGrid | null;
  pending?: boolean; // part of it couldn't be fetched yet (request budget): ask again in a minute
}

const mem = new Map<string, PrecipWindow>();

/** Centre of the tile containing (lat, lon): latitudes -50, -30 … 70; longitudes every 30°. */
export function snapCentre(lat: number, lon: number) {
  const la = Math.max(-50, Math.min(70, -50 + 20 * Math.round((lat + 50) / 20)));
  const lo = Math.round(lon / 30) * 30;
  return { lat: la, lon: lo, key: `${la}:${((lo % 360) + 540) % 360 - 180}` };
}

const wrap = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

async function grid(model: string, lats: number[], lons: number[], keep: (lat: number, lon: number) => boolean): Promise<PrecipGrid | null> {
  const idx: number[] = [];
  const pts: { lat: number; lon: number }[] = [];
  lats.forEach((la, i) =>
    lons.forEach((lo, j) => {
      if (!keep(la, wrap(lo))) return;
      idx.push(i * lons.length + j);
      pts.push({ lat: la, lon: wrap(lo) });
    }),
  );
  if (!pts.length) return null;
  const { times, values } = await fetchPrecip(pts, model, PRED_FORECAST_HOURS);
  const v = times.map(() => new Array<number>(lats.length * lons.length).fill(-1));
  values.forEach((series, k) =>
    series.forEach((x, ti) => {
      if (x != null && ti < v.length) v[ti][idx[k]] = Math.round(x * 10);
    }),
  );
  return { model, lats, lons, times: times.map((t) => t * 1000), v };
}

export async function precipWindow(lat: number, lon: number): Promise<PrecipWindow> {
  const c = snapCentre(lat, lon);
  const fresh = (w: PrecipWindow | null | undefined) => !!w && !w.pending && Date.now() - w.fetchedAt < REFRESH_MS;
  let w: PrecipWindow | null | undefined = mem.get(c.key);
  if (!fresh(w)) {
    const stored = await getStore().getMeta<PrecipWindow>(`precip:${c.key}`);
    if (stored && (!w || stored.fetchedAt > w.fetchedAt)) w = stored;
  }
  if (fresh(w)) return shift(w!, c.lon);

  const lats: number[] = [];
  const lons: number[] = [];
  for (let la = c.lat - WIN_LAT; la <= c.lat + WIN_LAT + 1e-9; la += WIN_STEP) if (Math.abs(la) <= 85) lats.push(+la.toFixed(2));
  for (let lo = c.lon - WIN_LON; lo <= c.lon + WIN_LON + 1e-9; lo += WIN_STEP) lons.push(+lo.toFixed(2));
  const inUS = (la: number, lo: number) => la >= CONUS.s && la <= CONUS.n && lo >= CONUS.w && lo <= CONUS.e;
  const next: PrecipWindow = { key: c.key, lat: c.lat, lon: c.lon, fetchedAt: Date.now(), ecmwf: w?.ecmwf ?? null, hrrr: w?.hrrr ?? null };
  try {
    next.ecmwf = await grid("ecmwf_ifs025", lats, lons, () => true);
    try {
      next.hrrr = await grid("ncep_hrrr_conus", lats, lons, inUS);
    } catch (e) {
      if (e instanceof RateLimited) throw e;
      next.hrrr = null; // e.g. points just outside the HRRR grid: ECMWF covers them
      console.warn(`HRRR precip window ${c.key}: ${(e as Error).message}`);
    }
  } catch (e) {
    if (!(e instanceof RateLimited)) throw e;
    next.pending = true;
    if (!next.ecmwf && !next.hrrr) return next;
  }
  mem.set(c.key, next);
  if (!next.pending) await getStore().setMeta(`precip:${c.key}`, next);
  return next;
}

/** Re-express a cached window around the requested longitude (windows are keyed by wrapped centre). */
function shift(w: PrecipWindow, lon: number): PrecipWindow {
  const d = lon - w.lon;
  if (!d) return w;
  const mv = (g: PrecipGrid | null) => (g ? { ...g, lons: g.lons.map((x) => x + d) } : null);
  return { ...w, lon, ecmwf: mv(w.ecmwf), hrrr: mv(w.hrrr) };
}
