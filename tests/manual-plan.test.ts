import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { applyCommand, DEFAULT_PARAMS, initialState, planAlt, step, type BalloonState } from "../lib/sim/balloon";

const T0 = Date.UTC(2026, 11, 8, 4, 0, 0); // night at 100°W
const M = 60_000;

/** Fly an operator plan from launch on a windless standard atmosphere; returns worst error after `settle` minutes. */
function fly(points: [number, number][], minutes: number, settle = 60, log = false) {
  const atm = standardAtmosphere(0);
  const s: BalloonState = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: atm.T });
  applyCommand(s, { type: "plan", points: points.map(([m, z]) => [T0 + m * M, z]) });
  let worst = 0;
  const rows: string[] = [];
  for (let m = 0; m < minutes; m++) {
    for (let i = 0; i < 30; i++) step(s, DEFAULT_PARAMS, null, 2);
    const target = planAlt(s.plan!, s.t);
    if (m >= settle) worst = Math.max(worst, Math.abs(s.alt - target));
    if (log && m % 15 === 0) rows.push(`${m}m alt ${Math.round(s.alt)} plan ${Math.round(target)} vz ${s.vz.toFixed(2)} ballast ${s.ballast.toFixed(2)}`);
  }
  if (log) console.log(rows.join("\n"));
  return { worst, s };
}

describe("the autopilot flies a manual plan", () => {
  it("levels off below the ceiling and follows the schedule (H-1003's plan shape)", () => {
    const { worst } = fly(
      [
        [0, 1200],
        [30, 9300],
        [140, 11450],
        [270, 11600],
        [360, 8600],
        [420, 5950],
        [520, 4600],
        [620, 5950],
      ],
      620,
      60,
      true,
    );
    expect(worst).toBeLessThan(1500);
  });
  it("ahead of a slow climb leg it keeps climbing (never vents back down to the line)", () => {
    // H-1003: launched at ~4 m/s into a leg that climbs 2150 → 14000 m over ~3 h.
    const pts: [number, number][] = [[0, 2150], [174, 14000], [285, 12000]];
    const atm = standardAtmosphere(0);
    const s: BalloonState = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: atm.T });
    applyCommand(s, { type: "plan", points: pts.map(([m, z]) => [T0 + m * M, z]) });
    let prev = 0;
    let minVz = Infinity;
    for (let m = 0; m < 170; m++) {
      for (let i = 0; i < 30; i++) step(s, DEFAULT_PARAMS, null, 2);
      if (m > 2) minVz = Math.min(minVz, (s.alt - prev) / 60);
      prev = s.alt;
    }
    expect(minVz).toBeGreaterThan(0); // always going up on the climb leg
    expect(s.alt).toBeGreaterThan(12500); // and at the top of it by the leg's end
  });
  it("can bring the balloon down to the ground on purpose", () => {
    const { s } = fly([[0, 1200], [30, 9000], [120, 9000], [240, 0]], 400, 600);
    expect(s.status).toBe("landed");
  });
});
