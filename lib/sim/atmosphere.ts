import { G0, R_AIR } from "./constants";

/** U.S. Standard Atmosphere 1976, 0–86 km geometric. */
const R0 = 6356766; // m, effective earth radius used by USSA76
const HB = [0, 11000, 20000, 32000, 47000, 51000, 71000, 84852];
const LB = [-0.0065, 0, 0.001, 0.0028, 0, -0.0028, -0.002];
const TB = [288.15, 216.65, 216.65, 228.65, 270.65, 270.65, 214.65];
const PB = [101325, 22632.06, 5474.889, 868.0187, 110.9063, 66.93887, 3.95642];

export interface AtmState {
  T: number; // K
  P: number; // Pa
  rho: number; // kg/m³
}

export function standardAtmosphere(zGeometric: number): AtmState {
  const z = Math.max(-1000, Math.min(zGeometric, 86000));
  const H = (R0 * z) / (R0 + z); // geopotential altitude
  let i = HB.length - 2;
  for (let k = 0; k < HB.length - 1; k++) {
    if (H < HB[k + 1]) {
      i = k;
      break;
    }
  }
  const dH = H - HB[i];
  const T = TB[i] + LB[i] * dH;
  const P =
    LB[i] === 0
      ? PB[i] * Math.exp((-G0 * dH) / (R_AIR * TB[i]))
      : PB[i] * Math.pow(TB[i] / T, G0 / (R_AIR * LB[i]));
  return { T, P, rho: P / (R_AIR * T) };
}

/**
 * Vertical profile at one place and time, built from model pressure-level data.
 * Arrays are ordered by ascending height z (geopotential metres).
 */
export interface EnvColumn {
  z: number[];
  P: number[]; // Pa
  T: number[]; // K
  u: number[]; // m/s, eastward
  v: number[]; // m/s, northward
  rh?: number[]; // %, relative humidity (over water)
  cloud?: number[]; // % cloud cover at the level
  precip?: number; // mm/h, surface precipitation rate
  cape?: number; // J/kg
}

export interface Env extends AtmState {
  u: number;
  v: number;
  rh: number; // % (NaN when the column has no humidity)
  cloud: number; // %
}

/** Atmosphere + wind at height z, interpolated from a column; hydrostatic extrapolation outside it. */
export function envAt(col: EnvColumn | null, z: number): Env {
  if (!col || col.z.length < 2) {
    const s = standardAtmosphere(z);
    return { ...s, u: 0, v: 0, rh: NaN, cloud: 0 };
  }
  const n = col.z.length;
  if (z <= col.z[0]) {
    // below lowest level: standard lapse rate down from the lowest level
    const T = col.T[0] + 0.0065 * (col.z[0] - z);
    const P = col.P[0] * Math.pow(T / col.T[0], G0 / (R_AIR * 0.0065));
    return { T, P, rho: P / (R_AIR * T), u: col.u[0], v: col.v[0], rh: col.rh?.[0] ?? NaN, cloud: col.cloud?.[0] ?? 0 };
  }
  if (z >= col.z[n - 1]) {
    // above the top level: blend toward the standard-atmosphere temperature, isothermal-step pressure
    const Ttop = col.T[n - 1];
    const Tstd = standardAtmosphere(z).T;
    const T = 0.5 * (Ttop + Tstd);
    const P = col.P[n - 1] * Math.exp((-G0 * (z - col.z[n - 1])) / (R_AIR * 0.5 * (Ttop + T)));
    return { T, P, rho: P / (R_AIR * T), u: col.u[n - 1], v: col.v[n - 1], rh: col.rh?.[n - 1] ?? NaN, cloud: 0 };
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (col.z[mid] <= z) lo = mid;
    else hi = mid;
  }
  const f = (z - col.z[lo]) / (col.z[hi] - col.z[lo]);
  const T = col.T[lo] + f * (col.T[hi] - col.T[lo]);
  const P = Math.exp(Math.log(col.P[lo]) + f * (Math.log(col.P[hi]) - Math.log(col.P[lo])));
  return {
    T,
    P,
    rho: P / (R_AIR * T),
    u: col.u[lo] + f * (col.u[hi] - col.u[lo]),
    v: col.v[lo] + f * (col.v[hi] - col.v[lo]),
    rh: col.rh ? col.rh[lo] + f * (col.rh[hi] - col.rh[lo]) : NaN,
    cloud: col.cloud ? col.cloud[lo] + f * (col.cloud[hi] - col.cloud[lo]) : 0,
  };
}
