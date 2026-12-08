import { PNG } from "pngjs";

/**
 * Live precipitation from RainViewer's global radar mosaic. The free API serves one colour scheme
 * ("Universal Blue"); we sample the newest frame at zoom 6 and invert the published colour table to dBZ.
 */
const TABLE: Record<string, number> = {"636159":-10,"66635a":-9,"69665c":-8,"6c685d":-7,"6f6b5f":-6,"726e61":-5,"757062":-4,"787364":-3,"7c7565":-2,"7f7867":-1,"827b69":0,"857d6a":1,"88806c":2,"8b826d":3,"8e856f":4,"928871":5,"9e9375":6,"aa9e79":7,"b6a97e":8,"c2b482":9,"cec087":10,"d2c48b":11,"d6c88f":12,"dacc93":13,"ded097":14,"88ddee":15,"6cd1eb":16,"51c5e8":17,"36bae5":18,"1baee2":19,"00a3e0":20,"009ad5":21,"0091ca":22,"0088bf":23,"007fb4":24,"0077aa":25,"0070a3":26,"00699c":27,"006295":28,"005b8e":29,"005588":30,"005180":31,"004e78":32,"004a70":33,"004768":34,"ffee00":35,"ffe000":36,"ffd200":37,"ffc500":38,"ffb700":39,"ffaa00":40,"ff9f00":41,"ff9500":42,"ff8b00":43,"ff8100":44,"ff4400":45,"f23600":46,"e62800":47,"d91b00":48,"cd0d00":49,"c10000":50,"a80000":51,"8f0000":52,"760000":53,"5d0000":54,"ffaaff":55,"ff9fff":56,"ff95ff":57,"ff8bff":58,"ff81ff":59,"ff77ff":60,"ff6cff":61,"ff62ff":62,"ff58ff":63,"ff4eff":64,"ffffff":65,"00ff00":75,"ceffff":-9,"cdffff":-8,"ccffff":-7,"cbffff":-6,"caffff":-4,"c9ffff":-3,"c8ffff":-2,"c7ffff":-1,"c6ffff":1,"c5ffff":2,"c4ffff":3,"c3ffff":4,"c2ffff":6,"c1ffff":7,"c0ffff":8,"bfffff":9,"b8f8ff":11,"b2f2ff":12,"abebff":13,"a5e5ff":14,"9fdfff":15,"98d8ff":16,"92d2ff":17,"8bcbff":18,"85c5ff":19,"7fbfff":20,"78b8ff":21,"72b2ff":22,"6babff":23,"65a5ff":24,"5f9fff":25,"5b9bff":26,"5898ff":27,"5595ff":28,"5292ff":29,"4f8fff":30,"4b8bff":31,"4888ff":32,"4585ff":33,"4282ff":34,"3f7fff":35,"3b7bff":36,"3878ff":37,"3575ff":38,"3272ff":39,"2f6fff":40,"2b6bff":41,"2868ff":42,"2565ff":43,"2262ff":44,"1f5fff":45,"1b5bff":46,"1858ff":47,"1555ff":48,"1252ff":49,"0f4fff":50,"0c4bff":51,"0948ff":52,"0645ff":53,"0242ff":54,"003fff":55,"003bff":56,"0038ff":57,"0035ff":58,"0032ff":59,"002fff":60,"002bff":61,"0028ff":62,"0025ff":63,"0022ff":64,"001fff":65,"001bff":66,"0018ff":67,"0015ff":68,"0012ff":69,"000fff":70,"000cff":71,"0009ff":72,"0006ff":73,"0002ff":74,"0000ff":75};
const COLORS = Object.entries(TABLE).map(([hex, dbz]) => ({
  r: parseInt(hex.slice(0, 2), 16),
  g: parseInt(hex.slice(2, 4), 16),
  b: parseInt(hex.slice(4, 6), 16),
  dbz,
}));

const Z = 6;
const MAPS_URL = "https://api.rainviewer.com/public/weather-maps.json";

interface Frame {
  host: string;
  path: string;
  time: number;
}

let frame: { at: number; f: Frame | null } = { at: 0, f: null };
const tiles = new Map<string, { at: number; png: PNG | null }>();

async function latestFrame(): Promise<Frame | null> {
  if (Date.now() - frame.at < 5 * 60_000) return frame.f;
  try {
    const res = await fetch(MAPS_URL, { cache: "no-store" });
    const j = (await res.json()) as { host: string; radar: { past: { time: number; path: string }[] } };
    const last = j.radar.past.at(-1);
    frame = { at: Date.now(), f: last ? { host: j.host, path: last.path, time: last.time * 1000 } : null };
  } catch {
    frame = { at: Date.now(), f: frame.f };
  }
  return frame.f;
}

async function tile(f: Frame, x: number, y: number): Promise<PNG | null> {
  const key = `${f.path}/${x}/${y}`;
  const hit = tiles.get(key);
  if (hit) return hit.png;
  let png: PNG | null = null;
  try {
    const res = await fetch(`${f.host}${f.path}/256/${Z}/${x}/${y}/2/0_0.png`, { cache: "no-store" });
    if (res.ok) png = PNG.sync.read(Buffer.from(await res.arrayBuffer()));
  } catch {
    png = null;
  }
  if (tiles.size > 300) tiles.clear();
  tiles.set(key, { at: Date.now(), png });
  return png;
}

function nearestDbz(r: number, g: number, b: number) {
  let best = 0;
  let bd = Infinity;
  for (const c of COLORS) {
    const d = (c.r - r) ** 2 + (c.g - g) ** 2 + (c.b - b) ** 2;
    if (d < bd) {
      bd = d;
      best = c.dbz;
    }
  }
  return best;
}

/** Radar reflectivity (dBZ) at a point from the newest RainViewer frame; null if unavailable or no echo. */
export async function radarDbz(lat: number, lon: number): Promise<{ dbz: number | null; frameTime: number | null }> {
  const f = await latestFrame();
  if (!f || Math.abs(lat) > 85) return { dbz: null, frameTime: null };
  const n = 2 ** Z;
  const xf = ((lon + 180) / 360) * n;
  const latR = (lat * Math.PI) / 180;
  const yf = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  const x = Math.floor(xf);
  const y = Math.floor(yf);
  const png = await tile(f, ((x % n) + n) % n, Math.max(0, Math.min(n - 1, y)));
  if (!png) return { dbz: null, frameTime: f.time };
  const px = Math.min(png.width - 1, Math.floor((xf - x) * png.width));
  const py = Math.min(png.height - 1, Math.floor((yf - y) * png.height));
  // Take the strongest echo in a 3×3 pixel box (~7 km) around the point.
  let max: number | null = null;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const xx = px + dx;
      const yy = py + dy;
      if (xx < 0 || yy < 0 || xx >= png.width || yy >= png.height) continue;
      const i = (yy * png.width + xx) * 4;
      if (png.data[i + 3] < 32) continue;
      const d = nearestDbz(png.data[i], png.data[i + 1], png.data[i + 2]);
      if (max === null || d > max) max = d;
    }
  }
  return { dbz: max, frameTime: f.time };
}

/** Marshall–Palmer Z = 200 R^1.6 → rain rate (mm/h). */
export function dbzToRate(dbz: number | null) {
  if (dbz == null || dbz < 10) return 0;
  return Math.pow(Math.pow(10, dbz / 10) / 200, 1 / 1.6);
}
