import { deflateSync } from "zlib";
import { decodeGrib, lambertIndexer, type GribField, type LambertGrid } from "./grib";

/**
 * Gridded model fields for the planner overlays, read straight from the published GRIB2 files
 * (byte ranges via each run's index), so they're full resolution and global:
 * - ECMWF IFS open data, 0.25°, every 3 h (tprate = precipitation rate, tcc = total cloud cover)
 * - NOAA HRRR CONUS, 3 km, hourly (PRATE, TCDC entire atmosphere), from the AWS open-data bucket
 * Images are rendered server-side in Web Mercator and cached by the CDN per (model, run, hour, layer).
 */

export type Layer = "precip" | "cloud";
export type ModelId = "ecmwf" | "hrrr";

const H = 3600_000;
const ECMWF_HOSTS = ["https://data.ecmwf.int/forecasts", "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com"];
const HRRR_HOST = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com";

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};
export const runId = (t: number) => `${ymd(t)}${pad(new Date(t).getUTCHours())}`;
export function parseRun(s: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]);
  return Number.isFinite(t) ? t : null;
}

async function fetchT(url: string, init?: RequestInit, ms = 20_000) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms), cache: "no-store" });
}
async function exists(url: string) {
  try {
    const r = await fetchT(url, { method: "HEAD" }, 8000);
    return r.ok;
  } catch {
    return false;
  }
}

// ---------- ECMWF ----------
export function ecmwfSteps(run: number) {
  const h = new Date(run).getUTCHours();
  const out: number[] = [];
  const last = h % 12 === 0 ? 144 : 90;
  for (let s = 0; s <= last; s += 3) out.push(s);
  if (h % 12 === 0) for (let s = 150; s <= 240; s += 6) out.push(s);
  return out;
}
const ecPath = (run: number, step: number) => {
  const d = ymd(run);
  const hh = pad(new Date(run).getUTCHours());
  return `${d}/${hh}z/ifs/0p25/oper/${d}${hh}0000-${step}h-oper-fc`;
};

// ---------- HRRR ----------
const hrrrMax = (run: number) => (new Date(run).getUTCHours() % 6 === 0 ? 48 : 18);
const hrrrPath = (run: number, fh: number) => `hrrr.${ymd(run)}/conus/hrrr.t${pad(new Date(run).getUTCHours())}z.wrfsfcf${pad(fh)}.grib2`;

export const HRRR_GRID: LambertGrid = {
  kind: "lambert",
  nx: 1799,
  ny: 1059,
  la1: 21.138123,
  lo1: 237.280472,
  lov: 262.5,
  latin1: 38.5,
  latin2: 38.5,
  dx: 3000,
  dy: 3000,
  radius: 6371229,
  jPositive: true,
};
/** HRRR image bounds (covers the whole Lambert grid). */
export const HRRR_BOUNDS = { s: 21, n: 53, w: -134.2, e: -60.8 };

export interface Frames {
  ecmwf: { run: string; steps: number[] }[]; // newest first
  hrrr: { run: string; fh: number; t: number }[];
  at: number;
}

let framesCache: Frames | null = null;

/** Latest complete runs and the frames they offer (cached 5 minutes). */
export async function frames(): Promise<Frames> {
  if (framesCache && Date.now() - framesCache.at < 5 * 60_000) return framesCache;
  const now = Date.now();
  // ECMWF: newest run whose last 3-hourly step has been published (open data appears ~7-9 h after the run).
  // A 06/18Z run (90 h) is followed by the previous complete 00/12Z run for later hours.
  const ecmwf: Frames["ecmwf"] = [];
  const base = Math.floor(now / (6 * H)) * 6 * H;
  for (let k = 1; k <= 8; k++) {
    const run = base - k * 6 * H;
    const long = new Date(run).getUTCHours() % 12 === 0;
    if (ecmwf.length && !long) continue;
    if (await exists(`${ECMWF_HOSTS[0]}/${ecPath(run, long ? 144 : 90)}.index`)) ecmwf.push({ run: runId(run), steps: ecmwfSteps(run) });
    if (ecmwf.length && long) break;
  }
  // HRRR: newest complete hourly run and newest complete synoptic (48 h) run.
  const hb = Math.floor(now / H) * H;
  let hourly: number | null = null;
  let synoptic: number | null = null;
  for (let k = 1; k <= 8 && (hourly == null || synoptic == null); k++) {
    const run = hb - k * H;
    const syn = new Date(run).getUTCHours() % 6 === 0;
    if (hourly != null && !syn) continue;
    if (!(await exists(`${HRRR_HOST}/${hrrrPath(run, hrrrMax(run))}.idx`))) continue;
    if (hourly == null) hourly = run;
    if (syn && synoptic == null) synoptic = run;
  }
  const hrrr: Frames["hrrr"] = [];
  const runs = [hourly, synoptic].filter((r): r is number => r != null).sort((a, b) => b - a);
  if (runs.length) {
    const start = runs[0];
    const end = Math.max(...runs.map((r) => r + hrrrMax(r) * H));
    for (let t = start; t <= end; t += H) {
      const r = runs.find((x) => t >= x && t <= x + hrrrMax(x) * H);
      if (r != null) hrrr.push({ run: runId(r), fh: Math.round((t - r) / H), t });
    }
  }
  framesCache = { ecmwf, hrrr, at: now };
  return framesCache;
}

// ---------- field download ----------
const fieldCache = new Map<string, Promise<GribField | null>>();

async function ecmwfField(run: number, step: number, layer: Layer): Promise<GribField | null> {
  const param = layer === "precip" ? "tprate" : "tcc";
  for (const host of ECMWF_HOSTS) {
    try {
      const r = await fetchT(`${host}/${ecPath(run, step)}.index`);
      if (!r.ok) continue;
      const line = (await r.text())
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { param: string; levtype?: string; _offset: number; _length: number })
        .find((x) => x.param === param && x.levtype === "sfc");
      if (!line) return null; // e.g. no precipitation rate at step 0
      const g = await fetchT(`${host}/${ecPath(run, step)}.grib2`, { headers: { Range: `bytes=${line._offset}-${line._offset + line._length - 1}` } }, 30_000);
      if (!g.ok) continue;
      return decodeGrib(new Uint8Array(await g.arrayBuffer()));
    } catch (e) {
      console.warn(`ECMWF ${param} ${runId(run)}+${step}: ${(e as Error).message}`);
    }
  }
  throw new Error("ECMWF open data unavailable");
}

async function hrrrField(run: number, fh: number, layer: Layer): Promise<GribField | null> {
  const key = layer === "precip" ? ":PRATE:surface:" : ":TCDC:entire atmosphere:";
  const url = `${HRRR_HOST}/${hrrrPath(run, fh)}`;
  const r = await fetchT(`${url}.idx`);
  if (!r.ok) throw new Error(`HRRR index ${r.status}`);
  const lines = (await r.text()).split("\n").filter(Boolean);
  const i = lines.findIndex((l) => l.includes(key));
  if (i < 0) return null;
  const start = +lines[i].split(":")[1];
  const end = i + 1 < lines.length ? +lines[i + 1].split(":")[1] - 1 : "";
  const g = await fetchT(url, { headers: { Range: `bytes=${start}-${end}` } }, 30_000);
  if (!g.ok) throw new Error(`HRRR data ${g.status}`);
  return decodeGrib(new Uint8Array(await g.arrayBuffer()));
}

function field(model: ModelId, run: number, fh: number, layer: Layer) {
  const k = `${model}:${run}:${fh}:${layer}`;
  let p = fieldCache.get(k);
  if (!p) {
    p = (model === "ecmwf" ? ecmwfField(run, fh, layer) : hrrrField(run, fh, layer)).catch((e) => {
      fieldCache.delete(k);
      throw e;
    });
    fieldCache.set(k, p);
    while (fieldCache.size > 6) fieldCache.delete(fieldCache.keys().next().value!);
  }
  return p;
}

// ---------- rendering ----------
/** Palette: 0 transparent; 1-8 precipitation (mm/h); 9-17 cloud cover (10 %, 20 % … 90 %+). */
const PRECIP_STEPS = [0.1, 0.5, 1, 2.5, 5, 7.6, 16, 50];
const PALETTE: [number, number, number, number][] = [
  [0, 0, 0, 0],
  [80, 200, 120, 120],
  [60, 190, 90, 160],
  [30, 160, 60, 185],
  [235, 215, 50, 200],
  [240, 150, 40, 210],
  [225, 60, 50, 220],
  [210, 60, 210, 230],
  [255, 130, 255, 240],
];
for (let i = 1; i <= 9; i++) PALETTE.push([235, 240, 245, Math.round(25 + i * 25)]);

const precipIndex = (mmh: number) => {
  let k = 0;
  while (k < PRECIP_STEPS.length && mmh >= PRECIP_STEPS[k]) k++;
  return k; // 0 … 8
};
const cloudIndex = (frac: number) => (frac < 0.1 ? 0 : 8 + Math.min(9, Math.floor(frac * 10)));

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMerc = (y: number) => (360 / Math.PI) * Math.atan(Math.exp(y)) - 90;
const MAX_LAT = 85.0511;

const toValue = (layer: Layer, model: ModelId, v: number) =>
  layer === "precip" ? v * 3600 : model === "hrrr" ? v / 100 : v > 1.5 ? v / 100 : v; // kg m-2 s-1 → mm/h; % → fraction

function encode(layer: Layer, model: ModelId, v: number) {
  if (Number.isNaN(v)) return 0;
  const x = toValue(layer, model, v);
  return layer === "precip" ? precipIndex(x) : cloudIndex(x);
}

export interface Rendered {
  png: Buffer;
  bounds: { s: number; n: number; w: number; e: number };
}

/** ECMWF: whole world (lat ±85.05) in Web Mercator; mask leaves the HRRR grid transparent. */
function renderLatLon(f: GribField, layer: Layer, mask: boolean): Rendered {
  if (f.grid.kind !== "latlon") throw new Error("expected lat/lon grid");
  const g = f.grid;
  const W = 2048;
  const Hh = 2048;
  const px = new Uint8Array(W * Hh);
  const y0 = mercY(MAX_LAT);
  const y1 = mercY(-MAX_LAT);
  const inH = mask ? hrrrMask() : null;
  const val = (i: number, j: number) => f.values[j * g.ni + (((i % g.ni) + g.ni) % g.ni)];
  for (let r = 0; r < Hh; r++) {
    const lat = invMerc(y0 + ((r + 0.5) / Hh) * (y1 - y0));
    const fj = (lat - g.la1) / g.dj;
    const j0 = Math.max(0, Math.min(g.nj - 2, Math.floor(fj)));
    const b = Math.max(0, Math.min(1, fj - j0));
    for (let c = 0; c < W; c++) {
      const lon = -180 + ((c + 0.5) / W) * 360;
      if (inH && inH(lat, lon)) continue;
      const fi = ((((lon - g.lo1) % 360) + 360) % 360) / g.di;
      const i0 = Math.floor(fi);
      const a = fi - i0;
      const v = (1 - b) * ((1 - a) * val(i0, j0) + a * val(i0 + 1, j0)) + b * ((1 - a) * val(i0, j0 + 1) + a * val(i0 + 1, j0 + 1));
      px[r * W + c] = encode(layer, "ecmwf", v);
    }
  }
  return { png: png(px, W, Hh), bounds: { s: -MAX_LAT, n: MAX_LAT, w: -180, e: 180 } };
}

let maskFn: ((lat: number, lon: number) => boolean) | null = null;
function hrrrMask() {
  if (!maskFn) {
    const ix = lambertIndexer(HRRR_GRID);
    maskFn = (lat, lon) => {
      if (lat < 20.5 || lat > 53.5 || lon < -135 || lon > -60) return false;
      const [i, j] = ix(lat, lon);
      return i >= 0 && j >= 0 && i <= HRRR_GRID.nx - 1 && j <= HRRR_GRID.ny - 1;
    };
  }
  return maskFn;
}

/** HRRR: its Lambert grid resampled onto a Mercator image over HRRR_BOUNDS. */
function renderLambert(f: GribField, layer: Layer): Rendered {
  if (f.grid.kind !== "lambert") throw new Error("expected Lambert grid");
  const g = f.grid;
  const B = HRRR_BOUNDS;
  const W = 2400;
  const y0 = mercY(B.n);
  const y1 = mercY(B.s);
  const Hh = Math.round((W * (y0 - y1)) / (((B.e - B.w) * Math.PI) / 180));
  const px = new Uint8Array(W * Hh);
  const ix = lambertIndexer(g);
  for (let r = 0; r < Hh; r++) {
    const lat = invMerc(y0 + ((r + 0.5) / Hh) * (y1 - y0));
    for (let c = 0; c < W; c++) {
      const lon = B.w + ((c + 0.5) / W) * (B.e - B.w);
      const [fi, fj] = ix(lat, lon);
      if (fi < 0 || fj < 0 || fi > g.nx - 1 || fj > g.ny - 1) continue;
      const i0 = Math.min(g.nx - 2, Math.floor(fi));
      const j0 = Math.min(g.ny - 2, Math.floor(fj));
      const a = fi - i0;
      const b = fj - j0;
      const at = (i: number, j: number) => f.values[j * g.nx + i];
      const v = (1 - b) * ((1 - a) * at(i0, j0) + a * at(i0 + 1, j0)) + b * ((1 - a) * at(i0, j0 + 1) + a * at(i0 + 1, j0 + 1));
      px[r * W + c] = encode(layer, "hrrr", v);
    }
  }
  return { png: png(px, W, Hh), bounds: B };
}

export async function renderFrame(model: ModelId, run: number, fh: number, layer: Layer, mask: boolean): Promise<Rendered | null> {
  const f = await field(model, run, fh, layer);
  if (!f) return null;
  return model === "ecmwf" ? renderLatLon(f, layer, mask) : renderLambert(f, layer);
}

// ---------- PNG (8-bit palette) ----------
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function png(px: Uint8Array, w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // palette
  const plte = Buffer.alloc(PALETTE.length * 3);
  const trns = Buffer.alloc(PALETTE.length);
  PALETTE.forEach(([r, g, b, a], i) => {
    plte[i * 3] = r;
    plte[i * 3 + 1] = g;
    plte[i * 3 + 2] = b;
    trns[i] = a;
  });
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0;
    raw.set(px.subarray(y * w, (y + 1) * w), y * (w + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("PLTE", plte),
    chunk("tRNS", trns),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", new Uint8Array(0)),
  ]);
}
