/** Pressure levels fetched from Open-Meteo (hPa), surface → upper stratosphere. */
export const LEVELS = [1000, 925, 850, 700, 500, 400, 300, 250, 200, 150, 100, 70, 50, 30, 20, 10];

export interface ModelDef {
  id: string; // Open-Meteo `models=` value
  meta: string; // Open-Meteo metadata path: /data/{meta}/static/meta.json
  label: string;
  /** Regional coverage [latMin, latMax, lonMin, lonMax]; global models omit it. */
  bounds?: [number, number, number, number];
}

/**
 * Global models: every truth node uses all of them. GFS also supplies temperature + geopotential height.
 * Pure global runs only (not Open-Meteo's "seamless" blends, which already splice in HRRR / ICON-D2 and
 * would count a regional model twice in the median).
 */
export const GLOBAL_MODELS: ModelDef[] = [
  { id: "gfs_global", meta: "ncep_gfs025", label: "GFS" },
  { id: "ecmwf_ifs025", meta: "ecmwf_ifs025", label: "ECMWF" },
  { id: "icon_global", meta: "dwd_icon", label: "ICON" },
];

/** High-resolution regional models, added to the median where they cover the point. */
export const REGIONAL_MODELS: ModelDef[] = [
  { id: "ncep_hrrr_conus", meta: "ncep_hrrr_conus", label: "HRRR", bounds: [21.5, 52.5, -134, -61] },
  { id: "gem_hrdps_continental", meta: "cmc_gem_hrdps", label: "HRDPS", bounds: [27.5, 70, -152, -42] },
  { id: "icon_d2", meta: "dwd_icon_d2", label: "ICON-D2", bounds: [43.5, 57.5, -3.5, 19.5] },
  { id: "meteofrance_arome_france", meta: "meteofrance_arome_france0025", label: "AROME", bounds: [38, 55, -12, 16] },
  { id: "jma_msm", meta: "jma_msm", label: "JMA-MSM", bounds: [23, 47, 121, 149] },
];

/**
 * Forecast (prediction, safe floor, planner winds, suggestions): HRRR where it covers the point and its
 * run reaches; beyond and everywhere else the consensus of the global models (per-level median of ECMWF,
 * GFS and ICON winds; ECMWF temperature and heights), merged per hour and level into one series under this
 * id. (A new id makes every cached forecast node refetch with the consensus.)
 */
export const PREDICTION_MODEL: ModelDef = { id: "hrrr_consensus", meta: "ecmwf_ifs025", label: "HRRR→ECMWF·GFS·ICON" };
/** The forecast chain, highest priority first (regional models only where their bounds cover the node). */
export const PRED_CHAIN: ModelDef[] = [REGIONAL_MODELS[0], GLOBAL_MODELS[1]];
/** Pressure levels each chain model actually publishes on Open-Meteo; the rest are filled in log-pressure. */
export const PRED_LEVELS: Record<string, number[]> = {
  ncep_hrrr_conus: LEVELS.filter((l) => l >= 50 && l !== 70),
  ecmwf_ifs025: LEVELS.filter((l) => l !== 70 && l !== 30 && l !== 20),
};
/** Model whose run cadence decides when forecast nodes are refetched. */
export const PRED_RUN_MODEL = GLOBAL_MODELS[1].id;

export function predChainFor(lat: number, lon: number): ModelDef[] {
  return PRED_CHAIN.filter((m) => !m.bounds || (lat >= m.bounds[0] && lat <= m.bounds[1] && lon >= m.bounds[2] && lon <= m.bounds[3]));
}

export const ALL_MODELS = [...GLOBAL_MODELS, ...REGIONAL_MODELS];

export function modelsFor(lat: number, lon: number): ModelDef[] {
  const regional = REGIONAL_MODELS.filter(
    (m) => m.bounds && lat >= m.bounds[0] && lat <= m.bounds[1] && lon >= m.bounds[2] && lon <= m.bounds[3],
  );
  return [...GLOBAL_MODELS, ...regional];
}

export function labelOf(id: string) {
  return ALL_MODELS.find((m) => m.id === id)?.label ?? id;
}
