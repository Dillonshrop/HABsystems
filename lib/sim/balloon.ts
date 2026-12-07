/**
 * Vented zero-pressure balloon dynamics.
 *
 * State integrated with RK4: altitude z, vertical speed vz, lift-gas mass mg, gas temperature Tg.
 * - Gas volume from the ideal gas law at ambient pressure (zero-pressure envelope): V = mg·Rg·Tg / P.
 *   When V would exceed the envelope's maximum volume, excess gas spills out of the ducts.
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
};

export type FlightStatus = "ascending" | "float" | "descending" | "landed" | "terminated";

export interface HoldMode {
  target: number; // m
  band: number; // m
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
}

export interface Derived {
  volume: number;
  fill: number; // V / Vmax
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
  const V = Math.min((y.mg * g.R * y.Tg) / env.P, p.vMax);
  const rhoG = env.P / (g.R * y.Tg);
  const r = radius(V);
  const area = Math.PI * r * r;
  const mass = p.envelopeMass + p.payloadMass + s.ballast + y.mg;
  const buoy = env.rho * V * G0;
  const weight = mass * G0;
  // Envelope drag, plus the inline parachute once the train is falling (it stays collapsed going up).
  const cdA = p.cd * area + (y.vz < 0 ? (p.chuteCdA ?? 1.5) : 0);
  const drag = -0.5 * env.rho * cdA * y.vz * Math.abs(y.vz);
  const virtualMass = mass + 0.5 * env.rho * V;
  let dvz = (buoy - weight + drag) / virtualMass;
  if (y.z <= s.ground && dvz < 0 && y.vz <= 0) dvz = 0; // resting on the ground

  let dmg = 0;
  if (valveOpen) {
    const head = Math.max(0, (env.rho - rhoG) * G0 * 1.5 * r);
    dmg = -p.valveCd * p.valveArea * Math.sqrt(2 * rhoG * head);
  }

  // Thermal: relaxation time grows as air thins (less convective coupling).
  const tau = Math.min(1800, 300 * Math.sqrt(1.225 / Math.max(env.rho, 1e-3)));
  const target = env.T + superheat(p, sinElev, y.z);
  const dPdt = -env.rho * G0 * y.vz;
  const dTg = (target - y.Tg) / tau + y.Tg * (g.R / g.cp) * (dPdt / env.P);

  return { z: y.vz, vz: dvz, mg: dmg, Tg: dTg };
}

function add(a: Y, b: Y, h: number): Y {
  return { z: a.z + b.z * h, vz: a.vz + b.vz * h, mg: a.mg + b.mg * h, Tg: a.Tg + b.Tg * h };
}

/** Advance one timestep in place. */
export function step(s: BalloonState, p: BalloonParams, col: EnvColumn | null, dt: number) {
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

  // Zero-pressure spill: gas beyond full volume leaves through the ducts.
  const envNew = envAt(col, s.alt);
  const g = GAS[p.gas];
  const V = gasVolume(s, p, envNew.P);
  if (V > p.vMax) {
    const keep = (p.vMax * envNew.P) / (g.R * s.gasT);
    s.gasVented += s.gasMass - keep;
    s.gasMass = keep;
  }

  if (valveOpen) s.ventRemaining = Math.max(0, s.ventRemaining - dt);
  if (s.ballastQueue > 0 && s.ballast > 0) {
    const drop = Math.min(s.ballastQueue, s.ballast, p.ballastRate * dt);
    s.ballast -= drop;
    s.ballastQueue -= drop;
    s.ballastDropped += drop;
  } else if (s.ballast <= 0) {
    s.ballastQueue = 0;
  }

  if (s.hold && s.status !== "terminated") holdController(s, dt);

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
 * On-board altitude hold: small ballast pulses when low/sinking, short vents when high/rising.
 * Zero-pressure balloons are neutrally stable below their ceiling, so the hold spends consumables.
 */
function holdController(s: BalloonState, dt: number) {
  s.holdClock += dt;
  if (s.holdClock < 30) return;
  s.holdClock = 0;
  if (s.ventRemaining > 0 || s.ballastQueue > 0) return;
  const { target, band } = s.hold!;
  const err = s.alt - target;
  if (err < -band && s.vz < 0.3) s.ballastQueue += 0.01;
  else if (err > band && s.vz > -0.3) s.ventRemaining += 6;
  else if (Math.abs(err) <= band) {
    if (s.vz < -0.8) s.ballastQueue += 0.005;
    else if (s.vz > 0.8) s.ventRemaining += 3;
  }
}

export function derived(s: BalloonState, p: BalloonParams, col: EnvColumn | null): Derived {
  const env: Env = envAt(col, s.alt);
  const V = Math.min(gasVolume(s, p, env.P), p.vMax);
  const mass = p.envelopeMass + p.payloadMass + s.ballast + s.gasMass;
  return {
    volume: V,
    fill: V / p.vMax,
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
  };
}

export type Command =
  | { type: "vent"; seconds: number }
  | { type: "ballast"; grams: number }
  | { type: "hold"; altitude: number; band?: number }
  | { type: "release_hold" }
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
      s.hold = { target: c.altitude, band: c.band ?? 300 };
      s.holdClock = 30;
      break;
    case "release_hold":
      s.hold = null;
      break;
    case "terminate":
      s.hold = null;
      s.status = "terminated";
      s.ventRemaining = 1e9;
      break;
  }
}
