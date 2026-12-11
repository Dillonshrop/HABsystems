import { describe, expect, it } from "vitest";
import { approachAltitudes, descentTouchdown, obviousMiss, pickOption, shouldWaveOff, zoneAim, zoneMiss, zoneRadius, type Zone } from "../lib/sim/guidance";
import { applyCommand, DEFAULT_PARAMS, initialState, resumeIfDue } from "../lib/sim/balloon";

// ~11 km square around (40, -100).
const zone: Zone = [
  [39.95, -100.065],
  [39.95, -99.935],
  [40.05, -99.935],
  [40.05, -100.065],
];

describe("landing zone geometry", () => {
  it("inside is negative (distance to the edge), outside positive", () => {
    expect(zoneMiss(zone, 40, -100)).toBeLessThan(-5000);
    const out = zoneMiss(zone, 40, -99.8); // 0.135° (~11.5 km) east of the edge
    expect(out).toBeGreaterThan(11000);
    expect(out).toBeLessThan(12000);
    expect(zoneRadius(zone)).toBeGreaterThan(6000);
  });

  it("a descent drifts with the wind at each height", () => {
    // 10 m/s from the west at every height: 6 km down at 2.5 m/s = 2400 s → 24 km east.
    const td = descentTouchdown(40, -100.2, 6000, 0, 0, () => ({ u: 10, v: 0 }), 2.5);
    expect(td.t).toBeCloseTo(2400_000, -3);
    expect(td.lon).toBeGreaterThan(-99.95);
    expect(td.lon).toBeLessThan(-99.9);
  });
});

describe("landing decisions", () => {
  it("prefers the earliest touchdown well inside, else the closest miss", () => {
    const touch = { t: 0, lat: 0, lon: 0 };
    const opts = [
      { cruise: 15000, t: 5, touch, miss: 3000 },
      { cruise: 12000, t: 9, touch, miss: -3000 },
      { cruise: 9000, t: 7, touch, miss: -100 },
    ];
    expect(pickOption(opts, zone)!.cruise).toBe(12000);
    expect(pickOption([opts[0], { ...opts[0], cruise: 9000, miss: 800 }], zone)!.cruise).toBe(9000);
  });

  it("waves off an obvious miss only at the last call, with height in hand", () => {
    const big = obviousMiss(zone) + 500;
    expect(shouldWaveOff(zone, big, 5000)).toBe(false); // high up: keeps coming down and steering in
    expect(shouldWaveOff(zone, big, 2500)).toBe(true); // last call
    expect(shouldWaveOff(zone, big, 1000)).toBe(false); // committed
    expect(shouldWaveOff(zone, 200, 5000)).toBe(false); // within tolerance
  });

  it("approach altitudes span the safe range", () => {
    const a = approachAltitudes(6000, 18000, 15000);
    expect(a[0]).toBe(6000);
    expect(a.at(-1)).toBe(18000);
    expect(a).toContain(15000);
  });

  it("a land command starts guidance without changing the flight; a new mode ends it", () => {
    const s = initialState({ t: 0, lat: 40, lon: -101, ground: 500, params: DEFAULT_PARAMS, ballast: 4, freeLift: 1, groundT: 288 });
    s.alt = 15000;
    applyCommand(s, { type: "land", zone });
    expect(s.landing?.phase).toBe("following");
    expect(s.auto?.enabled).toBe(true); // keeps flying autonomously until it must leave
    applyCommand(s, { type: "vent", seconds: 10 });
    expect(s.landing).not.toBeNull();
    applyCommand(s, { type: "auto" });
    expect(s.landing).toBeNull();
  });

  it("a plan can carry a landing zone; a plan's hand-back to autonomy keeps the landing", () => {
    const s = initialState({ t: 0, lat: 40, lon: -101, ground: 500, params: DEFAULT_PARAMS, ballast: 4, freeLift: 1, groundT: 288 });
    s.alt = 15000;
    applyCommand(s, { type: "plan", points: [[0, 15000], [3600_000, 16000]], resumeAt: 7200_000, zone });
    expect(s.plan?.source).toBe("manual");
    expect(s.landing?.phase).toBe("following");
    s.t = 7200_000;
    resumeIfDue(s);
    expect(s.plan).toBeNull();
    expect(s.landing?.phase).toBe("following");
    applyCommand(s, { type: "plan", points: [[s.t, 15000]] });
    expect(s.landing).toBeNull(); // a new plan without a zone ends it
  });
});

describe("aim point", () => {
  it("is the centre of a square and stays inside an L-shaped zone", () => {
    const sq: Zone = [[40, -100], [40, -99.8], [40.2, -99.8], [40.2, -100]];
    const [la, lo] = zoneAim(sq);
    expect(la).toBeCloseTo(40.1, 2);
    expect(lo).toBeCloseTo(-99.9, 2);
    // An L: the corner mean falls near the notch; the aim point is deep inside one of the arms.
    const L: Zone = [[40, -100], [40, -99.6], [40.1, -99.6], [40.1, -99.9], [40.4, -99.9], [40.4, -100]];
    const [a, b] = zoneAim(L);
    expect(zoneMiss(L, a, b)).toBeLessThan(-4000);
  });
});
