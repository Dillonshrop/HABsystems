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
import { newOverfly } from "./overfly";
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

/**
 * Small radiosonde: Kaymont 100 g latex balloon (burst diameter 1.96 m ≈ 3.9 m³, drag coefficient 0.25, as
 * in the SondeHub/CUSF burst calculator) with an 83 g payload. Bursts much lower than the 600 g; after
 * burst the small shredded envelope gives less drag, so it falls faster.
 */
export const KAYMONT_100_BURST_D = 1.96; // m
export const KAYMONT_100_PAYLOAD = 0.083; // kg
/** Neck lift: what the balloon lifts besides itself (payload + free lift). 353 g by default. */
export const KAYMONT_100_NECK_LIFT = 0.353;
export const RADIOSONDE_100_PARAMS: BalloonParams = {
  ...RADIOSONDE_PARAMS,
  envelopeMass: 0.1,
  payloadMass: KAYMONT_100_PAYLOAD,
  vMax: (4 / 3) * Math.PI * Math.pow(KAYMONT_100_BURST_D / 2, 3),
  cd: 0.25,
  chuteCdA: 0.05,
};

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
  /** Manual / suggested plans: when the plan ends and autonomous flight resumes (ms). Defaults to 72 h after
   * the plan is applied; the operator can set it on the planner timeline. */
  resumeAt?: number;
}

/** How long an uplinked plan runs before autonomy takes over again, unless the operator sets the point. */
export const PLAN_RESUME_MS = 72 * 3600_000;
/** Plans flown under landing-zone guidance don't hand back to autonomy by themselves. */
export const LANDING_PLAN_MS = 30 * 86400_000;

/** When a manual / suggested plan hands back to autonomy (null: never, i.e. a hold). Plans uplinked before
 * resume points existed end 72 h after their first point. */
export function planResumeAt(s: Pick<BalloonState, "plan" | "hold">): number | null {
  const pl = s.plan;
  if (!pl || pl.source === "auto") return null;
  if (pl.resumeAt != null) return pl.resumeAt;
  return s.hold ? null : (pl.points[0]?.[0] ?? 0) + PLAN_RESUME_MS;
}

/** Planned termination reached: vent all remaining gas. */
export function terminateIfDue(s: BalloonState) {
  if (s.terminateAt != null && s.t >= s.terminateAt && s.status !== "terminated" && s.status !== "landed") {
    s.terminateAt = null;
    applyCommand(s, { type: "terminate" });
  }
}

/** Back to autonomous flight once a manual or suggested plan reaches its resume point. */
export function resumeIfDue(s: BalloonState) {
  const at = planResumeAt(s);
  if (at != null && s.t >= at && s.status !== "terminated" && s.status !== "landed") {
    // Landing-zone guidance carries on through the hand-back (it follows autonomy from there).
    // So does overfly guidance (from then on it returns to autonomy, not the plan).
    const landing = s.landing;
    const overfly = s.overfly;
    applyCommand(s, { type: "auto" });
    s.landing = landing;
    if (overfly) s.overfly = { ...overfly, plan0: null };
  }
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
  /** Planned termination (ms): at this time all remaining gas is vented and the balloon comes down. Set
   * with a plan uplink (a new plan replaces or clears it); survives a hand-back to autonomy. */
  terminateAt?: number | null;
  /** Touchdown in the last forecast made while the ground was hearing the balloon (presumed-landed check). */
  predLanding?: { t: number; lat: number; lon: number } | null;
  /** Landing-zone guidance (a "land" command): steering to the zone, the final descent, or a wave-off. */
  landing?: import("./guidance").LandingState | null;
  /** Overfly points (operator-only; never in the public views): passing as close as it can to each in turn. */
  overfly?: import("./overfly").OverflyState | null;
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

  if (s.status !== "terminated" && !p.latex) autopilot(s, p, envNew, sinElev, dt);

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
 * On-board autopilot, deciding every 30 s. It plans its corrections instead of reacting to them:
 *
 * - Wanted vertical rate = the schedule's own rate plus an approach term that closes the gap over
 *   ~15 min (exponential approach, so it slows down into the line instead of arriving fast and
 *   overshooting). Near a level-off the approach term is what brakes a climb or a descent early.
 * - Each pulse is sized for the lift it actually takes to change the rate: drag on the envelope at
 *   the averaged rate now vs at the wanted rate (free lift ≈ ½ρ·CdA·v|v|), with only ~⅔ applied because
 *   the gas temperature settling afterwards carries the rest. Vent time comes from the valve's actual
 *   flow and the lift each kilogram of gas carries; a full envelope first needs its overpressure vented.
 * - Conservation first: inside the band, with the projected miss also inside it, it coasts and spends
 *   nothing. It never spends gas or ballast to go back to a leg it is ahead of (only to stop short of
 *   overshooting the leg's end), waits for one pulse to take effect before the next, and after a pulse
 *   in one direction it will not pulse the other way for a while unless the projected miss is large.
 * - Autonomous cruise keeps its wide band, lets the night sag run deeper before spending ballast and
 *   will not spend ballast to fight the ceiling. Below the safe floor and sinking it always drops
 *   ballast to recover if it can.
 */
function autopilot(s: BalloonState, p: BalloonParams, env: Env, sinElev: number, dt: number) {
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
  // Vertical speed averaged over ~2 min: the instantaneous rate jitters as the balloon crosses thin warm
  // and cool layers, and reacting to that jitter is what starts a vent → ballast → vent seesaw.
  const vzPrev = s.apVz ?? s.vz;
  const vzAvg = vzPrev + 0.25 * (s.vz - vzPrev);
  s.apVz = vzAvg;
  const accel = (vzAvg - vzPrev) / 30; // m/s², trend of the averaged rate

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
  const aggr = plan.aggressive;

  // The balloon's response, from its present state.
  const g = GAS[p.gas];
  const Vfree = (s.gasMass * g.R * s.gasT) / env.P;
  const full = Vfree >= p.vMax * 0.995;
  const V = Math.min(Vfree, p.vMax);
  const r = radius(V);
  const cdA = p.cd * Math.PI * r * r;
  const Pin = full ? (s.gasMass * g.R * s.gasT) / p.vMax : env.P;
  const rhoG = Pin / (g.R * s.gasT);
  /** Free lift (kg) that holds a steady vertical rate v against drag. */
  const liftFor = (v: number) => (0.5 * env.rho * cdA * v * Math.abs(v)) / G0;
  const head = Math.max(1, (env.rho - rhoG) * G0 * 1.5 * r + (Pin - env.P));
  const ventFlow = p.valveCd * p.valveArea * Math.sqrt(2 * rhoG * head); // kg/s of gas
  const liftPerGas = Math.max(0.5, env.rho / rhoG - 1); // kg of lift per kg of gas vented (slack)
  const overpressureGas = full ? Math.max(0, s.gasMass - (env.P * p.vMax) / (g.R * s.gasT)) : 0;
  const maxBallast = aggr ? 0.15 : 0.08;
  const maxVent = aggr ? 90 : 45;
  const PULSE_GAIN = 0.8;
  /** Ballast (kg) to raise the steady rate from `from` to `to`. */
  const ballastFor = (from: number, to: number) => Math.min(maxBallast, Math.max(0.004, PULSE_GAIN * (liftFor(to) - liftFor(from))));
  /** Valve seconds to lower the steady rate from `from` to `to`. */
  const ventFor = (from: number, to: number) => {
    const gas = (PULSE_GAIN * (liftFor(from) - liftFor(to))) / liftPerGas + overpressureGas;
    return Math.min(maxVent, Math.max(2, gas / Math.max(ventFlow, 1e-6)));
  };

  // Pacing: one pulse at a time, given time to act; no quick reversal (the seesaw).
  const settle = aggr ? 90 : 180;
  const lockout = aggr ? 240 : 900;
  const responding = (dv: number) => Math.sign(accel) === Math.sign(dv) && Math.abs(accel) * 240 > Math.abs(dv) * 0.5;
  const canBallast = (dv: number, urgent: boolean) =>
    s.ballast > 0 && since(s.lastBallastAt) >= settle && (urgent || since(s.lastVentAt) >= lockout) && !(since(s.lastBallastAt) < 600 && responding(dv));
  const canVent = (dv: number, urgent: boolean) =>
    since(s.lastVentAt) >= settle && (urgent || since(s.lastBallastAt) >= lockout) && !(since(s.lastVentAt) < 600 && responding(dv));

  if (manual && Number.isFinite(terrain) && planAlt(plan, now) < terrain + 300 && s.alt < terrain + 300) {
    // Terrain evasion: below the terrain floor (highest ground over the next ~90 min + clearance) where the
    // operator's line runs under it: climb to clearance. Ballast only, and the lockout doesn't apply. Once
    // clear, the normal follower holds the balloon at the terrain floor, as close to the line as allowed.
    const above = s.alt - (terrain + 300);
    const want = above < 0 ? Math.min(3, Math.max(0.6, -above / 1000)) : 0;
    if (want - vzAvg > 0.25 && since(s.lastBallastAt) >= (aggr ? 45 : 90)) ballast(ballastFor(vzAvg, want));
    return;
  }

  // Autonomous and suggested plans are lifted clear of the safe floor (forecast weather and the terrain
  // ahead) wherever the schedule would take them lower.
  // Manual plans keep authority over the weather floor; with terrain avoidance on they are lifted only to
  // the terrain floor, so through those stretches the balloon hugs the floor, as close to the line as it may.
  const clear = (z: number) => (manual ? (Number.isFinite(terrain) ? Math.max(z, terrain + 300) : z) : Math.max(z, floor + 300));
  const target = clear(smoothPlanAlt(plan, now));
  const slope = (clear(smoothPlanAlt(plan, now + 300_000)) - target) / 300;
  const err = s.alt - target;
  // Unsmoothed schedule for the leg logic: where this leg ends, and its rate.
  const legEnd = clear(plan.points.find((q) => q[0] > now)?.[1] ?? planAlt(plan, now));
  const legRate = (clear(planAlt(plan, now + 300_000)) - clear(planAlt(plan, now))) / 300;

  const band = manual ? (aggr ? Math.min(plan.band, 250) : Math.min(plan.band, 600)) : aggr ? Math.min(plan.band, 250) : Math.max(plan.band, 1200);
  // Autonomous cruise: the schedule level now and for the next 2 h (not the hold at a dip's bottom).
  const level = [1, 2, 3, 4].every((k) => Math.abs(clear(planAlt(plan, now + k * 1_800_000)) - target) < 150);
  const cruising = !manual && Math.abs(slope) < 0.1 && Math.abs(legRate) < 0.1 && level;
  // Night sag: in autonomous cruise the gas cools and the balloon sinks; let it run deeper before ballast.
  const bandDown = cruising && !aggr && sinElev <= 0 ? band * 2 : band;
  // Approach time constant: how quickly a gap is closed. Autonomous cruise is in no hurry.
  const tau = aggr ? 450 : cruising ? 1500 : 900;
  const vMax = aggr ? 3 : 2.5;
  // The averaged rate plus where its trend is taking it (a descent that keeps speeding up as the gas
  // cools, a climb still building after a pulse), so braking starts before the rate is already too high.
  const vzEff = vzAvg + Math.max(-0.4, Math.min(0.4, accel * 180));
  // Cruise aims back inside the band, not at its centre line.
  const errEff = cruising ? Math.sign(err) * Math.max(0, Math.abs(err) - band / 3) : err;
  const approach = Math.max(aggr ? -2 : -1, Math.min(aggr ? 2 : 1, -errEff / tau));
  let want = Math.max(-vMax, Math.min(vMax, slope + approach));
  // Braking distance: never ask for more rate than can be shed before the highest (lowest) point the
  // schedule reaches in the next half hour, so a climb or descent eases off before its level-off.
  let zHi = -Infinity;
  let zLo = Infinity;
  for (let k = 0; k <= 6; k++) {
    const z = clear(planAlt(plan, now + k * 300_000));
    zHi = Math.max(zHi, z);
    zLo = Math.min(zLo, z);
  }
  want = Math.max(Math.min(0, zLo - s.alt) / tau, Math.min(Math.max(0, zHi - s.alt) / tau, want));
  // The top of the climb and the bottom of the dip the balloon is in (the schedule's extremes over the
  // next 12 h: a stratospheric climb-out takes ~9 h), for overrun.
  let zTop = zHi;
  let zBottom = zLo;
  for (let k = 1; k <= 24; k++) {
    const z = clear(planAlt(plan, now + k * 1_800_000));
    zTop = Math.max(zTop, z);
    zBottom = Math.min(zBottom, z);
  }
  // Where the balloon will be in 20 min if nothing is done (it doesn't stop by itself).
  const horizon = 1200; // s
  const projected = err + (vzEff - slope) * horizon;
  const urgentUp = projected < -2 * bandDown;
  const urgentDown = projected > 2 * band;
  // Venting toward the floor in autonomous flight: keep a margin below which it won't vent.
  const ventSafe = manual || s.alt + Math.min(0, want) * 600 > floor + 500;
  // A climb at the ceiling ends on its own; ballast to climb there buys nothing.
  const ceilingBlocksBallast = full && !aggr && !manual;

  if (cruising && !aggr && Math.abs(err) < 4000) {
    // Autonomous cruise (at or near the natural ceiling): a wide dead band, the night sag allowed to run
    // twice as deep, small pulses 10 min apart, and no ballast to fight the ceiling. This is what makes
    // weeks of flight on a few kg of ballast; fast drifts (a descent started by a vent) are still braked.
    const cool = 600;
    if (err < -bandDown && vzEff < 0.2 && since(s.lastBallastAt) >= cool) {
      if (!full) ballast(Math.min(0.02, Math.max(0.01, ballastFor(vzEff, 0.2))));
    } else if (err > band && vzEff > -0.2 && since(s.lastVentAt) >= cool && ventSafe) {
      vent(Math.min(12, Math.max(4, ventFor(vzEff, -0.2))));
    } else if (vzEff < -0.6 && err < band / 2 && since(s.lastBallastAt) >= settle) {
      ballast(ballastFor(vzEff, -0.15));
    } else if (vzEff > 0.6 && err > -bandDown / 2 && since(s.lastVentAt) >= settle && ventSafe) {
      vent(ventFor(vzEff, 0.15));
    }
    return;
  }

  // Clearly past the top of the climb (bottom of the dip) and still going: brake now, whatever was done
  // last.
  const T_STOP = aggr ? 240 : 420;
  // (On a level stretch the band logic below handles it.)
  // Autonomous plans climb to the natural ceiling, where a full envelope stops by itself and the cruise
  // level is re-set from it: no brake there, and a wider margin.
  const overrun = manual ? band / 4 : band / 2;
  // The bottom of a dip sits just above the safe floor: brake close to it.
  const underrun = manual ? band / 4 : Math.min(band / 4, 200);
  const leg = zHi - zLo > 150;
  if (leg && s.alt > zTop + overrun && vzEff > 0.15 && (manual || !full)) {
    const to = Math.min(vzEff, (zTop - s.alt) / T_STOP);
    if (to - vzEff < -0.1 && canVent(to - vzEff, true) && ventSafe) vent(ventFor(vzEff, to));
    return;
  }
  if (leg && s.alt < zBottom - underrun && vzEff < -0.15) {
    const to = Math.max(vzEff, (zBottom - s.alt) / T_STOP);
    if (to - vzEff > 0.1 && canBallast(to - vzEff, true) && !ceilingBlocksBallast) ballast(ballastFor(vzEff, to));
    return;
  }

  // Ahead of a leg (above a climb, below a descent) and short of where it ends: never spend gas or
  // ballast to go back to the line. Keep going the leg's way at no more than the leg's own rate, easing
  // off on an arrival curve as the end of the leg gets near.
  // Autonomous plans: arriving early at the top of a climb (the natural ceiling) is free, so no gas is
  // spent slowing a climb (a climb running past cruise is braked above); descents are braked only on the
  // arrival curve into the bottom, not held to the leg's pace.
  if (!manual && (legRate > 0.1 || slope > 0.1) && err > 0 && s.alt <= zTop + overrun) return;
  if (legRate > 0.1 && err > 0 && s.alt < legEnd) {
    const allowed = Math.min(legRate, Math.max(0.05, (legEnd - s.alt) / (1.5 * T_STOP)));
    if (vzEff > allowed + 0.15 && canVent(allowed - vzEff, false) && ventSafe) vent(ventFor(vzEff, allowed));
    return;
  }
  if (legRate < -0.1 && err < 0 && s.alt > legEnd) {
    const arrival = Math.min(-0.05, (legEnd - s.alt) / (1.5 * T_STOP));
    const allowed = manual ? Math.max(legRate, arrival) : arrival;
    if (vzEff < allowed - 0.15 && canBallast(allowed - vzEff, false) && !ceilingBlocksBallast) ballast(ballastFor(vzEff, allowed));
    return;
  }

  const tol = aggr ? 0.15 : 0.25;
  const rel = vzEff - slope; // rate relative to the schedule
  const inside = err < band && err > -bandDown;
  // Autonomous climb out of a dip, behind the schedule: catch up (ballast only) rather than coast in the
  // band, so the balloon gets back to its ceiling, where a full envelope rides out the night on its
  // overpressure instead of sagging.
  const chase = !manual && !aggr && (slope > 0.1 || legRate > 0.1) && err < 0;
  if (chase) {
    const d = want - vzEff;
    if (d > tol && canBallast(d, false) && !ceilingBlocksBallast) ballast(ballastFor(vzEff, want));
    return;
  }
  const returning = Math.abs(rel) > 0.2 && Math.abs(err) > 50 && Math.sign(rel) === -Math.sign(err);
  if (inside && returning) {
    // Heading back to the line: a slack balloon doesn't stop by itself, so coast toward it and brake
    // once the gap is down to what the present rate closes in a few minutes, to arrive rather than pass
    // through it and need the opposite pulse. Braking is allowed straight after the pulse that started it.
    if (Math.abs(err) > Math.abs(rel) * T_STOP) return;
    const arrive = slope - err / T_STOP;
    const d = arrive - vzEff;
    if (d > tol * 0.6 && canBallast(d, true) && !ceilingBlocksBallast) ballast(ballastFor(vzEff, arrive));
    else if (d < -tol * 0.6 && canVent(d, true) && ventSafe) vent(ventFor(vzEff, arrive));
    return;
  }
  if (inside && Math.abs(rel) > 0.15 && Math.abs(err) > band / 4 && Math.sign(rel) === Math.sign(err)) {
    // Drifting away from the line inside the band (overshooting a level-off, or carried through the
    // line): it won't stop by itself, so stop the drift (just stop it, not come back), while it is cheap.
    const d = slope - vzEff;
    if (d > 0 && canBallast(d, false) && !ceilingBlocksBallast) ballast(ballastFor(vzEff, slope));
    else if (d < 0 && canVent(d, false) && ventSafe) vent(ventFor(vzEff, slope));
    return;
  }
  // Inside the band, drifting slowly and not about to leave it: coast, spend nothing.
  if (inside && projected < band && projected > -bandDown) return;
  // Off the line, ask at least to be heading back.
  if (err > 0) want = Math.min(want, Math.max(slope, 0) - 0.05);
  if (err < 0) want = Math.max(want, Math.min(slope, 0) + 0.05);
  const dv = want - vzEff;
  if (dv > tol && projected < band / 2 && canBallast(dv, urgentUp) && !ceilingBlocksBallast) {
    ballast(ballastFor(vzEff, want));
  } else if (dv < -tol && projected > -band / 2 && canVent(dv, urgentDown) && ventSafe) {
    vent(ventFor(vzEff, want));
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
  | { type: "plan"; points: [number, number][]; band?: number; aggressive?: boolean; source?: "manual" | "suggested"; terrainRisk?: boolean; resumeAt?: number; terminateAt?: number; zone?: [number, number][]; zones?: [number, number][][]; pois?: [number, number][] }
  | { type: "auto"; soundings?: 0 | 1 | 2 | null; cruise?: number | null }
  | { type: "soundings"; perDay: 0 | 1 | 2 | null } // autonomous soundings per day; doesn't change the mode
  | { type: "terminate" }
  | { type: "land"; zone: [number, number][]; zones?: [number, number][][] }; // land in this polygon ([lat, lon] vertices), branching off the present flight as late as it can

export function applyCommand(s: BalloonState, c: Command) {
  // A new flight mode ends landing-zone guidance (vent / ballast / soundings don't).
  if (c.type === "hold" || c.type === "release_hold" || c.type === "plan" || c.type === "auto" || c.type === "terminate") {
    s.landing = null;
    s.overfly = null;
  }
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
        resumeAt: c.resumeAt != null && c.resumeAt > s.t ? c.resumeAt : s.t + PLAN_RESUME_MS,
      };
      s.terminateAt = c.terminateAt != null && c.terminateAt > s.t ? c.terminateAt : null;
      if (s.auto) s.auto.enabled = false;
      s.holdClock = 30;
      // A plan with a landing zone: fly the plan, and leave it only when it must, to land in the zone.
      if (c.zone && c.zone.length >= 3) s.landing = newLanding(s, c.zone, c.zones);
      // Overfly points: pass as close as it can to each, in order, then back on this plan.
      if (c.pois && c.pois.length) s.overfly = newOverfly(s, c.pois);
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
    case "land":
      // Keeps flying whatever it is flying (plan or autonomy); guidance picks the moment to leave it.
      s.landing = newLanding(s, c.zone, c.zones);
      break;
  }
}

/** zones: several zones it may land in (it picks); zone is the first of them. */
function newLanding(s: BalloonState, zone: [number, number][], zones?: [number, number][][]): import("./guidance").LandingState {
  return {
    zone,
    ...(zones && zones.length > 1 ? { zones, zoneGrounds: zones.map(() => null) } : {}),
    phase: "following",
    since: s.t,
    cruise: null,
    descentAt: null,
    branchAt: null,
    predicted: null,
    plannedAt: 0,
    checkedAt: 0,
    zoneGround: null,
    note: "looking for the last moment to leave the plan",
  };
}
