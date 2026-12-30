import { describe, expect, it } from "@effect/vitest";
import { Effect, Number as EffectNumber, Ref } from "effect";
import type { ProviderModel } from "memory-agent";
import { compatibleEndpointModelRefresh } from "./compatible-endpoint-model-refresh.ts";

const listed = (efforts: ReadonlyArray<string>): ReadonlyArray<ProviderModel> => [
  {
    provider: "openai-compatible",
    id: "model",
    displayName: "model",
    isDefault: true,
    defaultReasoningEffort: "default",
    supportedReasoningEfforts: [...efforts],
    reasoningEffortsSource: "server",
    contextWindow: 8192,
    capabilities: { inputModalities: ["text"], toolCalling: true, reasoning: true },
  },
];

describe("compatible model refresh", () => {
  it.effect("an endpoint whose list alternates does not keep clients reading", () =>
    Effect.gen(function* () {
      const announced = yield* Ref.make(0);
      const refresh = yield* compatibleEndpointModelRefresh(
        { refreshPublished: () => Effect.succeed(true) },
        Ref.update(announced, EffectNumber.increment),
      );
      const one = () => ({ account: "endpoint", models: listed(["low"]) });
      const other = () => ({ account: "endpoint", models: listed(["high"]) });
      yield* Effect.forEach([one(), other(), one(), other()], refresh, {
        concurrency: 1,
        discard: true,
      });
      expect(yield* Ref.get(announced)).toBe(2);
    }),
  );
});
