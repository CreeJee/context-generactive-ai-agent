import { Array as Arr, Iterable, MutableHashMap } from "effect";
import * as Num from "effect/Number";
import { describe, expect, it } from "vite-plus/test";
import {
  locateMatchWindow,
  namesSomethingExactly,
  rerankCandidates,
  rerankDepth,
  rerankedCandidates,
  searchTerms,
} from "./search.ts";

describe("searchTerms", () => {
  it("routes 3+ character terms to trigram FTS and 2-character terms to substring search", () => {
    expect(searchTerms("저장소 결정은 SQLite, 왜?")).toEqual({
      trigram: ["저장소", "결정은", "SQLite"],
      short: [],
    });
    expect(searchTerms("DB 결정")).toEqual({ trigram: [], short: ["DB", "결정"] });
  });
});

describe("namesSomethingExactly", () => {
  it.each([
    "ERR_PNPM_OUTDATED_LOCKFILE",
    "TS2345 오류",
    "payment.test.ts 타임아웃",
    "useSessionLease",
    "Access-Control-Allow-Origin",
    "ECONNRESET",
    "ECONNRESET?",
    "(ECONNRESET)",
    "ECONNRESET이 왜 났지",
    "EADDRINUSE 5174",
    "redis:7.2-alpine",
    "@shop/payments-sdk Can't resolve",
    ".env 파일 확인",
    "_tag 필드 확인",
  ])("an error code, path or identifier: %s", (query) => {
    expect(namesSomethingExactly(query)).toBe(true);
  });

  it.each([
    "로그 형식을 뭐로 정했었지?",
    "주 DB를 무엇으로 하기로 했나요",
    "ORM 도입했었나?",
    "PG사 어디랑 계약했어?",
    "Node 버전 고정",
    "find_memory 메모리 검색 품질 rerank 임베딩 결정",
    "ui-sdk 대화에서 스크롤 위치 문제 확인",
    "MemorySearch.ts 리랭커에서 청크 오프셋 버그 고친 이유",
    "2026년에 무슨 결정 했지?",
  ])("a question in words: %s", (query) => {
    expect(namesSomethingExactly(query)).toBe(false);
  });
});

describe("rerankCandidates", () => {
  /** A channel's hits, scored as rank fusion scores them for a channel of this weight. */
  const channel = (name: string, weight: number) =>
    Arr.makeBy(rerankDepth + 5, (rank) => ({ id: `${name}${rank}`, score: weight / (60 + rank) }));

  it("keeps the highest fused scores of every channel's first hits", () => {
    const channels = [channel("text", 1), channel("morph", 1), channel("vector", 2)];
    const seeds = MutableHashMap.fromIterable(
      Iterable.map(channels.flat(), ({ id, score }) => [id, score] as const),
    );
    const candidates = rerankCandidates({
      lists: channels.map((hits) => hits.map(({ id }) => id)),
      seeds,
    });
    expect(candidates).toHaveLength(rerankedCandidates);
    expect(candidates.slice(0, rerankDepth)).toEqual(
      Arr.makeBy(rerankDepth, (rank) => `vector${rank}`),
    );
    expect(candidates.slice(rerankDepth, rerankDepth + 4)).toEqual([
      "text0",
      "morph0",
      "text1",
      "morph1",
    ]);
  });

  it("takes no hit past a channel's depth, and one that two channels found once", () => {
    const ids = channel("text", 1).map(({ id }) => id);
    expect(rerankCandidates({ lists: [ids, ids], seeds: MutableHashMap.empty() })).toEqual(
      ids.slice(0, rerankDepth),
    );
  });
});

describe("locateMatchWindow", () => {
  it("keeps the recorded vector chunk span when present", () => {
    const span = { start: 500, end: 900 };
    expect(locateMatchWindow({ text: "short text", recordedSpan: span, terms: ["short"] })).toEqual(
      span,
    );
  });

  it("returns undefined for short texts or empty terms", () => {
    expect(
      locateMatchWindow({
        text: "short text with needle",
        recordedSpan: undefined,
        terms: ["needle"],
      }),
    ).toBeUndefined();
    expect(
      locateMatchWindow({ text: "a".repeat(400), recordedSpan: undefined, terms: [] }),
    ).toBeUndefined();
    expect(
      locateMatchWindow({
        text: `needle ${"a".repeat(400)}`,
        recordedSpan: undefined,
        terms: ["needle"],
      }),
    ).toBeUndefined();
  });

  it("locates a surrogate-safe window past the opening snippet for long lexical hits", () => {
    const text = `${"앞부분 문맥입니다. ".repeat(35)}😀tail_target_token 다음 내용`;
    const span = locateMatchWindow({ text, recordedSpan: undefined, terms: ["TAIL_TARGET_TOKEN"] });
    expect(span).toBeDefined();
    expect(span!.start).toBeGreaterThan(200);
    expect(text.slice(span!.start, span!.end)).toContain("tail_target_token");
    const code = text.charCodeAt(span!.start);
    expect(!Num.between(code, { minimum: 56320, maximum: 57343 })).toBe(true);
  });

  it("prefers a discriminating tail term when a generic query word appears in the head snippet", () => {
    const text = `오류 로그 시작: ${"일반 로그 내용입니다. ".repeat(60)}TS2345: Type mismatch tail`;
    const span = locateMatchWindow({
      text,
      recordedSpan: undefined,
      terms: ["TS2345", "오류"],
    });
    expect(span).toBeDefined();
    expect(span!.start).toBeGreaterThan(300);
    expect(text.slice(span!.start, span!.end)).toContain("TS2345");
  });

  it("keeps case-insensitive UTF-16 offset alignment when İ appears earlier in the text", () => {
    const text = `${"\u0130stanb. ".repeat(80)}UNIQUE_LATIN_NEEDLE=99`;
    const span = locateMatchWindow({
      text,
      recordedSpan: undefined,
      terms: ["unique_latin_needle"],
    });
    expect(span).toBeDefined();
    expect(text.slice(span!.start, span!.end)).toContain("UNIQUE_LATIN_NEEDLE=99");
  });
});
