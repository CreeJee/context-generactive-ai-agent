import {
  ModelUnavailable,
  type AgentModelRuntime,
  type ModelSelection,
} from "../src/providers/contracts.ts";
import { Clock, Context, Effect, Exit, FileSystem, Layer, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import { GlobalConfig } from "../src/config/global-config.ts";
import { StorageRoot } from "../src/config/storage-root.ts";
import { Database } from "../src/db/database.ts";
import { OAuthProfiles } from "../src/oauth/accounts.ts";
import { OAuthKeychain } from "../src/oauth/subscription-oauth.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import { SubscriptionProviderRegistry } from "../src/providers/subscriptions.ts";
import { withOAuthTestPlatform, withTestPlatform } from "./support/platform.ts";

const selection = { provider: "openai", model: "gpt-5", reasoningEffort: "low" } as const;
/** A run's model, pinned until `release` or the test's scope ends. */
const pinned = Effect.fnUntraced(function* (
  runtime: AgentModelRuntime,
  runId: string,
  chosen: ModelSelection = selection,
) {
  const scope = yield* Scope.make();
  const release = Scope.close(scope, Exit.void);
  yield* Effect.addFinalizer(() => release);
  const { model } = yield* Scope.provide(
    runtime.model(chosen, { threadId: "thread", runId, cacheRetention: "none" }),
    scope,
  );
  return { model, release };
});
/** Two signed-in local accounts; each one's access token is its name. */
const accounts = {
  first: "00000000-0000-4000-8000-000000000001",
  second: "00000000-0000-4000-8000-000000000002",
} as const;
const temporary = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "subscription-dependencies-" });
}).pipe(withTestPlatform);

/**
 * The account-bound registry over two signed-in accounts, the first selected. `requests` holds each
 * request's authorization, and `opened` each account whose credentials were read.
 */
const accountRegistry = Effect.gen(function* () {
  const requests: string[] = [];
  /** The provider's servers: each account's catalog window, and one streamed reply. */
  const fetch: typeof globalThis.fetch = (url, init) => {
    const authorization = new Headers(init?.headers).get("authorization")!;
    requests.push(authorization);
    return Promise.resolve(
      (url instanceof Request ? url.url : url.toString()).includes("/models")
        ? Response.json({
            models: [
              { slug: "gpt-5", context_window: authorization === "Bearer first" ? 111 : 222 },
            ],
          })
        : new Response(
            'data: {"type":"response.output_text.delta","delta":"reply"}\n\ndata: {"type":"response.completed"}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          ),
    );
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.stubGlobal("fetch", fetch)),
    () => Effect.sync(() => vi.unstubAllGlobals()),
  );
  const memory = yield* OAuthKeychain;
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.forEach(
    Object.entries(accounts),
    ([name, id]) =>
      Effect.flatMap(memory.profileStore(id), (store) =>
        store.write("openai", {
          accessToken: name,
          refreshToken: "fixture",
          expiresAt: now + 60_000,
        }),
      ),
    { discard: true, concurrency: 1 },
  );
  const opened: string[] = [];
  const keychain = OAuthKeychain.of({
    store: memory.store,
    profileStore: (id) =>
      Effect.andThen(
        Effect.sync(() => opened.push(id)),
        memory.profileStore(id),
      ),
  });

  const storage = yield* temporary;
  const database = yield* Layer.build(Database.layer(":memory:"));
  const sql = Context.get(database, SqlClient.SqlClient);
  yield* sql`INSERT INTO oauth_profiles(id, provider, label, selected, created_at)
          VALUES (${accounts.first}, 'openai', 'first', 1, 0),
            (${accounts.second}, 'openai', 'second', 0, 1)`;
  const services = yield* Layer.build(
    SubscriptionProviderRegistry.pipe(
      Layer.provideMerge(OAuthProfiles.layer),
      Layer.provide(Layer.succeedContext(database)),
      Layer.provide(GlobalConfig.layer.pipe(Layer.provide(StorageRoot.layer(storage)))),
      Layer.provide(Layer.succeed(OAuthKeychain, keychain)),
    ),
  );
  return {
    registry: Context.get(services, ProviderRegistry),
    profiles: Context.get(services, OAuthProfiles),
    requests,
    opened,
  };
});

it.live("a run keeps the account it started on, and a switch reaches only the runs after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { registry, profiles, requests, opened } = yield* accountRegistry;
      const runtime = yield* registry.runtime(selection);
      const anthropic = { ...selection, provider: "anthropic" } as const;
      expect(yield* Effect.flip(pinned(runtime, "refused", anthropic))).toEqual(
        ModelUnavailable.make(anthropic),
      );
      expect(opened).toEqual([]);
      const provider = yield* registry.get("openai");
      yield* provider.models.list;
      expect(runtime.contextWindow("gpt-5")).toBe(111);
      const first = yield* pinned(runtime, "run-0");
      yield* profiles.select("openai", accounts.second);
      expect(runtime.contextWindowKnown?.("gpt-5")).toBe(false);
      yield* provider.models.list;
      expect(runtime.contextWindow("gpt-5")).toBe(222);
      const second = yield* pinned(runtime, "run-1");
      const third = yield* pinned(runtime, "run-2");
      requests.length = 0;
      yield* Effect.forEach(
        [first, second, third],
        ({ model }) =>
          Effect.map(model.generateText({ prompt: "hello" }), (reply) =>
            expect(reply.text).toBe("reply"),
          ),
        { discard: true, concurrency: 1 },
      );
      expect(requests).toEqual(["Bearer first", "Bearer second", "Bearer second"]);
      expect(yield* profiles.inUse("openai", accounts.first)).toBe(true);
      expect(yield* profiles.inUse("openai", accounts.second)).toBe(true);
      yield* first.release;
      yield* second.release;
      expect(yield* profiles.inUse("openai", accounts.first)).toBe(false);
      expect(yield* profiles.inUse("openai", accounts.second)).toBe(true);
      yield* third.release;
      expect(yield* profiles.inUse("openai", accounts.second)).toBe(false);
    }),
  ).pipe(withOAuthTestPlatform),
);

it.live(
  "a selection that names its account runs on that account, and on the selected one once it is gone",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, profiles, requests } = yield* accountRegistry;
        const runtime = yield* registry.runtime(selection);
        const named = yield* pinned(runtime, "run-0", { ...selection, account: accounts.second });
        const gone = yield* pinned(runtime, "run-1", {
          ...selection,
          account: "00000000-0000-4000-8000-000000000003",
        });
        requests.length = 0;
        yield* Effect.forEach(
          [named, gone],
          ({ model }) => Effect.asVoid(model.generateText({ prompt: "hello" })),
          { discard: true, concurrency: 1 },
        );
        expect(requests).toEqual(["Bearer second", "Bearer first"]);
        expect(yield* profiles.inUse("openai", accounts.second)).toBe(true);
        yield* named.release;
        expect(yield* profiles.inUse("openai", accounts.second)).toBe(false);
      }),
    ).pipe(withOAuthTestPlatform),
);
