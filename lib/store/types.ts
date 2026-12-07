import type { BalloonParams, BalloonState, Command, FlightStatus } from "../sim/balloon";
import type { WindNode } from "../wind/types";

export interface Packet {
  t: number;
  lat: number;
  lon: number;
  alt: number;
  vz: number;
  status: FlightStatus;
  P: number; // Pa
  T: number; // K
  windU: number;
  windV: number;
  volume: number; // m³
  fill: number;
  freeLift: number; // kg
  ballast: number; // kg remaining
  ballastDropped: number; // kg released since launch
  ballastPct: number; // remaining as % of launch ballast
  ballastQueue: number; // kg still pending in the hopper
  gasMass: number; // kg
  gasT: number; // K
  batteryPct: number;
  solarW: number;
  sunElev: number;
  models: string[]; // models in the median at this position
  hold: { target: number; band: number } | null;
  ventRemaining: number;
}

export interface Power {
  batteryWh: number;
  capacityWh: number;
}

/** [t ms, lat, lon, alt m] */
export type PathPoint = [number, number, number, number];

export interface Prediction {
  computedAt: number;
  model: string;
  modelRun: number | null;
  path: PathPoint[]; // full-physics GFS forecast with queued commands + hold
  spaghetti: { alt: number; path: PathPoint[] }[]; // GFS trajectories if held at fixed altitudes
}

/** [alt m, T K, u, v, P Pa] */
export type SoundingSample = [number, number, number, number, number];

export interface Sounding {
  kind: "ascent" | "descent";
  start: number;
  samples: SoundingSample[];
}

export interface BalloonRecord {
  id: string;
  launchedAt: number;
  launchSite: { name: string; lat: number; lon: number; elevation: number };
  params: BalloonParams;
  state: BalloonState;
  power: Power;
  lastPacket: Packet | null;
  prediction: Prediction | null;
  soundings: Sounding[];
  updatedAt: number;
}

export interface TrackPoint {
  balloonId: string;
  t: number;
  lat: number;
  lon: number;
  alt: number;
  vz: number;
  coarse: boolean; // every 10th minute, used for the fleet map
}

export type CommandStatus = "queued" | "executed" | "cancelled";

export interface CommandRecord {
  id: number;
  balloonId: string;
  command: Command;
  createdAt: number;
  deliverAt: number;
  status: CommandStatus;
  executedAt: number | null;
}

export interface Store {
  getBalloons(opts?: { active?: boolean }): Promise<BalloonRecord[]>;
  getBalloon(id: string): Promise<BalloonRecord | null>;
  saveBalloons(bs: BalloonRecord[]): Promise<void>;
  addTrack(points: TrackPoint[]): Promise<void>;
  getTrack(id: string, sinceMs: number, coarseOnly?: boolean): Promise<TrackPoint[]>;
  getCoarseTracks(ids: string[], sinceMs: number): Promise<TrackPoint[]>;
  getCommands(id: string): Promise<CommandRecord[]>;
  getQueuedCommands(ids: string[]): Promise<CommandRecord[]>;
  addCommand(c: Omit<CommandRecord, "id">): Promise<CommandRecord>;
  updateCommands(cs: CommandRecord[]): Promise<void>;
  getNodes(keys: string[]): Promise<WindNode[]>;
  saveNodes(nodes: WindNode[]): Promise<void>;
  getMeta<T>(key: string): Promise<T | null>;
  setMeta(key: string, value: unknown): Promise<void>;
  tryLock(name: string, ttlMs: number): Promise<boolean>;
  unlock(name: string): Promise<void>;
}
