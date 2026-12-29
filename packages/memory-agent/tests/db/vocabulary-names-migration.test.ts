import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Exit, FileSystem, Layer, Path, Schema, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";
import { fingerprint, modelHandoffNamespace } from "../../src/agent/handoff-state.ts";
import { Database } from "../../src/db/database.ts";
import { migrations, vocabularyNamesMigration } from "../../src/db/migrations.ts";
import type { JsonValue } from "../../src/json.ts";
import { DeveloperDecisionExecution } from "../../src/kanban/developer-decision.ts";
import {
  DecisionKind,
  developerDecisionWorkflow,
} from "../../src/kanban/developer-decision-schema.ts";
import { WikiVocabularyEntry } from "../../src/wiki/contracts.ts";
import { GoalArtifact, PlanStep } from "../../src/workflow/contracts.ts";
import {
  OwnerWorkflowStorage,
  ownerWorkflowStorageLayer,
} from "../../src/workflow/owner-workflow-storage.ts";
import { sqlAll } from "../support/sql.ts";

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "vocabulary-names-" }), "owner.db");
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

const json = (value: JsonValue) => JSON.stringify(value);
const success = (value: JsonValue) => json({ _tag: "Success", value });

const request = { sessionId: "s", goalInstanceId: "g", cardId: "__goal__" };
const rejection = {
  rejections: 2,
  specSummary: "The outcomes hold.",
  extractedSignature: "",
  rejectionReason: "No check covers it.",
};
const goal = {
  version: 1,
  statement: "Ship the outcomes",
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  updatedAt: "old",
  status: "active",
};
const step = {
  id: "S1",
  title: "outcomes",
  description: "",
  dependsOn: [],
  acceptanceCriteria: [],
  ruleRefs: [],
};
const entryDetails = {
  meaning: "What a customer asked for.",
  forbiddenSynonyms: ["codeTerm"],
  provenance: { source: "user" as const, quote: "domainTerm" },
};
const executionSuccess = { type: "GoalExecutionSuccess", executionId: "done", runId: "r" };
const sent = (text: string) => ({ id: "m", role: "user", content: text });
const sentBefore = {
  ...sent(
    "<orchestrator>\nThe app's orchestrator sent this message, not the user.\n\nOutcomes open\n</orchestrator>",
  ),
  orchestrator: { type: "BoardAttention" },
};
const callTo = (name: string, args: string) => ({
  id: "c",
  role: "assistant",
  content: "",
  toolCalls: [{ id: "t", type: "function", function: { name, arguments: args } }],
});
/** A model's message that quotes an app message, with a call cut off in its arguments. */
const quoting = (name: string) => ({
  ...callTo(name, '{"terms": [cut'),
  content: sentBefore.content,
});
const saved = { meaning: "", source: "user", reference: "term" };
/** Arguments as the model wrote them, spaces included, and as the tool takes them now. */
const savedBefore = `{"terms" : [{"term" : "주문", ${json(saved).slice(1)}], "remove" : ["term"]}`;
const savedAfter = json({ entries: [{ koreanName: "주문", ...saved }], remove: ["term"] });

/** Rows as 0.11.4 stored them. Words in what people and models wrote are not names. */
const seed = `
  INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/tmp/p', 'p', 'old');
  INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');
  INSERT INTO workflow_goal_instances VALUES ('g', 's', 'old');
  INSERT INTO workflow_state_revisions
    (session_id, provenance, created_at, author_json, goal_json, plan_json)
  VALUES ('s', 'recorded', 'old', '${json({ type: "Orchestrator", runId: "r" })}', '${json({
    ...goal,
    outcomes: ["one"],
  })}', '${json({
    steps: [{ ...step, outcomes: ["O1"], status: "human_decision", humanDecision: "Which?" }],
  })}');
  INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status) VALUES
    ('waiting', 'HumanDecisionExecution', '${json({
      ...request,
      key: "spec_check_rejected:1",
    })}', 'suspended'),
    ('unreadable', 'HumanDecisionExecution', '${json({ sessionId: "s" })}', 'interrupted');
  INSERT INTO owner_workflow_executions
    (execution_id, workflow_name, payload_json, status, result_json)
  VALUES ('done', 'GoalExecution', '{}', 'completed', '${json({
    _tag: "Complete",
    exit: { _tag: "Success", value: { ...executionSuccess, outcome: "completed" } },
  })}');
  INSERT INTO owner_workflow_deferreds VALUES ('waiting', 'HumanDecision/Answer',
    'HumanDecisionExecution', '${success({ type: "SpecCheckRejected", choice: "revise" })}'),
    ('done', 'GoalExecution/Completion', 'GoalExecution', '${success({
      ...executionSuccess,
      outcome: "completed",
    })}');
  INSERT INTO owner_workflow_activities VALUES ('waiting', 'HumanDecision/ApplyAnswer', 0, 'true');
  INSERT INTO human_decision_facts VALUES ('waiting', 1, '${json({
    type: "SpecCheckRejected",
    check: "interface",
    ...rejection,
  })}', 0);
  INSERT INTO human_decision_closures VALUES ('unreadable', 'orchestrator_cancelled', 'old');
  INSERT INTO kanban_goal_schedules (goal_instance_id, merge_json, created_at, updated_at)
  VALUES ('g', '${json({ type: "AwaitingDecision", requestId: "waiting" })}', 0, 0);
  INSERT INTO kanban_goals (goal_instance_id, project_root, mode, goal_version, status, created_at,
    updated_at, planner_situation)
  VALUES ('g', '/tmp/p', 'worktree', 1, 'active', 0, 0, 'outcomes_open|outcome:O1');
  INSERT INTO kanban_card_attempts (goal_instance_id, card_id, attempt_no, goal_version,
    plan_version, outcome_json, created_at, updated_at)
  VALUES ('g', 'S1', 1, 1, 1, '${json({ type: "Stopped", cardStatus: "human_decision" })}', 0, 0);
  INSERT INTO queued_messages (id, session_id, seq, text, state, delivered_via, created_at, updated_at)
  VALUES ('q', 's', 1, 'next_turn', 'delivered', 'next_turn', 0, 0);
  INSERT INTO project_terms (project_id, term, meaning, source, reference, saved_at)
  VALUES ('p', 'codeTerm', '', 'user', '', 'old');
  INSERT INTO wiki_base_entries VALUES
    ('p', 'glossary_term', '주문', '${json({
      domainTerm: "주문",
      codeTerm: "Order",
      ...entryDetails,
    })}', 1),
    ('p', 'adr', 'codeTerm', '${json({ codeTerm: "not an entry" })}', 1);
  INSERT INTO wiki_overlay_entries VALUES ('p', 'g', 'glossary_term', '주문', NULL, 'old'),
    ('p', 'g', 'glossary_term', '발주', '${json({
      domainTerm: "발주",
      codeTerm: "Order",
      ...entryDetails,
    })}', 'old');
  INSERT INTO subagents (id, session_id, name, status, parent_run_id, last_task, created_at,
    updated_at)
  VALUES ('board', 's', 'outcome-O1-verify', 'completed', 'kanban:g', '', 0, 0),
    ('board-taken', 's', 'outcome-O2-verify', 'completed', 'kanban:g', '', 0, 0),
    ('user', 's', 'outcome-O3-verify', 'completed', 'run', '', 0, 0),
    ('user-taking', 's', 'expected-result-O2-verify', 'completed', 'run', '', 0, 0);
  INSERT INTO work_tasks (id, project_id, parent_run_id, parent_tool_call_id, agent_id, agent_name,
    status, title, request, created_at, updated_at)
  VALUES ('task', 'p', 'kanban:g', '', 'board-taken', 'outcome-O2-verify', 'completed', '', '', 0, 0);
  INSERT INTO run_tool_calls (thread_id, tool_call_id, run_id, name, arguments, started_at)
  VALUES ('s', 'cut', 'r', 'save_project_terms', '${savedBefore}', 0),
    ('s', 'other', 'r', 'run_command', '{"terms": []}', 0);
  INSERT INTO chat_threads (thread_id, updated_at) VALUES ('s', 0);
  INSERT INTO chat_thread_messages VALUES
    ('s', 0, '${json(callTo("save_project_terms", savedBefore))}'),
    ('s', 1, '${json(sentBefore).replaceAll("'", "''")}'),
    ('s', 2, '${json(quoting("save_project_terms")).replaceAll("'", "''")}');
  INSERT INTO chat_metadata VALUES ('${modelHandoffNamespace}', 's', '${json({
    type: "handoff",
    target: "t",
    through: 2,
    anchor: fingerprint(sentBefore),
  })}');
`;

describe("what 0.11.4 stored", () => {
  it.effect("has the vocabulary's names, and a decision a board waits for is found again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const before = migrations.indexOf(vocabularyNamesMigration);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.sync(() => {
              migrations.slice(0, before).forEach((sql) => sqlite.exec(sql));
              sqlite.exec(`PRAGMA user_version = ${before}`);
              sqlite.exec(seed);
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const scope = yield* Scope.make();
        const context = yield* Layer.build(
          ownerWorkflowStorageLayer.pipe(Layer.provideMerge(Database.layer(file))),
        ).pipe(Effect.provideService(Scope.Scope, scope));
        const storage = Context.get(context, OwnerWorkflowStorage);
        yield* Effect.gen(function* () {
          const [revision] = yield* sqlAll(
            `SELECT author_json, goal_json, plan_json -> '$.steps[0]' AS step
             FROM workflow_state_revisions`,
          );
          expect(revision?.author_json).toBe(json({ type: "Run", runId: "r" }));
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GoalArtifact))(
              revision?.goal_json,
            ),
          ).toMatchObject({ ...goal, expectedResults: [{ id: "O1", text: "one" }] });
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PlanStep))(revision?.step),
          ).toMatchObject({
            ...step,
            expectedResults: ["O1"],
            status: "developer_decision",
            developerDecision: "Which?",
          });

          const payload = { ...request, key: "spec_verification_rejected:1" };
          const requestId = yield* DeveloperDecisionExecution.executionId(payload);
          expect(
            yield* storage.admit({
              workflowName: developerDecisionWorkflow,
              executionId: requestId,
              payload,
            }),
          ).toMatchObject({ executionId: requestId, status: "suspended" });
          expect(
            yield* sqlAll("SELECT * FROM owner_workflow_deferreds ORDER BY deferred_name"),
          ).toEqual([
            {
              execution_id: requestId,
              deferred_name: "DeveloperDecision/Answer",
              workflow_name: developerDecisionWorkflow,
              exit_json: success({ type: "SpecVerificationRejected", choice: "revise" }),
            },
            {
              execution_id: "done",
              deferred_name: "GoalExecution/Completion",
              workflow_name: "GoalExecution",
              exit_json: success(executionSuccess),
            },
          ]);
          expect(
            yield* sqlAll(
              "SELECT result_json FROM owner_workflow_executions WHERE execution_id = 'done'",
            ),
          ).toEqual([
            {
              result_json: json({
                _tag: "Complete",
                exit: { _tag: "Success", value: executionSuccess },
              }),
            },
          ]);
          expect(
            yield* sqlAll("SELECT execution_id, activity_name FROM owner_workflow_activities"),
          ).toEqual([{ execution_id: requestId, activity_name: "DeveloperDecision/ApplyAnswer" }]);
          const [facts] = yield* sqlAll(
            "SELECT execution_id, kind_json FROM developer_decision_facts",
          );
          expect(facts?.execution_id).toBe(requestId);
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DecisionKind))(
              facts?.kind_json,
            ),
          ).toEqual(
            DecisionKind.cases.SpecVerificationRejected.make({
              verification: "interface",
              ...rejection,
            }),
          );
          expect(
            yield* sqlAll("SELECT execution_id, reason FROM developer_decision_closures"),
          ).toEqual([{ execution_id: "unreadable", reason: "planner_cancelled" }]);
          expect(yield* sqlAll("SELECT merge_json FROM kanban_goal_schedules")).toEqual([
            { merge_json: json({ type: "AwaitingDecision", requestId }) },
          ]);

          expect(yield* sqlAll("SELECT planner_situation FROM kanban_goals")).toEqual([
            { planner_situation: "expected_results_open|expected_result:O1" },
          ]);
          expect(yield* sqlAll("SELECT result_json FROM kanban_card_attempts")).toEqual([
            { result_json: json({ type: "Stopped", cardStatus: "developer_decision" }) },
          ]);
          expect(yield* sqlAll("SELECT text, delivered_via FROM queued_messages")).toEqual([
            { text: "next_turn", delivered_via: "next_run" },
          ]);
          expect(
            yield* sqlAll("SELECT korean_name FROM vocabulary_entries_without_english_name"),
          ).toEqual([{ korean_name: "codeTerm" }]);
          // Two entries are compared as their text, so one reads as the wiki would write it.
          const english = { englishName: "Order", ...entryDetails };
          const entryText = Schema.encodeEffect(Schema.fromJsonString(WikiVocabularyEntry));
          const baseEntry = yield* entryText({ koreanName: "주문", ...english });
          const overlayEntry = yield* entryText({ koreanName: "발주", ...english });
          expect(
            yield* sqlAll("SELECT kind, entry_key, entry FROM wiki_base_entries ORDER BY kind"),
          ).toEqual([
            { kind: "adr", entry_key: "codeTerm", entry: json({ codeTerm: "not an entry" }) },
            { kind: "vocabulary_entry", entry_key: "주문", entry: baseEntry },
          ]);
          expect(
            yield* sqlAll("SELECT kind, entry FROM wiki_overlay_entries ORDER BY entry_key"),
          ).toEqual([
            { kind: "vocabulary_entry", entry: overlayEntry },
            { kind: "vocabulary_entry", entry: null },
          ]);
          expect(yield* sqlAll("SELECT id, name FROM subagents ORDER BY id")).toEqual([
            { id: "board", name: "expected-result-O1-verify" },
            { id: "board-taken", name: "expected-result-O2-verify-board-taken" },
            { id: "user", name: "outcome-O3-verify" },
            { id: "user-taking", name: "expected-result-O2-verify" },
          ]);
          expect(yield* sqlAll("SELECT agent_name FROM work_tasks")).toEqual([
            { agent_name: "expected-result-O2-verify-board-taken" },
          ]);
          expect(
            yield* sqlAll("SELECT name, arguments FROM run_tool_calls ORDER BY tool_call_id"),
          ).toEqual([
            { name: "save_vocabulary", arguments: savedAfter },
            { name: "run_command", arguments: '{"terms": []}' },
          ]);

          const message = {
            ...sent(
              "<app_message>\nThe app sent this message, not the user.\n\nOutcomes open\n</app_message>",
            ),
            appNote: { type: "BoardAttention" },
          };
          expect(yield* sqlAll("SELECT message FROM chat_thread_messages ORDER BY rowid")).toEqual([
            { message: json(callTo("save_vocabulary", savedAfter)) },
            { message: json(message) },
            { message: json(quoting("save_vocabulary")) },
          ]);
          expect(yield* sqlAll("SELECT value ->> '$.anchor' AS anchor FROM chat_metadata")).toEqual(
            [{ anchor: fingerprint(message) }],
          );

          // Revisions are immutable again once the step is done.
          expect(
            Exit.isFailure(
              yield* Effect.exit(sqlAll("UPDATE workflow_state_revisions SET author_json = '{}'")),
            ),
          ).toBe(true);
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient)),
        );
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );
});
