export type Units = "imperial" | "metric";

export const fmtAlt = (m: number, u: Units) =>
  u === "imperial" ? `${Math.round(m * 3.28084).toLocaleString()} ft` : `${Math.round(m).toLocaleString()} m`;

export const fmtRate = (ms: number, u: Units) =>
  u === "imperial" ? `${ms >= 0 ? "+" : ""}${Math.round(ms * 196.85)} ft/min` : `${ms >= 0 ? "+" : ""}${ms.toFixed(1)} m/s`;

export const fmtSpeed = (ms: number, u: Units) => (u === "imperial" ? `${Math.round(ms * 1.94384)} kt` : `${ms.toFixed(1)} m/s`);

export const fmtTemp = (k: number) => `${Math.round(k - 273.15)}°C`;

export const fmtLat = (x: number) => x.toFixed(4);

export const toUserAlt = (m: number, u: Units) => (u === "imperial" ? m * 3.28084 : m);
export const fromUserAlt = (x: number, u: Units) => (u === "imperial" ? x / 3.28084 : x);
/** Compact altitude for map labels: "50.9k ft" or "15.5 km". */
export const fmtAltShort = (m: number, u: Units) =>
  u === "imperial" ? `${((m * 3.28084) / 1000).toFixed(1)}k ft` : `${(m / 1000).toFixed(1)} km`;

export const altUnit = (u: Units) => (u === "imperial" ? "ft" : "m");

export function windDir(u: number, v: number) {
  return Math.round(((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360);
}

export function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d)}:${p(h)}:${p(m)}:${p(sec)}`;
}

/** "2d 4h 13m" */
export function duration(ms: number) {
  const m = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return `${d ? `${d}d ` : ""}${d || h ? `${h}h ` : ""}${m % 60}m`;
}

export function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

/** Unwrap longitudes so polylines don't jump across the map at the antimeridian. */
export function unwrap(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let off = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) {
      const d = pts[i][1] - pts[i - 1][1];
      if (d > 180) off -= 360;
      else if (d < -180) off += 360;
    }
    out.push([pts[i][0], pts[i][1] + off]);
  }
  return out;
}

/** Fleet marker colours: in service, battery under 20 %, below the safe floor. */
export const HEALTH_COLOR = { ok: "#3ddc6e", low: "#f2d43a", floor: "#ff4d4d" } as const;
export function healthColor(h: "ok" | "low" | "floor" | null | undefined) {
  return h ? HEALTH_COLOR[h] : "#6b7682";
}
/** A balloon still in the air that hasn't been heard from for this long is hidden from the map. */
export const SILENT_MS = 6 * 3600_000;
/** Not heard from for 6 h or more while not landed (e.g. a flat battery). It comes back on the map as soon
 * as it talks again (the battery charging back up, still aloft). */
export function isSilent(b: { status: string; packetAt: number | null }, now: number) {
  return b.status !== "landed" && b.packetAt != null && now - b.packetAt >= SILENT_MS;
}

export function healthText(b: { health?: "ok" | "low" | "floor" | null; batteryPct?: number; linkMin?: number }) {
  const link = b.linkMin && b.linkMin > 1 ? ` · talking every ${b.linkMin} min` : "";
  return b.health === "floor" ? `below its safe floor${link}` : b.health === "low" ? `battery ${b.batteryPct ?? "?"}%${link}` : b.health === "ok" ? `in service${link}` : "";
}

export const STATUS_COLOR: Record<string, string> = {
  ascending: "#7fc8ff",
  float: "#5fd37a",
  descending: "#e9a23b",
  terminated: "#e05d5d",
  landed: "#7d8fa1",
};
