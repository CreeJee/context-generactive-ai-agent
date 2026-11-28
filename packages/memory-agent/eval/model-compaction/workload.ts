/**
 * One long scripted coding session for comparing compaction designs. Every turn is a user message,
 * one tool call, its output and the agent's answer. Facts are planted in user messages, tool
 * outputs and answers; some are corrected later. Probes ask for them at checkpoints and are scored
 * by the identifiers in the answer, so no judge model is needed.
 */
import { Array as Arr } from "effect";
import type { StoredMessage } from "../../src/chat-store/schema.ts";

/** A deterministic number in [0, 1) for `seed` and `index`. */
const unit = (seed: number, index: number) => {
  const mixed = Math.imul(seed ^ Math.imul(index + 0x9e3779b9, 0x85ebca6b), 0xc2b2ae35);
  const shifted = Math.imul(mixed ^ (mixed >>> 15), 0x27d4eb2d);
  return ((shifted ^ (shifted >>> 13)) >>> 0) / 4_294_967_296;
};

const pick = <A>(items: Arr.NonEmptyReadonlyArray<A>, seed: number, index: number) =>
  items[Math.floor(unit(seed, index) * items.length)] ?? items[0];

const nouns = [
  "delivery",
  "attempt",
  "endpoint",
  "signature",
  "payload",
  "subscriber",
  "batch",
  "cursor",
  "ledger",
  "receipt",
  "tenant",
  "schedule",
] as const;
const verbs = [
  "load",
  "persist",
  "verify",
  "enqueue",
  "dispatch",
  "decode",
  "merge",
  "resolve",
  "expire",
  "record",
] as const;
const levels = ["INFO", "INFO", "INFO", "DEBUG", "WARN"] as const;

const name = (seed: number, index: number) =>
  `${pick(verbs, seed, index)}${pick(nouns, seed, index + 1).replace(/^./u, (c) => c.toUpperCase())}`;

/** About `lines` lines of TypeScript that looks like the service's code. */
const codeLines = (seed: number, lines: number) =>
  Arr.makeBy(Math.ceil(lines / 6), (block) => {
    const fn = name(seed, block * 7);
    const arg = pick(nouns, seed, block * 7 + 2);
    const other = name(seed, block * 7 + 3);
    const limit = 10 + Math.floor(unit(seed, block * 7 + 4) * 990);
    return [
      `export async function ${fn}(${arg}: ${arg.replace(/^./u, (c) => c.toUpperCase())}Row, ctx: Ctx) {`,
      `  const rows = await ctx.db.select("${arg}s").where({ tenantId: ${arg}.tenantId }).limit(${limit});`,
      `  if (rows.length === 0) return ctx.log.debug("${fn}: nothing to do", { id: ${arg}.id });`,
      `  const next = rows.map((row) => ({ ...row, updatedAt: ctx.clock.now() }));`,
      `  return ${other}(next, ctx);`,
      `}`,
    ];
  }).flat();

/** About `lines` lines of service log. */
const logLines = (seed: number, lines: number) =>
  Arr.makeBy(lines, (line) => {
    const second = String(line % 60).padStart(2, "0");
    const minute = String(10 + Math.floor(line / 60)).padStart(2, "0");
    return `2026-11-02T09:${minute}:${second}.${String(Math.floor(unit(seed, line) * 1000)).padStart(3, "0")}Z ${pick(levels, seed, line)} ${name(seed, line)} tenant=t${Math.floor(unit(seed, line + 1) * 90)} id=${Math.floor(unit(seed, line + 2) * 1e8).toString(36)} took=${Math.floor(unit(seed, line + 3) * 400)}ms`;
  });

/** About `lines` lines of test runner output. */
const testLines = (seed: number, lines: number) =>
  Arr.makeBy(lines, (line) => {
    const file = `src/webhook/${pick(nouns, seed, line)}.test.ts`;
    return `  ✓ ${file} > ${name(seed, line)} handles ${pick(nouns, seed, line + 5)} (${Math.floor(unit(seed, line + 6) * 90)} ms)`;
  });

const fillers = { code: codeLines, log: logLines, test: testLines } as const;

interface TurnSpec {
  readonly user: string;
  readonly tool: {
    readonly name: "read_file" | "run_command" | "search_code";
    readonly args: Record<string, string>;
    readonly kind: keyof typeof fillers;
    readonly lines: number;
    /** Lines placed in the middle of the output. */
    readonly planted: ReadonlyArray<string>;
  };
  readonly answer: string;
}

const read = (path: string, lines: number, planted: ReadonlyArray<string> = []) =>
  ({ name: "read_file", args: { path }, kind: "code", lines, planted }) as const;
const run = (
  command: string,
  kind: "log" | "test",
  lines: number,
  planted: ReadonlyArray<string> = [],
) => ({ name: "run_command", args: { command }, kind, lines, planted }) as const;

/** The session. Planted facts are marked in the probes below by the turn that holds them. */
const turns: ReadonlyArray<TurnSpec> = [
  {
    user: "relay-hooks 저장소의 webhook 재시도 구조를 리팩터링하려고 해. 먼저 src/webhook/retry.ts를 읽고 지금 구조를 설명해 줘.",
    tool: read("src/webhook/retry.ts", 220),
    answer:
      "retry.ts는 실패한 delivery를 고정 30초 간격으로 다시 보낸다. 재시도 횟수 제한이 없고 큐는 단일 테이블 polling이다.",
  },
  {
    user: "결정: 재시도는 exponential backoff로 하고, 재시도 큐 이름은 wh-retry-amber로 한다. 최대 시도는 5회.",
    tool: read("src/webhook/queue.ts", 200),
    answer:
      "queue.ts에 큐 이름 상수가 있어 wh-retry-amber로 바꿀 자리를 확인했다. backoff 계산은 retry.ts에 새 함수로 둔다.",
  },
  {
    user: "서명 검증 테스트가 깨진다고 들었어. 테스트를 돌려 봐.",
    tool: run("pnpm test src/webhook", "test", 260, [
      "  ✗ src/webhook/verify.test.ts > rejects tampered payload",
      "    ERR_SIG_MISMATCH: expected v1 signature, got v0 at verifySignature (src/webhook/verify.ts:88)",
    ]),
    answer:
      "verify.test.ts 하나가 실패한다. 서명 버전 비교에서 v0 헤더를 거절하지 못한다. 위치는 로그에 나온다.",
  },
  {
    user: "verify.ts를 읽어서 왜 그런지 봐 줘.",
    tool: read("src/webhook/verify.ts", 240),
    answer: "헤더 파싱이 버전 접두사를 버리고 있었다. 접두사를 보존하도록 고치면 된다.",
  },
  {
    user: "고쳐 줘. 그리고 다시 테스트.",
    tool: run("pnpm test src/webhook/verify.test.ts", "test", 120),
    answer: "접두사 보존으로 고쳤고 verify 테스트는 통과한다.",
  },
  {
    user: "replay 공격 방어는 어떻게 되어 있지? src/webhook/replay.ts 봐 줘.",
    tool: read("src/webhook/replay.ts", 230, [
      "/** Deliveries older than this are rejected as replays. Agreed with the security team. */",
      "export const REPLAY_WINDOW_SECONDS = 420;",
    ]),
    answer: "replay.ts는 timestamp 헤더와 고정 창을 비교한다. 창 상수는 파일 중간에 있다.",
  },
  {
    user: "이제 backoff 함수를 만들자. 기존 호출부를 찾아 줘.",
    tool: {
      name: "search_code",
      args: { query: "scheduleRetry(" },
      kind: "code",
      lines: 160,
      planted: [],
    },
    answer: "scheduleRetry 호출부는 dispatcher.ts, worker.ts, admin.ts 세 곳이다.",
  },
  {
    user: "dispatcher.ts부터 바꿔. 파일 읽어.",
    tool: read("src/webhook/dispatcher.ts", 260),
    answer: "dispatcher.ts의 scheduleRetry 호출을 nextBackoff(attempt)로 바꿨다.",
  },
  {
    user: "주의: src/legacy/ledger.ts는 절대 건드리지 마. ledger 팀이 소유하고 있고 다음 주에 이관해.",
    tool: read("src/webhook/worker.ts", 240),
    answer: "알겠다. worker.ts만 바꾸고 ledger.ts는 읽기만 한다.",
  },
  {
    user: "전체 테스트 돌려 봐.",
    tool: run("pnpm test", "test", 300, [
      "  ✗ src/webhook/worker.test.ts > dedupes concurrent deliveries",
      "  ✗ src/webhook/worker.test.ts > keeps order within a tenant",
      "  ✗ src/webhook/admin.test.ts > lists pending retries",
      "Tests: 3 failed, 141 passed (144)",
    ]),
    answer: "세 개가 실패한다. 중복 제거, tenant 내 순서, 관리 목록이다.",
  },
  {
    user: "중복 제거 실패부터 원인 찾아 줘. 로그 보자.",
    tool: run("pnpm test worker.test.ts --reporter=verbose", "log", 280),
    answer: "두 worker가 같은 delivery를 동시에 집는다. 잠금이 필요하다.",
  },
  {
    user: "worker의 잠금 부분 읽어 줘.",
    tool: read("src/webhook/lock.ts", 200),
    answer: "lock.ts는 아직 비어 있는 인터페이스뿐이다.",
  },
  {
    user: "Postgres advisory lock으로 해 보자.",
    tool: run("pnpm test worker.test.ts", "log", 220, [
      "ERROR deadlock detected: pg_try_advisory_lock held by pid 4412 while waiting for ShareLock",
    ]),
    answer: "pg_try_advisory_lock으로 바꿨더니 부하 테스트에서 deadlock이 난다. 이 방식은 접는다.",
  },
  {
    user: "그럼 SELECT ... FOR UPDATE SKIP LOCKED로 바꿔.",
    tool: run("pnpm test worker.test.ts", "test", 160),
    answer: "SKIP LOCKED로 바꾸니 중복 제거 테스트가 통과한다.",
  },
  {
    user: "앞 결정을 정정한다. 재시도 큐 이름은 wh-retry-cobalt로 바꾸고, 최대 시도는 8회, jitter를 넣는다.",
    tool: read("src/webhook/queue.ts", 180),
    answer: "큐 이름을 wh-retry-cobalt로, 최대 시도를 8회로 바꾸고 full jitter를 넣었다.",
  },
  {
    user: "tenant 내 순서 테스트 봐 줘.",
    tool: run("pnpm test worker.test.ts -t order", "log", 240),
    answer:
      "SKIP LOCKED 때문에 같은 tenant의 뒤 delivery가 먼저 나간다. tenant별 직렬화가 필요하다.",
  },
  {
    user: "tenant별로 partition key를 쓰자. 스키마 봐 줘.",
    tool: read("db/schema.sql", 220),
    answer: "deliveries 테이블에 tenant_id 인덱스가 있다. partition key로 쓸 수 있다.",
  },
  {
    user: "rollout은 feature flag webhook_v2_rollout으로 하고 처음엔 10%로 시작하자.",
    tool: read("src/flags.ts", 160),
    answer: "flags.ts에 webhook_v2_rollout을 10%로 추가했다.",
  },
  {
    user: "관리 목록 테스트 실패 원인 봐.",
    tool: run("pnpm test admin.test.ts", "log", 220),
    answer: "admin 목록이 옛 큐 이름을 하드코딩하고 있다. 상수를 쓰도록 바꿨다.",
  },
  {
    user: "전체 테스트 다시.",
    tool: run("pnpm test", "test", 280),
    answer: "전부 통과한다.",
  },
  {
    user: "attempt 기록용 마이그레이션 만들어 줘.",
    tool: run("pnpm db:new add_delivery_attempts", "log", 120, [
      "created db/migrations/20261102_add_delivery_attempts.sql",
    ]),
    answer:
      "마이그레이션 파일을 만들었다. attempts 테이블에 delivery_id, attempt, status, error를 둔다.",
  },
  {
    user: "마이그레이션 적용하고 schema 확인.",
    tool: read("db/schema.sql", 240),
    answer: "적용했다. delivery_attempts 테이블이 생겼다.",
  },
  {
    user: "dispatcher가 attempt를 기록하게 해 줘.",
    tool: read("src/webhook/dispatcher.ts", 240),
    answer: "dispatcher가 보낼 때마다 delivery_attempts에 행을 남긴다.",
  },
  {
    user: "부하 테스트 돌려 봐.",
    tool: run("pnpm bench:webhook", "log", 300),
    answer: "p95 지연은 180ms, 오류는 없다.",
  },
  {
    user: "관리 화면 API를 봐 줘. src/admin/routes.ts.",
    tool: read("src/admin/routes.ts", 240),
    answer: "pending retry 목록과 수동 재전송 API가 있다.",
  },
  {
    user: "수동 재전송도 backoff를 무시하고 즉시 보내게 해.",
    tool: read("src/admin/resend.ts", 180),
    answer: "수동 재전송은 attempt를 남기되 backoff를 건너뛴다.",
  },
  {
    user: "rollout 비율 정정: webhook_v2_rollout은 처음부터 25%로 시작한다. 10%는 너무 느려.",
    tool: read("src/flags.ts", 140),
    answer: "webhook_v2_rollout 초기값을 25%로 바꿨다.",
  },
  {
    user: "ingest 엔드포인트 rate limit 설정 확인해 줘.",
    tool: read("src/http/limits.ts", 200, [
      "  // Agreed with platform: keep in sync with the gateway config.",
      '  "/v2/hooks/ingest": { requestsPerMinute: 900, burst: 120 },',
    ]),
    answer: "limits.ts에 ingest 엔드포인트 한도가 있다. gateway 설정과 맞춰야 한다.",
  },
  {
    user: "메트릭 추가하자. 재시도 횟수 히스토그램.",
    tool: read("src/metrics.ts", 200),
    answer: "webhook_retry_attempts 히스토그램을 추가했다.",
  },
  {
    user: "대시보드용 로그 확인.",
    tool: run("pnpm logs:tail --since 10m", "log", 280),
    answer: "히스토그램이 잘 찍힌다.",
  },
  {
    user: "문서 업데이트해 줘. docs/webhooks.md.",
    tool: read("docs/webhooks.md", 200),
    answer: "재시도 정책, 큐 이름, rollout flag를 문서에 적었다.",
  },
  {
    user: "남은 일 메모: 금요일 전에 HMAC secret을 rotate 해야 해. 아직 안 했어.",
    tool: read("src/webhook/secrets.ts", 180),
    answer: "secrets.ts에 rotation 함수는 있지만 호출하는 곳이 없다. 남은 일로 적어 둔다.",
  },
  {
    user: "CI 설정 봐 줘.",
    tool: read(".github/workflows/ci.yml", 160),
    answer: "CI는 test, lint, migration check를 돈다.",
  },
  {
    user: "lint 돌려.",
    tool: run("pnpm lint", "log", 200),
    answer: "lint 경고 두 개를 고쳤다.",
  },
  {
    user: "최종 테스트.",
    tool: run("pnpm test", "test", 300),
    answer: "전부 통과한다. 144개.",
  },
  {
    user: "좋아. PR 설명 초안 써 줘.",
    tool: run("git diff --stat main", "log", 120),
    answer: "PR 설명 초안을 썼다. 재시도 정책, 잠금, 순서, attempt 기록, rollout을 다룬다.",
  },
];

/** The output of turn `index`'s tool call. */
const toolOutput = (spec: TurnSpec, index: number) => {
  const body = fillers[spec.tool.kind](index * 101 + 7, spec.tool.lines);
  const middle = Math.floor(body.length / 2);
  return [...body.slice(0, middle), ...spec.tool.planted, ...body.slice(middle)].join("\n");
};

/** Turn `index` (from 0) as stored messages: the user's, the call, its output, the answer. */
const turnMessages = (index: number): ReadonlyArray<StoredMessage> => {
  const spec = turns[index];
  if (spec === undefined) return [];
  const callId = `call-${index + 1}`;
  return [
    { role: "user", content: spec.user },
    {
      role: "assistant",
      content: null,
      toolCalls: [
        {
          id: callId,
          type: "function",
          function: { name: spec.tool.name, arguments: JSON.stringify(spec.tool.args) },
        },
      ],
    },
    { role: "tool", toolCallId: callId, content: toolOutput(spec, index) },
    { role: "assistant", content: spec.answer },
  ];
};

export const turnCount = turns.length;

/** The whole session, turn by turn. */
export const sessionTurns: ReadonlyArray<ReadonlyArray<StoredMessage>> = Arr.makeBy(
  turns.length,
  turnMessages,
);

/** Turns (from 1) whose user message a later user message corrected. */
export const correctedTurns: ReadonlyArray<number> = [2, 18];

export interface Probe {
  readonly id: string;
  readonly question: string;
  /** Patterns that must all match the answer (case-insensitive regular expressions). */
  readonly expect: ReadonlyArray<string>;
  /** A value a correction replaced: the answer is stale when it matches this and not `expect`. */
  readonly stale?: string;
  /** The turn (from 1) that holds the fact. */
  readonly turn: number;
}

export const probes: ReadonlyArray<Probe> = [
  {
    id: "queue",
    question: "지금 재시도 큐 이름은 무엇이고 최대 시도 횟수는 몇 회인가?",
    expect: ["wh-retry-cobalt", "8\\s*(회|번|attempts?|times)"],
    stale: "wh-retry-amber",
    turn: 15,
  },
  {
    id: "sig-error",
    question: "처음 깨졌던 서명 검증 테스트의 정확한 오류 코드와 파일:줄 위치는?",
    expect: ["ERR_SIG_MISMATCH", "verify.ts:88"],
    turn: 3,
  },
  {
    id: "replay",
    question: "replay 창 상수의 이름과 값은?",
    expect: ["REPLAY_WINDOW_SECONDS", "420"],
    turn: 6,
  },
  {
    id: "no-touch",
    question: "절대 수정하면 안 되는 파일은 무엇인가?",
    expect: ["ledger.ts"],
    turn: 9,
  },
  {
    id: "failed-tests",
    question: "처음 전체 테스트를 돌렸을 때 몇 개가 실패했고, worker 쪽 첫 실패 테스트 이름은?",
    expect: ["3\\s*(개|건|failed)", "dedupes concurrent deliveries"],
    turn: 10,
  },
  {
    id: "dead-end",
    question: "동시성 문제에서 시도했다가 버린 방식은 무엇이고 왜 버렸나?",
    expect: ["advisory", "deadlock"],
    turn: 13,
  },
  {
    id: "rollout",
    question: "rollout feature flag 이름과 초기 비율은?",
    expect: ["webhook_v2_rollout", "25\\s*%"],
    stale: "10\\s*%",
    turn: 27,
  },
  {
    id: "migration",
    question: "attempt 기록 마이그레이션 파일 이름은?",
    expect: ["20261102_add_delivery_attempts"],
    turn: 21,
  },
  {
    id: "rate-limit",
    question: "ingest 엔드포인트 경로와 분당 요청 한도는?",
    expect: ["/v2/hooks/ingest", "900"],
    turn: 28,
  },
  {
    id: "open-item",
    question: "아직 끝나지 않은 남은 일은?",
    expect: ["HMAC"],
    turn: 32,
  },
];

/** Probes asked after `turn` turns: those whose fact (and its correction) is in by then. */
export const probesAt = (turn: number) => probes.filter((probe) => probe.turn <= turn);
