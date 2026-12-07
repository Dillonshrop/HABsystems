import { describe, expect, it } from "vitest";
import { standardAtmosphere } from "../lib/sim/atmosphere";
import { DEFAULT_PARAMS, applyCommand, initialState, step } from "../lib/sim/balloon";
import { flightKml } from "../lib/sim/kml";
import type { BalloonRecord, TrackPoint } from "../lib/store/types";

const T0 = Date.UTC(2026, 11, 6, 10, 0, 0);

function flyAndTerminate() {
  const s = initialState({ t: T0, lat: 20, lon: -150, ground: 0, params: DEFAULT_PARAMS, ballast: 3, freeLift: 0.25, groundT: standardAtmosphere(0).T });
  const track: TrackPoint[] = [];
  let touchdownSpeed = 0;
  for (let i = 0; i < 12 * 3600 && s.status !== "landed"; i++) {
    if (i === 3 * 3600) applyCommand(s, { type: "terminate" });
    touchdownSpeed = -s.vz;
    step(s, DEFAULT_PARAMS, null, 1);
    if (i % 60 === 0) track.push({ balloonId: "H-T", t: s.t, lat: s.lat, lon: s.lon, alt: s.alt, vz: s.vz, coarse: i % 600 === 0 });
  }
  track.push({ balloonId: "H-T", t: s.t, lat: s.lat, lon: s.lon, alt: s.alt, vz: s.vz, coarse: true });
  return { s, track, touchdownSpeed };
}

describe("landing", () => {
  it("a terminated balloon descends under its parachute, lands and records touchdown time", () => {
    const { s, touchdownSpeed } = flyAndTerminate();
    expect(touchdownSpeed).toBeGreaterThan(3);
    expect(touchdownSpeed).toBeLessThan(10);
    expect(s.status).toBe("landed");
    expect(s.landedAt).toBeGreaterThan(T0 + 3 * 3600_000);
    expect(s.alt).toBe(0);
  });
});

describe("flight KML", () => {
  it("contains the 3-D path, time track and launch/peak/landing placemarks", () => {
    const { s, track } = flyAndTerminate();
    const rec = {
      id: "H-T",
      launchedAt: T0,
      launchSite: { name: "Test & <Site>", lat: 20, lon: -150, elevation: 0 },
      params: DEFAULT_PARAMS,
      state: s,
    } as unknown as BalloonRecord;
    const kml = flightKml(rec, track);
    expect(kml.startsWith('<?xml version="1.0"')).toBe(true);
    expect(kml).toContain("<altitudeMode>absolute</altitudeMode>");
    expect((kml.match(/<gx:coord>/g) ?? []).length).toBe(track.length);
    expect((kml.match(/<when>/g) ?? []).length).toBe(track.length + 3);
    for (const name of ["Launch", "Max altitude", "Landing"]) expect(kml).toContain(`<name>${name}</name>`);
    expect(kml).toContain("Test &amp; &lt;Site&gt;");
    expect(kml).not.toContain("<Site>");
  });
});
