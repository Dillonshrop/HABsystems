export const G0 = 9.80665; // m/s²
export const R_AIR = 287.053; // J/(kg·K)
export const R_EARTH = 6371008.8; // m, mean radius

export type LiftGas = "He" | "H2";

export const GAS: Record<LiftGas, { R: number; cp: number }> = {
  He: { R: 2077.1, cp: 5193.0 },
  H2: { R: 4124.2, cp: 14304.0 },
};
