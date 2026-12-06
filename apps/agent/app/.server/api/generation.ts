import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { StructuredGeneration } from "memory-agent";
import { AppApi } from "memory-agent/app-api";
import { refusalsOnly } from "./agent-chat-refusals.ts";
import { browserState } from "./providers.ts";

/** The generation group of `AppApi` (`/api/generation`). */
export const GenerationApiHandlers = HttpApiBuilder.group(
  AppApi,
  "generation",
  Effect.fn(function* (handlers) {
    const generation = yield* StructuredGeneration;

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
