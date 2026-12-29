import { describe, expect, test } from "vite-plus/test";
import { workflowActions } from "./actions.ts";
import { goalTaskCapabilities } from "./goal-task-capabilities.ts";
import { ExpectedResultStatus } from "./expected-result-ledger.ts";
import { builtInWorkflowRules, rulePhases } from "./rules.ts";
import { wikiGuidance, workflowInstructions } from "./tools.ts";
import type { WorkflowPhase, WorkflowState } from "./workflow.ts";

const state = (phase: WorkflowPhase): WorkflowState => ({
  phase,
  goal: null,
  plan: null,
  ledger: [],
  stageOnly: false,
});

const resolved = (phase: WorkflowPhase) => ({
  rules: builtInWorkflowRules.filter(
    (rule) =>
      rule.phases.some((rulePhase) => rulePhases[phase].some((read) => read === rulePhase)) &&
      rule.priority === "required",
  ),
  degraded: [],
});

describe("workflowInstructions", () => {
  test("gives planners the authority order, on-demand specs and resolve_plan_graph check", () => {
    const planning = workflowInstructions(state("planning"), resolved("planning"));
    expect(planning).toContain(wikiGuidance);
    expect(planning).toContain("Authority order");
    expect(planning).toContain("one developer ADR page");
    expect(planning).toContain("resolve_plan_graph");
    expect(workflowInstructions(state("running"), resolved("running"))).toContain(wikiGuidance);
    expect(workflowInstructions(state("completed"), resolved("completed"))).not.toContain(
      wikiGuidance,
    );
  });
  test("tells every planner what Goal task agents and verifiers can do, and no other phase", () => {
    const planner = (phase: WorkflowPhase) => workflowInstructions(state(phase), resolved(phase));
    for (const prompt of [planner("planning"), planner("running")]) {
      expect(prompt).toContain(goalTaskCapabilities);
    }
    expect(planner("completed")).not.toContain(goalTaskCapabilities);
  });
  test("tells the planning planner its file changes are refused, and the running one its own work", () => {
    const planning = workflowInstructions(state("planning"), resolved("planning"));
    const running = workflowInstructions(state("running"), resolved("running"));
    expect(planning).toContain("every call that can change the project's files is refused");
    expect(planning).not.toContain(
      "the user asks you for, belongs in the Plan as a Goal task via edit_plan",
    );
    expect(running).toContain("direct file edits (write_file, edit_file, delete_file) are refused");
    expect(running).toContain("belongs in the Plan as a Goal task via edit_plan");
    expect(running).not.toContain("every call that can change the project's files is refused");
  });
  test("plans a Goal by aligning first and names who approves the Plan", () => {
    const planning = workflowInstructions(state("planning"), resolved("planning"));
    expect(planning).toContain("save no Plan");
    expect(planning).toContain("the project's permission mode decides who approves the Plan");
  });
  test("provides the owner-read Goal instance ID instead of inferring it from Goal version", () => {
    const prompt = workflowInstructions(state("completed"), resolved("completed"), "owner-id-123");
    expect(prompt).toContain("Current Goal instance ID: owner-id-123");
    expect(prompt).toContain("use this exact ID as previousGoalInstanceId");
    expect(workflowInstructions(state("planning"), resolved("planning"), null)).toContain(
      "Current Goal instance ID: (none; legacy/unbound)",
    );
  });
  test("lists the Goal's blocking open questions in the Plan prompt", () => {
    const prompt = workflowInstructions(
      {
        ...state("planning"),
        goal: {
          version: 1,
          statement: "Resolve two independent changes",
          expectedResults: [{ id: "O1", text: "Both changes planned" }],
          constraints: [],
          nonGoals: [],
          assumptions: [],
          openQuestions: [
            { id: "q1", question: "Which approach for the second change?", blocking: true },
          ],
          status: "active",
          evidence: [],
          verification: {
            status: "not_run",
            summary: "",
            evidence: [],
            recoveryPhase: null,
            updatedAt: null,
          },
          updatedAt: "2026-09-30T00:00:00.000Z",
        },
      },
      resolved("planning"),
    );

    expect(prompt).toContain("Which approach for the second change?");
  });
  test("shows a board's expected results with the ledger's status and verdict, every one of them", () => {
    const expectedResults = ["O1", "O2", "O3", "O4", "O5", "O6", "O7"].map((id) => ({
      id,
      text: `Expected result ${id}`,
    }));
    const goal = {
      version: 1,
      statement: "Ship the feature",
      expectedResults,
      constraints: [],
      nonGoals: [],
      assumptions: [],
      openQuestions: [],
      status: "active" as const,
      evidence: [],
      verification: {
        status: "not_run" as const,
        summary: "",
        evidence: [],
        recoveryPhase: null,
        updatedAt: null,
      },
      updatedAt: "2026-11-09T00:00:00.000Z",
    };
    const prompt = workflowInstructions({ ...state("running"), goal }, resolved("running"), "g", [
      {
        expectedResultId: "O1",
        expectedResultText: "Expected result O1",
        status: ExpectedResultStatus.cases.Met.make({ summary: "search returns results" }),
      },
      {
        expectedResultId: "O2",
        expectedResultText: "Expected result O2",
        status: ExpectedResultStatus.cases.InProgress.make({ pending: ["c2"] }),
      },
    ]);
    expect(prompt).toContain("O1 [met]: Expected result O1 (verdict: search returns results)");
    expect(prompt).toContain("O2 [in_progress]: Expected result O2");
    // Expected results the ledger does not name show without a status; none is cut from the list.
    expect(prompt).toContain("- O7: Expected result O7");
  });

  test("a recorded non-blocking question does not prevent a ready Plan from executing", () => {
    const template = state("planning");
    const goal: NonNullable<WorkflowState["goal"]> = {
      version: 1,
      statement: "Investigate",
      expectedResults: [{ id: "O1", text: "Evidence" }],
      constraints: [],
      nonGoals: [],
      assumptions: [],
      openQuestions: [{ id: "q1", question: "Later choice?", blocking: false }],
      status: "active",
      evidence: [],
      verification: {
        status: "not_run",
        summary: "",
        evidence: [],
        recoveryPhase: null,
        updatedAt: null,
      },
      updatedAt: "2026-09-30T00:00:00.000Z",
    };
    const plan: NonNullable<WorkflowState["plan"]> = {
      version: 1,
      goalVersion: 1,
      summary: "Independent research first",
      goalTasks: [],
      risks: [],
      openQuestions: ["Later choice?"],
      status: "ready",
      evidence: [],
      verification: goal.verification,
      updatedAt: goal.updatedAt,
    };
    const ready = { ...template, goal, plan };
    expect(workflowActions(ready).moves.run).toEqual({ allowed: true, intent: "start" });
    expect(workflowInstructions(ready, resolved("planning"))).toContain(
      "non-blocking open question",
    );
    expect(workflowActions({ ...ready, plan: { ...plan, status: "draft" } }).moves.run).toEqual({
      allowed: false,
      reason: "plan_not_ready",
    });
  });

  test("shows a running Plan's unfinished Goal task and the constraints that outlive a run", () => {
    const verification = {
      status: "not_run" as const,
      summary: "",
      evidence: [],
      recoveryPhase: null,
      updatedAt: null,
    };
    const current: WorkflowState = {
      ...state("running"),
      goal: {
        version: 2,
        statement: "Long task",
        expectedResults: [],
        constraints: ["Stop after 10 minutes without edits", "Stop after two failed approaches"],
        nonGoals: ["Do not replace the live runtime"],
        assumptions: [],
        openQuestions: [],
        status: "active",
        evidence: [],
        verification,
        updatedAt: "2026-10-02",
      },
      plan: {
        version: 11,
        goalVersion: 2,
        summary: "Existing approved work",
        status: "executing",
        risks: [],
        openQuestions: [],
        evidence: [],
        verification,
        updatedAt: "2026-10-02",
        goalTasks: [
          {
            id: "P03B2",
            title: "Integration",
            description: "Continue owner integration",
            dependsOn: ["P03B1"],
            acceptanceCriteria: ["Persisted replay passes"],
            ruleRefs: ["workflow.execute.approved@1"],
            expectedResults: [],
            status: "in_progress",
            evidence: Array.from({ length: 8 }, (_, i) => `receipt-${i}`),
          },
        ],
      },
    };
    const prompt = workflowInstructions(current, resolved("running"));
    [
      "Approved Plan v11",
      "P03B2 [in_progress]",
      "Continue owner integration",
      "Depends on: P03B1",
      "Persisted replay passes",
      "receipt-7",
      "Stop after 10 minutes without edits",
      "Stop after two failed approaches",
      "Do not replace the live runtime",
      "a new run does not reset limits",
      "You do not execute Goal tasks, verify them or record their progress yourself.",
    ].forEach((text) => {
      expect(prompt).toContain(text);
    });
    expect(prompt).not.toContain("receipt-0");
    expect(current.plan?.goalTasks[0]?.status).toBe("in_progress");
  });
});
