import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { autoPlan, soundingsPerDay, AUTO_BAND, bandFloor, clampCruise, STRAT_BAND, STRAT_PARAMS, STRAT_BALLAST, type Band } from "../lib/sim/autonomy";
import { DEFAULT_PARAMS, initialState, step, derived, type BalloonState } from "../lib/sim/balloon";

const T0 = Date.UTC(2026, 11, 6, 18, 0, 0); // midday at 90°W

/** Fly autonomously for `days` on a windless standard atmosphere, as the fleet tick would. */
export function endurance(days: number, ballast = 3, params = DEFAULT_PARAMS, band: Band | null = null) {
  const atm = standardAtmosphere(0);
  const s: BalloonState = initialState({ t: T0, lat: 35, lon: -90, ground: 0, params, ballast, freeLift: 0.25, groundT: atm.T });
  const floor = bandFloor(3000, band);
  s.floor = floor;
  s.auto!.band = band;
  let maxAlt = 0;
  const dips: number[] = [];
  let minAlt = Infinity;
  let inDip = false;
  for (let m = 0; m < days * 1440; m++) {
    if (s.status === "landed") break;
    const a = s.auto!;
    if (a.enabled && a.cruise == null && s.status === "float" && s.t - T0 > 1800_000) a.cruise = clampCruise(Math.round(s.alt / 100) * 100, band);
    if (a.cruise != null && derived(s, params, null).fill > 0.99 && Math.abs(s.vz) < 0.3) a.cruise = clampCruise(Math.round(s.alt / 100) * 100, band);
    if (a.enabled && a.cruise != null) {
      const pct = (100 * s.ballast) / (s.ballast + s.ballastDropped);
      const ap = autoPlan({ from: s.t, to: s.t + 48 * 3600_000, cruise: a.cruise, lon: s.lon, perDay: soundingsPerDay(a, pct), floorAt: () => floor, band, keep: s.plan?.dips });
      s.plan = { points: ap.points, dips: ap.dips,
        band: AUTO_BAND,
        aggressive: false,
        source: "auto",
      };
    }
    for (let i = 0; i < 12; i++) step(s, params, null, 5);
    if (a.cruise != null) minAlt = Math.min(minAlt, s.alt);
    maxAlt = Math.max(maxAlt, s.alt);
    const deep = a.cruise != null && s.alt < a.cruise - 5000;
    if (deep && !inDip) dips.push(s.t);
    inDip = deep;
  }
  const lastDip = dips.length ? (dips[dips.length - 1] - T0) / 86400_000 : 0;
  return { s, dips: dips.length, minAlt, maxAlt, lastDip };
}

describe("endurance", () => {
  it("stratospheric profile stays well inside 9–24 km with high-level soundings", () => {
    const r = endurance(21, STRAT_BALLAST, { ...DEFAULT_PARAMS, ...STRAT_PARAMS }, STRAT_BAND);
    console.log("strat", { status: r.s.status, dips: r.dips, minAlt: Math.round(r.minAlt), maxAlt: Math.round(r.maxAlt), lastDip: r.lastDip.toFixed(1), ballast: r.s.ballast.toFixed(2), cruise: r.s.auto?.cruise });
    expect(r.s.status).not.toBe("landed");
    expect(r.minAlt).toBeGreaterThan(9800);
    expect(r.maxAlt).toBeLessThan(23500);
    expect(r.dips).toBeGreaterThanOrEqual(6);
  });
  it("4 kg of ballast buys more sounding days", () => {
    const r = endurance(21, 4);
    expect(r.s.status).not.toBe("landed");
    expect(r.lastDip).toBeGreaterThan(8);
  });
  it("stays aloft for weeks on 3 kg of ballast with daily sounding dips", () => {
    const { s, dips, minAlt, lastDip } = endurance(21);
    console.log("lastDip", lastDip.toFixed(1));
    console.log({ status: s.status, alt: Math.round(s.alt), ballast: s.ballast.toFixed(3), dropped: s.ballastDropped.toFixed(3), gasVented: s.gasVented.toFixed(3), dips, minAlt: Math.round(minAlt), days: ((s.t - T0) / 86400_000).toFixed(1) });
    expect(s.status).not.toBe("landed");
    expect(dips).toBeGreaterThanOrEqual(8); // daily soundings until the ballast reserve is reached
  });
});
