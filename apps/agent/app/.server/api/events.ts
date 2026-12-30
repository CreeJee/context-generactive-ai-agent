import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { ChangeEvents } from "memory-agent";
import { EngineApi } from "memory-agent/engine-api";

/** The events group of `EngineApi`: invalidation streams, ended when the page leaves or the server stops. */
export const EventsApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "events",
  Effect.fn(function* (handlers) {
    const events = yield* ChangeEvents;
    return handlers.handleAll({
      all: () => events.allStream,
      project: ({ params: { project } }) => events.projectStream(project),
      session: ({ params: { session } }) => events.sessionStream(session),
    });
  }),
);
