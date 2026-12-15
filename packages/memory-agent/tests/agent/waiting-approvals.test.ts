import { Effect, Fiber } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { RunStore } from "../../src/loop/store.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { delegate, freshProject, heldDefaultTurn, until } from "../agents/agent-env.ts";
import { openPage, sessionScopedResponder } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/** A conversation of the shared `ask`-mode project whose run stopped on the shell's approval. */
const stoppedOnApproval = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  yield* selectTestModel();
  const sessionId = (yield* (yield* Sessions).create(project.id)).id;
  const page = yield* openPage(sessionId);
  yield* page.send("please use the shell");
  expect(page.pending()).toHaveLength(1);
  return { projectId: project.id, sessionId, page };
});

/** The project's waiting tool approvals that belong to one conversation. */
const waitingOf = Effect.fnUntraced(function* (projectId: string, sessionId: string) {
  const waiting = yield* (yield* AgentChat).waitingApprovals(projectId);
  return waiting.filter((entry) => entry.sessionId === sessionId);
});

testAgent({ testProvider: { responder: sessionScopedResponder } })(
  "a project's waiting tool approvals: the conversation's own run",
  (it) => {
    it.effect("a run that stopped on an approval is listed until it is answered", () =>
      Effect.gen(function* () {
        const { projectId, sessionId, page } = yield* stoppedOnApproval;
        const [asked] = yield* (yield* RunStore).pendingInterrupts(sessionId);
        expect(yield* waitingOf(projectId, sessionId)).toMatchObject([
          {
            _tag: "Conversation",
            sessionId,
            runId: asked!.runId,
            toolNames: ["save_code_skill"],
          },
        ]);

        yield* page.resolve(() => true);
        expect(page.answer()).toContain("approved-output");
        expect(yield* waitingOf(projectId, sessionId)).toEqual([]);
      }),
    );

    it.effect("another project does not list it", () =>
      Effect.gen(function* () {
        const { projectId, sessionId } = yield* stoppedOnApproval;
        expect(yield* waitingOf(projectId, sessionId)).toHaveLength(1);
        const other = yield* freshProject("ask");
        expect(yield* (yield* AgentChat).waitingApprovals(other.project.id)).toEqual([]);
      }),
    );

    it.effect("an archived conversation's approval is not listed", () =>
      Effect.gen(function* () {
        const { projectId, sessionId } = yield* stoppedOnApproval;
        const sessions = yield* Sessions;
        yield* sessions.setArchived(sessionId, true);
        expect(yield* waitingOf(projectId, sessionId)).toEqual([]);
        yield* sessions.setArchived(sessionId, false);
        expect(yield* waitingOf(projectId, sessionId)).toHaveLength(1);
      }),
    );
  },
);

testAgent({ testProvider: { responder: heldDefaultTurn } })(
  "a project's waiting tool approvals: relayed from delegated work",
  (it) => {
    it.effect(
      "a subagent's approval-required call is listed under the conversation that started it",
      () =>
        Effect.gen(function* () {
          yield* selectTestModel();
          const { project, sessionId } = yield* freshProject("ask");
          const chat = yield* AgentChat;
          const delegated = yield* Effect.forkChild(
            delegate(sessionId, 'call run_subagent {"task":"shell: printf child-approved $1"}'),
          );
          yield* until(
            Effect.map(chat.waitingApprovals(project.id), (waiting) => waiting.length === 1),
            "the child's approval",
          );
          const [waiting] = yield* chat.waitingApprovals(project.id);
          expect(waiting).toMatchObject({
            _tag: "Relayed",
            sessionId,
            approval: { toolName: "save_code_skill", askedBy: "every_call" },
          });
          const [request] = yield* chat.approvals(sessionId);
          expect(waiting).toMatchObject({ approval: { id: request!.id } });

          yield* chat.answerApproval(sessionId, request!.id, true);
          expect(yield* Fiber.join(delegated)).toContain("scriptSha256");
          expect(yield* chat.waitingApprovals(project.id)).toEqual([]);
        }),
    );
  },
);
