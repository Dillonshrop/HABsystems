import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { applyCommand, DEFAULT_PARAMS, initialState, step, type BalloonState } from "../lib/sim/balloon";
import { parseCommand } from "../lib/sim/fleet";

const T0 = Date.UTC(2026, 11, 8, 4, 0, 0);
const M = 60_000;

/**
 * A manual line level at 5 km, with mountains (terrain floor 8 km) from minute 150 to 300. Returns the
 * altitude at a few times. The terrain floor is set by hand here, as the fleet sim does from the terrain
 * ahead of the balloon.
 */
function fly(terrainRisk: boolean) {
  const atm = standardAtmosphere(0);
  const s: BalloonState = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: atm.T });
  applyCommand(s, { type: "plan", points: [[T0, 1000], [T0 + 30 * M, 5000], [T0 + 600 * M, 5000]], terrainRisk });
  const at: Record<number, number> = {};
  for (let m = 0; m < 520; m++) {
    s.terrainFloor = m >= 150 && m < 300 ? 8000 : 1500;
    for (let i = 0; i < 30; i++) step(s, DEFAULT_PARAMS, null, 2);
    at[m] = s.alt;
  }
  return { at, s };
}

describe("terrain avoidance on manual plans", () => {
  it("keeps terrain avoidance by default: follows the line, climbs over the terrain, then rejoins", () => {
    const { at } = fly(false);
    expect(Math.abs(at[140] - 5000)).toBeLessThan(800); // on the line before the mountains
    expect(at[240]).toBeGreaterThan(8000); // over the terrain floor while it is there
    expect(Math.min(...[200, 240, 290].map((m) => at[m]))).toBeGreaterThan(7800);
    expect(Math.abs(at[510] - 5000)).toBeLessThan(1200); // back down to the line after
  });
  it("flies the line as drawn when the operator accepted the crash risk", () => {
    const { at } = fly(true);
    expect(Math.max(...[200, 240, 290].map((m) => at[m]))).toBeLessThan(6000);
  });
  it("parses the operator's terrain decision on a plan", () => {
    const now = Date.now();
    expect(parseCommand({ type: "plan", points: [[now, 5000]], terrainRisk: true })).toMatchObject({ terrainRisk: true });
    expect(parseCommand({ type: "plan", points: [[now, 5000]] })).toMatchObject({ terrainRisk: false });
  });
});
