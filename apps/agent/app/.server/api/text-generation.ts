import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { TextGeneration } from "memory-agent";
import { EngineApi } from "memory-agent/engine-api";
import { refusalsOnly } from "./agent-chat-refusals.ts";
import { browserState } from "./providers.ts";

/** The generation group of `EngineApi` (`/api/text-generation`). */
export const GenerationApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "textGeneration",
  Effect.fn(function* (handlers) {
    const generation = yield* TextGeneration;

    return handlers.handleAll({
      generate: ({ payload }) =>
        generation.generate(payload).pipe(
          refusalsOnly,
          // The page reads a pending login's URL as `authUrl`.
          Effect.mapError((refused) =>
            refused.error === "login_required"
              ? { ...refused, auth: browserState(refused.auth) }
              : refused,
          ),
        ),
    });
  }),
);
