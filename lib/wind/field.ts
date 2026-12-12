import type { EnvColumn } from "../sim/atmosphere";
import { getStore } from "../store";
import { fetchNodes, GRID, nodeKey, RateLimited } from "./openmeteo";
import type { Tier } from "./ledger";

/** How long a refused node is not asked for again. */
const REFUSED_HOLD_MS = 5 * 60_000;
import type { WindNode } from "./types";

export type Kind = "truth" | "pred" | "sugg";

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

/**
 * "median" = per-level median of every model at the node; a model id = that model alone;
 * a list of ids = median of just those models (falls back to all models if none are present).
 */
export type Blend = "median" | string | string[];

interface LevelVals {
  z: number | null;
  T: number | null;
  u: number | null;
  v: number | null;
  rh: number | null;
  cloud: number | null;
}

function lerp1(arr: (number | null)[] | undefined, i: number, f: number): number | null {
  if (!arr) return null;
  const a = arr[i];
  const b = arr[i + 1];
  if (a == null) return b ?? null;
  if (f === 0 || b == null) return a;
  return a + f * (b - a);
}

function nodeLevels(node: WindNode, tSec: number, blend: Blend): LevelVals[] {
  const { i, f } = timeIndex(node, tSec);
  return node.levels.map((_, li) => {
    const z = lerpT(node.gph, i, f, li);
    const T = lerpT(node.temp, i, f, li);
    const rh = node.rh ? lerpT(node.rh, i, f, li) : null;
    const cloud = node.cloud ? lerpT(node.cloud, i, f, li) : null;
    let u: number | null = null;
    let v: number | null = null;
    if (blend === "median" || Array.isArray(blend)) {
      const us: number[] = [];
      const vs: number[] = [];
      let pool = Object.entries(node.models);
      if (Array.isArray(blend)) {
        const sub = pool.filter(([id]) => blend.includes(id));
        if (sub.length) pool = sub;
      }
      for (const [, m] of pool) {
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
      // A node from before a model change still serves (with whatever it has) until it is refetched.
      const m = node.models[blend] ?? Object.values(node.models)[0];
      if (m) {
        u = lerpT(m.u, i, f, li);
        v = lerpT(m.v, i, f, li);
      }
    }
    return { z, T, u, v, rh, cloud };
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
  async ensure(keys: string[], tMs: number, opts: { minFetchedAt?: number; model?: string; tier?: Tier } = {}) {
    const tSec = tMs / 1000;
    const stale = (n: WindNode | undefined) =>
      !n ||
      !n.times.length ||
      (opts.minFetchedAt !== undefined && n.fetchedAt < opts.minFetchedAt) ||
      (opts.model !== undefined && !n.models[opts.model]) ||
      tSec < n.times[0] - 3600 ||
      tSec > n.times[n.times.length - 1] + 1800;

    // A node whose refresh was just refused is not asked for again for a while: one that is merely older
    // than wanted is flown as it is, and one that is missing stays missing (no store read, no request).
    // Without this a forecast out of allowance asked again at every step and ran out of time.
    const now = Date.now();
    const held = (k: string) => (this.refused.get(k) ?? 0) > now - REFUSED_HOLD_MS;
    let need = [...new Set(keys)].filter((k) => stale(this.nodes.get(k)) && !held(k));
    if (!need.length) return;
    for (const n of await getStore().getNodes(need)) {
      const mine = this.nodes.get(n.key);
      // Take the stored copy if it's fresh, or as a fallback if we have nothing at all.
      if (!stale(n) || !mine) this.nodes.set(n.key, n);
    }
    need = need.filter((k) => stale(this.nodes.get(k)));
    if (!need.length) return;
    // Forecasts run side by side: a node another one is already fetching is waited for, not fetched twice.
    const waits = [...new Set(need.map((k) => this.inflight.get(k)).filter((p): p is Promise<void> => !!p))];
    need = need.filter((k) => !this.inflight.has(k));
    if (need.length) {
      const job = this.fetch(need, opts.tier);
      for (const k of need) this.inflight.set(k, job);
      waits.push(job.finally(() => need.forEach((k) => this.inflight.get(k) === job && this.inflight.delete(k))));
    }
    await Promise.all(waits);
  }

  private inflight = new Map<string, Promise<void>>();
  /** When a node's fetch was last refused (allowance used up, or Open-Meteo said no). */
  private refused = new Map<string, number>();

  private async fetch(need: string[], tier?: Tier) {
    // Missing nodes first; stale-but-present ones can wait if the request budget runs out.
    need.sort((a, b) => Number(this.nodes.has(a)) - Number(this.nodes.has(b)));
    let fresh: WindNode[] = [];
    try {
      fresh = await fetchNodes(need, tier);
    } catch (e) {
      if (!(e instanceof RateLimited)) throw e;
      if (need.some((k) => !this.nodes.has(k))) console.warn(`wind: ${(e as Error).message}`);
      const at = Date.now();
      for (const k of need) this.refused.set(k, at);
      return;
    }
    this.fetchedCount += fresh.length;
    // A partial answer (the allowance ran out part-way): the rest count as refused.
    const got = new Set(fresh.map((n) => n.key));
    const at = Date.now();
    for (const k of need) {
      if (got.has(k)) this.refused.delete(k);
      else this.refused.set(k, at);
    }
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

  /**
   * Bilinear in space, linear in time, per pressure level; returns a height-ordered column.
   * A corner not loaded yet (just crossed into a new grid cell while the request budget is spent) is left
   * out and the others carry its weight; null only when none of the four is loaded.
   */
  column(kind: Kind, lat: number, lon: number, tMs: number, blend: Blend): EnvColumn | null {
    const { keys, fx, fy } = cornerKeys(kind, lat, lon);
    const nodes = keys.map((k) => this.nodes.get(k));
    const first = nodes.find((n) => !!n);
    if (!first) return null;
    // A corner a hair's breadth away still counts a little, so a missing node can't leave zero weight.
    const w = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy].map((x, c) => (nodes[c] ? Math.max(x, 1e-4) : 0));
    const per = nodes.map((n) => (n ? nodeLevels(n, tMs / 1000, blend) : null));
    const levels = first.levels;
    const col: EnvColumn = { z: [], P: [], T: [], u: [], v: [], rh: [], cloud: [] };
    for (let li = 0; li < levels.length; li++) {
      let sw = 0;
      let z = 0;
      let T = 0;
      let u = 0;
      let v = 0;
      let rh = 0;
      let cl = 0;
      for (let c = 0; c < 4; c++) {
        const L = per[c]?.[li];
        if (!L || L.z == null || L.T == null || L.u == null || L.v == null) continue;
        sw += w[c];
        z += w[c] * L.z;
        T += w[c] * L.T;
        u += w[c] * L.u;
        v += w[c] * L.v;
        rh += w[c] * (L.rh ?? 0);
        cl += w[c] * (L.cloud ?? 0);
      }
      if (sw < 1e-6) continue;
      const zz = z / sw;
      if (col.z.length && zz <= col.z[col.z.length - 1]) continue;
      col.z.push(zz);
      col.P.push(levels[li] * 100);
      col.T.push(T / sw);
      col.u.push(u / sw);
      col.v.push(v / sw);
      col.rh!.push(rh / sw);
      col.cloud!.push(cl / sw);
    }
    if (col.z.length < 2) return null;
    // Surface fields: bilinear in space, linear in time.
    let pr = 0;
    let cp = 0;
    const ws = w.reduce((a, x) => a + x, 0);
    for (let c = 0; c < 4; c++) {
      const n = nodes[c];
      if (!n) continue;
      const { i, f } = timeIndex(n, tMs / 1000);
      pr += w[c] * (lerp1(n.precip, i, f) ?? 0);
      cp += w[c] * (lerp1(n.cape, i, f) ?? 0);
    }
    col.precip = pr / ws;
    col.cape = cp / ws;
    return col;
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

/**
 * One node's column at time tMs for the wind map: geopotential height (m) and u/v (m/s) per level, levels
 * without data dropped, height ascending. Null when the node has nothing for that time.
 */
export function nodeColumn(node: WindNode, tMs: number, blend: Blend): { z: number[]; u: number[]; v: number[] } | null {
  const out = { z: [] as number[], u: [] as number[], v: [] as number[] };
  for (const L of nodeLevels(node, tMs / 1000, blend)) {
    if (L.z == null || L.u == null || L.v == null) continue;
    if (out.z.length && L.z <= out.z[out.z.length - 1]) continue;
    out.z.push(L.z);
    out.u.push(L.u);
    out.v.push(L.v);
  }
  return out.z.length >= 2 ? out : null;
}
