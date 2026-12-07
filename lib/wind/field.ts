import type { EnvColumn } from "../sim/atmosphere";
import { getStore } from "../store";
import { fetchNodes, GRID, nodeKey } from "./openmeteo";
import type { WindNode } from "./types";

export type Kind = "truth" | "pred";

function median(xs: number[]) {
  const a = [...xs].sort((p, q) => p - q);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]);
}

function normLon(lon: number) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

export function cornerKeys(kind: Kind, lat: number, lon: number) {
  const r = GRID[kind];
  const lat0 = Math.max(-90, Math.min(90 - r, Math.floor(lat / r) * r));
  const lon0 = Math.floor(normLon(lon) / r) * r;
  const lon1 = normLon(lon0 + r);
  return {
    keys: [nodeKey(kind, lat0, lon0), nodeKey(kind, lat0, lon1), nodeKey(kind, lat0 + r, lon0), nodeKey(kind, lat0 + r, lon1)],
    fy: (lat - lat0) / r,
    fx: (normLon(lon) - lon0 + 360) % 360 / r,
  };
}

function timeIndex(node: WindNode, tSec: number) {
  const ts = node.times;
  if (tSec <= ts[0]) return { i: 0, f: 0 };
  if (tSec >= ts[ts.length - 1]) return { i: ts.length - 1, f: 0 };
  let i = 0;
  while (i < ts.length - 2 && ts[i + 1] <= tSec) i++;
  return { i, f: (tSec - ts[i]) / (ts[i + 1] - ts[i]) };
}

function lerpT(arr: (number | null)[][], i: number, f: number, li: number): number | null {
  const a = arr[i]?.[li];
  if (f === 0 || i + 1 >= arr.length) return a ?? null;
  const b = arr[i + 1]?.[li];
  if (a == null) return b ?? null;
  if (b == null) return a;
  return a + f * (b - a);
}

/** "median" = per-level median of every model at the node; otherwise a single model id. */
export type Blend = "median" | string;

interface LevelVals {
  z: number | null;
  T: number | null;
  u: number | null;
  v: number | null;
}

function nodeLevels(node: WindNode, tSec: number, blend: Blend): LevelVals[] {
  const { i, f } = timeIndex(node, tSec);
  return node.levels.map((_, li) => {
    const z = lerpT(node.gph, i, f, li);
    const T = lerpT(node.temp, i, f, li);
    let u: number | null = null;
    let v: number | null = null;
    if (blend === "median") {
      const us: number[] = [];
      const vs: number[] = [];
      for (const m of Object.values(node.models)) {
        const mu = lerpT(m.u, i, f, li);
        const mv = lerpT(m.v, i, f, li);
        if (mu != null && mv != null) {
          us.push(mu);
          vs.push(mv);
        }
      }
      if (us.length) {
        u = median(us);
        v = median(vs);
      }
    } else {
      const m = node.models[blend];
      if (m) {
        u = lerpT(m.u, i, f, li);
        v = lerpT(m.v, i, f, li);
      }
    }
    return { z, T, u, v };
  });
}

/** In-memory view over cached grid nodes; `ensure` loads/fetches, `column` interpolates synchronously. */
export class WindField {
  nodes = new Map<string, WindNode>();
  fetchedCount = 0;

  /**
   * Make sure every key is loaded, fresh (fetched after minFetchedAt) and covers time tMs.
   * Memory first, then the store (another instance may already have refreshed it), then Open-Meteo.
   */
  async ensure(keys: string[], tMs: number, opts: { minFetchedAt?: number } = {}) {
    const tSec = tMs / 1000;
    const stale = (n: WindNode | undefined) =>
      !n ||
      !n.times.length ||
      (opts.minFetchedAt !== undefined && n.fetchedAt < opts.minFetchedAt) ||
      tSec < n.times[0] - 3600 ||
      tSec > n.times[n.times.length - 1] + 1800;

    let need = [...new Set(keys)].filter((k) => stale(this.nodes.get(k)));
    if (!need.length) return;
    for (const n of await getStore().getNodes(need)) {
      const mine = this.nodes.get(n.key);
      // Take the stored copy if it's fresh, or as a fallback if we have nothing at all.
      if (!stale(n) || !mine) this.nodes.set(n.key, n);
    }
    need = need.filter((k) => stale(this.nodes.get(k)));
    if (!need.length) return;
    const fresh = await fetchNodes(need);
    this.fetchedCount += fresh.length;
    for (const n of fresh) this.nodes.set(n.key, n);
    await getStore().saveNodes(fresh);
  }

  /** Drop nodes not fetched in the last day (keeps a long-lived shared field bounded). */
  prune(maxNodes = 4000) {
    const cutoff = Date.now() - 86400_000;
    for (const [k, n] of this.nodes) if (n.fetchedAt < cutoff) this.nodes.delete(k);
    if (this.nodes.size > maxNodes) this.nodes.clear();
  }

  keysFor(kind: Kind, lat: number, lon: number) {
    return cornerKeys(kind, lat, lon).keys;
  }

  /** Bilinear in space, linear in time, per pressure level; returns a height-ordered column. */
  column(kind: Kind, lat: number, lon: number, tMs: number, blend: Blend): EnvColumn | null {
    const { keys, fx, fy } = cornerKeys(kind, lat, lon);
    const nodes = keys.map((k) => this.nodes.get(k));
    if (nodes.some((n) => !n)) return null;
    const w = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
    const per = nodes.map((n) => nodeLevels(n!, tMs / 1000, blend));
    const levels = nodes[0]!.levels;
    const col: EnvColumn = { z: [], P: [], T: [], u: [], v: [] };
    for (let li = 0; li < levels.length; li++) {
      let sw = 0;
      let z = 0;
      let T = 0;
      let u = 0;
      let v = 0;
      for (let c = 0; c < 4; c++) {
        const L = per[c][li];
        if (L.z == null || L.T == null || L.u == null || L.v == null) continue;
        sw += w[c];
        z += w[c] * L.z;
        T += w[c] * L.T;
        u += w[c] * L.u;
        v += w[c] * L.v;
      }
      if (sw < 1e-6) continue;
      const zz = z / sw;
      if (col.z.length && zz <= col.z[col.z.length - 1]) continue;
      col.z.push(zz);
      col.P.push(levels[li] * 100);
      col.T.push(T / sw);
      col.u.push(u / sw);
      col.v.push(v / sw);
    }
    return col.z.length >= 2 ? col : null;
  }

  /** Models available at the truth nodes around a point. */
  modelsAt(lat: number, lon: number): string[] {
    const ids = new Set<string>();
    for (const k of cornerKeys("truth", lat, lon).keys) {
      const n = this.nodes.get(k);
      if (n) Object.keys(n.models).forEach((m) => ids.add(m));
    }
    return [...ids];
  }
}

/**
 * One field per server instance, reused across ticks and requests: warm instances read wind nodes from
 * the store only when they're missing or a newer model run has been published.
 */
const g = globalThis as unknown as { __habField?: WindField };
export function sharedField() {
  if (!g.__habField) g.__habField = new WindField();
  g.__habField.prune();
  return g.__habField;
}
