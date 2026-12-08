import L from "leaflet";

/** Frames available from /api/wx/frames (see lib/wx/models). */
export interface ModelFrames {
  ecmwf: { run: string; steps: number[] }[];
  hrrr: { run: string; fh: number; t: number }[];
}
export type ModelLayer = "precip" | "cloud";

export interface FrameImage {
  url: string;
  bounds: { s: number; w: number; n: number; e: number };
  model: "ECMWF" | "HRRR";
  validAt: number;
}

const H = 3600_000;
const WORLD = { s: -85.0511, n: 85.0511, w: -180, e: 180 };
const HRRR_BOUNDS = { s: 21, n: 53, w: -134.2, e: -60.8 };
const runMs = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10));

/**
 * Images to draw for time t: HRRR (3 km) over the US where its runs reach that hour, ECMWF (0.25°)
 * everywhere else and after HRRR runs out. ECMWF is masked under HRRR so they don't double up.
 */
export function framesAt(f: ModelFrames, t: number, layer: ModelLayer): FrameImage[] {
  const out: FrameImage[] = [];
  let hr: ModelFrames["hrrr"][number] | null = null;
  for (const x of f.hrrr) if (Math.abs(x.t - t) <= 0.5 * H && (!hr || Math.abs(x.t - t) < Math.abs(hr.t - t))) hr = x;
  for (const r of f.ecmwf) {
    const r0 = runMs(r.run);
    let best = -1;
    for (const s of r.steps) if (best < 0 || Math.abs(r0 + s * H - t) < Math.abs(r0 + best * H - t)) best = s;
    if (best < 0 || Math.abs(r0 + best * H - t) > 3 * H) continue; // this run doesn't reach t
    out.push({
      url: `/api/wx/img?m=ecmwf&run=${r.run}&fh=${best}&layer=${layer}${hr ? "&mask=1" : ""}`,
      bounds: WORLD,
      model: "ECMWF",
      validAt: r0 + best * H,
    });
    break;
  }
  if (hr) out.push({ url: `/api/wx/img?m=hrrr&run=${hr.run}&fh=${hr.fh}&layer=${layer}`, bounds: HRRR_BOUNDS, model: "HRRR", validAt: hr.t });
  return out;
}

// Decoded frame images by URL (the route caches them for a day, so revisits are instant).
const imgCache = new Map<string, HTMLImageElement>();
const imgWait = new Map<string, Promise<HTMLImageElement | null>>();
function loadImg(url: string): Promise<HTMLImageElement | null> {
  const hit = imgCache.get(url);
  if (hit?.complete) return Promise.resolve(hit.naturalWidth > 1 ? hit : null);
  const pending = imgWait.get(url);
  if (pending) return pending;
  const p = new Promise<HTMLImageElement | null>((res) => {
    const img = new Image();
    img.onload = () => {
      imgWait.delete(url);
      imgCache.set(url, img);
      if (imgCache.size > 120) imgCache.delete(imgCache.keys().next().value!);
      res(img.naturalWidth > 1 ? img : null);
    };
    img.onerror = () => {
      imgWait.delete(url);
      res(null);
    };
    img.src = url;
  });
  imgWait.set(url, p);
  return p;
}

const mx = (lon: number) => (lon + 180) / 360;
const my = (lat: number) => (1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2;

/**
 * Grid layer that draws Web Mercator images (whole-world or regional) into map tiles, so a
 * high-resolution global frame works at any zoom and across the date line.
 */
export class MercImageLayer extends L.GridLayer {
  private imgs: { img: HTMLImageElement; b: FrameImage["bounds"] }[] = [];
  private key = "";
  private seq = 0; // request counter
  private shown = 0; // request currently drawn

  /** Whether every image of this set is already loaded (so it will show at once). */
  static ready(list: FrameImage[]) {
    return list.every((x) => imgCache.get(x.url)?.complete);
  }

  /** Warm the cache for frames the scrubber is likely to reach next. */
  static prefetch(list: FrameImage[]) {
    for (const x of list) loadImg(x.url);
  }

  /**
   * Swap to a new set of frames once all have loaded (keeps the old frame up meanwhile). While the
   * scrubber is dragged, sets that finish out of order still show if they are newer than what's drawn,
   * so the overlay follows a drag instead of freezing until the slider stops. `current` is true when
   * the drawn set is the latest one asked for.
   */
  setFrames(list: FrameImage[], onDone?: (ok: FrameImage[], current: boolean) => void) {
    const key = list.map((x) => x.url).join("|");
    if (key === this.key) return;
    this.key = key;
    const my = ++this.seq;
    Promise.all(list.map((x) => loadImg(x.url).then((img) => (img ? { img, b: x.bounds, f: x } : null)))).then((r) => {
      if (my < this.shown) return; // a newer set is already up
      this.shown = my;
      const ok = r.filter((x): x is NonNullable<typeof x> => !!x);
      this.imgs = ok.map(({ img, b }) => ({ img, b }));
      this.redraw();
      onDone?.(
        ok.map((x) => x.f),
        my === this.seq,
      );
    });
  }

  createTile(c: L.Coords) {
    const tile = document.createElement("canvas");
    const size = this.getTileSize();
    tile.width = size.x;
    tile.height = size.y;
    const ctx = tile.getContext("2d")!;
    ctx.imageSmoothingEnabled = true;
    const n = 2 ** c.z;
    const x = ((c.x % n) + n) % n;
    const tx0 = x / n;
    const tx1 = (x + 1) / n;
    const ty0 = c.y / n;
    const ty1 = (c.y + 1) / n;
    for (const { img, b } of this.imgs) {
      const X0 = mx(b.w);
      const X1 = mx(b.e);
      const Y0 = my(b.n);
      const Y1 = my(b.s);
      const ix0 = Math.max(tx0, X0);
      const ix1 = Math.min(tx1, X1);
      const iy0 = Math.max(ty0, Y0);
      const iy1 = Math.min(ty1, Y1);
      if (ix1 <= ix0 || iy1 <= iy0) continue;
      const W = img.naturalWidth;
      const Hh = img.naturalHeight;
      const sx = ((ix0 - X0) / (X1 - X0)) * W;
      const sy = ((iy0 - Y0) / (Y1 - Y0)) * Hh;
      const sw = ((ix1 - ix0) / (X1 - X0)) * W;
      const sh = ((iy1 - iy0) / (Y1 - Y0)) * Hh;
      const dx = ((ix0 - tx0) / (tx1 - tx0)) * size.x;
      const dy = ((iy0 - ty0) / (ty1 - ty0)) * size.y;
      const dw = ((ix1 - ix0) / (tx1 - tx0)) * size.x;
      const dh = ((iy1 - iy0) / (ty1 - ty0)) * size.y;
      ctx.drawImage(img, sx, sy, Math.max(sw, 0.01), Math.max(sh, 0.01), dx, dy, dw, dh);
    }
    return tile;
  }
}

/** Colour legend for the precipitation overlay: [label, css colour]. */
export const PRECIP_LEGEND: [string, string][] = [
  ["0.1", "rgb(80,200,120)"],
  ["1", "rgb(30,160,60)"],
  ["2.5", "rgb(235,215,50)"],
  ["5", "rgb(240,150,40)"],
  ["7.6", "rgb(225,60,50)"],
  ["16 mm/h", "rgb(210,60,210)"],
];
