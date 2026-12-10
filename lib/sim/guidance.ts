import { envAt, type EnvColumn } from "./atmosphere";
import { LANDING_PLAN_MS, planAlt, type BalloonState } from "./balloon";

/**
 * Landing-zone guidance: geometry and the decisions, independent of where the winds come from.
 *
 * The balloon keeps flying what it was flying (the operator's plan, or autonomy's) for as long as it can:
 * guidance looks ahead along that flight for the LAST moment from which it can still branch off (change
 * altitude, ride a wind, descend) and touch down in the zone, and only leaves the plan then.
 *
 * The balloon steers horizontally only by picking the altitude whose wind carries it where it wants to go.
 * For a landing zone it looks, through the forecast winds, for a cruise altitude and a moment to start the
 * final descent such that the descent (at DESCENT_RATE, drifting with the wind at each height on the way
 * down) touches down inside the polygon. It flies that altitude, starts the descent at that moment, and
 * keeps checking where the descent will end; if the touchdown is obviously going to miss the zone while
 * there is still height to recover, it waves off: arrests the descent, climbs back to its approach altitude
 * and holds there for the operator's next instruction.
 */

/** [lat, lon] vertices of the zone, in order. */
export type Zone = [number, number][];

/** following: still flying the plan, branching off at `branchAt`; approach: branched off, at the approach
 * cruise until the descent; descent; waved_off: holding for instructions; landed. */
export type LandingPhase = "following" | "approach" | "descent" | "waved_off" | "landed";

export interface LandingState {
  zone: Zone;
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
  /** m, the highest it has floated during the approach: the top of the altitudes it may choose (it doesn't
   * spend ballast to climb above where it floats). */
  ceiling?: number;
  note: string;
}

export const DESCENT_RATE = 2.5; // m/s, the final descent (venting)
export const TRANSIT_RATE = 1; // m/s, changing cruise altitude
/** Below this height above the zone's ground the descent is committed: no wave-off. */
export const COMMIT_AGL = 1500;
export const REPLAN_MS = 15 * 60_000;
export const CHECK_MS = 5 * 60_000;
export const SEARCH_H = 36;
/** How far ahead along the plan it looks for the last moment to branch off. */
export const FOLLOW_H = 48;
/** Branch-off moments tried along the plan, this far apart. */
export const BRANCH_EVERY_MS = 30 * 60_000;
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

/** Candidate approach altitudes (m) between the lowest safe and the highest reachable. */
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
  cruise: number;
  t: number; // descent start
  touch: { t: number; lat: number; lon: number };
  miss: number;
}

/**
 * Best option: the earliest touchdown that is well inside the zone; else the earliest inside; else the
 * closest miss (the balloon steers as close as it can and keeps looking).
 */
export function pickOption(options: Option[], zone: Zone, current?: number | null): Option | null {
  if (!options.length) return null;
  const m = insideMargin(zone);
  // Keep the approach altitude already being flown while it still lands inside: no hunting between levels.
  if (current != null) {
    const same = options.filter((o) => Math.abs(o.cruise - current) <= 50 && o.miss <= 0).sort((a, b) => a.miss - b.miss || a.t - b.t);
    const deepSame = same.filter((o) => o.miss <= -m).sort((a, b) => a.t - b.t);
    if (deepSame.length) return deepSame[0];
    if (same.length) return same[0];
  }
  const deep = options.filter((o) => o.miss <= -m).sort((a, b) => a.t - b.t);
  if (deep.length) return deep[0];
  const inside = options.filter((o) => o.miss <= 0).sort((a, b) => a.t - b.t || a.miss - b.miss);
  if (inside.length) return inside[0];
  return [...options].sort((a, b) => a.miss - b.miss || a.t - b.t)[0];
}

/** Wave off: still above the commit height and the touchdown will obviously miss. */
export function shouldWaveOff(zone: Zone, miss: number, agl: number) {
  return agl > COMMIT_AGL && miss > obviousMiss(zone);
}

// ---------------------------------------------------------------- the guidance loop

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

/**
 * Plan the autopilot flies toward a cruise altitude (transit at TRANSIT_RATE). Flown as an operator line
 * (tight band, held level) with terrain avoidance on; the altitudes it chooses from start above the safe
 * floor (weather and terrain) at each search.
 */
function approachPlan(s: BalloonState, cruise: number) {
  const tr = (Math.abs(cruise - s.alt) / TRANSIT_RATE) * 1000;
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

/** The final descent: a straight line to below the ground at DESCENT_RATE, flown with full authority. */
function descentPlan(s: BalloonState, ground: number) {
  const to = ground - 500;
  s.plan = {
    points: [[s.t, s.alt], [s.t + ((s.alt - to) / DESCENT_RATE) * 1000, to]],
    band: 250,
    aggressive: true,
    source: "manual",
    terrainRisk: true,
    resumeAt: s.t + LANDING_PLAN_MS,
  };
  s.hold = null;
  s.holdClock = 30;
}

/**
 * Landing-zone guidance, run before each stretch of flight (live and in the forecast).
 * - Approach: every 15 min (live; the forecast searches only if the live balloon hasn't yet) search cruise
 *   altitudes and descent start times through the forecast winds for a touchdown inside the zone and fly
 *   the best one. When its descent start comes (and it lands inside), begin the final descent.
 * - Descent: every 5 min predict the touchdown from here; an obvious miss with height still in hand →
 *   wave off: back up to the approach altitude and hold there for instructions.
 */
export async function landingGuidance(s: BalloonState, w: WindSource, replan: boolean, latex = false) {
  const L = s.landing;
  if (!L || s.status === "terminated" || latex) return;
  if (s.status === "landed") {
    if (L.phase !== "landed") {
      const miss = zoneMiss(L.zone, s.lat, s.lon);
      s.landing = {
        ...L,
        phase: "landed",
        since: s.t,
        predicted: { t: s.t, lat: s.lat, lon: s.lon, miss: Math.max(0, miss) },
        note: miss <= 0 ? "landed inside the zone" : `landed ${(miss / 1000).toFixed(1)} km outside the zone`,
      };
    }
    return;
  }
  if (L.phase === "waved_off" || L.phase === "landed") return;
  if (L.zoneGround == null) {
    const [clat, clon] = zoneCenter(L.zone);
    const g = await w.ground([{ lat: clat, lon: clon }, ...L.zone.map(([lat, lon]) => ({ lat, lon }))]);
    L.zoneGround = Math.max(0, ...g.filter((z) => Number.isFinite(z)));
  }
  const ground = L.zoneGround;

  if (L.phase === "following") {
    // Looked again shortly before leaving the plan (the forecast too): from where it really is by then.
    const refine = L.branchAt != null && s.t >= L.branchAt - REFINE_MS && L.plannedAt < L.branchAt - REFINE_MS;
    if (((replan || L.plannedAt === 0) && s.t - L.plannedAt >= REPLAN_MS) || refine) {
      L.plannedAt = s.t;
      const what = s.plan && s.plan.source !== "auto" ? "the plan" : "autonomous flight";
      const best = await searchFollow(s, w, L.zone, ground);
      const ownPlan = !!s.plan && s.plan.source !== "auto";
      if (best && best.miss > 0 && ownPlan) {
        // No way in from the operator's plan: keep flying it, and keep looking.
        L.branchAt = null;
        L.descentAt = null;
        L.predicted = { ...best.touch, miss: best.miss };
        L.note = `following ${what}: no way into the zone from it in the next ${FOLLOW_H} h (closest ${(best.miss / 1000).toFixed(1)} km outside); still looking`;
      } else if (best) {
        L.branchAt = best.branch;
        L.cruise = best.cruise;
        L.descentAt = best.miss <= 0 ? best.t : null;
        L.predicted = { ...best.touch, miss: Math.max(0, best.miss) };
        const leave = best.branch <= s.t + CHECK_MS ? "leaving it now" : `leaving it at ${fmtZ(best.branch)}`;
        const how = Math.abs(best.cruise - best.alt) < 200 && best.t - best.branch < 15 * MIN ? "descending from there" : `for ${Math.round(best.cruise)} m, descent at ${fmtZ(best.t)}`;
        L.note =
          best.miss <= 0
            ? `following ${what}; ${leave} ${how}: lands inside the zone`
            : `no way into the zone from ${what} in the next ${FOLLOW_H} h; ${leave} to steer as close as possible (${(best.miss / 1000).toFixed(1)} km at best)`;
      } else {
        L.branchAt = null;
        L.note = `following ${what}: no forecast winds for the approach yet`;
      }
    }
    if (L.branchAt != null && s.t >= L.branchAt - MIN / 2) {
      L.phase = "approach";
      L.since = s.t;
      L.note = L.descentAt != null ? `left the plan: approach at ${Math.round(L.cruise ?? s.alt)} m, descent at ${fmtZ(L.descentAt)}` : "left the plan: steering as close to the zone as possible";
      approachPlan(s, L.cruise ?? s.alt);
    }
  }

  if (L.phase === "approach") {
    if ((replan || L.plannedAt === 0) && s.t - L.plannedAt >= REPLAN_MS) {
      L.plannedAt = s.t;
      const best = await searchApproach(s, w, L.zone, ground);
      if (best) {
        L.cruise = best.cruise;
        L.descentAt = best.miss <= 0 ? best.t : null;
        L.predicted = { ...best.touch, miss: Math.max(0, best.miss) };
        L.note =
          best.miss <= 0
            ? `descent from ${Math.round(best.cruise)} m at ${fmtZ(best.t)} lands inside the zone`
            : `no touchdown inside the zone in the next ${SEARCH_H} h; steering as close as possible (${(best.miss / 1000).toFixed(1)} km at best)`;
        const target = s.plan && !s.plan.terrainRisk ? (s.plan.points.at(-1)?.[1] ?? NaN) : NaN;
        if (!(Math.abs(target - best.cruise) <= 50)) approachPlan(s, best.cruise);
      } else {
        L.note = "no forecast winds for the approach yet";
      }
    }
    if (L.descentAt != null && s.t >= L.descentAt - MIN / 2) {
      L.phase = "descent";
      L.since = s.t;
      L.checkedAt = 0;
      L.note = "final descent";
      descentPlan(s, ground);
    }
  }

  if (L.phase === "descent" && s.t - L.checkedAt >= CHECK_MS) {
    L.checkedAt = s.t;
    // Touchdown from here at the descent rate, the wind column refreshed every 10 min of the way down.
    const td = await descend(w, s.lat, s.lon, s.alt, s.t, ground, true);
    if (!td) return;
    const { lat, lon, t } = td;
    const miss = zoneMiss(L.zone, lat, lon);
    L.predicted = { t, lat, lon, miss: Math.max(0, miss) };
    const agl = s.alt - ground;
    if (shouldWaveOff(L.zone, miss, agl) && s.ballast > 0) {
      const back = L.cruise ?? s.alt + 1000;
      L.phase = "waved_off";
      L.since = s.t;
      L.note = `waved off at ${Math.round(s.alt)} m: touchdown was going to be ${(miss / 1000).toFixed(1)} km outside the zone; climbing back to ${Math.round(back)} m to hold for instructions`;
      // A hold: arrest the descent with ballast, climb back, and wait (holds never hand back by themselves).
      s.hold = { target: back, band: 300 };
      s.plan = { points: [[s.t, back]], band: 300, aggressive: true, source: "manual" };
      s.holdClock = 30;
    } else {
      L.note = agl <= COMMIT_AGL ? "final descent: committed" : miss <= 0 ? "final descent: on track for the zone" : `final descent: touchdown ${(miss / 1000).toFixed(1)} km outside (within tolerance)`;
    }
  }
}

interface Start {
  t: number;
  lat: number;
  lon: number;
  z: number;
}

/**
 * Fly each candidate cruise altitude from `start` through the forecast winds for `hours` (transit at
 * TRANSIT_RATE, 2 min steps) and, every `checkMs` once at the cruise, where a descent started there would touch
 * down. Adds to `out`; false if there are no winds there.
 */
async function flyCruises(w: WindSource, start: Start, cruises: number[], hours: number, zone: Zone, ground: number, out: Option[], descentDt = 60, checkMs = 10 * MIN): Promise<boolean> {
  const tracks = cruises.map((cruise) => ({ cruise, lat: start.lat, lon: start.lon, z: start.z, col: null as EnvColumn | null }));
  const dt = 120;
  const end = start.t + hours * H;
  for (let t = start.t; t < end; t += dt * 1000) {
    if ((t - start.t) % (30 * MIN) === 0) {
      try {
        await w.ensure(tracks, t + 15 * MIN);
      } catch {
        /* keep flying on what is loaded */
      }
    }
    const tenMin = (t - start.t) % checkMs === 0;
    for (const x of tracks) {
      const col = w.column(x.lat, x.lon, t) ?? x.col;
      if (!col) return false;
      x.col = col;
      if (tenMin && Math.abs(x.z - x.cruise) < 200) {
        const touch = await descend(w, x.lat, x.lon, x.z, t, ground, false, descentDt, col);
        if (touch) out.push({ cruise: x.cruise, t, touch, miss: zoneMiss(zone, touch.lat, touch.lon) });
      }
      const dz = Math.max(-TRANSIT_RATE * dt, Math.min(TRANSIT_RATE * dt, x.cruise - x.z));
      const e = envAt(col, x.z + dz / 2);
      [x.lat, x.lon] = advectLL(x.lat, x.lon, e.u, e.v, dt);
      x.z += dz;
    }
  }
  return true;
}

/** Lowest approach cruise: above the safe floor and high enough over the zone to wave off from. */
function lowestCruise(s: BalloonState, ground: number) {
  return Math.max(s.floor ?? 0, s.terrainFloor ?? 0, ground + COMMIT_AGL + 1000) + 300;
}

/** Best approach from where the balloon is now (the earliest touchdown well inside; see pickOption). */
export async function searchApproach(s: BalloonState, w: WindSource, zone: Zone, ground: number): Promise<Option | null> {
  const lowest = lowestCruise(s, ground);
  const L = s.landing;
  const highest = Math.max(s.alt, s.auto?.cruise ?? 0, L?.ceiling ?? 0);
  if (L) L.ceiling = highest;
  const alts = approachAltitudes(Math.min(lowest, highest), highest, s.alt);
  if (L?.cruise != null && L.cruise <= highest && !alts.includes(L.cruise)) alts.push(L.cruise);
  const options: Option[] = [];
  if (!(await flyCruises(w, { t: s.t, lat: s.lat, lon: s.lon, z: s.alt }, alts, SEARCH_H, zone, ground, options))) return null;
  return pickOption(options, zone, L?.cruise);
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
function baseAltitude(s: BalloonState): (t: number) => number {
  const pl = s.plan;
  const resume = pl && pl.source !== "auto" ? (pl.resumeAt ?? Infinity) : Infinity;
  const floor = pl?.terrainRisk ? -Infinity : (s.floor ?? 0);
  const after = s.auto?.cruise ?? (pl ? planAlt(pl, resume) : s.alt);
  const level = s.hold?.target ?? s.auto?.cruise ?? s.alt;
  return (t) => Math.max(floor, !pl ? level : t < resume ? planAlt(pl, t) : after);
}

/**
 * Following: fly the present plan ahead (2 min steps, up to FOLLOW_H or its termination) and find the LAST
 * moment from which it can still land in the zone: a descent straight down from the plan (tried every 2 min
 * along it), or a branch-off to another cruise altitude (up to the highest it has floated by then) with a
 * descent from there within BRANCH_H (branch moments every 30 min: tried every 2 h from the far end back,
 * then refined after the latest that works). Returns the latest way in well inside the zone; else the
 * latest inside; else the closest miss.
 */
export async function searchFollow(s: BalloonState, w: WindSource, zone: Zone, ground: number): Promise<FollowOption | null> {
  const lowest = lowestCruise(s, ground);
  const target = baseAltitude(s);
  const end = Math.min(s.t + FOLLOW_H * H, s.terminateAt ?? Infinity);
  const dt = 120;
  const m = insideMargin(zone);
  const samples: (Start & { ceiling: number })[] = [];
  const direct: FollowOption[] = [];
  const x = { lat: s.lat, lon: s.lon, z: s.alt, col: null as EnvColumn | null };
  let ceiling = Math.max(s.alt, s.landing?.ceiling ?? 0);
  let ascending = s.status === "ascending";
  for (let t = s.t; t <= end; t += dt * 1000) {
    if ((t - s.t) % BRANCH_EVERY_MS === 0) samples.push({ t, lat: x.lat, lon: x.lon, z: x.z, ceiling });
    if ((t - s.t) % (30 * MIN) === 0) {
      try {
        await w.ensure([x], t + 15 * MIN);
      } catch {
        /* keep flying on what is loaded */
      }
    }
    const col = w.column(x.lat, x.lon, t) ?? x.col;
    if (!col) break;
    x.col = col;
    if (x.z > ground + 200) {
      const touch = await descend(w, x.lat, x.lon, x.z, t, ground, true, 120, col);
      if (touch) direct.push({ cruise: x.z, t, touch, miss: zoneMiss(zone, touch.lat, touch.lon), branch: t, alt: x.z });
    } else break; // the plan itself comes down here
    const want = target(t + dt * 500);
    if (ascending && Math.abs(want - x.z) < 150) ascending = false;
    const rate = ascending ? 5 : 1;
    const dz = Math.max(-rate * dt, Math.min(rate * dt, want - x.z));
    const e = envAt(col, x.z + dz / 2);
    [x.lat, x.lon] = advectLL(x.lat, x.lon, e.u, e.v, dt);
    x.z += dz;
    ceiling = Math.max(ceiling, x.z);
  }
  if (!samples.length) return null;
  const deep = (o: FollowOption | null | undefined) => !!o && o.miss <= -m;
  const latest = (a: FollowOption | null, b: FollowOption | null) => (!a ? b : !b ? a : b.branch > a.branch ? b : a);
  const closer = (a: FollowOption | null, b: FollowOption | null) => (!a ? b : !b ? a : b.miss < a.miss ? b : a);

  let bestDeep: FollowOption | null = null;
  let inside: FollowOption | null = null;
  let closest: FollowOption | null = null;
  // Straight descents: the middle of the last run of moments that land well inside (the touchdown sweeps
  // across the zone; its middle leaves the most room for where the balloon really is by then).
  let run: FollowOption[] = [];
  let lastRun: FollowOption[] = [];
  for (const o of direct) {
    if (deep(o) && run.length && o.branch - run[run.length - 1].branch <= dt * 1000) run.push(o);
    else run = deep(o) ? [o] : [];
    if (run.length) lastRun = run;
    if (o.miss <= 0) inside = latest(inside, o);
    closest = closer(closest, o);
  }
  if (lastRun.length) bestDeep = lastRun[Math.floor(lastRun.length / 2)];

  // Branch-offs to another cruise: only worth trying at moments later than the latest straight descent.
  const tried = new Map<number, FollowOption | null>();
  const at = async (i: number): Promise<FollowOption | null> => {
    if (tried.has(i)) return tried.get(i)!;
    const b = samples[i];
    const opts: Option[] = [];
    const hi = Math.max(b.z, b.ceiling);
    const alts = b.z - ground > 200 ? approachAltitudes(Math.min(lowest, hi), hi, b.z).filter((c) => Math.abs(c - b.z) >= 200) : [];
    if (alts.length) await flyCruises(w, b, alts, BRANCH_H, zone, ground, opts, 180, 4 * MIN);
    const best = pickOption(opts, zone);
    const o = best ? { ...best, branch: b.t, alt: b.z } : null;
    tried.set(i, o);
    return o;
  };
  const coarse = Math.round((2 * H) / BRANCH_EVERY_MS);
  const last = samples.length - 1;
  for (let i = last - (last % coarse); i >= 0 && samples[i].t > (bestDeep?.branch ?? -Infinity); i -= coarse) {
    const o = await at(i);
    if (!o) continue;
    if (deep(o)) {
      // Refine forward: the latest of a run of working moments starting here.
      let pick = o;
      for (let j = i + 1; j < Math.min(samples.length, i + coarse); j++) {
        const q = await at(j);
        if (!deep(q)) break;
        pick = q!;
      }
      bestDeep = latest(bestDeep, pick);
      break;
    }
    if (o.miss <= 0) inside = latest(inside, o);
    closest = closer(closest, o);
  }
  return bestDeep ?? inside ?? closest;
}
