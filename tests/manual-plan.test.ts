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
  it("can bring the balloon down to the ground on purpose", () => {
    const { s } = fly([[0, 1200], [30, 9000], [120, 9000], [240, 0]], 400, 600);
    expect(s.status).toBe("landed");
  });
});
