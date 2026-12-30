import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Exit, FileSystem, Layer, Path, Schema, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { SqlClient } from "effect/sql";
import { Activity, DurableDeferred, WorkflowEngine } from "effect/workflow";
import { describe, expect } from "vite-plus/test";
import { fingerprint, modelHandoffNamespace } from "../../src/agent/model-handoff-state.ts";
import { Database } from "../../src/db/database.ts";
import { migrations, vocabularyNamesMigration } from "../../src/db/migrations.ts";
import { SubagentApprovalRequestExecution } from "../../src/approvals/subagent-requests.ts";
import type { JsonValue } from "../../src/json.ts";
import { boardRunId } from "../../src/goal-board/board-run.ts";
import { GoalChange } from "../../src/goal-board/contracts.ts";
import { DeveloperDecisionExecution } from "../../src/goal-board/developer-decision.ts";
import {
  DecisionKind,
  developerDecisionWorkflow,
} from "../../src/goal-board/developer-decision-schema.ts";
import { BoardStorageFailed } from "../../src/goal-board/goal-task-attempts.ts";
import {
  GoalTaskAttemptExecution,
  goalTaskQueueName,
} from "../../src/goal-board/goal-task-queue.ts";
import { WikiVocabularyEntry } from "../../src/wiki/contracts.ts";
import { ExpectedResultStatus, GoalArtifact, GoalTask } from "../../src/goals/contracts.ts";
import {
  expectedResultStandings,
  ExpectedResultVerdicts,
} from "../../src/goals/expected-result-verdicts.ts";
import { DomainQuestions } from "../../src/questions/questions.ts";
import {
  DurableWorkflowStorage,
  durableWorkflowStorageLayer,
} from "../../src/durable-workflows/storage.ts";
import { sqlAll } from "../support/sql.ts";

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "vocabulary-names-" }), "owner.db");
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

const json = (value: JsonValue) => JSON.stringify(value);
const success = (value: JsonValue) => json({ _tag: "Success", value });

const request = { sessionId: "s", goalInstanceId: "g" };
const reviewFacts = {
  targetBranch: "main",
  protectedBranch: false,
  prAvailable: true,
  domainChanges: 1,
  adrChanges: 0,
  unansweredDefaults: 0,
  assumptions: 1,
};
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
};
const question = {
  questionId: "Q1",
  recipientRole: "PM",
  origin: "new_spec",
  question: "When does delivery start?",
  context: "After payment",
  choices: [{ id: "now", label: "Now", experience: "No wait", buildCost: "Low" }],
  defaultChoiceId: "now",
  defaultRationale: "No wait",
  affectedRuleIds: ["delivery"],
};
const oldQuestion = { ...question, affectedCardIds: ["S1"] };
const currentQuestion = { ...question, affectedGoalTaskIds: ["S1"] };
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
  orchestrator: { next: "board", ended: { background: 0, subagent: 0 } },
  toldNotifications: ["n"],
};
const callTo = (name: string, args: string) => ({
  id: "c",
  role: "assistant",
  content: "",
  toolCalls: [{ id: "t", type: "function", function: { name, arguments: args } }],
});
/** A model's message that quotes a model notice, with a call cut off in its arguments. */
const quoting = (name: string) => ({
  ...callTo(name, '{"terms": [cut'),
  content: sentBefore.content,
});
const saved = { meaning: "", source: "user", reference: "term" };
/** Arguments as the model wrote them, spaces included, and as the tool takes them now. */
const savedBefore = `{"terms" : [{"term" : "주문", ${json(saved).slice(1)}], "remove" : ["term"]}`;
const savedAfter = json({ entries: [{ koreanName: "주문", ...saved }], remove: ["term"] });
/** The other calls whose arguments changed names, as 0.11.4 took them and as the tools do now. */
const calls: ReadonlyArray<{
  readonly before: readonly [tool: string, args: JsonValue];
  readonly after: readonly [tool: string, args: JsonValue];
}> = [
  {
    before: ["resolve_plan_graph", { cards: [] }],
    after: ["read_plan_code_dependency_analysis", { goalTasks: [] }],
  },
  {
    before: ["read_pre_release_briefing", { conversation: "s" }],
    after: ["read_goal_merge_briefing", { conversation: "s" }],
  },
  {
    before: ["update_goal", { statement: "outcomes", outcomes: [{ id: "O1", text: "step" }] }],
    after: ["write_goal", { statement: "outcomes", expectedResults: [{ id: "O1", text: "step" }] }],
  },
  {
    before: [
      "edit_goal",
      { edits: [{ action: "edit_outcome", outcomeId: "O1", text: "outcome" }] },
    ],
    after: [
      "edit_goal",
      { edits: [{ action: "edit_expected_result", expectedResultId: "O1", text: "outcome" }] },
    ],
  },
  {
    before: ["update_plan", { steps: [{ id: "S1", outcomes: ["O1"], humanDecision: "steps" }] }],
    after: [
      "write_plan",
      { goalTasks: [{ id: "S1", expectedResults: ["O1"], developerDecision: "steps" }] },
    ],
  },
  {
    before: [
      "edit_plan",
      {
        edits: [
          { action: "add", step: { id: "S2" } },
          { action: "patch_items", stepId: "S1", list: "outcomes", add: ["outcomes"] },
        ],
      },
    ],
    after: [
      "edit_plan",
      {
        edits: [
          { action: "add", goalTask: { id: "S2" } },
          { action: "patch_items", goalTaskId: "S1", list: "expectedResults", add: ["outcomes"] },
        ],
      },
    ],
  },
  {
    before: [
      "edit_kanban_board",
      { edit: { action: "move", from: "human_decision", to: "ready" } },
    ],
    after: [
      "edit_goal_board",
      { edit: { action: "move", from: "developer_decision", to: "ready" } },
    ],
  },
  {
    before: ["edit_kanban_board", { edit: { action: "recheck" } }],
    after: ["edit_goal_board", { edit: { action: "reverify" } }],
  },
  { before: ["web_fetch", { url: "task" }], after: ["read_web_page", { url: "task" }] },
  { before: ["run_subagent", { task: "task" }], after: ["run_subagent", { request: "task" }] },
  {
    before: ["get_subagent_reports", { taskId: "taskId" }],
    after: ["read_subagent_reports", { delegationId: "taskId" }],
  },
  {
    before: ["yield_card", { reason: { type: "TooLarge", report: "yield_card" } }],
    after: ["request_goal_task_decision", { reason: { type: "TooLarge", report: "yield_card" } }],
  },
  {
    before: ["edit_goal_questions", { edit: { action: "add", question: oldQuestion } }],
    after: ["edit_domain_questions", { edit: { action: "add", question: currentQuestion } }],
  },
  {
    before: [
      "edit_goal_questions",
      { edit: { action: "record_assumption", summary: "card", cardId: "S1" } },
    ],
    after: [
      "edit_domain_questions",
      { edit: { action: "record_agent_assumption", summary: "card", goalTaskId: "S1" } },
    ],
  },
  {
    before: [
      "edit_wiki_overlay",
      { edit: { action: "put", kind: "glossary_term", term: { domainTerm: "", codeTerm: "put" } } },
    ],
    after: [
      "edit_wiki_overlay",
      {
        edit: {
          action: "save",
          kind: "vocabulary_entry",
          entry: { koreanName: "", englishName: "put" },
        },
      },
    ],
  },
];
const calling = (when: "before" | "after") => ({
  ...callTo("", ""),
  toolCalls: calls.map(({ [when]: [name, args] }) => ({
    id: "t",
    type: "function",
    function: { name, arguments: json(args) },
  })),
});

/** A Goal task attempt as the board makes it now, and as 0.11.4 stored it. */
const attemptOf = { sessionId: "s", goalInstanceId: "e7f9af2d-5c21-48d6-9385-e6b43d117e4e" };
const attemptVersions = { attemptNo: 1, goalVersion: 1, planVersion: 1, notes: [] };
const attempt = { ...attemptOf, goalTaskId: "C1-status-mapping", ...attemptVersions };
const attemptBefore = { ...attemptOf, cardId: attempt.goalTaskId, ...attemptVersions };
/** The ids 0.11.4 gave it and its queue item. */
const attemptIds = {
  execution: "ce7927758745bf71192e14d056012b65",
  item: "007e87e76b7119d823fc7bf3fa1ede25",
};
const attemptToken = DurableDeferred.TokenParsed.make({
  workflowName: "KanbanCardAttempt",
  executionId: attemptIds.execution,
  deferredName: `DurableQueue/KanbanCard/${attemptIds.item}`,
}).asToken;
const verifierRun = "kanban:g:outcome:O2:verify:x";
/** What a Goal task's agent asked in a run, stored with its fields in the schema's order. */
const approval = (
  runId: string,
  name: string,
): typeof SubagentApprovalRequestExecution.payloadSchema.Encoded => ({
  approvalId: "a",
  sessionId: "s",
  runId,
  requester: { type: "subagent", subagentId: "worker", name },
  toolName: "run_command",
  argumentsJson: "{}",
  reason: "",
  askedBy: "every_call",
  createdAt: 0,
  timeoutMs: 1,
});
const storageFailure = {
  _tag: "KanbanStorageFailed",
  operation: "card",
  reason: { type: "Missing" },
};
/** Run ids of Goal tasks named outcome beside the one of a run that verifies an expected result. */
const runIds = [
  { before: "kanban:g:outcome:1", after: boardRunId("g", "outcome", 1) },
  { before: "kanban:g:outcome:verify:x", after: boardRunId("g", "outcome", "verify", "x") },
  { before: "kanban:g:C1:outcome:1", after: boardRunId("g", "C1", "outcome", 1) },
  { before: "run:outcome:O2:verify:x", after: "run:outcome:O2:verify:x" },
];

const baseRows = `
  INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/tmp/p', 'p', 'old');
  INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');
  INSERT INTO workflow_goal_instances VALUES ('g', 's', 'old');
`;

const migratedDatabase = (rows: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const file = yield* tempFile;
      const before = migrations.indexOf(vocabularyNamesMigration);
      yield* Effect.acquireUseRelease(
        Effect.sync(() => new DatabaseSync(file)),
        (sqlite) =>
          Effect.sync(() => {
            migrations.slice(0, before).forEach((sql) => sqlite.exec(sql));
            sqlite.exec(`PRAGMA user_version = ${before}`);
            sqlite.exec(baseRows);
            sqlite.exec(rows);
          }),
        (sqlite) => Effect.sync(() => sqlite.close()),
      );
      return Database.layer(file);
    }),
  );

/** Rows as 0.11.4 stored them. Words in what people and models wrote are not names. */
const seed = `
  INSERT INTO workflow_state_revisions
    (session_id, provenance, created_at, author_json, goal_json, plan_json)
  VALUES ('s', 'recorded', 'old', '${json({ type: "Orchestrator", runId: "kanban-merge:g" })}', '${json(
    {
      ...goal,
      outcomes: ["one"],
    },
  )}', '${json({
    steps: [
      {
        ...step,
        ruleRefs: ["workflow.plan.testing@1", "project.release-check@1"],
        outcomes: ["O1"],
        status: "human_decision",
        humanDecision: "Which?",
        hold: { by: { type: "User" }, at: "old" },
      },
    ],
  })}');
  INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status) VALUES
    ('waiting', 'HumanDecisionExecution', '${json({
      ...request,
      cardId: "__goal__",
      key: "spec_check_rejected:1",
    })}', 'suspended'),
    ('review', 'HumanDecisionExecution', '${json({
      ...request,
      cardId: "@goal",
      key: "pre_release_review:abc:2",
    })}', 'suspended'),
    ('unreadable', 'HumanDecisionExecution', '${json({ sessionId: "s" })}', 'interrupted'),
    ('stopped', 'HumanDecisionExecution', '${json({ sessionId: "s" })}', 'interrupted'),
    ('${attemptIds.execution}', 'KanbanCardAttempt', '${json(attemptBefore)}', 'suspended'),
    ('approval', 'RelayedApprovalExecution',
      '${json(approval("kanban:g:S1:1", "card-S1-g1"))}', 'suspended');
  INSERT INTO owner_workflow_clocks
  VALUES ('approval', 'c', 'RelayedApprovalExecution', 'd', 1, 'scheduled');
  INSERT INTO persisted_queue_items (queue_name, id, element_json, state, visible_at, created_at,
    updated_at)
  VALUES ('DurableQueue/KanbanCard', '${attemptIds.item}',
    '${json({ token: attemptToken, payload: attemptBefore })}', 'pending', 0, 0, 0);
  INSERT INTO owner_workflow_executions
    (execution_id, workflow_name, payload_json, status, result_json)
  VALUES ('done', 'GoalExecution', '{}', 'completed', '${json({
    _tag: "Complete",
    exit: { _tag: "Success", value: { ...executionSuccess, outcome: "completed" } },
  })}'),
    ('failed', 'KanbanCardAttempt', '{}', 'completed', '${json({
      _tag: "Complete",
      exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: storageFailure }] },
    })}');
  INSERT INTO owner_workflow_deferreds VALUES ('waiting', 'HumanDecision/Answer',
    'HumanDecisionExecution', '${success({ type: "SpecCheckRejected", choice: "revise" })}'),
    ('review', 'HumanDecision/Answer', 'HumanDecisionExecution',
      '${success({ type: "PreReleaseReview", choice: "rework" })}'),
    ('done', 'GoalExecution/Completion', 'GoalExecution', '${success({
      ...executionSuccess,
      outcome: "completed",
    })}');
  INSERT INTO owner_workflow_activities VALUES ('waiting', 'HumanDecision/ApplyAnswer', 0, 'true');
  INSERT INTO human_decision_facts VALUES ('waiting', 1, '${json({
    type: "SpecCheckRejected",
    check: "behavioral_spec",
    ...rejection,
  })}', 0);
  INSERT INTO human_decision_facts VALUES ('review', 1, '${json({
    type: "PreReleaseReview",
    ...reviewFacts,
    glossaryChanges: 3,
  })}', 0);
  INSERT INTO human_decision_closures VALUES ('stopped', 'card_stopped', 'old'),
    ('unreadable', 'orchestrator_cancelled', 'old');
  INSERT INTO goal_assumptions VALUES ('p', 'g', 'A1', 'card', '', 'S1', 'card_agent', 'old');
  INSERT INTO kanban_goal_schedules (goal_instance_id, merge_json, created_at, updated_at)
  VALUES ('g', '${json({ type: "AwaitingDecision", requestId: "waiting" })}', 0, 0);
  INSERT INTO kanban_goals (goal_instance_id, project_root, mode, goal_version, status, created_at,
    updated_at, planner_situation, hold_json)
  VALUES ('g', '/tmp/p', 'worktree', 1, 'active', 0, 0, 'outcomes_open|card_yielded|goal_unverified|checks_unjudged|question_answered|outcome:O1',
    '${json({ _tag: "GoalChanged", fromVersion: 1, toVersion: 2, cards: ["S1"] })}');
  INSERT INTO kanban_card_attempts (goal_instance_id, card_id, attempt_no, goal_version,
    plan_version, outcome_json, created_at, updated_at)
  VALUES ('g', 'S1', 1, 1, 1, '${json({ type: "Stopped", cardStatus: "human_decision" })}', 0, 0),
    ('g', 'S1', 2, 1, 1, '${json({ type: "Yielded", reason: { type: "TooLarge" } })}', 0, 0);
  INSERT INTO kanban_card_attempts (goal_instance_id, card_id, attempt_no, goal_version,
    plan_version, queue_item_id, created_at, updated_at)
  VALUES ('${attempt.goalInstanceId}', '${attempt.goalTaskId}', 1, 1, 1, '${attemptIds.item}', 0, 0);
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
    ('user-taking', 's', 'expected-result-O2-verify', 'completed', 'run', '', 0, 0),
    ('user-worker', 's', 'card-S2-g1', 'completed', 'run', '', 0, 0),
    ('verifier', 's', 'card-S1-verify-2', 'completed', 'kanban:g', '', 0, 0),
    ('worker', 's', 'card-S1-g1', 'completed', 'kanban:g', '', 0, 0);
  INSERT INTO work_tasks (id, project_id, parent_run_id, parent_tool_call_id, agent_id, agent_name,
    status, title, request, created_at, updated_at)
  VALUES ('task', 'p', '${verifierRun}', '${verifierRun}', 'board-taken', 'outcome-O2-verify',
    'completed', '', '', 0, 0);
  INSERT INTO agent_invocations (id, task_id, parent_run_id, parent_tool_call_id, kind, status,
    message, idempotency_key, created_at)
  VALUES ('i', 'task', '${verifierRun}', '${verifierRun}', 'start', 'completed', '',
    '${verifierRun}:${verifierRun}', 0);
  INSERT INTO orchestrator_notifications (id, session_id, sender, delivery, payload, state, created_at)
  VALUES ('n', 's', 'task', 'wake', '${json({
    type: "TaskStatus",
    taskId: "task",
    parentRunId: verifierRun,
  })}', 'waiting', 'old');
  INSERT INTO nodes (id, project_id, session_id, kind, text, detail, created_at)
  VALUES ('allowed', 'p', 's', 'tool_result', 'permission', '${json({
    permission: { decision: "allow", decidedBy: "classifier", reason: "permission" },
  })}', 'old');
  INSERT INTO run_tool_calls (thread_id, tool_call_id, run_id, name, arguments, started_at)
  VALUES ('s', 'cut', 'r', 'save_project_terms', '${savedBefore}', 0),
    ('s', 'other', 'r', 'run_command', '{"terms": []}', 0);
  INSERT INTO workflow_execution_subjects (execution_id, session_id, run_id)
  VALUES ${runIds.map(({ before }, index) => `('subject-${index}', 's', '${before}')`).join(", ")};
  INSERT INTO chat_threads (thread_id, updated_at) VALUES ('s', 0);
  INSERT INTO chat_thread_messages VALUES
    ('s', 0, '${json(callTo("save_project_terms", savedBefore))}'),
    ('s', 1, '${json(sentBefore).replaceAll("'", "''")}'),
    ('s', 2, '${json(quoting("save_project_terms")).replaceAll("'", "''")}'),
    ('s', 3, '${json(calling("before"))}');
  INSERT INTO chat_metadata VALUES ('${modelHandoffNamespace}', 's', '${json({
    type: "handoff",
    target: "t",
    through: 2,
    anchor: fingerprint(sentBefore),
  })}');
`;

describe("what 0.11.4 stored", () => {
  const answer = { choiceId: "now", resolution: "applied_pre_merge", answeredAt: "old" };
  const work = { ...step, ruleRefs: ["workflow.plan.testing@1", "project.release-check@1"] };
  const database = migratedDatabase(`
      INSERT INTO goal_questions VALUES ('p', 'g', 'Q1', 1, 'PM', 'new_spec',
        '${json(oldQuestion)}', '${json({ ...answer, reconciledCardIds: ["S2"] })}', 'old');
      INSERT INTO workflow_state_revisions (session_id, provenance, created_at, plan_json)
      VALUES ('s', 'recorded', 'old', '${json({
        steps: [{ ...work, outcomes: ["O1"], status: "done" }],
      })}');
      INSERT INTO workflow_outcome_verdicts
        (goal_instance_id, outcome_id, outcome_text, met, summary, evidence_json, cards_json, at)
      VALUES ('g', 'O1', 'one', 1, 'verified', '[]', '${json([work])}', 'old');
  `);
  const readers = Layer.merge(DomainQuestions.layer, ExpectedResultVerdicts.layer).pipe(
    Layer.provideMerge(database),
  );
  it.layer(readers)((it) => {
    it.effect("keeps a domain question and the Goal tasks reconciled by its answer", () =>
      Effect.gen(function* () {
        const questions = yield* DomainQuestions;
        expect(yield* questions.listQuestions("p", "g")).toEqual([
          { ...currentQuestion, number: 1, answer: { ...answer, reconciledGoalTaskIds: ["S2"] } },
        ]);
      }),
    );
    it.effect("keeps a passing expected result when the Plan's built-in rule names change", () =>
      Effect.gen(function* () {
        const verdicts = yield* ExpectedResultVerdicts;
        const [revision] = yield* sqlAll(
          "SELECT plan_json -> '$.goalTasks[0]' AS task FROM goal_state_revisions",
        );
        const task = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GoalTask))(
          revision?.task,
        );
        const [standing] = expectedResultStandings({
          expectedResults: [{ id: "O1", text: "one" }],
          goalTasks: [task],
          latest: yield* verdicts.latest("g"),
        });
        expect(standing.status).toEqual(
          ExpectedResultStatus.cases.Met.make({ summary: "verified" }),
        );
      }),
    );
  });

  it.effect("has the vocabulary's names, and a decision a board waits for is found again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const context = yield* Layer.build(
          durableWorkflowStorageLayer.pipe(Layer.provideMerge(migratedDatabase(seed))),
        ).pipe(Effect.provideService(Scope.Scope, scope));
        const storage = Context.get(context, DurableWorkflowStorage);
        yield* Effect.gen(function* () {
          const [revision] = yield* sqlAll(
            `SELECT author_json, goal_json, plan_json -> '$.goalTasks[0]' AS goalTask
             FROM goal_state_revisions`,
          );
          expect(revision?.author_json).toBe(json({ type: "Run", runId: "board-merge:g" }));
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GoalArtifact))(
              revision?.goal_json,
            ),
          ).toMatchObject({ ...goal, expectedResults: [{ id: "O1", text: "one" }] });
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GoalTask))(revision?.goalTask),
          ).toMatchObject({
            ...step,
            ruleRefs: ["built-in.plan.testing@1", "project.release-check@1"],
            expectedResults: ["O1"],
            status: "developer_decision",
            developerDecision: "Which?",
            suspended: { at: "old" },
          });

          const payload = {
            ...request,
            goalTaskId: "__goal__",
            key: "spec_verification_rejected:1",
          };
          const requestId = yield* DeveloperDecisionExecution.executionId(payload);
          expect(
            yield* storage.admit({
              workflowName: developerDecisionWorkflow,
              executionId: requestId,
              payload,
            }),
          ).toMatchObject({ executionId: requestId, status: "suspended" });
          const reviewId = yield* DeveloperDecisionExecution.executionId({
            ...request,
            goalTaskId: "@goal",
            key: "goal_merge_review:abc:2",
          });
          expect(
            yield* sqlAll(
              "SELECT * FROM durable_workflow_deferreds ORDER BY deferred_name, exit_json",
            ),
          ).toEqual([
            {
              execution_id: reviewId,
              deferred_name: "DeveloperDecision/Answer",
              workflow_name: developerDecisionWorkflow,
              exit_json: success({ type: "GoalMergeReview", choice: "rework" }),
            },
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
          const [failed] = yield* sqlAll(
            `SELECT result_json -> '$.exit.cause[0].error' AS error FROM durable_workflow_executions
             WHERE execution_id = 'failed'`,
          );
          yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BoardStorageFailed))(
            failed?.error,
          );
          expect(
            yield* sqlAll(
              "SELECT result_json FROM durable_workflow_executions WHERE execution_id = 'done'",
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
            yield* sqlAll("SELECT execution_id, activity_name FROM durable_workflow_activities"),
          ).toEqual([{ execution_id: requestId, activity_name: "DeveloperDecision/ApplyAnswer" }]);
          const [review, facts] = yield* sqlAll(
            "SELECT execution_id, kind_json FROM developer_decision_facts ORDER BY kind_json ->> '$.type'",
          );
          expect(review?.execution_id).toBe(reviewId);
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DecisionKind))(
              review?.kind_json,
            ),
          ).toEqual(
            DecisionKind.cases.GoalMergeReview.make({ ...reviewFacts, vocabularyChanges: 3 }),
          );
          expect(facts?.execution_id).toBe(requestId);
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DecisionKind))(
              facts?.kind_json,
            ),
          ).toEqual(
            DecisionKind.cases.SpecVerificationRejected.make({
              verification: "behavioral_test",
              ...rejection,
            }),
          );
          expect(
            yield* sqlAll(
              "SELECT execution_id, reason FROM developer_decision_closures ORDER BY execution_id",
            ),
          ).toEqual([
            { execution_id: "stopped", reason: "goal_task_stopped" },
            { execution_id: "unreadable", reason: "planner_cancelled" },
          ]);
          expect(
            yield* sqlAll("SELECT summary, goal_task_id, recorded_by FROM agent_assumptions"),
          ).toEqual([{ summary: "card", goal_task_id: "S1", recorded_by: "goal_task_agent" }]);
          expect(yield* sqlAll("SELECT merge_json FROM goal_merge_settings")).toEqual([
            { merge_json: json({ type: "AwaitingDecision", requestId }) },
          ]);

          // An attempt at work goes on: the board finds it, and the queue's answer reaches it.
          const executionId = yield* GoalTaskAttemptExecution.executionId(attempt);
          expect(
            yield* storage.admit({
              workflowName: GoalTaskAttemptExecution._tag,
              executionId,
              payload: attempt,
            }),
          ).toMatchObject({ executionId, status: "suspended" });
          const queueItemId = yield* Activity.idempotencyKey(
            `${goalTaskQueueName}/${attempt.goalInstanceId}:${attempt.goalTaskId}:1`,
          ).pipe(
            Effect.provideService(
              WorkflowEngine.WorkflowInstance,
              WorkflowEngine.WorkflowInstance.initial(GoalTaskAttemptExecution, executionId),
            ),
          );
          const [item] = yield* sqlAll(
            `SELECT id, queue_name, element_json ->> '$.token' AS token,
               element_json -> '$.payload' AS payload FROM persisted_queue_items`,
          );
          expect(item).toMatchObject({
            id: queueItemId,
            queue_name: goalTaskQueueName,
            payload: json(attempt),
          });
          expect(
            yield* Schema.decodeUnknownEffect(DurableDeferred.TokenParsed.FromString)(item?.token),
          ).toMatchObject({
            workflowName: GoalTaskAttemptExecution._tag,
            executionId,
            deferredName: `${goalTaskQueueName}/${queueItemId}`,
          });

          const [board] = yield* sqlAll(
            "SELECT planner_situation, goal_change_json FROM goal_boards",
          );
          expect(board?.planner_situation).toBe(
            "expected_results_open|goal_task_decision_requested|goal_verification_failed|unverified|goal_task_reconciliation|expected_result:O1",
          );
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GoalChange))(
              board?.goal_change_json,
            ),
          ).toEqual(GoalChange.make({ fromVersion: 1, toVersion: 2, goalTasks: ["S1"] }));
          expect(
            yield* sqlAll(
              `SELECT result_json, queue_item_id FROM goal_task_attempts
               ORDER BY goal_task_id, attempt_no`,
            ),
          ).toEqual([
            { result_json: null, queue_item_id: queueItemId },
            {
              result_json: json({ type: "Stopped", goalTaskStatus: "developer_decision" }),
              queue_item_id: null,
            },
            {
              result_json: json({ type: "DecisionRequested", reason: { type: "TooLarge" } }),
              queue_item_id: null,
            },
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
            { id: "user-worker", name: "card-S2-g1" },
            { id: "verifier", name: "goal-task-S1-verify-2" },
            { id: "worker", name: "goal-task-S1-g1" },
          ]);
          expect(yield* sqlAll("SELECT agent_name FROM agent_delegations")).toEqual([
            { agent_name: "expected-result-O2-verify-board-taken" },
          ]);
          const run = boardRunId("g", "expected-result", "O2", "verify", "x");
          expect(
            yield* sqlAll(
              `SELECT DISTINCT agent.parent_run_id AS agent, task.parent_run_id AS task,
                 task.parent_tool_call_id AS call, invocation.idempotency_key AS invocation,
                 notification.payload AS notification
               FROM agent_delegations task JOIN subagents agent ON agent.id = task.agent_id
               JOIN agent_invocations invocation ON invocation.parent_run_id = task.parent_run_id
               JOIN model_notices notification`,
            ),
          ).toEqual([
            {
              agent: boardRunId("g"),
              task: run,
              call: run,
              invocation: `${run}:${run}`,
              notification: json({
                type: "DelegationStatus",
                parentRunId: run,
                delegationId: "task",
              }),
            },
          ]);
          expect(yield* sqlAll("SELECT text, detail FROM memory_nodes")).toEqual([
            {
              text: "permission",
              detail: json({
                approvalDecision: {
                  decision: "allow",
                  decidedBy: "auto_review",
                  reason: "permission",
                },
              }),
            },
          ]);
          expect(
            yield* sqlAll(
              `SELECT run_id FROM durable_workflow_subjects WHERE execution_id GLOB 'subject-*'
               ORDER BY execution_id`,
            ),
          ).toEqual(runIds.map(({ after }) => ({ run_id: after })));

          // An answer to the waiting request finds it by the id its run's name of now gives.
          const askedAgain = yield* Schema.decodeEffect(
            SubagentApprovalRequestExecution.payloadSchema,
          )(approval(boardRunId("g", "S1", 1), "goal-task-S1-g1"));
          const approvalId = yield* SubagentApprovalRequestExecution.executionId(askedAgain);
          expect(
            yield* storage.admit({
              workflowName: SubagentApprovalRequestExecution._tag,
              executionId: approvalId,
              payload: yield* Schema.encodeEffect(SubagentApprovalRequestExecution.payloadSchema)(
                askedAgain,
              ),
            }),
          ).toMatchObject({ executionId: approvalId, status: "suspended" });
          expect(yield* sqlAll("SELECT execution_id FROM durable_workflow_clocks")).toEqual([
            { execution_id: approvalId },
          ]);
          expect(
            yield* sqlAll("SELECT name, arguments FROM run_tool_calls ORDER BY tool_call_id"),
          ).toEqual([
            { name: "edit_vocabulary", arguments: savedAfter },
            { name: "run_command", arguments: '{"terms": []}' },
          ]);

          const message = {
            ...sent(
              "<model_notice>\nThe engine sent this message, not the user.\n\nOutcomes open\n</model_notice>",
            ),
            modelNotice: { next: "board", ended: { background: 0, subagent: 0 } },
            toldNotices: ["n"],
          };
          expect(yield* sqlAll("SELECT message FROM chat_thread_messages ORDER BY rowid")).toEqual([
            { message: json(callTo("edit_vocabulary", savedAfter)) },
            { message: json(message) },
            { message: json(quoting("edit_vocabulary")) },
            { message: json(calling("after")) },
          ]);
          expect(yield* sqlAll("SELECT value ->> '$.anchor' AS anchor FROM chat_metadata")).toEqual(
            [{ anchor: fingerprint(message) }],
          );

          // Revisions are immutable again once the step is done.
          expect(
            Exit.isFailure(
              yield* Effect.exit(sqlAll("UPDATE goal_state_revisions SET author_json = '{}'")),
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
