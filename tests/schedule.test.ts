import { beforeEach, describe, expect, it, vi } from "vitest";

const launched: unknown[] = [];
let failNext = 0;
vi.mock("../lib/sim/fleet", () => ({
  launch: async (input: unknown) => {
    if (failNext > 0) {
      failNext--;
      throw new Error("no winds");
    }
    launched.push(input);
    return { id: `H-${2000 + launched.length}` };
  },
}));

import { getStore } from "../lib/store";
import { cancelScheduled, launchesDue, listScheduled, runDueLaunches, scheduleLaunch } from "../lib/sim/schedule";

const MIN = 60_000;
const site = { lat: 35.1, lon: -106.6, site: "ABQ", profile: "standard" as const };

describe("scheduled launches", () => {
  beforeEach(async () => {
    launched.length = 0;
    failNext = 0;
    await getStore().setMeta("scheduled_launches", []);
    await getStore().setMeta("scheduled_launch_log", []);
  });

  it("validates the UTC launch time and site", async () => {
    await expect(scheduleLaunch(site, Date.now() - MIN)).rejects.toThrow(/minute from now/);
    await expect(scheduleLaunch(site, Date.now() + 15 * 86400_000)).rejects.toThrow(/14 days/);
    await expect(scheduleLaunch({ lat: NaN, lon: 0 }, Date.now() + 10 * MIN)).rejects.toThrow(/site/);
    const s = await scheduleLaunch(site, Date.now() + 10 * MIN + 17_000);
    expect(s.at % MIN).toBe(0); // on a whole minute
  });

  it("releases each launch once, at its time, and can be cancelled", async () => {
    const now = Date.now();
    const a = await scheduleLaunch(site, now + 5 * MIN);
    const b = await scheduleLaunch({ ...site, site: "Later" }, now + 60 * MIN);
    const c = await scheduleLaunch({ ...site, site: "Cancelled" }, now + 5 * MIN);
    await cancelScheduled(c.id);
    expect(await launchesDue(now)).toBe(false);
    expect(await runDueLaunches(now)).toEqual([]);

    const out = await runDueLaunches(a.at + 1_000);
    expect(out.map((o) => o.balloonId)).toEqual(["H-2001"]);
    expect(launched).toHaveLength(1);
    expect(await runDueLaunches(a.at + 2_000)).toEqual([]); // not twice
    const l = await listScheduled();
    expect(l.scheduled.map((x) => x.id)).toEqual([b.id]);
    expect(l.recent[0]).toMatchObject({ id: a.id, balloonId: "H-2001", site: "ABQ" });
  });

  it("retries a failed launch, then gives up and logs it", async () => {
    const s = await scheduleLaunch(site, Date.now() + 2 * MIN);
    failNext = 5;
    for (let i = 0; i < 3; i++) await runDueLaunches(s.at + i * MIN);
    const l = await listScheduled();
    expect(l.scheduled).toHaveLength(0);
    expect(l.recent[0].error).toMatch(/no winds/);
    expect(launched).toHaveLength(0);
  });
});
