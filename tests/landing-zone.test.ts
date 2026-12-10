import { describe, expect, it } from "vitest";
import { standardAtmosphere, type EnvColumn } from "../lib/sim/atmosphere";
import { applyCommand, DEFAULT_PARAMS, initialState, step, type BalloonState } from "../lib/sim/balloon";
import { landingGuidance, zoneMiss, type WindSource, type Zone } from "../lib/sim/guidance";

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
  }, 120_000);

  it("waves off when the descent is obviously going to miss, climbs back and holds", async () => {
    let col = column(shear);
    const colNow = () => col;
    const s = floating(colNow);
    const zone = zoneAt(s.lat + 0.36, s.lon + 2.9);
    applyCommand(s, { type: "land", zone });
    let switched = false;
    let wavedAlt = NaN;
    await fly(s, source(colNow), colNow, 30, (x) => {
      // Once the final descent is under way, the low-level winds turn hard south (and the forecast with them).
      if (!switched && x.landing?.phase === "descent" && x.alt < x.landing.cruise! - 2000) {
        switched = true;
        col = column((z) => (z < 9000 ? -15 : shear(z)));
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
