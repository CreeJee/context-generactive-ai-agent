import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { ApprovalRequester, type RelayedApprovalView, type SubagentStatusView } from "../api";
import { SessionEventScopeContext } from "../events/context";
import { appQueryKeys } from "../events/query-keys";
import { SubagentPanel } from "./subagent-panel";

const projectId = "project-1";
const sessionId = "session-1";

const agent = (
  id: string,
  fields: Pick<SubagentStatusView, "name" | "board"> & Partial<SubagentStatusView>,
): SubagentStatusView => ({
  id,
  status: "running",
  error: null,
  createdAt: 1,
  updatedAt: 1,
  ...fields,
});

/** The panel above the composer, from the conversation's subagent states and waiting approvals. */
const renderPanel = (
  subagents: readonly SubagentStatusView[],
  approvals: readonly RelayedApprovalView[],
) => {
  const client = new QueryClient();
  client.setQueryData(appQueryKeys.session.subagentStatus(projectId, sessionId), subagents);
  client.setQueryData(appQueryKeys.session.approvals(projectId, sessionId), approvals);
  return JSDOM.fragment(
    renderToStaticMarkup(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <SessionEventScopeContext.Provider value={{ projectId, sessionId }}>
            <SubagentPanel sessionId={sessionId} generating />
          </SessionEventScopeContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    ),
  );
};

/** Each running agent's item as its title and the line under it. */
const runningItems = (container: DocumentFragment) =>
  Array.from(container.querySelectorAll('[data-slot="item"]'), (item) => ({
    title: item.querySelector('[data-slot="item-title"]')?.firstChild?.textContent ?? null,
    card: item.querySelector('[data-slot="item-description"]')?.textContent ?? null,
  }));

describe("running subagents above the composer", () => {
  test("name a board agent by its role and card, and any other agent by its name", () => {
    const container = renderPanel(
      [
        agent("a1", {
          name: "card-c1-g1",
          board: {
            goalInstanceId: "g",
            cardId: "c1",
            role: "card",
            cardTitle: "로그인 화면 만들기",
          },
        }),
        agent("a2", {
          name: "card-c1-verify-run",
          board: {
            goalInstanceId: "g",
            cardId: "c1",
            role: "card_verify",
            cardTitle: "로그인 화면 만들기",
          },
        }),
        agent("a3", {
          name: "goal-verify-run",
          board: { goalInstanceId: "g", cardId: null, role: "goal_verify", cardTitle: null },
        }),
        agent("a4", { name: "helper", board: null }),
        agent("a5", { name: null, board: null }),
        agent("a6", { name: "finished", board: null, status: "completed" }),
      ],
      [],
    );
    expect(runningItems(container)).toEqual([
      { title: "카드 작업", card: "로그인 화면 만들기" },
      { title: "카드 검증", card: "로그인 화면 만들기" },
      { title: "Goal 검증", card: null },
      { title: "서브에이전트 helper", card: null },
      { title: "서브에이전트", card: null },
    ]);
  });

  test("still say which subagent asks for an approval", () => {
    const container = renderPanel(
      [],
      [
        {
          id: "approval-1",
          requester: ApprovalRequester.cases.subagent.make({
            subagentId: "a4",
            name: "helper",
          }),
          toolName: "bash",
          argumentsJson: '{"command":"rm -rf build"}',
          reason: "deletes files",
          askedBy: "review",
          createdAt: 1,
        },
      ],
    );
    expect(container.textContent).toContain("서브에이전트 helper");
  });
});
