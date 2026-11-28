import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { PermissionReviews } from "../../src/permissions/reviews.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { openPage, scopedCallId, sessionScopedResponder } from "../support/chat-client.ts";

/** A program that calls run_command, a tool that asks before it runs, with a script it writes. */
const commandProgram = (script: string) =>
  `return await external_run_command({ script: ${JSON.stringify(script)}, access: "write" });`;

/** What the user types to have the test model run `code` as a program. */
const programMessage = (code: string) => `call run_code ${JSON.stringify({ code })}`;

/** A session in a project set to `mode` whose page asked the model to run `code` as a program. */
const programRequest = Effect.fnUntraced(function* (mode: "auto" | "ask", code: string) {
  const { project } = yield* TestEnv;
  yield* (yield* Projects).setPermissionMode(project.id, mode);
  yield* selectTestModel();
  const sessionId = (yield* (yield* Sessions).create(project.id)).id;
  const page = yield* openPage(sessionId);
  yield* page.send(programMessage(code));
  return {
    page,
    review: (yield* PermissionReviews).latest(sessionId, scopedCallId("call-run_code", sessionId)),
  };
});

testAgent({ testProvider: { responder: sessionScopedResponder } })(
  "programs in auto permission mode",
  (it) => {
    it.effect("a program that names no reviewed tool runs without a review", () =>
      Effect.gen(function* () {
        const { page, review } = yield* programRequest("auto", "return 41 + 1;");
        expect(page.pending()).toHaveLength(0);
        expect(page.answer()).toContain('"value":42');
        expect(yield* review).toBeNull();
      }),
    );

    it.effect("a program that names a reviewed tool is reviewed, then its written call runs", () =>
      Effect.gen(function* () {
        const { page, review } = yield* programRequest(
          "auto",
          commandProgram("printf program-ran"),
        );
        expect(page.pending()).toHaveLength(0);
        expect(yield* review).toMatchObject({
          toolName: "run_code",
          decision: "allow",
          decidedBy: "classifier",
        });
        expect(page.answer()).toContain('"status":"returned"');
        expect(page.answer()).toContain("program-ran");
      }),
    );

    it.effect("a blocked program never runs", () =>
      Effect.gen(function* () {
        const { page } = yield* programRequest("auto", commandProgram("printf block-me-output"));
        expect(page.pending()).toHaveLength(0);
        expect(page.answer()).toContain("blocked_by_permission_review");
        expect(page.answer()).not.toContain('"status"');
      }),
    );

    it.effect("a program the review is unsure about waits for the user", () =>
      Effect.gen(function* () {
        const { page } = yield* programRequest("auto", commandProgram("printf ask-me-output"));
        expect(page.pending()).toMatchObject([
          { reason: "permission_review", metadata: { payload: { toolName: "run_code" } } },
        ]);
        yield* page.resolve(() => true);
        expect(page.answer()).toContain('"status":"returned"');
      }),
    );
  },
);

testAgent({ testProvider: { responder: sessionScopedResponder } })(
  "programs in ask permission mode",
  (it) => {
    it.effect("a program that names a reviewed tool waits for approval", () =>
      Effect.gen(function* () {
        const code = commandProgram("printf program-approved");
        const { page } = yield* programRequest("ask", code);
        expect(page.pending()).toMatchObject([
          {
            reason: "tool_call",
            metadata: { kind: "approval", toolName: "run_code", input: { code } },
          },
        ]);
        yield* page.resolve(() => true);
        expect(page.answer()).toContain('"status":"returned"');
        expect(page.answer()).toContain("program-approved");
      }),
    );

    it.effect("a program that names no reviewed tool does not wait", () =>
      Effect.gen(function* () {
        const { page } = yield* programRequest("ask", "return 41 + 1;");
        expect(page.pending()).toHaveLength(0);
        expect(page.answer()).toContain('"value":42');
      }),
    );
  },
);
