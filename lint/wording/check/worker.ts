// Worker thread behind the lint rule `wording/content`. Oxlint rules run synchronously, while reading
// messages (the native extractor) and Kiwi are asynchronous, so the rule posts a file here and
// blocks on a shared signal until the answer is on its port (`../rules/checker.ts`).
import { workerData, parentPort } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Array as Arr, Effect, FileSystem, Option, Path, Schema } from "effect";
import { Digest } from "effect/crypto";

import { checkMessages } from "./check.ts";
import type { Finding } from "./check.ts";
import { sourceMessages } from "./messages.ts";
import { Morphemes, morphemesLive } from "./morphemes.ts";

/** A file the rule asks about. */
export interface CheckRequest {
  readonly file: string;
  readonly source: string;
}

/** What the worker answers: the findings, or why the file could not be checked. */
export type CheckReply =
  | { readonly _tag: "Checked"; readonly findings: ReadonlyArray<Finding> }
  | { readonly _tag: "Unchecked"; readonly reason: string };

/** What the rule hands the worker when it starts it. */
export interface CheckerChannel {
  readonly signal: Int32Array;
  readonly port: MessagePort;
}

// SAFETY: `../rules/checker.ts` is the only code that starts this worker, always with a
// CheckerChannel as its workerData.
const { signal, port } = workerData as CheckerChannel;

const FindingSchema = Schema.Struct({
  where: Schema.String,
  line: Schema.Finite,
  column: Schema.Finite,
  text: Schema.String,
  rule: Schema.String,
  message: Schema.String,
});
const FindingsJson = Schema.fromJsonString(Schema.Array(FindingSchema));
const decodeFindings = Schema.decodeUnknownEffect(FindingsJson);
const encodeFindings = Schema.encodeEffect(FindingsJson);

const cacheInputs = ["../policy.ts", "./check.ts", "./messages.ts", "./morphemes.ts"] as const;

// Kiwi loads on the first uncached file that holds a Korean message; warm runs skip loading it.
const morphemes = Morphemes.pipe(
  Effect.service,
  // The worker's entry point: its Morphemes layer is built here.
  // @effect-diagnostics-next-line strictEffectProvide:off
  Effect.provide(morphemesLive),
  Effect.cached,
  Effect.runSync,
);

const cacheContext = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const here = yield* path.fromFileUrl(new URL(".", import.meta.url));
      const repoRoot = path.resolve(here, "../../..");
      const contents = yield* Effect.forEach(
        cacheInputs,
        (rel) => fs.readFile(path.resolve(here, rel)),
        { concurrency: 4 },
      );
      const hasher = new TextEncoder();
      const combined = Arr.flatMap(contents, (bytes) => [...bytes, 0]);
      const policyHash = yield* digest.digestHex(Digest.sha256, Uint8Array.from(combined));
      const dir = path.join(repoRoot, "node_modules", ".cache", "wording-lint", policyHash);
      return { dir, encoder: hasher };
    }).pipe(Effect.provide([NodeServices.layer, Digest.layerWebCrypto])),
  ),
);

const check = ({ file, source }: CheckRequest) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const ctx = yield* Effect.option(cacheContext);
    const cacheFile = yield* Option.match(ctx, {
      onNone: () => Effect.undefined,
      onSome: ({ dir, encoder }) =>
        digest
          .digestHex(Digest.sha256, encoder.encode(`${file}\0${source}`))
          .pipe(Effect.map((key) => path.join(dir, `${key}.json`))),
    });

    if (cacheFile !== undefined) {
      const cached = yield* fs
        .readFileString(cacheFile)
        .pipe(Effect.flatMap(decodeFindings), Effect.option);
      if (Option.isSome(cached)) return cached.value;
    }

    const messages = yield* sourceMessages(file, source);
    const findings = Arr.isReadonlyArrayEmpty(messages)
      ? Arr.empty<Finding>()
      : yield* Effect.provideServiceEffect(checkMessages(messages), Morphemes, morphemes);

    if (cacheFile !== undefined) {
      yield* Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(cacheFile), { recursive: true });
        yield* fs.writeFileString(cacheFile, yield* encodeFindings(findings));
      }).pipe(Effect.ignore);
    }

    return findings;
  }).pipe(
    Effect.provide([NodeServices.layer, Digest.layerWebCrypto]),
    Effect.map((findings): CheckReply => ({ _tag: "Checked", findings })),
    Effect.catch((error) =>
      Effect.succeed<CheckReply>({ _tag: "Unchecked", reason: error.message }),
    ),
  );

const answer = (reply: CheckReply) => {
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
};

parentPort?.on("message", (request: CheckRequest) => {
  void Effect.runPromise(check(request)).then(answer, (cause: unknown) =>
    answer({ _tag: "Unchecked", reason: String(cause) }),
  );
});
