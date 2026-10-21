// Probe 56: a second repeat of tick-window and scroll phases to bound run-to-run variance.
// Uses the same probe-53/55 instrumentation; writes build/ui-history-cost-repeat.json.
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("build/tmp", { recursive: true });
const { chromium } = await import(
  "/Users/creejee/etc/context-generactive-agent/node_modules/playwright/index.mjs"
);
const origin = "http://127.0.0.1:5173";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const COUNT = 400;
const messageAt = (i) => ({
  id: `m-${String(i).padStart(3, "0")}`,
  role: i % 2 === 0 ? "user" : "assistant",
  parts: [{ type: "text", content: i % 2 === 0 ? `USER-${i}` : `답변 ${i} — 본문 문단` }],
});
const runStateTemplate = {
  running: null, lastRun: null, lease: { state: "mine" },
  context: { usedTokens: null, cachedTokens: null, cacheRatio: null, compactionStage: null, windowTokens: 320000, windowKnown: true, compactAtTokens: 0 },
  workflow: { phase: "chat", goal: null, plan: null, ledger: [] },
  execution: { kind: "idle" }, providerRetry: null,
  actions: {
    phases: { chat: { allowed: true }, goal: { allowed: true }, plan: { allowed: true }, execute: { allowed: false, reason: "plan_not_ready" }, verify: { allowed: true }, completed: { allowed: false, reason: "goal_terminal" } },
    controls: { pause: { allowed: false, reason: "goal_missing" }, resume: { allowed: false, reason: "goal_missing" }, stop: { allowed: false, reason: "goal_missing" } },
  },
  uncertainRuns: [],
};
const probeInit = `
(() => {
  const state = () => (globalThis.__uiProbe ??= { renders: {}, commits: [] });
  globalThis.__uiProbe = state();
  globalThis.__uiProbe.render = (component, messageId) => {
    const s = state();
    const key = component + ":" + (messageId ?? "-");
    s.renders[key] = (s.renders[key] ?? 0) + 1;
  };
  globalThis.__uiProbeCommit = (fn, args) => {
    const started = performance.now();
    try {
      return fn.apply(null, args);
    } finally {
      state().commits.push(Number((performance.now() - started).toFixed(3)));
    }
  };
  globalThis.__uiProbe.reset = () => { globalThis.__uiProbe = state(); };
  if (!globalThis.__uiProbeLongtasks) {
    globalThis.__uiProbeLongtasks = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        globalThis.__uiProbeLongtasks.push({ startTime: Math.round(entry.startTime), duration: Math.round(entry.duration) });
    }).observe({ entryTypes: ["longtask"] });
  }
})();
`;
const browser = await chromium.launch({ headless: true, chromiumSandbox: false, args: ["--single-process"] });
const context = await browser.newContext();
await context.addInitScript(probeInit);
let messagePatched = false;
await context.route("**/app/entry/chat/message.tsx*", async (route) => {
  const response = await route.fetch();
  const body = await response.text();
  const anchor = 'const isUser = message.role === "user";';
  const marker = 'globalThis.__uiProbe && globalThis.__uiProbe.render("MessageView", message.id);';
  if (!body.includes(anchor)) return route.fulfill({ response });
  messagePatched = true;
  return route.fulfill({ response, body: body.replace(anchor, `${anchor}\n  ${marker}`) });
});
let historyPatched = false;
await context.route("**/app/entry/chat/chat-history.tsx*", async (route) => {
  const response = await route.fetch();
  const body = await response.text();
  const anchor = "children: renderMessage(message, index)";
  if (!body.includes(anchor)) return route.fulfill({ response });
  historyPatched = true;
  const marker = 'globalThis.__uiProbe && globalThis.__uiProbe.render("HistoryRow", message.id),';
  return route.fulfill({ response, body: body.replace(anchor, `children: [${marker} renderMessage(message, index)]`) });
});
let clientPatched = false;
await context.route(/deps\/client-/, async (route) => {
  const response = await route.fetch();
  const body = await response.text();
  const params = "root, finishedWork, lanes, spawnedLane, updatedLanes, suspendedRetryLanes, suspendedState, suspendedCommitReason, completedRenderEndTime";
  const definition = `function commitRoot(${params}) {`;
  if (!body.includes(definition)) return route.fulfill({ response });
  clientPatched = true;
  const renamed = body.replace(definition, `function commitRootImpl(${params}) {`);
  const patched = renamed.replaceAll(
    `commitRoot(${params})`,
    `globalThis.__uiProbeCommit && globalThis.__uiProbeCommit(commitRootImpl, [${params}])`,
  );
  return route.fulfill({ response, body: patched });
});
let tickMode = false;
await context.route("**/api/**", async (route) => {
  const url = new URL(route.request().url());
  const json = (body, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  if (url.pathname === "/api/auth") return json({ provider: url.searchParams.get("provider"), status: "signed-in" });
  if (url.pathname === "/api/models")
    return json({ models: [{ id: "fixture", displayName: "Fixture", reasoningEfforts: [], capabilities: { inputModalities: ["text", "image"], tools: true } }], selected: { provider: "openai", model: "fixture" } });
  if (url.pathname === "/api/projects")
    return json([{ id: PROJECT, root: "/tmp/fixture-root", name: "fixture", crossRecallExcluded: false, permissionMode: "full", createdAt: "2026-01-01T00:00:00.000Z", hiddenAt: null }]);
  if (url.pathname === "/api/sessions")
    return json([{ id: SESSION, projectId: PROJECT, title: "fixture", createdAt: "2026-01-01T00:00:00.000Z", agent: null, archivedAt: null, importedFrom: null, worktreePath: null, branch: null }]);
  if (url.pathname.startsWith(`/api/sessions/${SESSION}/lease`)) return json({ state: "mine" });
  if (url.pathname === `/api/sessions/${SESSION}`) return json(runStateTemplate);
  if (url.pathname === `/api/sessions/${SESSION}/queue`) return json({ items: [], nextDelivery: { kind: "empty" } });
  if (url.pathname.endsWith("/subagents") || url.pathname.endsWith("/approvals") || url.pathname.endsWith("/decisions") || url.pathname.endsWith("/btw")) return json([]);
  if (url.pathname.endsWith("/trace")) return json({ tasks: [], cursor: 0 });
  if (url.pathname.endsWith("/trace/stream"))
    return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: snapshot\ndata: {\"tasks\":[],\"cursor\":0}\n\n" });
  if (url.pathname.endsWith("/board")) return json({ columns: [] });
  if (url.pathname.endsWith("/kanban")) return json({ active: false });
  if (url.pathname.endsWith("/agents")) return json({ files: [], agents: [] });
  if (url.pathname.endsWith("/skills")) return json({ skills: [] });
  if (url.pathname === "/api/accounts") return json({ profiles: [], login: { status: "idle" } });
  if (url.pathname === "/api/accounts/quota") return json({ ok: true });
  if (url.pathname === "/api/settings/image")
    return json({ mode: "off", crossProviderConsent: "unset", models: {} });
  if (url.pathname === "/api/chat" && route.request().method() === "POST") {
    if (!tickMode) {
      await new Promise((r) => setTimeout(r, 1200));
      const chunk = (data) => `data: ${JSON.stringify(data)}\n\n`;
      let frames = chunk({ type: "RUN_STARTED", threadId: SESSION, runId: "run-fixture-1", timestamp: Date.now() });
      frames += chunk({ type: "TEXT_MESSAGE_START", messageId: "assistant-tick", role: "assistant", timestamp: Date.now() });
      frames += chunk({ type: "RUN_FINISHED", threadId: SESSION, runId: "run-fixture-1", timestamp: Date.now(), finishReason: "stop" });
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: frames });
    }
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        const chunk = (data) => controller.enqueue(enc.encode(`data: ${JSON.stringify(data)}\n\n`));
        chunk({ type: "RUN_STARTED", threadId: SESSION, runId: "run-fixture-1", timestamp: Date.now() });
        setTimeout(() => {
          chunk({ type: "TEXT_MESSAGE_START", messageId: "assistant-tick", role: "assistant", timestamp: Date.now() });
          chunk({ type: "TEXT_MESSAGE_CONTENT", messageId: "assistant-tick", delta: "첫 문장", timestamp: Date.now() });
          setTimeout(() => {
            chunk({ type: "TEXT_MESSAGE_CONTENT", messageId: "assistant-tick", delta: " 두 번째 문장", timestamp: Date.now() });
            setTimeout(() => {
              chunk({ type: "RUN_FINISHED", threadId: SESSION, runId: "run-fixture-1", timestamp: Date.now(), finishReason: "stop" });
              controller.close();
            }, 700);
          }, 700);
        }, 300);
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }
  if (url.pathname === "/api/chat" && route.request().method() === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? "20");
    const before = url.searchParams.get("before");
    const end = before === null ? COUNT : Number(before.replace("c", ""));
    const start = Math.max(0, end - limit);
    const slice = Array.from({ length: end - start }, (_, k) => messageAt(start + k));
    const truncated = start > 0;
    return json({
      messages: slice,
      activeRun: null,
      interrupts: null,
      page: truncated ? { truncated: true, cursor: `c${start}` } : { truncated: false },
    });
  }
  if (url.pathname === "/api/events")
    return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: ready\ndata: {\"revision\":1}\n\n" });
  return json({});
});
const METRIC_NAMES = ["TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "LayoutCount", "RecalcStyleCount", "Nodes"];
const deltaOf = (before, after) =>
  Object.fromEntries(METRIC_NAMES.map((n) => [n, Number((after[n] - before[n]).toFixed(4))]));
const commitStats = (commits) => ({
  count: commits.length,
  totalMs: Number(commits.reduce((n, c) => n + c, 0).toFixed(2)),
  maxMs: commits.length ? Number(Math.max(...commits).toFixed(2)) : 0,
});
const results = { messagePatched, historyPatched, clientPatched };
{
  // tick window repeat
  tickMode = true;
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send("Performance.enable");
  const metricsNow = async () =>
    Object.fromEntries((await session.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  await page.goto(`${origin}/?project=${PROJECT}&session=${SESSION}`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-chat-message]").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.evaluate(() => globalThis.__uiProbe.reset());
  await page.evaluate(() => { globalThis.__uiProbeLongtasks.length = 0; });
  const before = await metricsNow();
  await page.locator("textarea").first().fill("스트리밍 틱 테스트");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1600);
  const after = await metricsNow();
  const probe = await page.evaluate(() => ({
    renders: globalThis.__uiProbe.renders,
    commits: globalThis.__uiProbe.commits,
    longtasks: globalThis.__uiProbeLongtasks,
  }));
  const historyRows = Object.entries(probe.renders).filter(([k]) => k.startsWith("HistoryRow:m-"));
  const messageViews = Object.entries(probe.renders).filter(([k]) => k.startsWith("MessageView:m-"));
  results.tickWindow = {
    metrics: deltaOf(before, after),
    historyRowCount: historyRows.length,
    messageViewCount: messageViews.length,
    historyRowRenders: historyRows[0]?.[1] ?? 0,
    historyRowRendersAll: historyRows.map(([, v]) => v),
    messageViewRendersAll: messageViews.map(([, v]) => v),
    newMessageRenders: Object.fromEntries(Object.entries(probe.renders).filter(([k]) => !k.includes(":m-"))),
    commits: commitStats(probe.commits),
    longtasks: probe.longtasks,
  };
  await page.close();
}
{
  // scroll repeat
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send("Performance.enable");
  const metricsNow = async () =>
    Object.fromEntries((await session.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  await page.goto(`${origin}/?project=${PROJECT}&session=${SESSION}`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-chat-message]").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.mouse.move(640, 400);
  const readProbe = () =>
    page.evaluate(() => ({
      renders: globalThis.__uiProbe.renders,
      commits: globalThis.__uiProbe.commits,
      longtasks: globalThis.__uiProbeLongtasks,
      domCount: document.querySelectorAll("[data-chat-message]").length,
    }));
  await page.evaluate(() => globalThis.__uiProbe.reset());
  await page.evaluate(() => { globalThis.__uiProbeLongtasks.length = 0; });
  let before = await metricsNow();
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(1200);
  let after = await metricsNow();
  let probe = await readProbe();
  const oldRows = Object.entries(probe.renders).filter(([k]) => k.includes(":m-3") && Number(k.split(":m-")[1]) >= 340 && Number(k.split(":m-")[1]) < 360);
  results.smallScroll = {
    metrics: deltaOf(before, after),
    domCount: probe.domCount,
    oldRowCount: oldRows.length,
    oldRowMaxRenders: oldRows.reduce((n, [, v]) => Math.max(n, v), 0),
    newRowCount: Object.keys(probe.renders).length - oldRows.length,
    commits: commitStats(probe.commits),
    longtasks: probe.longtasks,
  };
  await page.evaluate(() => globalThis.__uiProbe.reset());
  await page.evaluate(() => { globalThis.__uiProbeLongtasks.length = 0; });
  before = await metricsNow();
  await page.mouse.wheel(0, -60000);
  await page.waitForTimeout(2500);
  after = await metricsNow();
  probe = await readProbe();
  results.prepend = {
    metrics: deltaOf(before, after),
    domCount: probe.domCount,
    firstText: (await page.locator("[data-chat-message]").first().innerText()).slice(0, 24),
    prependedRowCount: Object.keys(probe.renders).filter(([k]) => k.includes(":m-34")).length,
    prependedRowRenders: Object.entries(probe.renders).filter(([k]) => k.includes(":m-34")).slice(0, 4).map(([k, v]) => ({ key: k, renders: v })),
    existingRowCount: Object.keys(probe.renders).filter(([k]) => k.includes(":m-38")).length,
    existingRowRenders: Object.entries(probe.renders).filter(([k]) => k.includes(":m-38")).slice(0, 4).map(([k, v]) => ({ key: k, renders: v })),
    commits: commitStats(probe.commits),
    longtasks: probe.longtasks,
  };
  await page.close();
}
writeFileSync("build/ui-history-cost-repeat.json", JSON.stringify(results, null, 1));
console.log(JSON.stringify(results, null, 1).slice(0, 2600));
await browser.close();
