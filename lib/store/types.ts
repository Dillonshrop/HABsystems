import type { BalloonParams, BalloonState, Command, FlightStatus } from "../sim/balloon";
import type { WindNode } from "../wind/types";

/** One radiosonde telemetry frame (1 s): t, lat, lon, alt, vz, T (K), P (Pa), wind u, v, volume m³, gas T (K), status code. */
export type Frame = [number, number, number, number, number, number, number, number, number, number, number, number];
export const FRAME_STATUS = ["ascending", "float", "descending", "landed", "terminated"] as const;

export interface Packet {
  t: number;
  lat: number;
  lon: number;
  alt: number;
  ground?: number; // m, terrain height under the balloon (AGL = alt − ground)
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
  loadW?: number; // average draw: base + the radio at the current talk rate
  sunElev: number;
  models: string[]; // models in the median at this position
  hold: { target: number; band: number } | null;
  ventRemaining: number;
  // envelope + weather
  superpressure?: number; // Pa
  ice?: number; // kg
  water?: number; // kg
  precip?: number; // mm/h at the balloon
  precipSurface?: number; // mm/h under the balloon (max of GFS and live radar)
  radarDbz?: number | null;
  inCloud?: boolean;
  icing?: number; // 0–3
  cloudTop?: number; // m
  rh?: number; // %
  floor?: number; // m, safe floor in use
  mode?: "auto" | "suggested" | "plan" | "maneuver" | "hold" | "free" | "terminated" | "landed" | "landing";
  nextSounding?: number | null; // ms, synoptic time of the next planned dip
  linkMin?: number; // minutes between satcom passes at this packet
  nextPass?: number; // ms, when the balloon will next talk
  sunInH?: number | null; // hours until the panels out-produce the load again (0 = now, null = not within 36 h)
  /**
   * Radiosondes: 1 s telemetry. The sim runs a sonde up to RADIOSONDE_LEAD ahead of the clock (it takes no
   * commands), and viewers reveal each frame when its second arrives.
   */
  frames?: Frame[];
}

export interface Power {
  batteryWh: number;
  capacityWh: number;
  linkMin?: number; // minutes between satcom passes (telemetry down, commands up); stretched when power is short
  nextPass?: number; // ms, next satcom pass
}

/** [t ms, lat, lon, alt m] */
export type PathPoint = [number, number, number, number];

/** [t ms, alt m] */
export type AltPoint = [number, number];

/** A suggested flight: an altitude schedule (cruise + sounding dips) and where GFS winds would take it. */
export interface Suggestion {
  id: string;
  kind?: "dips" | "fixed"; // with the autonomous sounding dips, or holding the altitude
  cruise: number; // m
  soundings: number; // dips within the horizon
  profile: AltPoint[]; // the plan the autopilot would follow
  path: PathPoint[];
}

/** Wind every WIND_DZ m from 0 to WIND_TOP m (GFS, at the forecast position at time t). */
export const WIND_DZ = 500;
export const WIND_TOP = 25000;
export interface WindProfile {
  t: number;
  lat: number;
  lon: number;
  u: number[];
  v: number[];
}

export interface Prediction {
  computedAt: number;
  model: string;
  modelRun: number | null;
  horizonH: number;
  path: PathPoint[]; // full-physics GFS forecast with the current plan, autopilot and queued commands
  floor: AltPoint[]; // auto safe floor along the forecast path (hourly)
  terrain?: AltPoint[]; // terrain floor along the path (hourly): highest ground over the next 90 min + clearance
  suggestions: Suggestion[];
  suggestionsAt: number;
  winds?: WindProfile[]; // hourly GFS wind profile at the forecast position (planner hover readout)
  spaghetti?: { alt: number; path: PathPoint[] }[]; // legacy
}

/** [alt m, T K, u, v, P Pa, RH %] */
export type SoundingSample = [number, number, number, number, number, number?];

export interface Sounding {
  kind: "ascent" | "descent";
  start: number;
  end?: number;
  lat?: number;
  lon?: number;
  samples: SoundingSample[];
  fill?: SoundingSample[]; // model levels below the lowest measured point (GFS), for the parcel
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
  horizonH?: number; // prediction horizon, h
  floorOverride?: AltPoint[] | null; // operator-set safe floor (overrides the auto floor)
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

/**
 * Which of a balloon's bulky parts a save writes (all by default). The flight itself (state, power, packet,
 * settings) is always written; the forecast (with its suggested flights) and the soundings only when they
 * changed, so the minute tick doesn't rewrite megabytes of unchanged JSON (the database's disk IO budget).
 */
export interface SaveParts {
  prediction?: boolean;
  soundings?: boolean;
}

export interface Store {
  /** lite: without the forecast (prediction) and soundings, the bulk of a record (for the fleet list). */
  getBalloons(opts?: { active?: boolean; lite?: boolean }): Promise<BalloonRecord[]>;
  getBalloon(id: string): Promise<BalloonRecord | null>;
  /** Remove a balloon with its track and commands. */
  deleteBalloon(id: string): Promise<void>;
  saveBalloons(bs: BalloonRecord[], parts?: SaveParts): Promise<void>;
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
