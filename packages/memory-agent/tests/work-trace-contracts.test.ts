import { describe, expect, test } from "vite-plus/test";
import { canTransitionAttempt } from "../src/work-trace/contracts.ts";

describe("Work Trace domain contracts", () => {
  test("never moves a terminal attempt back to running", () => {
    expect(canTransitionAttempt("queued", "running")).toBe(true);
    expect(canTransitionAttempt("running", "waiting")).toBe(true);
    expect(canTransitionAttempt("waiting", "running")).toBe(true);
    expect(canTransitionAttempt("running", "completed")).toBe(true);
    expect(canTransitionAttempt("interrupted", "running")).toBe(false);
    expect(canTransitionAttempt("failed", "running")).toBe(false);
  });
});
