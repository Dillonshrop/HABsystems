/**
 * Altitude-controlled balloon dynamics (zero-pressure envelope with a small pressure margin).
 *
 * State integrated with RK4: altitude z, vertical speed vz, lift-gas mass mg, gas temperature Tg.
 * - Gas volume from the ideal gas law at ambient pressure while slack: V = mg·Rg·Tg / P.
 *   At full volume the envelope holds a small overpressure (a few %) before its relief valve spills gas;
 *   that margin rides out most of the day/night gas temperature swing without losing gas or ballast.
 * - Precipitation and icing load the envelope (water/ice mass), shed by runoff, melting and sublimation.
 * - Vertical: (buoyancy − weight − drag) / (mass + added mass).
 * - Gas temperature: radiative superheat (solar by day, IR deficit at night), convective relaxation
 *   toward ambient, and adiabatic expansion/compression as the balloon changes altitude.
 * - Commanded vent: orifice flow at the apex driven by the buoyant pressure head.
 * - Ballast: sand hopper releasing at a fixed rate.
 * Horizontal motion: the balloon drifts with the wind (perfect advection).
 */
import { envAt, type Env, type EnvColumn } from "./atmosphere";
import { G0, GAS, R_AIR, R_EARTH, type LiftGas } from "./constants";
import { solarElevation } from "./solar";

export interface BalloonParams {
  gas: LiftGas;
  envelopeMass: number; // kg
  payloadMass: number; // kg (flight computer, battery, radios, sensors)
  vMax: number; // m³, envelope volume at full inflation
  cd: number; // drag coefficient
  valveArea: number; // m²
  valveCd: number; // valve discharge coefficient
  ballastRate: number; // kg/s hopper release rate
  superheatDay: number; // K gas superheat in full sun at float
  superheatNight: number; // K (negative) gas deficit at night
  chuteCdA?: number; // m², inline parachute drag area (inflates only when falling)
  superpressureMax?: number; // fraction of ambient pressure the full envelope holds before relief venting
  leakPerDay?: number; // fraction of lift gas lost per day through the film
  /** Latex sounding balloon: free expansion (no envelope limit, no valve, no ballast) until the film
   * reaches its burst volume (vMax), then the remnants fall with the payload. */
  latex?: boolean;
}

export const DEFAULT_PARAMS: BalloonParams = {
  gas: "He",
  envelopeMass: 2.2,
  payloadMass: 1.3,
  vMax: 50,
  cd: 0.35,
  valveArea: 0.002,
  valveCd: 0.6,
  ballastRate: 0.02,
  superheatDay: 9,
  superheatNight: -3,
  chuteCdA: 1.5, // ~1.2 m canopy: 5–8 m/s near the ground after termination
  superpressureMax: 0.05,
  leakPerDay: 0.003,
};

/**
 * Traditional radiosonde: Kaymont 600 g latex balloon (burst diameter 6.02 m ≈ 114 m³) carrying a
 * Vaisala RS41-SGP (84 g with batteries) on its unwinder (≈31 g, ~50 m of line). No parachute, no
 * ballast, no valve. After burst the shredded latex and sonde fall together (drag area ≈0.1 m²).
 */
export const RS41_MASS = 0.084; // kg, RS41-SGP with batteries
export const UNWINDER_MASS = 0.031; // kg
export const KAYMONT_600_BURST_D = 6.02; // m
/** Neck lift: what the balloon lifts besides itself (sonde + unwinder + free lift). 810 g by default. */
export const RADIOSONDE_NECK_LIFT = 0.81;
export const RADIOSONDE_PARAMS: BalloonParams = {
  gas: "He",
  envelopeMass: 0.6,
  payloadMass: RS41_MASS + UNWINDER_MASS,
  vMax: (4 / 3) * Math.PI * Math.pow(KAYMONT_600_BURST_D / 2, 3),
  cd: 0.3,
  valveArea: 0,
  valveCd: 0,
  ballastRate: 0,
  superheatDay: 2,
  superheatNight: -1,
  chuteCdA: 0.1,
  superpressureMax: 0,
  leakPerDay: 0,
  latex: true,
};
export const RS41_LINE_M = 50; // unwinder line between balloon and sonde

export type FlightStatus = "ascending" | "float" | "descending" | "landed" | "terminated";

export interface HoldMode {
  target: number; // m
  band: number; // m
}

/** Altitude schedule the autopilot follows: [t ms, alt m] points, linear in between. */
export interface FlightPlan {
  points: [number, number][];
  band: number; // m, dead band while cruising
  aggressive: boolean; // manoeuvre: tighter band, bigger and more frequent vent/ballast actions
  /** auto: autonomy's own; suggested: a picked suggestion (edited or not), flown autonomously with weather
   * avoidance; manual: a plan line the operator drew, flown with full authority. */
  source: "auto" | "manual" | "suggested";
  dips?: import("./autonomy").Dip[]; // auto plans: the sounding dips it contains
  /** Manual plans: the operator accepted that the line runs into terrain (crash risk), so terrain
   * avoidance is off and the line is flown as drawn. Otherwise the plan is followed but the balloon
   * climbs over terrain where the line would take it under the terrain floor. */
  terrainRisk?: boolean;
}

export interface AutoConfig {
  enabled: boolean;
  cruise: number | null; // m, set when the balloon first reaches float
  soundings: 0 | 1 | 2 | null; // per day; null = decide from remaining ballast
  band?: import("./autonomy").Band | null; // stratospheric profile: keep within this altitude band
}

export interface BalloonState {
  t: number; // ms epoch
  lat: number;
  lon: number;
  alt: number; // m
  vz: number; // m/s
  gasMass: number; // kg
  gasT: number; // K
  ballast: number; // kg remaining
  ventRemaining: number; // s of commanded valve-open time left
  ballastQueue: number; // kg still to release
  ground: number; // m, terrain height under the balloon
  status: FlightStatus;
  hold: HoldMode | null;
  holdClock: number; // s since last hold-controller decision
  gasVented: number; // kg, cumulative (commanded + spill)
  ballastDropped: number; // kg, cumulative
  landedAt?: number; // ms epoch of touchdown
  ice?: number; // kg accreted ice / snow on the envelope
  water?: number; // kg liquid water on the envelope
  plan?: FlightPlan | null;
  auto?: AutoConfig;
  floor?: number; // m, current safe altitude floor
  terrainFloor?: number; // m, highest terrain under the next ~90 min of track + clearance
  lastBallastAt?: number; // ms
  lastVentAt?: number; // ms
  apVz?: number; // vertical speed at the autopilot's previous decision (to see an action still taking effect)
  burstAt?: number; // ms, latex balloon burst
  burstAlt?: number; // m
}

/** Weather inputs for one step (from the forecast column, plus live radar for the actual flight). */
export interface StepWx {
  precip: number; // mm/h at the balloon
  phase: "rain" | "snow" | "none";
  lwc: number; // kg/m³ supercooled liquid
  rh: number; // %
  inCloud: boolean;
}

export interface Derived {
  volume: number;
  fill: number; // V / Vmax
  superpressure: number; // Pa above ambient (0 while slack)
  loading: number; // kg of water + ice
  freeLift: number; // kg, net lift (positive = up)
  P: number;
  T: number;
  rho: number;
  u: number;
  v: number;
  sunElev: number; // deg
}

function gasVolume(s: BalloonState, p: BalloonParams, P: number) {
  return (s.gasMass * GAS[p.gas].R * s.gasT) / P;
}

function radius(V: number) {
  return Math.cbrt((3 * V) / (4 * Math.PI));
}

/** Radiative equilibrium offset of gas temperature from ambient. */
function superheat(p: BalloonParams, sinElev: number, z: number) {
  // Below ~8 km clouds and dense air damp radiative forcing.
  const altFactor = Math.min(1, Math.max(0.25, z / 12000));
  if (sinElev > 0) return p.superheatDay * Math.sqrt(sinElev) * altFactor;
  return p.superheatNight * altFactor;
}

interface Y {
  z: number;
  vz: number;
  mg: number;
  Tg: number;
}

function deriv(y: Y, s: BalloonState, p: BalloonParams, col: EnvColumn | null, sinElev: number, valveOpen: boolean): Y {
  const env = envAt(col, y.z);
  const g = GAS[p.gas];
  const Vfree = (y.mg * g.R * y.Tg) / env.P;
  const full = !p.latex && Vfree >= p.vMax;
  const V = Math.min(Vfree, p.vMax);
  const Pin = full ? (y.mg * g.R * y.Tg) / p.vMax : env.P;
  const rhoG = Pin / (g.R * y.Tg);
  const r = radius(V);
  const area = Math.PI * r * r;
  const mass = p.envelopeMass + p.payloadMass + s.ballast + y.mg + (s.ice ?? 0) + (s.water ?? 0);
  const buoy = env.rho * V * G0;
  const weight = mass * G0;
  // Envelope drag, plus the inline parachute once the train is falling (it stays collapsed going up).
  // The chute is packed in normal flight and deploys on termination or in free fall.
  const chute = s.status === "terminated" || y.vz < -6 ? (p.chuteCdA ?? 1.5) : 0;
  const cdA = p.cd * area + (y.vz < 0 ? chute : 0);
  const drag = -0.5 * env.rho * cdA * y.vz * Math.abs(y.vz);
  const virtualMass = mass + 0.5 * env.rho * V;
  let dvz = (buoy - weight + drag) / virtualMass;
  if (y.z <= s.ground && dvz < 0 && y.vz <= 0) dvz = 0; // resting on the ground

  let dmg = 0;
  if (valveOpen) {
    const head = Math.max(0, (env.rho - rhoG) * G0 * 1.5 * r + (Pin - env.P));
    dmg = -p.valveCd * p.valveArea * Math.sqrt(2 * rhoG * head);
  }

  // Thermal: relaxation time grows as air thins (less convective coupling).
  const tau = Math.min(900, 240 * Math.sqrt(1.225 / Math.max(env.rho, 1e-3)));
  const target = env.T + superheat(p, sinElev, y.z);
  // Slack: gas follows ambient pressure (adiabatic). Full: constant volume, no expansion work.
  const dPdt = full ? 0 : -env.rho * G0 * y.vz;
  const dTg = (target - y.Tg) / tau + y.Tg * (g.R / g.cp) * (dPdt / env.P);

  return { z: y.vz, vz: dvz, mg: dmg, Tg: dTg };
}

function add(a: Y, b: Y, h: number): Y {
  return { z: a.z + b.z * h, vz: a.vz + b.vz * h, mg: a.mg + b.mg * h, Tg: a.Tg + b.Tg * h };
}

/** Advance one timestep in place. */
export function step(s: BalloonState, p: BalloonParams, col: EnvColumn | null, dt: number, wx?: StepWx | null) {
  if (s.status === "landed") {
    s.t += dt * 1000;
    return;
  }
  const sinElev = Math.sin(solarElevation(s.lat, s.lon, s.t));
  const valveOpen = s.ventRemaining > 0;
  const y0: Y = { z: s.alt, vz: s.vz, mg: s.gasMass, Tg: s.gasT };
  const k1 = deriv(y0, s, p, col, sinElev, valveOpen);
  const k2 = deriv(add(y0, k1, dt / 2), s, p, col, sinElev, valveOpen);
  const k3 = deriv(add(y0, k2, dt / 2), s, p, col, sinElev, valveOpen);
  const k4 = deriv(add(y0, k3, dt), s, p, col, sinElev, valveOpen);
  const y: Y = {
    z: y0.z + (dt / 6) * (k1.z + 2 * k2.z + 2 * k3.z + k4.z),
    vz: y0.vz + (dt / 6) * (k1.vz + 2 * k2.vz + 2 * k3.vz + k4.vz),
    mg: y0.mg + (dt / 6) * (k1.mg + 2 * k2.mg + 2 * k3.mg + k4.mg),
    Tg: y0.Tg + (dt / 6) * (k1.Tg + 2 * k2.Tg + 2 * k3.Tg + k4.Tg),
  };

  // Horizontal drift with the wind at the mid-step altitude.
  const env = envAt(col, 0.5 * (s.alt + y.z));
  s.lat += ((env.v * dt) / R_EARTH) * (180 / Math.PI);
  s.lat = Math.max(-89.9, Math.min(89.9, s.lat));
  s.lon += ((env.u * dt) / (R_EARTH * Math.cos((s.lat * Math.PI) / 180))) * (180 / Math.PI);
  s.lon = ((((s.lon + 180) % 360) + 360) % 360) - 180;

  s.gasVented += Math.max(0, s.gasMass - y.mg);
  s.alt = y.z;
  s.vz = y.vz;
  s.gasMass = Math.max(0, y.mg);
  s.gasT = y.Tg;

  // Relief valve: beyond the envelope's pressure margin, excess gas spills.
  const envNew = envAt(col, s.alt);
  const g = GAS[p.gas];
  const pMax = envNew.P * (1 + (p.superpressureMax ?? 0));
  if (p.latex) {
    // The film stretches freely until it reaches its burst size.
    if (s.status !== "terminated" && s.gasMass > 0 && (s.gasMass * g.R * s.gasT) / envNew.P >= p.vMax) {
      s.status = "terminated";
      s.burstAt = s.t;
      s.burstAlt = s.alt;
      s.gasVented += s.gasMass;
      s.gasMass = 0;
    }
  } else if ((s.gasMass * g.R * s.gasT) / p.vMax > pMax) {
    const keep = (p.vMax * pMax) / (g.R * s.gasT);
    s.gasVented += s.gasMass - keep;
    s.gasMass = keep;
  }
  // Slow permeation through the film.
  const leak = s.gasMass * (p.leakPerDay ?? 0) * (dt / 86400);
  s.gasMass -= leak;
  s.gasVented += leak;

  loadEnvelope(s, p, envNew, wx ?? null, dt);

  if (valveOpen) s.ventRemaining = Math.max(0, s.ventRemaining - dt);
  if (s.ballastQueue > 0 && s.ballast > 0) {
    const drop = Math.min(s.ballastQueue, s.ballast, p.ballastRate * dt);
    s.ballast -= drop;
    s.ballastQueue -= drop;
    s.ballastDropped += drop;
  } else if (s.ballast <= 0) {
    s.ballastQueue = 0;
  }

  if (s.status !== "terminated" && !p.latex) autopilot(s, p, envNew.P, sinElev, dt);

  s.t += dt * 1000;

  if (s.alt <= s.ground) {
    s.alt = s.ground;
    if (s.vz < 0) s.vz = 0;
    // A balloon that has flown and come back down has landed.
    if (s.status === "descending" || s.status === "terminated" || s.status === "float") {
      s.status = "landed";
      s.landedAt = s.t;
      s.ventRemaining = 0;
      s.ballastQueue = 0;
    }
  } else if (s.status !== "terminated") {
    if (s.vz > 1.5) s.status = "ascending";
    else if (s.vz < -1.5) s.status = "descending";
    else if (s.alt > s.ground + 3000) s.status = "float";
  }
}

/**
 * Water and ice on the envelope.
 * - Rain: a small fraction of the rain falling on the top cap is retained (most runs off in minutes).
 * - Snow: sticks to the top cap and gores; sheds slowly.
 * - Icing: supercooled cloud droplets collected as the balloon moves vertically through cloud.
 * Melts above +1 °C, refreezes below −2 °C, evaporates / sublimates in dry air.
 */
function loadEnvelope(s: BalloonState, p: BalloonParams, env: Env, wx: StepWx | null, dt: number) {
  let ice = s.ice ?? 0;
  let water = s.water ?? 0;
  if (!wx && ice === 0 && water === 0) return;
  const V = Math.min(gasVolume(s, p, env.P), p.vMax);
  const r = radius(V);
  const top = Math.PI * r * r;
  const rh = Number.isFinite(wx?.rh ?? NaN) ? Math.max(0, Math.min(100, wx!.rh)) : 30;
  if (wx) {
    if (wx.phase === "rain") water += (wx.precip / 3600) * top * 0.06 * dt;
    if (wx.phase === "snow") ice += (wx.precip / 3600) * top * 0.05 * dt;
    if (wx.lwc > 0) ice += wx.lwc * (Math.abs(s.vz) + 0.5) * top * 0.02 * dt;
  }
  const raining = wx?.phase === "rain";
  const snowing = wx?.phase === "snow";
  // Phase changes.
  if (env.T > 274.15 && ice > 0) {
    const m = Math.min(ice, (ice / 600) * dt);
    ice -= m;
    water += m;
  } else if (env.T < 271.15 && water > 0) {
    const m = Math.min(water, (water / 300) * dt);
    water -= m;
    ice += m;
  }
  // Losses: runoff while raining, evaporation otherwise; snow shedding; sublimation out of cloud.
  const tauW = raining ? 240 : 900 / Math.max(0.05, 1.1 - rh / 100);
  water -= Math.min(water, (water / tauW) * dt);
  const tauI = snowing ? 1200 : wx?.inCloud ? 3 * 3600 : (4 * 3600) / Math.max(0.05, 1.05 - rh / 100);
  ice -= Math.min(ice, (ice / tauI) * dt);
  s.ice = Math.min(6, ice < 1e-5 ? 0 : ice);
  s.water = Math.min(6, water < 1e-5 ? 0 : water);
}

/**
 * The plan as the autopilot flies it: a ±10 min moving average of the schedule, so corners (level-offs,
 * the start of a climb or descent) are rounded and the wanted vertical rate changes gradually instead of
 * in steps that provoke a burst of valve and ballast.
 */
export function smoothPlanAlt(plan: FlightPlan, t: number, halfWindowS = 600) {
  if (plan.points.length < 2) return planAlt(plan, t);
  let sum = 0;
  const n = 8;
  for (let i = 0; i <= n; i++) sum += planAlt(plan, t + ((i / n) * 2 - 1) * halfWindowS * 1000);
  return sum / (n + 1);
}

export function planAlt(plan: FlightPlan, t: number) {
  const pts = plan.points;
  if (!pts.length) return NaN;
  if (t <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (t <= pts[i][0]) {
      const [t0, a0] = pts[i - 1];
      const [t1, a1] = pts[i];
      return t1 === t0 ? a1 : a0 + ((t - t0) / (t1 - t0)) * (a1 - a0);
    }
  }
  return pts[pts.length - 1][1];
}

/**
 * On-board autopilot, deciding every 30 s. Conservative by default: a wide dead band while cruising,
 * the night-time sag is allowed to run deeper before any ballast is spent, actions are small and spaced
 * 10 minutes apart, and it will not spend ballast to fight the ceiling. Transits (sounding dips, plan
 * changes) track a target vertical rate. A manoeuvre (aggressive plan) uses a tight band and larger,
 * faster actions. Below the safe floor and sinking, it always drops ballast to recover if it can.
 */
function autopilot(s: BalloonState, p: BalloonParams, Pamb: number, sinElev: number, dt: number) {
  s.holdClock += dt;
  if (s.holdClock < 30) return;
  s.holdClock = 0;
  const now = s.t;
  const since = (at: number | undefined) => (now - (at ?? -Infinity)) / 1000;
  const ballast = (kg: number) => {
    if (s.ballast <= 0) return;
    s.ballastQueue = Math.min(s.ballast, s.ballastQueue + kg);
    s.lastBallastAt = now;
  };
  const vent = (sec: number) => {
    s.ventRemaining += sec;
    s.lastVentAt = now;
  };

  // Survival first: below the floor (or overloaded by ice/rain) and falling. A manual plan has authority
  // over the weather floor (the operator may fly through weather or bring the balloon down on purpose),
  // but terrain is still avoided unless the operator accepted the crash risk for that plan.
  const manual = s.plan?.source === "manual";
  const terrain = manual && s.plan?.terrainRisk ? -Infinity : (s.terrainFloor ?? -Infinity);
  const floor = manual ? terrain : Math.max(s.floor ?? s.ground + 1500, terrain);
  const loading = (s.ice ?? 0) + (s.water ?? 0);
  if ((s.alt < floor - 200 && s.vz < -0.3) || (!manual && loading > 0.05 && s.vz < -2.5 && s.alt < floor + 3000)) {
    if (s.ballastQueue < 0.02 && s.ventRemaining <= 0) ballast(0.04);
    return;
  }

  const plan = s.plan;
  if (!plan || !plan.points.length) return;
  if (s.ventRemaining > 0 || s.ballastQueue > 0) return;
  // Vertical speed averaged over ~2 min: the instantaneous rate jitters as the balloon crosses thin warm and
  // cool layers, and reacting to that jitter is what started the vent → ballast → vent seesaw.
  const vzAvg = s.apVz === undefined ? s.vz : s.apVz + 0.25 * (s.vz - s.apVz);
  s.apVz = vzAvg;
  // No ping-pong: after venting, don't drop ballast for a while (and the reverse), unless the floor needs it.
  let lockout = plan.aggressive ? 180 : 900;
  const mayBallast = () => since(s.lastVentAt) >= lockout;
  const mayVent = () => since(s.lastBallastAt) >= lockout;

  const g = GAS[p.gas];
  const full = (s.gasMass * g.R * s.gasT) / Pamb >= p.vMax * 0.995;
  // Autonomous and suggested plans are lifted clear of the safe floor (forecast weather and the terrain
  // ahead) wherever the schedule would take them lower.
  const clear = (z: number) => (plan.source !== "manual" ? Math.max(z, floor + 300) : z);
  const target = clear(smoothPlanAlt(plan, now));
  const ahead = clear(smoothPlanAlt(plan, now + 300_000));
  const slope = (ahead - target) / 300;
  const err = s.alt - target;
  const aggr = plan.aggressive;

  if (manual) {
    // Terrain evasion: where the operator's line runs under the terrain floor (highest ground over the
    // next ~90 min + clearance), climb over it and hold clear, then rejoin the line once it is above the
    // terrain again. Ballast only (never vent toward terrain), and the vent/ballast lockout doesn't apply.
    if (Number.isFinite(terrain) && planAlt(plan, now) < terrain + 300) {
      const above = s.alt - (terrain + 300);
      const desired = above < 0 ? Math.min(3, Math.max(0.6, -above / 1000)) : 0;
      const dv = desired - s.vz;
      if (dv > 0.25 && since(s.lastBallastAt) >= (aggr ? 45 : 90)) ballast(Math.max(0.005, Math.min(0.1, 0.03 * dv)));
      return;
    }
    // Operator plan: track the schedule with both valve and ballast, whatever the leg. The error is
    // projected a few minutes ahead on the averaged rate (the balloon responds slowly as its gas temperature
    // settles), so a fast climb is braked before it overshoots the level-off and a fall is caught early.
    const band = aggr ? Math.min(plan.band, 250) : Math.min(plan.band, 600);
    const projected = err + (vzAvg - slope) * 360;
    // Ahead of a leg (above a climb, or below a descent) and short of where the leg ends: never spend gas
    // or ballast to go back to the line. Keep going the leg's way, at most easing to the leg's rate so the
    // schedule catches up.
    const legEnd = plan.points.find((q) => q[0] > now)?.[1];
    // Unsmoothed schedule for the coarse decisions (brake on time at a level-off); smoothed for fine tracking.
    const legRate = (planAlt(plan, now + 300_000) - planAlt(plan, now)) / 300;
    const rawErr = s.alt - planAlt(plan, now);
    const rawProjected = rawErr + (s.vz - legRate) * 180;
    const cool = aggr ? 45 : 90;
    if (legEnd !== undefined && legRate > 0.1 && rawErr > 0 && s.alt < legEnd - band / 2) {
      if (s.vz > legRate + 0.5 && mayVent() && since(s.lastVentAt) >= cool) vent(Math.max(2, Math.min(aggr ? 40 : 25, 6 * (s.vz - legRate))));
      return;
    }
    if (legEnd !== undefined && legRate < -0.1 && rawErr < 0 && s.alt > legEnd + band / 2) {
      if (s.vz < legRate - 0.5 && mayBallast() && since(s.lastBallastAt) >= cool) ballast(Math.max(0.004, Math.min(aggr ? 0.1 : 0.06, 0.025 * (legRate - s.vz))));
      return;
    }
    const far = Math.abs(rawProjected) > 2 * band || Math.abs(s.vz - legRate) > 1.5;
    if (far) {
      // Well off the line (launch level-off, a missed corner): rate control with full-size pulses.
      lockout = Math.min(lockout, 300);
      const desired = Math.max(-3, Math.min(3, legRate - Math.max(-1.5, Math.min(1.5, rawErr / 1200))));
      const dv = desired - s.vz;
      if (dv > 0.25 && rawProjected < 0 && mayBallast() && since(s.lastBallastAt) >= cool) ballast(Math.max(0.004, Math.min(aggr ? 0.1 : 0.06, 0.03 * dv)));
      else if (dv < -0.25 && rawProjected > 0 && mayVent() && since(s.lastVentAt) >= cool) vent(Math.max(2, Math.min(aggr ? 40 : 25, 8 * -dv)));
      return;
    }
    // Near the line: inside the band do nothing; outside it, one small pulse sized to the projected
    // miss, only if the balloon isn't already heading back, and then give it time to act.
    if (Math.abs(projected) < band) return;
    const nearCool = aggr ? 60 : 150;
    const over = (Math.abs(projected) - band) / band; // 0…2
    if (projected < 0 && vzAvg - slope < 0.25 && mayBallast() && since(s.lastBallastAt) >= nearCool) {
      ballast(Math.min(aggr ? 0.05 : 0.02, 0.005 + 0.007 * over));
    } else if (projected > 0 && vzAvg - slope > -0.25 && mayVent() && since(s.lastVentAt) >= nearCool) {
      vent(Math.min(aggr ? 20 : 8, 2 + 3 * over));
    }
    return;
  }

  if (Math.abs(slope) > 0.1 || Math.abs(err) > 4000) {
    // Transit: track a vertical rate toward the schedule. Pulses are proportional to the rate error
    // (~0.1 kg of lift per m/s of vertical speed) but only half the estimate is applied each time,
    // because the balloon responds over minutes as its gas temperature re-equilibrates.
    const desired = Math.max(-2.5, Math.min(2.5, slope - Math.max(-0.8, Math.min(0.8, err / 2000))));
    const dv = desired - s.vz;
    const tol = aggr ? 0.3 : 0.5;
    const cool = aggr ? 60 : 240;
    // Never fight the leg: on a climb only drop ballast (arriving early just means waiting at the ceiling),
    // on a descent only vent — except ballast to stop overshooting the bottom.
    const climbing = slope > 0.1;
    const descending = slope < -0.1;
    const wantBallast = dv > tol && (!descending || err < -400) && !(full && !aggr);
    const wantVent = dv < -tol && (!climbing || aggr) && s.alt - floor > 800;
    if (wantBallast && mayBallast() && since(s.lastBallastAt) >= cool) {
      ballast(Math.max(0.004, Math.min(aggr ? 0.06 : 0.02, 0.03 * dv)));
    } else if (wantVent && mayVent() && since(s.lastVentAt) >= cool) {
      vent(Math.max(2, Math.min(aggr ? 30 : 10, 8 * -dv)));
    }
    return;
  }

  // Cruise: dead band; let the night-time sag run deeper before spending ballast.
  const band = aggr ? Math.min(plan.band, 250) : Math.max(plan.band, 1200);
  const bandDown = aggr ? band : sinElev > 0 ? band : band * 2;
  const cool = aggr ? 60 : 600;
  if (err < -bandDown && s.vz < 0.2 && since(s.lastBallastAt) >= cool) {
    if (!full || aggr) ballast(aggr ? 0.03 : 0.01); // at the ceiling a climb would cost ballast for nothing
  } else if (err > band && s.vz > -0.2 && since(s.lastVentAt) >= cool && s.alt - floor > 1000) {
    vent(aggr ? 10 : 4);
  } else if (Math.abs(err) <= band && !aggr) {
    if (s.vz < -1.8 && err < -0.5 * bandDown && since(s.lastBallastAt) >= cool) ballast(0.005);
    else if (s.vz > 1.8 && err > 0.5 * band && since(s.lastVentAt) >= cool) vent(2);
  }
}

export function derived(s: BalloonState, p: BalloonParams, col: EnvColumn | null): Derived {
  const env: Env = envAt(col, s.alt);
  const Vfree = gasVolume(s, p, env.P);
  const V = Math.min(Vfree, p.vMax);
  const loading = (s.ice ?? 0) + (s.water ?? 0);
  const mass = p.envelopeMass + p.payloadMass + s.ballast + s.gasMass + loading;
  return {
    volume: V,
    fill: V / p.vMax,
    superpressure: Vfree > p.vMax ? env.P * (Vfree / p.vMax - 1) : 0,
    loading,
    freeLift: env.rho * V - mass,
    P: env.P,
    T: env.T,
    rho: env.rho,
    u: env.u,
    v: env.v,
    sunElev: (solarElevation(s.lat, s.lon, s.t) * 180) / Math.PI,
  };
}

/** Gas mass for a requested free-lift fraction at launch (gas at ambient temperature). */
export function fillForFreeLift(p: BalloonParams, ballast: number, freeLift: number) {
  const sys = p.envelopeMass + p.payloadMass + ballast;
  return ((1 + freeLift) * sys) / (GAS[p.gas].R / R_AIR - 1);
}

export function initialState(opts: {
  t: number;
  lat: number;
  lon: number;
  ground: number;
  params: BalloonParams;
  ballast: number;
  freeLift: number;
  groundT: number;
}): BalloonState {
  return {
    t: opts.t,
    lat: opts.lat,
    lon: opts.lon,
    alt: opts.ground,
    vz: 0,
    gasMass: fillForFreeLift(opts.params, opts.ballast, opts.freeLift),
    gasT: opts.groundT,
    ballast: opts.ballast,
    ventRemaining: 0,
    ballastQueue: 0,
    ground: opts.ground,
    status: "ascending",
    hold: null,
    holdClock: 0,
    gasVented: 0,
    ballastDropped: 0,
    ice: 0,
    water: 0,
    plan: null,
    auto: { enabled: true, cruise: null, soundings: null },
  };
}

export type Command =
  | { type: "vent"; seconds: number }
  | { type: "ballast"; grams: number }
  | { type: "hold"; altitude: number; band?: number; aggressive?: boolean }
  | { type: "release_hold" }
  | { type: "plan"; points: [number, number][]; band?: number; aggressive?: boolean; source?: "manual" | "suggested"; terrainRisk?: boolean }
  | { type: "auto"; soundings?: 0 | 1 | 2 | null; cruise?: number | null }
  | { type: "soundings"; perDay: 0 | 1 | 2 | null } // autonomous soundings per day; doesn't change the mode
  | { type: "terminate" };

export function applyCommand(s: BalloonState, c: Command) {
  switch (c.type) {
    case "vent":
      s.ventRemaining += Math.max(0, Math.min(600, c.seconds));
      break;
    case "ballast":
      s.ballastQueue = Math.min(s.ballast, s.ballastQueue + Math.max(0, c.grams) / 1000);
      break;
    case "hold":
      // A hold is a one-point manual plan.
      s.hold = { target: c.altitude, band: c.band ?? 300 };
      s.plan = { points: [[s.t, c.altitude]], band: c.band ?? 300, aggressive: !!c.aggressive, source: "manual" };
      if (s.auto) s.auto.enabled = false;
      s.holdClock = 30;
      break;
    case "release_hold":
      // Back to autonomous flight at the current altitude.
      s.hold = null;
      s.plan = null;
      s.auto = { ...s.auto, enabled: true, cruise: s.auto?.cruise ?? null, soundings: s.auto?.soundings ?? null };
      break;
    case "plan":
      s.hold = null;
      s.plan = {
        points: [...c.points].sort((a, b) => a[0] - b[0]),
        band: c.band ?? 800,
        aggressive: !!c.aggressive,
        source: c.source === "suggested" ? "suggested" : "manual",
        terrainRisk: c.source !== "suggested" && c.terrainRisk === true,
      };
      if (s.auto) s.auto.enabled = false;
      s.holdClock = 30;
      break;
    case "auto":
      s.hold = null;
      s.plan = null;
      s.auto = {
        ...s.auto,
        enabled: true,
        cruise: c.cruise === undefined ? (s.auto?.cruise ?? null) : c.cruise,
        soundings: c.soundings === undefined ? (s.auto?.soundings ?? null) : c.soundings,
      };
      break;
    case "soundings":
      s.auto = { ...(s.auto ?? { enabled: false, cruise: null }), soundings: c.perDay };
      break;
    case "terminate":
      s.hold = null;
      s.plan = null;
      if (s.auto) s.auto.enabled = false;
      s.status = "terminated";
      s.ventRemaining = 1e9;
      break;
  }
}
