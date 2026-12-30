import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path, Ref } from "effect";
import { expect } from "vite-plus/test";
import type { SpecAnchor, WikiView } from "../wiki/contracts.ts";
import {
  BehavioralTestResult,
  BehavioralTestRunner,
  TestCommand,
  type TestCommandRequest,
  type TestCommandResult,
} from "./behavioral-test-runner.ts";

const viewOf = (anchors: ReadonlyArray<SpecAnchor>): WikiView => ({
  adrs: [],
  knowledgeArticles: [],
  vocabularyEntries: [],
  domainPages: [
    {
      fromOverlay: true,
      value: {
        slug: "p",
        title: "P",
        summary: "s",
        rules: anchors.map((specAnchor, index) => ({
          slug: "p",
          ruleId: `r${index}`,
          body: "b",
          provenance: { source: "user", quote: "q" },
          specAnchor,
        })),
      },
    },
  ],
});

const goodSpec = [
  'import { describe, test } from "e2e";',
  'describe("login", () => {',
  '  test("works", async () => {',
  "    await 1;",
  "  });",
  "});",
  "",
].join("\n");

/** A worktree with `files`, the runner over a scripted command that answers `result`. */
const setup = (files: Record<string, string>, result: TestCommandResult) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* Effect.forEach(
      Object.entries(files),
      ([file, text]) =>
        Effect.andThen(
          fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
          () => fs.writeFileString(path.join(root, file), text),
        ),
      { concurrency: 1 },
    );
    const calls = yield* Ref.make<ReadonlyArray<TestCommandRequest>>([]);
    const services = yield* Layer.build(
      BehavioralTestRunner.layer.pipe(
        Layer.provide(
          Layer.succeed(TestCommand, {
            run: (request) =>
              Effect.as(
                Ref.update(calls, (all) => [...all, request]),
                result,
              ),
          }),
        ),
      ),
    );
    const runner = Context.get(services, BehavioralTestRunner);
    const run = (anchors: ReadonlyArray<SpecAnchor>) =>
      runner.run({ worktree: root, view: viewOf(anchors) });
    return { run, calls };
  });

const e2eFiles = {
  "package.json": "{}",
  "e2e.config.ts": "export default {};\n",
  "node_modules/.bin/e2e": "",
  "specs/login.e2e.ts": goodSpec,
};
const ok = { exitCode: 0, output: "" };
const reason = (result: BehavioralTestResult) =>
  BehavioralTestResult.$is("Rejected")(result) ? result.specVerification.rejectionReason : "passed";

layer(NodeServices.layer)("BehavioralTestRunner", (it) => {
  it.effect("passes a view without spec anchors and rejects a missing spec file", () =>
    Effect.gen(function* () {
      const { run } = yield* setup({}, ok);
      expect((yield* run([]))._tag).toBe("Passed");
      const missing = yield* run([{ specKind: "unit", specRef: "src/nope.test.ts" }]);
      expect(missing._tag).toBe("Rejected");
      expect(reason(missing)).toContain("src/nope.test.ts");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "E2E test structure check rejects an empty e2e file, a missing config and a far test line",
    () =>
      Effect.gen(function* () {
        const empty = yield* setup({ ...e2eFiles, "specs/login.e2e.ts": "" }, ok);
        const emptyReason = reason(
          yield* empty.run([{ specKind: "e2e", specRef: "specs/login.e2e.ts" }]),
        );
        expect(emptyReason).toContain("imports none");
        expect(emptyReason).toContain("no describe");
        expect(emptyReason).toContain("no test call");
        expect(yield* Ref.get(empty.calls)).toEqual([]);

        const { "e2e.config.ts": _, ...noConfig } = e2eFiles;
        const unconfigured = yield* setup(noConfig, ok);
        expect(
          reason(yield* unconfigured.run([{ specKind: "e2e", specRef: "specs/login.e2e.ts" }])),
        ).toContain("e2e.config");

        const far = yield* setup(
          { ...e2eFiles, "specs/login.e2e.ts": goodSpec + "\n".repeat(20) + "// end\n" },
          ok,
        );
        expect(
          reason(yield* far.run([{ specKind: "e2e", specRef: "specs/login.e2e.ts:20" }])),
        ).toContain("line 20");
        expect((yield* far.run([{ specKind: "e2e", specRef: "specs/login.e2e.ts:6" }]))._tag).toBe(
          "Passed",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("rejects without skipping when the e2e binary is missing", () =>
    Effect.gen(function* () {
      const { "node_modules/.bin/e2e": _, ...noBinary } = e2eFiles;
      const { run, calls } = yield* setup(noBinary, ok);
      const result = yield* run([{ specKind: "e2e", specRef: "specs/login.e2e.ts" }]);
      expect(result._tag).toBe("Rejected");
      expect(reason(result)).toContain("e2e run specs/login.e2e.ts --no-cache");
      expect(yield* Ref.get(calls)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("judges the scripted run by its exit code and passes --no-cache to e2e", () =>
    Effect.gen(function* () {
      const anchor: SpecAnchor = { specKind: "e2e", specRef: "specs/login.e2e.ts:3" };
      const passing = yield* setup(e2eFiles, ok);
      expect((yield* passing.run([anchor]))._tag).toBe("Passed");
      const [call] = yield* Ref.get(passing.calls);
      expect(call?.command.endsWith("node_modules/.bin/e2e")).toBe(true);
      expect(call?.args).toEqual(["run", "specs/login.e2e.ts:3", "--no-cache"]);

      const failing = yield* setup(e2eFiles, { exitCode: 1, output: "trace at /tmp/trace.zip" });
      const failed = reason(yield* failing.run([anchor]));
      expect(failed).toContain("exited with code 1");
      expect(failed).toContain("/tmp/trace.zip");

      const nested = yield* setup(
        {
          "apps/web/package.json": "{}",
          "apps/web/e2e.config.ts": "export default {};\n",
          "apps/web/node_modules/.bin/e2e": "",
          "apps/web/specs/login.e2e.ts": goodSpec,
        },
        ok,
      );
      expect(
        (yield* nested.run([{ specKind: "e2e", specRef: "apps/web/specs/login.e2e.ts:3" }]))._tag,
      ).toBe("Passed");
      const [nestedCall] = yield* Ref.get(nested.calls);
      expect(nestedCall?.cwd.endsWith("apps/web")).toBe(true);
      expect(nestedCall?.args).toEqual(["run", "specs/login.e2e.ts:3", "--no-cache"]);

      const slow = yield* setup(e2eFiles, { exitCode: null, output: "" });
      expect(reason(yield* slow.run([anchor]))).toContain("exit code null");
    }).pipe(Effect.scoped),
  );
});
