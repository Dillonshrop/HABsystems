import { FRAME_STATUS, type Frame } from "../store/types";
import type { BalloonDetail, FleetResponse } from "./types";

/**
 * Radiosondes report every second. The server simulates them a couple of minutes ahead of the clock and
 * ships the 1 s frames; these helpers show the frame for the current second and hide anything later.
 */

function lastAtOrBefore<T extends readonly number[]>(frames: T[], now: number): T | null {
  let lo = 0;
  let hi = frames.length - 1;
  if (hi < 0) return null;
  if (frames[0][0] > now) return frames[0];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid][0] <= now) lo = mid;
    else hi = mid - 1;
  }
  return frames[lo];
}

export function liveDetail(d: BalloonDetail | null, now: number): BalloonDetail | null {
  const frames = d?.lastPacket?.frames;
  if (!d || !d.lastPacket || !frames?.length || !now) return d;
  const f = lastAtOrBefore<Frame>(frames, now)!;
  const [t, lat, lon, alt, vz, T, P, u, v, volume, gasT, sc] = f;
  const status = FRAME_STATUS[sc] ?? d.state.status;
  const burstAt = d.state.burstAt != null && d.state.burstAt <= t ? d.state.burstAt : undefined;
  const landedAt = d.state.landedAt != null && d.state.landedAt <= t ? d.state.landedAt : undefined;
  return {
    ...d,
    state: { ...d.state, t, lat, lon, alt, vz, status, burstAt, burstAlt: burstAt ? d.state.burstAlt : undefined, landedAt },
    lastPacket: { ...d.lastPacket, t, lat, lon, alt, vz, T, P, windU: u, windV: v, volume, fill: volume / d.params.vMax, gasT, status },
    track: [...d.track.filter((q) => q[0] < t), [t, lat, lon, alt, vz]],
  };
}

export function liveFleet(fleet: FleetResponse | null, now: number): FleetResponse | null {
  if (!fleet || !now || !fleet.balloons.some((b) => b.frames?.length)) return fleet;
  return {
    ...fleet,
    balloons: fleet.balloons.map((b) => {
      if (!b.frames?.length) return b;
      const [t, lat, lon, alt, vz] = lastAtOrBefore(b.frames, now)!;
      const landedYet = b.landedAt != null && b.landedAt <= t;
      return {
        ...b,
        lat,
        lon,
        alt,
        vz,
        status: b.status === "landed" && !landedYet ? "descending" : b.status,
        landedAt: landedYet ? b.landedAt : null,
        packetAt: t,
        track: [...b.track, [lat, lon]],
      };
    }),
  };
}

/** Position on a flown track at time t (linear between points; longitude interpolated across 180°). */
export function trackAt(track: [number, number, number, number, number][], t: number): [number, number, number, number, number] | null {
  if (!track.length) return null;
  if (t <= track[0][0]) return track[0];
  if (t >= track[track.length - 1][0]) return track[track.length - 1];
  let lo = 0;
  let hi = track.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (track[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  const a = track[lo];
  const b = track[hi];
  const f = (t - a[0]) / Math.max(1, b[0] - a[0]);
  let dl = b[2] - a[2];
  if (dl > 180) dl -= 360;
  if (dl < -180) dl += 360;
  const lon = ((((a[2] + f * dl + 180) % 360) + 360) % 360) - 180;
  return [t, a[1] + f * (b[1] - a[1]), lon, a[3] + f * (b[3] - a[3]), a[4] + f * (b[4] - a[4])];
}
