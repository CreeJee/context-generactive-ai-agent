import { Array as Arr, Function as EffectFunction, HashSet, Iterable, Option } from "effect";
import { isCredentialPath } from "../files/paths.ts";
import { path } from "../runtime/synchronous-path.ts";

/**
 * What a sh script would do, judged from its text before it runs. Nothing here runs the script or
 * reads the file system, and nothing here reads sh as a shell would: each check is an allowlist
 * that answers the careful way for any text it cannot read.
 *
 * - {@link looksOnly}: the script only looks, so it runs without asking.
 * - {@link runsArguments}: the script runs its arguments as a command, so one approval of it
 *   would cover any command.
 * - {@link pathsLeaving}: the paths a script names outside the folders it may change.
 * - {@link gitStateChange}: a `git` step that is not known to leave the repository as it is.
 *
 * What a `true` from `looksOnly` does not promise: a program the repository's git settings name
 * (`core.fsmonitor`, a diff driver) runs with read-only git commands too, and what a name on
 * `PATH` points to is not looked at.
 */

/**
 * One word of a command: as written, with its quotes taken off, and that text with `_` for every
 * quoted character the shell would otherwise expand.
 */
interface Word {
  readonly raw: string;
  readonly text: string;
  readonly expanding: string;
}
/** One command: a pipe's part, as its words. */
type Piece = ReadonlyArray<Word>;

/**
 * sh parts words at spaces, tabs and line ends only: a carriage return is a letter of its word, so
 * `a\r#` starts no comment.
 */
const tokenPattern =
  /(?<single>'[^']*')|(?<double>"(?:[^"\\]|\\[\s\S])*")|(?<escape>\\[\s\S])|(?<step>&&|\|\||\$\(|[;\n&()`])|(?<pipe>\|)|(?<space>[ \t]+)|(?<comment>(?<![^ \t\n;|&()`])#[^\n]*)|(?<bare>(?:[^ \t\n'"\\;|&()`$]|\$(?!\())+)|(?<stray>[\s\S])/gu;

type Token =
  | { readonly kind: "text"; readonly raw: string; readonly text: string }
  | { readonly kind: "step" | "pipe" | "space" | "stray" };

const tokenOf = (match: RegExpMatchArray): Token => {
  const raw = match[0];
  const groups = match.groups ?? {};
  return groups["single"] !== undefined || groups["double"] !== undefined
    ? { kind: "text", raw, text: raw.slice(1, -1) }
    : groups["escape"] !== undefined
      ? { kind: "text", raw, text: raw.slice(1) }
      : groups["bare"] !== undefined
        ? { kind: "text", raw, text: raw }
        : groups["step"] !== undefined
          ? { kind: "step" }
          : groups["pipe"] !== undefined
            ? { kind: "pipe" }
            : groups["stray"] !== undefined
              ? { kind: "stray" }
              : { kind: "space" };
};

/** The runs of `items` between the ones that are breaks. */
const splitOn = <A>(
  items: ReadonlyArray<A>,
  isBreak: (item: A) => boolean,
): ReadonlyArray<ReadonlyArray<A>> =>
  Arr.chop(items, (rest) => {
    const [run, after] = Arr.splitWhere(rest, isBreak);
    return [run, after.slice(1)];
  });

/** The characters the shell expands into names. */
const expandingCharacters = /[*?[{$]/gu;

const wordOf = (tokens: ReadonlyArray<Token>): Word => {
  const texts = tokens.flatMap((token) => (token.kind === "text" ? [token] : []));
  return {
    raw: texts.map(({ raw }) => raw).join(""),
    text: texts.map(({ text }) => text).join(""),
    expanding: texts
      .map(({ raw, text }) => (raw === text ? text : text.replace(expandingCharacters, "_")))
      .join(""),
  };
};

/** Redirections that write nowhere; a script is read without them. */
const quietRedirections = /(^|[ \t\n])(?:2>\/dev\/null|>\/dev\/null|2>&1)(?=[ \t\n]|$)/gu;
const withoutQuietRedirections = (script: string) => script.replace(quietRedirections, "$1");

/**
 * A script's commands in the order written. Steps end at a line's end, `;`, `&&`, `||`, `&` and
 * the edges of `( … )`, `$( … )` and backticks; a step's commands are its pipe's parts. A quote
 * left open, or a lone backslash, makes the script `unreadable`.
 */
const scan = (script: string) => {
  const tokens = Array.from(withoutQuietRedirections(script).matchAll(tokenPattern), tokenOf);
  const words = (piece: ReadonlyArray<Token>) =>
    splitOn(piece, (token) => token.kind === "space").flatMap((word) =>
      Arr.isReadonlyArrayNonEmpty(word) ? [wordOf(word)] : [],
    );
  const pieces = (step: ReadonlyArray<Token>) =>
    splitOn(step, (token) => token.kind === "pipe").flatMap((piece) => {
      const command = words(piece);
      return Arr.isReadonlyArrayNonEmpty(command) ? [command] : [];
    });
  return {
    steps: splitOn(tokens, (token) => token.kind === "step").flatMap((step) => {
      const commands = pieces(step);
      return Arr.isReadonlyArrayNonEmpty(commands) ? [commands] : [];
    }),
    unreadable: tokens.some((token) => token.kind === "stray"),
  };
};

const texts = (piece: Piece) => piece.map(({ text }) => text);

/** How a program's arguments are judged. */
type ArgumentRule = (args: ReadonlyArray<string>) => boolean;

const anyArguments: ArgumentRule = () => true;
const noArguments: ArgumentRule = (args) => args.length === 0;
/**
 * Whether an argument gives one of these long options. Programs also take the beginning of a long
 * option (`--out=x` for `--output=x`), so an argument that could be cut short from one counts too.
 */
const givesOption = (arg: string, options: ReadonlyArray<string>) => {
  const name = arg.split("=")[0] ?? "";
  return options.some(
    (option) => arg.startsWith(option) || (/^--./u.test(name) && option.startsWith(name)),
  );
};
const givesNone =
  (...options: ReadonlyArray<string>): ArgumentRule =>
  (args) =>
    !args.some((arg) => givesOption(arg, options));
/** A short option written alone (`-o`) or with others (`-no`). */
const hasShortOption = (args: ReadonlyArray<string>, letters: string) =>
  args.some(
    (arg) =>
      /^-[^-]/u.test(arg) && Array.from(letters).some((letter) => arg.slice(1).includes(letter)),
  );
const both =
  (...rules: ReadonlyArray<ArgumentRule>): ArgumentRule =>
  (args) =>
    rules.every((rule) => rule(args));
const startsWithOneOf =
  (...firsts: ReadonlyArray<string>): ArgumentRule =>
  (args) =>
    firsts.some((first) => args[0] === first);

const lookup = <A>(table: Readonly<Record<string, A>>, name: string): Option.Option<A> =>
  Option.fromNullishOr(Object.entries(table).find(([key]) => key === name)?.[1]);

const programName = /^[A-Za-z0-9._+-]+$/u;
const isProgramName = (word: string) => programName.test(word);

/** The arguments with which `git branch` only lists. */
export const gitBranchListArguments = HashSet.make(
  "-a",
  "-r",
  "-v",
  "-vv",
  "--all",
  "--remotes",
  "--list",
  "--show-current",
  "--no-color",
);

/** Options that make `git branch` list, and read its other arguments as patterns or a commit. */
const gitBranchFilters = HashSet.make(
  "--list",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
);
const listsBranches: ArgumentRule = (args) => {
  const filters = (arg: string) => HashSet.has(gitBranchFilters, arg.split("=")[0] ?? "");
  const lists = (arg: string) =>
    filters(arg) ||
    HashSet.has(gitBranchListArguments, arg) ||
    ["--format=", "--sort="].some((start) => arg.startsWith(start));
  return (
    args.every(lists) ||
    (args.some(filters) && args.every((arg) => lists(arg) || !arg.startsWith("-")))
  );
};

/** Arguments that make a read-only git subcommand write a file or run a program. */
const gitWritingArgument = (subcommand: string, args: ReadonlyArray<string>) =>
  args.some((arg) => givesOption(arg, ["--output", "--ext-diff"])) ||
  (subcommand === "grep" &&
    (hasShortOption(args, "O") || args.some((arg) => givesOption(arg, ["--open-files-in-pager"]))));

/**
 * Arguments that make git read every file of a folder, the ignored ones too, as `grep -r` does:
 * a credential file among them has a name no check here sees.
 */
const gitUntrackedArgument = (args: ReadonlyArray<string>) =>
  args.some((arg) => givesOption(arg, ["--no-index", "--untracked", "--no-exclude-standard"]));

/** The git subcommands that only read, each with the arguments it only reads with. */
const gitSubcommands = {
  status: anyArguments,
  diff: anyArguments,
  log: anyArguments,
  show: anyArguments,
  blame: anyArguments,
  shortlog: anyArguments,
  describe: anyArguments,
  "rev-parse": anyArguments,
  "rev-list": anyArguments,
  "ls-files": anyArguments,
  "ls-tree": anyArguments,
  "merge-base": anyArguments,
  "cat-file": anyArguments,
  "name-rev": anyArguments,
  "for-each-ref": anyArguments,
  "show-ref": anyArguments,
  "diff-tree": anyArguments,
  "count-objects": anyArguments,
  whatchanged: anyArguments,
  "check-ignore": anyArguments,
  grep: anyArguments,
  branch: listsBranches,
  tag: (args) =>
    args.every((arg) => ["-l", "--list", "-n", "--sort="].some((start) => arg.startsWith(start))),
  remote: (args) =>
    args.length === 0 ||
    (args.length === 1 && args[0] === "-v") ||
    (args.length === 2 && args[0] === "get-url" && isProgramName(args[1] ?? "")),
  stash: startsWithOneOf("list", "show"),
  worktree: startsWithOneOf("list"),
  reflog: (args) => args.length === 0 || args[0] === "show" || (args[0] ?? "").startsWith("-"),
} satisfies Record<string, ArgumentRule>;

/**
 * Whether a `git` command, as its words from `git` on, only reads: a subcommand of the table
 * above with arguments it only reads with. An option before the subcommand (`-c`, `-C`,
 * `--git-dir`, …) is not read-only, except one `--no-pager`.
 */
export const readOnlyGitStep = (words: ReadonlyArray<string>): boolean => {
  const [subcommand, ...args] = words[1] === "--no-pager" ? words.slice(2) : words.slice(1);
  return Option.match(lookup<ArgumentRule>(gitSubcommands, subcommand ?? ""), {
    onNone: () => false,
    onSome: (rule) => rule(args) && !gitWritingArgument(subcommand ?? "", args),
  });
};

/**
 * The programs that only look, each with the arguments it only looks with. Adding a program is
 * adding a line here.
 */
const lookingPrograms = {
  // Steps that set up the shell.
  cd: (args) => args.length === 1,
  true: anyArguments,
  ":": anyArguments,
  exit: (args) => args.length <= 1,
  echo: anyArguments,
  printf: anyArguments,
  // Alone it prints every variable, the environment's too.
  set: (args) => args.length > 0 && args.every((arg) => arg.startsWith("-")),
  // Finding a program.
  which: (args) => args.every(isProgramName),
  type: (args) => args.every(isProgramName),
  command: (args) => args.length === 2 && args[0] === "-v" && isProgramName(args[1] ?? ""),
  // The environment.
  pwd: anyArguments,
  whoami: anyArguments,
  id: anyArguments,
  uname: anyArguments,
  hostname: noArguments,
  date: (args) => args.length === 0 || (args.length === 1 && (args[0] ?? "").startsWith("+")),
  // Text filters and looking into files.
  wc: anyArguments,
  head: anyArguments,
  tail: anyArguments,
  cut: anyArguments,
  tr: anyArguments,
  nl: anyArguments,
  column: anyArguments,
  cat: anyArguments,
  ls: anyArguments,
  // `env` is the environment, and a filter in a file is not seen here.
  jq: both(
    givesNone("--from-file", "--library-path"),
    (args) => !hasShortOption(args, "fL") && !args.some((arg) => /\benv\b/u.test(arg)),
  ),
  basename: anyArguments,
  dirname: anyArguments,
  realpath: anyArguments,
  stat: anyArguments,
  // `-C` compiles a magic file and writes it beside the source.
  file: both(givesNone("--compile"), (args) => !hasShortOption(args, "C")),
  du: anyArguments,
  df: anyArguments,
  // With recursion diff prints every file of a folder, as `grep -r` reads them.
  diff: both(givesNone("--recursive"), (args) => !hasShortOption(args, "r")),
  cmp: anyArguments,
  comm: anyArguments,
  // `-o` and `--output` write a file; `--compress-program` starts another program.
  sort: both(givesNone("--output", "--compress-program"), (args) => !hasShortOption(args, "o")),
  // A second file name is where the output goes; `-` names the input, and after `--` any word is one.
  uniq: (args) =>
    !args.includes("--") && Arr.countBy(args, (arg) => arg === "-" || !arg.startsWith("-")) <= 1,
  // `-R` writes an `00Tree.html` into the folders it stops at.
  tree: (args) => !hasShortOption(args, "oR"),
  // Without recursion grep reads only the files it is given.
  grep: both(
    givesNone("--recursive", "--dereference-recursive", "--directories"),
    (args) => !hasShortOption(args, "rRd"),
  ),
  // rg searches the working folder but skips hidden and ignored files; what lifts that, or
  // starts another program, is not looking.
  rg: both(
    givesNone("--pre", "--hostname-bin", "--no-ignore", "--unrestricted", "--hidden", "--follow"),
    (args) => !hasShortOption(args, "uL."),
  ),
  git: (args) => readOnlyGitStep(["git", ...args]) && !gitUntrackedArgument(args),
} satisfies Record<string, ArgumentRule>;

/**
 * Package managers run the project's own code even to print a version (`yarnPath`, a plugin,
 * `.pnpmfile.cjs`), so nothing they do counts as looking.
 */
const packageManagers = HashSet.make(
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "yarnpkg",
  "bun",
  "bunx",
  "corepack",
  // Wraps the package manager and reads the project's own configuration.
  "vp",
);
/**
 * What else than `--version` makes a program print its version and stop. To another program the same
 * word is a file to run (`node version`) or runs what it reads (`python3 -v`).
 */
const versionArguments = {
  node: ["-v"],
  deno: ["-V"],
  python: ["-V"],
  python3: ["-V"],
  ruby: ["-v"],
  go: ["version"],
  cargo: ["-V", "version"],
  rustc: ["-V"],
  java: ["-version"],
  git: ["-v", "version"],
} satisfies Record<string, ReadonlyArray<string>>;

const asksVersion = (program: string, args: ReadonlyArray<string>) =>
  args.length === 1 &&
  isProgramName(program) &&
  !HashSet.has(packageManagers, program) &&
  (args[0] === "--version" ||
    Option.exists(lookup<ReadonlyArray<string>>(versionArguments, program), (known) =>
      known.includes(args[0] ?? ""),
    ));

/** A word and what follows each `=` and `:` in it (`--name=value`, `rev:path`). */
const pathSpellings = (word: string) => [word, ...word.split(/[=:]/u).slice(1)];

/** What a short option may hold in its own word (`-fnames.txt`, `-nf/etc/x`), wherever it starts. */
const attachedValues = (word: string) =>
  /^-[^-]/u.test(word) ? Arr.makeBy(word.length, (start) => word.slice(start)).slice(2) : [];
/** The path a short option holds in its own word. One character, as in `cut -d/`, is no path. */
const attachedPath = (word: string) => /^-[A-Za-z0-9]+(..+)$/su.exec(word)?.slice(1) ?? [];

/** A path that is not below the working folder as written: absolute, home, or through `..`. */
const reachesOutside = (spelling: string) =>
  spelling !== "/dev/null" &&
  (spelling.startsWith("/") || spelling.startsWith("~") || spelling.split("/").includes(".."));

/** Whether one command only looks. `piped` commands read a pipe, which a version question has none of. */
const looksOnlyPiece = (piece: Piece, piped: boolean): boolean => {
  const [program = "", ...args] = texts(piece);
  return (
    ![program, ...args]
      .flatMap((word) => [...pathSpellings(word), ...attachedValues(word)])
      .some(isCredentialPath) &&
    !args.flatMap((word) => [...pathSpellings(word), ...attachedPath(word)]).some(reachesOutside) &&
    !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(program) &&
    !program.includes("/") &&
    ((!piped && asksVersion(program, args)) ||
      Option.match(lookup<ArgumentRule>(lookingPrograms, program), {
        onNone: () => false,
        onSome: (rule) => rule(args),
      }))
  );
};

/**
 * Characters a script that only looks never needs, quoted or not: expansions, escapes, grouping,
 * input redirection, globs (the shell would expand them into names no check here sees), any
 * output redirection left after {@link withoutQuietRedirections}, and a lone `&`.
 */
const neverLooking = /[$`\\(){}<>*?[]|(?<!&)&(?!&)/u;

/**
 * True when every command of a POSIX sh script only looks: read-only git, a tool's version, text
 * filters over files below the working folder. It is an allowlist, so `false` means "not known to
 * only look", not "dangerous": such a script takes the approval path.
 */
export const looksOnly = (script: string): boolean => {
  if (neverLooking.test(withoutQuietRedirections(script))) return false;
  const { steps, unreadable } = scan(script);
  return (
    !unreadable &&
    steps.length > 0 &&
    steps.every((step) => step.every((piece, index) => looksOnlyPiece(piece, index > 0)))
  );
};

/**
 * {@link looksOnly} for the host a script runs on. It reads POSIX sh; on Windows a script runs in
 * `cmd.exe`, which reads it another way, so nothing there counts as only looking.
 */
export const looksOnlyOn: {
  (script: string): (platform: NodeJS.Platform) => boolean;
  (platform: NodeJS.Platform, script: string): boolean;
} = EffectFunction.dual(
  2,
  (platform: NodeJS.Platform, script: string): boolean => platform !== "win32" && looksOnly(script),
);

/** Words that run nothing of their own; the program after them is what counts. */
const prefixWords = HashSet.make(
  "command",
  "exec",
  "env",
  "time",
  "nice",
  "nohup",
  "sudo",
  // Shell keywords that come before a command.
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
);
const isAssignment = (word: Word) => /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word.raw);

/** A command from its program on, without the words before it that run nothing. */
const fromProgram = (piece: Piece): Piece =>
  Arr.dropWhile(piece, (word) => isAssignment(word) || HashSet.has(prefixWords, word.raw));

const baseName = (program: string) => program.split("/").at(-1) ?? "";

const expands = (word: Word) => /[$`]/u.test(word.raw);

/**
 * A word holding a command substitution this reading cannot follow: its parentheses or backticks
 * do not pair up inside the word, or the command inside it names a variable.
 */
const opaqueSubstitution = ({ raw }: Word) => {
  const count = (pattern: RegExp) => Array.from(raw.matchAll(pattern)).length;
  return (
    /\$\(|`/u.test(raw) &&
    (raw.replaceAll("$(", "").includes("$") ||
      count(/\(/gu) !== count(/\)/gu) ||
      count(/`/gu) % 2 !== 0)
  );
};

/** Shell words that run nothing, so an expanded argument of theirs is only a value. */
const inertPrograms = HashSet.make(
  "echo",
  "printf",
  "[",
  "test",
  "cd",
  "shift",
  "exit",
  "return",
  "local",
  "case",
  "for",
);
/** Interpreters that hand the arguments after a script's path to that script. */
const scriptInterpreters = HashSet.make("node", "python", "python3");
/** Interpreter options that take code or a module to run, so no script path is certain. */
const codeOptions = ["-e", "-c", "-p", "-r", "-m"];
const longCodeOptions = ["--eval", "--import", "--require"];
const shells = HashSet.make("sh", "bash", "zsh", "dash", "ksh");

/** Whether one command runs what the script's arguments hold. `piped` commands read a pipe. */
const pieceRunsArguments = (piece: Piece, piped: boolean): boolean => {
  const [program, ...args] = fromProgram(piece);
  if (program === undefined) return false;
  const name = baseName(program.text);
  if (expands(program) || name === "eval" || (piped && HashSet.has(shells, name))) return true;
  if (HashSet.has(inertPrograms, name)) return false;
  const separator = args.findIndex((word) => word.raw === "--");
  const interpreterTakesScript =
    HashSet.has(scriptInterpreters, name) &&
    !args.some(
      (word) =>
        codeOptions.includes(word.text) ||
        longCodeOptions.some((option) => word.text.startsWith(option)),
    );
  return args.some((word, index) => {
    const afterSeparator = separator !== -1 && index > separator;
    const afterScriptPath =
      interpreterTakesScript &&
      args.slice(0, index).some((before) => !expands(before) && !before.text.startsWith("-"));
    return expands(word) && !afterSeparator && !afterScriptPath;
  });
};

/**
 * True when a sh skill's script runs its arguments as a command, so that approving it once would
 * approve any command. An allowlist: a word with `$` or a backtick may stand only where it cannot
 * become a program or an option, which is after a literal `--`, as an argument of a shell word that runs
 * nothing, on the right of an assignment, or after the script path of `node` or `python`.
 * Everything else is `true`, as is a script this reading cannot follow.
 */
export const runsArguments = (script: string): boolean => {
  const { steps, unreadable } = scan(script);
  return (
    unreadable ||
    steps.some((step) =>
      step.some(
        (piece, index) => piece.some(opaqueSubstitution) || pieceRunsArguments(piece, index > 0),
      ),
    )
  );
};

/** A `git` command without the `-C <folder>` before its subcommand. */
const withoutGitFolder = ([git = "", ...words]: ReadonlyArray<string>): ReadonlyArray<string> =>
  words[0] === "-C" ? withoutGitFolder([git, ...words.slice(2)]) : [git, ...words];

/** The options with which `git archive` writes only to its output: no `-o`, `--remote` or `--exec`. */
const archiveOption =
  /^(?:--(?:format|prefix)(?:=.*)?|--(?:list|verbose|worktree-attributes)|-[lv\d])$/su;

/**
 * Whether a `git` command leaves the repository as it is: it only reads, in whichever folder, or
 * writes a commit's files to its output as an archive.
 */
const keepsGitState = (words: ReadonlyArray<string>) => {
  const command = withoutGitFolder(words);
  return command[1] === "archive"
    ? command.slice(2).every((arg) => !arg.startsWith("-") || archiveOption.test(arg))
    : readOnlyGitStep(command);
};

/** The first `git` command of a script that may change the repository, as written. */
export const gitStateChange = (script: string): Option.Option<string> =>
  Arr.findFirst(scan(script).steps.flat(), (piece) => {
    const command = texts(fromProgram(piece));
    return baseName(command[0] ?? "") === "git" && !keepsGitState(command)
      ? Option.some(command.join(" "))
      : Option.none();
  });

/** A word without a redirection written against it (`>out.txt`, `2>>log`). */
const withoutRedirection = (word: string) => word.replace(/^\d*(?:>>?|<)&?/u, "");

/**
 * What may be a path in one argument: the word, or what follows `=` in `--name=value` and the letter
 * of `-C` and `-o`, the options that commonly take a folder or a file to write.
 */
const pathValue = (word: string) => {
  const spelling = withoutRedirection(word);
  return /^(?:--[^=]+=|-[Co](?=[/~.]))(.*)$/su.exec(spelling)?.[1] ?? spelling;
};

/** A path an argument names, what the shell expands of it, and whether all of it is quoted. */
interface NamedPath {
  readonly spelling: string;
  readonly expanding: string;
  readonly quoted: boolean;
}
const isQuoted = (raw: string) => /^(?:'[^']*'|"[^"]*"|\\[\s\S])+$/u.test(raw);
const namedPaths = ({ raw, text, expanding }: Word): ReadonlyArray<NamedPath> => {
  const spelling = pathValue(text);
  return spelling.includes("/") || spelling === ".." || spelling.startsWith("~")
    ? [{ spelling, expanding: pathValue(expanding), quoted: isQuoted(pathValue(raw)) }]
    : [];
};

/** The name directly below `/` that an absolute path goes through; empty for `/` itself. */
const nameBelowRoot = (absolute: string) => path.resolve(absolute).split(path.sep)[1] ?? "";

/** A heredoc: the line that opens it, and its text. */
const heredoc =
  /^(?<opening>.*<<-?[ \t]*(?<quote>['"]?)(?<end>\w+)\k<quote>.*\n)(?<text>(?:[\s\S]*?\n)??)(?=[ \t]*\k<end>[ \t]*$)/gmu;
const namesShell = /(?<![\w.-])(?:ba|da|k|z)?sh(?![\w.-])/u;

/**
 * The script with the comments of its heredocs (`/** … `, `// …`) escaped, so none is read as names
 * the shell expands: it expands none in a heredoc. One a shell reads is left as commands.
 */
const heredocsAsText = (script: string) =>
  script.replace(heredoc, (whole: string, opening: string, _quote, _end, text: string) =>
    namesShell.test(opening)
      ? whole
      : opening + text.replace(/(?<!\S)\/[/*]+/gu, (sign) => sign.replace(/./gu, "\\$&")),
  );

/** The folder the script is in at one of its commands, or unknown after a `cd` it cannot follow. */
type Folder = Option.Option<string>;

export interface PathsLeavingOptions {
  /** The folder the script starts in. */
  readonly cwd: string;
  /** The folders a script may change: a path below any of them has not left. */
  readonly roots: ReadonlyArray<string>;
  /** What `~` stands for. */
  readonly home: string;
  /** The names directly below `/`; none when they could not be read. */
  readonly rootEntries: Option.Option<ReadonlyArray<string>>;
}

/**
 * The paths a script names outside `roots`, each resolved as text against the folder its command
 * runs in, which `cd` steps move. It catches a slip, and is no wall: a path built with `$`, and a
 * path a program picks by itself, are not seen. A word that starts with `/` is a path only when its
 * first name is there below `/`, or when the shell expands that name (`/*`, `/U*`): `'/error TS/p'`
 * and `/api/goals` are a pattern and a route.
 */
export const pathsLeaving: {
  (options: PathsLeavingOptions): (script: string) => ReadonlyArray<string>;
  (script: string, options: PathsLeavingOptions): ReadonlyArray<string>;
} = EffectFunction.dual(2, pathsLeavingBody);
function pathsLeavingBody(
  script: string,
  { cwd, roots, home, rootEntries }: PathsLeavingOptions,
): ReadonlyArray<string> {
  const belowRoot = Option.map(rootEntries, (names) =>
    HashSet.fromIterable(Iterable.map(names, (name) => name.toLowerCase())),
  );
  const startsAtRoot = ({ spelling, expanding, quoted }: NamedPath) => {
    const name = nameBelowRoot(spelling);
    return (
      spelling === "/" ||
      (name === "" && !quoted) ||
      nameBelowRoot(expanding).search(expandingCharacters) !== -1 ||
      Option.match(belowRoot, {
        onNone: () => true,
        onSome: (names) => HashSet.has(names, name.toLowerCase()),
      })
    );
  };
  const inside = (absolute: string) =>
    absolute === "/dev/null" ||
    roots.some((root) => absolute === root || absolute.startsWith(`${root}${path.sep}`));
  /**
   * A path as written, made absolute; a relative one cannot be while the folder is unknown.
   * Another user's home (`~name`) stays as written, which is below no root.
   */
  const absoluteOf = (folder: Folder, named: NamedPath): Option.Option<string> => {
    const { spelling } = named;
    return spelling === "~" || spelling.startsWith("~/")
      ? Option.some(path.resolve(home, `.${spelling.slice(1)}`))
      : spelling.startsWith("~")
        ? Option.some(spelling)
        : path.isAbsolute(spelling)
          ? Option.liftPredicate(
              path.resolve(spelling),
              () => !spelling.startsWith("/") || startsAtRoot(named),
            )
          : Option.map(folder, (known) => path.resolve(known, spelling));
  };
  const pieces = scan(heredocsAsText(script)).steps.flat();
  const start: Folder = Option.some(cwd);
  return Arr.dedupe(
    Arr.mapAccum(pieces, start, (folder, [program, ...args]) => {
      const absolutes = Arr.getSomes(
        args.flatMap(namedPaths).map((named) => absoluteOf(folder, named)),
      );
      const target = args[0];
      const next: Folder =
        program?.text !== "cd"
          ? folder
          : args.length !== 1 ||
              target === undefined ||
              target.text === "-" ||
              /[$`]/u.test(target.text)
            ? Option.none()
            : Option.filter(
                absoluteOf(folder, {
                  spelling: target.text,
                  expanding: target.expanding,
                  quoted: isQuoted(target.raw),
                }),
                path.isAbsolute,
              );
      return [next, absolutes.filter((absolute) => !inside(absolute))];
    })[1].flat(),
  );
}
