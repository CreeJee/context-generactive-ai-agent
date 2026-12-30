import { Array as Arr, Effect, FileSystem, Option, Record, Schema } from "effect";
import { expect } from "vite-plus/test";
import { KnowledgeTrackingState, WikiProposalJobState } from "../../src/api/engine-api/projects.ts";
import { Interpretations } from "../../src/memory/interpretations.ts";
import { ProjectKnowledgeJobs } from "../../src/memory/knowledge-jobs.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { meaningfulEntryFilter } from "../../src/memory/maintenance-rules.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { selectTestModel, defaultTestResponder } from "../support/provider.ts";
import { sqlAll, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

const PlanRow = Schema.Struct({ detail: Schema.String });

const seenProposalPrompts: Array<string> = [];

const awaitUntil = <A, E>(
  read: Effect.Effect<A, E>,
  done: (value: A) => boolean,
  remaining = 100,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const value = yield* read;
    if (done(value) || remaining <= 0) return value;
    yield* Effect.sleep("20 millis");
    return yield* awaitUntil(read, done, remaining - 1);
  });

const decodeClusterPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      memoryEntries: Schema.optional(
        Schema.Array(
          Schema.Struct({ memoryEntryId: Schema.String, kind: Schema.String, text: Schema.String }),
        ),
      ),
    }),
  ),
);

const decodeExampleAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** What a model that follows the instructions answers: only the sections their example names. */
const answerInSectionsOf = (
  instructions: string,
  sections: Readonly<Record<string, ReadonlyArray<object>>>,
) => {
  const exampleAnswer = Option.getOrThrow(
    decodeExampleAnswer(instructions.match(/^\{"domainPages".*\}$/m)?.[0]),
  );
  return JSON.stringify(
    Record.filter(sections, (_entries, section) => Record.has(exampleAnswer, section)),
  );
};

const wikiProposalResponder = (invocation: Parameters<typeof defaultTestResponder>[0]) => {
  const instructions = invocation.system.join("\n");
  if (!instructions.includes("You propose entries for a project's wiki from its memory")) {
    return defaultTestResponder(invocation);
  }
  const userMessage = invocation.history.findLast((message) => message.role === "user");
  const content = userMessage?.content;
  const text = Schema.is(Schema.String)(content)
    ? content
    : (content ?? []).flatMap((part) => (part.type === "text" ? [part.content] : [])).join("");
  seenProposalPrompts.push(text);
  const rawJson = text.match(/Evidence cluster \(JSON\): (.*)$/s)?.[1] ?? "{}";
  const payload = Option.getOrUndefined(decodeClusterPayload(rawJson));
  const firstEntry = payload?.memoryEntries?.find((memoryEntry) => memoryEntry.kind === "user");
  const memoryEntryId = firstEntry?.memoryEntryId ?? "missing-entry";
  const noteEntryId =
    payload?.memoryEntries?.find((memoryEntry) => memoryEntry.kind === "note")?.memoryEntryId ??
    "missing-entry";
  return {
    text: answerInSectionsOf(instructions, {
      domainPages: [
        {
          slug: "refund-policy",
          title: "환불 정책",
          summary: "결제 취소 및 환불 기준을 설명합니다.",
          memoryEntryId,
          quote: firstEntry?.text.slice(0, 60) ?? "",
        },
        {
          slug: "hallucinated-page",
          title: "유령 페이지",
          summary: "없는 노드 인용",
          memoryEntryId: "does-not-exist",
          quote: "invalid",
        },
        {
          slug: "note-backed-page",
          title: "에이전트가 지은 개념",
          summary: "사용자 발언 없이 노트만 근거로 든 페이지",
          memoryEntryId: noteEntryId,
          quote: "정산",
        },
      ],
      domainRules: [
        {
          slug: "refund-policy",
          ruleId: "window",
          body: "환불은 결제 후 14일 안에 신청할 수 있다.",
          memoryEntryId,
          quote: "14일",
        },
        {
          slug: "refund-policy",
          ruleId: "impure-path",
          body: "apps/agent/src/index.ts 파일에서 검사한다.",
          memoryEntryId,
          quote: "impure",
        },
        {
          slug: "refund-policy",
          ruleId: "note-backed-rule",
          body: "정산은 영업일 기준 3일 안에 끝나야 한다.",
          memoryEntryId: noteEntryId,
          quote: "영업일",
        },
      ],
      knowledgeArticles: [
        {
          slug: "clearing-cycle",
          title: "정산 주기 배경",
          summary: "카드사 정산 일정 안내",
          body: "국내 카드사 정산은 보통 영업일 기준 2~3일이 걸린다.",
          isReusable: true,
          relatedDomainSlugs: ["refund-policy"],
          memoryEntryId: noteEntryId,
          quote: "영업일 기준",
        },
        {
          slug: "impure-normative",
          title: "금지 규칙 혼입",
          summary: "잘못 분류된 규범",
          body: "환불 승인은 반드시 관리자만 처리해야 한다.",
          isReusable: true,
          relatedDomainSlugs: ["refund-policy"],
          memoryEntryId,
          quote: "반드시",
        },
        {
          slug: "release-run",
          title: "0.8.0 릴리스 실행 기록",
          summary: "릴리스 빌드가 한 번 실패한 뒤 다시 돌려 통과했다.",
          body: "릴리스 빌드가 한 번 실패한 뒤 다시 돌려 통과했다.",
          isReusable: false,
          relatedDomainSlugs: [],
          memoryEntryId: noteEntryId,
          quote: "정산",
        },
      ],
      adrs: [],
      vocabularyEntries: [
        {
          koreanName: "환불 요청",
          englishName: "RefundRequest",
          meaning: "고객이 결제 취소를 요청한 건",
          forbiddenSynonyms: ["취소건"],
          memoryEntryId,
          quote: "환불",
        },
      ],
    }),
  };
};

testAgent({ testProvider: { responder: wikiProposalResponder } })(
  "project knowledge jobs",
  (it) => {
    it.effect(
      "uses memory_entries_meaningful_kind index for project kind counts and top topics",
      () =>
        Effect.gen(function* () {
          const countsPlan = yield* Schema.decodeUnknownEffect(Schema.Array(PlanRow))(
            yield* sqlAll(
              `EXPLAIN QUERY PLAN
           SELECT memory_entry.kind AS kind, count(*) AS count
           FROM memory_entries memory_entry
           WHERE memory_entry.project_id = ?
 AND memory_entry.kind IN ('user', 'assistant', 'tool_call', 'tool_result', 'file_observation', 'topic', 'note', 'plan')
 AND ${meaningfulEntryFilter}
           GROUP BY memory_entry.kind`,
              "p1",
            ),
          );
          expect(
            countsPlan.some((row) => row.detail.includes("memory_entries_meaningful_kind")),
          ).toBe(true);

          const topicsPlan = yield* Schema.decodeUnknownEffect(Schema.Array(PlanRow))(
            yield* sqlAll(
              `EXPLAIN QUERY PLAN
           SELECT memory_entry.id AS topic_id, memory_entry.text AS label, count(e.from_id) AS linked_count
           FROM memory_entries memory_entry
           JOIN memory_links e ON e.to_id = memory_entry.id AND e.kind = 'about'
           WHERE memory_entry.project_id = ?
 AND memory_entry.kind = 'topic'
 AND ${meaningfulEntryFilter}
           GROUP BY memory_entry.id
           ORDER BY linked_count DESC, memory_entry.seq DESC
           LIMIT 24`,
              "p1",
            ),
          );
          expect(
            topicsPlan.some((row) => row.detail.includes("memory_entries_meaningful_kind")),
          ).toBe(true);
        }),
    );

    it.effect("backfills unqueued user statements and tracks topics and corrections", () =>
      Effect.gen(function* () {
        yield* selectTestModel();
        const env = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const project = yield* (yield* Projects).add(
          yield* fs.makeTempDirectory({ directory: env.base }),
        );
        const session = yield* (yield* Sessions).create(project.id);
        const memoryEntries = yield* MemoryEntries;
        const first = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "user",
          text: "DB는 SQLite로 간다 #database",
        });
        yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "user",
          text: "아니 Postgres로 바꾸자 [corrects:SQLite] #database",
        });
        // Simulate imported history that skipped interpret_jobs.
        yield* sqlRun("DELETE FROM interpret_jobs WHERE memory_entry_id = ?", first.id);

        const jobs = yield* ProjectKnowledgeJobs;
        const before = yield* jobs.status(project.id);
        expect(before.coverage.eligibleStatements).toBe(2);
        expect(before.coverage.unqueuedStatements).toBe(1);

        yield* jobs.startTracking(project.id, { retryFailed: true });
        const finished = yield* awaitUntil(
          jobs.status(project.id),
          (view) => !KnowledgeTrackingState.guards.running(view.tracking),
        );
        expect(KnowledgeTrackingState.guards.completed(finished.tracking)).toBe(true);
        expect(finished.coverage.trackedStatements).toBe(2);
        expect(finished.coverage.unqueuedStatements).toBe(0);
      }),
    );

    it.effect(
      "proposes entries backed by user statements as a draft Overlay, leaves out note-backed rules and non-reusable knowledge, and changes Base only on approval",
      () =>
        Effect.gen(function* () {
          seenProposalPrompts.length = 0;
          yield* selectTestModel();
          const env = yield* TestEnv;
          const fs = yield* FileSystem.FileSystem;
          const project = yield* (yield* Projects).add(
            yield* fs.makeTempDirectory({ directory: env.base }),
          );
          const session = yield* (yield* Sessions).create(project.id);
          const memoryEntries = yield* MemoryEntries;
          const oldEntry = yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "user",
            text: "초기 환불 기한은 7일이다 (superseded-sentinel).",
          });
          const newEntry = yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "user",
            text: "환불 기한은 14일로 변경한다.",
          });
          yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "note",
            text: "환불은 결제 후 14일 안에 신청하며 국내 카드사 정산은 영업일 기준 2~3일이 걸린다.",
          });
          yield* (yield* Interpretations).record({
            memoryEntryId: newEntry.id,
            kind: "corrects",
            targetId: oldEntry.id,
            status: "applied",
            reason: "기한 연장",
            model: "fast-1",
          });

          const jobs = yield* ProjectKnowledgeJobs;
          yield* jobs.startWiki(project.id);
          const finished = yield* awaitUntil(
            jobs.status(project.id),
            (view) => !WikiProposalJobState.guards.running(view.wikiProposalJob),
          );
          expect(WikiProposalJobState.guards.completed(finished.wikiProposalJob)).toBe(true);
          if (WikiProposalJobState.guards.completed(finished.wikiProposalJob)) {
            expect(finished.wikiProposalJob.skippedImpure).toBe(2);
            expect(finished.wikiProposalJob.skippedWithoutUserStatement).toBe(2);
            expect(finished.wikiProposalJob.skippedNonReusableKnowledge).toBe(1);
            expect(finished.wikiProposalJob.added).toEqual({
              domainPages: 1,
              domainRules: 1,
              knowledgeArticles: 1,
              adrs: 0,
              vocabularyEntries: 1,
            });
          }
          // Superseded statement must never enter proposal prompts; existingWiki must be present.
          expect(seenProposalPrompts.length).toBeGreaterThan(0);
          expect(seenProposalPrompts.every((p) => !p.includes("superseded-sentinel"))).toBe(true);
          expect(seenProposalPrompts.every((p) => p.includes('"existingWiki"'))).toBe(true);

          const wiki = yield* Wiki;
          const baseBeforeApproval = yield* wiki.readBase(project.id);
          expect(yield* wiki.readBaseRevision(project.id)).toBe(0);
          expect(baseBeforeApproval.domainPages).toHaveLength(0);
          expect(baseBeforeApproval.knowledgeArticles).toHaveLength(0);
          expect(finished.pendingWikiProposals).toHaveLength(1);
          const { proposalId } = yield* Effect.fromOption(Arr.head(finished.pendingWikiProposals));
          expect(yield* wiki.listOverlays(project.id)).toMatchObject([
            { goalInstanceId: proposalId, origin: "wiki_proposal" },
          ]);

          const approvalOfMissingOverlay = yield* Effect.flip(
            jobs.approveWikiProposal(project.id, "proposal-that-does-not-exist"),
          );
          expect(approvalOfMissingOverlay._tag).toBe("WikiProposalNotPending");
          expect(yield* wiki.readBaseRevision(project.id)).toBe(0);

          const statusAfterApproval = yield* jobs.approveWikiProposal(project.id, proposalId);
          expect(statusAfterApproval.pendingWikiProposals).toHaveLength(0);
          const baseView = yield* wiki.readBase(project.id);
          expect(yield* wiki.readBaseRevision(project.id)).toBe(1);
          expect(baseView.domainPages.map(({ value }) => value.slug)).toEqual(["refund-policy"]);
          expect(baseView.domainPages[0]?.value.rules).toHaveLength(1);
          expect(baseView.knowledgeArticles.map(({ value }) => value.slug)).toEqual([
            "clearing-cycle",
          ]);
          expect(baseView.vocabularyEntries.map(({ value }) => value.englishName)).toEqual([
            "RefundRequest",
          ]);
        }),
    );

    it.effect(
      "a discarded wiki proposal leaves Base as it was, and a new run replaces a pending one",
      () =>
        Effect.gen(function* () {
          yield* selectTestModel();
          const env = yield* TestEnv;
          const fs = yield* FileSystem.FileSystem;
          const project = yield* (yield* Projects).add(
            yield* fs.makeTempDirectory({ directory: env.base }),
          );
          const session = yield* (yield* Sessions).create(project.id);
          const memoryEntries = yield* MemoryEntries;
          const oldEntry = yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "user",
            text: "초기 환불 기한은 7일이다.",
          });
          const newEntry = yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "user",
            text: "환불 기한은 14일로 변경한다.",
          });
          yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "note",
            text: "환불은 결제 후 14일 안에 신청하며 국내 카드사 정산은 영업일 기준 2~3일이 걸린다.",
          });
          yield* (yield* Interpretations).record({
            memoryEntryId: newEntry.id,
            kind: "corrects",
            targetId: oldEntry.id,
            status: "applied",
            reason: "기한 연장",
            model: "fast-1",
          });

          const jobs = yield* ProjectKnowledgeJobs;
          const runWikiProposalJobUntilDone = Effect.gen(function* () {
            yield* jobs.startWiki(project.id);
            return yield* awaitUntil(
              jobs.status(project.id),
              (view) => !WikiProposalJobState.guards.running(view.wikiProposalJob),
            );
          });
          const firstRunOverlays = (yield* runWikiProposalJobUntilDone).pendingWikiProposals;
          expect(firstRunOverlays).toHaveLength(1);
          const secondRunOverlays = (yield* runWikiProposalJobUntilDone).pendingWikiProposals;
          expect(secondRunOverlays).toHaveLength(1);
          const firstRunOverlay = yield* Effect.fromOption(Arr.head(firstRunOverlays));
          const secondRunOverlay = yield* Effect.fromOption(Arr.head(secondRunOverlays));
          expect(secondRunOverlay.proposalId).not.toBe(firstRunOverlay.proposalId);

          const discardOfReplacedOverlay = yield* Effect.flip(
            jobs.discardWikiProposal(project.id, firstRunOverlay.proposalId),
          );
          expect(discardOfReplacedOverlay._tag).toBe("WikiProposalNotPending");

          const statusAfterDiscard = yield* jobs.discardWikiProposal(
            project.id,
            secondRunOverlay.proposalId,
          );
          expect(statusAfterDiscard.pendingWikiProposals).toHaveLength(0);
          const baseView = yield* (yield* Wiki).readBase(project.id);
          expect(yield* (yield* Wiki).readBaseRevision(project.id)).toBe(0);
          expect(baseView.domainPages).toHaveLength(0);
        }),
    );
  },
);
