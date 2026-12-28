import { Effect, Match } from "effect";
import type {
  CallbackLoginRefused,
  SubscriptionOAuthError,
  OAuthProfileRejected,
} from "memory-agent";

/**
 * The refusal for each expected failure of a subscription account change, by tag; handlers pass
 * the table to `Effect.catchTags`. A rejected profile is refused with its reason. Keychain,
 * database and provider causes never leave the server.
 */
export const accountRefusal = {
  OAuthProfileRejected: ({ reason }: OAuthProfileRejected) => Effect.fail({ error: reason }),
  OAuthProfileStoreFailed: () => Effect.fail({ error: "account_store_unavailable" } as const),
  SubscriptionOAuthError: ({ code }: SubscriptionOAuthError) =>
    Effect.fail({
      error: code === "login_in_progress" ? code : "account_login_failed",
    } as const),
  /** A pasted callback URL; the provider's OAuth code is the only part of it answered. */
  CallbackLoginRefused: ({ reason }: CallbackLoginRefused) =>
    Effect.fail(
      Match.valueTags(reason, {
        InvalidUrl: () => ({ error: "invalid_callback_url" }) as const,
        StateMismatch: () => ({ error: "callback_state_mismatch" }) as const,
        NotPending: () => ({ error: "login_not_pending" }) as const,
        AlreadyCompleted: () => ({ error: "login_already_completed" }) as const,
        ProviderDenied: ({ providerCode }) =>
          providerCode === null
            ? ({ error: "login_denied" } as const)
            : ({ error: "login_denied", reason: providerCode } as const),
        LoginFailed: () => ({ error: "account_login_failed" }) as const,
      }),
    ),
};
