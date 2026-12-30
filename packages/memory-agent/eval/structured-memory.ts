import { NodeCrypto, NodeServices } from "@effect/platform-node";
import {
  Array as Arr,
  Clock,
  Config,
  Console,
  Effect,
  FileSystem,
  Layer,
  ManagedRuntime,
  Match,
  Path,
  Schema,
  Stream,
} from "effect";
import { defaultStorageFolder } from "../src/settings/storage-folder.ts";
import { memoryAgentLayer } from "../src/layers.ts";
import { readStructuredEvidence } from "../src/memory/evidence.ts";
import { storedOAuthAccounts } from "./stored-accounts.ts";
import { NormalizedStreamEvent, providerProtocols } from "../src/oauth/protocol.ts";
import { createSubscriptionOAuthClient, OAuthKeychain } from "../src/oauth/subscription-oauth.ts";
import { ModelSelection } from "../src/providers/contracts.ts";
import { toPrompt } from "../src/model/prompt.ts";
import { subscriptionBody } from "../src/model/subscription.ts";
import { Projects } from "../src/projects/projects.ts";
import { fakeEmbedderLayer } from "../src/testing/fake-embedder.ts";
import { MemoryToolScope, memoryRunTools } from "../src/tools/memory.ts";
import { MemorySearch } from "../src/memory/search.ts";
import { seedChainCases, seedEvidenceCases } from "./structured-memory-fixtures.ts";
import { evidenceNarrative } from "./evidence-narrative.ts";
import { estimateRequestTokens, exceedsRequestTokenBudget } from "./request-token-budget.ts";

class BenchmarkFailed extends Schema.TaggedError<
  BenchmarkFailed,
  { readonly brand: unique symbol }
>()("BenchmarkFailed", {
  reason: Schema.Literals(["configuration", "account", "fixture", "budget", "provider", "output"]),
}) {}

interface ReportedUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  cachedPromptTokens: number | null;
}

/** What one request streamed back: its answer text and the usage it reported. */
interface CompletedAnswer {
  readonly rawAnswer: string;
  readonly usage: ReportedUsage;
}

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const wire = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));
const Answer = Schema.Struct({
  value: Schema.String,
  explanation: Schema.String,
  evidence: Schema.Array(Schema.Struct({ id: Schema.String, quote: Schema.NonEmptyString })),
});
const baselineVariants = ["legacy-read", "legacy-read-trace", "structured-read"] as const;
const ablationVariants = [
  "structured-read",
  "structured-at-time",
  "structured-followup",
  "narrative-followup",
] as const;
const latestVariants = ["structured-read", "structured-latest", "structured-followup"] as const;
const repeats = 2;
const inputLimit = 6_000;
const outputLimit = 2_048;
const system =
  'Answer the question using only the supplied memory evidence. Distinguish user decisions from observations, applied changes from unconfirmed proposals, current scope from historical scope, and the target of each correction. An applied relation is a recorded interpretation, not independent proof. Do not guess missing values. Return only JSON: {"value":"literal configuration value or UNKNOWN","explanation":"brief reasoning","evidence":[{"id":"source memory entry id","quote":"exact supporting text from the supplied evidence"}]}. Use UNKNOWN if the requested value is not established, has been withdrawn without replacement, or remains unresolved. Give no more than 3 short quotes. Do not call tools.';

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const latestProtocol = process.argv.includes("--latest");
  const ablation = !latestProtocol && process.argv.includes("--ablation");
  const variants: readonly (
    | (typeof baselineVariants)[number]
    | (typeof ablationVariants)[number]
    | (typeof latestVariants)[number]
  )[] = latestProtocol ? latestVariants : ablation ? ablationVariants : baselineVariants;
  const output = yield* Config.String("MEMORY_EVIDENCE_OUTPUT").pipe(
    Config.withDefault(
      latestProtocol
        ? "/tmp/structured-memory-latest.json"
        : ablation
          ? "/tmp/structured-memory-ablation.json"
          : "/tmp/structured-memory-benchmark.json",
    ),
  );
  const live = process.argv.includes("--live");
  const selection = yield* fs
    .readFileString(path.join(yield* defaultStorageFolder, "config.json"))
    .pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ModelSelection))));
  // The installed subscription serializer's Anthropic max_tokens contract is known. Do not
  // invent an output-budget parameter for another provider or silently change the chosen model.
  if (selection.provider !== "anthropic")
    return yield* BenchmarkFailed.make({ reason: "configuration" });
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "memory-evidence-pilot-" });
  const projectRoot = path.join(base, "project");
  const home = path.join(base, "home");
  yield* fs.makeDirectory(projectRoot);
  yield* fs.makeDirectory(home);
  const services = yield* Layer.build(
    memoryAgentLayer(path.join(base, "storage"), {
      embedder: fakeEmbedderLayer,
      interpretAutomatically: false,
      summarizeAutomatically: false,
      importsHome: home,
      watchConversationImports: false,
      redactStoredSecrets: false,
      skillsHome: home,
      skillsBuiltin: path.join(home, "builtin"),
    }),
  );
  const seeded = yield* Effect.provideContext(
    Effect.gen(function* () {
      const project = yield* (yield* Projects).add(projectRoot);
      const seeded = yield* seedEvidenceCases(project.id);
      // The chain cases join only the latest-pointer protocol, so earlier reports still reproduce.
      const chains = latestProtocol ? yield* seedChainCases(project.id) : [];
      return { ...seeded, cases: [...seeded.cases, ...chains], projectId: project.id };
    }),
    services,
  );
  const traceTool = memoryRunTools({
    env: seeded.env,
    binding: { projectId: seeded.projectId, sessionId: "reader" },
    scope: MemoryToolScope.AllowedProjects({ others: [] }),
  }).find(({ tool }) => tool.name === "trace_evidence");
  // Freeze the question time after all fixture events, before any model requests.
  const questionAt = seeded.cases
    .flatMap((fixture) => fixture.sources.map((source) => source.createdAt))
    .toSorted()
    .at(-1)!;
  const snapshots = yield* Effect.forEach(
    seeded.cases,
    Effect.fnUntraced(function* (fixture) {
      const structured = yield* Effect.provideContext(
        readStructuredEvidence(fixture.root.id, 0, seeded.projectId, false),
        services,
      );
      if (structured === null) return yield* BenchmarkFailed.make({ reason: "fixture" });
      // Exactly the pre-PR read_evidence result; same source page and metadata.
      const { evidenceContext: _context, ...legacy } = structured;
      const trace = yield* Effect.fromNullishOr(traceTool).pipe(
        Effect.flatMap((found) => found.prepare({ id: fixture.root.id })),
        Effect.flatMap((run) => run({ toolCallId: `trace-${fixture.root.id}` })),
        Effect.mapError(() => BenchmarkFailed.make({ reason: "fixture" })),
      );
      // Exactly what find_memory attaches to this match; retrieval itself is not under test.
      const latest = yield* Effect.provideContext(
        Effect.flatMap(MemorySearch, (search) => search.latest(fixture.root.id)),
        services,
      );
      const followup =
        ablation || latestProtocol
          ? yield* Effect.forEach(
              Arr.dedupe(structured.evidenceContext.changes.map((change) => change.source.id)),
              Effect.fnUntraced(function* (id) {
                const page = yield* Effect.provideContext(
                  readStructuredEvidence(id, 0, seeded.projectId, false),
                  services,
                );
                if (page === null) return yield* BenchmarkFailed.make({ reason: "fixture" });
                return page;
              }),
              { concurrency: 1 },
            )
          : [];
      return yield* Effect.forEach(
        variants,
        Effect.fnUntraced(function* (variant) {
          const followsUp = variant === "structured-followup" || variant === "narrative-followup";
          const pages = followsUp ? [structured, ...followup] : [structured];
          const context =
            variant === "structured-latest"
              ? [
                  {
                    tool: "find_memory",
                    result: { id: fixture.root.id, snippet: structured.text, latest },
                  },
                  { tool: "read_evidence", result: structured },
                ]
              : variant === "legacy-read-trace"
                ? [
                    { tool: "read_evidence", result: legacy },
                    { tool: "trace_evidence", result: trace },
                  ]
                : variant === "legacy-read"
                  ? [{ tool: "read_evidence", result: legacy }]
                  : pages.map((result) => ({ tool: "read_evidence", result }));
          const contextText =
            variant === "narrative-followup"
              ? yield* evidenceNarrative(pages)
              : yield* encode(context);
          const questionTime =
            latestProtocol || (ablation && variant !== "structured-read")
              ? `Question asked at: ${questionAt}\n`
              : "";
          const content = `${questionTime}Question: ${fixture.question}\nMemory tool results:\n${contextText}`;
          const request = yield* Schema.decodeEffect(wire)(
            subscriptionBody({
              provider: "anthropic",
              selection,
              prompt: toPrompt([{ role: "user", content }], [system]),
              tools: [],
              promptCache: { retention: "none" },
            }),
          );
          const body = yield* Schema.encodeEffect(wire)({ ...request, max_tokens: outputLimit });
          const estimate = estimateRequestTokens(body, selection.model);
          if (exceedsRequestTokenBudget(estimate, inputLimit))
            return yield* BenchmarkFailed.make({ reason: "budget" });
          const included = Arr.countBy(fixture.support, ({ quote }) => contextText.includes(quote));
          return {
            fixture,
            variant,
            context,
            contextText,
            content,
            body,
            estimate,
            supportIncluded: included,
            supportTotal: fixture.support.length,
            fullSupport: included === fixture.support.length,
            toolCalls:
              variant === "legacy-read-trace" || variant === "structured-latest"
                ? 2
                : followsUp
                  ? pages.length
                  : 1,
          };
        }),
        { concurrency: 1 },
      );
    }),
    { concurrency: 1 },
  );
  const rows: Array<{
    case: string;
    variant: (typeof variants)[number];
    repeat: number;
    value: string;
    answer: typeof Answer.Type | null;
    rawAnswer: string;
    validOutput: boolean;
    correct: boolean;
    revokedValueUsed: boolean;
    supportIncluded: number;
    supportTotal: number;
    fullSupport: boolean;
    citedSupport: number;
    validCitations: number;
    citationCount: number;
    estimatedInputTokens: number;
    durationMs: number;
    usage: ReportedUsage;
  }> = [];
  const report = () => ({
    schemaVersion: 2,
    protocol: latestProtocol
      ? "latest-pointer"
      : ablation
        ? "time-followup-presentation"
        : "baseline-comparison",
    system,
    questionAt: ablation || latestProtocol ? questionAt : null,
    selection,
    live,
    repeats,
    maxRequests: seeded.cases.length * variants.length * repeats,
    inputTokenEstimateLimit: inputLimit,
    inputMargin: 1.25,
    maxOutputTokens: outputLimit,
    scope:
      "Synthetic fixed-candidate reading pilot; not retrieval or end-to-end agent accuracy. Follow-up reads, when enabled, are scripted, not chosen by the model. The latest arm adds the find_memory latest pointer of the fixed candidate, not a ranked search result.",
    snapshots: snapshots
      .flat()
      .map(
        ({
          fixture,
          variant,
          context,
          content,
          estimate,
          supportIncluded,
          supportTotal,
          fullSupport,
          toolCalls,
        }) => ({
          case: fixture.name,
          question: fixture.question,
          expected: fixture.expected,
          variant,
          context,
          content,
          estimate,
          support: fixture.support,
          sources: fixture.sources.map(({ id, kind, text }) => ({ id, kind, text })),
          supportIncluded,
          supportTotal,
          fullSupport,
          toolCalls,
        }),
      ),
    rows,
    summary: variants.map((variant) => {
      const selected = rows.filter((row) => row.variant === variant);
      return {
        variant,
        attempts: selected.length,
        correct: Arr.countBy(selected, (row) => row.correct),
        fullSupport: Arr.countBy(selected, (row) => row.fullSupport),
        supportIncluded: selected.reduce((sum, row) => sum + row.supportIncluded, 0),
        supportTotal: selected.reduce((sum, row) => sum + row.supportTotal, 0),
        citedSupport: selected.reduce((sum, row) => sum + row.citedSupport, 0),
        invalidOutputs: Arr.countBy(selected, (row) => !row.validOutput),
        revokedValueUsed: Arr.countBy(selected, (row) => row.revokedValueUsed),
      };
    }),
  });
  const save = Effect.fnUntraced(function* () {
    yield* fs.writeFileString(output, yield* encode(report()));
  });
  yield* save();
  if (!live)
    return yield* Console.log(
      `Prepared ${snapshots.flat().length} contexts; no model requests. ${output}`,
    );

  const account = yield* storedOAuthAccounts("anthropic").pipe(
    Effect.mapBoth({
      onSuccess: (accounts) => accounts.find((entry) => entry.selected),
      onFailure: () => BenchmarkFailed.make({ reason: "account" }),
    }),
  );
  if (account === undefined) return yield* BenchmarkFailed.make({ reason: "account" });
  const vault = yield* OAuthKeychain;
  const client = yield* createSubscriptionOAuthClient({
    protocol: providerProtocols.anthropic,
    // A stored account id is always a valid keychain slot id.
    store: yield* Effect.orDie(vault.accountStore(account.id)),
  });
  // Serial execution, balanced arm order, a per-request timeout and a fixed request count.
  // Save every completed answer; transport errors stop the run and never become wrong answers.
  // Each repeat runs every case once per variant, the arm order rotating with the case and repeat.
  const schedule = Array.from({ length: repeats }, (_, repeat) => repeat).flatMap((repeat) =>
    snapshots.flatMap((arms, index) =>
      variants.map((_, position) => ({
        repeat,
        arm: arms[(index + repeat + position) % variants.length],
      })),
    ),
  );
  /** The answer text and the latest usage the provider reported, one stream event at a time. */
  const answered = (
    completed: CompletedAnswer,
    event: NormalizedStreamEvent,
  ): Effect.Effect<CompletedAnswer, BenchmarkFailed> =>
    Match.value(event).pipe(
      Match.tag("text", (text) =>
        Effect.succeed({ ...completed, rawAnswer: completed.rawAnswer + text.text }),
      ),
      Match.tag("usage", (usage) =>
        Effect.succeed({
          ...completed,
          usage: {
            promptTokens: usage.promptTokens ?? completed.usage.promptTokens,
            completionTokens: usage.completionTokens ?? completed.usage.completionTokens,
            cachedPromptTokens: usage.cachedPromptTokens ?? completed.usage.cachedPromptTokens,
          },
        }),
      ),
      Match.tag("error", () => Effect.fail(BenchmarkFailed.make({ reason: "provider" }))),
      Match.orElse(() => Effect.succeed(completed)),
    );
  yield* Effect.forEach(
    schedule,
    Effect.fnUntraced(function* ({ repeat, arm }) {
      const started = yield* Clock.currentTimeMillis;
      const completed = yield* client.stream(arm.body).pipe(
        Stream.mapError(() => BenchmarkFailed.make({ reason: "provider" })),
        Stream.runFoldEffect(
          (): CompletedAnswer => ({
            rawAnswer: "",
            usage: { promptTokens: null, completionTokens: null, cachedPromptTokens: null },
          }),
          answered,
        ),
        Effect.timeout("90 seconds"),
      );
      const answer = yield* Schema.decodeEffect(Schema.fromJsonString(Answer))(
        completed.rawAnswer.trim(),
      ).pipe(Effect.catchTag("SchemaError", () => Effect.succeed(null)));
      const value = answer?.value.trim().toUpperCase() ?? "";
      const valid = (answer?.evidence ?? []).filter(
        (citation) =>
          arm.fixture.sources.some(
            (source) => source.id === citation.id && source.text.includes(citation.quote),
          ) && arm.contextText.includes(citation.quote),
      );
      const citedSupport = Arr.countBy(arm.fixture.support, (required) =>
        valid.some(
          (citation) => citation.id === required.id && citation.quote.includes(required.quote),
        ),
      );
      rows.push({
        case: arm.fixture.name,
        variant: arm.variant,
        repeat,
        value,
        answer,
        ...completed,
        validOutput: answer !== null,
        correct: value === arm.fixture.expected,
        revokedValueUsed: arm.fixture.revoked.includes(value),
        supportIncluded: arm.supportIncluded,
        supportTotal: arm.supportTotal,
        fullSupport: arm.fullSupport,
        citedSupport,
        validCitations: valid.length,
        citationCount: answer?.evidence.length ?? 0,
        estimatedInputTokens: arm.estimate.estimatedTokens,
        durationMs: (yield* Clock.currentTimeMillis) - started,
      });
      yield* save();
      yield* Console.log(
        `${rows.length}/${seeded.cases.length * variants.length * repeats} ${arm.fixture.name} ${arm.variant}: ${value === arm.fixture.expected ? "correct" : "incorrect"}`,
      );
    }),
    { discard: true, concurrency: 1 },
  );
  yield* Console.log(yield* encode(report().summary));
});

const runtime = ManagedRuntime.make(
  OAuthKeychain.keychain.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);
await runtime.runPromise(Effect.scoped(program)).finally(() => runtime.dispose());
