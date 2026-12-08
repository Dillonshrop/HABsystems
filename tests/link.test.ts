import { describe, expect, it } from "vitest";
import { hoursToSun, linkInterval } from "../lib/sim/fleet";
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
  it("talks even less when sunrise is far off", () => {
    expect(linkInterval(10, 50, 12)).toBeGreaterThan(linkInterval(10, 50, 0)); // 20 %, long night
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
});
