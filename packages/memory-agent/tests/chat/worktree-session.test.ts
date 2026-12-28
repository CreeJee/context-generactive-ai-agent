import { Effect, FileSystem, HashMap, Option, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { projectUnder } from "../../src/index.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { git } from "../../src/testing/kanban.ts";
import type { ScriptedResponder, ScriptedResponse } from "../../src/testing/scripted-model.ts";
import { openPage } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/**
 * A conversation started in a linked git worktree of its project's repository: which folders are
 * taken, and that its runs then read, write, run commands and take their points there instead of
 * in the project's own folder.
 */

type Call = readonly [name: string, params: Record<string, string>];

const scripts = HashMap.make<Array<[string, Call]>>(
  ["write", ["write_file", { path: "written.txt", content: "written" }]],
  ["shell", ["run_command", { script: "printf made > shell.txt" }]],
);

const isUser = (message: StoredMessage) =>
  message.role === "user" && Schema.is(Schema.String)(message.content);

/** One call for the user's message, then the answer. */
const responder: ScriptedResponder = ({ history, run }): ScriptedResponse => {
  const asked = history.findLastIndex(isUser);
  const said = history[asked]?.content;
  const call = Schema.is(Schema.String)(said)
    ? Option.getOrUndefined(HashMap.get(scripts, said))
    : undefined;
  const called = history.slice(asked + 1).some((message) => message.role === "tool");
  return call === undefined || called
    ? { text: "done" }
    : {
        toolCalls: [
          { id: `${call[0]}@${run.threadId}`, name: call[0], arguments: JSON.stringify(call[1]) },
        ],
      };
};

const init = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* git(folder, "init", "--quiet", "--initial-branch=main");
  yield* git(folder, "config", "user.name", "Worktree Test");
  yield* git(folder, "config", "user.email", "worktree@test.invalid");
  yield* git(folder, "config", "commit.gpgsign", "false");
  yield* fs.writeFileString(path.join(folder, "a.txt"), "one\n");
  yield* git(folder, "add", "a.txt");
  yield* git(folder, "commit", "--quiet", "-m", "start");
});

/** The test project as a git repository with one commit; the same one for every case. */
const repository = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(path.join(project.root, ".git")))) yield* init(project.root);
  return project.root;
});

/** A new linked worktree of the test project on its own branch. */
const worktree = Effect.fnUntraced(function* (name: string) {
  const { base } = yield* TestEnv;
  const path = yield* Path.Path;
  const root = yield* repository;
  const folder = path.join(base, "threads", name);
  yield* git(root, "worktree", "add", "--quiet", "-b", name, folder);
  return { root, folder };
});

const create = (worktreePath: string) =>
  Effect.gen(function* () {
    const env = yield* TestEnv;
    return yield* env.use(
      Effect.flatMap(Sessions, (sessions) =>
        sessions.create(env.project.id, null, null, null, null, worktreePath),
      ),
    );
  });

testAgent({ testProvider: { responder } })("a conversation in a worktree", (it) => {
  it.effect("keeps the worktree and the branch checked out there", () =>
    Effect.gen(function* () {
      const { folder } = yield* worktree("kept");
      const session = yield* create(folder);
      expect(session.worktreePath).toBe(folder);
      expect(session.branch).toBe("kept");
      // A folder below the worktree's top is not where the project sits in that checkout.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(folder, "inside"));
      expect((yield* Effect.flip(create(path.join(folder, "inside"))))._tag).toBe(
        "SessionFolderRejected",
      );
    }),
  );

  it.effect("keeps no branch for a worktree on a detached HEAD", () =>
    Effect.gen(function* () {
      const { folder } = yield* worktree("detached");
      yield* git(folder, "checkout", "--quiet", "--detach");
      const session = yield* create(folder);
      expect(session.worktreePath).toBe(folder);
      expect(session.branch).toBeNull();
    }),
  );

  it.effect("takes the project's own folder as no worktree", () =>
    Effect.gen(function* () {
      const root = yield* repository;
      const session = yield* create(root);
      expect(session.worktreePath).toBeNull();
      expect(session.branch).toBeNull();
    }),
  );

  it.effect("refuses a folder of another repository, a plain folder and a missing one", () =>
    Effect.gen(function* () {
      yield* repository;
      const { base } = yield* TestEnv;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const other = path.join(base, "other-repository");
      const plain = path.join(base, "plain");
      yield* fs.makeDirectory(other);
      yield* fs.makeDirectory(plain);
      yield* init(other);
      const refusals = yield* Effect.forEach(
        [other, plain, path.join(base, "missing")],
        (folder) => Effect.map(Effect.flip(create(folder)), (failure) => failure._tag),
        { concurrency: 1 },
      );
      expect(refusals).toEqual([
        "SessionFolderRejected",
        "SessionFolderRejected",
        "SessionFolderRejected",
      ]);
    }),
  );

  it.effect(
    "writes, runs commands and takes its point in the worktree, not in the project's folder",
    () =>
      Effect.gen(function* () {
        const { root, folder } = yield* worktree("run");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* selectTestModel();
        const session = yield* create(folder);
        const page = yield* openPage(session.id);

        yield* page.send("write");
        expect(yield* fs.readFileString(path.join(folder, "written.txt"))).toBe("written");
        expect(yield* fs.exists(path.join(root, "written.txt"))).toBe(false);
        // The point holds the worktree as it was: a chat run in a worktree is not a board's run.
        const points = (yield* git(
          root,
          "for-each-ref",
          "--format=%(refname)",
          `refs/context-agent/checkpoints/${session.id}/`,
        ))
          .split("\n")
          .filter((line) => line.length > 0);
        expect(points).toHaveLength(1);
        expect(yield* git(folder, "status", "--porcelain", "written.txt")).toBe("?? written.txt");

        yield* page.send("shell");
        expect(page.pending()).toHaveLength(1);
        yield* page.resolve(() => true);
        expect(yield* fs.readFileString(path.join(folder, "shell.txt"))).toBe("made");
        expect(yield* fs.exists(path.join(root, "shell.txt"))).toBe(false);
      }),
    { timeout: 30_000 },
  );

  it.effect(
    "runs in the project's folder once the worktree is gone; a migrated one runs in its worktree",
    () =>
      Effect.gen(function* () {
        const { root, folder } = yield* worktree("gone");
        const { project } = yield* TestEnv;
        const session = yield* create(folder);
        const sessions = yield* Sessions;
        expect((yield* sessions.projectForRun(project, session)).root).toBe(folder);
        // Another tool's record of where it ran is checked with git at each run, not trusted as
        // written: a worktree of the project's repository is where the conversation goes on.
        const migrated = { ...session, importedFrom: "claude-code" };
        expect(projectUnder(project, migrated).root).toBe(root);
        expect((yield* sessions.projectForRun(project, migrated)).root).toBe(folder);
        const elsewhere = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "not-a-checkout-",
        });
        expect(
          (yield* sessions.projectForRun(project, { ...migrated, worktreePath: elsewhere })).root,
        ).toBe(root);

        yield* git(root, "worktree", "remove", "--force", folder);
        expect((yield* sessions.projectForRun(project, session)).root).toBe(root);
        expect((yield* sessions.projectForRun(project, migrated)).root).toBe(root);
        expect(Option.fromNullishOr(session.worktreePath)).toEqual(Option.some(folder));
      }),
  );
});
