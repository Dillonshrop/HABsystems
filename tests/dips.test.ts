import { describe, expect, it } from "vitest";
import { planDips, SYNOPTIC_MS } from "../lib/sim/autonomy";

const T0 = Date.UTC(2026, 11, 8, 13, 0, 0);

describe("sounding dips", () => {
  it("two a day means a dip at every 00Z and 12Z, even from a high cruise", () => {
    for (const cruise of [5400, 12000, 16600, 21000]) {
      const dips = planDips({ from: T0, to: T0 + 48 * 3600_000, cruise, lon: -100, perDay: 2, floorAt: () => Math.min(3000, cruise - 4000) });
      const inWindow = dips.filter((d) => d.synoptic > T0 && d.synoptic <= T0 + 48 * 3600_000);
      expect(inWindow.length, `cruise ${cruise}`).toBe(4);
      for (let i = 1; i < dips.length; i++) expect(dips[i].start).toBeGreaterThanOrEqual(dips[i - 1].end);
      for (const d of dips) expect(d.synoptic % SYNOPTIC_MS).toBe(0);
    }
  });
  it("one a day means one dip per day", () => {
    const dips = planDips({ from: T0, to: T0 + 48 * 3600_000, cruise: 16600, lon: -100, perDay: 1, floorAt: () => 3000 });
    expect(dips.filter((d) => d.synoptic > T0 && d.synoptic <= T0 + 48 * 3600_000).length).toBe(2);
  });
});
