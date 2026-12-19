#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { exit } from "node:process";


interface PageInfo { hasNextPage: boolean; endCursor: string | null }
interface ReviewComment { author?: { login: string }; body: string; createdAt: string; url: string; isMinimized: boolean; minimizedReason: string | null }
interface ReviewThread { id: string; isResolved: boolean; isOutdated: boolean; path: string; line: number | null; originalLine: number | null; startLine: number | null; originalStartLine: number | null; comments?: { nodes: ReviewComment[]; pageInfo?: PageInfo } }
interface CheckItem { name: string; workflow: string; state: string; bucket: string; link: string; description: string; startedAt: string; completedAt: string }
interface StatusReport { pullRequest: { number: number; title: string; url: string; baseRefName: string; headRefName: string; mergeStateStatus: string; reviewDecision: string; isDraft: boolean }; reviewAuthor: string; unresolvedReviewThreads: ReturnType<typeof formatThread>[]; checks: { error: string | null; failing: ReturnType<typeof formatCheck>[]; total: number } }

const REVIEW_AUTHOR = "chatgpt-codex-connector[bot]";

const args = process.argv.slice(2);
const command = args[0];

if (!command || command === "--help" || command === "-h") {
  printGlobalHelp();
  exit(command ? 0 : 1);
}

if (command === "status") {
  statusCommand(args.slice(1));
} else if (command === "reply-thread") {
  replyThreadCommand(args.slice(1));
} else if (command === "resolve-thread") {
  resolveThreadCommand(args.slice(1));
} else {
  fail(`Unknown command: ${command}`);
}

function statusCommand(rawArgs: string[]) {
  const options = parseStatusArgs(rawArgs);

  if (options.help) {
    printStatusHelp();
    exit(0);
  }

  const pr = readPullRequest(options.pr);
  const repo = parsePullRequestUrl(pr.url) ?? readCurrentRepo();
  const reviewThreads = readReviewThreads(repo, pr.number);
  const unresolvedThreads = reviewThreads.filter((thread) =>
    isRelevantBotThread(thread),
  );
  const checks = readChecks(options.pr ?? String(pr.number));
  const failingChecks = checks.items.filter(isFailingCheck);

  const report = {
    pullRequest: {
      number: pr.number,
      url: pr.url,
      title: pr.title,
      baseRefName: pr.baseRefName,
      headRefName: pr.headRefName,
      mergeStateStatus: pr.mergeStateStatus,
      reviewDecision: pr.reviewDecision,
      isDraft: pr.isDraft,
    },
    reviewAuthor: REVIEW_AUTHOR,
    unresolvedReviewThreads: unresolvedThreads.map((thread) =>
      formatThread(thread),
    ),
    checks: {
      error: checks.error,
      failing: failingChecks.map(formatCheck),
      total: checks.items.length,
    },
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printStatusReport(report);
  }
}

function replyThreadCommand(rawArgs: string[]) {
  const options = parseReplyThreadArgs(rawArgs);

  if (options.help) {
    printReplyThreadHelp();
    exit(0);
  }

  if (!options.threadId) {
    fail("Missing review thread id.");
  }

  if ((options.body === null) === (options.bodyFile === null)) {
    fail("Provide exactly one of --body or --body-file.");
  }

  let body = options.body;

  if (options.bodyFile !== null) {
    try {
      body = readFileSync(options.bodyFile, "utf8");
    } catch (error) {
      fail(`Could not read reply body file ${options.bodyFile}: ${String(error)}`);
    }
  }

  if (!body?.trim()) {
    fail("Review thread reply body must not be empty.");
  }

  const query = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {
    pullRequestReviewThreadId: $threadId
    body: $body
  }) {
    comment {
      id
      url
    }
  }
}`;
  const result = runJson("gh", [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-F",
    `threadId=${options.threadId}`,
    "-f",
    `body=${body}`,
  ]);
  failOnGraphQLErrors(result, "reply to review thread");

  const comment = result?.data?.addPullRequestReviewThreadReply?.comment;

  if (!comment?.id) {
    fail(`GitHub did not report a reply for thread ${options.threadId}.`);
  }

  process.stdout.write(`Replied to review thread ${options.threadId}\n`);
  if (comment.url) {
    process.stdout.write(`${comment.url}\n`);
  }
}

function resolveThreadCommand(rawArgs: string[]) {
  const options = parseResolveThreadArgs(rawArgs);

  if (options.help) {
    printResolveThreadHelp();
    exit(0);
  }

  if (!options.threadId) {
    fail("Missing review thread id.");
  }

  const query = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}`;
  const result = runJson("gh", [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-F",
    `threadId=${options.threadId}`,
  ]);
  failOnGraphQLErrors(result, "resolve review thread");

  const thread = result?.data?.resolveReviewThread?.thread;

  if (!thread?.isResolved) {
    fail(`GitHub did not report thread ${options.threadId} as resolved.`);
  }

  process.stdout.write(`Resolved review thread ${thread.id}\n`);
}

function parseReplyThreadArgs(rawArgs: string[]) {
  const parsed: { body: string | null; bodyFile: string | null; help: boolean; threadId: string | null } = {
    body: null,
    bodyFile: null,
    help: false,
    threadId: null,
  };

  const parseAt = (index: number): void => {
    if (index >= rawArgs.length) {
      return;
    }

    const arg = rawArgs[index];

    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      parseAt(index + 1);
    } else if (arg === "--body") {
      if (parsed.body !== null) {
        fail("--body may be provided only once.");
      }
      parsed.body = requireValue(rawArgs, index + 1, arg);
      parseAt(index + 2);
    } else if (arg.startsWith("--body=")) {
      if (parsed.body !== null) {
        fail("--body may be provided only once.");
      }
      parsed.body = arg.slice("--body=".length);
      parseAt(index + 1);
    } else if (arg === "--body-file") {
      if (parsed.bodyFile !== null) {
        fail("--body-file may be provided only once.");
      }
      parsed.bodyFile = requireValue(rawArgs, index + 1, arg);
      parseAt(index + 2);
    } else if (arg.startsWith("--body-file=")) {
      if (parsed.bodyFile !== null) {
        fail("--body-file may be provided only once.");
      }
      parsed.bodyFile = arg.slice("--body-file=".length);
      parseAt(index + 1);
    } else if (arg.startsWith("--")) {
      fail(`Unknown reply-thread argument: ${arg}`);
    } else if (!parsed.threadId) {
      parsed.threadId = arg;
      parseAt(index + 1);
    } else {
      fail(`Unexpected reply-thread argument: ${arg}`);
    }
  };

  parseAt(0);

  return parsed;
}

function parseStatusArgs(rawArgs: string[]) {
  const parsed: { help: boolean; json: boolean; pr: string | null } = {
    help: false,
    json: false,
    pr: null,
  };

  const parseAt = (index: number): void => {
    if (index >= rawArgs.length) {
      return;
    }

    const arg = rawArgs[index];

    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      parseAt(index + 1);
    } else if (arg === "--json") {
      parsed.json = true;
      parseAt(index + 1);
    } else if (arg === "--pr") {
      parsed.pr = requireValue(rawArgs, index + 1, arg);
      parseAt(index + 2);
    } else if (arg.startsWith("--pr=")) {
      parsed.pr = arg.slice("--pr=".length);
      parseAt(index + 1);
    } else {
      fail(`Unknown status argument: ${arg}`);
    }
  };

  parseAt(0);

  return parsed;
}

function parseResolveThreadArgs(rawArgs: string[]) {
  const parsed: { help: boolean; threadId: string | null } = {
    help: false,
    threadId: null,
  };

  for (const arg of rawArgs) {
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg.startsWith("--")) {
      fail(`Unknown resolve-thread argument: ${arg}`);
    } else if (!parsed.threadId) {
      parsed.threadId = arg;
    } else {
      fail(`Unexpected resolve-thread argument: ${arg}`);
    }
  }

  return parsed;
}

function requireValue(rawArgs: string[], index: number, flag: string) {
  const value = rawArgs[index];

  if (!value || value.startsWith("--")) {
    fail(`Missing value for ${flag}`);
  }

  return value;
}

function readPullRequest(prArg: string | null) {
  const ghArgs = ["pr", "view"];

  if (prArg) {
    ghArgs.push(prArg);
  }

  ghArgs.push(
    "--json",
    [
      "baseRefName",
      "headRefName",
      "isDraft",
      "mergeStateStatus",
      "number",
      "reviewDecision",
      "title",
      "url",
    ].join(","),
  );

  return runJson("gh", ghArgs);
}

function readCurrentRepo() {
  const repo = runJson("gh", ["repo", "view", "--json", "nameWithOwner"]);
  const [owner, name] = String(repo.nameWithOwner ?? "").split("/");

  if (!owner || !name) {
    fail("Could not determine the current GitHub repository.");
  }

  return { owner, name };
}

function parsePullRequestUrl(url: string) {
  const match = String(url).match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/[0-9]+/,
  );

  if (!match) {
    return null;
  }

  return {
    owner: match[1],
    name: match[2],
  };
}

function readReviewThreads(repo: { owner: string; name: string }, number: number) {
  const query = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          startLine
          originalStartLine
          comments(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              author {
                login
              }
              body
              createdAt
              url
              isMinimized
              minimizedReason
            }
          }
        }
      }
    }
  }
}`;
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;

  for (;;) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${repo.owner}`,
      "-F",
      `name=${repo.name}`,
      "-F",
      `number=${number}`,
    ];

    if (cursor) {
      args.push("-F", `cursor=${cursor}`);
    }

    const result = runJson("gh", args);
    failOnGraphQLErrors(result, "read review threads");

    const connection = result?.data?.repository?.pullRequest?.reviewThreads;

    if (!connection) {
      fail("GitHub did not return review thread data for this PR.");
    }

    threads.push(...(connection.nodes ?? []));

    if (!connection.pageInfo?.hasNextPage) {
      break;
    }

    cursor = connection.pageInfo.endCursor;
  }

  return threads.map(readAllThreadComments);
}

function readAllThreadComments(thread: ReviewThread) {
  const comments = thread.comments?.nodes ?? [];
  const collectRemaining = (pageInfo: PageInfo | undefined): void => {
    if (!pageInfo?.hasNextPage) {
      return;
    }
    const page = readThreadCommentsPage(thread.id, pageInfo.endCursor);
    comments.push(...(page.nodes ?? []));
    collectRemaining(page.pageInfo);
  };

  collectRemaining(thread.comments?.pageInfo);

  return {
    ...thread,
    comments: {
      nodes: comments,
    },
  };
}

function readThreadCommentsPage(threadId: string, cursor: string | null) {
  const query = `
query($threadId: ID!, $cursor: String) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          author {
            login
          }
          body
          createdAt
          url
          isMinimized
          minimizedReason
        }
      }
    }
  }
}`;
  const result = runJson("gh", [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-F",
    `threadId=${threadId}`,
    "-F",
    `cursor=${cursor}`,
  ]);
  failOnGraphQLErrors(result, `read comments for review thread ${threadId}`);

  const comments = result?.data?.node?.comments;

  if (!comments) {
    fail(`GitHub did not return comments for review thread ${threadId}.`);
  }

  return comments;
}

function readChecks(prArg: string) {
  const result = run(
    "gh",
    [
      "pr",
      "checks",
      prArg,
      "--json",
      "bucket,completedAt,description,link,name,startedAt,state,workflow",
    ],
    { allowFailure: true },
  );

  if (!result.ok) {
    return {
      error: result.stderr.trim() || result.stdout.trim(),
      items: [],
    };
  }

  try {
    return {
      error: null,
      items: JSON.parse(result.stdout) as CheckItem[],
    };
  } catch (error) {
    return {
      error: `Could not parse gh pr checks JSON: ${String(error)}`,
      items: [],
    };
  }
}

function isRelevantBotThread(thread: ReviewThread) {
  if (thread.isResolved || thread.isOutdated) {
    return false;
  }

  return (thread.comments?.nodes ?? []).some((comment) =>
    authorLoginMatches(comment.author?.login, REVIEW_AUTHOR),
  );
}

function authorLoginMatches(actual: string | undefined, expected: string) {
  if (actual === expected) {
    return true;
  }

  return stripBotSuffix(actual) === stripBotSuffix(expected);
}

function stripBotSuffix(login: string | undefined) {
  return String(login ?? "").replace(/\[bot\]$/, "");
}

function isFailingCheck(check: CheckItem) {
  const bucket = String(check.bucket ?? "").toLowerCase();
  const state = String(check.state ?? "").toLowerCase();

  return (
    bucket === "fail" ||
    bucket === "failing" ||
    state === "failure" ||
    state === "failed" ||
    state === "error" ||
    state === "cancelled" ||
    state === "timed_out"
  );
}

function formatThread(thread: ReviewThread) {
  const comments = thread.comments?.nodes ?? [];
  const selectedComment = comments.find((comment) =>
    authorLoginMatches(comment.author?.login, REVIEW_AUTHOR),
  );

  return {
    id: thread.id,
    path: thread.path,
    line: thread.line ?? thread.originalLine ?? null,
    startLine: thread.startLine ?? thread.originalStartLine ?? null,
    url: selectedComment?.url ?? comments[0]?.url ?? null,
    comments: comments.map((comment) => ({
      author: comment.author?.login ?? null,
      body: comment.body,
      createdAt: comment.createdAt,
      url: comment.url,
      isMinimized: comment.isMinimized,
      minimizedReason: comment.minimizedReason,
    })),
  };
}

function formatCheck(check: CheckItem) {
  return {
    name: check.name,
    workflow: check.workflow,
    state: check.state,
    bucket: check.bucket,
    link: check.link,
    description: check.description,
    startedAt: check.startedAt,
    completedAt: check.completedAt,
  };
}

function printStatusReport(report: StatusReport) {
  const pr = report.pullRequest;

  process.stdout.write(`PR #${pr.number}: ${pr.title}\n`);
  process.stdout.write(`${pr.url}\n`);
  process.stdout.write(`Base: ${pr.baseRefName}\n`);
  process.stdout.write(`Head: ${pr.headRefName}\n`);
  process.stdout.write(`Merge state: ${pr.mergeStateStatus ?? "unknown"}\n`);
  process.stdout.write(`Review decision: ${pr.reviewDecision ?? "unknown"}\n`);
  process.stdout.write(`Draft: ${pr.isDraft ? "yes" : "no"}\n\n`);

  process.stdout.write(
    `Unresolved ${report.reviewAuthor} review threads: ${report.unresolvedReviewThreads.length}\n`,
  );
  for (const thread of report.unresolvedReviewThreads) {
    const location = thread.line ? `${thread.path}:${thread.line}` : thread.path;
    const firstComment = thread.comments[0]?.body
      ?.replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);

    process.stdout.write(`- ${thread.id} ${location}\n`);
    if (thread.url) {
      process.stdout.write(`  ${thread.url}\n`);
    }
    if (firstComment) {
      process.stdout.write(`  ${firstComment}\n`);
    }
  }

  process.stdout.write(`\nFailing checks: ${report.checks.failing.length}\n`);
  if (report.checks.error) {
    process.stdout.write(`Checks error: ${report.checks.error}\n`);
  }
  for (const check of report.checks.failing) {
    process.stdout.write(`- ${check.name} [${check.state ?? check.bucket}]\n`);
    if (check.link) {
      process.stdout.write(`  ${check.link}\n`);
    }
    if (check.description) {
      process.stdout.write(`  ${check.description}\n`);
    }
  }
}

function printGlobalHelp() {
  process.stdout.write(`Usage: repair-pr.ts <command> [options]

Commands:
  status          Show PR merge state, unresolved bot review threads, and failing checks.
  reply-thread    Reply to a GitHub review thread by node id.
  resolve-thread  Resolve a GitHub review thread by node id.

Run "repair-pr.ts <command> --help" for command-specific options.
`);
}

function printReplyThreadHelp() {
  process.stdout.write(`Usage: repair-pr.ts reply-thread <thread-id> (--body <text> | --body-file <path>)

Arguments:
  thread-id                      GitHub review thread GraphQL node id.

Options:
  --body <text>                  Reply body.
  --body-file <path>             Read the reply body from a UTF-8 file.
  -h, --help                     Show this help.
`);
}

function printStatusHelp() {
  process.stdout.write(`Usage: repair-pr.ts status [options]

Options:
  --pr <number-or-url>           PR to inspect. Defaults to the current branch's PR.
  --json                         Print machine-readable JSON.
  -h, --help                     Show this help.
`);
}

function printResolveThreadHelp() {
  process.stdout.write(`Usage: repair-pr.ts resolve-thread <thread-id>

Arguments:
  thread-id                      GitHub review thread GraphQL node id.

Options:
  -h, --help                     Show this help.
`);
}

function runJson(commandName: string, commandArgs: string[]) {
  const result = run(commandName, commandArgs);

  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    fail(
      `Could not parse JSON from ${commandName} ${commandArgs.join(" ")}: ${String(error)}`,
    );
  }
}

function failOnGraphQLErrors(
  result: { errors?: ReadonlyArray<object | string | number | boolean | null> },
  operation: string,
) {
  if (Array.isArray(result?.errors) && result.errors.length > 0) {
    fail(`GraphQL errors while trying to ${operation}: ${JSON.stringify(result.errors)}`);
  }
}

function run(commandName: string, commandArgs: string[], options: { allowFailure?: boolean } = {}) {
  const result = spawnSync(commandName, commandArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    fail(result.error.message);
  }

  const ok = result.status === 0;

  if (!ok && !options.allowFailure) {
    const detail = result.stderr.trim() || result.stdout.trim();
    fail(
      detail
        ? `${commandName} ${commandArgs.join(" ")} failed:\n${detail}`
        : `${commandName} ${commandArgs.join(" ")} failed with status ${result.status}`,
    );
  }

  return {
    ok,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function fail(message: string): never {
  process.stderr.write(`repair-pr: ${message}\n`);
  exit(1);
}
