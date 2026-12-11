import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { initialState, KAYMONT_100_NECK_LIFT, RADIOSONDE_100_PARAMS, RADIOSONDE_PARAMS, step, type BalloonParams, type BalloonState } from "../lib/sim/balloon";
import { RADIOSONDE_FREE_LIFT, sondeFreeLift } from "../lib/sim/fleet";

function flySonde(freeLift = RADIOSONDE_FREE_LIFT, params: BalloonParams = RADIOSONDE_PARAMS) {
  const s: BalloonState = initialState({ t: Date.UTC(2026, 11, 8, 12), lat: 35, lon: -97, ground: 0, params, ballast: 0, freeLift, groundT: standardAtmosphere(0).T });
  s.auto = { enabled: false, cruise: null, soundings: 0 };
  let ascent5k = 0;
  let descentLow = 0;
  let maxAlt = 0;
  let sec = 0;
  while (s.status !== "landed" && sec < 6 * 3600) {
    step(s, params, null, 1);
    sec++;
    maxAlt = Math.max(maxAlt, s.alt);
    if (!ascent5k && s.alt > 5000 && s.vz > 0) ascent5k = s.vz;
    if (s.burstAt && s.alt < 1000 && !descentLow) descentLow = s.vz;
  }
  return { s, ascent5k, descentLow, maxAlt, minutes: sec / 60 };
}

describe("traditional radiosonde (Kaymont 600 + RS41-SGP)", () => {
  it("climbs ~5 m/s, bursts in the mid 30s km, and falls fast without a parachute", () => {
    const r = flySonde();
    console.log(r.ascent5k.toFixed(2), Math.round(r.s.burstAlt ?? 0), r.descentLow.toFixed(1), r.minutes.toFixed(0));
    expect(r.ascent5k).toBeGreaterThan(4);
    expect(r.ascent5k).toBeLessThan(6.5);
    expect(r.s.burstAlt).toBeGreaterThan(22000);
    expect(r.s.burstAlt).toBeLessThan(36000);
    expect(r.descentLow).toBeLessThan(-9);
    expect(r.s.status).toBe("landed");
    expect(r.s.ballastDropped).toBe(0);
  });
});

describe("small radiosonde (Kaymont 100 + 83 g)", () => {
  it("with 353 g neck lift: climbs briskly, bursts far lower than the 600 g, and falls fast", () => {
    const r = flySonde(sondeFreeLift(KAYMONT_100_NECK_LIFT, RADIOSONDE_100_PARAMS), RADIOSONDE_100_PARAMS);
    console.log("k100", r.ascent5k.toFixed(2), Math.round(r.s.burstAlt ?? 0), r.descentLow.toFixed(1), r.minutes.toFixed(0));
    expect(r.ascent5k).toBeGreaterThan(4);
    expect(r.ascent5k).toBeLessThan(9);
    expect(r.s.burstAlt).toBeGreaterThan(9000);
    expect(r.s.burstAlt).toBeLessThan(22000);
    expect(r.descentLow).toBeLessThan(-8);
    expect(r.s.status).toBe("landed");
  });
});
