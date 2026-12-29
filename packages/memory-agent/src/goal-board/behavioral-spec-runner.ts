/**
 * Runs a Goal's behavioral specs in its `.goal` checkout before the Goal verifier: the spec
 * anchors of the effective wiki view's domain rules. Entry checks (the spec file is there; an e2e
 * file imports e2e, has `describe` and `test`, a `test(` at the anchored line, and an e2e config)
 * come first and never stand in for running the spec. e2e specs run with the checkout's own `e2e`
 * binary (owning package, then checkout root; never `PATH`), scenario and unit specs with the
 * local `vp`. A missing binary, a non-zero exit or the 10-minute timeout rejects; nothing is skipped.
 */
import * as Num from "effect/Number";
import {
  Context,
  Data,
  Duration,
  Effect,
  FileSystem,
  HashSet,
  Layer,
  Option,
  Stream,
} from "effect";
import type { Expression, Super } from "oxc-parser";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CodeParserUnavailable } from "../code/written-strings.ts";
import { requireRuntime } from "../runtime/resources.ts";
import { path } from "../runtime/synchronous-path.ts";
import type { SpecAnchor, WikiView } from "../wiki/contracts.ts";
import type { SpecVerificationDetail } from "./goal-task-failure-reasons.ts";

/** How long one spec may run. */
const specRunTimeout = Duration.minutes(10);

/** What one spec command did: `exitCode` is null when it ran past its timeout. */
export interface SpecCommandResult {
  readonly exitCode: number | null;
  readonly output: string;
}

export interface SpecCommandRequest {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly timeout: Duration.Duration;
}

const outputTailLength = 4000;

/** Runs one spec command with stdout and stderr joined; a spawn failure reads as exit code -1. */
const runSpecCommand =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (request: SpecCommandRequest): Effect.Effect<SpecCommandResult> =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(request.command, [...request.args], {
            cwd: request.cwd,
            detached: false,
            windowsHide: true,
            forceKillAfter: "5 seconds",
            stdin: "ignore",
          }),
        );
        const text = (stream: typeof child.stdout) =>
          stream.pipe(Stream.decodeText(), Stream.mkString);
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [text(child.stdout), text(child.stderr), child.exitCode],
          { concurrency: "unbounded" },
        );
        return { exitCode: Number(exitCode), output: `${stdout}${stderr}` };
      }),
    ).pipe(
      Effect.timeoutOption(request.timeout),
      Effect.map(
        Option.getOrElse((): SpecCommandResult => ({ exitCode: null, output: "timed out" })),
      ),
      Effect.catch((error) => Effect.succeed({ exitCode: -1, output: String(error) })),
    );

/** The command runner behind spec runs; tests script it. */
export class SpecCommand extends Context.Service<
  SpecCommand,
  { readonly run: (request: SpecCommandRequest) => Effect.Effect<SpecCommandResult> }
>()("memory-agent/goal-board/behavioral-spec-runner/SpecCommand") {
  static readonly layer = Layer.effect(
    SpecCommand,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return { run: runSpecCommand(spawner) };
    }),
  );
}

export type BehavioralSpecResult = Data.TaggedEnum<{
  Passed: {};
  Rejected: { readonly specVerification: SpecVerificationDetail };
}>;
export const BehavioralSpecResult = Data.taggedEnum<BehavioralSpecResult>();

/** A spec reference split into its file and optional 1-based line. */
const parseSpecRef = (specRef: string) => {
  const match = /^(.*):(\d+)$/.exec(specRef);
  return match === null
    ? { file: specRef, line: Option.none<number>() }
    : { file: match[1] ?? specRef, line: Option.some(Number(match[2])) };
};

const e2eImports = HashSet.make("e2e", "@e2e-dev/web", "@e2e-dev/mobile");
const e2eConfigNames = ["e2e.config.ts", "e2e.config.mts", "e2e.config.js", "e2e.config.mjs"];
const lineNear = 3;

/** Every anchor of the view's domain rules, in page order. */
const specAnchorsOf = (view: WikiView): ReadonlyArray<SpecAnchor> =>
  view.domainPages.flatMap(({ value }) =>
    value.rules.flatMap((rule) => Option.toArray(Option.fromNullishOr(rule.specAnchor))),
  );

const lineAt = (source: string, offset: number) => source.slice(0, offset).split("\n").length;

/** What an e2e spec file's parse shows: e2e imports, describe calls and test call line spans. */
const e2eSpecOutline = Effect.fn("BehavioralSpec.e2eSpecOutline")(function* (
  file: string,
  source: string,
) {
  const { parseSync, Visitor } = yield* requireRuntime("oxc-parser").pipe(
    Effect.mapError(() => CodeParserUnavailable.make({})),
  );
  const parsed = parseSync(file, source, { sourceType: "module" });
  return yield* Effect.sync(() => {
    const tests: Array<{ readonly start: number; readonly end: number }> = [];
    const outline = { importsE2e: false, hasDescribe: false, tests };
    const calleeName = (callee: Expression | Super): Option.Option<string> =>
      callee.type === "Identifier"
        ? Option.some(callee.name)
        : callee.type === "MemberExpression"
          ? calleeName(callee.object)
          : Option.none();
    new Visitor({
      ImportDeclaration: (node) => {
        outline.importsE2e = outline.importsE2e || HashSet.has(e2eImports, node.source.value);
      },
      CallExpression: (node) => {
        Option.map(calleeName(node.callee), (name) => {
          outline.hasDescribe = outline.hasDescribe || name === "describe";
          if (name === "test") {
            outline.tests.push({
              start: lineAt(source, node.start),
              end: lineAt(source, node.end),
            });
          }
        });
      },
    }).visit(parsed.program);
    return outline;
  });
});

/** The folder of the nearest `package.json` above `file`, up to the checkout root. */
const owningPackage = (
  fs: FileSystem.FileSystem,
  checkout: string,
  folder: string,
): Effect.Effect<string> =>
  Effect.flatMap(
    fs.exists(path.join(folder, "package.json")).pipe(Effect.orElseSucceed(() => false)),
    (found) => {
      const parent = path.dirname(folder);
      return found || folder === checkout || parent === folder || !folder.startsWith(checkout)
        ? Effect.succeed(found ? folder : checkout)
        : owningPackage(fs, checkout, parent);
    },
  );

const tail = (text: string) => text.slice(-outputTailLength);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const command = yield* SpecCommand;
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));

  const rejected = (
    anchor: SpecAnchor,
    rejectionReason: string,
  ): Effect.Effect<BehavioralSpecResult> =>
    Effect.succeed<BehavioralSpecResult>(
      BehavioralSpecResult.Rejected({
        specVerification: {
          verification: "behavioral_spec",
          specSummary: `${anchor.specKind} ${anchor.specRef}`,
          extractedSignature: "",
          rejectionReason,
        },
      }),
    );

  /** The first of `candidates` that exists. */
  const firstExisting = (candidates: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(
        candidates,
        (candidate) =>
          Effect.map(exists(candidate), (found) =>
            found ? Option.some(candidate) : Option.none(),
          ),
        { concurrency: 1 },
      ),
      (found) => Option.firstSomeOf(found),
    );

  const entryCheck = (
    checkout: string,
    pkg: string,
    anchor: SpecAnchor,
    file: string,
    line: Option.Option<number>,
  ) =>
    Effect.gen(function* () {
      const source = yield* fs.readFileString(path.join(checkout, file));
      const outline = yield* e2eSpecOutline(file, source);
      const config = yield* firstExisting(
        [pkg, checkout].flatMap((folder) => e2eConfigNames.map((name) => path.join(folder, name))),
      );
      const problems = [
        outline.importsE2e ? [] : ["it imports none of e2e, @e2e-dev/web, @e2e-dev/mobile"],
        outline.hasDescribe ? [] : ["it has no describe call"],
        outline.tests.length > 0 ? [] : ["it has no test call"],
        Option.match(line, {
          onNone: () => [],
          onSome: (n) =>
            outline.tests.some(
              ({ start, end }) =>
                Num.between(n, { minimum: start, maximum: end }) || Math.abs(start - n) <= lineNear,
            )
              ? []
              : [`no test( call contains line ${n} or starts within ${lineNear} lines of it`],
        }),
        Option.isSome(config)
          ? []
          : ["no e2e.config.{ts,mts,js,mjs} in its package or the checkout root"],
      ].flat();
      return { problems, configFolder: Option.map(config, path.dirname) };
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          problems: [`it could not be read: ${String(error)}`],
          configFolder: Option.none<string>(),
        }),
      ),
    );

  const runOne = (checkout: string, anchor: SpecAnchor) =>
    Effect.gen(function* () {
      const { file, line } = parseSpecRef(anchor.specRef);
      const absolute = path.join(checkout, file);
      if (!(yield* exists(absolute))) {
        return yield* rejected(anchor, `spec file ${file} is not in the checkout`);
      }
      const pkg = yield* owningPackage(fs, checkout, path.dirname(absolute));
      const isE2e = anchor.specKind === "e2e";
      const { problems, configFolder } = isE2e
        ? yield* entryCheck(checkout, pkg, anchor, file, line)
        : { problems: [], configFolder: Option.none<string>() };
      const e2eCwd = Option.getOrElse(configFolder, () => checkout);
      const e2eRef = `${path.relative(e2eCwd, absolute)}${Option.match(line, { onNone: () => "", onSome: (n) => `:${n}` })}`;
      if (problems.length > 0) {
        return yield* rejected(anchor, `entry check of ${file} failed: ${problems.join("; ")}`);
      }
      const binary = isE2e ? "e2e" : "vp";
      const args = isE2e ? ["run", e2eRef, "--no-cache"] : ["test", "run", absolute];
      const shown = `${binary} ${args.join(" ")}`;
      const found = yield* firstExisting(
        [pkg, checkout].map((folder) => path.join(folder, "node_modules", ".bin", binary)),
      );
      return yield* Option.match(found, {
        onNone: () =>
          rejected(
            anchor,
            `command \`${shown}\` could not run: no ${binary} in node_modules/.bin of ${pkg} or ${checkout}`,
          ),
        onSome: (bin) =>
          Effect.flatMap(
            command.run({
              command: bin,
              args,
              cwd: isE2e ? e2eCwd : pkg,
              timeout: specRunTimeout,
            }),
            ({ exitCode, output }) =>
              exitCode === 0
                ? Effect.succeed<BehavioralSpecResult>(BehavioralSpecResult.Passed())
                : rejected(
                    anchor,
                    `command \`${shown}\` ${exitCode === null ? "timed out after 10 minutes (exit code null)" : `exited with code ${exitCode}`}\n${tail(output)}`,
                  ),
          ),
      });
    });

  /** Runs every spec of the view in order; the first rejection stops the run. */
  const run = Effect.fn("BehavioralSpecRunner.run")(function* (input: {
    readonly checkout: string;
    readonly view: WikiView;
  }) {
    return yield* Effect.reduce(
      specAnchorsOf(input.view),
      (): BehavioralSpecResult => BehavioralSpecResult.Passed(),
      (result, anchor) =>
        BehavioralSpecResult.$is("Rejected")(result)
          ? Effect.succeed(result)
          : runOne(input.checkout, anchor),
    );
  });

  return { run };
});

export class BehavioralSpecRunner extends Context.Service<
  BehavioralSpecRunner,
  Effect.Success<typeof make>
>()("memory-agent/goal-board/behavioral-spec-runner/BehavioralSpecRunner") {
  static readonly layer = Layer.effect(BehavioralSpecRunner, make);
}
