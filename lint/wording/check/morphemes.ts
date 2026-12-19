import { createRequire } from "node:module";
import { homedir } from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";

import { Array as Arr, Config, Context, Effect, Layer, Path, FileSystem, Schema } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { KiwiBuilder } from "kiwi-nlp";
import type { TokenInfo } from "kiwi-nlp";

/** The model release that matches the `kiwi-nlp` version in the catalog; upgrade both together. */
const kiwiModel = {
  version: "0.24.1",
  url: "https://github.com/bab2min/Kiwi/releases/download/v0.24.1/kiwi_model_v0.24.1_base.tgz",
  sha256: "50d163e1af817444ef21f7ec5ea07ef69fb347282d57a6b49260f2039d4dc346",
  directory: "models/cong/base",
} as const;

/** The morpheme model could not be fetched, verified or loaded, so no sentence ending was checked. */
export class MorphemeModelUnavailable extends Schema.TaggedError<
  MorphemeModelUnavailable,
  { readonly brand: unique symbol }
>()("MorphemeModelUnavailable", { message: Schema.String }) {}

/** Korean morpheme analysis (Kiwi), loaded once per process. */
export class Morphemes extends Context.Service<
  Morphemes,
  { readonly tokenize: (text: string) => ReadonlyArray<TokenInfo> }
>()("context-generactive-agent/lint/wording/check/morphemes") {
  static readonly layer = Layer.effect(
    Morphemes,
    Effect.gen(function* () {
      const modelDirectory = yield* ensureModel;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const names = yield* fs.readDirectory(modelDirectory);
      const modelFiles = Object.fromEntries(
        yield* Effect.forEach(
          names,
          (name) =>
            Effect.map(
              fs.readFile(path.join(modelDirectory, name)),
              (bytes) => [name, bytes] as const,
            ),
          { concurrency: 1 },
        ),
      );
      const wasmPath = path.join(
        path.dirname(createRequire(import.meta.url).resolve("kiwi-nlp")),
        "kiwi-wasm.wasm",
      );
      const kiwi = yield* Effect.tryPromise({
        try: () =>
          KiwiBuilder.create(wasmPath).then((builder) =>
            builder.build({ modelFiles, modelType: "cong" }),
          ),
        catch: (cause) =>
          MorphemeModelUnavailable.make({ message: `Kiwi를 불러오지 못했어요: ${String(cause)}` }),
      });
      return Morphemes.of({ tokenize: (text) => kiwi.tokenize(text) });
    }).pipe(
      Effect.catchTag("PlatformError", (error) =>
        Effect.fail(MorphemeModelUnavailable.make({ message: error.message })),
      ),
    ),
  );
}

/** Kiwi on Node, with what it needs to fetch, verify and unpack its model on first use. */
export const morphemesLive = Morphemes.layer.pipe(
  Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto, NodeServices.layer]),
);

/**
 * The model directory, downloaded into `context-generactive-agent/wording` under the user's cache folder (`$XDG_CACHE_HOME`,
 * else `~/.cache`) on first use. Every checkout and card worktree reads that one copy, and a
 * sandboxed check may write there, so a worktree without network still finds the model. The archive
 * is checked against its digest and its entry names before anything is extracted, and it is
 * extracted next to the final place and then renamed, so an interrupted run never leaves half a
 * model in use.
 */
const ensureModel = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Effect.sync(() => homedir());
  const cacheHome = yield* Config.String("XDG_CACHE_HOME").pipe(
    Config.withDefault(path.join(home, ".cache")),
    Effect.mapError((error) => MorphemeModelUnavailable.make({ message: error.message })),
  );
  const cacheRoot = path.join(cacheHome, "context-generactive-agent", "wording");
  const root = path.join(cacheRoot, `kiwi-${kiwiModel.version}`);
  const modelDirectory = path.join(root, kiwiModel.directory);
  if (yield* fs.exists(path.join(modelDirectory, "cong.mdl"))) return modelDirectory;

  yield* Effect.logInfo(`Kiwi 모델 ${kiwiModel.version}을 받고 있어요 (약 88 MB, 처음 한 번만)`);
  const archive = yield* HttpClient.get(kiwiModel.url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.mapBoth({
      onSuccess: (buffer) => new Uint8Array(buffer),
      onFailure: (error) =>
        MorphemeModelUnavailable.make({ message: `모델을 받지 못했어요: ${error.message}` }),
    }),
  );
  const digest = yield* Digest.Digest;
  const actual = yield* digest.digestHex(Digest.sha256, archive);
  if (actual !== kiwiModel.sha256) {
    return yield* MorphemeModelUnavailable.make({ message: "모델 압축 파일의 sha256이 달라요" });
  }

  yield* fs.makeDirectory(cacheRoot, { recursive: true });
  const staging = yield* fs.makeTempDirectory({ directory: cacheRoot, prefix: ".kiwi-" });
  const extract = Effect.gen(function* () {
    const file = path.join(staging, "model.tgz");
    yield* fs.writeFile(file, archive);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const entries = yield* spawner.lines(
      ChildProcess.make("tar", ["-tzf", file], { detached: false }),
    );
    if (Arr.some(entries, (entry) => entry.startsWith("/") || entry.split("/").includes(".."))) {
      return yield* MorphemeModelUnavailable.make({
        message: "모델 압축 파일에 안전하지 않은 경로가 있어요",
      });
    }
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make("tar", ["-xzf", file, "-C", staging], { detached: false }),
    );
    if (exitCode !== 0) {
      return yield* MorphemeModelUnavailable.make({
        message: `모델 압축을 풀지 못했어요 (tar ${exitCode})`,
      });
    }
    yield* fs.remove(file);
    if (yield* fs.exists(path.join(modelDirectory, "cong.mdl"))) {
      yield* fs.remove(staging, { recursive: true, force: true });
      return;
    }
    yield* fs.remove(root, { recursive: true, force: true });
    yield* fs.rename(staging, root);
  });
  yield* extract.pipe(Effect.onError(() => Effect.ignore(fs.remove(staging, { recursive: true }))));
  return modelDirectory;
});
