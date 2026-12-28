import { it } from "@effect/vitest";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Cause, Effect } from "effect";
import { BundleEvent, type ReportBundle } from "memory-agent/definitions";
import { createMemoryRouter, RouterProvider } from "react-router";
import { render } from "vitest-browser-react";
import { describe, expect, vi } from "vite-plus/test";
import "../../app.css";
import ReportPage from "../../routes/report";
import { DiagnosisText } from "./report-diagnosis-model";
import { DraftEvidence, reportText, shareableText } from "./report-draft-model";

const sdkCall = Effect.fn("ReportDraftBrowserTest.sdkCall")(<A,>(call: () => A | PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(call()),
    catch: (cause) => new Cause.UnknownError(cause),
  }),
);

describe("independent report entry", () => {
  it.live("renders an editable draft without fetching session, run, or AI data", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fetchedPaths: string[] = [];
        const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
          const raw = input instanceof Request ? input.url : String(input);
          fetchedPaths.push(new URL(raw, window.location.origin).pathname);
          return Promise.resolve(new Response("", { status: 503 }));
        });
        const router = createMemoryRouter([{ path: "/report", Component: ReportPage }], {
          initialEntries: ["/report"],
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            router.dispose();
            fetch.mockRestore();
          }),
        );
        const screen = yield* sdkCall(() =>
          render(
            <I18nProvider i18n={i18n}>
              <RouterProvider router={router} />
            </I18nProvider>,
          ),
        );
        yield* sdkCall(() =>
          expect.element(screen.getByText("어떤 문제가 있었나요?")).toBeVisible(),
        );
        yield* sdkCall(() =>
          expect
            .element(
              screen.getByText(
                "채팅이나 실행이 멈춰도 여기서 증상을 기록할 수 있습니다. 이 화면은 제보를 자동으로 전송하지 않습니다. 직접 누를 때만 개발자 Discord 웹훅으로 보냅니다.",
              ),
            )
            .toBeVisible(),
        );
        yield* sdkCall(() =>
          expect.element(screen.getByRole("button", { name: "제보문 복사" })).toBeVisible(),
        );
        yield* sdkCall(() =>
          expect.element(screen.getByRole("button", { name: "텍스트 파일 저장" })).toBeVisible(),
        );
        const preview = screen.container.querySelector("#report-preview");
        expect(preview).not.toBeNull();
        expect(preview?.hasAttribute("readonly")).toBe(false);
        expect(fetchedPaths).toEqual(["/api/reports/delivery"]);
      }),
    ),
  );

  it.live("asks once for the named session and its evidence, and again only on a retry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = "/api/reports/sessions";
        const evidence = "/api/reports/evidence";
        const fetchedPaths: string[] = [];
        const requests = (path: string) => fetchedPaths.filter((fetched) => fetched === path);
        const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
          const raw = input instanceof Request ? input.url : String(input);
          fetchedPaths.push(new URL(raw, window.location.origin).pathname);
          return Promise.resolve(new Response("", { status: 503 }));
        });
        const router = createMemoryRouter([{ path: "/report", Component: ReportPage }], {
          initialEntries: ["/report?project=project-1&session=session-1"],
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            router.dispose();
            fetch.mockRestore();
          }),
        );
        const screen = yield* sdkCall(() =>
          render(
            <I18nProvider i18n={i18n}>
              <RouterProvider router={router} />
            </I18nProvider>,
          ),
        );
        const reopen = screen.getByRole("button", { name: "분석 세션 다시 열기" });
        const recollect = screen.getByRole("button", { name: "증거 묶음 다시 모으기" });
        yield* sdkCall(() => expect.element(reopen).toBeVisible());
        yield* sdkCall(() => expect.element(recollect).toBeVisible());
        expect([requests(sessions).length, requests(evidence).length]).toEqual([1, 1]);

        yield* sdkCall(() => reopen.click());
        yield* sdkCall(() => expect.poll(() => requests(sessions).length).toBe(2));
        yield* sdkCall(() => expect.element(reopen).toBeVisible());
        expect(requests(evidence).length).toBe(1);

        yield* sdkCall(() => recollect.click());
        yield* sdkCall(() => expect.poll(() => requests(evidence).length).toBe(2));
        yield* sdkCall(() => expect.element(recollect).toBeVisible());
        expect(requests(sessions).length).toBe(2);
      }),
    ),
  );

  it.live("formats draft text, evidence bundle, and diagnosis sections cleanly", () =>
    Effect.sync(() => {
      const noEvidence = reportText({
        fields: { symptom: "승인이 반복돼요", expected: "채팅 계속", actual: "승인 대기" },
        createdAt: "2026-09-26",
      });
      expect(noEvidence).toContain("승인이 반복돼요");
      expect(noEvidence).toContain("첨부된 증거 없음. 위 설명만으로 제보합니다.");

      const text = (value: string) => ({ text: value, cut: false });
      const bundle: ReportBundle = {
        version: 3,
        collectedAt: "2026-10-18T00:00:00Z",
        limits: { runs: 30, eventsPerRun: 60, textChars: 1_500, failureChars: 6_000 },
        environment: {
          release: "1.2.3",
          platform: "darwin-arm64",
          runtime: "node 24",
          provider: "openai",
          model: "gpt",
          kanbanConcurrency: null,
        },
        session: { ref: "abc123", title: null, runCount: 40 },
        integrations: { status: "failed", items: [], truncated: false },
        loops: { status: "empty", items: [], truncated: false },
        boards: { status: "empty", items: [], truncated: false },
        defects: { status: "empty", items: [], truncated: false },
        unlinked: { status: "empty", items: [], truncated: false },
        timeline: {
          status: "available",
          truncated: true,
          items: [
            {
              seq: 40,
              ref: "r40",
              status: "completed",
              startedAt: "2026-10-18T00:00:00Z",
              finishedAt: null,
              error: null,
              eventsCut: false,
              failedSpans: [],
              spanTotals: [],
              spanTotalsCut: false,
              events: [
                BundleEvent.cases.ToolCall.make({
                  seq: 2,
                  name: "read_file",
                  at: "2026-10-18T00:00:01Z",
                  input: text('{"path":"x"}'),
                  result: { ok: false, at: "2026-10-18T00:00:02Z", text: text("ENOENT x") },
                }),
              ],
            },
          ],
        },
      };
      const evidence = DraftEvidence.collected({ bundle });
      const draft = reportText({
        fields: { symptom: "파일을 못 읽어요", expected: "", actual: "" },
        createdAt: "2026-10-18",
        evidence,
      });
      expect(draft).toContain(
        "전체 내용: 첨부 context-agent-evidence.json (세션 #abc123, run 1/40개)",
      );
      expect(draft).toContain("- run-40 completed; 실패한 도구 run-40/call-2 read_file");
      expect(draft).toContain("MCP·외부 에이전트: 수집 실패");
      expect(draft).toContain("세션 타임라인: 오래된 항목은 상한 때문에 빠졌음");
      expect(draft).not.toContain("ENOENT x");
      expect(shareableText(draft, evidence)).toContain('"text": "ENOENT x"');
      expect(shareableText(draft, DraftEvidence.failed())).toBe(draft);

      const included = reportText({
        fields: { symptom: "승인이 반복돼요", expected: "", actual: "" },
        createdAt: "2026-10-12",
        diagnosis: DiagnosisText.included({
          diagnosis: {
            summary: "승인 응답이 저장되지 않아 같은 요청이 반복된다.",
            observations: [{ text: "승인 요청 3회", evidenceIds: ["run-2"] }],
            hypotheses: [{ text: "응답 저장 누락 가능성" }],
          },
        }),
      });
      expect(included).toContain(
        "## AI 진단 요약 (사용자가 검토함)\n승인 응답이 저장되지 않아 같은 요청이 반복된다.",
      );
      expect(included).toContain(
        "## AI 진단: 관측 (증거 묶음에서 확인)\n- 승인 요청 3회 (근거: run-2)",
      );
      expect(included).toContain("## AI 진단: 가설 (검증되지 않은 추정)\n- 응답 저장 누락 가능성");

      const failed = reportText({
        fields: { symptom: "승인이 반복돼요", expected: "", actual: "" },
        createdAt: "2026-10-12",
        diagnosis: DiagnosisText.failed({ reason: "model_unavailable" }),
      });
      expect(failed).toContain("승인이 반복돼요");
      expect(failed).toContain(
        "AI 진단: 실패 (선택한 모델을 쓸 수 없습니다(로그인과 모델 선택을 확인해 주십시오)). 이 제보는 사용자 설명과 증거 묶음뿐입니다.",
      );
    }),
  );
});
