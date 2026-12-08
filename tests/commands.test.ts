import { describe, expect, it } from "vitest";
import { parseCommand } from "../lib/sim/fleet";

describe("manual commands have full authority", () => {
  it("clamps plan altitudes instead of rejecting them (0 m = bring it down)", () => {
    const now = Date.now();
    const c = parseCommand({ type: "plan", points: [[now, 0], [now + 3600_000, 45000]] });
    expect(c.type).toBe("plan");
    if (c.type === "plan") expect(c.points.map((p) => p[1])).toEqual([0, 40000]);
  });
  it("clamps holds, vents and drops", () => {
    expect(parseCommand({ type: "hold", altitude: 0 })).toMatchObject({ altitude: 0 });
    expect(parseCommand({ type: "vent", seconds: 5000 })).toMatchObject({ seconds: 600 });
    expect(parseCommand({ type: "ballast", grams: 0 })).toMatchObject({ grams: 1 });
  });
  it("parses the soundings-per-day command", () => {
    expect(parseCommand({ type: "soundings", perDay: 2 })).toEqual({ type: "soundings", perDay: 2 });
    expect(parseCommand({ type: "soundings", perDay: null })).toEqual({ type: "soundings", perDay: null });
  });
});
