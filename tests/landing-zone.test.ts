import { describe, expect, it } from "vitest";
import { standardAtmosphere, type EnvColumn } from "../lib/sim/atmosphere";
import { applyCommand, DEFAULT_PARAMS, initialState, step, type BalloonState } from "../lib/sim/balloon";
import { descentTouchdown, landingGuidance, shouldWaveOff, zoneAim, zoneMiss, zoneRadius, type WindSource, type Zone } from "../lib/sim/guidance";
import { envAt } from "../lib/sim/atmosphere";

const M = 60_000;
const H = 60 * M;

/** Horizontally uniform winds: 10 m/s from the west everywhere; north-south by height (shear). */
function column(vAt: (z: number) => number): EnvColumn {
  const z: number[] = [];
  for (let h = 0; h <= 32000; h += 250) z.push(h);
  const atm = z.map((h) => standardAtmosphere(h));
  return { z, P: atm.map((a) => a.P), T: atm.map((a) => a.T), u: z.map(() => 10), v: z.map(vAt) };
}
const shear = (z: number) => Math.max(-8, Math.min(8, (z - 11000) / 800)); // south below 11 km, north above

function source(col: () => EnvColumn): WindSource {
  return { ensure: async () => {}, column: () => col(), ground: async (pts) => pts.map(() => 0) };
}

/** A balloon floating at ~15 km (climbed there on a plan through the same winds). */
function floating(colNow: () => EnvColumn) {
  const T0 = Date.UTC(2026, 11, 8, 12);
  const s = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: 288 });
  applyCommand(s, { type: "plan", points: [[T0, 1000], [T0 + 4 * H, 15000], [T0 + 10 * H, 15000]], source: "manual" });
  for (let k = 0; k < 6 * 60 * 12; k++) step(s, DEFAULT_PARAMS, colNow(), 5);
  return s;
}

/** Fly with guidance: guidance before each minute, physics in 5 s steps. */
async function fly(s: BalloonState, w: WindSource, colNow: () => EnvColumn, hours: number, each?: (s: BalloonState) => void) {
  for (let m = 0; m < hours * 60 && s.status !== "landed"; m++) {
    await landingGuidance(s, w, true);
    each?.(s);
    for (let k = 0; k < 12; k++) step(s, DEFAULT_PARAMS, colNow(), 5);
  }
  await landingGuidance(s, w, true); // its look after touchdown records the landing
}

/** ~20 km square centred east-northeast of the start, where a descent can be steered into. */
function zoneAt(lat: number, lon: number): Zone {
  const dl = 0.09;
  const dn = 0.09 / Math.cos((lat * Math.PI) / 180);
  return [
    [lat - dl, lon - dn],
    [lat - dl, lon + dn],
    [lat + dl, lon + dn],
    [lat + dl, lon - dn],
  ];
}

describe("landing-zone guidance (full physics, synthetic winds)", () => {
  it("steers by altitude and lands inside the zone", async () => {
    let col = column(shear);
    const colNow = () => col;
    const s = floating(colNow);
    expect(s.alt).toBeGreaterThan(13000);
    // 2.5 h of 10 m/s east from here is ~90 km; put the zone ~250 km east and 40 km north.
    const zone = zoneAt(s.lat + 0.36, s.lon + 2.9);
    applyCommand(s, { type: "land", zone });
    await fly(s, source(colNow), colNow, 30);
    expect(s.status).toBe("landed");
    expect(s.landing?.phase).toBe("landed");
    expect(zoneMiss(zone, s.lat, s.lon)).toBeLessThanOrEqual(0);
    { const [a, b] = zoneAim(zone); const d = Math.hypot((s.lat - a) * 111000, (s.lon - b) * 111000 * Math.cos((a * Math.PI) / 180)); process.stderr.write(`aim: touchdown ${(d / 1000).toFixed(1)} km from the aim point (zone radius ${(zoneRadius(zone) / 1000).toFixed(1)} km)\n`); expect(d).toBeLessThan(0.35 * zoneRadius(zone)); }
  }, 120_000);

  it("with several zones, picks one it can reach and lands in it", async () => {
    const col = column(shear);
    const colNow = () => col;
    const s = floating(colNow);
    // Zone 1: far to the west (upwind, out of reach). Zone 2: the reachable one from the first test.
    const far = zoneAt(s.lat, s.lon - 3);
    const good = zoneAt(s.lat + 0.36, s.lon + 2.9);
    applyCommand(s, { type: "land", zone: far, zones: [far, good] });
    expect(s.landing?.zones?.length).toBe(2);
    await fly(s, source(colNow), colNow, 30);
    expect(s.status).toBe("landed");
    expect(s.landing?.phase).toBe("landed");
    expect(s.landing?.zone).toEqual(good);
    expect(zoneMiss(good, s.lat, s.lon)).toBeLessThanOrEqual(0);
  }, 120_000);

  it("keeps flying the operator's plan and leaves it only when it must", async () => {
    const col = column(shear);
    const colNow = () => col;
    const s = floating(colNow);
    const t0 = s.t;
    // The plan: hold 15 km for the next three days.
    applyCommand(s, { type: "plan", points: [[t0, 15000], [t0 + 72 * H, 15000]], source: "manual", resumeAt: t0 + 72 * H, zone: [[0, 0], [0, 1], [1, 1]] });
    // The zone: where a descent started 8 h from now, straight down from the plan, would touch down.
    const v15 = shear(15000);
    const at8 = { lat: s.lat + ((v15 * 8 * 3600) / 6371000) * (180 / Math.PI), lon: s.lon + ((10 * 8 * 3600) / (6371000 * Math.cos((s.lat * Math.PI) / 180))) * (180 / Math.PI) };
    const td = descentTouchdown(at8.lat, at8.lon, s.alt, 0, 0, (h) => envAt(col, h));
    const zone = zoneAt(td.lat, td.lon);
    s.landing!.zone = zone;
    let at7: { phase?: string; alt: number } | null = null;
    let leftAt = NaN;
    const started = Date.now();
    await fly(s, source(colNow), colNow, 30, (x) => {
      if (!at7 && x.t >= t0 + 7 * H) at7 = { phase: x.landing?.phase, alt: x.alt };
      if (Number.isNaN(leftAt) && x.landing?.phase !== "following") leftAt = x.t;
    });
    process.stderr.write(`follow test: left the plan at T+${((leftAt - t0) / H).toFixed(2)} h, ${Date.now() - started} ms; ${s.landing?.note}\n`);
    expect(at7!.phase).toBe("following");
    expect(Math.abs(at7!.alt - 15000)).toBeLessThan(1000);
    expect(leftAt - t0).toBeGreaterThan(7 * H);
    expect(s.status).toBe("landed");
    expect(zoneMiss(zone, s.lat, s.lon)).toBeLessThanOrEqual(0);
    { const [a, b] = zoneAim(zone); const d = Math.hypot((s.lat - a) * 111000, (s.lon - b) * 111000 * Math.cos((a * Math.PI) / 180)); process.stderr.write(`aim: touchdown ${(d / 1000).toFixed(1)} km from the aim point (zone radius ${(zoneRadius(zone) / 1000).toFixed(1)} km)\n`); expect(d).toBeLessThan(0.35 * zoneRadius(zone)); }
  }, 300_000);

  it("rides another wind layer when no straight descent from the plan reaches the zone", async () => {
    const col = column(shear);
    const colNow = () => col;
    const s = floating(colNow);
    const t0 = s.t;
    applyCommand(s, { type: "plan", points: [[t0, 15000], [t0 + 72 * H, 15000]], source: "manual", resumeAt: t0 + 72 * H, zone: [[0, 0], [0, 1], [1, 1]] });
    // Where a straight descent 6 h from now would land, moved 35 km south: off the line every straight descent
    // from the plan lands on, so it has to ride a southward layer on the way down.
    const at6 = { lat: s.lat + ((shear(15000) * 6 * 3600) / 6371000) * (180 / Math.PI), lon: s.lon + ((10 * 6 * 3600) / (6371000 * Math.cos((s.lat * Math.PI) / 180))) * (180 / Math.PI) };
    const td = descentTouchdown(at6.lat, at6.lon, s.alt, 0, 0, (h) => envAt(col, h));
    const zone = zoneAt(td.lat - 35000 / 111000, td.lon);
    s.landing!.zone = zone;
    const notes: string[] = [];
    await fly(s, source(colNow), colNow, 40, (x) => {
      const n = x.landing?.note ?? "";
      if (notes.at(-1) !== n) notes.push(n);
    });
    process.stderr.write(`layer test:\n  ${notes.slice(0, 8).join("\n  ")}\n`);
    expect(s.status).toBe("landed");
    expect(zoneMiss(zone, s.lat, s.lon)).toBeLessThanOrEqual(0);
    { const [a, b] = zoneAim(zone); const d = Math.hypot((s.lat - a) * 111000, (s.lon - b) * 111000 * Math.cos((a * Math.PI) / 180)); process.stderr.write(`aim: touchdown ${(d / 1000).toFixed(1)} km from the aim point (zone radius ${(zoneRadius(zone) / 1000).toFixed(1)} km)\n`); expect(d).toBeLessThan(0.35 * zoneRadius(zone)); }
  }, 300_000);

  it("waves off only when way off high up, or still missing at the last call", () => {
    const zone = zoneAt(40, -100); // ~10 km radius
    expect(shouldWaveOff(zone, 3000, 8000)).toBe(false); // a couple of km off, high: keep coming down
    expect(shouldWaveOff(zone, 25_000, 8000)).toBe(true); // way off: not worth it
    expect(shouldWaveOff(zone, 5000, 2500)).toBe(true); // last call and still clearly out (> 25 % of the radius)
    expect(shouldWaveOff(zone, 500, 2500)).toBe(false); // last call, close enough
    expect(shouldWaveOff(zone, 25_000, 1200)).toBe(false); // committed
  });

  it("waves off when the descent is obviously going to miss, climbs back and holds", async () => {
    let col = column(shear);
    const colNow = () => col;
    const s = floating(colNow);
    const zone = zoneAt(s.lat + 0.36, s.lon + 2.9);
    applyCommand(s, { type: "land", zone });
    let switched = false;
    let wavedAlt = NaN;
    let topOfDescent = NaN;
    await fly(s, source(colNow), colNow, 30, (x) => {
      // Once the final descent is under way, the low-level winds turn hard south (and the forecast with them).
      if (x.landing?.phase === "descent" && Number.isNaN(topOfDescent)) topOfDescent = x.alt;
      if (!switched && x.landing?.phase === "descent" && x.alt < topOfDescent - 300) {
        switched = true;
        col = column((z) => (z < 9000 ? -30 : shear(z)));
      }
      if (x.landing?.phase === "waved_off" && Number.isNaN(wavedAlt)) wavedAlt = x.alt;
    });
    expect(switched).toBe(true);
    expect(s.landing?.phase).toBe("waved_off");
    expect(wavedAlt).toBeGreaterThan(1500); // waved off with height in hand
    expect(s.status).not.toBe("landed");
    expect(s.alt).toBeGreaterThan((s.landing?.cruise ?? 15000) - 1500); // climbed back and holds
  }, 120_000);
});
