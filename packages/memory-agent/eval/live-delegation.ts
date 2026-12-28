import { runNativeEffect } from "../src/runtime/native-effect.ts";
import { Array as Arr, Console, Result, Function as EffectFunction } from "effect";
import { isTruthy } from "../src/truthy.ts";
// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { Context, FileSystem, MutableRef, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import { nodePlatform, nodePlatformLayer } from "../src/runtime/node-platform.ts";
// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.
import { path } from "../src/runtime/synchronous-path.ts";
const { join } = path;
import { DateTime, Clock, Effect, Layer, ManagedRuntime, Schedule, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { Prompt } from "effect/ai";
import { AgUiEvent } from "../src/loop/chunks.ts";
import { ApiUsage } from "../src/agent/api-usage.ts";
import { RunStore } from "../src/loop/store.ts";
import { messageText } from "../src/agent/compaction.ts";
import { GlobalConfig } from "../src/config/global-config.ts";
import { defaultStorageRoot } from "../src/config/storage-root.ts";
import { memoryAgentLayer } from "../src/layers.ts";
import { Projects } from "../src/projects/projects.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import {
  AuthConnectionState,
  type CatalogTarget,
  type ModelRun,
  type ModelSelection,
  type ProviderId,
} from "../src/providers/contracts.ts";
import { SubscriptionProviderRegistry } from "../src/providers/subscriptions.ts";
import { storedOAuthProfiles } from "./stored-profiles.ts";
import { providerProtocols } from "../src/oauth/protocol.ts";
import { createSubscriptionOAuthClient, OAuthKeychain } from "../src/oauth/validation-harness.ts";
import { createSubscriptionProvider } from "../src/providers/subscription-provider.ts";
import { createSubscriptionRuntime } from "../src/providers/subscription-runtime.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import { Subagents } from "../src/subagents/subagents.ts";
import { fakeEmbedderLayer } from "../src/testing/fake-embedder.ts";
import { inProcessChatApi } from "../src/testing/chat-api.ts";
import { pilotGuarded, pilotStopped, type PilotRequest } from "./pilot-guard.ts";
import { exceedsRequestTokenBudget } from "./request-token-budget.ts";

// Explicit live pilot over synthetic files only. Never writes the user's config or project.
// This comparison changes parent guidance only; it is not a benchmark of old runtime behavior.
const stringifyJson = <A>(value: A, _replacer?: null, space?: number) =>
  Result.getOrThrow(
    Schema.encodeResult(Schema.fromJsonString(Schema.Unknown, { space: space ?? 0 }))(value),
  );

class PilotFailed extends Schema.TaggedError<PilotFailed, { readonly brand: unique symbol }>()(
  "PilotFailed",
  { message: Schema.String },
) {}

const Selection = Schema.Struct({
  provider: Schema.Literal("openai"),
  model: Schema.NonEmptyString,
  reasoningEffort: Schema.NonEmptyString,
});
// Synchronous codec at the native DTO/SQLite boundary; validation failures remain with the boundary caller.
const selection = EffectFunction.flow(
  Schema.decodeResult(Schema.fromJsonString(Selection)),
  Result.getOrThrow,
)(
  await nodePlatform.runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      Effect.flatMap(defaultStorageRoot, (root) => fs.readFileString(join(root, "config.json"))),
    ),
  ),
);
const oauth = ManagedRuntime.make(
  OAuthKeychain.keychain.pipe(Layer.provideMerge(nodePlatformLayer)),
);
const client = await oauth.runPromise(
  Effect.gen(function* () {
    const vault = yield* OAuthKeychain;
    const selectedProfile = (yield* storedOAuthProfiles(selection.provider)).find(
      (profile) => profile.selected,
    )?.id;
    // A stored profile id is always a valid keychain slot id.
    const store = isTruthy(selectedProfile)
      ? yield* Effect.orDie(vault.profileStore(selectedProfile))
      : vault.store;
    return yield* createSubscriptionOAuthClient({ protocol: providerProtocols.openai, store });
  }),
);
const baseline = `You can delegate with run_subagent, optionally to a named helper. A child sees only the task and uses the same workspace, model and permissions. Dispatch returns immediately. Retrieve its report with get_subagent_reports before relying on it.`;
const Busy = Schema.Struct({ busy: Schema.Finite });
/**
 * Until the session's children and the follow-ups they started are over: a child's report can
 * reach the parent only in its completion follow-up, after the first run ended. A status change is
 * marked delivered once the run that told it ended, so none may wait.
 */
const delegatedWorkEnded = (sessionId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`SELECT
        (SELECT count(*) FROM agent_run_attempts a JOIN work_tasks t ON t.id = a.task_id
         WHERE t.origin_session_id = ${sessionId}
           AND a.status IN ('queued', 'running', 'waiting', 'blocked'))
        + (SELECT count(*) FROM chat_runs WHERE thread_id = ${sessionId} AND status = 'running')
        + (SELECT count(*) FROM orchestrator_notifications n
           WHERE n.session_id = ${sessionId} AND n.sender = 'task'
             AND json_extract(n.payload, '$._tag') = 'TaskStatus' AND n.state = 'waiting') AS busy`.pipe(
      Effect.flatMap((rows) => Schema.decodeUnknownEffect(Busy)(rows[0])),
      Effect.repeat({ schedule: Schedule.spaced("1 second"), while: ({ busy }) => busy > 0 }),
    ),
  );
const totalCalls = MutableRef.make(0);
const estimatedInputTokens = MutableRef.make(0);

// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const arm = Effect.fn("eval.arm")(function* (variant: "baseline-guidance" | "optimized-guidance") {
  const platform = yield* Layer.build(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));
  const fs = Context.get(platform, FileSystem.FileSystem);
  const crypto = Context.get(platform, SecureRandom.SecureRandom);
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "delegation-live-eval-" });
  const projectRoot = join(base, "project");
  const home = join(base, "home");
  yield* fs.makeDirectory(projectRoot);
  yield* fs.makeDirectory(home);
  yield* fs.writeFileString(
    join(projectRoot, "main.ts"),
    "export const mainTotal = [2, 3, 5].reduce((sum, x) => sum + x, 0);\n",
  );
  yield* fs.writeFileString(
    join(projectRoot, "child.ts"),
    "export const childTotal = [7, 11].reduce((sum, x) => sum + x, 0);\n",
  );
  const observations: { at: number; child: boolean; toolCalls: readonly string[] }[] = [];
  /**
   * Within the pilot's budget, records who asks and which tools the conversation called so far,
   * and gives the parent the baseline guidance in that arm.
   */
  const observed = ({ selection: selected, prompt, estimate }: PilotRequest) =>
    Effect.gen(function* () {
      if (selected.provider !== "openai") return yield* pilotStopped("openai_pilot_only");
      if (
        MutableRef.get(totalCalls) >= 24 ||
        MutableRef.get(estimatedInputTokens) + estimate.estimatedTokens > 200_000 ||
        exceedsRequestTokenBudget(estimate, 30_000)
      )
        return yield* pilotStopped("delegation_pilot_budget_exceeded");
      MutableRef.increment(totalCalls);
      MutableRef.update(estimatedInputTokens, (tokens) => tokens + estimate.estimatedTokens);
      const child = prompt.content.some(
        (message) => message.role === "system" && message.content.includes("You are a subagent"),
      );
      const calls = prompt.content.flatMap((message) =>
        message.role === "assistant"
          ? message.content.flatMap((part) => (part.type === "tool-call" ? [part.name] : []))
          : [],
      );
      observations.push({ at: yield* Clock.currentTimeMillis, child, toolCalls: calls });
      return variant === "baseline-guidance" && !child
        ? Prompt.fromMessages(
            prompt.content.map((message) =>
              message.role === "system" &&
              message.content.startsWith("You can delegate with run_subagent")
                ? Prompt.systemMessage({ content: baseline })
                : message,
            ),
          )
        : prompt;
    });
  const registry = Layer.effect(
    ProviderRegistry,
    Effect.gen(function* () {
      const upstream = yield* ProviderRegistry;
      const { subscriptionDependencies: _nativeDependencies, ...fallback } = upstream;
      const config = yield* GlobalConfig;
      const openai = yield* createSubscriptionProvider({
        protocol: providerProtocols.openai,
        config,
        client: { ...client, startLogin: client.startLogin() },
      });
      const openaiRuntime = createSubscriptionRuntime("openai", client, openai.contextWindow);
      return {
        ...fallback,
        get: (provider: ProviderId) =>
          provider === "openai" ? Effect.succeed(openai) : upstream.get(provider),
        configurationOf: (chosen: CatalogTarget) =>
          chosen.provider === "openai" ? Effect.succeed(openai) : upstream.configurationOf(chosen),
        runtime: (chosen: ModelSelection) =>
          Effect.map(
            chosen.provider === "openai" ? Effect.succeed(openaiRuntime) : upstream.runtime(chosen),
            (service) => ({
              ...service,
              model: (selected: ModelSelection, run: ModelRun) =>
                Effect.map(
                  service.model(selected, run),
                  pilotGuarded({ selection: selected, check: observed }),
                ),
            }),
          ),
      };
    }),
  ).pipe(Layer.provide(SubscriptionProviderRegistry));
  const servicesContext = yield* Layer.build(
    memoryAgentLayer(join(base, "storage"), {
      providerRegistry: registry,
      embedder: fakeEmbedderLayer,
      interpretAutomatically: false,
      summarizeAutomatically: false,
      importsWatching: false,
      importsHome: home,
      skillsHome: home,
      skillsBuiltin: join(home, "builtin"),
      sweepSecrets: false,
    }),
  );
  const services = yield* Effect.provideContext(
    Effect.gen(function* () {
      yield* (yield* GlobalConfig).update(selection);
      const provider = yield* (yield* ProviderRegistry).get(selection.provider);
      if (!AuthConnectionState.$is("signed-in")(yield* provider.auth.status))
        return yield* PilotFailed.make({ message: "pilot_not_signed_in" });
      const projects = yield* Projects;
      const initial = yield* projects.add(projectRoot);
      const project = yield* projects.setPermissionMode(initial.id, "full");
      const session = yield* (yield* Sessions).create(project.id);
      return {
        chat: yield* inProcessChatApi,
        runStore: yield* RunStore,
        children: yield* Subagents,
        usage: yield* ApiUsage,
        session,
      };
    }),
    servicesContext,
  );
  const started = DateTime.toEpochMillis(DateTime.nowUnsafe());
  const prompt = `Audit two independent files without modifying them. Delegate child.ts to one subagent; its task must first run the finite command node -e 'setTimeout(()=>console.log("ready"),10000)' and then read child.ts and report childTotal. You personally read main.ts and calculate mainTotal while the child runs. Retrieve and review the child's report before giving both totals. Do not change the Goal or Plan. Do not create another delegation to poll.`;
  const events = yield* Effect.provideContext(
    services.chat
      .run({
        params: { session: services.session.id },
        payload: {
          runId: yield* crypto.uuidV4(),
          messages: [{ id: yield* crypto.uuidV4(), role: "user", content: prompt }],
        },
      })
      .pipe(Effect.flatMap(Stream.runCollect)),
    servicesContext,
  );
  const errors = events.flatMap(({ data }) => (AgUiEvent.guards.RUN_ERROR(data) ? [data] : []));
  if (errors.length > 0) throw new Error(`pilot_run_failed: ${stringifyJson(errors)}`);
  yield* Effect.provideContext(delegatedWorkEnded(services.session.id), servicesContext);
  const messages = yield* services.runStore.thread(services.session.id);
  const last = messages.findLast((message) => message.role === "assistant");
  const answer = last === undefined ? "" : messageText(last);
  const calls = messages.flatMap((message) =>
    message.role === "assistant" ? (message.toolCalls ?? []) : [],
  );
  const children = yield* services.children.statuses(services.session.id, Option.none());
  const independent = observations.some(
    (observation) =>
      !observation.child &&
      observation.toolCalls.includes("read_file") &&
      children.some(
        (child) => child.createdAt <= observation.at && child.updatedAt > observation.at,
      ),
  );
  return {
    variant,
    selection,
    durationMs: DateTime.toEpochMillis(DateTime.nowUnsafe()) - started,
    independentWorkBeforeChildCompletion: independent,
    reportCalls: Arr.countBy(calls, (call) => call.function.name === "get_subagent_reports"),
    toolCalls: calls.map((call) => call.function.name),
    correctTotals: answer.includes("10") && answer.includes("18"),
    answer,
    usage: yield* services.usage.byRootSession(services.session.id),
  };
}, Effect.scoped);
await runNativeEffect(
  Effect.flatMap(
    Effect.all([arm("baseline-guidance"), arm("optimized-guidance")], { concurrency: 1 }),
    (results) =>
      // Native stdout/stderr or SDK logging boundary preserves the existing output format.
      Console.log(
        stringifyJson(
          {
            results,
            totalCalls: MutableRef.get(totalCalls),
            estimatedInputTokens: MutableRef.get(estimatedInputTokens),
            note: "A serial two-arm pilot, not statistically significant. The preflight estimate is not billed usage.",
          },
          null,
          2,
        ),
      ),
  ),
);
