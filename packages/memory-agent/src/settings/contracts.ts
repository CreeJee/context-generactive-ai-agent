import { Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * User-wide settings the browser reads and sends through the engine API. This module imports no
 * server code, so the browser bundle can use it; `global.ts` stores them.
 */

/**
 * How far a conversation gets, in percent of the size it is compacted at (`Budget.leaveOutAt`),
 * before its earlier part is summarized; 0 summarizes from the start. It stays well below that size, so
 * the summaries are ready before anything has to go.
 */
export const SummaryStartPercent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 }));

/**
 * How a long conversation is made to fit its model (`agent/context-strategy.ts`): `summary` keeps a
 * running summary of what is left out, `memory` asks no model and leaves it to the memory search.
 */
export const ConversationContextStrategyId = Schema.Literals(["summary", "memory"]);
export type ConversationContextStrategyId = typeof ConversationContextStrategyId.Type;
export const defaultConversationContextStrategy: ConversationContextStrategyId = "summary";

/** The most Goal tasks the user may let run at once. */
export const goalTaskConcurrencyLimit = 32;

/** Goal tasks run at once across every Goal. Machines differ, so the user picks it. */
export const GoalTaskConcurrency = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: goalTaskConcurrencyLimit }),
);

/**
 * How the embedding model runs. `auto` picks `gpu` on a machine with enough memory where WebGPU
 * was found to work, and `cpu` otherwise.
 */
export const EmbeddingChoice = Schema.Literals(["auto", "cpu", "gpu"]);
export type EmbeddingChoice = typeof EmbeddingChoice.Type;

/**
 * Whether the gpu mode's model file ran on WebGPU when this machine was last checked. `model` is
 * that file, `<model id>/onnx/<file>.onnx`; a check of another file, or one stored before the field
 * existed, does not count for the file the engine runs now.
 */
export const GpuCheck = JsonTaggedUnion({
  available: { checkedAt: Schema.String, model: Schema.optional(Schema.String) },
  unavailable: {
    checkedAt: Schema.String,
    reason: Schema.String,
    model: Schema.optional(Schema.String),
  },
});
export type GpuCheck = typeof GpuCheck.Type;

export const CrossProviderImageConsentMode = Schema.Literals(["disabled", "ask", "always"]);
export type CrossProviderImageConsentMode = typeof CrossProviderImageConsentMode.Type;
/** Explicit provider-pair consent. Login or entitlement never creates an entry automatically. */
export const CrossProviderImageConsentSettings = Schema.Struct({
  version: Schema.Literal(1),
  pairs: Schema.Record(Schema.String, CrossProviderImageConsentMode),
});
export type CrossProviderImageConsentSettings = typeof CrossProviderImageConsentSettings.Type;
