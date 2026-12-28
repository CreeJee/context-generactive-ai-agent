import {
  Array as Arr,
  DateTime,
  Effect,
  Function as EffectFunction,
  HashSet,
  Option,
} from "effect";
import { type StoredMessage, StoredUserMessage } from "../chat-store/schema.ts";

/**
 * What a chat request adds to the thread on the Effect AI loop (docs/effect-ai-migration.md step
 * 4). The thread holds the conversation, so the page sends only its new user statement: the answers and
 * tool results were written by runs and are already stored.
 */

/** The user messages of a request as the thread keeps them, each with the time the server received it. */
export const pageStatements = (messages: ReadonlyArray<typeof StoredUserMessage.Type>) =>
  Effect.map(DateTime.now, (now) =>
    messages.map((message) =>
      StoredUserMessage.make({ ...message, createdAt: DateTime.formatIso(now) }),
    ),
  );

/** The stored thread with the statements it does not hold yet. Stored messages stay as they were saved. */
export const withPageStatements: {
  (
    statements: ReadonlyArray<typeof StoredUserMessage.Type>,
  ): (stored: ReadonlyArray<StoredMessage>) => Array<StoredMessage>;
  (
    stored: ReadonlyArray<StoredMessage>,
    statements: ReadonlyArray<typeof StoredUserMessage.Type>,
  ): Array<StoredMessage>;
} = EffectFunction.dual(
  2,
  (
    stored: ReadonlyArray<StoredMessage>,
    statements: ReadonlyArray<typeof StoredUserMessage.Type>,
  ) => {
    const held = HashSet.fromIterable(
      Arr.getSomes(stored.map((message) => Option.fromNullishOr(message.id))),
    );
    return [
      ...stored,
      ...statements.filter(
        ({ id: statementId }) =>
          !Option.exists(Option.fromNullishOr(statementId), (id) => HashSet.has(held, id)),
      ),
    ];
  },
);
