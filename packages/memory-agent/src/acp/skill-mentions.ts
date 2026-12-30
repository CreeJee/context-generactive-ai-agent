import { Array as Arr, Option, Order } from "effect";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";

/**
 * The skills a message names, in the order it first names each: `$<name>` as t3code's composer
 * writes a skill picked from its `$` menu, after a space or the start. A name may be followed by
 * punctuation or a Korean particle, but not by more of a name (`$review-old` is not `review`).
 */
const namedSkills = (text: string, skills: ReadonlyArray<string>) => {
  const longestFirst = Arr.sort(
    skills,
    Order.flip(Order.mapInput(Order.Number, (name: string) => name.length)),
  );
  const named = Array.from(
    text.matchAll(/(?<![^\s([{"'“‘])\$([^\s$]+)/gu),
    (match) => match[1] ?? "",
  ).flatMap((word) =>
    Option.toArray(
      Arr.findFirst(
        longestFirst,
        (name) => word.startsWith(name) && !/^[\w-]/u.test(word.slice(name.length)),
      ),
    ),
  );
  return Arr.dedupe(named);
};

/** What the engine page's `/skill` sends in front of the user's request, for one skill. */
const readFirst = (name: string) =>
  i18n._(
    msg({
      message: `"${name}" skill을 read_skill로 읽고 그 지침을 따르십시오.`,
      comment:
        "Sent to the model as the user's words, in front of a message that names a skill picked from the editor's skill menu. {name} is the skill's name; read_skill is a tool name and stays as it is.",
    }),
  );

/**
 * The message with each of `skills` it names read first, one line a skill, then the message as
 * written. A message that names none of them, such as one with `$HOME` in a command, stays as it is.
 */
export const withNamedSkillsRead = ({
  text,
  skills,
}: {
  readonly text: string;
  readonly skills: ReadonlyArray<string>;
}) => {
  const named = namedSkills(text, skills);
  return named.length === 0 ? text : [...named.map(readFirst), "", text].join("\n");
};
