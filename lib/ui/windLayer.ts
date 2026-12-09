import L from "leaflet";
import { KT, windColor, type WindSlice } from "./wind";

/**
 * Standard wind barb at (x, y): the staff points to where the wind comes from; 50 kt pennants, 10 kt barbs,
 * 5 kt half barbs at the far end, on the clockwise side in the northern hemisphere. Calm: a small ring.
 */
function barb(ctx: CanvasRenderingContext2D, x: number, y: number, u: number, v: number, south: boolean) {
  let kt = Math.round((Math.hypot(u, v) * KT) / 5) * 5;
  if (kt < 5) {
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, 2 * Math.PI);
    ctx.stroke();
    return;
  }
  const len = 22;
  const sp = Math.hypot(u, v);
  const sx = -u / sp; // toward where it comes from (screen y is down, north up)
  const sy = v / sp;
  const px = south ? sy : -sy; // perpendicular, clockwise side in the NH
  const py = south ? -sx : sx;
  const tx = x + sx * len;
  const ty = y + sy * len;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(tx, ty);
  let d = 0;
  const fill: [number, number][][] = [];
  while (kt >= 50) {
    const a: [number, number] = [tx - sx * d, ty - sy * d];
    const b: [number, number] = [tx - sx * (d + 6), ty - sy * (d + 6)];
    fill.push([a, [a[0] + px * 10 - sx * 3, a[1] + py * 10 - sy * 3], b]);
    d += 8;
    kt -= 50;
  }
  while (kt >= 10) {
    const a: [number, number] = [tx - sx * d, ty - sy * d];
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(a[0] + px * 10 + sx * 3, a[1] + py * 10 + sy * 3);
    d += 4;
    kt -= 10;
  }
  if (kt >= 5) {
    if (d === 0) d = 4; // a lone half barb sits in from the end
    const a: [number, number] = [tx - sx * d, ty - sy * d];
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(a[0] + px * 5 + sx * 1.5, a[1] + py * 5 + sy * 1.5);
  }
  ctx.stroke();
  for (const tri of fill) {
    ctx.beginPath();
    ctx.moveTo(...tri[0]);
    ctx.lineTo(...tri[1]);
    ctx.lineTo(...tri[2]);
    ctx.closePath();
    ctx.fill();
  }
}

/** Leaflet layer: wind speed shading and barbs for one altitude slice, redrawn when the view settles. */
export class WindCanvasLayer extends L.Layer {
  private canvas: HTMLCanvasElement | null = null;
  private slice: WindSlice | null = null;
  private frame = 0;

  setSlice(s: WindSlice | null) {
    this.slice = s;
    this.redraw();
  }

  onAdd(map: L.Map) {
    this.canvas = L.DomUtil.create("canvas", "wind-canvas") as HTMLCanvasElement;
    this.canvas.style.pointerEvents = "none";
    this.canvas.style.position = "absolute";
    map.getPane("wx")!.appendChild(this.canvas);
    map.on("moveend zoomend resize viewreset", this.redraw, this);
    map.on("zoomstart", this.hide, this);
    this.redraw();
    return this;
  }

  onRemove(map: L.Map) {
    map.off("moveend zoomend resize viewreset", this.redraw, this);
    map.off("zoomstart", this.hide, this);
    this.canvas?.remove();
    this.canvas = null;
    return this;
  }

  private hide() {
    if (this.canvas) this.canvas.style.visibility = "hidden";
  }

  redraw() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  private draw() {
    const map = this._map;
    const cv = this.canvas;
    if (!map || !cv) return;
    const size = map.getSize();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = size.x * dpr;
    cv.height = size.y * dpr;
    cv.style.width = `${size.x}px`;
    cv.style.height = `${size.y}px`;
    L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([0, 0]));
    cv.style.visibility = "visible";
    const ctx = cv.getContext("2d")!;
    ctx.clearRect(0, 0, cv.width, cv.height);
    const slice = this.slice;
    if (!slice || !slice.size) return;

    // Shading: sampled every CELL px into a small image, scaled up smoothly.
    const CELL = 5;
    const gw = Math.ceil(size.x / CELL) + 1;
    const gh = Math.ceil(size.y / CELL) + 1;
    const img = new ImageData(gw, gh);
    const lats: number[] = [];
    for (let j = 0; j < gh; j++) lats.push(map.containerPointToLatLng([0, j * CELL]).lat);
    const lons: number[] = [];
    for (let i = 0; i < gw; i++) lons.push(map.containerPointToLatLng([i * CELL, 0]).lng);
    for (let j = 0; j < gh; j++) {
      for (let i = 0; i < gw; i++) {
        const w = slice.at(lats[j], lons[i]);
        if (!w) continue;
        const [r, g, b] = windColor(Math.hypot(w[0], w[1]));
        const o = 4 * (j * gw + i);
        img.data[o] = r;
        img.data[o + 1] = g;
        img.data[o + 2] = b;
        img.data[o + 3] = 200;
      }
    }
    const small = document.createElement("canvas");
    small.width = gw;
    small.height = gh;
    small.getContext("2d")!.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(small, 0, 0, gw * CELL * dpr, gh * CELL * dpr);

    // Barbs on a fixed screen grid.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineWidth = 1.3;
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(255,255,255,0.85)";
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.shadowColor = "rgba(0,0,0,0.55)";
    ctx.shadowBlur = 2;
    const GAP = 58;
    for (let y = GAP / 2; y < size.y; y += GAP) {
      for (let x = GAP / 2; x < size.x; x += GAP) {
        const ll = map.containerPointToLatLng([x, y]);
        const w = slice.at(ll.lat, ll.lng);
        if (w) barb(ctx, x, y, w[0], w[1], ll.lat < 0);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
}
