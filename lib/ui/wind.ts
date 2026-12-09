/** /api/wind: forecast nodes on a step° grid, each with its column (height m, u/v m/s per level) per hour in times. */
export interface WindGrid {
  t: number;
  times: number[]; // ms, hourly
  step: number;
  model: string;
  missing: number;
  nodes: [number, number, ([number[], number[], number[]] | null)[]][];
}
/** Does the grid's time window cover t? */
export const windCovers = (g: WindGrid | null, t: number) => !!g && t >= g.times[0] && t <= g.times[g.times.length - 1];

export const FT = 0.3048;
export const KT = 1.943844; // m/s → kt
export const WIND_MAX_FT = 100_000;

/** u, v at height z (m) from a node column: linear between levels; null above the top or below the bottom. */
function atHeight(z: number[], u: number[], v: number[], h: number): [number, number] | null {
  if (h > z[z.length - 1] || h < z[0] - 300) return null;
  if (h <= z[0]) return [u[0], v[0]];
  let i = 1;
  while (i < z.length - 1 && z[i] < h) i++;
  const f = (h - z[i - 1]) / (z[i] - z[i - 1]);
  return [u[i - 1] + f * (u[i] - u[i - 1]), v[i - 1] + f * (v[i] - v[i - 1])];
}

const norm = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

/** The grid at one altitude and time: wind (u, v m/s) anywhere, bilinear between nodes, linear between hours. */
export class WindSlice {
  private vals = new Map<string, [number, number]>();
  constructor(private g: WindGrid, altM: number, t: number) {
    const ts = g.times;
    let i = 0;
    while (i < ts.length - 2 && ts[i + 1] <= t) i++;
    const f = Math.max(0, Math.min(1, (t - ts[i]) / (ts[i + 1] - ts[i] || 1)));
    for (const [la, lo, cols] of g.nodes) {
      const at = (c: [number[], number[], number[]] | null | undefined) => (c ? atHeight(c[0], c[1], c[2], altM) : null);
      const a = at(cols[i]);
      const b = at(cols[i + 1]);
      const w = a && b ? ([a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])] as [number, number]) : f < 0.5 ? (a ?? b) : (b ?? a);
      if (w) this.vals.set(`${la}:${lo}`, w);
    }
  }
  get size() {
    return this.vals.size;
  }
  at(lat: number, lon: number): [number, number] | null {
    const s = this.g.step;
    const la0 = Math.floor(lat / s) * s;
    const ln = norm(lon);
    const lo0 = Math.floor(ln / s) * s;
    const fy = (lat - la0) / s;
    const fx = (ln - lo0) / s;
    const c = [
      [la0, lo0, (1 - fx) * (1 - fy)],
      [la0, lo0 + s, fx * (1 - fy)],
      [la0 + s, lo0, (1 - fx) * fy],
      [la0 + s, lo0 + s, fx * fy],
    ];
    let sw = 0;
    let u = 0;
    let v = 0;
    for (const [a, b, w] of c) {
      const x = this.vals.get(`${a}:${norm(b)}`);
      if (!x || w <= 0) continue;
      sw += w;
      u += w * x[0];
      v += w * x[1];
    }
    // Need most of the cell: no smearing a lone node across a gap.
    return sw > 0.5 ? [u / sw, v / sw] : null;
  }
}

/** Wind speed colour scale (m/s stops), a common meteorological ramp: calm blues → greens → browns → purples → pale. */
export const WIND_STOPS: [number, [number, number, number]][] = [
  [0, [98, 113, 183]],
  [1, [57, 97, 159]],
  [3, [74, 148, 169]],
  [5, [77, 141, 123]],
  [7, [83, 165, 83]],
  [9, [53, 159, 53]],
  [11, [167, 157, 81]],
  [13, [159, 127, 58]],
  [15, [161, 108, 92]],
  [17, [129, 58, 78]],
  [19, [175, 80, 136]],
  [21, [117, 74, 147]],
  [24, [109, 97, 163]],
  [27, [68, 105, 141]],
  [29, [92, 144, 152]],
  [36, [125, 68, 165]],
  [46, [231, 215, 215]],
  [51, [219, 212, 135]],
  [77, [205, 202, 112]],
  [104, [128, 128, 128]],
];
export function windColor(ms: number): [number, number, number] {
  if (ms <= 0) return WIND_STOPS[0][1];
  for (let i = 1; i < WIND_STOPS.length; i++) {
    const [b, cb] = WIND_STOPS[i];
    if (ms <= b) {
      const [a, ca] = WIND_STOPS[i - 1];
      const f = (ms - a) / (b - a);
      return [ca[0] + f * (cb[0] - ca[0]), ca[1] + f * (cb[1] - ca[1]), ca[2] + f * (cb[2] - ca[2])];
    }
  }
  return WIND_STOPS[WIND_STOPS.length - 1][1];
}
/** CSS gradient of the scale over 0..maxMs, for the legend (bottom = 0). */
export function windGradient(maxMs: number) {
  const parts = WIND_STOPS.filter(([s]) => s <= maxMs).map(([s, c]) => `rgb(${c.join(",")}) ${((100 * s) / maxMs).toFixed(1)}%`);
  return `linear-gradient(to top, ${parts.join(", ")})`;
}

