import { describe, expect, it } from "vitest";
import { FORECAST_EVERY_MS, forecastDue } from "../lib/sim/fleet";
import { toRow } from "../lib/store/supabase";
import type { BalloonRecord, Prediction } from "../lib/store/types";

const pred = (computedAt: number): Prediction => ({
  computedAt,
  model: "gfs",
  modelRun: null,
  horizonH: 72,
  path: [],
  floor: [],
  suggestions: [{ alt: 15000 } as unknown as Prediction["suggestions"][number]],
  suggestionsAt: 123,
});
const rec = (p: Prediction | null, status = "float", latex = false) =>
  ({
    id: "H-1",
    launchedAt: 0,
    launchSite: { name: "x", lat: 0, lon: 0, elevation: 0 },
    params: { latex },
    state: { status },
    power: { batteryWh: 1, capacityWh: 1 },
    lastPacket: null,
    prediction: p,
    soundings: [{ kind: "ascent", start: 0, samples: [] }],
    updatedAt: 0,
  }) as unknown as BalloonRecord;

describe("forecast schedule (disk IO)", () => {
  const now = 10 * FORECAST_EVERY_MS;
  it("re-forecasts every 5 min, or at once when forced", () => {
    expect(forecastDue(rec(pred(now - 60_000)), now)).toBe(false);
    expect(forecastDue(rec(pred(now - FORECAST_EVERY_MS)), now)).toBe(true);
    expect(forecastDue(rec(pred(now - 60_000)), now, true)).toBe(true);
    expect(forecastDue(rec(null), now)).toBe(true);
  });
  it("radiosondes every tick, landed never", () => {
    expect(forecastDue(rec(pred(now - 60_000), "ascending", true), now)).toBe(true);
    expect(forecastDue(rec(pred(0), "landed"), now, true)).toBe(false);
  });
});

describe("balloon rows", () => {
  it("a flight-only save leaves the forecast and soundings out", () => {
    const row = toRow(rec(pred(5)), { prediction: false, soundings: false });
    expect(row).not.toHaveProperty("prediction");
    expect(row).not.toHaveProperty("soundings");
    expect(row.state).toBeTruthy();
    expect(row.power).toBeTruthy();
  });
  it("a full save writes everything", () => {
    const row = toRow(rec(pred(5)));
    expect(row.prediction?.suggestions).toHaveLength(1);
    expect(row.soundings).toHaveLength(1);
  });
});
