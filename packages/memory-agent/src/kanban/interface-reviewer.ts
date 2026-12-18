/**
 * The blind interface review of a Goal branch, run in the Goal's `.goal` checkout before the Goal
 * verifier: the reviewer sees only the changed files' declarations, never their code, the card's
 * words or anyone's excuses. Forbidden glossary exports reject with no model call; a wiki with
 * nothing in it or a change with no exports passes with none. Otherwise one tool-less,
 * history-less model call judges the declarations against the glossary, the domain rules and the
 * accepted ADRs.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Context, Data, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import { singleAnswer } from "../model/single-call.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import type { ModelSelection } from "../providers/contracts.ts";
import { extractDeclarations, type FileDeclaration } from "../resolver/declarations.ts";
import { checkGlossaryExports } from "../resolver/glossary-exports.ts";
import { AdrStatus, type WikiView } from "../wiki/contracts.ts";
import { VerdictFailure, type SpecCheckDetail } from "./failures.ts";

/** What the review decided: passed, or the verdict failure that holds the branch. */
export type InterfaceReview = Data.TaggedEnum<{
  Passed: {};
  NotPassed: { readonly failure: VerdictFailure };
}>;
export const InterfaceReview = Data.taggedEnum<InterfaceReview>();

/** The one model question of a review: a system prompt and a prompt, no tools and no history. */
export interface InterfaceReviewCall {
  readonly conversationModel: ModelSelection | null;
  readonly system: string;
  readonly prompt: string;
}

/** The model call failed or timed out. */
export class InterfaceReviewCallFailed extends Schema.TaggedError<
  InterfaceReviewCallFailed,
  { readonly brand: unique symbol }
>()("InterfaceReviewCallFailed", {}) {}

/** The answer's text, or none when no verifier model is chosen. */
export type InterfaceReviewAsk = (
  call: InterfaceReviewCall,
) => Effect.Effect<Option.Option<string>, InterfaceReviewCallFailed>;

const ReviewAnswer = Schema.Struct({
  passed: Schema.Boolean,
  summary: Schema.String,
  issues: Schema.Array(
    Schema.Struct({ path: Schema.String, symbol: Schema.String, reason: Schema.String }),
  ),
});
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewAnswer));

const reviewTimeoutMs = 5 * 60 * 1000;

export const interfaceReviewInstructions = `You review the public interface of a change against a project's domain wiki. You see only declaration signatures, never implementation code.
Check that the exported names and signatures fit the glossary's terms, the domain rules and the accepted architecture decisions. Judge only what the signatures show.
Answer with JSON alone: {"passed": boolean, "summary": string, "issues": [{"path": string, "symbol": string, "reason": string}]}.`;

const signatureOf = (files: ReadonlyArray<FileDeclaration>) =>
  files.map((file) => `// ${file.path}\n${file.declaration}`).join("\n\n");

const notPassed = (specCheck: SpecCheckDetail) =>
  InterfaceReview.NotPassed({
    failure: VerdictFailure.cases.Rejected.make({ note: specCheck.rejectionReason, specCheck }),
  });

const undecided = (failure: VerdictFailure) => InterfaceReview.NotPassed({ failure });

const isAccepted = AdrStatus.guards.accepted;

/** The prompt: declarations, glossary reverse mapping, unmapped exports, domain rules, ADRs. */
const interfaceReviewPrompt = (
  files: ReadonlyArray<FileDeclaration>,
  view: WikiView,
  canonical: ReadonlyArray<{ readonly codeTerm: string }>,
  unmapped: ReadonlyArray<{ readonly path: string; readonly symbol: string }>,
) => {
  const mapping = view.glossary
    .filter(({ value }) => canonical.some(({ codeTerm }) => codeTerm === value.codeTerm))
    .map(({ value: entry }) => `- ${entry.codeTerm} -> ${entry.domainTerm}: ${entry.meaning}`);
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
    `# Glossary (codeTerm -> domainTerm: meaning)\n${mapping.join("\n") || "(none)"}`,
    `# Exports with no glossary term\n${unmapped.map(({ path, symbol }) => `- ${path}: ${symbol}`).join("\n") || "(none)"}`,
    `# Domain pages and rules\n${pages.join("\n\n") || "(none)"}`,
    `# Accepted ADRs\n${adrs.join("\n\n") || "(none)"}`,
  ].join("\n\n");
};

/** Reviews already extracted declarations against the effective wiki view. */
export const reviewDeclarations = Effect.fn("InterfaceReviewer.reviewDeclarations")(function* (
  ask: InterfaceReviewAsk,
  input: {
    readonly files: ReadonlyArray<FileDeclaration>;
    readonly view: WikiView;
    readonly conversationModel: ModelSelection | null;
  },
) {
  const exporting = input.files.filter((file) => file.exports.length > 0);
  const check = checkGlossaryExports({
    files: exporting.map((file) => ({
      path: file.path,
      exports: file.exports.map((name) => ({ name, kind: "value" as const })),
    })),
    glossary: input.view.glossary.map(({ value }) => value),
  });
  const wikiEmpty =
    input.view.domainPages.length === 0 &&
    input.view.adrs.length === 0 &&
    input.view.glossary.length === 0;
  if (check.forbidden.length > 0) {
    const offending = exporting.filter((file) =>
      check.forbidden.some((hit) => hit.path === file.path),
    );
    return notPassed({
      check: "interface",
      specSummary: `Exports use forbidden glossary synonyms: ${check.forbidden.map((hit) => `${hit.path}: ${hit.symbol}`).join(", ")}`,
      extractedSignature: signatureOf(offending),
      rejectionReason: check.forbidden
        .map(
          (hit) =>
            `${hit.symbol} (${hit.path}) uses "${hit.matchedForbidden}"; the glossary term for ${hit.domainTerm} is ${hit.canonicalCodeTerm}.`,
        )
        .join("\n"),
    });
  }
  if (wikiEmpty || exporting.length === 0) return InterfaceReview.Passed();
  const answered = yield* ask({
    conversationModel: input.conversationModel,
    system: interfaceReviewInstructions,
    prompt: interfaceReviewPrompt(exporting, input.view, check.canonical, check.unmapped),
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
                ? InterfaceReview.Passed()
                : notPassed({
                    check: "interface",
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

const makeWith = (ask: InterfaceReviewAsk) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return {
      /** Reviews the `.goal` checkout's changes against `targetBranch` under the wiki `view`. */
      review: Effect.fn("InterfaceReviewer.review")(function* (input: {
        readonly checkout: string;
        readonly targetBranch: string;
        readonly view: WikiView;
        readonly conversationModel?: ModelSelection | null;
      }) {
        const files = yield* extractDeclarations(input.checkout, input.targetBranch).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.option,
        );
        return yield* Option.match(files, {
          onNone: () => Effect.succeed(undecided(VerdictFailure.cases.Unavailable.make({}))),
          onSome: (found) =>
            reviewDeclarations(ask, {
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
  const ask: InterfaceReviewAsk = (call) =>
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
      Effect.mapError(() => InterfaceReviewCallFailed.make({})),
    );
  return ask;
});

/** Blind `.d.ts` interface review of a Goal branch before its verifier. */
export class InterfaceReviewer extends Context.Service<
  InterfaceReviewer,
  Effect.Success<ReturnType<typeof makeWith>>
>()("memory-agent/kanban/interface-reviewer/InterfaceReviewer") {
  static readonly layer = Layer.effect(
    InterfaceReviewer,
    Effect.flatMap(singleAnswerAsk, makeWith),
  ).pipe(Layer.provide(NodeCrypto.layer));

  /** A reviewer on a given ask, for tests that script the model. */
  static readonly layerWith = (ask: InterfaceReviewAsk) =>
    Layer.effect(InterfaceReviewer, makeWith(ask));
}
