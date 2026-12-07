/**
 * Model data at one grid node. Arrays are [timeIndex][levelIndex]; null = model has no value there.
 */
export interface ModelSeries {
  u: (number | null)[][];
  v: (number | null)[][];
}

export interface WindNode {
  key: string; // `${kind}:${res}:${lat}:${lon}`
  kind: "truth" | "pred";
  lat: number;
  lon: number;
  fetchedAt: number; // ms
  times: number[]; // unix seconds, hourly
  levels: number[]; // hPa
  gph: (number | null)[][]; // geopotential height (m), from GFS
  temp: (number | null)[][]; // K, from GFS
  models: Record<string, ModelSeries>;
}
