import { Effect, HashSet, Option } from "effect";
import { listGitNames } from "./git-names.ts";

/** Only ASCII case folding is the same in `git grep -i` and JavaScript. */
const isAscii = (text: string) => /^[\x20-\x7e]*$/.test(text);

/**
 * Project-relative files below `directory` whose content contains `query`, from `git grep` over
 * tracked and untracked (not ignored) files as they are on disk. Null when Git cannot answer
 * (not a work tree, git missing, or a case-insensitive query with non-ASCII letters), so the caller
 * searches every file instead. Lines are matched afterwards by the caller; this only narrows files.
 * More than `limit` matching files narrow nothing worth keeping, so that is null too.
 */
export const gitGrepFilesEffect = Effect.fnUntraced(function* (options: {
  readonly root: string;
  readonly directory: string;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly limit: number;
}) {
  const { root, directory, query, caseSensitive, limit } = options;
  if (query.includes("\n") || (!caseSensitive && !isAscii(query))) return null;
  const matched = yield* listGitNames({
    cwd: root,
    args: [
      "grep",
      "--untracked",
      "--no-color",
      "-z",
      "-l",
      "-F",
      ...(caseSensitive ? [] : ["-i"]),
      "-e",
      query,
      "--",
      directory,
    ],
    environment: { LANG: "C", GIT_PAGER: "cat" },
    limit,
  });
  // git grep exits 1 when nothing matched; any other failure leaves the search to the caller.
  return Option.match(
    Option.filter(matched, ({ exitCode }) =>
      Option.exists(exitCode, (code) => code === 0 || code === 1),
    ),
    { onNone: () => null, onSome: ({ names }) => HashSet.fromIterable(names) },
  );
});
