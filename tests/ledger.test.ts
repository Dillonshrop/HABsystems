import { describe, expect, it } from "vitest";
import { refusal, spend, usageNow } from "../lib/wind/ledger";

describe("Open-Meteo allowance shared by tier", () => {
  it("forecasts and background stop before the live flight does", async () => {
    expect(await refusal("live", 100)).toBeNull();
    spend(3000, "live"); // most of an hour's allowance
    expect(usageNow().hour).toBeGreaterThanOrEqual(3000);
    expect(await refusal("background", 100)).toMatch(/hourly.*background/);
    expect(await refusal("forecast", 100)).toMatch(/hourly.*forecast/);
    expect(await refusal("live", 100)).toBeNull(); // the live flight still gets its winds
    spend(1750, "forecast");
    expect(await refusal("live", 100)).toMatch(/hourly.*live/); // and it stops short of the real limit
  });
});
