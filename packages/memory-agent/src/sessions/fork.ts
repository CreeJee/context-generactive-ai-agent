import {
  Array as EffectArray,
  Context,
  Effect,
  Function as EffectFunction,
  Layer,
  Option,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { SummaryEnd, type SessionSummary } from "../chat-store/metadata.ts";
import type { StoredMessage } from "../chat-store/schema.ts";
import {
  manualCompactionNamespace,
  recordedStatements,
  startsRun,
  userStatements,
} from "../agent/compaction.ts";
import { modelHandoffNamespace } from "../agent/handoff-state.ts";
import { RunStore } from "../loop/store.ts";
import { Nodes } from "../memory/nodes.ts";
import { Sessions } from "./sessions.ts";

/**
 * A conversation copied from another up to a chosen message (docs/decisions.md "대화를 고른 지점에서
 * 갈라 새 대화로 잇는다"). Only the messages go over, with what compaction keeps of them; the
 * source's Goal, cards, queue and approvals stay with it. The copied messages are not recorded in
 * memory again: the fork reads them where the source recorded them (`session_forks`).
 */

/** No message of the source conversation has the id the fork was asked to go through. */
export class ForkPointNotFound extends Schema.TaggedError<
  ForkPointNotFound,
  { readonly brand: unique symbol }
>()("ForkPointNotFound", { messageId: Schema.String }) {}

/** An external ACP agent answers the source conversation; its own agent keeps that history. */
export class ExternalAgentFork extends Schema.TaggedError<
  ExternalAgentFork,
  { readonly brand: unique symbol }
>()("ExternalAgentFork", { sessionId: Schema.String }) {}

const forkCutBody = (
  messages: ReadonlyArray<StoredMessage>,
  throughMessageId: string,
): Option.Option<number> =>
  Option.map(
    EffectArray.findFirstIndex(messages, (message) => message.id === throughMessageId),
    (at) =>
      Option.getOrElse(
        EffectArray.findFirstIndex(messages, (message, index) => index > at && startsRun(message)),
        () => messages.length,
      ),
  );
/**
 * How many of `messages` a fork through the message `throughMessageId` copies: that message's run
 * to its end, up to the message that starts the next run. None when no message has the id.
 */
export const forkCut: {
  (throughMessageId: string): (messages: ReadonlyArray<StoredMessage>) => Option.Option<number>;
} & typeof forkCutBody = EffectFunction.dual(2, forkCutBody);

/**
 * Whether a summary of the source covers only messages a fork of `copied` keeps: it ends at one
 * of them. A summary that ends past the copy would tell the fork what came after it.
 */
const endsWithin = (copied: ReadonlyArray<StoredMessage>) => (summary: SessionSummary) =>
  SummaryEnd.match(summary.end, {
    Statement: ({ statement }) => statement < userStatements(copied).length,
    Step: ({ callId }) =>
      copied.some(
        (message) => message.role === "assistant" && message.toolCalls?.[0]?.id === callId,
      ),
  });

export interface ForkRequest {
  /** The message the fork goes through; left out, it copies the whole conversation. */
  readonly throughMessageId?: string | undefined;
  /**
   * The folder its runs work in, as `Sessions.create` takes it; left out, where the source's
   * runs work.
   */
  readonly worktreePath?: string | undefined;
}

const SeqRow = Schema.Struct({ seq: Schema.Finite });

/**
 * The source's metadata a fork keeps. Model handoff and `/compact` anchor what they keep to the
 * messages, so a copy that lacks those messages leaves them unused. Context usage measured the
 * whole source and is not kept.
 */
const keptMetadata = [manualCompactionNamespace, modelHandoffNamespace];

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* Sessions;
  const runStore = yield* RunStore;
  const nodes = yield* Nodes;

  const seqOf = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SeqRow,
    execute: (id) => sql`SELECT seq FROM nodes WHERE id = ${id}`,
  });
  const lastSeq = SqlSchema.findOne({
    Request: Schema.Void,
    Result: SeqRow,
    execute: () => sql`SELECT coalesce(max(seq), 0) AS seq FROM nodes`,
  });

  /**
   * The last node seq of the source that a fork of its first `cut` messages carries: the node
   * before the first user statement after the cut that memory recorded, or everything recorded so
   * far. A run the orchestrator started between the cut and that statement is carried too; its nodes answer
   * no message of the fork.
   */
  const carriedThrough = (sourceId: string, messages: ReadonlyArray<StoredMessage>, cut: number) =>
    Effect.gen(function* () {
      const statementIndexes = userStatements(messages);
      const records = recordedStatements(messages, yield* nodes.userMessages(sourceId));
      const next = Option.flatten(
        EffectArray.findFirst(
          records,
          (record, statement) =>
            (statementIndexes[statement] ?? -1) >= cut && Option.isSome(record),
        ),
      );
      const seq = yield* Option.match(next, {
        onNone: () => Effect.succeedNone,
        onSome: ({ id }) =>
          Effect.map(
            seqOf(id),
            Option.map((row) => row.seq - 1),
          ),
      });
      return yield* Option.match(seq, {
        onSome: Effect.succeed,
        onNone: () => Effect.map(lastSeq(), (row) => row.seq),
      });
    });

  /** The fork's messages and what compaction keeps of them, written together. */
  const copy = (
    sourceId: string,
    forkId: string,
    copied: ReadonlyArray<StoredMessage>,
    through: number,
  ) =>
    Effect.gen(function* () {
      yield* runStore.saveThread(forkId, copied);
      yield* sql`INSERT INTO session_forks (session_id, source_session_id, through_seq)
        VALUES (${forkId}, ${sourceId}, ${through})`;
      yield* sql`INSERT INTO chat_metadata (namespace, key, value)
        SELECT namespace, ${forkId}, value FROM chat_metadata
        WHERE key = ${sourceId} AND namespace IN ${sql.in(keptMetadata)}`;
      const summary = Option.filter(
        yield* runStore.chatMetadata.summary(sourceId),
        endsWithin(copied),
      );
      yield* Option.match(summary, {
        onNone: () => Effect.void,
        onSome: (kept) => runStore.chatMetadata.replaceSummary(forkId, Option.none(), kept),
      });
    }).pipe(sql.withTransaction);

  return {
    /**
     * A new conversation in the source's project with its messages through `throughMessageId`,
     * its title, model and permission mode. Fails with SessionNotFound, ForkPointNotFound,
     * ExternalAgentFork, or what `Sessions.create` fails with for the folder.
     */
    fork: (sourceId: string, request: ForkRequest) =>
      Effect.gen(function* () {
        const source = yield* sessions.get(sourceId);
        if (source.agent !== null) return yield* ExternalAgentFork.make({ sessionId: sourceId });
        const messages = yield* runStore.thread(sourceId);
        const cut = yield* Option.match(Option.fromUndefinedOr(request.throughMessageId), {
          onNone: () => Effect.succeed(messages.length),
          onSome: (messageId) =>
            Effect.fromOption(forkCut(messages, messageId)).pipe(
              Effect.mapError(() => ForkPointNotFound.make({ messageId })),
            ),
        });
        const through = yield* carriedThrough(sourceId, messages, cut);
        const forked = yield* sessions.create(
          source.projectId,
          source.title,
          null,
          source.model,
          source.permissionMode,
          request.worktreePath ?? source.worktreePath,
        );
        // Made before the copy, so git answers for the folder outside the transaction; a copy that
        // fails takes the empty conversation away again.
        yield* copy(sourceId, forked.id, messages.slice(0, cut), through).pipe(
          Effect.tapError(() => sql`DELETE FROM sessions WHERE id = ${forked.id}`),
        );
        return forked;
      }),
  };
});

/** Forks a conversation into a new one; see `fork.ts`. */
export class SessionForks extends Context.Service<SessionForks, Effect.Success<typeof make>>()(
  "memory-agent/sessions/fork/SessionForks",
) {
  static readonly layer = Layer.effect(SessionForks, make);
}
