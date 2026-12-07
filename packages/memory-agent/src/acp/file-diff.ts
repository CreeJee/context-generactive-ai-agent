import type { Diff } from "@agentclientprotocol/sdk";
import { Function as EffectFunction, Match, Option, Schema } from "effect";
import { path } from "../runtime/synchronous-path.ts";
import { deleteFileInput, editFileInput, writeFileInput } from "../tools/files.ts";

/**
 * A call that changes one project file, by its tool: the tools of `fileChangeToolNames`
 * (`tools/definitions.ts`) with the arguments they take.
 */
export const FileChange = Schema.TaggedUnion({
  write_file: writeFileInput.fields,
  edit_file: editFileInput.fields,
  delete_file: deleteFileInput.fields,
});
export type FileChange = typeof FileChange.Type;
type FileEdit = (typeof FileChange.cases.edit_file)["Type"];

/** A file as the model reads it: its text with secrets hidden, and the sha256 of its bytes. */
export interface FileText {
  readonly text: string;
  readonly sha256: string;
}

const decodeWrite = Schema.decodeUnknownOption(Schema.fromJsonString(writeFileInput));
const decodeEdit = Schema.decodeUnknownOption(Schema.fromJsonString(editFileInput));
const decodeDelete = Schema.decodeUnknownOption(Schema.fromJsonString(deleteFileInput));

/** The file change a call asks for; none for another tool or arguments its tool would refuse. */
export const fileChangeOf: {
  (argumentsJson: string): (name: string) => Option.Option<FileChange>;
  (name: string, argumentsJson: string): Option.Option<FileChange>;
} = EffectFunction.dual(2, (name: string, argumentsJson: string): Option.Option<FileChange> =>
  Match.value(name).pipe(
    Match.when("write_file", () =>
      Option.map(decodeWrite(argumentsJson), (args) => FileChange.cases.write_file.make(args)),
    ),
    Match.when("edit_file", () =>
      Option.map(decodeEdit(argumentsJson), (args) => FileChange.cases.edit_file.make(args)),
    ),
    Match.when("delete_file", () =>
      Option.map(decodeDelete(argumentsJson), (args) => FileChange.cases.delete_file.make(args)),
    ),
    Match.orElse(() => Option.none<FileChange>()),
  ),
);

/**
 * The absolute path of the changed file when it lies inside `root`, the folder the conversation
 * runs in. A call that names a file elsewhere gets no diff: the file tools refuse it anyway.
 */
export const changedPath: {
  (root: string): (change: FileChange) => Option.Option<string>;
  (change: FileChange, root: string): Option.Option<string>;
} = EffectFunction.dual(2, (change: FileChange, root: string): Option.Option<string> => {
  const absolute = path.resolve(root, change.path);
  const below = path.relative(root, absolute);
  return below === "" ||
    below === ".." ||
    below.startsWith(`..${path.sep}`) ||
    path.isAbsolute(below)
    ? Option.none()
    : Option.some(absolute);
});

/**
 * Whether the file is the one the change starts from: the change names the sha256 it was read
 * with, which the tool checks before it writes too.
 */
const startsFrom = (change: FileChange, file: FileText) =>
  change.expectedSha256 !== undefined && file.sha256 === change.expectedSha256;

/**
 * Its text and replacement as edit_file uses them on `text`: in a file with CRLF line ends, an edit
 * written with plain newlines is matched with CRLF.
 */
const spelled = (text: string, edit: FileEdit) => {
  const crlf = text.includes("\r\n") && !edit.oldText.includes("\r\n");
  return {
    find: crlf ? edit.oldText.replaceAll("\n", "\r\n") : edit.oldText,
    replacement: crlf ? edit.newText.replaceAll("\n", "\r\n") : edit.newText,
  };
};

/** The text edit_file makes of `text`; none where it would refuse, as its old text does not match. */
const edited = (text: string, edit: FileEdit): Option.Option<string> => {
  const { find, replacement } = spelled(text, edit);
  const occurrences = text.split(find).length - 1;
  return occurrences === 0 || (occurrences > 1 && edit.replaceAll !== true)
    ? Option.none()
    : Option.some(text.replaceAll(find, () => replacement));
};

/**
 * The text before an edit, read back from the text it left. Only where its new text occurs once:
 * that one place is where the edit wrote it.
 */
const unedited = (text: string, edit: FileEdit): Option.Option<string> => {
  const { find, replacement } = spelled(text, edit);
  const at = text.indexOf(replacement);
  return edit.replaceAll === true ||
    replacement.length === 0 ||
    at < 0 ||
    text.indexOf(replacement, at + 1) >= 0
    ? Option.none()
    : Option.some(`${text.slice(0, at)}${find}${text.slice(at + replacement.length)}`);
};

/**
 * What the change would make of its file, as ACP diff content: the whole file before and after,
 * so an editor places the change. `current` is the file the change starts from (the run waits for
 * an answer, or the read matched `expectedSha256`); a change of an existing file has no diff
 * without it.
 */
export const proposedDiff = (options: {
  readonly change: FileChange;
  readonly path: string;
  readonly current: Option.Option<FileText>;
}): Option.Option<Diff> => {
  const { current } = options;
  const diff = (oldText: string | null, newText: string): Diff => ({
    path: options.path,
    oldText,
    newText,
  });
  return FileChange.match(options.change, {
    // Without a sha256 the tool only creates the file.
    write_file: ({ content, expectedSha256 }) =>
      expectedSha256 === undefined
        ? Option.some(diff(null, content))
        : Option.map(current, (file) => diff(file.text, content)),
    edit_file: (edit) =>
      Option.flatMap(current, (file) =>
        Option.map(edited(file.text, edit), (newText) => diff(file.text, newText)),
      ),
    delete_file: () => Option.map(current, (file) => diff(file.text, "")),
  });
};

/**
 * What the change makes of its file, as far as the reads of the file prove it: the whole file
 * before and after, or none when that cannot be told exactly. `before` was read when the call's
 * arguments were complete, which can be after the tool already ran; `after` is read once it has,
 * and is none while it runs. A read is kept only where it proves itself: its sha256 is the
 * `expectedSha256` the tool checks, or the edit made of it is the file now. Else an edit is read
 * back from the file now.
 */
export const provenDiff = (options: {
  readonly change: FileChange;
  readonly path: string;
  readonly before: Option.Option<FileText>;
  readonly after: Option.Option<FileText>;
}): Option.Option<Diff> => {
  const { change, before, after } = options;
  const started = Option.filter(before, (file) => startsFrom(change, file));
  const diff = (oldText: string, newText: string): Diff => ({
    path: options.path,
    oldText,
    newText,
  });
  return FileChange.match(change, {
    write_file: () => proposedDiff({ change, path: options.path, current: started }),
    delete_file: () => proposedDiff({ change, path: options.path, current: started }),
    edit_file: (edit) => {
      const isNow = (newText: string) =>
        Option.isSome(started) || Option.exists(after, (now) => now.text === newText);
      return Option.orElse(
        Option.flatMap(before, (file) =>
          Option.map(Option.filter(edited(file.text, edit), isNow), (newText) =>
            diff(file.text, newText),
          ),
        ),
        () =>
          Option.flatMap(after, (now) =>
            Option.map(unedited(now.text, edit), (oldText) => diff(oldText, now.text)),
          ),
      );
    },
  });
};
