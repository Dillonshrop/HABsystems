import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { AUTO_BAND } from "../lib/sim/autonomy";
import { applyCommand, DEFAULT_PARAMS, initialState, planAlt, step, type BalloonState } from "../lib/sim/balloon";

const M = 60_000;
const H = 60 * M;

interface Run {
  s: BalloonState;
  actions: string; // B = ballast pulse, V = vent pulse, in order
  reversals: number; // B→V or V→B changes
  maxAbove: number; // m, worst excursion above the schedule
  maxBelow: number; // m, worst excursion below the schedule
  minAlt: number;
  gas: number; // kg vented by command
  ballast: number; // kg dropped
}

function track(s: BalloonState, minutes: number, settle: number, each?: (m: number) => void, log = false): Run {
  let actions = "";
  let lb = s.lastBallastAt;
  let lv = s.lastVentAt;
  let maxAbove = 0;
  let maxBelow = 0;
  let minAlt = Infinity;
  const gas0 = s.gasVented;
  const b0 = s.ballastDropped;
  const rows: string[] = [];
  for (let m = 0; m < minutes; m++) {
    each?.(m);
    for (let i = 0; i < 60; i++) step(s, DEFAULT_PARAMS, null, 1);
    if (s.lastBallastAt !== lb) actions += "B";
    if (s.lastVentAt !== lv) actions += "V";
    lb = s.lastBallastAt;
    lv = s.lastVentAt;
    if (m >= settle) {
      const err = s.alt - planAlt(s.plan!, s.t);
      maxAbove = Math.max(maxAbove, err);
      maxBelow = Math.max(maxBelow, -err);
      minAlt = Math.min(minAlt, s.alt);
    }
    if (log && m % 10 === 0) rows.push(`${m} alt ${Math.round(s.alt)} plan ${Math.round(planAlt(s.plan!, s.t))} vz ${s.vz.toFixed(2)} b ${s.ballast.toFixed(3)} ${actions.slice(-6)}`);
  }
  if (log) console.log(rows.join("\n"));
  let reversals = 0;
  for (let i = 1; i < actions.length; i++) if (actions[i] !== actions[i - 1]) reversals++;
  return { s, actions, reversals, maxAbove, maxBelow, minAlt, gas: s.gasVented - gas0, ballast: s.ballastDropped - b0 };
}

function summary(name: string, r: Run) {
  console.log(name, {
    actions: r.actions.length,
    reversals: r.reversals,
    above: Math.round(r.maxAbove),
    below: Math.round(r.maxBelow),
    minAlt: Math.round(r.minAlt),
    gas: r.gas.toFixed(3),
    ballast: r.ballast.toFixed(3),
    seq: r.actions.slice(0, 80),
  });
}

describe("smooth altitude control", () => {
  it("an autonomous sounding dip below a stale cruise: no overshoot past cruise or the floor, no seesaw (H-1003)", () => {
    // Night launch, 3.5 kg ballast: the natural ceiling is far above the 5400 m cruise it is told to keep.
    const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
    const atm = standardAtmosphere(0);
    const s = initialState({ t: T0, lat: 33, lon: -109, ground: 400, params: DEFAULT_PARAMS, ballast: 3.5, freeLift: 0.25, groundT: atm.T });
    s.floor = 2000;
    const cruise = 5400;
    const dipStart = T0 + 6 * H;
    // A fixed schedule: cruise, a dip down to 2200 m and back, cruise again.
    const pts: [number, number][] = [
      [T0, cruise],
      [dipStart, cruise],
      [dipStart + 3200 * 1000 / 1.0 + 1500 * 1000 / 0.3, 2200],
      [dipStart + 3200 * 1000 / 1.0 + 1500 * 1000 / 0.3 + 15 * M, 2200],
      [dipStart + 2 * (3200 * 1000 / 1.0 + 1500 * 1000 / 0.3) + 15 * M, cruise],
      [T0 + 40 * H, cruise],
    ];
    s.plan = { points: pts, band: AUTO_BAND, aggressive: false, source: "auto" };
    const r = track(s, 22 * 60, 150, undefined, !!process.env.LOG);
    summary("auto dip", r);
    expect(r.minAlt).toBeGreaterThan(1950); // floor 2000: at most a brush past it
    expect(r.maxAbove).toBeLessThan(1600); // the old controller ran ~10 km past this cruise
    expect(r.reversals).toBeLessThan(8);
    expect(r.ballast).toBeLessThan(0.32); // the old controller spent 0.43 kg here
    expect(r.gas).toBeLessThan(0.34);
  });

  it("a manual plan with a sounding-style dip: tracks it without vent/ballast seesaw", () => {
    const T0 = Date.UTC(2026, 11, 8, 4, 0, 0);
    const atm = standardAtmosphere(0);
    const s = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: atm.T });
    applyCommand(s, {
      type: "plan",
      points: (
        [
          [0, 1200],
          [40, 9000],
          [180, 9000],
          [300, 4000],
          [330, 4000],
          [450, 9000],
          [700, 9000],
        ] as [number, number][]
      ).map(([m, z]) => [T0 + m * M, z]),
    });
    const r = track(s, 700, 90, undefined, !!process.env.LOG);
    summary("manual dip", r);
    expect(r.maxAbove).toBeLessThan(800);
    expect(r.maxBelow).toBeLessThan(700); // the old controller missed by ~1160 m
    expect(r.reversals).toBeLessThan(8);
    expect(r.ballast + r.gas).toBeLessThan(0.85);
  });
});
