/**
 * Model data at one grid node. Arrays are [timeIndex][levelIndex]; null = model has no value there.
 */
export interface ModelSeries {
  u: (number | null)[][];
  v: (number | null)[][];
}

export interface WindNode {
  key: string; // `${kind}:${res}:${lat}:${lon}`
  kind: "truth" | "pred" | "sugg";
  lat: number;
  lon: number;
  fetchedAt: number; // ms
  times: number[]; // unix seconds, hourly
  levels: number[]; // hPa
  gph: (number | null)[][]; // geopotential height (m), from GFS
  temp: (number | null)[][]; // K, from GFS
  rh?: (number | null)[][]; // %, from GFS
  cloud?: (number | null)[][]; // % cloud cover per level, from GFS
  precip?: (number | null)[]; // mm/h surface precipitation per time, from GFS
  cape?: (number | null)[]; // J/kg per time, from GFS
  models: Record<string, ModelSeries>;
  sources?: string[]; // forecast nodes: the model chain merged into models[PREDICTION_MODEL.id], priority first
}
