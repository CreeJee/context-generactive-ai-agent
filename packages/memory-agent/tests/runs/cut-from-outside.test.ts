import { describe, expect, it } from "@effect/vitest";
import { disconnectedFromOutside } from "../../src/runtime/shown-failure.ts";

describe("disconnectedFromOutside", () => {
  it("runs again only a run something outside it cut off", () => {
    expect(
      [
        "provider_unreachable",
        "provider_interrupted",
        "provider_failed",
        "provider_rate_limited",
        "server_restarted",
      ].map(disconnectedFromOutside),
    ).toEqual([true, true, true, true, true]);
    expect(
      [
        "provider_auth_failed",
        "provider_quota_exhausted",
        "provider_refused",
        "repeated_tool_call",
        "context_limit_exceeded",
        "run_failed",
        "unknown_code",
        undefined,
      ].map(disconnectedFromOutside),
    ).toEqual([false, false, false, false, false, false, false, false]);
  });
});
