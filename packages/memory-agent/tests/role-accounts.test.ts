import { describe, expect, it } from "vite-plus/test";
import type { Settings } from "../src/settings/global.ts";
import { clearRoleAccounts, roleSlotAccountMode } from "../src/providers/role-accounts.ts";

const settings: Settings = {
  plannerModel: { provider: "openai", account: "a1", model: "m", reasoningEffort: "high" },
  goalTaskAgentModel: { provider: "openai", account: "a2", model: "m", reasoningEffort: "low" },
  verifierModel: { provider: "anthropic", account: "a1", model: "c", reasoningEffort: "high" },
  skillSelectionModel: {
    provider: "openai-compatible",
    account: "a1",
    model: "x",
    reasoningEffort: "none",
  },
  improvementModel: { provider: "openai", model: "m", reasoningEffort: "high" },
};

describe("clearRoleAccounts", () => {
  it("clears only subscription pins naming the removed account, keeping other providers, accounts and endpoints", () => {
    const result = clearRoleAccounts(settings, "openai", "a1");
    expect(result.changed).toEqual(["plannerModel"]);
    expect(result.patch).toEqual({
      plannerModel: { provider: "openai", model: "m", reasoningEffort: "high" },
    });
    expect(result.settings.plannerModel).not.toHaveProperty("account");
    expect(result.settings.goalTaskAgentModel).toEqual(settings.goalTaskAgentModel);
    expect(result.settings.verifierModel).toEqual(settings.verifierModel);
    expect(result.settings.skillSelectionModel).toEqual(settings.skillSelectionModel);
    expect(result.settings.improvementModel).toEqual(settings.improvementModel);
  });

  it("changes nothing when no subscription slot pins the removed account", () => {
    const result = clearRoleAccounts(settings, "openai", "missing");
    expect(result.changed).toEqual([]);
    expect(result.settings).toEqual(settings);
  });
});

describe("roleSlotAccountMode", () => {
  it("distinguishes skillSelection off, default fallback, provider-following, pinned account, and compatible endpoint", () => {
    expect(roleSlotAccountMode("skillSelection", null)).toBe("off");
    expect(roleSlotAccountMode("planner", null)).toBe("follows_selected_model");
    expect(roleSlotAccountMode("improvement", null)).toBe("follows_selected_model");
    expect(
      roleSlotAccountMode("goalTaskAgent", {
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
      roleSlotAccountMode("skillSelection", {
        provider: "openai-compatible",
        account: "local",
        model: "qwen",
        reasoningEffort: "none",
      }),
    ).toBe("compatible_endpoint");
  });
});
