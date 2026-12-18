import { describe, expect, it } from "vite-plus/test";
import type { Settings } from "../src/config/global-config.ts";
import { clearRoleAccountPins, roleSlotAccountMode } from "../src/providers/role-account-pins.ts";

const settings: Settings = {
  plannerModel: { provider: "openai", account: "a1", model: "m", reasoningEffort: "high" },
  executorModel: { provider: "openai", account: "a2", model: "m", reasoningEffort: "low" },
  verifierModel: { provider: "anthropic", account: "a1", model: "c", reasoningEffort: "high" },
  skillRouterModel: {
    provider: "openai-compatible",
    account: "a1",
    model: "x",
    reasoningEffort: "none",
  },
  improvementModel: { provider: "openai", model: "m", reasoningEffort: "high" },
};

describe("clearRoleAccountPins", () => {
  it("clears only subscription pins naming the removed account, keeping other providers, accounts and endpoints", () => {
    const result = clearRoleAccountPins(settings, "openai", "a1");
    expect(result.changed).toEqual(["plannerModel"]);
    expect(result.patch).toEqual({
      plannerModel: { provider: "openai", model: "m", reasoningEffort: "high" },
    });
    expect(result.settings.plannerModel).not.toHaveProperty("account");
    expect(result.settings.executorModel).toEqual(settings.executorModel);
    expect(result.settings.verifierModel).toEqual(settings.verifierModel);
    expect(result.settings.skillRouterModel).toEqual(settings.skillRouterModel);
    expect(result.settings.improvementModel).toEqual(settings.improvementModel);
  });

  it("changes nothing when no subscription slot pins the removed account", () => {
    const result = clearRoleAccountPins(settings, "openai", "missing");
    expect(result.changed).toEqual([]);
    expect(result.settings).toEqual(settings);
  });
});

describe("roleSlotAccountMode", () => {
  it("distinguishes skillRouter off, default fallback, provider-following, pinned account, and compatible endpoint", () => {
    expect(roleSlotAccountMode("skillRouter", null)).toBe("off");
    expect(roleSlotAccountMode("planner", null)).toBe("follows_selected_model");
    expect(roleSlotAccountMode("improvement", null)).toBe("follows_selected_model");
    expect(
      roleSlotAccountMode("executor", {
        provider: "anthropic",
        model: "claude",
        reasoningEffort: "low",
      }),
    ).toBe("follows_provider_account");
    expect(
      roleSlotAccountMode("verifier", {
        provider: "anthropic",
        account: "a1",
        model: "claude",
        reasoningEffort: "xhigh",
      }),
    ).toBe("pinned_account");
    expect(
      roleSlotAccountMode("skillRouter", {
        provider: "openai-compatible",
        account: "local",
        model: "qwen",
        reasoningEffort: "none",
      }),
    ).toBe("compatible_endpoint");
  });
});
