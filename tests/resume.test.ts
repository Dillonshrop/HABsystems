import { describe, expect, it } from "vitest";
import { applyCommand, DEFAULT_PARAMS, initialState, PLAN_RESUME_MS, resumeIfDue } from "../lib/sim/balloon";

const H = 3600_000;
const T0 = Date.UTC(2026, 11, 8, 12);
const fresh = () => {
  const s = initialState({ t: T0, lat: 40, lon: -100, ground: 0, params: DEFAULT_PARAMS, ballast: 4, freeLift: 0.25, groundT: 288 });
  s.status = "float";
  s.auto = { enabled: true, cruise: 15000, soundings: 2 };
  return s;
};

describe("manual plans hand back to autonomy", () => {
  it("resumes autonomy 72 h after the plan is applied by default", () => {
    const s = fresh();
    applyCommand(s, { type: "plan", points: [[T0, 15000], [T0 + 6 * H, 12000]], source: "manual" });
    expect(s.plan?.resumeAt).toBe(T0 + PLAN_RESUME_MS);
    expect(s.auto?.enabled).toBe(false);
    s.t = T0 + PLAN_RESUME_MS - 60_000;
    resumeIfDue(s);
    expect(s.plan?.source).toBe("manual");
    s.t = T0 + PLAN_RESUME_MS;
    resumeIfDue(s);
    expect(s.plan).toBeNull();
    expect(s.auto?.enabled).toBe(true);
    expect(s.auto?.soundings).toBe(2); // the autonomy settings are kept
  });

  it("resumes at the operator's resume point", () => {
    const s = fresh();
    applyCommand(s, { type: "plan", points: [[T0, 15000]], source: "manual", resumeAt: T0 + 20 * H });
    expect(s.plan?.resumeAt).toBe(T0 + 20 * H);
    s.t = T0 + 20 * H;
    resumeIfDue(s);
    expect(s.auto?.enabled).toBe(true);
  });

  it("a resume point already past falls back to the default", () => {
    const s = fresh();
    applyCommand(s, { type: "plan", points: [[T0, 15000]], source: "suggested", resumeAt: T0 - H });
    expect(s.plan?.resumeAt).toBe(T0 + PLAN_RESUME_MS);
  });

  it("plans uplinked before resume points end 72 h after their first point", () => {
    const s = fresh();
    s.plan = { points: [[T0 - H, 15000], [T0 + 6 * H, 12000]], band: 800, aggressive: false, source: "manual" };
    s.t = T0 + 71 * H - 60_000;
    resumeIfDue(s);
    expect(s.plan?.source).toBe("manual");
    s.t = T0 + 71 * H;
    resumeIfDue(s);
    expect(s.auto?.enabled).toBe(true);
  });

  it("holds don't expire", () => {
    const s = fresh();
    applyCommand(s, { type: "hold", altitude: 14000 });
    s.t = T0 + 10 * 86400_000;
    resumeIfDue(s);
    expect(s.plan?.source).toBe("manual");
    expect(s.auto?.enabled).toBe(false);
  });
});
