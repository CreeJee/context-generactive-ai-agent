import { Effect, FileSystem, Option, Result, Schedule } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { MemorySearch } from "../../src/memory/search.ts";
import { Projects } from "../../src/projects/projects.ts";
import { SessionNotFound, Sessions } from "../../src/sessions/sessions.ts";
import { openPage } from "../support/chat-client.ts";
import { responseGate, selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/** Poll an Effect until it holds, failing the test if it does not within six seconds. */
const until = Effect.fnUntraced(function* <E, R>(
  condition: Effect.Effect<boolean, E, R>,
  what: string,
) {
  const ready = yield* condition.pipe(
    Effect.repeat({ until: (value) => value, schedule: Schedule.spaced(20) }),
    Effect.timeoutOption(6_000),
  );
  expect({ ready: Option.isSome(ready), what }).toEqual({ ready: true, what });
});

/** The session's model responses wait for a gate that never opens, so a run stays live until stopped. */
const gate = responseGate();

testAgent({ testProvider: { delayedResponseGate: gate.waitFor } })(
  "archived conversations",
  (it) => {
    it.effect("leave the session list but stay in memory, and come back when restored", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const sessions = yield* Sessions;
        // The session list is per project, so the test lists a project of its own.
        const project = yield* (yield* Projects).add(
          yield* fs.makeTempDirectory({ directory: env.base }),
        );
        const session = yield* sessions.create(project.id);
        const kept = yield* sessions.create(project.id, "kept");
        const memoryEntry = yield* (yield* MemoryEntries).append({
          projectId: project.id,
          sessionId: session.id,
          kind: "user",
          text: "배포는 화요일에만 하기로 했다",
        });
        yield* (yield* Indexer).indexAll();

        expect((yield* sessions.setArchived(session.id, true)).archivedAt).not.toBeNull();
        expect((yield* sessions.list(project.id)).map((item) => item.id)).toEqual([kept.id]);
        expect((yield* sessions.list(project.id, true)).map((item) => item.id)).toEqual([
          session.id,
        ]);
        const found = yield* (yield* MemorySearch).find({
          query: "배포 요일",
          projectId: project.id,
        });
        expect(found.matches.map((match) => match.id)).toContain(memoryEntry.id);
        expect((yield* sessions.setArchived(session.id, false)).archivedAt).toBeNull();
        expect((yield* sessions.list(project.id)).map((item) => item.id).toSorted()).toEqual(
          [kept.id, session.id].toSorted(),
        );
        const missing = yield* Effect.result(sessions.setArchived("no-such-session", true));
        expect(Result.isFailure(missing) && missing.failure).toBeInstanceOf(SessionNotFound);
      }),
    );

    it.effect("safely stop a running answer before archive", () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const session = (yield* (yield* Sessions).create(project.id)).id;
        yield* selectTestModel();
        const agent = yield* AgentChat;
        const archive = (archived = true) => agent.archive(session, archived);

        // Tab A's page sends a statement in a fiber the test owns.
        const page = yield* openPage(session);
        yield* Effect.forkChild(page.send("please be slow"), { startImmediately: true });
        const running = Effect.map(agent.status(session), (status) => status.running !== null);
        yield* until(running, "the run to start");
        const done = yield* archive();
        yield* until(
          Effect.map(running, (value) => !value),
          "the run to stop",
        );
        expect(done).toMatchObject({ id: session, archivedAt: expect.any(String) });
        expect(yield* archive(false)).toMatchObject({ id: session, archivedAt: null });
      }),
    );
  },
);
