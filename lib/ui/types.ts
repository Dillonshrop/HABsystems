import type { BalloonRecord, CommandRecord } from "../store/types";

export interface FleetBalloon {
  id: string;
  status: string;
  lat: number;
  lon: number;
  alt: number;
  vz: number;
  ballast: number;
  batteryPct?: number;
  health?: "ok" | "low" | "floor" | null; // marker colour: green / yellow (battery < 20 %) / red (below the floor)
  linkMin?: number; // minutes between satcom passes
  launchedAt: number;
  packetAt: number | null;
  presumed?: boolean; // shown landed: silent a day and forecast (when last heard) to be on the ground by now
  landedAt: number | null;
  track: [number, number][];
  frames?: [number, number, number, number, number][]; // radiosondes: t, lat, lon, alt, vz each second
}

export interface FleetResponse {
  now: number;
  lastTick: number | null;
  lastWeather: number | null;
  modelRuns: Record<string, number> | null;
  balloons: FleetBalloon[];
}

export interface WindLevel {
  level: number;
  z: number;
  models: Record<string, { spd: number; dir: number }>;
  median: { spd: number; dir: number };
}

export interface BalloonDetail extends BalloonRecord {
  track: [number, number, number, number, number][]; // t, lat, lon, alt, vz
  commands: CommandRecord[];
  windColumn: WindLevel[];
}
