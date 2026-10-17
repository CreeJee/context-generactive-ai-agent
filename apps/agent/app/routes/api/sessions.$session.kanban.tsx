import { Effect, Option, Result, Schema } from "effect";
import {
  AppEvents,
  GoalPriority,
  KanbanBoardActions,
  KanbanOrchestrator,
  SessionLeases,
  Sessions,
  sessionHolderHeader,
} from "memory-agent";
import { agent } from "~/.server/agent";
import { readJson, rejectCrossSite } from "~/.server/http";
import type { Route } from "./+types/sessions.$session.kanban";

const KanbanAction = Schema.Union([
  Schema.TaggedStruct("Start", {}),
  Schema.TaggedStruct("Requeue", { cardId: Schema.String }),
  Schema.TaggedStruct("SetPriority", { priority: GoalPriority }),
  Schema.TaggedStruct("SetDependencies", { dependsOn: Schema.Array(Schema.String) }),
]);

const sessionNotFound = () =>
  Effect.succeed(Response.json({ error: "session_not_found" }, { status: 404 }));

/** GET /api/sessions/:session/kanban — whether the Goal runs as a board, and why cards stopped. */
// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
export function loader({ params }: Route.LoaderArgs) {
  return agent.runPromise(
    Effect.gen(function* () {
      yield* (yield* Sessions).get(params.session);
      const view = yield* (yield* KanbanBoardActions).view(params.session);
      return Response.json(
        Option.match(view, {
          onNone: () => ({ active: false as const }),
          onSome: (board) => ({ active: true as const, ...board }),
        }),
      );
    }).pipe(Effect.catchTag("SessionNotFound", sessionNotFound)),
  );
}

/**
 * POST /api/sessions/:session/kanban { _tag: "Start" } runs the executing Plan as a kanban board;
 * { _tag: "Requeue", cardId } puts a blocked card whose deliveries ran out back on the queue.
 */
// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
export function action({ request, params }: Route.ActionArgs) {
  return agent.runPromise(
    Effect.gen(function* () {
      const rejected = rejectCrossSite(request);
      if (rejected !== null) return rejected;
      const body = yield* Effect.tryPromise(() => readJson(request, KanbanAction));
      if (Result.isFailure(body))
        return Response.json({ error: "invalid_kanban_action" }, { status: 400 });
      const holder = request.headers.get(sessionHolderHeader);
      if (!(yield* SessionLeases).permits(params.session, holder))
        return Response.json({ error: "session_in_use" }, { status: 423 });
      yield* (yield* Sessions).get(params.session);
      const events = yield* AppEvents;
      switch (body.success._tag) {
        case "Start": {
          const started = yield* (yield* KanbanOrchestrator).start(params.session);
          events.publishSession(params.session, "run-state");
          return Response.json(started);
        }
        case "Requeue": {
          const requeued = yield* (yield* KanbanBoardActions).requeueCard(
            params.session,
            body.success.cardId,
            { _tag: "User" },
          );
          events.publishSession(params.session, "run-state");
          return Response.json({ requeued });
        }
        case "SetPriority": {
          yield* (yield* KanbanBoardActions).setPriority(params.session, body.success.priority);
          events.publishSession(params.session, "run-state");
          return Response.json({ priority: body.success.priority });
        }
        case "SetDependencies": {
          const dependsOn = yield* (yield* KanbanBoardActions).setDependencies(
            params.session,
            body.success.dependsOn,
          );
          events.publishSession(params.session, "run-state");
          return Response.json({ dependsOn });
        }
      }
    }).pipe(
      Effect.catchTags({
        SessionNotFound: sessionNotFound,
        KanbanActionRefused: (refused) =>
          Effect.succeed(Response.json({ error: refused.reason }, { status: 409 })),
        GoalScheduleRefused: (refused) =>
          Effect.succeed(Response.json({ error: refused.reason }, { status: 409 })),
        KanbanStartRefused: (refused) =>
          Effect.succeed(Response.json({ error: refused.reason }, { status: 409 })),
        BoardEditRefused: (refused) =>
          Effect.succeed(Response.json({ error: refused.reason }, { status: 409 })),
      }),
    ),
  );
}
