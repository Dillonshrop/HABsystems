import type { Area } from "@/lib/airspace";
import type { PathPoint } from "@/lib/store/types";

export type { Area };

export interface Indexed extends Area {
  box: [number, number, number, number]; // lonMin, latMin, lonMax, latMax
}

export function indexAreas(areas: Area[]): Indexed[] {
  return areas.map((a) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of a.rings) for (const [x, y] of r) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    return { ...a, box: [x0, y0, x1, y1] };
  });
}

function inRing(r: [number, number][], x: number, y: number) {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function contains(a: Indexed, lat: number, lon: number) {
  const [x0, y0, x1, y1] = a.box;
  if (lon < x0 || lon > x1 || lat < y0 || lat > y1) return false;
  return a.rings.some((r) => inRing(r, lon, lat));
}

export function activeAt(a: Area, t: number) {
  return (a.from == null || t >= a.from - 30 * 60_000) && (a.to == null || t <= a.to);
}

/** Stretch of a path spent over an area (horizontally), and whether its altitude was inside the area's limits. */
export interface Hit {
  area: Indexed;
  t0: number;
  t1: number;
  conflict: boolean; // altitude within [lo, hi] at some point while over it
  firstConflict?: number;
}

/** Walk a path (resampled to ≤5 min steps) and collect the areas it passes over. */
export function hitsAlong(path: PathPoint[], areas: Indexed[]): Hit[] {
  if (path.length < 2 || !areas.length) return [];
  const pts: PathPoint[] = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const n = Math.max(1, Math.ceil((b[0] - a[0]) / 300_000));
    for (let k = 0; k < n; k++) {
      const f = k / n;
      pts.push([a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2]), a[3] + f * (b[3] - a[3])]);
    }
  }
  pts.push(path[path.length - 1]);
  const open = new Map<string, Hit>();
  const out: Hit[] = [];
  for (const [t, lat, lon, z] of pts) {
    const here = new Set<string>();
    for (const a of areas) {
      if (!activeAt(a, t) || !contains(a, lat, lon)) continue;
      here.add(a.id);
      const inside = z >= a.lo && z <= a.hi;
      const h = open.get(a.id);
      if (h) {
        h.t1 = t;
        if (inside && !h.conflict) {
          h.conflict = true;
          h.firstConflict = t;
        }
      } else {
        const nh: Hit = { area: a, t0: t, t1: t, conflict: inside, firstConflict: inside ? t : undefined };
        open.set(a.id, nh);
        out.push(nh);
      }
    }
    for (const id of [...open.keys()]) if (!here.has(id)) open.delete(id);
  }
  return out;
}

export const AREA_COLOR: Record<string, string> = { R: "#b07cff", P: "#ff5c8a", VIP: "#ff3b3b", TFR: "#ff9f43" };
export const areaColor = (a: Area) => (a.kind === "TFR" ? (a.sub === "VIP" ? AREA_COLOR.VIP : AREA_COLOR.TFR) : AREA_COLOR[a.kind]);
