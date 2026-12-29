import { createRequire } from "node:module";
import { homedir } from "node:os";
import { gunzipSync } from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";

import {
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Path,
  PlatformError,
  FileSystem,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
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

interface TarEntry {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

const tarBlockSize = 512;
const tarDecoder = new TextDecoder();

const readTarString = (slice: Uint8Array) => {
  const zero = slice.indexOf(0);
  return tarDecoder.decode(zero === -1 ? slice : slice.subarray(0, zero));
};

const unpackTarGzip = (
  archive: Uint8Array,
): Effect.Effect<ReadonlyArray<TarEntry>, MorphemeModelUnavailable> =>
  Effect.try({
    try: () => gunzipSync(archive),
    catch: (cause) =>
      MorphemeModelUnavailable.make({ message: `모델 압축을 풀지 못했어요: ${String(cause)}` }),
  }).pipe(
    Effect.flatMap((tar) => {
      const readEntries = (
        offset: number,
        collected: ReadonlyArray<TarEntry>,
      ): Effect.Effect<ReadonlyArray<TarEntry>, MorphemeModelUnavailable> => {
        if (offset + tarBlockSize > tar.length) return Effect.succeed(collected);
        const header = tar.subarray(offset, offset + tarBlockSize);
        if (header.every((byte) => byte === 0)) return Effect.succeed(collected);
        const name = readTarString(header.subarray(0, 100));
        const prefix = readTarString(header.subarray(345, 500));
        const relativePath = (prefix === "" ? name : `${prefix}/${name}`).replace(/^\.\//, "");
        if (
          relativePath === "" ||
          relativePath.startsWith("/") ||
          relativePath.split("/").includes("..")
        ) {
          return Effect.fail(
            MorphemeModelUnavailable.make({
              message: "모델 압축 파일에 안전하지 않은 경로가 있어요",
            }),
          );
        }
        const sizeText = readTarString(header.subarray(124, 136)).trim();
        const size = sizeText === "" ? 0 : Number.parseInt(sizeText, 8);
        const dataOffset = offset + tarBlockSize;
        if (!Number.isSafeInteger(size) || size < 0 || dataOffset + size > tar.length) {
          return Effect.fail(
            MorphemeModelUnavailable.make({
              message: "모델 압축 파일의 크기가 올바르지 않아요",
            }),
          );
        }
        const type = header[156] ?? 0;
        const nextOffset = dataOffset + Math.ceil(size / tarBlockSize) * tarBlockSize;
        const nextCollected =
          type === 0 || type === 48
            ? [...collected, { relativePath, bytes: tar.subarray(dataOffset, dataOffset + size) }]
            : collected;
        return readEntries(nextOffset, nextCollected);
      };
      return readEntries(0, []);
    }),
  );

/**
 * The model directory, downloaded into `context-generactive-agent/wording` under the user's cache folder (`$XDG_CACHE_HOME`,
 * else `~/.cache`) on first use. Every checkout and Goal task worktree reads that one copy, and a
 * sandboxed check may write there, so a worktree without network still finds the model. The archive
 * is verified against its digest, unpacked in-process with `node:zlib` (avoiding `ChildProcess.spawn`
 * inside Oxlint worker threads), checked for safe entry paths, and published atomically under a
 * lock directory so concurrent workers download once.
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
  const modelMarker = path.join(modelDirectory, "cong.mdl");
  if (yield* fs.exists(modelMarker)) return modelDirectory;

  yield* fs.makeDirectory(cacheRoot, { recursive: true });
  const lockDir = path.join(cacheRoot, `.kiwi-${kiwiModel.version}.lock`);

  const acquireLock = (
    attemptsLeft: number,
  ): Effect.Effect<boolean, MorphemeModelUnavailable | PlatformError.PlatformError> =>
    Effect.gen(function* () {
      if (yield* fs.exists(modelMarker)) return false;
      const created = yield* Effect.option(fs.makeDirectory(lockDir));
      if (Option.isSome(created)) return true;
      if (attemptsLeft <= 0) {
        return yield* MorphemeModelUnavailable.make({
          message: "다른 프로세스가 Kiwi 모델을 받는 동안 시간 초과됐어요",
        });
      }
      yield* Effect.sleep("250 millis");
      return yield* acquireLock(attemptsLeft - 1);
    });

  const downloadAndPublish = Effect.gen(function* () {
    if (yield* fs.exists(modelMarker)) return;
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

    const entries = yield* unpackTarGzip(archive);
    const staging = yield* fs.makeTempDirectory({ directory: cacheRoot, prefix: ".kiwi-" });
    const writeAll = Effect.gen(function* () {
      yield* Effect.forEach(
        entries,
        ({ relativePath, bytes }) => {
          const target = path.join(staging, relativePath);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFile(target, bytes)));
        },
        { concurrency: 1 },
      );
      if (yield* fs.exists(modelMarker)) {
        yield* fs.remove(staging, { recursive: true, force: true });
        return;
      }
      yield* fs.remove(root, { recursive: true, force: true });
      yield* fs.rename(staging, root);
    });
    yield* writeAll.pipe(
      Effect.onError(() => Effect.ignore(fs.remove(staging, { recursive: true }))),
    );
  });

  const holdsLock = yield* acquireLock(240);
  if (holdsLock) {
    yield* downloadAndPublish.pipe(
      Effect.ensuring(Effect.ignore(fs.remove(lockDir, { recursive: true, force: true }))),
    );
  }
  return modelDirectory;
});
