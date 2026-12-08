import type { PrecipGrid, PrecipWindow } from "../wx/precip";

/** mm/h → RGBA (transparent below 0.1 mm/h). Radar-like ramp: green, yellow, orange, red, magenta. */
function color(mm: number): [number, number, number, number] {
  if (mm < 0.1) return [0, 0, 0, 0];
  if (mm < 0.5) return [80, 200, 120, 110];
  if (mm < 1) return [60, 190, 90, 150];
  if (mm < 2.5) return [30, 160, 60, 175];
  if (mm < 5) return [235, 215, 50, 190];
  if (mm < 7.6) return [240, 150, 40, 200];
  if (mm < 16) return [225, 60, 50, 210];
  return [210, 60, 210, 220];
}

/** Index of the hourly frame nearest t, or -1 when t is outside the grid's times. */
function frame(g: PrecipGrid, t: number) {
  if (!g.times.length || t < g.times[0] - 1800_000 || t > g.times[g.times.length - 1] + 1800_000) return -1;
  let best = 0;
  for (let i = 1; i < g.times.length; i++) if (Math.abs(g.times[i] - t) < Math.abs(g.times[best] - t)) best = i;
  return best;
}

/** Bilinear sample (mm/h) of a frame; null where any surrounding point has no data. */
function sample(g: PrecipGrid, fi: number, lat: number, lon: number): number | null {
  const { lats, lons } = g;
  const step = lats.length > 1 ? lats[1] - lats[0] : 1;
  // Clamp onto the grid so neighbouring tiles meet without a gap at the shared edge.
  const fy = Math.min(lats.length - 1 - 1e-9, Math.max(0, (lat - lats[0]) / step));
  const fx = Math.min(lons.length - 1 - 1e-9, Math.max(0, (lon - lons[0]) / step));
  if ((lat - lats[0]) / step < -0.01 || (lon - lons[0]) / step < -0.01 || (lat - lats[0]) / step > lats.length - 0.99 || (lon - lons[0]) / step > lons.length - 0.99) return null;
  const i0 = Math.floor(fy);
  const j0 = Math.floor(fx);
  if (i0 < 0 || j0 < 0 || i0 >= lats.length - 1 || j0 >= lons.length - 1) return null;
  const a = fy - i0;
  const b = fx - j0;
  const v = g.v[fi];
  const at = (i: number, j: number) => v[i * lons.length + j];
  const q = [at(i0, j0), at(i0, j0 + 1), at(i0 + 1, j0), at(i0 + 1, j0 + 1)];
  if (q.some((x) => x < 0)) return null;
  return ((1 - a) * ((1 - b) * q[0] + b * q[1]) + a * ((1 - b) * q[2] + b * q[3])) / 10;
}

export interface PrecipImage {
  url: string;
  bounds: [[number, number], [number, number]];
  source: string; // which model(s) this frame shows
  validAt: number;
}

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMerc = (y: number) => (360 / Math.PI) * Math.atan(Math.exp(y)) - 90;

/**
 * Render the window at time t as a Mercator-spaced image (so a Leaflet image overlay lines up):
 * HRRR where it has data for that hour, ECMWF elsewhere and after HRRR's run ends.
 */
export function renderPrecip(w: PrecipWindow, t: number): PrecipImage | null {
  const base = w.ecmwf ?? w.hrrr;
  if (!base) return null;
  const fe = w.ecmwf ? frame(w.ecmwf, t) : -1;
  const fh = w.hrrr ? frame(w.hrrr, t) : -1;
  if (fe < 0 && fh < 0) return null;
  const s = base.lats[0];
  const n = base.lats[base.lats.length - 1];
  const west = base.lons[0];
  const east = base.lons[base.lons.length - 1];
  const W = 240;
  const Hpx = 180;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = Hpx;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(W, Hpx);
  const y0 = mercY(n);
  const y1 = mercY(s);
  let usedH = false;
  let usedE = false;
  for (let py = 0; py < Hpx; py++) {
    const lat = invMerc(y0 + ((py + 0.5) / Hpx) * (y1 - y0));
    for (let px = 0; px < W; px++) {
      const lon = west + ((px + 0.5) / W) * (east - west);
      let mm: number | null = null;
      if (fh >= 0 && w.hrrr) {
        mm = sample(w.hrrr, fh, lat, lon);
        if (mm != null) usedH = true;
      }
      if (mm == null && fe >= 0 && w.ecmwf) {
        mm = sample(w.ecmwf, fe, lat, lon);
        if (mm != null) usedE = true;
      }
      if (mm == null) continue;
      const [r, g, b, a] = color(mm);
      const k = (py * W + px) * 4;
      img.data[k] = r;
      img.data[k + 1] = g;
      img.data[k + 2] = b;
      img.data[k + 3] = a;
    }
  }
  ctx.putImageData(img, 0, 0);
  const g = fh >= 0 && usedH ? w.hrrr! : w.ecmwf ?? w.hrrr!;
  const fi = g === w.hrrr ? fh : fe;
  return {
    url: canvas.toDataURL(),
    bounds: [[s, west], [n, east]],
    source: [usedH ? "HRRR" : "", usedE ? "ECMWF" : ""].filter(Boolean).join(" + ") || (fh >= 0 ? "HRRR" : "ECMWF"),
    validAt: g.times[Math.max(0, fi)],
  };
}

/** Tile centres (see lib/wx/precip snapCentre) covering a lat/lon box, nearest to (lat0, lon0) first. */
export function tilesFor(s: number, w: number, n: number, e: number, lat0: number, lon0: number, max = 8) {
  const out: { lat: number; lon: number }[] = [];
  for (let la = -50; la <= 70; la += 20) {
    if (la + 10 < s || la - 10 > n) continue;
    for (let lo = Math.floor((w + 15) / 30) * 30; lo - 15 <= e; lo += 30) out.push({ lat: la, lon: lo });
  }
  out.sort((a, b) => Math.hypot(a.lat - lat0, a.lon - lon0) - Math.hypot(b.lat - lat0, b.lon - lon0));
  return out.slice(0, max);
}

/** Colour legend for the overlay: [label, css colour]. */
export const PRECIP_LEGEND: [string, string][] = [
  ["0.1", "rgb(80,200,120)"],
  ["1", "rgb(30,160,60)"],
  ["2.5", "rgb(235,215,50)"],
  ["5", "rgb(240,150,40)"],
  ["7.6", "rgb(225,60,50)"],
  ["16 mm/h", "rgb(210,60,210)"],
];
