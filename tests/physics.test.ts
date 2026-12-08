import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { DEFAULT_PARAMS, applyCommand, initialState, step, type BalloonState } from "../lib/sim/balloon";

// Night-time launch (sun well below the horizon over the mid-Pacific) keeps superheat out of the
// baseline checks; a separate test covers the diurnal cycle.
const NIGHT = Date.UTC(2026, 11, 6, 10, 0, 0); // ~midnight local at 150°W

function launch(t = NIGHT, freeLift = 0.25): BalloonState {
  const atm = standardAtmosphere(0);
  return initialState({ t, lat: 20, lon: -150, ground: 0, params: DEFAULT_PARAMS, ballast: 3, freeLift, groundT: atm.T });
}

function run(s: BalloonState, seconds: number, dt = 1) {
  for (let i = 0; i < seconds / dt; i++) step(s, DEFAULT_PARAMS, null, dt);
  return s;
}

describe("standard atmosphere (USSA76)", () => {
  it.each([
    [0, 288.15, 101325, 1.225],
    [11000, 216.77, 22700, 0.3648],
    [20000, 216.65, 5529, 0.0889],
    [32000, 228.49, 889.1, 0.01356],
  ])("z=%i m", (z, T, P, rho) => {
    const a = standardAtmosphere(z);
    expect(a.T).toBeCloseTo(T, 0);
    expect(Math.abs(a.P - P) / P).toBeLessThan(0.005);
    expect(Math.abs(a.rho - rho) / rho).toBeLessThan(0.005);
  });
});

describe("zero-pressure balloon", () => {
  it("ascends at a realistic rate for 25% free lift", () => {
    const s = run(launch(), 300);
    expect(s.vz).toBeGreaterThan(3);
    expect(s.vz).toBeLessThan(7);
    expect(s.status).toBe("ascending");
  });

  it("floats at the density altitude set by system mass and envelope volume", () => {
    const s = run(launch(), 3 * 3600);
    // (ρa − ρg)·Vmax = system mass  →  ρa ≈ 6.5 / (50·(1 − Rair/RHe)) ≈ 0.151 kg/m³ → ~16.5 km
    expect(s.alt).toBeGreaterThan(15500);
    expect(s.alt).toBeLessThan(17800);
    expect(Math.abs(s.vz)).toBeLessThan(0.5);
    expect(s.status).toBe("float");
  });

  it("descends after venting and recovers after dropping ballast", () => {
    const s = run(launch(), 3 * 3600);
    const floatAlt = s.alt;
    // The first part of a vent only bleeds off the envelope's pressure margin; then it sinks.
    applyCommand(s, { type: "vent", seconds: 150 });
    run(s, 1800);
    expect(s.alt).toBeLessThan(floatAlt - 500);
    expect(s.vz).toBeLessThan(0);
    applyCommand(s, { type: "ballast", grams: 400 });
    run(s, 1800);
    expect(s.vz).toBeGreaterThanOrEqual(-0.2);
  });

  it("dropping ballast at float raises the ceiling", () => {
    const s = run(launch(), 3 * 3600);
    const floatAlt = s.alt;
    applyCommand(s, { type: "ballast", grams: 500 });
    run(s, 3600);
    expect(s.alt).toBeGreaterThan(floatAlt + 400);
  });

  it("a conservative hold settles within its wide dead band", () => {
    const s = run(launch(), 3 * 3600);
    applyCommand(s, { type: "hold", altitude: 14000, band: 300 });
    run(s, 4 * 3600);
    expect(Math.abs(s.alt - 14000)).toBeLessThan(2600);
  });

  it("an aggressive manoeuvre holds a tight band", () => {
    const s = run(launch(), 3 * 3600);
    applyCommand(s, { type: "hold", altitude: 14000, band: 300, aggressive: true });
    run(s, 4 * 3600);
    expect(Math.abs(s.alt - 14000)).toBeLessThan(900);
  });
});
