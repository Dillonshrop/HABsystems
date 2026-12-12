import { describe, expect, it } from "vitest";
import { WindField } from "../lib/wind/field";
import { nodeKey } from "../lib/wind/openmeteo";
import type { WindNode } from "../lib/wind/types";

const T0 = Date.UTC(2026, 11, 12, 8) / 1000;

/** A truth node with a uniform wind u (m/s east) at every level and hour. */
function node(lat: number, lon: number, u: number): WindNode {
  const levels = [850, 500, 250, 100];
  const times = [T0, T0 + 3600, T0 + 7200];
  const each = <T,>(f: (li: number) => T) => times.map(() => levels.map((_, li) => f(li)));
  return {
    key: nodeKey("truth", lat, lon),
    kind: "truth",
    lat,
    lon,
    fetchedAt: Date.now(),
    times,
    levels,
    gph: each((li) => [1500, 5600, 10400, 16200][li]),
    temp: each((li) => [280, 255, 220, 210][li]),
    models: { gfs_seamless: { u: each(() => u), v: each(() => 0) } },
  };
}

describe("wind field across a grid-cell edge", () => {
  it("interpolates from the corners it has when the new cell's far corners aren't loaded", () => {
    const f = new WindField();
    // Cell [-110, -109] loaded on its west edge only (the corners shared with the cell it just left).
    for (const n of [node(26, -110, 20), node(27, -110, 20)]) f.nodes.set(n.key, n);
    const col = f.column("truth", 26.44, -109.98, (T0 + 1800) * 1000, "median");
    expect(col).not.toBeNull();
    expect(col!.u.every((u) => Math.abs(u - 20) < 1e-6)).toBe(true);
  });

  it("is null only when none of the four corners is loaded", () => {
    const f = new WindField();
    expect(f.column("truth", 26.44, -109.98, (T0 + 1800) * 1000, "median")).toBeNull();
  });

  it("with every corner loaded, interpolates as before", () => {
    const f = new WindField();
    for (const n of [node(26, -110, 10), node(27, -110, 10), node(26, -109, 30), node(27, -109, 30)]) f.nodes.set(n.key, n);
    const col = f.column("truth", 26.5, -109.5, (T0 + 1800) * 1000, "median");
    expect(col!.u[0]).toBeCloseTo(20, 6);
  });
});

describe("wind field when the allowance is used up", () => {
  it("asks once, then flies the older node it has instead of asking at every step", async () => {
    const { vi } = await import("vitest");
    const om = await import("../lib/wind/openmeteo");
    const { getStore } = await import("../lib/store");
    const calls = { fetch: 0, store: 0 };
    const fetchSpy = vi.spyOn(om, "fetchNodes").mockImplementation(async () => {
      calls.fetch++;
      throw new om.RateLimited("hourly Open-Meteo allowance for forecast use reached");
    });
    const store = getStore();
    const storeSpy = vi.spyOn(store, "getNodes").mockImplementation(async () => {
      calls.store++;
      return [];
    });
    try {
      const f = new WindField();
      const n = node(26, -110, 20);
      n.fetchedAt = Date.now() - 13 * 3600_000; // before the newest model run
      f.nodes.set(n.key, n);
      const t = (T0 + 1800) * 1000;
      for (let i = 0; i < 50; i++) await f.ensure([n.key], t, { minFetchedAt: Date.now() - 3600_000 });
      expect(calls.fetch).toBe(1);
      expect(calls.store).toBe(1);
      expect(f.column("truth", 26, -110, t, "median")).not.toBeNull();
    } finally {
      fetchSpy.mockRestore();
      storeSpy.mockRestore();
    }
  });
});
