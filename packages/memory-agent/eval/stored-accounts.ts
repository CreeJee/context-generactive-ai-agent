import { DatabaseSync } from "node:sqlite";
import { Cause, Context, Effect, Layer } from "effect";
import { defaultStorageFolder } from "../src/settings/storage-folder.ts";
import { Database } from "../src/db/database.ts";
import { OAuthAccounts } from "../src/oauth/accounts.ts";
import type { OAuthProvider } from "../src/oauth/protocol.ts";
import { path } from "../src/runtime/synchronous-path.ts";

const readOnlyAccounts = OAuthAccounts.layer.pipe(
  Layer.provide(
    Database.over(
      Effect.acquireRelease(
        Effect.flatMap(defaultStorageFolder, (root) =>
          Effect.try({
            try: () => new DatabaseSync(path.join(root, "agent.db"), { readOnly: true }),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        ),
        (sqlite) => Effect.sync(() => sqlite.close()),
      ),
    ),
  ),
);

/** The user's stored subscription accounts, read from the engine database without writing to it. */
export const storedOAuthAccounts = Effect.fn("eval.storedOAuthAccounts")(function* (
  provider: OAuthProvider,
) {
  const services = yield* Layer.build(readOnlyAccounts);
  return yield* Context.get(services, OAuthAccounts).list(provider);
}, Effect.scoped);
