import { describe, expect, it } from "vitest";
import { landingOf, presumedLanding } from "../lib/sim/landing";
import type { PathPoint } from "../lib/store/types";

const H = 3600_000;
const t0 = Date.UTC(2026, 11, 1);

describe("presumed landing", () => {
  const down: PathPoint[] = [[t0, 40, -100, 15000], [t0 + 5 * H, 41, -95, 8000], [t0 + 10 * H, 42, -90, 300]];
  const flying: PathPoint[] = [[t0, 40, -100, 15000], [t0 + 72 * H, 45, -60, 15000]];

  it("a forecast that ends before its horizon lands at its last point", () => {
    expect(landingOf(down, 72)).toEqual({ t: t0 + 10 * H, lat: 42, lon: -90 });
    expect(landingOf(flying, 72)).toBeNull();
  });

  it("silent a day and forecast to be down by now: presumed landed", () => {
    const pred = landingOf(down, 72);
    expect(presumedLanding("float", t0, pred, t0 + 24 * H)).toEqual(pred);
    expect(presumedLanding("float", t0, pred, t0 + 23 * H)).toBeNull(); // not a day yet
    expect(presumedLanding("float", t0 + 30 * H, pred, t0 + 40 * H)).toBeNull(); // heard from again
  });

  it("not presumed if the forecast had it still flying, or touchdown is still ahead", () => {
    expect(presumedLanding("float", t0, landingOf(flying, 72), t0 + 30 * H)).toBeNull();
    expect(presumedLanding("float", t0, { t: t0 + 50 * H, lat: 0, lon: 0 }, t0 + 30 * H)).toBeNull();
    expect(presumedLanding("float", t0, null, t0 + 30 * H)).toBeNull();
  });

  it("a balloon already reported landed is not presumed", () => {
    expect(presumedLanding("landed", t0, landingOf(down, 72), t0 + 30 * H)).toBeNull();
  });
});
