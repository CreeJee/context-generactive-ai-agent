import { describe, expect, it } from "vite-plus/test";
import type { Settings } from "../src/config/global-config.ts";
import { clearRoleAccountPins, RolePinFilter } from "../src/providers/role-account-pins.ts";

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
  it("lets every pin of the provider go, keeping other providers and compatible slots", () => {
    const result = clearRoleAccountPins(settings, "openai", RolePinFilter.AnyAccount());
    expect(result.changed).toEqual(["plannerModel", "executorModel"]);
    expect(result.settings.plannerModel).toEqual({
      provider: "openai",
      model: "m",
      reasoningEffort: "high",
    });
    expect(result.settings.executorModel).not.toHaveProperty("account");
    expect(result.settings.verifierModel).toEqual(settings.verifierModel);
    expect(result.settings.skillRouterModel).toEqual(settings.skillRouterModel);
    expect(result.settings.improvementModel).toEqual(settings.improvementModel);
  });

  it("on remove lets go only the pins naming the removed account", () => {
    const result = clearRoleAccountPins(
      settings,
      "openai",
      RolePinFilter.Account({ accountId: "a1" }),
    );
    expect(result.changed).toEqual(["plannerModel"]);
    expect(result.patch).toEqual({
      plannerModel: { provider: "openai", model: "m", reasoningEffort: "high" },
    });
    expect(result.settings.executorModel).toEqual(settings.executorModel);
  });

  it("changes nothing when no pin matches, as a select without applyToRoles leaves settings", () => {
    const result = clearRoleAccountPins(
      settings,
      "openai",
      RolePinFilter.Account({ accountId: "missing" }),
    );
    expect(result.changed).toEqual([]);
    expect(result.settings).toEqual(settings);
  });
});
