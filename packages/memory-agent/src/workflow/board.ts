import { Context, Effect, Function as EffectFunction, Layer, Result, Schema } from "effect";
import { Database } from "../db/database.ts";
import { UserChange, UserChangeRequestStatus, type UserChangeRequest } from "./board-edit.ts";
import { BoardAuthor } from "./card.ts";
import {
  decodeWorkflowState,
  PlanStep,
  type PlanArtifact,
  type WorkflowState,
} from "./workflow.ts";

/** A card with the author of the latest revision that changed it, when one is recorded. */
export interface BoardCard {
  readonly card: PlanStep;
  readonly lastChange: { readonly author: BoardAuthor | null; readonly at: string } | null;
}

/** One saved revision that changed cards, newest first in the view. */
export interface BoardRevision {
  readonly revisionId: number;
  readonly at: string;
  /** Null for revisions saved before authors were recorded, or by phase and lifecycle saves. */
  readonly author: BoardAuthor | null;
  readonly detail: string;
  readonly cardIds: readonly string[];
}

/** `GET /api/sessions/:session/board`: the Plan as a board and how it got there. */
export interface BoardView {
  readonly plan: Pick<PlanArtifact, "version" | "status" | "summary"> | null;
  readonly cards: readonly BoardCard[];
  readonly history: readonly BoardRevision[];
  readonly pendingChanges: readonly UserChangeRequest[];
}

/** Revisions read to attribute cards; one more is the baseline of the oldest. */
const revisionWindow = 200;
const historyLimit = 30;

const RevisionRow = Schema.Struct({
  id: Schema.Int,
  state_json: Schema.String,
  author_json: Schema.NullOr(Schema.fromJsonString(BoardAuthor)),
  created_at: Schema.String,
});
const ChangeRequestRow = Schema.Struct({
  id: Schema.Int,
  card_id: Schema.String,
  plan_version: Schema.Int,
  change_json: Schema.fromJsonString(UserChange),
  status: UserChangeRequestStatus,
  reason: Schema.NullOr(Schema.String),
  created_at: Schema.String,
});
// Synchronous codecs at the native SQLite boundary; rows were written by this owner.
const decodeRevisions = EffectFunction.flow(
  Schema.decodeUnknownResult(Schema.Array(RevisionRow)),
  Result.getOrThrow,
);
const decodeChangeRequests = EffectFunction.flow(
  Schema.decodeUnknownResult(Schema.Array(ChangeRequestRow)),
  Result.getOrThrow,
);

const encodeCard = EffectFunction.flow(
  Schema.encodeResult(Schema.fromJsonString(PlanStep)),
  Result.getOrThrow,
);

/** Each card's encoded form, compared between consecutive revisions. */
const cardsOf = (state: WorkflowState) =>
  new Map((state.plan?.steps ?? []).map((step) => [step.id, encodeCard(step)]));

/** Read side of the board: cards, their authors and the changes waiting for the orchestrator. */
export class Boards extends Context.Service<
  Boards,
  { readonly view: (sessionId: string) => Effect.Effect<BoardView> }
>()("memory-agent/workflow/board/Boards") {
  static readonly layer = Layer.effect(
    Boards,
    Effect.gen(function* () {
      const { sqlite } = yield* Database;
      const current = sqlite.prepare(
        "SELECT state_json FROM session_workflows WHERE session_id = ?",
      );
      const revisions = sqlite.prepare(`
        SELECT id, state_json, author_json, created_at FROM workflow_state_revisions
        WHERE session_id = ? ORDER BY id DESC LIMIT ?
      `);
      const pending = sqlite.prepare(`
        SELECT id, card_id, plan_version, change_json, status, reason, created_at
        FROM board_change_requests WHERE session_id = ? AND status = 'pending' ORDER BY id
      `);

      return Boards.of({
        view: (sessionId) =>
          Effect.sync((): BoardView => {
            const row = current.get(sessionId);
            const plan =
              row === undefined ? null : decodeWorkflowState(String(row.state_json)).plan;
            const window = decodeRevisions(
              revisions.all(sessionId, revisionWindow + 1),
            ).toReversed();
            // The oldest row is only the baseline when the window is full.
            const full = window.length > revisionWindow;
            const baseline = full ? window[0] : undefined;
            const changes = full ? window.slice(1) : window;
            let previous =
              baseline === undefined
                ? new Map<string, string>()
                : cardsOf(decodeWorkflowState(baseline.state_json));
            const lastChange = new Map<string, BoardCard["lastChange"]>();
            const history: BoardRevision[] = [];
            for (const revision of changes) {
              const state = decodeWorkflowState(revision.state_json);
              const next = cardsOf(state);
              const cardIds = [
                ...[...next].filter(([id, json]) => previous.get(id) !== json).map(([id]) => id),
                ...[...previous.keys()].filter((id) => !next.has(id)),
              ];
              previous = next;
              if (cardIds.length === 0) continue;
              for (const id of cardIds)
                lastChange.set(id, { author: revision.author_json, at: revision.created_at });
              history.push({
                revisionId: revision.id,
                at: revision.created_at,
                author: revision.author_json,
                detail: state.ledger.at(-1)?.detail ?? "",
                cardIds,
              });
            }
            return {
              plan:
                plan === null
                  ? null
                  : { version: plan.version, status: plan.status, summary: plan.summary },
              cards: (plan?.steps ?? []).map((card) => ({
                card,
                lastChange: lastChange.get(card.id) ?? null,
              })),
              history: history.toReversed().slice(0, historyLimit),
              pendingChanges: decodeChangeRequests(pending.all(sessionId)).map((request) => ({
                id: request.id,
                cardId: request.card_id,
                planVersion: request.plan_version,
                change: request.change_json,
                status: request.status,
                reason: request.reason,
                createdAt: request.created_at,
              })),
            };
          }),
      });
    }),
  );
}
