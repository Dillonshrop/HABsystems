import { envAt, type EnvColumn } from "../sim/atmosphere";

/** Weather the balloon is flying through, from model column (+ optional live radar). */
export interface Wx {
  precip: number; // mm/h falling at the balloon's height (0 if above the precipitating cloud)
  precipSurface: number; // mm/h at the ground under the balloon
  precipTop: number; // m, top of the precipitating cloud
  cloudTop: number; // m, highest level with ≥50% cloud cover (0 = clear)
  inCloud: boolean;
  phase: "rain" | "snow" | "none";
  icing: 0 | 1 | 2 | 3; // none / light / moderate / severe (supercooled liquid in cloud)
  lwc: number; // kg/m³ supercooled liquid water content
  rh: number; // %
  T: number; // K
  radarDbz: number | null;
}

export const MODERATE_PRECIP = 2.5; // mm/h
export const HEAVY_PRECIP = 7.6; // mm/h

/** Highest column level with at least `pct` cloud cover; 0 if none. */
export function cloudTopOf(col: EnvColumn | null, pct = 50) {
  if (!col?.cloud) return 0;
  let top = 0;
  for (let i = 0; i < col.z.length; i++) {
    if (col.cloud[i] >= pct) {
      const above = col.z[i + 1] ?? col.z[i] + 1000;
      top = col.z[i] + 0.5 * (above - col.z[i]);
    }
  }
  return top;
}

/** Top of the precipitating cloud: stratiform cloud top, or a convective top scaled by CAPE. */
export function precipTopOf(col: EnvColumn | null, rate: number) {
  if (!col || rate <= 0.05) return 0;
  const strat = cloudTopOf(col, 50) || cloudTopOf(col, 30) || 4000;
  const cape = col.cape ?? 0;
  const conv = cape > 300 && rate > 1 ? 8000 + 6000 * Math.min(1, cape / 2500) : 0;
  return Math.max(strat, conv);
}

export function wxAt(col: EnvColumn | null, z: number, radar?: { dbz: number | null; rate: number }): Wx {
  const e = envAt(col, z);
  const model = col?.precip ?? 0;
  const live = radar?.rate ?? 0;
  const surface = Math.max(model, live);
  const top = precipTopOf(col, surface);
  const cloudTop = cloudTopOf(col);
  const below = z < top;
  const inCloud = e.cloud >= 60 || (Number.isFinite(e.rh) && e.rh >= 97 && z < Math.max(cloudTop, top) + 500);
  // Supercooled liquid in cloud between 0 and −20 °C; more of it in convective / precipitating cloud.
  let lwc = 0;
  if (inCloud && e.T < 273.15 && e.T > 253.15) {
    const conv = Math.min(1, (col?.cape ?? 0) / 1500);
    lwc = (0.08 + 0.25 * conv + 0.04 * Math.min(surface, 10)) * 1e-3 * (e.cloud >= 85 ? 1.3 : 1);
  }
  const icing = lwc <= 0 ? 0 : lwc < 0.15e-3 ? 1 : lwc < 0.4e-3 ? 2 : 3;
  return {
    precip: below ? surface * Math.min(1, 0.4 + 0.6 * (1 - z / Math.max(top, 1))) : 0,
    precipSurface: surface,
    precipTop: top,
    cloudTop,
    inCloud,
    phase: !below || surface <= 0 ? "none" : e.T < 272.15 ? "snow" : "rain",
    icing: icing as Wx["icing"],
    lwc,
    rh: e.rh,
    T: e.T,
    radarDbz: radar?.dbz ?? null,
  };
}

/**
 * Lowest altitude that is safe to fly at this place/time: terrain clearance, above moderate+ precipitation
 * and convective cloud, and above layers with icing risk. Capped at 17 km.
 */
export function safeFloor(col: EnvColumn | null, ground: number, radarRate = 0) {
  let floor = ground + 1500;
  const surface = Math.max(col?.precip ?? 0, radarRate);
  const cape = col?.cape ?? 0;
  if (surface >= MODERATE_PRECIP || (cape > 500 && surface > 0.5)) floor = Math.max(floor, precipTopOf(col, surface) + 500);
  else if (surface > 0.3) floor = Math.max(floor, Math.min(precipTopOf(col, surface), 7000) + 300);
  if (col?.cloud) {
    for (let i = 0; i < col.z.length; i++) {
      const T = col.T[i];
      if (col.cloud[i] >= 60 && T < 273.15 && T > 253.15) floor = Math.max(floor, (col.z[i + 1] ?? col.z[i] + 800) + 300);
    }
  }
  return Math.min(17000, Math.round(floor / 100) * 100);
}
