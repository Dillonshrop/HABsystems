import { envAt, type EnvColumn } from "./atmosphere";
import { planAlt, type BalloonState, type FlightPlan } from "./balloon";
import { advectLL, baseAltitude, CLIMB_HEADROOM, levelsBetween, type Pt, type WindSource } from "./guidance";

/**
 * Overfly guidance: points of interest the operator wants the balloon to pass as close to as it can, in
 * order. It steers the same way landing guidance does, by picking the altitude whose wind carries it where it
 * wants to go, but there is no touchdown: it only tries to make the closest approach to the next point as
 * close as possible, then moves on to the next, and when they are all passed it is back on the plan.
 *
 * Every so often (more often as the point gets near), from where the balloon really is, it compares:
 * - flying the operator's plan as it is;
 * - going now to any level and riding it;
 * - either of those for a while (1–12 h), then switching to another level.
 * It keeps the plan (or the level it is on) unless another choice gets meaningfully closer, and flies the
 * first leg of the best choice. Once the closest approach is now, the point counts as passed.
 *
 * Operator-only: nothing about the points is shown on the public pages (see `publicState`).
 */

export type Poi = [number, number]; // [lat, lon]

export interface OverflyPass {
  i: number; // index of the point
  t: number; // ms, closest approach
  lat: number;
  lon: number;
  dist: number; // m
}

export interface OverflyState {
  points: Poi[];
  next: number; // index of the point being steered for (points.length: all passed)
  /** following: on the operator's plan (it is as good as anything); steering: on a level of its own; done. */
  phase: "following" | "steering" | "done";
  /** The operator's plan (manual / suggested) it returns to; null: autonomy. */
  plan0: FlightPlan | null;
  cruise: number | null; // m, level being ridden (steering)
  /** Best closest approach to the next point found by the last search. */
  predicted: { t: number; lat: number; lon: number; dist: number } | null;
  /** The second leg of the best choice, if any: switch to `alt` at `t`. */
  then: { t: number; alt: number } | null;
  plannedAt: number; // ms, last search
  nextSearch: number; // ms, when to search again
  /** m, the highest it has floated: the top of the levels it may choose (plus some climb with ballast). */
  ceiling: number;
  passes: OverflyPass[];
  /** The closest it has actually been to the next point so far. */
  closest?: { t: number; lat: number; lon: number; dist: number } | null;
  note: string;
}

/** Hours ahead it looks for the closest approach. */
export const OVERFLY_H = 36;
/** Re-search at least this often live, and in the forecast. */
export const OVERFLY_LIVE_MS = 10 * 60_000;
export const OVERFLY_PREDICT_MS = 30 * 60_000;
/** Hours after which it may switch to a second level. */
const SWITCH_H = [1, 2, 3, 4, 6, 8, 12];
/** A different choice must get at least this much closer (m, or this fraction of the distance). */
const CHANGE_M = 1000;
const CHANGE_FRAC = 0.1;
/** m of closest approach an altitude change must buy, per m of altitude. */
const VERT_COST = 0.15;

const MIN = 60_000;
const H = 60 * MIN;
const fmtZ = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";
const km = (m: number) => (m < 10_000 ? (m / 1000).toFixed(1) : Math.round(m / 1000).toString());

/** Metres between two points (flat, fine at the distances that matter here). */
export function distM(lat1: number, lon1: number, lat2: number, lon2: number) {
  let dl = lon2 - lon1;
  if (dl > 180) dl -= 360;
  if (dl < -180) dl += 360;
  const k = 111_195;
  return Math.hypot((lat2 - lat1) * k, dl * k * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180));
}

export function newOverfly(s: BalloonState, points: Poi[]): OverflyState {
  return {
    points,
    next: 0,
    phase: "following",
    plan0: s.plan && s.plan.source !== "auto" ? structuredClone(s.plan) : null,
    cruise: null,
    predicted: null,
    then: null,
    plannedAt: 0,
    nextSearch: 0,
    ceiling: s.alt,
    passes: [],
    note: "looking for the closest way past the first point",
  };
}

interface Closest {
  d: number;
  t: number;
  lat: number;
  lon: number;
}

/**
 * Fly from `start` with the altitude following `alt(t)` (up at 1 m/s, or 5 while still on the launch climb;
 * down at 2), 4-min steps, until `end`; the closest approach to the point, and where it is at the `snaps`
 * times. Stops early once it is well past the closest approach.
 */
async function flyLeg(w: WindSource, start: Pt, alt: (t: number) => number, end: number, poi: Poi, fetch: boolean, snaps: number[] = [], ascending = false, col0: EnvColumn | null = null) {
  const dt = 240;
  const p = { ...start };
  let col = col0;
  let colAt = col0 ? start.t : -Infinity;
  let fetchedAt = -Infinity;
  const best: Closest = { d: distM(p.lat, p.lon, poi[0], poi[1]), t: p.t, lat: p.lat, lon: p.lon };
  const at = new Map<number, Pt & { col: EnvColumn | null }>();
  let si = 0;
  while (si < snaps.length && snaps[si] <= p.t) si++;
  while (p.t < end) {
    if (p.t - colAt >= (fetch ? 10 : 20) * MIN || !col) {
      if (fetch && p.t - fetchedAt >= H) {
        fetchedAt = p.t;
        try {
          await w.ensure([p], p.t + 15 * MIN);
        } catch {
          /* fly on what is loaded */
        }
      }
      col = w.column(p.lat, p.lon, p.t) ?? col;
      colAt = p.t;
      if (!col) break;
    }
    const want = alt(p.t + dt * 500);
    if (ascending && Math.abs(want - p.z) < 150) ascending = false;
    const up = ascending ? 5 : 1;
    const dz = Math.max(-2 * dt, Math.min(up * dt, want - p.z));
    const e = envAt(col, p.z + dz / 2);
    [p.lat, p.lon] = advectLL(p.lat, p.lon, e.u, e.v, dt);
    p.z += dz;
    p.t += dt * 1000;
    const d = distM(p.lat, p.lon, poi[0], poi[1]);
    if (d < best.d) Object.assign(best, { d, t: p.t, lat: p.lat, lon: p.lon });
    while (si < snaps.length && snaps[si] <= p.t) at.set(snaps[si++], { ...p, col });
    // Well past the closest approach (and every snapshot taken): nothing better ahead on this leg.
    if (si >= snaps.length && d > best.d + Math.max(100_000, best.d) && p.t - best.t > 3 * H) break;
  }
  return { best, at };
}

interface Choice {
  first: number | null; // m, level of the first leg (null: the operator's plan / autonomy)
  then: { t: number; alt: number } | null;
  best: Closest;
  dz: number; // m, altitude changes it takes (gas and ballast)
}

/** Best way past `poi` from where the balloon is now (see the module comment). */
export async function searchOverfly(s: BalloonState, w: WindSource, O: OverflyState, poi: Poi, budgetMs = 6000): Promise<Choice | null> {
  const deadline = Date.now() + budgetMs;
  const end = Math.min(s.t + OVERFLY_H * H, s.terminateAt ?? Infinity);
  const lo = Math.max(s.floor ?? 0, s.terrainFloor ?? 0, (s.ground ?? 0) + 1500);
  const hi = Math.max(s.alt, s.auto?.cruise ?? 0, O.ceiling);
  const top = hi + (s.ballast > 0.5 ? CLIMB_HEADROOM : 0);
  const start: Pt = { t: s.t, lat: s.lat, lon: s.lon, z: s.alt };
  const base = baseAltitude({ ...s, plan: O.plan0, hold: O.plan0 ? s.hold : null });
  const ascending = s.status === "ascending";
  const snapT = SWITCH_H.map((h) => s.t + h * H).filter((t) => t < end - H);
  const fine = levelsBetween(Math.min(lo, hi), top, s.alt, 500);
  const coarse = levelsBetween(Math.min(lo, hi), top, s.alt, 1000);
  // Only a few legs fetch winds they reach (the rest fly on what those loaded): keeps the requests down.
  const fetchers = new Set(levelsBetween(Math.min(lo, hi), top, s.alt, 2000));
  const choices: Choice[] = [];

  // First legs: the plan, and every level (the coarse ones keep snapshots for a second leg).
  const firsts: { first: number | null; at: Map<number, Pt & { col: EnvColumn | null }> }[] = [];
  const planLeg = await flyLeg(w, start, base, end, poi, true, snapT, ascending);
  choices.push({ first: null, then: null, best: planLeg.best, dz: 0 });
  firsts.push({ first: null, at: planLeg.at });
  for (const A of fine) {
    const leg = await flyLeg(w, start, () => A, end, poi, fetchers.has(A), coarse.includes(A) ? snapT : []);
    choices.push({ first: A, then: null, best: leg.best, dz: Math.abs(A - s.alt) });
    if (coarse.includes(A)) firsts.push({ first: A, at: leg.at });
  }
  if (!choices.some((c) => Number.isFinite(c.best.d))) return null;

  // Then a second level, from where each first leg is at each switch time.
  // (Most promising first legs first, as far as the time allows.)
  const firstD = (f: { first: number | null }) => choices.find((c) => c.first === f.first && !c.then)!.best.d;
  firsts.sort((a, b) => firstD(a) - firstD(b));
  outer: for (const f of firsts) {
    for (const [tS, p] of f.at) {
      if (Date.now() > deadline) break outer;
      const zNow = p.z;
      for (const B of coarse) {
        if (Math.abs(B - zNow) < 400) continue;
        const leg = await flyLeg(w, p, () => B, end, poi, false, [], false, p.col);
        // The closest of the two legs (the first may already have passed closer).
        const first = choices.find((c) => c.first === f.first && !c.then)!;
        const best = first.best.t <= tS && first.best.d < leg.best.d ? first.best : leg.best;
        if (best !== first.best) choices.push({ first: f.first, then: { t: tS, alt: B }, best, dz: first.dz + Math.abs(B - zNow) });
      }
    }
  }
  return pick(choices, O);
}

/** The closest, keeping what it is flying unless another choice is meaningfully closer. */
function pick(choices: Choice[], O: OverflyState): Choice | null {
  const current = O.phase === "steering" && O.cruise != null ? O.cruise : null;
  const same = (c: Choice) => (current == null ? c.first == null : c.first != null && Math.abs(c.first - current) < 250);
  // Altitude changes cost gas going down and ballast coming back up: worth it only for real gains.
  const score = (c: Choice) => c.best.d + (same(c) ? 0 : Math.max(CHANGE_M, CHANGE_FRAC * c.best.d)) + (c.then ? Math.max(300, 0.03 * c.best.d) : 0) + VERT_COST * c.dz;
  let best: Choice | null = null;
  for (const c of choices) if (Number.isFinite(c.best.d) && (!best || score(c) < score(best))) best = c;
  return best;
}

/**
 * The plan that flies a choice: the first leg (the operator's plan, or to level A and stay) until the switch,
 * the second level until the closest approach, then back on the operator's plan (or to autonomy).
 */
function choicePlan(s: BalloonState, O: OverflyState, c: Choice) {
  const plan0 = O.plan0;
  const legEnd = c.then ? c.then.t : c.best.t;
  if (c.first == null && !c.then) {
    // Nothing better than the plan: fly it (or autonomy) as it is.
    s.plan = plan0 ? structuredClone(plan0) : null;
    s.hold = null;
    return;
  }
  const pts: [number, number][] = [];
  const move = (t: number, from: number, to: number) => t + (Math.abs(to - from) / (to > from ? 1 : 2)) * 1000;
  let t = s.t;
  let z = s.alt;
  if (c.first == null) {
    // The plan until the switch.
    const base = baseAltitude({ ...s, plan: plan0, hold: plan0 ? s.hold : null });
    pts.push([s.t, base(s.t)]);
    for (const [tp, zp] of plan0?.points ?? []) if (tp > s.t && tp < legEnd) pts.push([tp, zp]);
    t = legEnd;
    z = base(legEnd);
    pts.push([t, z]);
  } else {
    pts.push([s.t, s.alt]);
    const t1 = move(s.t, s.alt, c.first);
    if (t1 > s.t + MIN) pts.push([t1, c.first]);
    else pts[0][1] = c.first;
    t = Math.max(t1, legEnd);
    z = c.first;
    if (t > pts[pts.length - 1][0] + MIN) pts.push([t, z]);
  }
  if (c.then) {
    const t2 = move(t, z, c.then.alt);
    pts.push([t2, c.then.alt]);
    t = Math.max(t2 + MIN, c.best.t);
    z = c.then.alt;
    pts.push([t, z]);
  }
  if (plan0) {
    // Back to the operator's line after the closest approach.
    const tr = move(t, z, planAlt(plan0, t));
    const back = Math.max(tr, t + MIN);
    pts.push([back, planAlt(plan0, back)]);
    for (const p of plan0.points) if (p[0] > back) pts.push([p[0], p[1]]);
    s.plan = { ...structuredClone(plan0), points: pts, band: Math.min(plan0.band, 500) };
  } else {
    // From autonomy: hand back to it once past the point.
    s.plan = { points: pts, band: 500, aggressive: false, source: "manual", resumeAt: t + MIN };
  }
  s.hold = null;
  s.holdClock = 30;
}

/** Passed the point: record the closest approach and go on to the next. */
function passPoint(s: BalloonState, O: OverflyState) {
  const poi = O.points[O.next];
  const now = { t: s.t, lat: s.lat, lon: s.lon, dist: distM(s.lat, s.lon, poi[0], poi[1]) };
  O.passes.push({ i: O.next, ...(O.closest && O.closest.dist < now.dist ? O.closest : now) });
  O.next++;
  O.closest = null;
  O.predicted = null;
  O.then = null;
  O.nextSearch = 0;
  if (O.next >= O.points.length) {
    O.phase = "done";
    O.cruise = null;
    // Back on the operator's plan (or autonomy).
    s.plan = O.plan0 ? structuredClone(O.plan0) : null;
    s.hold = null;
    s.holdClock = 30;
    O.note = `all ${O.points.length} point${O.points.length > 1 ? "s" : ""} passed; back on ${O.plan0 ? "the plan" : "autonomous flight"}`;
  }
}

/**
 * Overfly guidance, run before each stretch of flight (live and in the forecast). Landing guidance takes over
 * once it leaves the plan for the landing; until then the two share the flight (the landing looks ahead from
 * whatever this leaves in the plan).
 */
export async function overflyGuidance(s: BalloonState, w: WindSource, live: boolean) {
  const O = s.overfly;
  if (!O || O.phase === "done") return;
  if (s.status === "landed" || s.status === "terminated" || (s.landing && s.landing.phase !== "following")) {
    O.phase = "done";
    O.note = `ended with ${O.passes.length} of ${O.points.length} passed (${s.landing && s.landing.phase !== "following" ? "landing" : "flight over"})`;
    return;
  }
  O.ceiling = Math.max(O.ceiling, s.status === "ascending" ? 0 : s.alt);
  const target = O.points[O.next];
  const d = distM(s.lat, s.lon, target[0], target[1]);
  if (!O.closest || d < O.closest.dist) O.closest = { t: s.t, lat: s.lat, lon: s.lon, dist: d };
  // At the predicted closest approach: look again (the flight never matches the forecast exactly); it is
  // passed once no choice gets any closer (or long after, whatever the searches say).
  if (O.predicted && s.t >= O.predicted.t - MIN / 2) {
    if (s.t > O.predicted.t + 3 * H) passPoint(s, O);
    else if (s.t - O.plannedAt >= 5 * MIN) O.nextSearch = Math.min(O.nextSearch, s.t);
  }
  if (O.next >= O.points.length || s.t < O.nextSearch) return;

  const poi = O.points[O.next];
  const c = await searchOverfly(s, w, O, poi, live ? 8000 : 3000);
  O.plannedAt = s.t;
  if (!c) {
    O.nextSearch = s.t + OVERFLY_LIVE_MS;
    O.note = `point ${O.next + 1}/${O.points.length}: no forecast winds yet`;
    return;
  }
  if (c.best.t <= s.t + MIN) {
    // Every choice only gets further away: this is as close as it gets.
    O.predicted = { t: s.t, lat: s.lat, lon: s.lon, dist: c.best.d };
    passPoint(s, O);
    if (O.next < O.points.length) return overflyGuidance(s, w, live);
    return;
  }
  O.predicted = { t: c.best.t, lat: c.best.lat, lon: c.best.lon, dist: c.best.d };
  O.then = c.then;
  O.phase = c.first == null ? "following" : "steering";
  O.cruise = c.first;
  // Search again sooner as the point gets near.
  const every = live ? OVERFLY_LIVE_MS : OVERFLY_PREDICT_MS;
  O.nextSearch = s.t + Math.max(every, Math.min(3 * H, (c.best.t - s.t) / 4));
  choicePlan(s, O, c);
  const n = `point ${O.next + 1}/${O.points.length}`;
  const how =
    c.first == null
      ? c.then
        ? `following the plan, then ${Math.round(c.then.alt)} m from ${fmtZ(c.then.t)}`
        : "following the plan"
      : `riding ${Math.round(c.first)} m${c.then ? `, then ${Math.round(c.then.alt)} m from ${fmtZ(c.then.t)}` : ""}`;
  O.note = `${n}: ${how}; closest ${km(c.best.d)} km at ${fmtZ(c.best.t)}`;
}

/** Overfly points from a request: 1–20 [lat, lon]. */
export function parsePois(x: unknown): Poi[] {
  if (!Array.isArray(x)) throw new Error("overfly points must be a list of [lat, lon]");
  const pts = x.map((p) => {
    if (!Array.isArray(p) || p.length < 2) throw new Error("each overfly point is [lat, lon]");
    const lat = Number(p[0]);
    const lon = Number(p[1]);
    if (!(Math.abs(lat) <= 85) || !(Math.abs(lon) <= 180)) throw new Error("overfly point out of range");
    return [+lat.toFixed(5), +lon.toFixed(5)] as Poi;
  });
  if (!pts.length) throw new Error("no overfly points");
  if (pts.length > 20) throw new Error("at most 20 overfly points");
  return pts;
}
