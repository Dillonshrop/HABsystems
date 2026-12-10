import type { PathPoint } from "../store/types";

/** Where and when a forecast puts the balloon on the ground, or null if it is still flying at the horizon. */
export interface PredLanding {
  t: number;
  lat: number;
  lon: number;
}

export const PRESUME_LANDED_MS = 24 * 3600_000;
/** A forecast counts for the presumption only if made while the ground was hearing the balloon. */
export const FRESH_PACKET_MS = 30 * 60_000;

/** Touchdown of a forecast path: the flight ended before the horizon (it reached the ground). */
export function landingOf(path: PathPoint[] | undefined, horizonH: number): PredLanding | null {
  if (!path || path.length < 2) return null;
  const last = path[path.length - 1];
  if (last[0] >= path[0][0] + horizonH * 3600_000 - 15 * 60_000) return null;
  return { t: last[0], lat: last[1], lon: last[2] };
}

/**
 * A balloon not heard from for a day whose last forecast (made while in contact) had it reach the ground
 * by now is presumed landed there. Any packet after that ends the presumption.
 */
export function presumedLanding(status: string, packetAt: number | null, pred: PredLanding | null | undefined, now: number): PredLanding | null {
  if (status === "landed" || packetAt == null || !pred) return null;
  if (now - packetAt < PRESUME_LANDED_MS || pred.t > now || pred.t < packetAt) return null;
  return pred;
}
