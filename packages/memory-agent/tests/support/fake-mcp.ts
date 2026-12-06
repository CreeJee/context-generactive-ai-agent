import { NodePath } from "@effect/platform-node";
import { Context, Effect, FileSystem, Layer, Path } from "effect";
import { build } from "vite/rolldown";
import { nativePromise } from "../../src/runtime/native-effect.ts";

export const lines = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.exists(file))
    ? (yield* fs.readFileString(file)).trim().split("\n").filter(Boolean)
    : [];
});

/**
 * The fake stdio MCP server as one module, bundled once for this file. Run from its source, every
 * start loaded its imports one by one, most of a second, and a connection starts it twice.
 */
const fakeServerBundle = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const path = Context.get(yield* Layer.build(NodePath.layer), Path.Path);
      const input = yield* path.fromFileUrl(new URL("./fake-mcp-server.ts", import.meta.url));
      const { output } = yield* nativePromise(() =>
        build({ input, platform: "node", write: false, output: { codeSplitting: false } }),
      );
      return output[0].code;
    }),
  ),
);

/**
 * The fake stdio MCP server in one folder, such as a project. Each start is logged there (in
 * `startLog`), so tests sharing an agent count only their own starts.
 */
export const fakeServer = Effect.fnUntraced(function* (root: string, startLog = "mcp-starts.log") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const script = path.join(root, "fake-mcp-server.mjs");
  yield* fs.writeFileString(script, fakeServerBundle);
  const log = path.join(root, startLog);
  return {
    script,
    log,
    config: path.join(root, ".mcp.json"),
    starts: Effect.map(lines(log), (started) => started.length),
    entry: (extraEnv: Record<string, string> = {}) => ({
      command: process.execPath,
      args: [script],
      env: { FAKE_MCP_LOG: log, ...extraEnv },
    }),
  };
});
