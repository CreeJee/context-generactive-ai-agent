/**
 * The blind wiki rule verification of a Goal branch, run in the Goal's `.goal` worktree before the Goal
 * verifier: the reviewer sees only the changed files' declarations, never their code, the Goal task's
 * words or anyone's excuses. An added export with a forbidden name rejects with no model call; a wiki with
 * nothing in it or a change with no exports passes with none. Otherwise one tool-less,
 * history-less model call judges the declarations against the vocabulary, the domain rules and the
 * accepted ADRs.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Context, Data, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import { singleAnswer } from "../model/single-call.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import type { ModelSelection } from "../providers/contracts.ts";
import { extractDeclarations, type FileDeclaration } from "../code-analysis/declarations.ts";
import { checkVocabularyExports } from "../code-analysis/vocabulary-exports.ts";
import { AdrStatus, type WikiView } from "../wiki/contracts.ts";
import { VerdictFailure, type SpecVerificationDetail } from "./goal-task-failure-reasons.ts";

/** What the review decided: passed, or the verdict failure that holds the branch. */
export type WikiRuleVerification = Data.TaggedEnum<{
  Passed: {};
  NotPassed: { readonly failure: VerdictFailure };
}>;
export const WikiRuleVerification = Data.taggedEnum<WikiRuleVerification>();

/** The one model question of a review: a system prompt and a prompt, no tools and no history. */
export interface WikiRuleVerificationCall {
  readonly conversationModel: ModelSelection | null;
  readonly system: string;
  readonly prompt: string;
}

/** The model call failed or timed out. */
export class WikiRuleVerificationCallFailed extends Schema.TaggedError<
  WikiRuleVerificationCallFailed,
  { readonly brand: unique symbol }
>()("WikiRuleVerificationCallFailed", {}) {}

/** The answer's text, or none when no verifier model is chosen. */
export type WikiRuleVerificationAsk = (
  call: WikiRuleVerificationCall,
) => Effect.Effect<Option.Option<string>, WikiRuleVerificationCallFailed>;

const ReviewAnswer = Schema.Struct({
  passed: Schema.Boolean,
  summary: Schema.String,
  issues: Schema.Array(
    Schema.Struct({ path: Schema.String, symbol: Schema.String, reason: Schema.String }),
  ),
});
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewAnswer));

const reviewTimeoutMs = 5 * 60 * 1000;

const wikiRuleVerificationInstructions = `You review the public interface of a change against a project's domain wiki. You see only declaration signatures, never implementation code.
Check that the exported names and signatures fit the vocabulary, the domain rules and the accepted architecture decisions. Judge only what the signatures show.
Answer with JSON alone: {"passed": boolean, "summary": string, "issues": [{"path": string, "symbol": string, "reason": string}]}.`;

const signatureOf = (files: ReadonlyArray<FileDeclaration>) =>
  files.map((file) => `// ${file.path}\n${file.declaration}`).join("\n\n");

const notPassed = (specVerification: SpecVerificationDetail) =>
  WikiRuleVerification.NotPassed({
    failure: VerdictFailure.cases.Rejected.make({
      note: specVerification.rejectionReason,
      specVerification,
    }),
  });

const undecided = (failure: VerdictFailure) => WikiRuleVerification.NotPassed({ failure });

const isAccepted = AdrStatus.guards.accepted;

/** The prompt: declarations, vocabulary reverse mapping, unmapped exports, domain rules, ADRs. */
const wikiRuleVerificationPrompt = (
  files: ReadonlyArray<FileDeclaration>,
  view: WikiView,
  unmapped: ReadonlyArray<{ readonly path: string; readonly symbol: string }>,
) => {
  const mapping = view.vocabularyEntries.map(
    ({ value: entry }) => `- ${entry.englishName} -> ${entry.koreanName}: ${entry.meaning}`,
  );
  const pages = view.domainPages.map(({ value: page }) =>
    [
      `## ${page.title} (${page.slug})`,
      page.summary,
      ...page.rules.map((rule) => `- ${rule.ruleId}: ${rule.body}`),
    ].join("\n"),
  );
  const adrs = view.adrs
    .filter(({ value }) => isAccepted(value.status))
    .map(
      ({ value: adr }) =>
        `## ${adr.adrId} ${adr.title}\nDecision: ${adr.decision}\nInvariants:\n${adr.invariants.map((line) => `- ${line}`).join("\n")}`,
    );
  return [
    `# Declarations\n${signatureOf(files)}`,
    `# Vocabulary (English name -> Korean name: meaning)\n${mapping.join("\n") || "(none)"}`,
    `# Added exports with no vocabulary entry\n${unmapped.map(({ path, symbol }) => `- ${path}: ${symbol}`).join("\n") || "(none)"}`,
    `# Domain pages and rules\n${pages.join("\n\n") || "(none)"}`,
    `# Accepted ADRs\n${adrs.join("\n\n") || "(none)"}`,
  ].join("\n\n");
};

/** Reviews already extracted declarations against the effective wiki view. */
export const verifyDeclarations = Effect.fn("WikiRuleVerifier.verifyDeclarations")(function* (
  ask: WikiRuleVerificationAsk,
  input: {
    readonly files: ReadonlyArray<FileDeclaration>;
    readonly view: WikiView;
    readonly conversationModel: ModelSelection | null;
  },
) {
  const exporting = input.files.filter((file) => file.exports.length > 0);
  const check = checkVocabularyExports({
    files: exporting.map(({ path, addedExports }) => ({ path, exports: addedExports })),
    vocabularyEntries: input.view.vocabularyEntries.map(({ value }) => value),
  });
  const wikiEmpty =
    input.view.domainPages.length === 0 &&
    !input.view.adrs.some(({ value }) => isAccepted(value.status)) &&
    input.view.vocabularyEntries.length === 0;
  if (check.forbidden.length > 0) {
    const offending = exporting.filter((file) =>
      check.forbidden.some((hit) => hit.path === file.path),
    );
    return notPassed({
      verification: "wiki_rule",
      specSummary: `Exports use forbidden vocabulary synonyms: ${check.forbidden.map((hit) => `${hit.path}: ${hit.symbol}`).join(", ")}`,
      extractedSignature: signatureOf(offending),
      rejectionReason: check.forbidden
        .map(
          (hit) =>
            `${hit.symbol} (${hit.path}) uses "${hit.matchedForbidden}"; the vocabulary's English name for ${hit.koreanName} is ${hit.englishName}.`,
        )
        .join("\n"),
    });
  }
  if (wikiEmpty || exporting.length === 0) return WikiRuleVerification.Passed();
  const answered = yield* ask({
    conversationModel: input.conversationModel,
    system: wikiRuleVerificationInstructions,
    prompt: wikiRuleVerificationPrompt(exporting, input.view, check.unmapped),
  }).pipe(Effect.option);
  return Option.match(answered, {
    onNone: () => undecided(VerdictFailure.cases.Unavailable.make({})),
    onSome: (text) =>
      Option.match(text, {
        onNone: () => undecided(VerdictFailure.cases.ModelSelectionRequired.make({})),
        onSome: (answer) =>
          Option.match(decodeAnswer(answer.match(/\{[\s\S]*\}/)?.[0] ?? ""), {
            onNone: () => undecided(VerdictFailure.cases.NoVerdict.make({})),
            onSome: (decoded) =>
              decoded.passed
                ? WikiRuleVerification.Passed()
                : notPassed({
                    verification: "wiki_rule",
                    specSummary: decoded.summary,
                    extractedSignature: signatureOf(exporting),
                    rejectionReason:
                      decoded.issues
                        .map((issue) => `${issue.symbol} (${issue.path}): ${issue.reason}`)
                        .join("\n") || decoded.summary,
                  }),
          }),
      }),
  });
});

const makeWith = (ask: WikiRuleVerificationAsk) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return {
      /** Reviews the `.goal` worktree's changes against `targetBranch` under the wiki `view`. */
      review: Effect.fn("WikiRuleVerifier.review")(function* (input: {
        readonly worktree: string;
        readonly targetBranch: string;
        readonly view: WikiView;
        readonly conversationModel?: ModelSelection | null;
      }) {
        const files = yield* extractDeclarations(input.worktree, input.targetBranch).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.option,
        );
        return yield* Option.match(files, {
          onNone: () => Effect.succeed(undecided(VerdictFailure.cases.Unavailable.make({}))),
          onSome: (found) =>
            verifyDeclarations(ask, {
              files: found,
              view: input.view,
              conversationModel: input.conversationModel ?? null,
            }),
        });
      }),
    };
  });

/** The default ask: the verifier role's model, a fresh thread id, cacheRetention "none". */
const singleAnswerAsk = Effect.gen(function* () {
  const active = yield* ActiveProvider;
  const crypto = yield* SecureRandom.SecureRandom;
  const ask: WikiRuleVerificationAsk = (call) =>
    active.selectedFor("verifier", call.conversationModel).pipe(
      Effect.flatMap((chosen) =>
        Option.match(Option.fromNullishOr(chosen), {
          onNone: () => Effect.succeed(Option.none<string>()),
          onSome: (selection) =>
            Effect.gen(function* () {
              const { services } = yield* active.resolve(selection);
              const threadId = yield* crypto.uuidV4();
              // singleAnswer sends one user message under one system prompt: no tools, no history.
              const answer = yield* singleAnswer({
                runtime: services.runtime,
                selection,
                threadId,
                system: call.system,
                prompt: call.prompt,
              });
              return Option.some(answer.text);
            }),
        }),
      ),
      Effect.timeout(reviewTimeoutMs),
      Effect.mapError(() => WikiRuleVerificationCallFailed.make({})),
    );
  return ask;
});

/** Blind `.d.ts` wiki rule verification of a Goal branch before its verifier. */
export class WikiRuleVerifier extends Context.Service<
  WikiRuleVerifier,
  Effect.Success<ReturnType<typeof makeWith>>
>()("memory-agent/goal-board/wiki-rule-verification/WikiRuleVerifier") {
  static readonly layer = Layer.effect(
    WikiRuleVerifier,
    Effect.flatMap(singleAnswerAsk, makeWith),
  ).pipe(Layer.provide(NodeCrypto.layer));

  /** A reviewer on a given ask, for tests that script the model. */
  static readonly layerWith = (ask: WikiRuleVerificationAsk) =>
    Layer.effect(WikiRuleVerifier, makeWith(ask));
}
