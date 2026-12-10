import { describe, expect, it } from "vitest";
import { isSilent } from "../lib/ui/format";

const H = 3600_000;
const now = Date.UTC(2026, 11, 9, 12);

describe("silent balloons", () => {
  it("hides a balloon aloft that hasn't been heard from for 6 h", () => {
    expect(isSilent({ status: "float", packetAt: now - 5.9 * H }, now)).toBe(false);
    expect(isSilent({ status: "float", packetAt: now - 6 * H }, now)).toBe(true);
  });
  it("brings it back as soon as it talks again", () => {
    expect(isSilent({ status: "float", packetAt: now - 60_000 }, now)).toBe(false);
  });
  it("landed balloons follow the landed setting instead", () => {
    expect(isSilent({ status: "landed", packetAt: now - 48 * H }, now)).toBe(false);
  });
});
