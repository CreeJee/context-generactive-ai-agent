import { Console, Effect, Layer, ManagedRuntime, Schema } from "effect";
import { storedOAuthProfiles } from "./stored-profiles.ts";
import { nodePlatformLayer } from "../src/runtime/node-platform.ts";
import { anthropicSubscriptionUsageProbe } from "../src/oauth/subscription-usage-probe.ts";
import { providerProtocols } from "../src/oauth/protocol.ts";
import { createSubscriptionOAuthClient, OAuthKeychain } from "../src/oauth/subscription-oauth.ts";

// V1 evidence probe (docs/subscription-quota-research.md). Opens the user's app DB read-only, picks
// the single stored Anthropic profile and sends exactly one usage request through app code. Prints
// only secret-free names and statuses: never tokens, emails, response values or the DB path.

class ProbeDatabaseError extends Schema.TaggedError<
  ProbeDatabaseError,
  { readonly brand: unique symbol }
>()("ProbeDatabaseError", {
  cause: Schema.Defect(),
}) {}

const emailLike = /[^\s@]+@[^\s@]+/;
const safeLabel = (label: string) => (emailLike.test(label) ? "[email-like label]" : label);

const program = Effect.gen(function* () {
  const profiles = yield* storedOAuthProfiles("anthropic").pipe(
    Effect.mapError((cause) => ProbeDatabaseError.make({ cause })),
  );
  const candidates = profiles.map((profile) => ({
    id: profile.id,
    label: safeLabel(profile.label),
    selected: profile.selected,
  }));
  const [profile] = candidates;
  if (candidates.length !== 1 || profile === undefined)
    return yield* Console.log({ outcome: "not_called", reason: "candidate_count", candidates });
  // A stored profile id is always a valid keychain slot id.
  const store = yield* Effect.orDie((yield* OAuthKeychain).profileStore(profile.id));
  const client = yield* createSubscriptionOAuthClient({
    protocol: providerProtocols.anthropic,
    store,
  });
  const probe = yield* anthropicSubscriptionUsageProbe({ client }).pipe(
    Effect.map((result) => ({ outcome: "response", ...result })),
    Effect.catchTag("SubscriptionOAuthError", (error) =>
      Effect.succeed({
        outcome: "error",
        code: error.code,
        status: error.status,
        operation: error.operation,
        credentialStage: error.credentialStage,
        transportCode: error.transportCode,
      }),
    ),
  );
  yield* Console.log({ profile, ...probe });
});

const runtime = ManagedRuntime.make(
  OAuthKeychain.keychain.pipe(Layer.provideMerge(nodePlatformLayer)),
);
await runtime.runPromise(program).finally(() => runtime.dispose());
