import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { OAuthAccountRejected, OAuthAccountStoreFailed } from "memory-agent";
import { accountRefusal } from "./account-failures";

describe("account failures", () => {
  it.effect("refuses a typed account rejection with its reason", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.fail(
        OAuthAccountRejected.make({ reason: "oauth_account_in_use" }),
      ).pipe(
        Effect.catchTags({ OAuthAccountRejected: accountRefusal.OAuthAccountRejected }),
        Effect.flip,
      );
      expect(refused).toStrictEqual({ error: "oauth_account_in_use" });
    }),
  );

  it.effect("refuses a keychain failure with a fixed code, never its text", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.fail(
        OAuthAccountStoreFailed.make({
          operation: "keychain",
          cause: new Error("keychain item /Users/someone/token"),
        }),
      ).pipe(
        Effect.catchTags({ OAuthAccountStoreFailed: accountRefusal.OAuthAccountStoreFailed }),
        Effect.flip,
      );
      expect(refused).toStrictEqual({ error: "account_store_unavailable" });
    }),
  );
});
