import { Cause, Effect, Result } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { AgentChat, ChatStart } from "../agent/chat.ts";
import { logDefect } from "../runtime/logged-failures.ts";
import { ChatApi, type Refusal } from "./chat-api.ts";
import { runEvents } from "./run-events.ts";

/** A failure no refusal names is a defect, answered 500 as the page's route answers it. */
const orDefect = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.andThen(logDefect("route_defect")(Cause.fail(error)), Effect.die(error)),
    ),
  );

/** The API's answer to a run it started or follows: the run's events, or the refusal. */
const answered = <E>(start: Effect.Effect<ChatStart, E>) =>
  orDefect(start).pipe(
    Effect.flatMap(
      ChatStart.$match({
        Refused: ({ refusal }) => Effect.fail(refusal),
        Following: (following) => Effect.succeed(runEvents(following)),
      }),
    ),
  );

const refused = (refusal: Refusal) => Effect.succeed(ChatStart.Refused({ refusal }));
const sessionNotFound = () => refused({ error: "session_not_found" });
const providerUnavailable = ({ provider }: { readonly provider: string }) =>
  refused({ error: "provider_unavailable", provider });

/** The chat group of `ChatApi` (docs/effect-ai-migration.md step 6), on `AgentChat`. */
export const ChatApiHandlers = HttpApiBuilder.group(
  ChatApi,
  "chat",
  Effect.fn(function* (handlers) {
    const chat = yield* AgentChat;
    return handlers.handleAll({
      snapshot: ({ params, query }) =>
        chat.snapshot(params.session, query.limit, query.before).pipe(
          Effect.map(Result.succeed),
          Effect.catchTag("SessionNotFound", () =>
            Effect.succeed(Result.fail({ error: "session_not_found" } as const)),
          ),
          orDefect,
          Effect.flatMap(Effect.fromResult),
        ),
      run: ({ params, payload }) =>
        chat.start({ input: payload }, params.session, null).pipe(
          Effect.catchTags({
            SessionNotFound: sessionNotFound,
            ProjectNotFound: () => refused({ error: "project_not_found" }),
            ProviderUnavailable: providerUnavailable,
            ModelUnavailable: providerUnavailable,
          }),
          answered,
        ),
      join: ({ params, query }) =>
        chat
          .follow(params.session, params.run, query.after ?? "-1")
          .pipe(Effect.catchTag("SessionNotFound", sessionNotFound), answered),
    });
  }),
);
