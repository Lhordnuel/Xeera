import { describe, expect, it } from "vitest";
import { remainingPaceMs, replyPaceMs } from "../src/web/replyPace";

describe("reply pacing", () => {
  it("gives short replies a thinking beat that grows with the answer length", () => {
    const short = replyPaceMs("On it.");
    const medium = replyPaceMs("x".repeat(200));
    const long = replyPaceMs("x".repeat(2000));

    expect(short).toBeGreaterThanOrEqual(1100);
    expect(short).toBeLessThan(1300);
    expect(medium).toBe(1700);
    expect(long).toBe(2300); // capped at 2.3s
    expect(replyPaceMs("x".repeat(5000))).toBe(2300);
  });

  it("only waits for the part of the pace that real work has not already used", () => {
    expect(remainingPaceMs(1600, 400)).toBe(1200);
    expect(remainingPaceMs(1600, 1600)).toBe(0);
    expect(remainingPaceMs(1600, 4000)).toBe(0);
  });
});
