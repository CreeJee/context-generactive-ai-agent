import { Context, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { MemoryNodes, MemoryNodeRow } from "../memory/nodes.ts";
import type { NewMemoryEdge } from "../memory/edges.ts";
import { optionalProperty } from "../optional-property.ts";
import { BoardAuthor } from "./goal-task.ts";

/** The Plan version's memory node could not be read or written; the cause stays with the error. */
export class PlanMemoryNodeFailed extends Schema.TaggedError<
  PlanMemoryNodeFailed,
  { readonly brand: unique symbol }
>()("PlanMemoryNodeFailed", {
  cause: Schema.Defect(),
}) {}

const decodeAuthor = Schema.decodeUnknownOption(Schema.fromJsonString(BoardAuthor));

const RevisionRow = Schema.Struct({
  id: Schema.Int,
  project_id: Schema.String,
  plan_json: Schema.String,
  author_json: Schema.NullOr(Schema.String),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memoryNodes = yield* MemoryNodes;
  // Two Goal tasks of one version may start together; only one of them writes its memory node.
  const oneAtATime = yield* Semaphore.make(1);

  /**
   * The revision that first saved `version` of the session's current Goal's Plan. Later revisions
   * of the same version only move Goal tasks along; the first one is what its author wrote.
   */
  const firstRevision = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, version: Schema.Int }),
    Result: RevisionRow,
    execute: ({ sessionId, version }) => sql`
      SELECT r.id, s.project_id, r.plan_json, r.author_json
      FROM goal_state_revisions r JOIN sessions s ON s.id = r.session_id
      WHERE r.session_id = ${sessionId} AND r.plan_version = ${version} AND r.plan_json IS NOT NULL
        AND r.goal_instance_id IS (SELECT goal_instance_id FROM goal_identities
          WHERE session_id = ${sessionId})
      ORDER BY r.id LIMIT 1`,
  });
  const recorded = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, revisionId: Schema.Int }),
    Result: MemoryNodeRow,
    execute: ({ sessionId, revisionId }) => sql`SELECT * FROM memory_nodes
      WHERE session_id = ${sessionId} AND kind = 'plan'
        AND json_extract(detail, '$.planRevisionId') = ${revisionId}
      ORDER BY seq LIMIT 1`,
  });

  /** The memory node of the call that saved the revision, when a run's Goal tool did. */
  const authoringCall = (
    sessionId: string,
    run: Option.Option<typeof BoardAuthor.cases.Run.Type>,
  ) =>
    Option.match(
      Option.flatMap(run, ({ toolCallId }) => Option.fromUndefinedOr(toolCallId)),
      {
        onNone: () => Effect.succeed(Option.none<string>()),
        onSome: (toolCallId) =>
          Effect.map(memoryNodes.toolEntry(sessionId, "tool_call", toolCallId), (memoryNode) =>
            Option.map(Option.fromNullOr(memoryNode), (call) => call.id),
          ),
      },
    );

  const record = Effect.fnUntraced(function* (
    sessionId: string,
    version: number,
    revision: typeof RevisionRow.Type,
  ) {
    // The run that saved the revision; none when the user did, from the board.
    const run = Option.filter(decodeAuthor(revision.author_json), BoardAuthor.guards.Run);
    const call = yield* authoringCall(sessionId, run);
    return yield* memoryNodes.append({
      projectId: revision.project_id,
      sessionId,
      ...optionalProperty("runId", Option.getOrUndefined(Option.map(run, (by) => by.runId))),
      kind: "plan",
      text: revision.plan_json,
      detail: { planVersion: version, planRevisionId: revision.id },
      links: Option.toArray(
        Option.map(call, (memoryNodeId): NewMemoryEdge => ({ kind: "cites", memoryNodeId })),
      ),
      inFlow: false,
    });
  });

  return {
    /**
     * The memory node of `version` of the session's current Plan, written the first time it is
     * asked for: the Plan as its author saved it, citing the call that saved it when a run did.
     * None when no revision holds that version.
     */
    forVersion: (sessionId: string, version: number) =>
      Effect.gen(function* () {
        const revision = yield* firstRevision({ sessionId, version });
        if (Option.isNone(revision)) return Option.none();
        const existing = yield* recorded({ sessionId, revisionId: revision.value.id });
        if (Option.isSome(existing)) return existing;
        return Option.some(yield* record(sessionId, version, revision.value));
      }).pipe(
        Effect.mapError((cause) => PlanMemoryNodeFailed.make({ cause })),
        oneAtATime.withPermits(1),
      ),
  };
});

/** The memory node of each Plan version, where a Goal task session's instructions come from. */
export class PlanMemoryNodes extends Context.Service<
  PlanMemoryNodes,
  Effect.Success<typeof make>
>()("memory-agent/goals/plan-memory-nodes/PlanMemoryNodes") {
  static readonly layer = Layer.effect(PlanMemoryNodes, make);
}
