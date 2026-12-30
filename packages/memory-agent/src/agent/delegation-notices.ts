import { Effect } from "effect";
import type { SecureRandom } from "effect/crypto";
import type { StoredMessage } from "../chat-store/schema.ts";
import { asRunFailed, type RunHook } from "../runs/run.ts";
import type { EngineMessagesToModel } from "../sessions/model-notices.ts";
import {
  hasDelegationNotices,
  heardBy,
  noticesMessage,
  toldIn,
  type DelegationNotices,
} from "./model-notice.ts";

/**
 * What a parent session has not been told of: its agent delegations' status changes, and the ends of
 * the background tasks an older version ran. Both wait in the engine's notices
 * (sender `task`).
 */
export const delegationNotices = (services: {
  readonly notices: EngineMessagesToModel["Service"];
  readonly crypto: SecureRandom.SecureRandom["Service"];
}) => {
  const { notices, crypto } = services;
  /** Those `conversation` does not tell yet, as the message builders read them. */
  const untold = (sessionId: string, conversation: ReadonlyArray<StoredMessage>) =>
    Effect.map(
      notices.untoldDelegationNotices(sessionId, toldIn(conversation).told),
      (entries): DelegationNotices => ({
        delegations: entries.flatMap(({ id, payload }) =>
          payload._tag === "DelegationStatus" ? [{ ...payload, id }] : [],
        ),
        background: entries.flatMap(({ payload }) =>
          payload._tag === "BackgroundEnd" ? [payload] : [],
        ),
      }),
    );
  return {
    untold,
    /**
     * Before each model call of the run, the notices its conversation does not tell yet join
     * it as the engine's message. Once the run ended and saved its conversation, those it
     * delivered are marked delivered: all its conversation tells when it finished, else those the
     * model answered.
     */
    hookFor: (sessionId: string, runId: string): RunHook => ({
      joining: (_scope, conversation) =>
        untold(sessionId, conversation).pipe(
          Effect.flatMap((found) =>
            hasDelegationNotices(found)
              ? Effect.map(
                  Effect.flatMap(crypto.uuidV7(), noticesMessage(found)),
                  (message): StoredMessage[] => [message],
                )
              : Effect.succeed<StoredMessage[]>([]),
          ),
          Effect.mapError(asRunFailed),
        ),
      ended: (_scope, end, conversation) =>
        notices
          .heard(sessionId, runId, heardBy(end, conversation))
          .pipe(Effect.ignore({ log: "Warn" })),
    }),
  };
};
