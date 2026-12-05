import { i18n } from "@lingui/core";
import { Cause, Data, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * The sidebar's decision inbox gathers what waits in every listed project, not only the open one.
 * It runs in jsdom without a browser.
 *
 * The jsdom globals must exist before any component module loads, and this file's static imports of
 * app modules would hoist above the setup, so the inbox modules load dynamically after it.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

// jsdom does not implement matchMedia, which the sidebar's mobile query reads.
Object.defineProperty(dom.window, "matchMedia", {
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, "matchMedia", {
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
  configurable: true,
  writable: true,
});

// jsdom does not implement the Web Animations API, which the Drawer's presence code reads to know
// when an exit is over; an empty list means "already finished".
dom.window.Element.prototype.getAnimations = () => [];

// jsdom does not implement ResizeObserver, which the Drawer (sheet) binds to measure the edge.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(dom.window, "ResizeObserver", {
  value: ResizeObserverStub,
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, "ResizeObserver", {
  value: ResizeObserverStub,
  configurable: true,
  writable: true,
});

// The globals the inbox's modules read must exist before they load. Node defines some of them as
// getter-only, so each is redefined; defineProperty takes any property name, which is what makes
// plain string keys work without assertions.
const installedGlobals = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "Element",
  "Node",
  "Text",
  "DocumentFragment",
  "HTMLElement",
  "SVGElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "HTMLAnchorElement",
  "HTMLSlotElement",
  "HTMLDialogElement",
  "ShadowRoot",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] satisfies readonly string[];

for (const key of installedGlobals) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}

// React's act only flushes updates when the environment says it is a test.
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@lingui/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { SidebarMenu, SidebarProvider } = await import("../../components/ui/sidebar");
const { api } = await import("../api");
const { projectQueries } = await import("../queries/project");
const { DecisionInbox } = await import("./decision-inbox");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect, vi } = await import("vite-plus/test");

type DecisionInboxItem = import("../api").DecisionInboxItem;
type DecisionKind = import("../api").DecisionKind;
type WaitingApproval = import("../api").WaitingApproval;
type RootType = import("react-dom/client").Root;

const Kind = Data.taggedEnum<DecisionKind>();
const State = Data.taggedEnum<DecisionInboxItem["state"]>();

const decisionOf = (requestId: string): DecisionInboxItem => ({
  requestId,
  sessionId: "session-1",
  goalInstanceId: "goal-1",
  cardId: "card-1",
  kind: Kind.RetryExhausted({ attempts: 3 }),
  factsSeq: 1,
  factsChanged: false,
  createdAt: 0,
  state: State.Pending(),
  sessionTitle: null,
  cardTitle: "카드",
});

const relayedApproval: WaitingApproval = {
  _tag: "Relayed",
  sessionId: "session-relayed",
  sessionTitle: "위임한 대화",
  approval: {
    id: "approval-1",
    requester: { _tag: "subagent", subagentId: "child-1", name: null },
    toolName: "write_outside_file",
    argumentsJson: JSON.stringify({ path: "/tmp/out.txt", content: "hello", reason: "기록" }),
    reason: "호출마다 묻는 도구입니다.",
    askedBy: "every_call",
    createdAt: 1,
  },
};

const mounts: RootType[] = [];

const documentRef = dom.window.document;

const sdkCall = Effect.fn("decisionInbox.sdkCall")(function* <A>(
  operation: () => A | PromiseLike<A>,
) {
  return yield* Effect.tryPromise({
    try: () => Promise.resolve(operation()),
    catch: (cause) => new Cause.UnknownError(cause),
  });
});

/**
 * React's act around `work`; returning a promise makes act wait for the work it scheduled. The query
 * cache tells its observers on a timer, so the wait outlasts that timer.
 */
const acting = (work: () => void) =>
  sdkCall(() =>
    act(() => {
      work();
      return Effect.runPromise(Effect.sleep("10 millis"));
    }),
  );

afterEach(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forEach(mounts.splice(0), (root) => acting(() => root.unmount()), {
        discard: true,
      });
      documentRef.body.replaceChildren();
      vi.restoreAllMocks();
    }),
  ),
);

/** Mounts the inbox over the two listed projects and gives where it rendered. */
const mountInbox = Effect.fn("decisionInbox.mount")(function* (
  client: InstanceType<typeof QueryClient>,
  onOpenSession: (projectId: string, sessionId: string) => void,
) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() =>
    root.render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <SidebarProvider>
            <SidebarMenu>
              <DecisionInbox
                projects={[
                  { id: "alpha", name: "Alpha" },
                  { id: "beta", name: "Beta" },
                ]}
                onOpenCard={() => {}}
                onOpenSession={onOpenSession}
              />
            </SidebarMenu>
          </SidebarProvider>
        </QueryClientProvider>
      </I18nProvider>,
    ),
  );
  return container;
});

const buttonNamed = (name: string) =>
  Array.from(documentRef.querySelectorAll("button")).find(
    (button) => button.textContent.trim() === name,
  );

describe("DecisionInbox (jsdom)", () => {
  it.live("the badge counts the decisions waiting in every listed project", () =>
    Effect.gen(function* () {
      const decisions = {
        alpha: [decisionOf("a-1")],
        beta: [decisionOf("b-1"), decisionOf("b-2")],
      };
      const waitingIn = (project: string) =>
        project === "alpha" || project === "beta" ? decisions[project] : [];
      vi.spyOn(api, "decisionInbox").mockImplementation((project) =>
        Promise.resolve(waitingIn(project)),
      );
      vi.spyOn(api, "projectBoards").mockImplementation(() => Promise.resolve([]));
      vi.spyOn(api, "waitingApprovals").mockImplementation(() => Promise.resolve([]));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(projectQueries.decisions("alpha").queryKey, decisions.alpha);
      client.setQueryData(projectQueries.decisions("beta").queryKey, decisions.beta);
      client.setQueryData(projectQueries.boards("alpha").queryKey, []);
      client.setQueryData(projectQueries.boards("beta").queryKey, []);
      const container = yield* mountInbox(client, () => {});

      const badge = container.querySelector('[data-slot="sidebar-menu-badge"]');
      expect(badge?.textContent).toBe("3");
    }),
  );

  it.live("tool approvals are counted, shown, and a relayed one is answered from the inbox", () =>
    Effect.gen(function* () {
      const approvals: ReadonlyArray<WaitingApproval> = [
        relayedApproval,
        {
          _tag: "Conversation",
          sessionId: "session-own",
          sessionTitle: "직접 묻는 대화",
          runId: "run-1",
          requestedAt: 2,
          toolNames: ["save_code_skill", "run_command"],
        },
      ];
      vi.spyOn(api, "decisionInbox").mockImplementation(() => Promise.resolve([]));
      vi.spyOn(api, "projectBoards").mockImplementation(() => Promise.resolve([]));
      vi.spyOn(api, "waitingApprovals").mockImplementation((project) =>
        Promise.resolve(project === "alpha" ? approvals : []),
      );
      const answered = vi
        .spyOn(api, "answerApproval")
        .mockImplementation(() => Promise.resolve([]));
      const opened: Array<readonly [string, string]> = [];
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(projectQueries.approvals("alpha").queryKey, approvals);
      const container = yield* mountInbox(client, (projectId, sessionId) => {
        opened.push([projectId, sessionId]);
      });

      const badge = container.querySelector('[data-slot="sidebar-menu-badge"]');
      expect(badge?.textContent).toBe("2");

      yield* acting(() => buttonNamed("판단 대기")?.click());
      const sheet = documentRef.body.textContent;
      expect(sheet).toContain("도구 승인 2개");
      expect(sheet).toContain("save_code_skill, run_command");
      expect(sheet).toContain("직접 묻는 대화");
      expect(sheet).toContain("위임한 대화");
      expect(sheet).toContain("/tmp/out.txt");
      expect(sheet).toContain("서브에이전트");
      const openButtons = Array.from(documentRef.querySelectorAll("button")).filter(
        (button) => button.textContent.trim() === "대화 열기",
      );
      expect(openButtons).toHaveLength(2);

      yield* acting(() => buttonNamed("승인")?.click());
      expect(answered).toHaveBeenCalledWith("session-relayed", "approval-1", true);

      yield* acting(() => openButtons[1]?.click());
      expect(opened).toEqual([["alpha", "session-own"]]);
    }),
  );

  it.live("a Plan that waits for approval is counted and only opens its conversation", () =>
    Effect.gen(function* () {
      const approvals: ReadonlyArray<WaitingApproval> = [
        {
          _tag: "Plan",
          sessionId: "session-plan",
          sessionTitle: "Plan을 만든 대화",
          requestedAt: 3,
          planVersion: 1,
          summary: "결제 흐름을 고친다",
          cardCount: 4,
        },
      ];
      vi.spyOn(api, "decisionInbox").mockImplementation(() => Promise.resolve([]));
      vi.spyOn(api, "projectBoards").mockImplementation(() => Promise.resolve([]));
      vi.spyOn(api, "waitingApprovals").mockImplementation((project) =>
        Promise.resolve(project === "alpha" ? approvals : []),
      );
      const opened: Array<readonly [string, string]> = [];
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(projectQueries.approvals("alpha").queryKey, approvals);
      const container = yield* mountInbox(client, (projectId, sessionId) => {
        opened.push([projectId, sessionId]);
      });

      const badge = container.querySelector('[data-slot="sidebar-menu-badge"]');
      expect(badge?.textContent).toBe("1");

      yield* acting(() => buttonNamed("판단 대기")?.click());
      const row = documentRef.querySelector('[aria-label="Plan을 만든 대화 Plan 승인"]');
      expect(row?.textContent).toContain("Plan 승인");
      expect(row?.textContent).toContain("결제 흐름을 고친다");
      expect(row?.textContent).toContain("카드 4개");
      // The Plan is approved in its conversation: the row has no button but the one that opens it.
      const buttons = Array.from(row?.querySelectorAll("button") ?? []);
      expect(buttons.map((button) => button.textContent.trim())).toEqual(["대화 열기"]);

      yield* acting(() => buttons[0]?.click());
      expect(opened).toEqual([["alpha", "session-plan"]]);
    }),
  );
});
