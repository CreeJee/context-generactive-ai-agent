import * as Num from "effect/Number";
import { Array as EffectArray, Effect, Option } from "effect";
import { isTruthy } from "../src/truthy.ts";
import type { StoredMessage } from "../src/chat-store/schema.ts";
import { recentRawUserStatements, retrievalTokenLimit } from "../src/agent/compaction-policy.ts";
import {
  compactEffect,
  estimateConversation,
  estimateTokens,
  messageText,
  type CompactionState,
} from "../src/agent/compaction.ts";
import { lookupSources } from "../src/testing/compaction.ts";
import { type SessionSummary, SummaryEnd } from "../src/chat-store/metadata.ts";

const legacyBlockStatements = 10;
const legacyRecentStatements = 4;
const fixedPrefixTokens = 2_000;
const checkpoints = [16, 20, 26] as const;

interface ProfileResult {
  readonly name: string;
  readonly averageInputTokens: number;
  readonly averageCacheableRatio: number;
  readonly summaryCalls: number;
  readonly mainCalls: number;
  readonly providerCalls: number;
}

export interface CompactionEvaluation {
  readonly legacy: ProfileResult;
  readonly current: ProfileResult;
  readonly inputTokenReduction: number;
  readonly cacheableRatioGain: number;
  readonly evidenceReachRate: number;
  readonly correctionAppliedRate: number;
  readonly retrievalTokens: number;
  readonly thresholds: {
    readonly inputTokensReduced: boolean;
    readonly cacheableRatioImproved: boolean;
    readonly evidenceReached: boolean;
    readonly correctionApplied: boolean;
    readonly retrievalWithinBudget: boolean;
  };
}

const userText = (question: number) => {
  if (question === 3)
    return `배포 창은 화요일 오후로 정한다. original-decision ${"초기 결정 설명 ".repeat(35)}`;
  if (question === 14)
    return `앞 결정을 정정한다. 배포 창은 목요일 오후로 바꾼다. corrected-decision ${"정정 근거 ".repeat(35)}`;
  if (question === 26) return "최종 배포 창과 그 근거를 원문에서 확인해 줘.";
  return `장기 대화 질문 ${question}. ${"구현 세부사항과 검증 결과를 기록한다. ".repeat(35)}`;
};

const answerText = (question: number) =>
  `장기 대화 답변 ${question}. ${"확인한 파일과 테스트 결과를 설명한다. ".repeat(28)}`;

/** The first answer read a large log before it answered. */
const firstToolCall: StoredMessage[] = [
  {
    role: "assistant",
    content: null,
    toolCalls: [
      {
        id: "long-tool",
        type: "function",
        function: { name: "read_file", arguments: '{"path":"large.log"}' },
      },
    ],
  },
  {
    role: "tool",
    toolCallId: "long-tool",
    content: `대형 도구 결과 ${"빌드 및 테스트 로그 ".repeat(1_000)}`,
  },
];

const answered = (question: number): StoredMessage[] => [
  ...(question === 1 ? firstToolCall : []),
  { role: "assistant", content: answerText(question) },
];

function conversation(questions: number): StoredMessage[] {
  return Array.from({ length: questions }, (_, index) => index + 1).flatMap(
    (question): StoredMessage[] => [
      { role: "user", content: userText(question) },
      // The last question is still waiting for its answer.
      ...(question === questions ? [] : answered(question)),
    ],
  );
}

const userIndexes = (messages: readonly StoredMessage[]) =>
  messages.flatMap((message, index) => (message.role === "user" ? [index] : []));

function legacyRequest(messages: readonly StoredMessage[]): StoredMessage[] {
  const statementIndexes = userIndexes(messages);
  const eligible = Math.max(0, statementIndexes.length - legacyRecentStatements);
  const summarized = Math.floor(eligible / legacyBlockStatements) * legacyBlockStatements;
  const firstKept = statementIndexes[summarized];
  if (summarized === 0 || firstKept === undefined) return [...messages];
  return [
    {
      role: "assistant",
      content: `[Legacy combined summary rewritten through user statement ${summarized}. ${summarized >= 14 ? "The deployment window is Thursday afternoon." : "The deployment window is Tuesday afternoon."}]`,
    },
    ...messages.slice(firstKept),
  ];
}

const memoryEntryId = (question: number) => `entry-user-${question}`;
const memoryEntryText = (id: string) => {
  const question = Number(id.replace("entry-user-", ""));
  return Number.isInteger(question) && question > 0 ? userText(question) : null;
};

/** The session's summary, written on through the user statements before the latest two. */
function sessionSummary(statements: number): Option.Option<SessionSummary> {
  const through = statements - recentRawUserStatements;
  const decision =
    through < 14 ? "배포 창은 화요일 오후라는 초기 결정" : "배포 창은 목요일 오후라는 최신 정정";
  return Option.liftPredicate(
    {
      text: `- ${decision}을 포함해 1-${through}번 발언을 요약했다. (memory entry ${memoryEntryId(through)})`,
      end: SummaryEnd.cases.Statement.make({
        statement: through,
        memoryEntryId: memoryEntryId(through + 1),
      }),
    },
    () => through > 0,
  );
}

const retrieval = {
  role: "assistant" as const,
  content:
    "[Related memories for content omitted from this request. They require read_evidence and trace_evidence.]\n" +
    `- memory entry ${memoryEntryId(14)} (current session · user): ${userText(14)}`,
};

// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const currentRequest = Effect.fnUntraced(function* (messages: readonly StoredMessage[]) {
  const state: CompactionState = {
    manual: { clearedThrough: 0, summarizedStatements: 0 },
    summary: sessionSummary(userIndexes(messages).length),
  };
  const result = yield* compactEffect({
    messages,
    state,
    sources: {
      ...lookupSources({
        toolResultId: (toolCallId) => (toolCallId === "long-tool" ? "entry-tool-result" : null),
        memoryEntryText,
      }),
      relatedMemories: () => Effect.succeed(retrieval),
    },
    budget: { leaveOutAt: 1_000_000, inputCeiling: 1_000_000 },
  });
  return [...result.messages];
});

const sameMessage = (left: StoredMessage, right: StoredMessage) =>
  JSON.stringify(left) === JSON.stringify(right);

function commonPrefixTokens(previous: readonly StoredMessage[], current: readonly StoredMessage[]) {
  const shared = EffectArray.takeWhile(EffectArray.zip(previous, current), ([before, now]) =>
    sameMessage(before, now),
  );
  return estimateConversation(current.slice(0, shared.length));
}

function profile(
  name: string,
  requests: readonly (readonly StoredMessage[])[],
  summaryCalls: number,
): ProfileResult {
  const input = requests.map((request) => fixedPrefixTokens + estimateConversation(request));
  const ratios = requests.slice(1).map((request, index) => {
    const cached = fixedPrefixTokens + commonPrefixTokens(requests[index], request);
    return cached / (fixedPrefixTokens + estimateConversation(request));
  });
  const mainCalls = requests.length;
  return {
    name,
    averageInputTokens: Math.round(Num.sumAll(input) / input.length),
    averageCacheableRatio: Num.sumAll(ratios) / ratios.length,
    summaryCalls,
    mainCalls,
    providerCalls: mainCalls + summaryCalls,
  };
}

// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
export const evaluateCompactionEffect: Effect.Effect<
  CompactionEvaluation,
  import("../src/agent/compaction.ts").CompactionFailed
> = Effect.gen(function* () {
  const conversations = checkpoints.map(conversation);
  const legacyRequests = conversations.map(legacyRequest);
  const currentRequests = yield* Effect.forEach(conversations, currentRequest, {
    concurrency: "unbounded",
  });
  const final = currentRequests.at(-1) ?? [];
  const relatedMemories = final.find((message) =>
    messageText(message).startsWith("[Related memories"),
  );
  const relatedMemoriesText = isTruthy(relatedMemories) ? messageText(relatedMemories) : "";
  const retrievalTokens = isTruthy(relatedMemories) ? estimateTokens(relatedMemories) : 0;
  const evidenceReachRate = relatedMemoriesText.includes(memoryEntryId(14)) ? 1 : 0;
  const correctionAppliedRate =
    relatedMemoriesText.includes("목요일 오후") && !relatedMemoriesText.includes(memoryEntryId(3))
      ? 1
      : 0;
  const legacy = profile(
    "legacy-conservative (10-statement combined summary, 4 raw statements, no retrieval)",
    legacyRequests,
    Math.floor((checkpoints.at(-1)! - legacyRecentStatements) / legacyBlockStatements),
  );
  const current = profile(
    "current (one session summary written on before each rebuild, 2 raw statements, bounded retrieval)",
    currentRequests,
    checkpoints.length,
  );
  const inputTokenReduction =
    (legacy.averageInputTokens - current.averageInputTokens) / legacy.averageInputTokens;
  const cacheableRatioGain = current.averageCacheableRatio - legacy.averageCacheableRatio;
  return {
    legacy,
    current,
    inputTokenReduction,
    cacheableRatioGain,
    evidenceReachRate,
    correctionAppliedRate,
    retrievalTokens,
    thresholds: {
      inputTokensReduced: inputTokenReduction > 0,
      cacheableRatioImproved: cacheableRatioGain > 0,
      evidenceReached: evidenceReachRate === 1,
      correctionApplied: correctionAppliedRate === 1,
      retrievalWithinBudget: retrievalTokens <= retrievalTokenLimit,
    },
  };
});
