import { pathToFileURL } from "node:url";
import { Effect, FileSystem, Path } from "effect";
import { configureRuntimeRoot } from "../../src/runtime/resources.ts";

/**
 * Runs the stand-in model scripts (`embed-script.ts`, `rerank-script.ts`) instead of the real ones
 * until the Scope closes, from a runtime folder as the executable unpacks one. Gives that folder,
 * and the lines the scripts have noted in it when it is also their model folder.
 */
export const modelScripts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "memory-agent-models-" });
  yield* Effect.forEach(
    ["embed", "rerank"],
    (name) =>
      fs.writeFileString(
        path.join(root, `${name}-worker.mjs`),
        `import ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, `${name}-script.ts`)).href)};\n`,
      ),
    { discard: true, concurrency: 1 },
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => configureRuntimeRoot(root)),
    () => Effect.sync(() => configureRuntimeRoot(null)),
  );
  return {
    root,
    notes: (folder: string) =>
      fs.readFileString(path.join(folder, "notes")).pipe(
        Effect.map((text) => text.trimEnd().split("\n")),
        Effect.orElseSucceed((): string[] => []),
      ),
  };
});
