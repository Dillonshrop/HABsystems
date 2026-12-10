import { envAt, type EnvColumn } from "./atmosphere";
import { LANDING_PLAN_MS, type BalloonState } from "./balloon";

/**
 * Landing-zone guidance: geometry and the decisions, independent of where the winds come from.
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

export type LandingPhase = "approach" | "descent" | "waved_off" | "landed";

export interface LandingState {
  zone: Zone;
  phase: LandingPhase;
  since: number; // ms, phase start
  cruise: number | null; // m, approach altitude chosen
  descentAt: number | null; // ms, planned start of the final descent (null: no touchdown in the zone found yet)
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
export function descentTouchdown(lat: number, lon: number, z: number, t: number, ground: number, wind: (z: number) => { u: number; v: number }, rate = DESCENT_RATE) {
  const dt = 60;
  while (z > ground) {
    const step = Math.min(dt, (z - ground) / rate);
    const w = wind(z - (rate * step) / 2);
    [lat, lon] = advectLL(lat, lon, w.u, w.v, step);
    z -= rate * step;
    t += step * 1000;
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
    if (L.descentAt != null && s.t >= L.descentAt - 5 * MIN) {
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
    let lat = s.lat;
    let lon = s.lon;
    let z = s.alt;
    let t = s.t;
    while (z > ground) {
      await w.ensure([{ lat, lon }], t);
      const col = w.column(lat, lon, t);
      if (!col) break;
      const zEnd = Math.max(ground, z - DESCENT_RATE * 600);
      const leg = descentTouchdown(lat, lon, z, t, zEnd, (h) => envAt(col, h));
      ({ lat, lon, t } = leg);
      z = zEnd;
    }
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

/**
 * Fly each candidate cruise altitude through the forecast winds (transit at TRANSIT_RATE, 2 min steps)
 * and, every 10 min along it, where a descent started there would touch down. Returns the best option.
 */
export async function searchApproach(s: BalloonState, w: WindSource, zone: Zone, ground: number): Promise<Option | null> {
  const lowest = Math.max(s.floor ?? 0, s.terrainFloor ?? 0, ground + COMMIT_AGL + 1000) + 300;
  const L = s.landing;
  const highest = Math.max(s.alt, s.auto?.cruise ?? 0, L?.ceiling ?? 0);
  if (L) L.ceiling = highest;
  const alts = approachAltitudes(Math.min(lowest, highest), highest, s.alt);
  if (L?.cruise != null && L.cruise <= highest && !alts.includes(L.cruise)) alts.push(L.cruise);
  const tracks = alts.map((cruise) => ({ cruise, lat: s.lat, lon: s.lon, z: s.alt, col: null as EnvColumn | null }));
  const options: Option[] = [];
  const dt = 120;
  const end = s.t + SEARCH_H * H;
  for (let t = s.t; t < end; t += dt * 1000) {
    if ((t - s.t) % (30 * MIN) === 0) {
      try {
        await w.ensure(tracks, t + 15 * MIN);
      } catch {
        /* keep flying on what is loaded */
      }
    }
    const tenMin = (t - s.t) % (10 * MIN) === 0;
    for (const x of tracks) {
      const col = w.column(x.lat, x.lon, t) ?? x.col;
      if (!col) return null;
      x.col = col;
      if (tenMin && Math.abs(x.z - x.cruise) < 200) {
        const touch = descentTouchdown(x.lat, x.lon, x.z, t, ground, (h) => envAt(col, h));
        options.push({ cruise: x.cruise, t, touch, miss: zoneMiss(zone, touch.lat, touch.lon) });
      }
      const dz = Math.max(-TRANSIT_RATE * dt, Math.min(TRANSIT_RATE * dt, x.cruise - x.z));
      const e = envAt(col, x.z + dz / 2);
      [x.lat, x.lon] = advectLL(x.lat, x.lon, e.u, e.v, dt);
      x.z += dz;
    }
  }
  return pickOption(options, zone, L?.cruise);
}
