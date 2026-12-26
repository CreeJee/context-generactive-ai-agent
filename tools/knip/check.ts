// Runs the unused-code check as one cached Knip pass: files and dependencies
// everywhere, unused exports in the workspaces listed in EXPORT_WORKSPACES.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Option, Path, Schema, Stream } from "effect";
import * as Digest from "effect/crypto/Digest";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const encodeJson = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      exportWorkspaces: Schema.Array(Schema.String),
      verdicts: Schema.optional(Schema.String),
    }),
  ),
);

const EXPORT_WORKSPACES = [
  "apps/agent",
  "packages/memory-agent",
  "packages/native-io",
  "packages/turbovec",
];

const RESOLUTION_FILE =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|knip\.jsonc?|\.gitignore|pnpm-lock\.yaml|pnpm-workspace\.yaml)$|^patches\//;
const NON_CODE_FILE = /^(docs\/|plans\/|\.github\/)|\.md$/i;

const fingerprint = Effect.fn("knipCheck.fingerprint")(function* (
  cwd: string,
  scripts: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [files, exitCode] = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "git",
          ["ls-files", "--cached", "--others", "--deleted", "--exclude-standard", "-z"],
          { cwd },
        ),
      );
      return yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        { concurrency: 2 },
      );
    }),
  ).pipe(Effect.orElseSucceed(() => ["", 1] as const));
  if (exitCode !== 0) return Option.none<string>();

  const allFiles = files.split("\0");
  const relevantFiles = allFiles.filter(
    (file) => file.length > 0 && (RESOLUTION_FILE.test(file) || !NON_CODE_FILE.test(file)),
  );
  const hashedFiles = [
    ...allFiles.filter((file) => RESOLUTION_FILE.test(file)).map((file) => path.join(cwd, file)),
    path.join(cwd, "node_modules/.pnpm/lock.yaml"),
    ...scripts,
  ];
  const contents = yield* Effect.forEach(
    hashedFiles,
    (file) =>
      fs.readFile(file).pipe(
        Effect.flatMap((bytes) => digest.digestHex(Digest.sha256, bytes)),
        Effect.orElseSucceed(() => "missing"),
        Effect.map((hash) => `${file}\0${hash}`),
      ),
    { concurrency: 32 },
  );
  return Option.some(
    yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(`${relevantFiles.join("\0")}\n${contents.join("\n")}`),
    ),
  );
});

export const knipCheck = Effect.fn("knipCheck")(function* (input: {
  readonly cwd: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cwd = Option.isSome(input.cwd)
    ? path.resolve(input.cwd.value)
    : yield* path.fromFileUrl(new URL("../..", import.meta.url));
  const preprocessor = yield* path.fromFileUrl(new URL("schemas.ts", import.meta.url));
  const cli = path.join(
    path.dirname(yield* path.fromFileUrl(new URL(import.meta.resolve("knip")))),
    "cli.js",
  );

  const cacheDir = path.join(cwd, "node_modules/.cache/knip-check");
  const current = yield* fingerprint(cwd, [
    preprocessor,
    yield* path.fromFileUrl(new URL(import.meta.url)),
  ]);
  if (Option.isSome(current)) {
    const stamp = path.join(cacheDir, "fingerprint");
    const previous = yield* fs.readFileString(stamp).pipe(Effect.orElseSucceed(() => ""));
    if (previous !== current.value) {
      yield* fs.remove(cacheDir, { recursive: true, force: true });
      yield* fs.makeDirectory(cacheDir, { recursive: true });
      yield* fs.writeFileString(stamp, current.value);
    }
  }

  const preprocessorOptions = yield* encodeJson(
    Option.match(current, {
      onNone: () => ({ exportWorkspaces: EXPORT_WORKSPACES }),
      onSome: () => ({
        exportWorkspaces: EXPORT_WORKSPACES,
        verdicts: path.join(cacheDir, "schemas.json"),
      }),
    }),
  );
  const exitCode = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "node",
          [
            cli,
            "--include",
            "files,dependencies",
            "--exports",
            "--no-config-hints",
            "--preprocessor",
            preprocessor,
            "--preprocessor-options",
            preprocessorOptions,
            ...(Option.isSome(current) ? ["--cache", "--cache-location", cacheDir] : []),
          ],
          { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
        ),
      );
      return yield* handle.exitCode;
    }),
  );
  yield* Effect.sync(() => {
    process.exitCode = exitCode;
  });
});

const command = Command.make(
  "knip-check",
  {
    cwd: Flag.String("cwd").pipe(
      Flag.withDescription("Project to check instead of this repository."),
      Flag.optional,
    ),
  },
  knipCheck,
).pipe(Command.withDescription("Report unused files, dependencies and exports."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
