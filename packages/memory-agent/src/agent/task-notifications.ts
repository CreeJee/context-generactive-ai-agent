import { Effect } from "effect";
import type { SecureRandom } from "effect/crypto";
import type { StoredMessage } from "../chat-store/schema.ts";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import type { OrchestratorNotifications } from "../sessions/orchestrator-notifications.ts";
import {
  hasTaskNotifications,
  heardBy,
  notificationsMessage,
  toldIn,
  type TaskNotifications,
} from "./orchestrator-message.ts";

/**
 * What a parent session has not been told of: its Work Trace tasks' status changes, and the ends of
 * the background tasks an older version ran. Both wait in the orchestrator's notifications
 * (sender `task`).
 */
export const taskNotifications = (services: {
  readonly notifications: OrchestratorNotifications["Service"];
  readonly crypto: SecureRandom.SecureRandom["Service"];
}) => {
  const { notifications, crypto } = services;
  /** Those `conversation` does not tell yet, as the message builders read them. */
  const untold = (sessionId: string, conversation: ReadonlyArray<StoredMessage>) =>
    Effect.map(
      notifications.untoldTaskNotifications(sessionId, toldIn(conversation).told),
      (entries): TaskNotifications => ({
        tasks: entries.flatMap(({ id, payload }) =>
          payload._tag === "TaskStatus" ? [{ ...payload, id }] : [],
        ),
        background: entries.flatMap(({ payload }) =>
          payload._tag === "BackgroundEnd" ? [payload] : [],
        ),
      }),
    );
  return {
    untold,
    /**
     * Before each model call of the run, the notifications its conversation does not tell yet join
     * it as the orchestrator's message. Once the run ended and saved its conversation, those it
     * delivered are marked delivered: all its conversation tells when it finished, else those the
     * model answered.
     */
    hookFor: (sessionId: string, runId: string): RunHook => ({
      joining: (_scope, conversation) =>
        untold(sessionId, conversation).pipe(
          Effect.flatMap((found) =>
            hasTaskNotifications(found)
              ? Effect.map(
                  Effect.flatMap(crypto.uuidV7(), notificationsMessage(found)),
                  (message): StoredMessage[] => [message],
                )
              : Effect.succeed<StoredMessage[]>([]),
          ),
          Effect.mapError(asRunFailed),
        ),
      ended: (_scope, end, conversation) =>
        notifications
          .heard(sessionId, runId, heardBy(end, conversation))
          .pipe(Effect.ignore({ log: "Warn" })),
    }),
  };
};
