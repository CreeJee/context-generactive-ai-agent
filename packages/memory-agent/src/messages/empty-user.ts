import { HashSet, Predicate } from "effect";
const textMessageFields = HashSet.fromIterable(["id", "role", "content", "createdAt", "metadata"]);

/** Only the confirmed empty text shape is disposable; preserve media and unknown payloads. */
export function isEmptyUserText<Content>(message: {
  readonly role: string;
  readonly content?: Content;
}): boolean {
  return (
    message.role === "user" &&
    Predicate.isString(message.content) &&
    message.content === "" &&
    Object.keys(message).every((key) => HashSet.has(textMessageFields, key))
  );
}
