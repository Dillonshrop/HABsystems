import { PNG } from "pngjs";

/**
 * Terrain heights from the public AWS Terrain Tiles (Mapzen "terrarium" encoding: height = R·256 + G + B/256
 * − 32768 m), zoom 8 (~600 m pixels at the equator). No key and no request quota, unlike the Open-Meteo
 * elevation API. Decoded tiles are kept in memory (each 256×256 Float32 = 256 KB).
 */
const Z = 8;
const N = 1 << Z;
const URL = (x: number, y: number) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`;
const MAX_TILES = 256; // ~64 MB decoded
const tiles = new Map<string, Float32Array>();
const loading = new Map<string, Promise<Float32Array | null>>();

function tileXY(lat: number, lon: number) {
  const la = Math.max(-85.05, Math.min(85.05, lat));
  const x = ((((lon + 180) / 360) * N) % N + N) % N;
  const s = Math.sin((la * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * N;
  return { x, y: Math.max(0, Math.min(N - 1e-9, y)) };
}

async function loadTile(tx: number, ty: number): Promise<Float32Array | null> {
  const k = `${tx}/${ty}`;
  const hit = tiles.get(k);
  if (hit) {
    tiles.delete(k);
    tiles.set(k, hit); // LRU
    return hit;
  }
  if (!loading.has(k)) {
    loading.set(
      k,
      (async () => {
        try {
          const res = await fetch(URL(tx, ty), { cache: "no-store" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const png = PNG.sync.read(Buffer.from(await res.arrayBuffer()));
          const out = new Float32Array(256 * 256);
          for (let i = 0; i < out.length; i++) {
            const d = png.data;
            out[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
          }
          tiles.set(k, out);
          while (tiles.size > MAX_TILES) tiles.delete(tiles.keys().next().value!);
          return out;
        } catch (e) {
          console.error(`terrain tile ${k} failed:`, (e as Error).message);
          return null; // not cached: retried next time
        } finally {
          loading.delete(k);
        }
      })(),
    );
  }
  return loading.get(k)!;
}

const pix = (t: Float32Array, px: number, py: number) => t[Math.min(255, Math.max(0, py)) * 256 + Math.min(255, Math.max(0, px))];
const key = (q: { x: number; y: number }) => `${Math.floor(q.x)}/${Math.floor(q.y)}`;
/**
 * Load tiles in parallel. A small miss (a forecast stepping onto new ground) brings each missing tile's 8
 * neighbours in the same round: the flight moves on into them, and one parallel round beats a string of
 * single fetches that the forecast waits on one by one.
 */
async function loadAll(keys: Iterable<string>, neighbours = true) {
  const ks = [...new Set(keys)];
  const missing = ks.filter((k) => !tiles.has(k)).length;
  const want = new Set<string>(ks);
  if (neighbours && missing > 0 && missing <= 4) for (const k of ks) {
    want.add(k);
    if (tiles.has(k)) continue;
    const [x, y] = k.split("/").map(Number);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (y + dy >= 0 && y + dy < N) want.add(`${(x + dx + N) % N}/${y + dy}`);
  }
  await Promise.all([...want].map((k) => loadTile(+k.split("/")[0], +k.split("/")[1])));
}
/** Height at a tile position, from tiles already loaded (NaN if missing). */
function sample(q: { x: number; y: number }) {
  const t = tiles.get(key(q));
  return t ? Math.max(0, pix(t, Math.floor((q.x % 1) * 256), Math.floor((q.y % 1) * 256))) : NaN;
}

/** Ground height (m, sea = 0) at each point. NaN where the tile couldn't be fetched. */
export async function groundAt(pts: { lat: number; lon: number }[]): Promise<number[]> {
  const xy = pts.map((p) => tileXY(p.lat, p.lon));
  if (!xy.every((q) => tiles.has(key(q)))) await loadAll(xy.map(key));
  return xy.map(sample);
}

/**
 * Highest ground within ±`r` degrees of each point (every pixel of the box), so peaks between samples
 * aren't missed. Results are cached on a 0.05° grid (the box is widened by half a cell to stay
 * conservative). NaN where a tile couldn't be fetched.
 */
const maxCache = new Map<string, number>();
const CELL = 0.05;
export async function groundMaxNear(pts: { lat: number; lon: number }[], r = 0.1): Promise<number[]> {
  const rr = r + CELL / 2;
  const cells = pts.map((p) => ({ lat: Math.round(p.lat / CELL) * CELL, lon: Math.round(p.lon / CELL) * CELL }));
  const ck = (c: { lat: number; lon: number }) => `${r}:${c.lat.toFixed(2)},${c.lon.toFixed(2)}`;
  const todo = [...new Map(cells.filter((c) => !maxCache.has(ck(c))).map((c) => [ck(c), c])).values()];
  if (todo.length) {
    const W = N * 256; // world width in pixels
    // Pixel box per cell (x may run past the antimeridian; wrapped when read).
    const boxes = todo.map((c) => {
      const a = tileXY(c.lat + rr, c.lon - rr);
      const b = tileXY(c.lat - rr, c.lon + rr);
      const x0 = Math.floor(a.x * 256);
      let x1 = Math.floor(b.x * 256);
      if (x1 < x0) x1 += W;
      return { x0, x1, y0: Math.floor(a.y * 256), y1: Math.min(W - 1, Math.floor(b.y * 256)) };
    });
    const need = new Set<string>();
    for (const bx of boxes)
      for (let ty = bx.y0 >> 8; ty <= bx.y1 >> 8; ty++) for (let tx = bx.x0 >> 8; tx <= bx.x1 >> 8; tx++) need.add(`${tx % N}/${ty}`);
    // All cached (the usual case): stay synchronous, no await, so a forecast loop isn't held up.
    if (![...need].every((k) => tiles.has(k))) await loadAll(need);
    boxes.forEach((bx, k) => {
      let m = 0;
      for (let ty = bx.y0 >> 8; ty <= bx.y1 >> 8; ty++) {
        for (let tx = bx.x0 >> 8; tx <= bx.x1 >> 8; tx++) {
          const t = tiles.get(`${tx % N}/${ty}`);
          if (!t) return; // tile missing: not cached, retried next time
          const px0 = Math.max(0, bx.x0 - tx * 256), px1 = Math.min(255, bx.x1 - tx * 256);
          const py0 = Math.max(0, bx.y0 - ty * 256), py1 = Math.min(255, bx.y1 - ty * 256);
          for (let py = py0; py <= py1; py++) for (let px = px0, o = py * 256; px <= px1; px++) if (t[o + px] > m) m = t[o + px];
        }
      }
      maxCache.set(ck(todo[k]), m);
    });
    if (maxCache.size > 200_000) maxCache.clear();
  }
  return cells.map((c) => maxCache.get(ck(c)) ?? NaN);
}

/** Load every tile within ±deg of a point at once (in parallel), ahead of a forecast that starts there. */
export async function prefetchTiles(lat: number, lon: number, deg: number) {
  const a = tileXY(lat + deg, lon - deg);
  const b = tileXY(lat - deg, lon + deg);
  const need = new Set<string>();
  let x1 = Math.floor(b.x);
  if (x1 < Math.floor(a.x)) x1 += N;
  for (let ty = Math.floor(a.y); ty <= Math.floor(b.y); ty++) for (let tx = Math.floor(a.x); tx <= x1; tx++) need.add(`${tx % N}/${ty}`);
  if (need.size > MAX_TILES / 2) return; // too wide to be worth holding
  await loadAll(need, false);
}
