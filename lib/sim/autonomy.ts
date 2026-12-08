import type { AutoConfig } from "./balloon";

const H = 3600_000;
export const SYNOPTIC_MS = 12 * H;
/**
 * Dip profile. What costs consumables is changing the vertical rate (a transit needs a lift offset to
 * overcome drag and the gas's adiabatic warming/cooling, made by venting or dropping ballast), so the
 * legs are slow in the stratosphere (long gas thermal time constant), quicker in the troposphere, and
 * slow again into and out of the bottom where the balloon has to reverse.
 */
export const DIP_BREAK = 12000; // m
export const DIP_STRAT = 0.3; // m/s above DIP_BREAK
export const DIP_TROP = 1.0; // m/s below
export const DIP_SLOW = 0.3; // m/s over the last DIP_SLOW_DEPTH above the bottom
export const DIP_SLOW_DEPTH = 1500; // m
export const DIP_MAX_DEPTH = 10000; // m below cruise
export const DIP_GAP = 30 * 60_000; // ms at cruise between one dip and the next

/** Descent leg from cruise to bottom as [seconds from start, alt] points (the climb mirrors it). */
function descentLeg(cruise: number, bottom: number): [number, number][] {
  const slowTop = Math.min(cruise, bottom + DIP_SLOW_DEPTH);
  const marks = [cruise, Math.max(slowTop, Math.min(cruise, DIP_BREAK)), slowTop, bottom].filter(
    (z, i, a) => i === 0 || z < a[i - 1],
  );
  const out: [number, number][] = [[0, cruise]];
  let t = 0;
  for (let i = 1; i < marks.length; i++) {
    const hi = marks[i - 1];
    const lo = marks[i];
    const rate = lo < slowTop ? DIP_SLOW : lo >= DIP_BREAK ? DIP_STRAT : DIP_TROP;
    t += (hi - lo) / rate;
    out.push([t, lo]);
  }
  return out;
}

function legSeconds(cruise: number, bottom: number) {
  const leg = descentLeg(cruise, bottom);
  return leg[leg.length - 1][0];
}
export const AUTO_BAND = 1200; // m cruise dead band

/** Altitude band an autonomous balloon keeps to (stratospheric profile). */
export interface Band {
  min: number;
  max: number;
}
export const STRAT_BAND: Band = { min: 9000, max: 24000 };
/** Margins kept inside the band in autonomous flight: dips bottom out 2.5 km above it (the autopilot can
 * overshoot a dip bottom by ~1 km), cruise stays 1.5 km below its top. */
export const BAND_MARGIN = 1500;
export const BAND_BOTTOM_MARGIN = 2500;
/** Bigger, heavier envelope that floats at ~20–22 km, and more ballast to spend up there. */
export const STRAT_PARAMS = { vMax: 130, envelopeMass: 4.0 };
export const STRAT_BALLAST = 5;

export function clampCruise(cruise: number, band: Band | null | undefined) {
  if (!band) return cruise;
  return Math.max(band.min + BAND_BOTTOM_MARGIN + 2500, Math.min(band.max - BAND_MARGIN, cruise));
}
/** Safe floor with the band's lower edge: autonomous flight treats the band bottom as a floor. */
export function bandFloor(floor: number, band: Band | null | undefined) {
  return band ? Math.max(floor, band.min) : floor;
}

/** [t ms, alt m] series, linear between points, clamped at the ends. */
export type Series = [number, number][];

export function seriesAt(s: Series | null | undefined, t: number, fallback: number) {
  if (!s || !s.length) return fallback;
  if (t <= s[0][0]) return s[0][1];
  for (let i = 1; i < s.length; i++) {
    if (t <= s[i][0]) {
      const [t0, a0] = s[i - 1];
      const [t1, a1] = s[i];
      return t1 === t0 ? a1 : a0 + ((t - t0) / (t1 - t0)) * (a1 - a0);
    }
  }
  return s[s.length - 1][1];
}

/** Soundings per day: explicit setting, else from remaining ballast (2 while healthy, 1 to conserve, 0 to survive). */
export function soundingsPerDay(cfg: AutoConfig | undefined, ballastPct: number): 0 | 1 | 2 {
  if (cfg?.soundings != null) return cfg.soundings;
  if (ballastPct < 35) return 0; // keep a reserve for nights and weather
  return ballastPct >= 80 ? 2 : 1;
}

/** Local solar hour (0–24) at a longitude for a UTC time. */
export function localHour(t: number, lon: number) {
  const h = (t / H) % 24;
  return (((h + lon / 15) % 24) + 24) % 24;
}

export interface Dip {
  synoptic: number; // ms, 00Z or 12Z the descent sounding completes by
  start: number; // ms, leave cruise
  bottom: number; // m
  end: number; // ms, back at cruise
  cruise: number; // m
}

/**
 * Sounding dips over [from, to]: descend from cruise to just above the safe floor so the descent
 * profile completes at 00Z/12Z, pause, climb back. With one per day it picks whichever synoptic time
 * falls nearest local dawn — the night's cooling carries the balloon down and morning heating brings it
 * back up, so the dip costs the least ballast. A dip is skipped where weather pushes the floor to within
 * 2.5 km of cruise.
 */
export function planDips(opts: {
  from: number;
  to: number;
  cruise: number;
  lon: number;
  perDay: 0 | 1 | 2;
  floorAt: (t: number) => number;
  band?: Band | null; // stratospheric profile: dips stay BAND_MARGIN above the band bottom
  keep?: Dip[]; // dips from the previous plan; any already under way are always completed
}): Dip[] {
  const { from, to, cruise, lon, perDay, floorAt } = opts;
  const dips: Dip[] = (opts.keep ?? []).filter((d) => d.start <= from && d.end >= from);
  if (perDay === 0) return dips;
  const first = Math.floor(from / SYNOPTIC_MS) * SYNOPTIC_MS;
  for (let S = first; S <= to + SYNOPTIC_MS; S += SYNOPTIC_MS) {
    if (perDay === 1) {
      // Pair each 00Z with the following 12Z (one UTC day) and keep the one nearer local dawn (06:30).
      const day0 = Math.floor(S / (24 * H)) * 24 * H;
      const cands = [day0, day0 + SYNOPTIC_MS];
      const score = (t: number) => {
        const d = Math.abs(localHour(t, lon) - 6.5);
        return Math.min(d, 24 - d);
      };
      const best = score(cands[0]) <= score(cands[1]) ? cands[0] : cands[1];
      if (S !== best) continue;
    }
    const bandBottom = opts.band ? opts.band.min + BAND_BOTTOM_MARGIN : -Infinity;
    let bottom = Math.round(Math.max(floorAt(S) + 300, cruise - DIP_MAX_DEPTH, bandBottom) / 100) * 100;
    // Two a day: each dip must fit inside its 12 h slot (descent, 15 min at the bottom, climb, and a
    // DIP_GAP back at cruise before the next), so a dip too deep for that is made shallower rather
    // than dropped.
    if (perDay === 2) while (bottom <= cruise - 2500 && 2 * legSeconds(cruise, bottom) * 1000 + 15 * 60_000 + DIP_GAP > SYNOPTIC_MS) bottom += 100;
    if (bottom > cruise - 2500) continue;
    const leg = legSeconds(cruise, bottom) * 1000;
    const dip: Dip = { synoptic: S, start: S - leg, bottom, end: S + 15 * 60_000 + leg, cruise };
    if (dip.start <= from) continue; // never start a dip late (it would miss its synoptic time)
    if (dip.start > to) continue;
    if (dips.some((d) => dip.start < d.end + DIP_GAP && dip.end > d.start - DIP_GAP)) continue;
    dips.push(dip);
  }
  return dips;
}

/** Altitude points for one dip: descent, 15 min at the bottom, mirrored climb. */
function dipPoints(d: Dip): Series {
  const leg = descentLeg(d.cruise, d.bottom);
  const down: Series = leg.map(([sec, z]) => [d.start + sec * 1000, z]);
  const climbStart = d.synoptic + 15 * 60_000;
  const total = leg[leg.length - 1][0];
  const up: Series = [...leg].reverse().map(([sec, z]) => [climbStart + (total - sec) * 1000, z]);
  return [...down, ...up];
}

/** The altitude schedule for autonomous flight: cruise, plus the sounding dips. */
export function autoPlan(opts: Parameters<typeof planDips>[0]): { points: Series; dips: Dip[] } {
  const { from, to, cruise } = opts;
  const dips = planDips(opts).sort((a, b) => a.start - b.start);
  const pts: Series = [[from - H, dips[0] && dips[0].start <= from ? dips[0].cruise : cruise]];
  for (const d of dips) pts.push(...dipPoints(d));
  pts.push([Math.max(to, pts[pts.length - 1][0] + H), cruise]);
  return { points: pts, dips };
}

export function autoPlanPoints(opts: Parameters<typeof planDips>[0]): Series {
  return autoPlan(opts).points;
}
