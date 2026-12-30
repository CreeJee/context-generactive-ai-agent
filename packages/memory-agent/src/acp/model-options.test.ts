import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
import { modelOptions, offeredModels, pickedModel } from "./model-options.ts";

const endpointModels = offeredModels({
  modelList: {
    models: [
      {
        provider: "openai-compatible",
        id: "glm",
        displayName: "glm",
        defaultReasoningEffort: "default",
        supportedReasoningEfforts: ["default", "high"],
      },
    ],
    selected: null,
  },
  endpoint: Option.some({ id: "home", label: "Home server" }),
});

describe("modelOptions", () => {
  it("names a compatible model by its endpoint, and picks it on that endpoint", () => {
    const current = Option.some({
      provider: "openai-compatible",
      account: "home",
      model: "glm",
      reasoningEffort: "default",
    });
    expect(modelOptions({ models: endpointModels, current })).toMatchObject([
      { currentValue: "home:glm", options: [{ value: "home:glm", name: "glm (Home server)" }] },
      { currentValue: "default", options: [{ name: "서버 기본값" }, { name: "추론 high" }] },
    ]);
    expect(
      pickedModel({ configId: "model", value: "home:glm", models: endpointModels, current }),
    ).toEqual(current);
  });

  it("still offers a running model no model list listed", () => {
    const current = Option.some({ provider: "openai", model: "gone-1", reasoningEffort: "low" });
    expect(modelOptions({ models: endpointModels, current })).toMatchObject([
      { currentValue: "gone-1", options: [{ value: "home:glm" }, { value: "gone-1" }] },
    ]);
  });
});
