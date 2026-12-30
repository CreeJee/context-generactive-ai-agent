import { NodeFileSystem } from "@effect/platform-node";
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { WorkspaceCheckpoints } from "../../src/checkpoints/work-checkpoints.ts";
import { listCheckpoints, restoreCheckpoint } from "../../src/cli/checkpoints.ts";
import { ProjectWorktrees } from "../../src/conversation-imports/worktree-projects.ts";
import { readOnlyMemoryLayer } from "../../src/cli/read-only-storage.ts";
import { git } from "../../src/testing/goal-board.ts";
import type { ScriptedResponder } from "../../src/testing/scripted-model.ts";
import { openPage } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { freshSession, TestEnv, testAgent } from "../support/test-env.ts";
import { waitUntil } from "../support/wait-until.ts";

/** Lets the held run's model answer. */
const release = Deferred.makeUnsafe<void>();

/** "write" makes a file and ends; "hold" waits in the model until `release`. */
const responder: ScriptedResponder = ({ history, run }) => {
  const said = history.findLast((message) => message.role === "user")?.content;
  if (said === "hold") return { text: "done", waitFor: Deferred.await(release) };
  return history.at(-1)?.role === "tool"
    ? { text: "done" }
    : {
        toolCalls: [
          {
            id: `write@${run.threadId}`,
            name: "write_file",
            arguments: JSON.stringify({ path: "cli.txt", content: "written" }),
          },
        ],
      };
};

/**
 * The commands' own composition root over the storage the open agent owns: what types cannot show
 * is that a second process finds the conversation's project and its run in that storage.
 */
const asCommand = <A, E, R>(storage: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off
    Effect.provide(
      Layer.provideMerge(
        Layer.merge(WorkspaceCheckpoints.layer, ProjectWorktrees.layer),
        readOnlyMemoryLayer({ storage }),
      ).pipe(Layer.provide(NodeFileSystem.layer)),
    ),
  );

testAgent({ testProvider: { responder } })("the checkpoints commands", (it) => {
  it.effect("list a conversation's point and put the project folder back to it", () =>
    Effect.gen(function* () {
      const { project, storage } = yield* TestEnv;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* git(project.root, "init", "--quiet", "--initial-branch=main");
      yield* selectTestModel();
      const sessionId = yield* freshSession;
      yield* (yield* openPage(sessionId)).send("write");
      expect(yield* fs.exists(path.join(project.root, "cli.txt"))).toBe(true);

      const listed = yield* asCommand(storage, listCheckpoints(sessionId));
      expect(listed).toMatchObject({ root: project.root, checkpoints: [{ head: null }] });
      const restored = yield* asCommand(
        storage,
        restoreCheckpoint(sessionId, listed.checkpoints[0].key),
      );
      expect(restored).toMatchObject({ restored: 0, removed: 1 });
      expect(yield* fs.exists(path.join(project.root, "cli.txt"))).toBe(false);
    }),
  );

  it.effect("refuse to put the folder back while the conversation's run is going", () =>
    Effect.gen(function* () {
      const { storage } = yield* TestEnv;
      yield* selectTestModel();
      const sessionId = yield* freshSession;
      const page = yield* openPage(sessionId);
      const heldRun = yield* Effect.forkChild(page.send("hold"));
      const agent = yield* AgentChat;
      yield* waitUntil(
        Effect.map(agent.status(sessionId), ({ running }) => running !== null),
        "the run is going",
      );
      const refusal = yield* Effect.flip(asCommand(storage, restoreCheckpoint(sessionId, "any")));
      expect(Schema.is(Schema.Struct({ code: Schema.Literal("run_in_progress") }))(refusal)).toBe(
        true,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(heldRun);
    }),
  );
});
