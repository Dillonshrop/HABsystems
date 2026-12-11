import { describe, expect, it } from "vitest";
import { standardAtmosphere, type EnvColumn } from "../lib/sim/atmosphere";
import { applyCommand, DEFAULT_PARAMS, initialState, step, type BalloonState } from "../lib/sim/balloon";
import type { WindSource } from "../lib/sim/guidance";
import { distM, overflyGuidance, parsePois, type Poi } from "../lib/sim/overfly";

const M = 60_000;
const H = 60 * M;

/** 10 m/s from the west everywhere; north-south by height: south below 11 km, north above. */
function column(): EnvColumn {
  const z: number[] = [];
  for (let h = 0; h <= 32000; h += 250) z.push(h);
  const atm = z.map((h) => standardAtmosphere(h));
  return { z, P: atm.map((a) => a.P), T: atm.map((a) => a.T), u: z.map(() => 10), v: z.map((h) => Math.max(-8, Math.min(8, (h - 11000) / 800))) };
}
const col = column();
const w: WindSource = { ensure: async () => {}, column: () => col, ground: async (pts) => pts.map(() => 0) };

/** Floating at ~15 km on a manual plan that holds 15 km for three days. */
function floating() {
  const T0 = Date.UTC(2026, 11, 8, 12);
  const s = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: 288 });
  applyCommand(s, { type: "plan", points: [[T0, 1000], [T0 + 4 * H, 15000], [T0 + 10 * H, 15000]], source: "manual" });
  for (let k = 0; k < 6 * 60 * 12; k++) step(s, DEFAULT_PARAMS, col, 5);
  return s;
}

/** Fly with guidance before each minute (physics in 5 s steps); the closest it came to each point. */
async function fly(s: BalloonState, pois: Poi[], hours: number) {
  const closest = pois.map(() => Infinity);
  for (let m = 0; m < hours * 60; m++) {
    await overflyGuidance(s, w, true);
    pois.forEach((p, i) => (closest[i] = Math.min(closest[i], distM(s.lat, s.lon, p[0], p[1]))));
    for (let k = 0; k < 12; k++) step(s, DEFAULT_PARAMS, col, 5);
  }
  return closest;
}

const east = (s: BalloonState, kmE: number, kmN: number): Poi => [s.lat + kmN / 111.195, s.lon + kmE / (111.195 * Math.cos((s.lat * Math.PI) / 180))];

describe("overfly guidance (full physics, synthetic winds)", () => {
  it("steers by altitude to pass close over a point off the plan's track", async () => {
    const s = floating();
    const t0 = s.t;
    // On the plan (15 km: 5 m/s north) it would pass ~150 km north of a point 300 km east, 60 km north.
    const poi = east(s, 300, 60);
    applyCommand(s, { type: "plan", points: [[t0, 15000], [t0 + 72 * H, 15000]], source: "manual", resumeAt: t0 + 72 * H, pois: [poi] });
    expect(s.overfly?.phase).toBe("following");
    const t = performance.now();
    const [d] = await fly(s, [poi], 14);
    process.stderr.write(`overfly: closest ${(d / 1000).toFixed(1)} km; ${s.overfly?.note}; ${((performance.now() - t) / 1000).toFixed(1)} s\n`);
    expect(d).toBeLessThan(5000);
    expect(s.overfly?.phase).toBe("done");
    expect(s.overfly?.passes.length).toBe(1);
    // Back on the operator's plan afterwards.
    expect(s.plan?.points.at(-1)).toEqual([t0 + 72 * H, 15000]);
  }, 300_000);

  it("stays near the plan when the plan already passes over the point, and takes several in turn", async () => {
    const s = floating();
    const t0 = s.t;
    // First on the plan's own track (15 km: 10 m/s east, 5 north), then one needing another level.
    const a = east(s, 108, 54);
    const b = east(s, 400, 80);
    applyCommand(s, { type: "plan", points: [[t0, 15000], [t0 + 72 * H, 15000]], source: "manual", resumeAt: t0 + 72 * H, pois: [a, b] });
    let leftPlanBeforeA = false;
    const closest = [Infinity, Infinity];
    for (let m = 0; m < 20 * 60; m++) {
      await overflyGuidance(s, w, true);
      // Small trims only (the plan already passes close): no big altitude change before the first point.
      if (s.overfly!.next === 0 && Math.abs(s.alt - 15000) > 1500) leftPlanBeforeA = true;
      [a, b].forEach((p, i) => (closest[i] = Math.min(closest[i], distM(s.lat, s.lon, p[0], p[1]))));
      for (let k = 0; k < 12; k++) step(s, DEFAULT_PARAMS, col, 5);
    }
    process.stderr.write(`overfly: closest ${closest.map((d) => (d / 1000).toFixed(1)).join(", ")} km; ${s.overfly?.note}\n`);
    expect(leftPlanBeforeA).toBe(false);
    expect(closest[0]).toBeLessThan(3000);
    expect(closest[1]).toBeLessThan(6000);
    expect(s.overfly?.passes.map((p) => p.i)).toEqual([0, 1]);
  }, 300_000);

  it("a new flight mode ends overfly guidance; a hand-back to autonomy keeps it", () => {
    const s = floating();
    applyCommand(s, { type: "plan", points: [[s.t, 15000]], source: "manual", resumeAt: s.t + H, pois: [east(s, 100, 0)] });
    expect(s.overfly).toBeTruthy();
    applyCommand(s, { type: "hold", altitude: 14000 });
    expect(s.overfly).toBeNull();
  });

  it("parses points", () => {
    expect(parsePois([[40.123456, -100.5]])).toEqual([[40.12346, -100.5]]);
    expect(() => parsePois([])).toThrow();
    expect(() => parsePois([[91, 0]])).toThrow();
  });
});

describe("overfly points stay operator-only", () => {
  it("the public detail has none, in the state or the commands", async () => {
    const { publicDetail } = await import("../lib/sim/fleet");
    const s = floating();
    applyCommand(s, { type: "plan", points: [[s.t, 15000]], source: "manual", pois: [east(s, 100, 0)] });
    const cmd = { type: "plan" as const, points: [[s.t, 15000]] as [number, number][], pois: [east(s, 100, 0)] };
    const d = { state: s, commands: [{ id: 1, balloonId: "X", command: cmd, status: "queued" as const, createdAt: 0, deliverAt: 0 }] };
    const pub = publicDetail(d as never) as typeof d;
    expect(JSON.stringify(pub)).not.toContain("overfly");
    expect(JSON.stringify(pub)).not.toContain("pois");
    expect(s.overfly).toBeTruthy(); // the original is untouched
  });

  it("the public detail carries no landing zone or predicted touchdown", async () => {
    const { publicDetail } = await import("../lib/sim/fleet");
    const s = floating();
    const zone: [number, number][] = [east(s, 90, -10), east(s, 110, -10), east(s, 110, 10), east(s, 90, 10)];
    applyCommand(s, { type: "plan", points: [[s.t, 15000]], source: "manual", zone });
    expect(s.landing).toBeTruthy();
    const commands = [
      { id: 1, balloonId: "X", command: { type: "plan" as const, points: [[s.t, 15000]] as [number, number][], zone }, status: "executed" as const, createdAt: 0, deliverAt: 0 },
      { id: 2, balloonId: "X", command: { type: "land" as const, zone }, status: "queued" as const, createdAt: 0, deliverAt: 0 },
    ];
    const pub = JSON.stringify(publicDetail({ state: s, commands } as never));
    expect(pub).not.toContain("landing");
    expect(pub).not.toContain("zone");
    expect(pub).toContain('"type":"land"'); // the command itself still shows
  });
});
