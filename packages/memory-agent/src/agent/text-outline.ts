import { Array as Arr, Option, Order } from "effect";

/**
 * A long tool result as the model reads it in place of the whole: its start, its end and an
 * outline of the elements it names, each at the offset read_tool_result reads it from. Made from
 * the text's own shape, without a model: markup that names its elements (an `id` or
 * `data-node-id`, with a `name` or `data-name`, as Figma's metadata and design code do) and the
 * functions code declares. Text with neither is sent as its start and end.
 */

const headCharacters = 6_000;
const tailCharacters = 1_500;
const outlineCharacters = 6_000;
const nameCharacters = 60;

/** An element or function the outline names, where its line starts. */
interface Entry {
  readonly offset: number;
  readonly indent: number;
  readonly label: string;
}

const elementLine = /^(\s*)<([A-Za-z][\w.:-]*)\b(.*)$/u;
// `data-node-id` and `data-name` match too: a word boundary follows their hyphen.
const idAttribute = /\bid="([^"]+)"/u;
const nameAttribute = /\bname="([^"]*)"/u;
const functionLine = /^(\s*)(?:export\s+(?:default\s+)?)?function\s+([A-Za-z_$][\w$]*)/u;

const shownName = (name: string) =>
  JSON.stringify(name.length <= nameCharacters ? name : `${name.slice(0, nameCharacters)}…`);

const elementEntry = (line: string, offset: number): Option.Option<Entry> =>
  Option.flatMap(
    Option.fromNullishOr(elementLine.exec(line)),
    ([, indent = "", tag = "", rest = ""]) =>
      Option.map(Option.fromNullishOr(idAttribute.exec(rest)?.[1]), (id) => ({
        offset: offset + indent.length,
        indent: indent.length,
        label: [
          tag,
          id,
          ...Option.toArray(
            Option.map(Option.fromNullishOr(nameAttribute.exec(rest)?.[1]), shownName),
          ),
        ].join(" "),
      })),
  );

const functionEntry = (line: string, offset: number): Option.Option<Entry> =>
  Option.map(Option.fromNullishOr(functionLine.exec(line)), ([, indent = "", name = ""]) => ({
    offset: offset + indent.length,
    indent: indent.length,
    label: `function ${name}`,
  }));

/** The elements and functions of `text`, in order. */
const entriesOf = (text: string) => {
  const lines = text.split("\n");
  const offsets = Arr.scan(lines, 0, (offset, line) => offset + line.length + 1);
  return Arr.getSomes(
    Arr.zipWith(lines, offsets, (line, offset) =>
      Option.orElse(elementEntry(line, offset), () => functionEntry(line, offset)),
    ),
  );
};

const omitted = (count: number, which: string) =>
  count === 0
    ? []
    : [`(${count} ${which} elements are not listed: search the full result for an id or name.)`];

/**
 * The outline of `entries` that fits {@link outlineCharacters}: every level down to the deepest
 * that fits, or the first entries of the top level when even that does not.
 */
const outlineOf = (entries: Arr.NonEmptyReadonlyArray<Entry>) => {
  const levels = Arr.sort(Arr.dedupe(Arr.map(entries, (entry) => entry.indent)), Order.Number);
  const lineOf = (entry: Entry) =>
    `${"  ".repeat(levels.indexOf(entry.indent))}@${entry.offset} ${entry.label}`;
  const down = (deepest: number) => entries.filter((entry) => entry.indent <= deepest).map(lineOf);
  const length = (lines: ReadonlyArray<string>) =>
    lines.reduce((sum, line) => sum + line.length + 1, 0);
  return Option.match(
    Arr.findFirst(Arr.reverse(levels), (deepest) => length(down(deepest)) <= outlineCharacters),
    {
      onSome: (deepest) => {
        const lines = down(deepest);
        return [...lines, ...omitted(entries.length - lines.length, "deeper")];
      },
      onNone: () => {
        const top = down(Arr.headNonEmpty(levels));
        const fitting = Arr.takeWhile(
          Arr.scan(top, 0, (sum, line) => sum + line.length + 1).slice(1),
          (sum) => sum <= outlineCharacters,
        ).length;
        return [...top.slice(0, fitting), ...omitted(entries.length - fitting, "more")];
      },
    },
  );
};

/** The start and the end a preview keeps, each cut at a line when one is near. */
const headOf = (text: string) => {
  const line = text.lastIndexOf("\n", headCharacters);
  return text.slice(0, line > headCharacters / 2 ? line : headCharacters);
};
const tailOf = (text: string) => {
  const start = text.length - tailCharacters;
  const line = text.indexOf("\n", start);
  return text.slice(line !== -1 && line < start + tailCharacters / 2 ? line + 1 : start);
};

/** The preview of `text`, which is longer than its start and end together. */
export const textPreview = (text: string) => {
  const head = headOf(text);
  const tail = tailOf(text);
  const left = text.length - head.length - tail.length;
  return Arr.match(entriesOf(text), {
    onEmpty: () =>
      [
        head,
        `… ${left} characters are left out here: read them by offset or search for what you need …`,
        tail,
      ].join("\n"),
    onNonEmpty: (entries) =>
      [
        head,
        `… ${left} characters are left out here: the outline below says where each element starts …`,
        tail,
        "",
        "Outline of the full result, each element at the offset to read it from:",
        ...outlineOf(entries),
      ].join("\n"),
  });
};
