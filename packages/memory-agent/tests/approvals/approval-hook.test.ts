import * as Num from "effect/Number";
import { Effect, HashSet, Ref, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { expect } from "vite-plus/test";
import type { RunHook } from "../../src/run-loop/run.ts";
import { AutoReview } from "../../src/approvals/auto-review.ts";
import { createApprovalHook, type ApprovalBinding } from "../../src/approvals/approval.ts";
import { ApprovalDecisions } from "../../src/approvals/reviews.ts";
import { runTool, type RunTool } from "../../src/tools/run-tool.ts";
import { scriptedRun } from "../support/run-loop.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";

/** Who decides an approval-required call: auto review in `auto` mode, the user in `ask` mode. */
const binding = Effect.fnUntraced(function* (
  sessionId: string,
  tool: string,
  decider: ApprovalBinding["decider"],
) {
  const { project } = yield* TestEnv;
  return {
    project,
    sessionId,
    selection: { provider: "openai", model: "scripted-1", reasoningEffort: "none" },
    approvalTools: HashSet.fromIterable([tool]),
    decider,
  } satisfies ApprovalBinding;
});

/** An auto review that records what it saw and decides by the call's arguments. */
const autoReview = (
  seen: string[],
  decide: (request: { readonly sessionId: string; readonly argumentsJson: string }) => {
    readonly decision: "allow" | "ask" | "block";
    readonly reason: string;
  },
): AutoReview["Service"] => ({
  review: (request) => {
    seen.push(`${request.sessionId}:${request.argumentsJson}`);
    return Effect.succeed({ ...decide(request), decidedBy: "auto_review" as const });
  },
});

/** A tool that counts how often it really ran. */
const countedTool = Effect.fnUntraced(function* (name: string) {
  const runs = yield* Ref.make(0);
  const tool = runTool({
    name,
    description: "approval hook fixture",
    parameters: Schema.Struct({ action: Schema.optionalKey(Schema.String) }),
    handler: () => Effect.as(Ref.update(runs, Num.increment), "executed"),
  });
  return { tool, runs: Ref.get(runs) };
});

/** One model response that calls `tool` with `id` and `argumentsJson`, through the approval hook. */
const reviewedRun = Effect.fnUntraced(function* (
  approvalHook: RunHook<SecureRandom.SecureRandom>,
  tool: RunTool,
  id: string,
  argumentsJson: string,
) {
  const runId = yield* Effect.flatMap(SecureRandom.SecureRandom, (crypto) => crypto.uuidV7());
  yield* scriptedRun({
    responses: [
      { toolCalls: [{ id, name: tool.tool.name, arguments: argumentsJson }] },
      { text: "finished" },
    ],
    runId,
    conversation: [{ role: "user", content: "go" }],
    tools: [tool],
    hooks: [approvalHook],
  });
});

testAgent()("approval hook", (it) => {
  it.effect("each run's approval hook uses its own autoReview and session binding", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      const nextSession = yield* freshSession;
      const reviews = yield* ApprovalDecisions;
      const { tool, runs } = yield* countedTool("owner_tool");
      const classified: string[] = [];
      const allowed = yield* createApprovalHook(
        yield* binding(session, "owner_tool", "auto_review"),
      ).pipe(
        Effect.provideService(
          AutoReview,
          autoReview(classified, () => ({ decision: "allow", reason: "old run allowed" })),
        ),
      );
      const blocked = yield* createApprovalHook(
        yield* binding(nextSession, "owner_tool", "auto_review"),
      ).pipe(
        Effect.provideService(
          AutoReview,
          autoReview(classified, () => ({ decision: "block", reason: "current run blocked" })),
        ),
      );

      yield* reviewedRun(allowed, tool, "same-call-id", "{}");
      expect(yield* runs).toBe(1);
      expect(yield* reviews.latest(session, "same-call-id")).toMatchObject({ decision: "allow" });
      expect(yield* reviews.latest(nextSession, "same-call-id")).toBeNull();

      yield* reviewedRun(blocked, tool, "same-call-id", "{}");
      expect(yield* runs).toBe(1);
      expect(classified).toEqual([`${session}:{}`, `${nextSession}:{}`]);
      expect(yield* reviews.latest(nextSession, "same-call-id")).toMatchObject({
        decision: "block",
        reason: "current run blocked",
      });
      expect(yield* reviews.latest(session, "same-call-id")).toMatchObject({
        decision: "allow",
        reason: "old run allowed",
      });
    }),
  );

  it.effect("reusing a tool-call ID with changed arguments cannot borrow a previous allow", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      const reviews = yield* ApprovalDecisions;
      const { tool, runs } = yield* countedTool("owner_tool");
      const classified: string[] = [];
      const run = Effect.fnUntraced(function* (argumentsJson: string) {
        const approvalHook = yield* createApprovalHook(
          yield* binding(session, "owner_tool", "auto_review"),
        ).pipe(
          Effect.provideService(
            AutoReview,
            autoReview(classified, (request) => {
              if (request.argumentsJson.includes("dangerous")) {
                return { decision: "block", reason: "fixture exact input decision" };
              }
              return { decision: "allow", reason: "fixture exact input decision" };
            }),
          ),
        );
        yield* reviewedRun(approvalHook, tool, "repeat-id", argumentsJson);
      });
      yield* run('{"action":"read"}');
      expect(yield* runs).toBe(1);
      yield* run('{"action":"dangerous"}');
      expect(classified).toEqual([
        `${session}:{"action":"read"}`,
        `${session}:{"action":"dangerous"}`,
      ]);
      expect(yield* runs).toBe(1);
      expect(yield* reviews.latest(session, "repeat-id")).toMatchObject({
        input: '{"action":"dangerous"}',
        decision: "block",
      });
    }),
  );

  it.effect("ask-every-call cannot apply a previous approval to a different tool", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      const reviews = yield* ApprovalDecisions;
      const original = yield* reviews.record({
        sessionId: session,
        toolCallId: "reused-id",
        toolName: "old_tool",
        input: "{}",
        decision: "approved",
        decidedBy: "user",
        reason: "fixture original tool approval",
      });
      const approvalHook = yield* createApprovalHook(yield* binding(session, "new_tool", "user"));
      const { tool, runs } = yield* countedTool("new_tool");
      yield* reviewedRun(approvalHook, tool, "reused-id", "{}");
      expect(yield* runs).toBe(0);
      expect(yield* reviews.latest(session, "reused-id")).toEqual(original);
    }),
  );

  it.effect(
    "ask-every-call preserves exact approvals but denies changed input without rewriting evidence",
    () =>
      Effect.gen(function* () {
        const session = yield* freshSession;
        const reviews = yield* ApprovalDecisions;
        const original = yield* reviews.record({
          sessionId: session,
          toolCallId: "approved-id",
          toolName: "owner_tool",
          input: '{"action":"read"}',
          decision: "approved",
          decidedBy: "user",
          reason: "fixture exact approved action",
        });
        const { tool, runs } = yield* countedTool("owner_tool");
        const run = Effect.fnUntraced(function* (argumentsJson: string) {
          const approvalHook = yield* createApprovalHook(
            yield* binding(session, "owner_tool", "user"),
          );
          yield* reviewedRun(approvalHook, tool, "approved-id", argumentsJson);
        });
        yield* run(original.input);
        expect(yield* runs).toBe(1);
        expect(yield* reviews.latest(session, "approved-id")).toEqual(original);
        yield* run('{"action":"write"}');
        expect(yield* runs).toBe(1);
        expect(yield* reviews.latest(session, "approved-id")).toEqual(original);
      }),
  );
});
