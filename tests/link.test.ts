import { describe, expect, it } from "vitest";
import { hoursToSun, LAUNCH_BATTERY_WH, linkInterval, loadW } from "../lib/sim/fleet";
import { DEFAULT_PARAMS, initialState } from "../lib/sim/balloon";
import { standardAtmosphere } from "../lib/sim/atmosphere";

const at = (iso: string, lat = 40, lon = -100, alt = 18000) => {
  const s = initialState({ t: Date.parse(iso), lat, lon, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: standardAtmosphere(0).T });
  s.alt = alt;
  s.status = "float";
  return s;
};

describe("satcom link discipline", () => {
  it("talks every minute on a healthy battery, and less and less as it runs down", () => {
    const steps = [100, 50, 30, 20, 10, 5, 2].map((pct) => linkInterval(pct / 2, 50, 0));
    expect(steps[0]).toBe(1);
    expect(steps[1]).toBe(1);
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeGreaterThanOrEqual(steps[i - 1]);
    expect(steps.at(-1)).toBeGreaterThanOrEqual(20);
  });
  it("only talks less below 20 % battery, even with a long night ahead", () => {
    expect(linkInterval(10.5, 50, 14)).toBe(1); // 21 %
    expect(linkInterval(10, 50, 14)).toBe(1); // 20 %
    expect(linkInterval(9.5, 50, 0)).toBeGreaterThan(1); // 19 %
  });
  it("new launches carry a battery that rides out a long night at the full rate", () => {
    let wh = LAUNCH_BATTERY_WH * 0.5;
    for (let m = 0; m < 14 * 60; m++) {
      expect(linkInterval(wh, LAUNCH_BATTERY_WH, 14 - m / 60)).toBe(1);
      wh -= loadW(1) / 60;
    }
    expect(wh).toBeGreaterThan(0.3 * LAUNCH_BATTERY_WH);
  });
  it("talks even less when sunrise is far off", () => {
    expect(linkInterval(9, 50, 12)).toBeGreaterThan(linkInterval(9, 50, 0)); // 18 %, long night
    expect(linkInterval(3, 50, 10)).toBe(60); // 6 %, can't last the night
    expect(linkInterval(40, 50, 10)).toBe(1); // a full battery rides out the night at full rate
  });
  it("estimates the hours until the panels can carry the load", () => {
    expect(hoursToSun(at("2026-06-21T19:00:00Z"))).toBe(0); // US midday
    const night = hoursToSun(at("2026-12-08T06:00:00Z"))!; // midnight at 100°W in December
    expect(night).toBeGreaterThan(6);
    expect(night).toBeLessThan(12);
    expect(hoursToSun(at("2026-12-21T12:00:00Z", 80, 0))).toBeNull(); // polar night
  });
  it("talking less cuts the battery drain several-fold", () => {
    expect(loadW(1)).toBeCloseTo(2.2, 5);
    expect(loadW(5)).toBeLessThan(loadW(1) / 2);
    expect(loadW(60)).toBeLessThan(loadW(1) / 3);
  });
  it("stretching the link carries a low battery through a long night", () => {
    // 12 h of darkness on 15 Wh (30 %): talking every minute runs flat; the link discipline makes it to sunrise.
    const night = (adaptive: boolean) => {
      let wh = 15;
      for (let m = 0; m < 12 * 60; m++) {
        const link = adaptive ? linkInterval(wh, 50, 12 - m / 60) : 1;
        wh = Math.max(0, wh - loadW(link) / 60);
      }
      return wh;
    };
    expect(night(false)).toBe(0);
    expect(night(true)).toBeGreaterThan(1.5);
  });
});
