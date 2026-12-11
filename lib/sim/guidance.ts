import { envAt, type EnvColumn } from "./atmosphere";
import { LANDING_PLAN_MS, planAlt, type BalloonState } from "./balloon";

/**
 * Landing-zone guidance: geometry and the decisions, independent of where the winds come from.
 *
 * The balloon steers horizontally only by picking the altitude whose wind carries it where it wants to go.
 * Guidance keeps a predicted touchdown in the zone and keeps it there:
 * - It flies what it was flying (the operator's plan, or autonomy's) for as long as it can, looking ahead for
 *   the LAST moment it can leave it and still get down into the zone.
 * - Then, every few minutes, from where it really is, it finds the best way down: which level to go to and
 *   ride, and when to start down (a descent can pause at any layer on the way to move the touchdown along
 *   that layer's wind). It flies that, and keeps re-solving all the way to the ground.
 * - If the touchdown is obviously going to miss while there is still height to recover, it waves off:
 *   arrests the descent, climbs back and holds for the operator's next instruction.
 */

/** [lat, lon] vertices of the zone, in order. */
export type Zone = [number, number][];

/** following: still flying the plan, branching off at `branchAt`; approach: branched off, at the approach
 * cruise until the descent; descent; waved_off: holding for instructions; landed. */
export type LandingPhase = "following" | "approach" | "descent" | "waved_off" | "landed";

export interface LandingState {
  /** The zone it is steering for (one of `zones` when there are several). */
  zone: Zone;
  /** Every zone it may land in (from a KML with several polygons); it picks the one that works best. */
  zones?: Zone[];
  /** m, ground height in each of `zones` (looked up once). */
  zoneGrounds?: (number | null)[];
  phase: LandingPhase;
  since: number; // ms, phase start
  cruise: number | null; // m, approach altitude chosen
  descentAt: number | null; // ms, planned start of the final descent (null: no touchdown in the zone found yet)
  /** ms, following: when it leaves the plan for the approach (null: no way in found yet; keeps following). */
  branchAt?: number | null;
  /** Predicted touchdown (approach: from the planned descent; descent: from where the balloon is now). */
  predicted: { t: number; lat: number; lon: number; miss: number } | null;
  plannedAt: number; // ms, last approach search
  checkedAt: number; // ms, last descent check
  zoneGround: number | null; // m, ground height in the zone
  /** m/s, the final descent's rate now being flown (the steering picks it). */
  rate?: number;
  /** m, the highest it has floated during the approach: the top of the altitudes it may choose (it doesn't
   * spend ballast to climb above where it floats). */
  ceiling?: number;
  note: string;
}

/** m/s, the planned final descent (venting). The balloon can follow descents from about 1.5 to 3 m/s, so
 * planning at 2 leaves the steering room to come down faster or slower. */
export const DESCENT_RATE = 2;
/** Descent rates the final-descent steering may pick (m/s). */
export const STEER_RATES = [1.5, 1.75, 2, 2.25, 2.5, 2.75, 3];
/** Descent rates an approach may be planned with (m/s): the steering keeps 3 m/s in hand. */
export const PLAN_RATES = [1.5, 2, 2.5];
/** m it may climb above the highest it has floated (spending ballast) to reach a wind that gets it in. */
export const CLIMB_HEADROOM = 1500;
export const TRANSIT_RATE = 1; // m/s, changing cruise altitude
/** Below this height above the zone's ground the descent is committed: no wave-off. */
export const COMMIT_AGL = 1500;
export const REPLAN_MS = 15 * 60_000;
export const CHECK_MS = 5 * 60_000;
/** Approach: the best level and moment to start down, looked for again this often. */
export const GUIDE_MS = 10 * 60_000;
export const SEARCH_H = 36;
/** How far ahead along the plan it looks for the last moment to branch off. */
export const FOLLOW_H = 48;
/** Branch-off moments tried along the plan, this far apart. */
export const BRANCH_EVERY_MS = 10 * 60_000;
/** After branching off, how long an approach (cruise, then descent) may take. */
export const BRANCH_H = 12;
/** Searched again this long before leaving the plan, from where the balloon really is. */
export const REFINE_MS = 45 * 60_000;

const R = 6371000;
const rad = Math.PI / 180;

function centroid(zone: Zone): [number, number] {
  const lat = zone.reduce((a, p) => a + p[0], 0) / zone.length;
  // Longitudes unwrapped around the first vertex (a zone across 180°).
  const lon0 = zone[0][1];
  const lon = zone.reduce((a, p) => a + lon0 + (((p[1] - lon0 + 540) % 360) - 180), 0) / zone.length;
  return [lat, lon];
}

/** Local flat projection around the zone (metres east, north). */
function projector(zone: Zone) {
  const [lat0, lon0] = centroid(zone);
  const k = Math.cos(lat0 * rad);
  return (lat: number, lon: number): [number, number] => [((((lon - lon0 + 540) % 360) - 180) * rad) * R * k, (lat - lat0) * rad * R];
}

/**
 * How far a point is outside the zone (m); negative inside (minus the distance to the nearest edge).
 */
export function zoneMiss(zone: Zone, lat: number, lon: number): number {
  const proj = projector(zone);
  const [x, y] = proj(lat, lon);
  const pts = zone.map((p) => proj(p[0], p[1]));
  let inside = false;
  let best = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    const dx = xj - xi;
    const dy = yj - yi;
    const L2 = dx * dx + dy * dy;
    const f = L2 > 0 ? Math.max(0, Math.min(1, ((x - xi) * dx + (y - yi) * dy) / L2)) : 0;
    best = Math.min(best, Math.hypot(x - (xi + f * dx), y - (yi + f * dy)));
  }
  return inside ? -best : best;
}

/** Rough radius of the zone (m): the mean distance of its vertices from its centre. */
export function zoneRadius(zone: Zone): number {
  const proj = projector(zone);
  return zone.reduce((a, p) => a + Math.hypot(...proj(p[0], p[1])), 0) / zone.length;
}

export function zoneCenter(zone: Zone) {
  return centroid(zone);
}

/** A touchdown this far outside the zone is an obvious miss (wave off while there is height). */
export function obviousMiss(zone: Zone) {
  return Math.max(1000, 0.25 * zoneRadius(zone));
}

/**
 * A forecast touchdown this close outside the zone is still worth going for: the approach and the descent
 * re-steer every few minutes on the way, and a real miss still waves off. Same distance as an obvious miss.
 */
export function nearMiss(zone: Zone) {
  return obviousMiss(zone);
}

/** Margin kept inside the edge when choosing an approach (so drift on the way down still lands inside). */
export function insideMargin(zone: Zone) {
  return Math.min(1500, 0.3 * zoneRadius(zone));
}

export function advectLL(lat: number, lon: number, u: number, v: number, dt: number): [number, number] {
  const la = Math.max(-89.9, Math.min(89.9, lat + ((v * dt) / R) / rad));
  const lo = lon + ((u * dt) / (R * Math.cos(la * rad))) / rad;
  return [la, ((((lo + 180) % 360) + 360) % 360) - 180];
}

/**
 * Touchdown of a descent from (lat, lon, z) at time t, at `rate` m/s down to `ground`, drifting with
 * `wind(z)` (u, v m/s at height z; one column for the whole descent). 60 s steps.
 */
export function descentTouchdown(lat: number, lon: number, z: number, t: number, ground: number, wind: (z: number) => { u: number; v: number }, rate = DESCENT_RATE, dt = 60) {
  while (z > ground) {
    const step = Math.min(dt, (z - ground) / rate);
    const w = wind(z - (rate * step) / 2);
    [lat, lon] = advectLL(lat, lon, w.u, w.v, step);
    z -= rate * step;
    t += step * 1000;
  }
  return { t, lat, lon };
}

/**
 * Touchdown of a descent from (lat, lon, z) at time t through the forecast winds, the column refreshed every
 * 10 min of the way down: from what is loaded (falling back to the last column), or with `fetch` loading it.
 */
export async function descend(w: WindSource, lat: number, lon: number, z: number, t: number, ground: number, fetch: boolean, dt = 60, col0: EnvColumn | null = null) {
  let col = col0;
  while (z > ground) {
    if (fetch) {
      try {
        await w.ensure([{ lat, lon }], t);
      } catch {
        /* fly on what is loaded */
      }
    }
    col = w.column(lat, lon, t) ?? col;
    if (!col) return null;
    const c = col;
    const zEnd = Math.max(ground, z - DESCENT_RATE * 600);
    ({ lat, lon, t } = descentTouchdown(lat, lon, z, t, zEnd, (h) => envAt(c, h), DESCENT_RATE, dt));
    z = zEnd;
  }
  return { t, lat, lon };
}

/**
 * The order guidance prefers options in: the level already being flown while it still lands well inside (no
 * hunting between levels); else the earliest touchdown well inside the zone; else the earliest inside; else
 * the closest miss (it steers as close as it can and keeps looking).
 */
function rank(options: Option[], zone: Zone, current?: number | null): Option[] {
  const zr = zonerFor(zone);
  const m = zr.margin;
  const tier = (o: Option) => (o.miss <= -m ? 1 : o.miss <= 0 ? 2 : 3);
  const t0 = Math.min(...options.map((o) => o.touch.t));
  // Closest to the aim point; small handicaps for another descent rate, for leaving the level being flown
  // (no hunting), and for touching down later (2% of the zone's radius per hour).
  const score = (o: Option) =>
    zr.distLL(o.touch.lat, o.touch.lon) +
    zr.radius * (0.15 * (Math.abs((o.rate ?? DESCENT_RATE) - DESCENT_RATE) > 0.1 ? 1 : 0) + (current != null && Math.abs(o.cruise - current) > 50 ? 0.2 : 0) + (0.02 * (o.touch.t - t0)) / H);
  return [...options].sort((a, b) => tier(a) - tier(b) || (tier(a) === 3 ? a.miss - b.miss : score(a) - score(b)));
}

export function pickOption(options: Option[], zone: Zone, current?: number | null): Option | null {
  return options.length ? rank(options, zone, current)[0] : null;
}

/** m above the zone's ground: the last call. Above it only a touchdown WAY off waves off; the descent keeps
 * steering in, and the forecast touchdown usually walks back as it gets lower and the winds are better known. */
export const LAST_CALL_AGL = 3000;

/** A touchdown this far outside the zone is way off: not worth coming down for at all. */
export function wayOff(zone: Zone) {
  return Math.max(10_000, zoneRadius(zone));
}

/**
 * Wave off (only with height to recover, above the commit height):
 * - high in the descent, only when the touchdown is WAY off;
 * - at the last call (below LAST_CALL_AGL), when it still obviously misses.
 */
export function shouldWaveOff(zone: Zone, miss: number, agl: number) {
  if (agl <= COMMIT_AGL) return false;
  return miss > wayOff(zone) || (agl <= LAST_CALL_AGL && miss > obviousMiss(zone));
}

// ---------------------------------------------------------------- flying profiles through the forecast

/** Forecast winds and terrain, as the balloon's guidance sees them. */
export interface WindSource {
  /** Make the forecast winds around these points at time t available (may fetch). */
  ensure(pts: { lat: number; lon: number }[], t: number): Promise<void>;
  column(lat: number, lon: number, t: number): EnvColumn | null;
  /** Ground height at each point (NaN where unknown). */
  ground(pts: { lat: number; lon: number }[]): Promise<number[]>;
}

const MIN = 60_000;
const H = 60 * MIN;
const fmtZ = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";

export interface Pt {
  t: number;
  lat: number;
  lon: number;
  z: number;
}

/** The zone in a flat local frame (metres east, north of its centre): fast misses for many trial points. */
class Zoner {
  readonly zone: Zone;
  private lat0: number;
  private lon0: number;
  private k: number;
  private pts: [number, number][];
  readonly margin: number;
  readonly radius: number;
  /** The aim point: the point of the zone farthest from every edge (local metres). */
  readonly target: [number, number];
  constructor(zone: Zone) {
    this.zone = zone;
    [this.lat0, this.lon0] = centroid(zone);
    this.k = Math.cos(this.lat0 * rad);
    this.pts = zone.map((p) => this.xy(p[0], p[1]));
    this.margin = insideMargin(zone);
    this.radius = zoneRadius(zone);
    this.target = this.deepest();
  }
  /** Point farthest inside (grid search over the zone's box, refined around the best twice). The local frame
   * is centred on the corners' mean. */
  private deepest(): [number, number] {
    const xs = this.pts.map((p) => p[0]);
    const ys = this.pts.map((p) => p[1]);
    let cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    let cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    let hx = (Math.max(...xs) - Math.min(...xs)) / 2;
    let hy = (Math.max(...ys) - Math.min(...ys)) / 2;
    let best: [number, number] = [cx, cy];
    let bestMiss = Infinity;
    for (let round = 0; round < 3; round++) {
      const n = 24;
      for (let i = 0; i <= n; i++)
        for (let j = 0; j <= n; j++) {
          const x = cx - hx + (2 * hx * i) / n;
          const y = cy - hy + (2 * hy * j) / n;
          // Ties (a rectangle's ridge of equally deep points) go to the one nearest the corners' mean.
          const m = this.miss(x, y) + 0.02 * Math.hypot(x, y);
          if (m < bestMiss) {
            bestMiss = m;
            best = [x, y];
          }
        }
      [cx, cy] = best;
      hx /= 6;
      hy /= 6;
    }
    return best;
  }
  /** Distance (m) from the aim point. */
  dist(x: number, y: number) {
    return Math.hypot(x - this.target[0], y - this.target[1]);
  }
  distLL(lat: number, lon: number) {
    return this.dist(...this.xy(lat, lon));
  }
  xy(lat: number, lon: number): [number, number] {
    return [((((lon - this.lon0 + 540) % 360) - 180) * rad) * R * this.k, (lat - this.lat0) * rad * R];
  }
  ll(x: number, y: number): { lat: number; lon: number } {
    return { lat: this.lat0 + y / (R * rad), lon: ((((this.lon0 + x / (R * this.k * rad) + 180) % 360) + 360) % 360) - 180 };
  }
  miss(x: number, y: number): number {
    const pts = this.pts;
    let inside = false;
    let best = Infinity;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      const dx = xj - xi;
      const dy = yj - yi;
      const L2 = dx * dx + dy * dy;
      const f = L2 > 0 ? Math.max(0, Math.min(1, ((x - xi) * dx + (y - yi) * dy) / L2)) : 0;
      best = Math.min(best, Math.hypot(x - (xi + f * dx), y - (yi + f * dy)));
    }
    return inside ? -best : best;
  }
}

const zoners = new WeakMap<Zone, Zoner>();
function zonerFor(zone: Zone) {
  let z = zoners.get(zone);
  if (!z) zoners.set(zone, (z = new Zoner(zone)));
  return z;
}

/** The zone's aim point: farthest from every edge ([lat, lon]). */
export function zoneAim(zone: Zone): [number, number] {
  const z = zonerFor(zone);
  const p = z.ll(...z.target);
  return [p.lat, p.lon];
}

/** Flies a point through the forecast winds: vertical moves at a set rate, and level stretches. */
export class Flyer {
  p: Pt;
  private col: EnvColumn | null;
  private colAt = -Infinity;
  private fetchedAt = -Infinity;
  constructor(
    private w: WindSource,
    p: Pt,
    private fetch: boolean,
    col: EnvColumn | null = null,
  ) {
    this.p = { ...p };
    this.col = col;
  }
  private async column(): Promise<EnvColumn | null> {
    const p = this.p;
    if (p.t - this.colAt >= 10 * MIN || !this.col) {
      if (this.fetch && p.t - this.fetchedAt >= 30 * MIN) {
        this.fetchedAt = p.t;
        try {
          await this.w.ensure([p], p.t + 15 * MIN);
        } catch {
          /* fly on what is loaded */
        }
      }
      this.col = this.w.column(p.lat, p.lon, p.t) ?? this.col;
      this.colAt = p.t;
    }
    return this.col;
  }
  private advance(dt: number, dz: number, col: EnvColumn) {
    const e = envAt(col, this.p.z + dz / 2);
    [this.p.lat, this.p.lon] = advectLL(this.p.lat, this.p.lon, e.u, e.v, dt);
    this.p.z += dz;
    this.p.t += dt * 1000;
  }
  /** Climb or descend to z1 at `rate` m/s; false if there are no winds. `rec` collects the points. */
  async vertical(z1: number, rate: number, dt = 60, rec?: Pt[]): Promise<boolean> {
    while (Math.abs(z1 - this.p.z) > 0.5) {
      const col = await this.column();
      if (!col) return false;
      const step = Math.min(dt, Math.abs(z1 - this.p.z) / rate);
      this.advance(step, Math.sign(z1 - this.p.z) * rate * step, col);
      rec?.push({ ...this.p });
    }
    return true;
  }
  /** Stay level until `until`, calling `each` at every step (and at the start); stop early when it says so. */
  async level(until: number, dt: number, each?: (p: Pt) => boolean | void): Promise<boolean> {
    if (each?.(this.p) === false) return true;
    while (this.p.t < until) {
      const col = await this.column();
      if (!col) return false;
      this.advance(Math.min(dt, (until - this.p.t) / 1000), 0, col);
      if (each?.(this.p) === false) return true;
    }
    return true;
  }
}

/** Levels (m) every `step` between lo and hi, with the present altitude among them when in range. */
export function levelsBetween(lo: number, hi: number, current: number, step = 500): number[] {
  const out = new Set<number>();
  const a = Math.ceil(lo / step) * step;
  for (let z = a; z <= hi; z += step) out.add(z);
  if (hi >= lo) out.add(Math.round(hi));
  if (current >= lo - 50 && current <= hi + 50) out.add(Math.round(current));
  return [...out].sort((x, y) => x - y);
}

/** Kept for the tests and older callers: a coarser set of cruise levels. */
export function approachAltitudes(lowest: number, highest: number, current: number): number[] {
  const lo = Math.ceil(lowest / 500) * 500;
  const hi = Math.max(lo, Math.floor(highest / 500) * 500);
  const step = Math.max(1000, Math.ceil((hi - lo) / 12 / 500) * 500);
  const out = new Set<number>();
  for (let z = lo; z <= hi; z += step) out.add(z);
  out.add(hi);
  if (current >= lo && current <= hi) out.add(Math.round(current / 100) * 100);
  return [...out].sort((a, b) => a - b);
}

export interface Option {
  cruise: number; // m, the level it goes to and stays at
  t: number; // ms, when it leaves that level for the final descent
  touch: { t: number; lat: number; lon: number };
  miss: number;
  rate?: number; // m/s, the final descent's rate (DESCENT_RATE when not given)
}

/**
 * A level's trial: go to level A (descending at DESCENT_RATE, or climbing at TRANSIT_RATE), stay there, and
 * descend at DESCENT_RATE. The track at A is flown once; where a descent from each moment of it would touch
 * down is that point plus the drift on the way down from A (taken from one descent from A).
 */
interface LevelTrial {
  A: number;
  rate: number; // m/s, the final descent
  /** every 4 min along the track at A: descent start, approximate touchdown (local metres), time */
  pts: { tD: number; x: number; y: number; tt: number }[];
}

/** First stretch where the touchdown is well inside: its deepest moment; else first inside; else closest. */
function choose(pts: LevelTrial["pts"], zr: Zoner, shift: [number, number] = [0, 0]) {
  let best: { i: number; miss: number; d: number } | null = null;
  const miss = pts.map((q) => zr.miss(q.x + shift[0], q.y + shift[1]));
  for (const want of [-zr.margin, 0]) {
    let inWin = false;
    for (let i = 0; i < pts.length; i++) {
      if (miss[i] <= want) {
        inWin = true;
        const d = zr.dist(pts[i].x + shift[0], pts[i].y + shift[1]);
        if (!best || d < best.d) best = { i, miss: miss[i], d };
      } else if (inWin) break;
    }
    if (best) return best;
  }
  for (let i = 0; i < pts.length; i++) if (!best || miss[i] < best.miss) best = { i, miss: miss[i], d: Infinity };
  return best;
}

async function levelTrials(w: WindSource, zr: Zoner, start: Pt, ground: number, levels: number[], hours: number, col0: EnvColumn | null): Promise<LevelTrial[]> {
  // Straight descents from here at each planning rate: where each passes a level, and the drift below it.
  const downs: { rate: number; path: Pt[]; touch: Pt }[] = [];
  for (const rate of PLAN_RATES) {
    const path: Pt[] = [{ ...start }];
    const f = new Flyer(w, start, true, col0);
    if (await f.vertical(ground, rate, 60, path)) downs.push({ rate, path, touch: f.p });
  }
  const nominal = downs.find((d) => d.rate === DESCENT_RATE);
  if (!nominal) return [];
  const below = (d: (typeof downs)[number], A: number) => {
    const i = d.path.findIndex((q) => q.z <= A + 0.5);
    if (i < 0) return null;
    const [x0, y0] = zr.xy(d.path[i].lat, d.path[i].lon);
    const [x1, y1] = zr.xy(d.touch.lat, d.touch.lon);
    return { D: [x1 - x0, y1 - y0] as [number, number], tau: d.touch.t - d.path[i].t };
  };
  const out: LevelTrial[] = [];
  for (const A of levels) {
    let pA: Pt;
    const drift: { rate: number; D: [number, number]; tau: number }[] = [];
    if (A <= start.z + 1) {
      // Down to A at the planned rate (the nominal descent's track), then any rate from there.
      const i = nominal.path.findIndex((q) => q.z <= A + 0.5);
      if (i < 0) continue;
      pA = { ...nominal.path[i], z: A };
      for (const d of downs) {
        const b = below(d, A);
        if (b) drift.push({ rate: d.rate, ...b });
      }
    } else {
      const up = new Flyer(w, start, true, col0);
      if (!(await up.vertical(A, TRANSIT_RATE, 120))) continue;
      pA = up.p;
      const [x0, y0] = zr.xy(pA.lat, pA.lon);
      for (const rate of PLAN_RATES) {
        const dn = new Flyer(w, pA, true);
        if (!(await dn.vertical(ground, rate, 120))) continue;
        const [x1, y1] = zr.xy(dn.p.lat, dn.p.lon);
        drift.push({ rate, D: [x1 - x0, y1 - y0], tau: dn.p.t - pA.t });
      }
    }
    const track: Pt[] = [];
    const lv = new Flyer(w, pA, true);
    await lv.level(pA.t + hours * H, 240, (p) => {
      track.push({ ...p });
    });
    if (!track.length) continue;
    const xy = track.map((p) => zr.xy(p.lat, p.lon));
    for (const d of drift) out.push({ A, rate: d.rate, pts: track.map((p, k) => ({ tD: p.t, x: xy[k][0] + d.D[0], y: xy[k][1] + d.D[1], tt: p.t + d.tau })) });
  }
  return out;
}

/** Fly a profile in full (column refreshed along the way): go to A, stay until tD, descend at `rate`. */
async function flyProfile(w: WindSource, start: Pt, A: number, tD: number, ground: number, col0: EnvColumn | null, rate = DESCENT_RATE) {
  const f = new Flyer(w, start, true, col0);
  if (!(await f.vertical(A, A < start.z ? DESCENT_RATE : TRANSIT_RATE, 60))) return null;
  if (!(await f.level(tD, 120))) return null;
  if (!(await f.vertical(ground, rate, 60))) return null;
  return f.p;
}

/**
 * The best way down into the zone from `start`: every level tried, the best moment to leave each, the
 * leading few flown in full and corrected (the full flight's touchdown error shifts the trial's, and the
 * moment is picked again), then ranked (see rank).
 */
export async function bestProfile(
  w: WindSource,
  zone: Zone,
  start: Pt,
  ground: number,
  levels: number[],
  hours: number,
  current: number | null,
  col0: EnvColumn | null = null,
  verify = 3,
): Promise<Option | null> {
  const zr = zonerFor(zone);
  const trials = await levelTrials(w, zr, start, ground, levels, hours, col0);
  if (!trials.length) return null;
  const approx = trials.map((tr) => {
    const c = choose(tr.pts, zr)!;
    const q = tr.pts[c.i];
    return { tr, o: { cruise: tr.A, t: q.tD, touch: { t: q.tt, ...zr.ll(q.x, q.y) }, miss: c.miss, rate: tr.rate } as Option };
  });
  const order = rank(
    approx.map((a) => a.o),
    zone,
    current,
  );
  const checked: Option[] = [];
  for (const o of order.slice(0, verify)) {
    const tr = approx.find((a) => a.o === o)!.tr;
    let shift: [number, number] = [0, 0];
    let t = o.t;
    let got: Option | null = null;
    for (let k = 0; k < 3; k++) {
      const p = await flyProfile(w, start, tr.A, t, ground, col0, tr.rate);
      if (!p) break;
      const [x, y] = zr.xy(p.lat, p.lon);
      const o: Option = { cruise: tr.A, t, touch: { t: p.t, lat: p.lat, lon: p.lon }, miss: zr.miss(x, y), rate: tr.rate };
      if (!got || pickOption([got, o], zone) === o) got = o;
      if (zr.dist(x, y) < 0.05 * zr.radius) break;
      // Correct the trial by this flight's error and pick the moment again.
      const i = tr.pts.findIndex((q) => q.tD >= t);
      const q = tr.pts[Math.max(0, i)];
      shift = [shift[0] + x - (q.x + shift[0]), shift[1] + y - (q.y + shift[1])];
      const c = choose(tr.pts, zr, shift)!;
      if (tr.pts[c.i].tD === t) break;
      t = tr.pts[c.i].tD;
    }
    if (got) checked.push(got);
  }
  return pickOption(checked.length ? checked : order, zone, current);
}

/** Lowest level an approach may stay at: above the safe floor, and high enough over the zone to wave off from
 * (the final descent can still pause lower to steer). */
function lowestLevel(s: BalloonState, ground: number) {
  return Math.max(s.floor ?? 0, s.terrainFloor ?? 0, ground + COMMIT_AGL + 500);
}

/** Best approach from where the balloon is now. */
export async function searchApproach(s: BalloonState, w: WindSource, zone: Zone, ground: number): Promise<Option | null> {
  const L = s.landing;
  const highest = Math.max(s.alt, s.auto?.cruise ?? 0, L?.ceiling ?? 0);
  if (L) L.ceiling = highest;
  const lo = Math.min(lowestLevel(s, ground), highest);
  const top = highest + (s.ballast > 0.5 ? CLIMB_HEADROOM : 0);
  const start = { t: s.t, lat: s.lat, lon: s.lon, z: s.alt };
  // The solution being flown, re-checked from here: kept while it still lands near the aim point.
  if (L?.cruise != null && L.descentAt != null && L.descentAt > s.t) {
    const p = await flyProfile(w, start, L.cruise, L.descentAt, ground, null, L.rate ?? DESCENT_RATE);
    const zr = zonerFor(zone);
    if (p && zoneMiss(zone, p.lat, p.lon) <= -zr.margin && zr.distLL(p.lat, p.lon) <= 0.2 * zr.radius) return { cruise: L.cruise, t: L.descentAt, touch: { t: p.t, lat: p.lat, lon: p.lon }, miss: zoneMiss(zone, p.lat, p.lon), rate: L.rate };
  }
  return bestProfile(w, zone, start, ground, levelsBetween(lo, top, s.alt, 500), BRANCH_H, L?.cruise ?? null);
}

// ---------------------------------------------------------------- plans the autopilot flies

/** Approach: to the chosen level (down at DESCENT_RATE, up at TRANSIT_RATE) and stay; terrain avoidance on. */
function approachPlan(s: BalloonState, cruise: number) {
  const tr = (Math.abs(cruise - s.alt) / (cruise < s.alt ? DESCENT_RATE : TRANSIT_RATE)) * 1000;
  s.plan = {
    points: tr > 60_000 ? [[s.t, s.alt], [s.t + tr, cruise], [s.t + LANDING_PLAN_MS, cruise]] : [[s.t, cruise], [s.t + LANDING_PLAN_MS, cruise]],
    band: 500,
    aggressive: false,
    source: "manual",
    resumeAt: s.t + LANDING_PLAN_MS,
  };
  s.hold = null;
  s.holdClock = 30;
}

/**
 * The final descent, steered: down at DESCENT_RATE to level A, stay there until tD (riding that layer's wind
 * to move the touchdown), then down to below the ground. Full authority, terrain avoidance off.
 */
function descentPlan(s: BalloonState, ground: number, A = s.alt, tD = s.t, rate = DESCENT_RATE) {
  const to = ground - 500;
  const pts: [number, number][] = [[s.t, s.alt]];
  let t = s.t;
  if (A < s.alt - 30) {
    t += ((s.alt - A) / DESCENT_RATE) * 1000;
    pts.push([t, A]);
  } else A = s.alt;
  if (tD > t + 60_000) {
    pts.push([tD, A]);
    t = tD;
  }
  pts.push([t + ((A - to) / rate) * 1000, to]);
  s.plan = { points: pts, band: 250, aggressive: true, source: "manual", terrainRisk: true, resumeAt: s.t + LANDING_PLAN_MS };
  s.hold = null;
  s.holdClock = 30;
}

// ---------------------------------------------------------------- the guidance loop

/**
 * Landing-zone guidance, run before each stretch of flight (live and in the forecast).
 * - Following: fly the plan; look (every 15 min live, and again shortly before) for the last moment it can
 *   leave it and still land in the zone; leave it then.
 * - Approach: every 10 min, from where it is, the best level and moment to start down; fly to that level.
 * - Descent: every 5 min, from where it is, steer the touchdown into the zone: straight down, or pause at a
 *   level on the way to ride its wind. An obvious miss with height in hand → wave off and hold.
 */
export async function landingGuidance(s: BalloonState, w: WindSource, replan: boolean, latex = false) {
  const L = s.landing;
  if (!L || s.status === "terminated" || latex) return;
  if (s.status === "landed") {
    if (L.phase !== "landed") {
      // Inside any of its zones counts.
      const zone = (L.zones?.length ? L.zones : [L.zone]).reduce((a, z) => (zoneMiss(z, s.lat, s.lon) < zoneMiss(a, s.lat, s.lon) ? z : a));
      const miss = zoneMiss(zone, s.lat, s.lon);
      s.landing = {
        ...L,
        zone,
        phase: "landed",
        since: s.t,
        predicted: { t: s.t, lat: s.lat, lon: s.lon, miss: Math.max(0, miss) },
        note: miss <= 0 ? "landed inside the zone" : `landed ${(miss / 1000).toFixed(1)} km outside the zone`,
      };
    }
    return;
  }
  if (L.phase === "waved_off" || L.phase === "landed") return;
  if (L.zoneGround == null) L.zoneGround = await zoneGroundOf(w, L.zone);
  let ground = L.zoneGround;
  const km = (m: number) => (m / 1000).toFixed(1);
  let near = nearMiss(L.zone);
  /** " (zone 2 of 3)" when it has several zones to pick from. */
  const zoneOf = () => (L.zones && L.zones.length > 1 ? ` (zone ${L.zones.findIndex((z) => JSON.stringify(z) === JSON.stringify(L.zone)) + 1} of ${L.zones.length})` : "");
  const lands = (miss: number) => (miss <= 0 ? "lands inside the zone" : `lands ${km(miss)} km outside the zone (close enough: steering in on the way down)`);

  if (L.phase === "following") {
    // Looked again shortly before leaving the plan (the forecast too): from where it really is by then.
    const refine = L.branchAt != null && s.t >= L.branchAt - REFINE_MS && L.plannedAt < L.branchAt - REFINE_MS;
    if (((replan || L.plannedAt === 0) && s.t - L.plannedAt >= REPLAN_MS) || refine) {
      L.plannedAt = s.t;
      const what = s.plan && s.plan.source !== "auto" ? "the plan" : "autonomous flight";
      let best: FollowOption | null;
      if (L.zones && L.zones.length > 1) {
        // Several zones: the one it gets into best (switching only for a clearly better one).
        const pick = await bestZone(s, w, L, replan ? ZONES_LIVE_MS : ZONES_PREDICT_MS);
        best = pick?.best ?? null;
        if (pick) {
          L.zone = L.zones[pick.i];
          L.zoneGround = ground = pick.ground;
          near = nearMiss(L.zone);
        }
      } else best = await searchFollow(s, w, L.zone, ground);
      const which = zoneOf();
      const ownPlan = !!s.plan && s.plan.source !== "auto";
      if (best && best.miss > near && ownPlan) {
        // No way in from the operator's plan: keep flying it, and keep looking.
        L.branchAt = null;
        L.descentAt = null;
        L.predicted = { ...best.touch, miss: best.miss };
        L.note = `following ${what}: no way into ${which ? "any of the zones" : "the zone"} from it in the next ${FOLLOW_H} h (closest ${km(best.miss)} km outside${which}); still looking`;
      } else if (best) {
        L.branchAt = best.branch;
        L.cruise = best.cruise;
        L.rate = best.rate ?? DESCENT_RATE;
        L.descentAt = best.miss <= near ? best.t : null;
        L.predicted = { ...best.touch, miss: Math.max(0, best.miss) };
        const leave = best.branch <= s.t + CHECK_MS ? "leaving it now" : `leaving it at ${fmtZ(best.branch)}`;
        const how = Math.abs(best.cruise - best.alt) < 200 && best.t - best.branch < 15 * MIN ? "descending from there" : `for ${Math.round(best.cruise)} m, descent at ${fmtZ(best.t)}`;
        L.note =
          best.miss <= near
            ? `following ${what}; ${leave} ${how}: ${lands(best.miss)}${which}`
            : `no way into the zone from ${what} in the next ${FOLLOW_H} h; ${leave} to steer as close as possible (${km(best.miss)} km at best)`;
      } else {
        L.branchAt = null;
        L.note = `following ${what}: no forecast winds for the approach yet`;
      }
    }
    if (L.branchAt != null && s.t >= L.branchAt - MIN / 2) {
      L.phase = "approach";
      L.since = s.t;
      L.plannedAt = s.t;
      L.note = (L.descentAt != null ? `left the plan: approach at ${Math.round(L.cruise ?? s.alt)} m, descent at ${fmtZ(L.descentAt)}` : "left the plan: steering as close to the zone as possible") + zoneOf();
      approachPlan(s, L.cruise ?? s.alt);
    }
  }

  if (L.phase === "approach") {
    if (s.t - L.plannedAt >= GUIDE_MS) {
      L.plannedAt = s.t;
      const best = await searchApproach(s, w, L.zone, ground);
      if (best) {
        L.cruise = best.cruise;
        L.rate = best.rate ?? DESCENT_RATE;
        L.descentAt = best.miss <= near ? best.t : null;
        L.predicted = { ...best.touch, miss: Math.max(0, best.miss) };
        L.note =
          best.miss <= near
            ? `approach at ${Math.round(best.cruise)} m, descent at ${fmtZ(best.t)}: ${best.miss <= 0 ? "touchdown inside the zone" : `touchdown ${km(best.miss)} km outside the zone (close enough: steering in on the way down)`}`
            : `no touchdown inside the zone in the next ${BRANCH_H} h; steering as close as possible (${km(best.miss)} km at best)`;
        L.note += zoneOf();
        const target = s.plan && !s.plan.terrainRisk ? (s.plan.points.at(-1)?.[1] ?? NaN) : NaN;
        if (!(Math.abs(target - best.cruise) <= 50)) approachPlan(s, best.cruise);
      } else if (!L.predicted) {
        L.note = "no forecast winds for the approach yet";
      }
    }
    if (L.descentAt != null && s.t >= L.descentAt - MIN / 2) {
      L.phase = "descent";
      L.since = s.t;
      L.checkedAt = s.t;
      L.cruise = s.alt;
      L.note = "final descent";
      descentPlan(s, ground, s.alt, s.t, L.rate ?? DESCENT_RATE);
    }
  }

  // Steered every 5 min, every 2 min over the last 3 km (less time left to correct an error).
  if (L.phase === "descent" && s.t - L.checkedAt >= (s.alt - ground < 2 * COMMIT_AGL ? 2 * MIN : CHECK_MS)) {
    L.checkedAt = s.t;
    const best = await steerDescent(s, w, L, ground);
    if (!best) return;
    const agl = s.alt - ground;
    L.predicted = { ...best.touch, miss: Math.max(0, best.miss) };
    if (shouldWaveOff(L.zone, best.miss, agl) && s.ballast > 0) {
      const back = Math.max(s.alt + 1000, L.ceiling ?? 0);
      L.phase = "waved_off";
      L.since = s.t;
      L.note = `waved off at ${Math.round(s.alt)} m: touchdown was going to be ${km(best.miss)} km outside the zone; climbing back to ${Math.round(back)} m to hold for instructions`;
      // A hold: arrest the descent with ballast, climb back, and wait (holds never hand back by themselves).
      s.hold = { target: back, band: 300 };
      s.plan = { points: [[s.t, back]], band: 300, aggressive: true, source: "manual" };
      s.holdClock = 30;
      return;
    }
    const pause = best.t - s.t > 2 * MIN;
    const rate = best.rate ?? DESCENT_RATE;
    L.cruise = best.cruise;
    L.descentAt = best.t;
    L.rate = rate;
    descentPlan(s, ground, best.cruise, best.t, rate);
    const where =
      best.miss <= 0
        ? "touchdown inside the zone"
        : `touchdown ${km(best.miss)} km outside${agl > LAST_CALL_AGL && best.miss > obviousMiss(L.zone) ? `: still coming down and steering in (last call at ${Math.round((ground + LAST_CALL_AGL) / 100) * 100} m)` : ""}`;
    L.note = pause
      ? `final descent: pausing at ${Math.round(best.cruise)} m until ${fmtZ(best.t)} to steer; ${where}`
      : `final descent at ${rate} m/s${agl <= COMMIT_AGL ? " (committed)" : ""}: ${where}`;
  }
}

/**
 * Final-descent steering, from where the balloon is now: straight down at any rate it can fly (faster moves
 * the touchdown back against the wind, slower lets it drift further), or pausing at a level on the way to
 * ride that layer's wind. Prefers the rate it is already flying while that still lands well inside, then
 * the straight descent closest to the planned rate, then a pause; with no way inside, the closest.
 */
async function steerDescent(s: BalloonState, w: WindSource, L: LandingState, ground: number): Promise<Option | null> {
  const zr = zonerFor(L.zone);
  const start = { t: s.t, lat: s.lat, lon: s.lon, z: s.alt };
  const straight: Option[] = [];
  for (const r of STEER_RATES) {
    const f = new Flyer(w, start, true);
    if (!(await f.vertical(ground, r, 60))) continue;
    const [x, y] = zr.xy(f.p.lat, f.p.lon);
    straight.push({ cruise: s.alt, t: s.t, touch: { t: f.p.t, lat: f.p.lat, lon: f.p.lon }, miss: zr.miss(x, y), rate: r });
  }
  // Closest to the aim point; small handicaps for changing the rate (no hunting), for rates away from the
  // planned one (keeps authority in hand), and for pausing.
  const score = (o: Option, pause = false) =>
    zr.distLL(o.touch.lat, o.touch.lon) + zr.radius * (0.03 * (o.rate === L.rate ? 0 : 1) + 0.04 * Math.abs((o.rate ?? DESCENT_RATE) - DESCENT_RATE) + (pause ? 0.08 : 0));
  const tier = (o: Option) => (o.miss <= -zr.margin ? 1 : o.miss <= 0 ? 2 : 3);
  const better = (a: Option | null, b: Option, pb = false, pa = false) => !a || tier(b) < tier(a) || (tier(b) === tier(a) && (tier(b) === 3 ? b.miss < a.miss : score(b, pb) < score(a, pa)));
  let best: Option | null = null;
  for (const o of straight) if (better(best, o)) best = o;
  // Pauses stay well clear of the ground (the zone's, and under the balloon): holding a level wanders within its band.
  const lo = Math.max(ground, s.ground ?? 0) + 1000;
  if ((!best || tier(best) > 1 || zr.distLL(best.touch.lat, best.touch.lon) > 0.15 * zr.radius) && s.alt > lo + 100) {
    const pause = await bestProfile(w, L.zone, start, ground, levelsBetween(lo, s.alt, s.alt, 250), 6, L.cruise);
    if (pause && pause.t - s.t > 2 * MIN && better(best, pause, true)) best = pause;
  }
  return best;
}

export interface FollowOption extends Option {
  branch: number; // ms, when it leaves the plan
  alt: number; // m, the plan's altitude there
}

/**
 * The altitude the balloon will be flying at time t if nothing changes: the operator's plan (then autonomy's
 * cruise after its resume point), autonomy's own plan, or the hold / present altitude; kept above the safe
 * floor unless the operator accepted the terrain risk.
 */
export function baseAltitude(s: BalloonState): (t: number) => number {
  const pl = s.plan;
  const resume = pl && pl.source !== "auto" ? (pl.resumeAt ?? Infinity) : Infinity;
  const floor = pl?.terrainRisk ? -Infinity : (s.floor ?? 0);
  const after = s.auto?.cruise ?? (pl ? planAlt(pl, resume) : s.alt);
  const level = s.hold?.target ?? s.auto?.cruise ?? s.alt;
  return (t) => Math.max(floor, !pl ? level : t < resume ? planAlt(pl, t) : after);
}

/**
 * Following: fly the present plan ahead (2 min steps, up to FOLLOW_H or its termination) and find the LAST
 * moment it can leave it and still land in the zone: straight down from the plan (tried every 2 min), or to
 * any level (up to the highest it has floated by then), ride it, and descend (moments every 10 min, tried
 * every hour from the far end back, then refined after the latest that works). Returns the latest way in
 * well inside the zone; else the latest inside; else the closest miss.
 */
/** m, highest ground at the zone's centre and corners. */
async function zoneGroundOf(w: WindSource, zone: Zone) {
  const [clat, clon] = zoneCenter(zone);
  const g = await w.ground([{ lat: clat, lon: clon }, ...zone.map(([lat, lon]) => ({ lat, lon }))]);
  return Math.max(0, ...g.filter((z) => Number.isFinite(z)));
}

/** Time for comparing several zones in one look (live, and in the forecast). */
export const ZONES_LIVE_MS = 10_000;
export const ZONES_PREDICT_MS = 5_000;

/** How well a way in works: well inside, inside, close enough to go for, or a miss. */
function zoneTier(o: FollowOption, zone: Zone) {
  return o.miss <= -insideMargin(zone) ? 1 : o.miss <= 0 ? 2 : o.miss <= nearMiss(zone) ? 3 : 4;
}

/**
 * Several landing zones: the follow search for each (the present one first, then the nearest), best first by
 * how well it gets in; on a tie the present one stays, else the one that lets it fly the plan longest (or,
 * missing them all, the closest miss). Stops comparing when its time is up.
 */
async function bestZone(s: BalloonState, w: WindSource, L: LandingState, budgetMs: number) {
  const zones = L.zones!;
  L.zoneGrounds ??= zones.map(() => null);
  const cur = Math.max(0, zones.indexOf(L.zone));
  const d = (z: Zone) => {
    const [la, lo] = zoneCenter(z);
    return Math.hypot(la - s.lat, (lo - s.lon) * Math.cos((s.lat * Math.PI) / 180));
  };
  const order = [cur, ...zones.map((_, i) => i).filter((i) => i !== cur).sort((a, b) => d(zones[a]) - d(zones[b]))];
  const deadline = Date.now() + budgetMs;
  let pick: { i: number; best: FollowOption; ground: number } | null = null;
  for (const i of order) {
    if (pick && Date.now() > deadline) break;
    const ground = (L.zoneGrounds[i] ??= await zoneGroundOf(w, zones[i]));
    const best = await searchFollow(s, w, zones[i], ground);
    if (!best) continue;
    if (!pick) {
      pick = { i, best, ground };
      continue;
    }
    const [a, b] = [zoneTier(pick.best, zones[pick.i]), zoneTier(best, zones[i])];
    const better = b < a || (b === a && pick.i !== cur && (b < 4 ? best.branch > pick.best.branch : best.miss < pick.best.miss));
    if (better) pick = { i, best, ground };
  }
  return pick;
}

export async function searchFollow(s: BalloonState, w: WindSource, zone: Zone, ground: number): Promise<FollowOption | null> {
  const zr = zonerFor(zone);
  const lowest = lowestLevel(s, ground);
  const target = baseAltitude(s);
  const end = Math.min(s.t + FOLLOW_H * H, s.terminateAt ?? Infinity);
  const dt = 120;
  const samples: (Pt & { ceiling: number; col: EnvColumn })[] = [];
  const direct: FollowOption[] = [];
  const x = { lat: s.lat, lon: s.lon, z: s.alt };
  let col: EnvColumn | null = null;
  let ceiling = Math.max(s.alt, s.landing?.ceiling ?? 0);
  let ascending = s.status === "ascending";
  for (let t = s.t; t <= end; t += dt * 1000) {
    if ((t - s.t) % (30 * MIN) === 0) {
      try {
        await w.ensure([x], t + 15 * MIN);
      } catch {
        /* keep flying on what is loaded */
      }
    }
    col = w.column(x.lat, x.lon, t) ?? col;
    if (!col) break;
    if ((t - s.t) % BRANCH_EVERY_MS === 0) samples.push({ t, lat: x.lat, lon: x.lon, z: x.z, ceiling, col });
    if (x.z <= ground + 200) break; // the plan itself comes down here
    // Straight down from here, at each planning rate: the one landing closest to the aim point.
    let pick: FollowOption | null = null;
    for (const rate of [DESCENT_RATE, ...PLAN_RATES.filter((r) => r !== DESCENT_RATE)]) {
      const f = new Flyer(w, { t, lat: x.lat, lon: x.lon, z: x.z }, true, col);
      if (!(await f.vertical(ground, rate, 120))) continue;
      const [tx, ty] = zr.xy(f.p.lat, f.p.lon);
      const o: FollowOption = { cruise: x.z, t, touch: { t: f.p.t, lat: f.p.lat, lon: f.p.lon }, miss: zr.miss(tx, ty), branch: t, alt: x.z, rate };
      if (!pick || pickOption([pick, o], zone) === o) pick = o;
    }
    if (pick) direct.push(pick);
    const want = target(t + dt * 500);
    if (ascending && Math.abs(want - x.z) < 150) ascending = false;
    const rate = ascending ? 5 : 1;
    const dz = Math.max(-rate * dt, Math.min(rate * dt, want - x.z));
    const e = envAt(col, x.z + dz / 2);
    [x.lat, x.lon] = advectLL(x.lat, x.lon, e.u, e.v, dt);
    x.z += dz;
    ceiling = Math.max(ceiling, x.z);
  }
  if (!samples.length && !direct.length) return null;
  const deep = (o: FollowOption | null | undefined) => !!o && o.miss <= -zr.margin;
  const latest = (a: FollowOption | null, b: FollowOption | null) => (!a ? b : !b ? a : b.branch > a.branch ? b : a);
  const closer = (a: FollowOption | null, b: FollowOption | null) => (!a ? b : !b ? a : b.miss < a.miss ? b : a);

  // Straight descents: in the last run of moments that land well inside, the one closest to the aim point.
  let bestDeep: FollowOption | null = null;
  let inside: FollowOption | null = null;
  let closest: FollowOption | null = null;
  let run: FollowOption[] = [];
  let lastRun: FollowOption[] = [];
  for (const o of direct) {
    if (deep(o) && run.length && o.branch - run[run.length - 1].branch <= dt * 1000) run.push(o);
    else run = deep(o) ? [o] : [];
    if (run.length) lastRun = run;
    if (o.miss <= 0) inside = latest(inside, o);
    closest = closer(closest, o);
  }
  if (lastRun.length) bestDeep = lastRun.reduce((a, o) => (zr.distLL(o.touch.lat, o.touch.lon) < zr.distLL(a.touch.lat, a.touch.lon) ? o : a));

  // Leaving for another level: only worth trying at moments later than the latest straight descent.
  const tried = new Map<number, FollowOption | null>();
  const at = async (i: number): Promise<FollowOption | null> => {
    if (tried.has(i)) return tried.get(i)!;
    const b = samples[i];
    const hi = Math.max(b.z, b.ceiling);
    const lv = levelsBetween(Math.min(lowest, hi), hi + (s.ballast > 0.5 ? CLIMB_HEADROOM : 0), b.z, 1500);
    const best = b.z - ground > 200 ? await bestProfile(w, zone, b, ground, lv, BRANCH_H, null, b.col, 2) : null;
    const o = best ? { ...best, branch: b.t, alt: b.z } : null;
    tried.set(i, o);
    return o;
  };
  // From the far end back every 3 h; after the latest that works, forward by the hour, then by 10 min.
  const hour = Math.round(H / BRANCH_EVERY_MS);
  const coarse = hour;
  const last = samples.length - 1;
  const forward = async (i: number, step: number, until: number) => {
    let k = i;
    for (let j = i + step; j < Math.min(samples.length, until); j += step) {
      if (!deep(await at(j))) break;
      k = j;
    }
    return k;
  };
  for (let i = last - (last % coarse); i >= 0 && samples[i].t > (bestDeep?.branch ?? -Infinity); i -= coarse) {
    const o = await at(i);
    if (!o) continue;
    if (deep(o)) {
      const h = await forward(i, hour, i + coarse);
      const k = await forward(h, 1, h + hour);
      // One moment of margin before the last that works.
      const pick = k > i && deep(await at(k - 1)) ? k - 1 : k;
      bestDeep = latest(bestDeep, (await at(pick))!);
      break;
    }
    if (o.miss <= 0) inside = latest(inside, o);
    closest = closer(closest, o);
  }
  return bestDeep ?? inside ?? closest;
}
