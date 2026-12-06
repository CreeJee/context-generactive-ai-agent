import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
import {
  gitStateChange,
  looksOnly,
  looksOnlyOn,
  pathsLeaving,
  runsArguments,
} from "./read-only.ts";

describe("looksOnly", () => {
  it.each([
    "git status --short",
    "git diff HEAD~1 -- src/a.ts",
    "git log --oneline -20 | head -5",
    "git --no-pager show HEAD:package.json",
    "git branch --show-current",
    "git log --format='%h %s' | grep fix | wc -l",
    "cd packages/memory-agent && git status",
    "node --version",
    "node -v",
    "which pnpm",
    "git ls-files | sort | uniq -c",
    "rg TODO src",
    "grep -n foo src/a.ts",
    "tree src",
    "git status 2>/dev/null",
    "# comment only above\ngit status",
  ])("a script that only looks: %s", (script) => {
    expect(looksOnly(script)).toBe(true);
  });

  it.each([
    "pnpm test",
    "git status && pnpm test",
    "git checkout main",
    "git branch -D old",
    "git branch new-branch",
    "git tag v1",
    "git fetch",
    "git -c core.pager=less log",
    "git -C /tmp status",
    "git diff --output=x.patch",
    "git grep -Oless foo",
    "git log > log.txt",
    "git log | tee log.txt",
    "git status; rm -rf build",
    'git log --since="$(date)"',
    "git show `git rev-parse HEAD`",
    "FOO=1 git status",
    "./scripts/x.sh --version",
    "node -e 1",
    "sort -o out.txt in.txt",
    "uniq in.txt out.txt",
    "rg --pre cat foo",
    "cat .env",
    "git show HEAD:.env",
    "head -1 config/aws-credentials.json",
    "wc -c < notes.txt",
    "git status &",
    "echo hi > a.txt",
    "date -s 2020-01-01",
    "hostname newname",
    "",
    "git log 'unterminated",
    "pnpm why effect",
    "pnpm ls",
    "yarn --version",
    "pnpm --version",
    "npx --version",
    "yarnpkg --version",
    "vp --version",
    "rg --unrestricted token",
    "file -C -m magic",
    "tree -o out.txt",
    "sort --compress-program=sh in.txt",
    "tail -n 99 .en?",
    "cat src/*.ts",
    "ls [a]*",
    "rg -uu token ~/.config",
    "rg --hidden token",
    "rg token ~/.config",
    "grep -r token .",
    "grep -nr token .",
    "cat ../secrets.txt",
    "cat /etc/hosts",
    "git diff --no-index /dev/null ~/.ss?/id_*",
    // Recursion reads files whose names no check sees.
    "git grep --no-index token",
    "git diff --no-index a b",
    "diff -r a b",
    // A comment line inside a quoted text hides nothing that follows it.
    "echo 'x\n#'; rm -rf y; echo 'z\n'",
  ])("a script that takes the approval path: %s", (script) => {
    expect(looksOnly(script)).toBe(false);
  });
});

describe("looksOnlyOn", () => {
  it("counts nothing as only looking on Windows, where a script is not read as sh", () => {
    expect(looksOnlyOn("win32", "git status --short")).toBe(false);
    expect(looksOnlyOn("darwin", "git status --short")).toBe(true);
  });
});

describe("runsArguments", () => {
  it.each([
    '"$@"',
    'exec "$@"',
    "$1 --flag",
    'eval "$1"',
    'sh -c "$*"',
    "CMD=$1\n$CMD",
    'node -e "$1"',
    'python -c "$1"',
    'awk "$1"',
    'timeout 5 "$@"',
    'find . "$@"',
    'rg "$@"',
    'git "$@"',
    'gh api "$@"',
    'pnpm exec "$@"',
    'ssh h "$1"',
    'vp check "$@"',
  ])("a script that runs its arguments: %s", (script) => {
    expect(runsArguments(script)).toBe(true);
  });

  it.each([
    'git add -- "$@"',
    'vp run eval:memory-lab -- "$1"',
    'exec /usr/bin/tern resolve -- "$id"',
    'node eval/recall.ts "$@"',
    "printf '%s\\n' \"$out\"",
    'x="${1:-10}"',
    '[ -z "$1" ]',
    'cd "$dir"',
  ])("a script that names the program it runs: %s", (script) => {
    expect(runsArguments(script)).toBe(false);
  });
});

describe("pathsLeaving", () => {
  const options = { cwd: "/w/card", roots: ["/w/card", "/tmp"], home: "/Users/u" };

  it.each([
    ["cd ../.. && pnpm test", ["/"]],
    ["rm -rf ../other", ["/w/other"]],
    ["pnpm test --outputFile=/Users/u/out.json", ["/Users/u/out.json"]],
    ["cd src && cp a.ts ../../../x.ts", ["/x.ts"]],
    ["cp a.ts ~/a.ts", ["/Users/u/a.ts"]],
    ["git -C /Users/u/project commit -m x", ["/Users/u/project"]],
    ["pnpm test >~/.zshrc", ["/Users/u/.zshrc"]],
    ["cp a.ts ~other/a.ts", ["~other/a.ts"]],
  ])("a path outside the roots: %s", (script, leaving) => {
    expect(pathsLeaving(script, options)).toEqual(leaving);
  });

  it.each([
    "pnpm test",
    "cd src && cp a.ts ../b.ts",
    "git diff origin/main..HEAD",
    "curl https://example.com/a/b",
    "pnpm test --outputFile=/tmp/out.json",
    "cmd 2>/dev/null",
    "/usr/bin/env node scripts/x.mjs",
    "cd - && rm ../x",
  ])("no path outside the roots: %s", (script) => {
    expect(pathsLeaving(script, options)).toEqual([]);
  });
});

describe("gitStateChange", () => {
  it.each([
    "git commit -am x",
    "git branch -D old",
    "git branch -f main HEAD~1",
    "git reset --hard",
    "git checkout -B x",
    "git push",
    "git tag v1",
    "git update-ref refs/heads/x HEAD",
    "git rebase main",
    "git merge x",
    "pnpm test && git add -A",
    "env GIT_DIR=x /usr/bin/git stash",
    'git "$1"',
  ])("a git command that is not read-only: %s", (script) => {
    expect(Option.isSome(gitStateChange(script))).toBe(true);
  });

  it.each(["git status", "git diff", "pnpm test", "git log --oneline | head -3"])(
    "nothing that changes git state: %s",
    (script) => {
      expect(gitStateChange(script)).toEqual(Option.none());
    },
  );
});
