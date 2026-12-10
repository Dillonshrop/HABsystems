import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { applyCommand, DEFAULT_PARAMS, initialState, resumeIfDue, step, terminateIfDue } from "../lib/sim/balloon";

const M = 60_000;
const H = 60 * M;

describe("planned termination", () => {
  const T0 = Date.UTC(2026, 11, 8, 12);
  const fresh = () => {
    const s = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: 288 });
    s.status = "float";
    s.auto = { enabled: true, cruise: 15000, soundings: 1 };
    return s;
  };

  it("vents all the gas at the terminate point", () => {
    const s = fresh();
    applyCommand(s, { type: "plan", points: [[T0, 15000]], source: "manual", terminateAt: T0 + 10 * H });
    expect(s.terminateAt).toBe(T0 + 10 * H);
    s.t = T0 + 10 * H - M;
    terminateIfDue(s);
    expect(s.status).toBe("float");
    s.t = T0 + 10 * H;
    terminateIfDue(s);
    expect(s.status).toBe("terminated");
    expect(s.ventRemaining).toBeGreaterThan(1e6);
    expect(s.terminateAt).toBeNull();
  });

  it("still terminates after the plan has handed back to autonomy", () => {
    const s = fresh();
    applyCommand(s, { type: "plan", points: [[T0, 15000]], source: "manual", resumeAt: T0 + 5 * H, terminateAt: T0 + 30 * H });
    s.t = T0 + 5 * H;
    resumeIfDue(s);
    expect(s.auto?.enabled).toBe(true);
    s.t = T0 + 30 * H;
    terminateIfDue(s);
    expect(s.status).toBe("terminated");
  });

  it("a new plan without a terminate point clears the old one", () => {
    const s = fresh();
    applyCommand(s, { type: "plan", points: [[T0, 15000]], source: "manual", terminateAt: T0 + 10 * H });
    applyCommand(s, { type: "plan", points: [[T0, 14000]], source: "manual" });
    expect(s.terminateAt).toBeNull();
  });
});

describe("manual plan into the terrain floor", () => {
  it("with terrain avoidance on it holds at the floor, as close to the line as allowed, then rejoins", () => {
    const T0 = Date.UTC(2026, 11, 8, 4);
    const atm = standardAtmosphere(0);
    const s = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: atm.T });
    // Climb to 9 km, then the line goes down to 4 km for 5 h, then back up; terrain floor 6.5 km meanwhile.
    applyCommand(s, {
      type: "plan",
      points: ([[0, 1200], [40, 9000], [180, 9000], [240, 4000], [540, 4000], [600, 9000], [800, 9000]] as [number, number][]).map(([m, z]) => [T0 + m * M, z]),
      source: "manual",
    });
    let minAlt = Infinity;
    let maxInFloor = -Infinity;
    let rejoined = false;
    for (let m = 0; m < 800; m++) {
      s.terrainFloor = m >= 150 && m < 600 ? 6500 : undefined;
      for (let i = 0; i < 60; i++) step(s, DEFAULT_PARAMS, null, 1);
      if (m >= 330 && m < 540) {
        minAlt = Math.min(minAlt, s.alt);
        maxInFloor = Math.max(maxInFloor, s.alt);
      }
      if (m > 760 && Math.abs(s.alt - 9000) < 800) rejoined = true;
    }
    expect(minAlt).toBeGreaterThan(6500); // never under the terrain floor
    expect(maxInFloor).toBeLessThan(6800 + 900); // hugs the floor (clearance 300 m + band), not drifting high
    expect(rejoined).toBe(true);
  });

  it("with the crash risk accepted it flies the line as drawn", () => {
    const T0 = Date.UTC(2026, 11, 8, 4);
    const atm = standardAtmosphere(0);
    const s = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: atm.T });
    applyCommand(s, {
      type: "plan",
      points: ([[0, 1200], [40, 9000], [180, 9000], [240, 4000], [540, 4000]] as [number, number][]).map(([m, z]) => [T0 + m * M, z]),
      source: "manual",
      terrainRisk: true,
    });
    let minAlt = Infinity;
    for (let m = 0; m < 540; m++) {
      s.terrainFloor = m >= 150 ? 6500 : undefined;
      for (let i = 0; i < 60; i++) step(s, DEFAULT_PARAMS, null, 1);
      if (m >= 360) minAlt = Math.min(minAlt, s.alt);
    }
    expect(minAlt).toBeLessThan(5000); // went down the line, under the terrain floor
  });
it("with the crash risk accepted a line into the ground is flown into the ground", () => {
    const T0 = Date.UTC(2026, 11, 8, 4);
    const s = initialState({ t: T0, lat: 40, lon: -100, ground: 1500, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: 280 });
    applyCommand(s, {
      type: "plan",
      points: ([[0, 2500], [40, 9000], [120, 9000], [240, 0], [600, 0]] as [number, number][]).map(([m, z]) => [T0 + m * M, z]),
      source: "manual",
      terrainRisk: true,
    });
    for (let m = 0; m < 600 && s.status !== "landed"; m++) {
      s.terrainFloor = 3000; // terrain ahead + clearance: ignored with the risk accepted
      s.floor = 3000;
      for (let i = 0; i < 60; i++) step(s, DEFAULT_PARAMS, null, 1);
    }
    expect(s.status).toBe("landed");
    expect(s.ballastDropped).toBeLessThan(0.3); // no fighting the line on the way down
  });
});
