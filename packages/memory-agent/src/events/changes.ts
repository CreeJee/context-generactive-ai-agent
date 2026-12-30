import { isTruthy } from "../truthy.ts";
import {
  DateTime,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  PubSub,
  Scope,
  Stream,
  SynchronizedRef,
} from "effect";
import { SqlClient } from "effect/sql";
import { aborted } from "../runtime/aborted.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { sessionProjectFinder } from "../sessions/session-project.ts";
import type {
  ChangeEvent,
  ChangeStreamFrame,
  GlobalEventTopic,
  ProjectEventTopic,
  SessionEventTopic,
} from "./contracts.ts";

export type ChangeEventInput =
  | Omit<Extract<ChangeEvent, { scope: "session" }>, "revision">
  | Omit<Extract<ChangeEvent, { scope: "project" }>, "revision">
  | Omit<Extract<ChangeEvent, { scope: "global" }>, "revision">;

export interface ChangeEventsApi {
  readonly publish: (input: ChangeEventInput) => Effect.Effect<ChangeEvent>;
  /** Null when the session is unknown. A failed lookup is logged; events are advisory. */
  readonly publishSession: (
    sessionId: string,
    topic: SessionEventTopic,
  ) => Effect.Effect<ChangeEvent | null>;
  readonly publishProject: (
    projectId: string,
    topic: ProjectEventTopic,
  ) => Effect.Effect<ChangeEvent>;
  readonly publishGlobal: (topic: GlobalEventTopic) => Effect.Effect<ChangeEvent>;
  readonly revision: Effect.Effect<number>;
  /**
   * A stream of the events in its scope, subscribed when the effect runs. It ends when the service
   * owner closes; whoever reads it ends it earlier by stopping.
   */
  readonly sessionStream: (sessionId: string) => Effect.Effect<Stream.Stream<ChangeStreamFrame>>;
  readonly projectStream: (projectId: string) => Effect.Effect<Stream.Stream<ChangeStreamFrame>>;
  readonly allStream: Effect.Effect<Stream.Stream<ChangeStreamFrame>>;
}

const heartbeatMs = 15_000;

const make = Effect.fnUntraced(function* (options: {
  readonly projectForSession: (sessionId: string) => Effect.Effect<string | null>;
  readonly ownerSignal: AbortSignal | undefined;
}) {
  const changes = yield* PubSub.unbounded<ChangeEvent>();
  // Numbered and published under one lock, so every subscriber gets the events in revision order.
  const revision = yield* SynchronizedRef.make(0);

  const publish = (input: ChangeEventInput) =>
    SynchronizedRef.modifyEffect(revision, (current) => {
      const nextRevision = current + 1;
      const event: ChangeEvent =
        input.scope === "session"
          ? { ...input, revision: nextRevision }
          : input.scope === "project"
            ? { ...input, revision: nextRevision }
            : { ...input, revision: nextRevision };
      return Effect.as(PubSub.publish(changes, event), [event, nextRevision] as const);
    });

  const ownerClosed =
    options.ownerSignal === undefined ? Effect.never : aborted(options.ownerSignal);

  const stream = Effect.fnUntraced(function* (accepts: (event: ChangeEvent) => boolean) {
    // Subscribed before the stream is handed over, so an event published right after it is not
    // lost; subscribing and reading the revision the page starts from take the publishing lock.
    const subscribed = yield* Scope.make();
    const [subscription, current] = yield* SynchronizedRef.modifyEffect(revision, (current) =>
      Effect.map(
        PubSub.subscribe(changes),
        (subscription) => [[subscription, current] as const, current] as const,
      ),
    ).pipe(Effect.provideService(Scope.Scope, subscribed));
    const heartbeats = Stream.fromEffectRepeat(
      Effect.sleep(heartbeatMs).pipe(
        Effect.andThen(DateTime.now),
        Effect.map((now): ChangeStreamFrame => ({
          event: "heartbeat",
          data: { at: DateTime.toEpochMillis(now) },
        })),
      ),
    );
    return Stream.succeed<ChangeStreamFrame>({ event: "ready", data: { revision: current } }).pipe(
      Stream.concat(
        Stream.merge(
          Stream.fromSubscription(subscription).pipe(
            Stream.filter(accepts),
            Stream.map((event): ChangeStreamFrame => ({
              id: `${event.revision}`,
              event: "changed",
              data: event,
            })),
          ),
          heartbeats,
        ),
      ),
      Stream.interruptWhen(ownerClosed),
      Stream.ensuring(Scope.close(subscribed, Exit.void)),
    );
  });

  return {
    publish,
    publishSession: (sessionId: string, topic: SessionEventTopic) =>
      Effect.flatMap(options.projectForSession(sessionId), (projectId) =>
        isTruthy(projectId)
          ? publish({ scope: "session", projectId, sessionId, topic })
          : Effect.succeed(null),
      ),
    publishProject: (projectId: string, topic: ProjectEventTopic) =>
      publish({ scope: "project", projectId, topic }),
    publishGlobal: (topic: GlobalEventTopic) => publish({ scope: "global", topic }),
    revision: SynchronizedRef.get(revision),
    sessionStream: (sessionId: string) =>
      stream((event) => event.scope === "session" && event.sessionId === sessionId),
    projectStream: (projectId: string) =>
      stream((event) => event.scope === "project" && event.projectId === projectId),
    allStream: stream(() => true),
  } satisfies ChangeEventsApi;
});

const create = Effect.fnUntraced(function* (
  projectForSession: (sessionId: string) => Effect.Effect<string | null>,
) {
  const ownerScope = yield* Effect.serviceOption(Scope.Scope);
  const ownerSignal = Option.isSome(ownerScope)
    ? yield* Effect.provideService(Effect.abortSignal, Scope.Scope, ownerScope.value)
    : undefined;
  return yield* make({ projectForSession, ownerSignal });
});

export const makeChangeEvents: Effect.Effect<ChangeEventsApi> = create(() => Effect.succeed(null));

const liveChangeEvents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectOf = sessionProjectFinder(sql);
  return yield* create((sessionId) =>
    projectOf(sessionId).pipe(
      Effect.map(Option.getOrNull),
      // A missed hint only delays a page's reload; the change it announces is already stored.
      Effect.catch((error) =>
        Effect.as(logFailure("Session event was not published")(error), null),
      ),
    ),
  );
});

export class ChangeEvents extends Context.Service<ChangeEvents, ChangeEventsApi>()(
  "memory-agent/events/changes/ChangeEvents",
) {
  static readonly layer = Layer.effect(ChangeEvents, liveChangeEvents);
}
