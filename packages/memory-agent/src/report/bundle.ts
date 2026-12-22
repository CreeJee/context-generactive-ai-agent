import {
  Array as Arr,
  Config,
  DateTime,
  Effect,
  HashMap,
  Match,
  MutableHashMap,
  Option,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { SqlClient, SqlSchema } from "effect/sql";
import { GlobalConfig } from "../config/global-config.ts";
import { AgentLinkState, AgentTrustState, ExternalAgents } from "../external-agents/agents.ts";
import { Importer } from "../imports/importer.ts";
import { BoardHealth } from "../kanban/board-health.ts";
import { McpServers, McpServerState } from "../mcp/servers.ts";
import type { Project } from "../projects/projects.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import { DefectReporter } from "../runtime/defect-reporter.ts";
import { FailedSpans, type RunSpanTotals } from "../runtime/failed-spans.ts";
import { hostPlatform } from "../runtime/host-system.ts";
import { fallbackLogged } from "../runtime/logged-failures.ts";
import { LoopHealth } from "../runtime/loop-health.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { attemptFailureCode } from "../work-trace/contracts.ts";
import { WorkTraceStore } from "../work-trace/store.ts";
import {
  BundleEvent,
  type BundleRun,
  type BundleSectionStatus,
  type BundleText,
  type ReportBundle,
} from "./bundle-contract.ts";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";

/** How much of a session a bundle holds (decided 2026-10-18). */
export const bundleLimits = {
  runs: 30,
  eventsPerRun: 60,
  textChars: 1_500,
  /** A failed tool result or run error keeps more: the cause is usually in it. */
  failureChars: 6_000,
  unlinked: 20,
  /** The newest failed spans a run keeps (2026-11-03). */
  failedSpansPerRun: 20,
  /** The longest span totals a run keeps (2026-11-04). */
  spanTotalsPerRun: 20,
  /** The newest messages that asked for a run, kept ahead of its other events (2026-11-04). */
  promptsPerRun: 3,
} as const;

/** Local ids leave the machine only as this much of their SHA-256. */
const refLength = 12;

/** Joins texts for one redaction pass; no detector's value pattern crosses it. */
const separator = "\n\u0000␞\u0000\n";

const RunRow = Schema.Struct({
  seq: Schema.Finite,
  run_id: Schema.String,
  status: Schema.String,
  started_at: Schema.Finite,
  finished_at: Schema.NullOr(Schema.Finite),
  error: Schema.NullOr(Schema.String),
  error_len: Schema.NullOr(Schema.Finite),
  error_code: Schema.NullOr(Schema.String),
});
const NodeRow = Schema.Struct({
  kind: Schema.Literals(["user", "assistant", "tool_call", "tool_result"]),
  run_id: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  excerpt: Schema.String,
  len: Schema.Finite,
  tool_call_id: Schema.NullOr(Schema.String),
  tool_name: Schema.NullOr(Schema.String),
  ok: Schema.NullOr(Schema.Finite),
  /** How many nodes its run has, and this one's place counting back from the newest. */
  run_total: Schema.Finite,
  back: Schema.Finite,
});
type NodeRow = typeof NodeRow.Type;
const PromptRow = Schema.Struct({
  run_id: Schema.String,
  created_at: Schema.String,
  excerpt: Schema.String,
  len: Schema.Finite,
});
const ApprovalRow = Schema.Struct({
  run_id: Schema.String,
  status: Schema.String,
  requested_at: Schema.Finite,
  resolved_at: Schema.NullOr(Schema.Finite),
  tool: Schema.NullOr(Schema.String),
  approved: Schema.NullOr(Schema.Finite),
});
const BoardRow = Schema.Struct({ goal_instance_id: Schema.String, status: Schema.String });
const CardRow = Schema.Struct({
  goal_instance_id: Schema.String,
  card_id: Schema.String,
  failure_streak: Schema.Finite,
  replans: Schema.Finite,
  reason: Schema.NullOr(Schema.String),
});

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** Rows grouped once by a key, keeping their order: a lookup per key instead of a scan. */
const groupedBy = <Row>(rows: ReadonlyArray<Row>, keyOf: (row: Row) => string) => {
  const groups = HashMap.fromIterable(Object.entries(Arr.groupBy(rows, keyOf)));
  return (key: string): ReadonlyArray<Row> => Option.getOrElse(HashMap.get(groups, key), () => []);
};

/** A run's longest span totals; cut when the recorder dropped spans or the bundle left some out. */
const runSpanTotals = Option.match({
  onNone: () => ({ spanTotals: [], spanTotalsCut: false }),
  onSome: (recorded: RunSpanTotals) => ({
    spanTotals: recorded.totals
      .slice(0, bundleLimits.spanTotalsPerRun)
      .map((total) => ({ ...total, firstStartedAt: iso(total.firstStartedAt) })),
    spanTotalsCut: recorded.dropped > 0 || recorded.totals.length > bundleLimits.spanTotalsPerRun,
  }),
});

/** An MCP server's state by its case name, with the failure code when it failed. */
const mcpStatus = McpServerState.$match({
  untrusted: () => ({ status: "untrusted", code: null }),
  changed: () => ({ status: "changed", code: null }),
  trusted: () => ({ status: "trusted", code: null }),
  connected: () => ({ status: "connected", code: null }),
  failed: ({ failure }) => ({ status: "failed", code: failure.code }),
  needsLogin: ({ failure }) => ({ status: "needsLogin", code: failure?.code ?? null }),
  loggingIn: () => ({ status: "loggingIn", code: null }),
});

/** An external agent's trust, or its link once trusted, by case name, with any failure code. */
const agentStatus = AgentTrustState.$match({
  untrusted: () => ({ status: "untrusted", code: null }),
  changed: () => ({ status: "changed", code: null }),
  trusted: ({ link }) =>
    AgentLinkState.$match(link, {
      idle: () => ({ status: "idle", code: null }),
      connecting: () => ({ status: "connecting", code: null }),
      connected: () => ({ status: "connected", code: null }),
      retrying: ({ failure }) => ({ status: "retrying", code: failure.code }),
      stopped: ({ failure }) => ({ status: "stopped", code: failure.code }),
    }),
});

export const loopHealthText = LoopHealth.match({
  Healthy: () => "Healthy",
  Retrying: ({ attempt, of }) => `Retrying ${attempt}/${of}`,
  Exhausted: ({ error }) => `Exhausted (${error})`,
  Defected: () => "Defected",
});

/** A text as read from storage: its excerpt and how long the whole was. */
interface Excerpt {
  readonly text: string;
  readonly length: number;
}

interface Section<T> {
  readonly status: BundleSectionStatus;
  readonly items: readonly T[];
  readonly truncated: boolean;
}

const section = <T>(items: readonly T[], truncated = false): Section<T> => ({
  status: items.length > 0 ? "available" : "empty",
  items,
  truncated,
});

/** A failed source marks only its own section; the bundle is still made. */
const guarded = <T, E extends { readonly _tag: string }, R>(
  load: Effect.Effect<Section<T>, E, R>,
) =>
  load.pipe(
    fallbackLogged("report_bundle_section_failed", (): Section<T> => ({
      status: "failed",
      items: [],
      truncated: false,
    })),
  );

/**
 * Collects the evidence bundle of one session (decided 2026-10-18): the environment, the
 * integrations and loops, recent defects, the session's kanban boards, and the latest runs with
 * their messages, tool calls, approvals and Work Trace tasks. Every text is redacted and cut to
 * `bundleLimits`; local ids become short hashes, runs and calls are numbered in order.
 */
export const collectReportBundle = Effect.fn("ReportBundle.collect")(function* (
  project: Project,
  session: { readonly id: string; readonly title: string | null },
) {
  const sql = yield* SqlClient.SqlClient;
  const redactor = yield* SecretRedactor;
  const crypto = yield* Digest.Digest;

  const ref = (id: string) =>
    crypto
      .digest(Digest.sha256, new TextEncoder().encode(id))
      .pipe(Effect.map((digest) => Hex.encode(digest).slice(0, refLength)));

  /**
   * Redacts many texts in one pass of the detectors, which is what costs; a pass that does not
   * split back into as many texts is redone one text at a time.
   */
  const hideAll = (texts: readonly Excerpt[]) =>
    Effect.gen(function* () {
      const cut = (excerpt: Excerpt, text: string): BundleText => ({
        text,
        cut: excerpt.length > excerpt.text.length,
      });
      const withheld = (excerpt: Excerpt): BundleText => ({
        text: i18n._(
          msg({
            message: "[비밀정보 확인 실패로 숨김]",
            comment: "Stands in for a report bundle text whose secrets could not be checked",
          }),
        ),
        cut: excerpt.length > 0,
      });
      const joined = yield* redactor
        .redactText(texts.map((excerpt) => excerpt.text).join(separator))
        .pipe(Effect.option);
      const parts = Option.map(joined, (redaction) => redaction.text.split(separator));
      if (Option.isSome(parts) && parts.value.length === texts.length)
        return texts.map((excerpt, index) => cut(excerpt, parts.value[index] ?? ""));
      return yield* Effect.forEach(
        texts,
        (excerpt) =>
          redactor.redactText(excerpt.text).pipe(
            Effect.map((redaction) => cut(excerpt, redaction.text)),
            Effect.catchTag("SecretRedactionFailed", () => Effect.succeed(withheld(excerpt))),
          ),
        { concurrency: 1 },
      );
    });

  const environment = Effect.gen(function* () {
    const release = yield* Config.String("CONTEXT_AGENT_RELEASE").pipe(
      Config.withDefault("0.0.0-dev"),
      Effect.catchTag("ConfigError", () => Effect.succeed("unknown")),
    );
    const selection = yield* (yield* ActiveProvider).selected.pipe(
      fallbackLogged("report_bundle_model_unknown", () => null),
    );
    const settings = yield* (yield* GlobalConfig).read.pipe(
      fallbackLogged("report_bundle_settings_unknown", () => null),
    );
    return {
      release,
      platform: yield* hostPlatform,
      runtime: `node ${process.versions.node}`,
      provider: selection?.provider ?? null,
      model: selection?.model ?? null,
      kanbanConcurrency: settings?.kanbanConcurrency ?? null,
    };
  });

  const integrations = guarded(
    Effect.gen(function* () {
      const mcp = yield* (yield* McpServers).overview(project);
      const agents = yield* (yield* ExternalAgents).overview(project);
      return section([
        ...mcp.servers.map((server) => ({
          kind: "mcp" as const,
          name: server.name,
          scope: server.scope,
          ...mcpStatus(server.state),
        })),
        ...agents.agents.map((agent) => ({
          kind: "agent" as const,
          name: agent.name,
          scope: agent.scope,
          ...agentStatus(agent.state),
        })),
      ]);
    }),
  );

  const loops = Effect.map((yield* Importer).watchHealth, (watch) =>
    section(watch === null ? [] : [{ loop: "imports.watch", health: loopHealthText(watch) }]),
  );

  const defects = Effect.map((yield* DefectReporter).recent, (recent) =>
    section(
      recent.map((defect) => ({
        tag: defect.tag,
        location: defect.location,
        count: defect.count,
        lastAt: iso(defect.lastAt),
      })),
    ),
  );

  const boards = guarded(
    Effect.gen(function* () {
      const health = yield* BoardHealth;
      const rows = yield* SqlSchema.findAll({
        Request: Schema.String,
        Result: BoardRow,
        execute: (id) =>
          sql`SELECT k.goal_instance_id, k.status FROM kanban_goals k
            JOIN workflow_goal_instances g ON g.goal_instance_id = k.goal_instance_id
            WHERE g.session_id = ${id} ORDER BY k.created_at`,
      })(session.id);
      const cards = yield* SqlSchema.findAll({
        Request: Schema.String,
        Result: CardRow,
        execute: (id) =>
          sql`SELECT c.goal_instance_id, c.card_id, c.failure_streak, c.replans, c.reason
            FROM kanban_cards c JOIN kanban_goals k ON k.goal_instance_id = c.goal_instance_id
            JOIN workflow_goal_instances g ON g.goal_instance_id = c.goal_instance_id
            WHERE g.session_id = ${id} ORDER BY c.card_id`,
      })(session.id);
      const reasons = yield* hideAll(
        cards.map((card) => ({
          text: (card.reason ?? "").slice(0, bundleLimits.textChars),
          length: card.reason?.length ?? 0,
        })),
      );
      const cardsOf = groupedBy(
        cards.map((card, index) => ({
          goalInstanceId: card.goal_instance_id,
          card: card.card_id,
          failureStreak: card.failure_streak,
          replans: card.replans,
          reason: card.reason === null ? null : (reasons[index]?.text ?? null),
        })),
        (card) => card.goalInstanceId,
      );
      return section(
        yield* Effect.forEach(
          rows,
          (row) =>
            Effect.gen(function* () {
              return {
                ref: yield* ref(row.goal_instance_id),
                status: row.status,
                health: loopHealthText(yield* health.get(row.goal_instance_id)),
                cards: cardsOf(row.goal_instance_id).map((card) => ({
                  card: card.card,
                  failureStreak: card.failureStreak,
                  replans: card.replans,
                  reason: card.reason,
                })),
              };
            }),
          { concurrency: 1 },
        ),
      );
    }),
  );

  const runRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: RunRow,
    execute: (thread) => sql`
      SELECT * FROM (
        SELECT ROW_NUMBER() OVER (ORDER BY started_at, run_id) AS seq, run_id, status, started_at,
          finished_at, substr(error, 1, ${bundleLimits.failureChars}) AS error,
          length(error) AS error_len, error_code
        FROM chat_runs WHERE thread_id = ${thread}
      ) ORDER BY seq DESC LIMIT ${bundleLimits.runs}`,
  });

  /** A run's start (epoch milliseconds in `column`) as nodes write times, to compare as text. */
  const runStartIso = (column: string) =>
    sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${sql.literal(column)} / 1000.0, 'unixepoch')`;

  /**
   * Nodes of the given runs, at most `perRun` of the newest of each. For `null`, the nodes of no
   * run, leaving out the messages that asked for a run (`promptRows`).
   */
  const nodeRows = (runIds: readonly string[] | null, perRun: number) =>
    SqlSchema.findAll({
      Request: Schema.String,
      Result: NodeRow,
      execute: (id) => sql`
        SELECT * FROM (
          SELECT kind, run_id, created_at,
            substr(text, 1, CASE WHEN json_extract(detail, '$.ok') = 0
              THEN ${bundleLimits.failureChars} ELSE ${bundleLimits.textChars} END) AS excerpt,
            length(text) AS len,
            substr(json_extract(detail, '$.toolCallId'), 1, 128) AS tool_call_id,
            substr(json_extract(detail, '$.toolName'), 1, 128) AS tool_name,
            json_extract(detail, '$.ok') AS ok,
            COUNT(*) OVER (PARTITION BY run_id) AS run_total,
            ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY seq DESC) AS back, seq
          FROM nodes
          WHERE session_id = ${id} AND project_id = ${project.id}
            AND kind IN ('user', 'assistant', 'tool_call', 'tool_result')
            AND ${
              runIds === null
                ? sql`run_id IS NULL AND NOT (kind = 'user' AND EXISTS (
                    SELECT 1 FROM chat_runs r WHERE r.thread_id = ${id}
                      AND ${runStartIso("r.started_at")} >= nodes.created_at))`
                : sql`run_id IN ${sql.in(runIds)}`
            }
        ) WHERE back <= ${perRun} ORDER BY seq`,
    })(session.id);

  /**
   * The messages that asked for each given run. A user's message is saved before its run starts and
   * names no run, so it belongs to the first run that started after it.
   */
  const promptRows = (runIds: readonly string[]) =>
    SqlSchema.findAll({
      Request: Schema.String,
      Result: PromptRow,
      execute: (id) => sql`
        SELECT r.run_id, n.created_at, substr(n.text, 1, ${bundleLimits.textChars}) AS excerpt,
          length(n.text) AS len
        FROM (
          SELECT run_id, ${runStartIso("started_at")} AS started,
            ${runStartIso("LAG(started_at) OVER (ORDER BY started_at, run_id)")} AS previous
          FROM chat_runs WHERE thread_id = ${id}
        ) r
        JOIN nodes n ON n.session_id = ${id} AND n.project_id = ${project.id}
          AND n.kind = 'user' AND n.run_id IS NULL
          AND n.created_at <= r.started AND (r.previous IS NULL OR n.created_at > r.previous)
        WHERE r.run_id IN ${sql.in(runIds)}
        ORDER BY n.seq`,
    })(session.id);

  const approvalRows = (runIds: readonly string[]) =>
    SqlSchema.findAll({
      Request: Schema.String,
      Result: ApprovalRow,
      execute: (thread) => sql`
        SELECT run_id, status, requested_at, resolved_at,
          substr(coalesce(json_extract(payload, '$.payload.toolName'),
            json_extract(payload, '$.toolName'),
            json_extract(payload, '$.toolCall.function.name')), 1, 128) AS tool,
          coalesce(json_extract(response, '$.approved'),
            json_extract(response, '$.response.approved')) AS approved
        FROM chat_interrupts
        WHERE thread_id = ${thread} AND run_id IN ${sql.in(runIds)}
        ORDER BY requested_at, seq`,
    })(session.id);

  /** Messages and tool calls in order; a result joins the call it answers. */
  const eventsOf = (rows: readonly NodeRow[], texts: readonly BundleText[]) => {
    const events: BundleEvent[] = [];
    const calls = MutableHashMap.empty<string, number>();
    // Each row hands on the number of the last tool call so far.
    rows.reduce((callSeq, row, index) => {
      const text = texts[index] ?? { text: "", cut: false };
      return Match.value(row.kind).pipe(
        Match.whenOr("user", "assistant", (role) => {
          events.push(BundleEvent.cases.Message.make({ role, at: row.created_at, text }));
          return callSeq;
        }),
        Match.when("tool_call", () => {
          if (row.tool_call_id !== null) MutableHashMap.set(calls, row.tool_call_id, events.length);
          events.push(
            BundleEvent.cases.ToolCall.make({
              seq: callSeq + 1,
              name: row.tool_name,
              at: row.created_at,
              input: text,
              result: null,
            }),
          );
          return callSeq + 1;
        }),
        Match.when("tool_result", () => {
          const result = { ok: row.ok === null ? null : row.ok !== 0, at: row.created_at, text };
          const at =
            row.tool_call_id === null
              ? undefined
              : Option.getOrUndefined(MutableHashMap.get(calls, row.tool_call_id));
          const call = at === undefined ? undefined : events[at];
          if (BundleEvent.guards.ToolCall(call)) {
            events[at ?? 0] = { ...call, result };
            return callSeq;
          }
          // The call itself fell outside the bundle.
          events.push(
            BundleEvent.cases.ToolCall.make({
              seq: callSeq + 1,
              name: row.tool_name,
              at: row.created_at,
              input: { text: "", cut: true },
              result,
            }),
          );
          return callSeq + 1;
        }),
        Match.exhaustive,
      );
    }, 0);
    return { events, calls };
  };

  const timeline = guarded(
    Effect.gen(function* () {
      const runs = (yield* runRows(session.id)).toReversed();
      if (runs.length === 0) return section<BundleRun>([]);
      const runIds = runs.map((run) => run.run_id);
      // A call and its result are two nodes: twice the events, cut again after pairing.
      const nodes = yield* nodeRows(runIds, bundleLimits.eventsPerRun * 2);
      const texts = yield* hideAll(nodes.map((node) => ({ text: node.excerpt, length: node.len })));
      const errors = yield* hideAll(
        runs.map((run) => ({ text: run.error ?? "", length: run.error_len ?? 0 })),
      );
      const approvals = yield* approvalRows(runIds).pipe(
        fallbackLogged("report_bundle_approvals_failed", () => []),
      );
      const prompts = yield* promptRows(runIds).pipe(
        fallbackLogged("report_bundle_prompts_failed", () => []),
      );
      // Each message as its run's event, with the text the redactor gave back for it.
      const asks = Arr.zipWith(
        prompts,
        yield* hideAll(prompts.map((prompt) => ({ text: prompt.excerpt, length: prompt.len }))),
        (prompt, text) => ({
          runId: prompt.run_id,
          event: BundleEvent.cases.Message.make({ role: "user", at: prompt.created_at, text }),
        }),
      );
      const recorder = yield* FailedSpans;
      const spansOfRun = yield* recorder.ofRuns(runIds);
      const totalsOfRun = yield* recorder.totalsOfRuns(runIds);
      const tasksOf = groupedBy(
        yield* (yield* WorkTraceStore)
          .taskTree(session.id)
          .pipe(fallbackLogged("report_bundle_trace_failed", () => [])),
        (task) => task.parentRunId ?? "",
      );
      const nodesOf = groupedBy(
        nodes.map((node, index) => ({ node, text: texts[index] })),
        (item) => item.node.run_id ?? "",
      );
      const approvalsOf = groupedBy(approvals, (approval) => approval.run_id);
      const asksOf = groupedBy(asks, (ask) => ask.runId);
      return section(
        yield* Effect.forEach(
          runs,
          (run, runIndex) =>
            Effect.gen(function* () {
              const own = nodesOf(run.run_id);
              const { events, calls } = eventsOf(
                own.map((item) => item.node),
                own.map((item) => item.text ?? { text: "", cut: false }),
              );
              const extra: BundleEvent[] = [
                ...approvalsOf(run.run_id).map((approval): BundleEvent =>
                  BundleEvent.cases.Approval.make({
                    status: approval.status,
                    tool: approval.tool,
                    approved: approval.approved === null ? null : approval.approved !== 0,
                    requestedAt: iso(approval.requested_at),
                    resolvedAt: approval.resolved_at === null ? null : iso(approval.resolved_at),
                  }),
                ),
                ...(yield* Effect.forEach(
                  tasksOf(run.run_id),
                  (task) =>
                    Effect.map(ref(task.id), (taskRef): BundleEvent => {
                      const call =
                        events[
                          Option.getOrElse(
                            MutableHashMap.get(calls, task.parentToolCallId),
                            () => -1,
                          )
                        ];
                      return BundleEvent.cases.Trace.make({
                        ref: taskRef,
                        status: task.status,
                        parentToolSeq: BundleEvent.guards.ToolCall(call) ? call.seq : null,
                        failure:
                          task.latestFailure === null
                            ? null
                            : attemptFailureCode(task.latestFailure.reason),
                        updatedAt: iso(task.updatedAt),
                      });
                    }),
                  { concurrency: 1 },
                )),
              ];
              const timed = [...events, ...extra].toSorted((a, b) =>
                timeOf(a).localeCompare(timeOf(b)),
              );
              const total = own[0]?.node.run_total ?? 0;
              const asked = asksOf(run.run_id)
                .map((ask) => ask.event)
                .slice(-bundleLimits.promptsPerRun);
              const room = bundleLimits.eventsPerRun - asked.length;
              const kept = [...asked, ...timed.slice(-room)];
              return {
                seq: run.seq,
                ref: yield* ref(run.run_id),
                status: run.status,
                startedAt: iso(run.started_at),
                finishedAt: run.finished_at === null ? null : iso(run.finished_at),
                error:
                  run.error === null && run.error_code === null
                    ? null
                    : {
                        code: run.error_code,
                        detail: errors[runIndex] ?? { text: "", cut: false },
                      },
                events: kept,
                eventsCut: timed.length > room || total > own.length,
                failedSpans: Option.getOrElse(HashMap.get(spansOfRun, run.run_id), () => [])
                  .slice(-bundleLimits.failedSpansPerRun)
                  .map((span) => ({
                    path: span.path,
                    failure: span.failure,
                    endedAt: iso(span.endedAt),
                    durationMs: span.durationMs,
                    attributes: span.attributes,
                  })),
                ...runSpanTotals(HashMap.get(totalsOfRun, run.run_id)),
              } satisfies BundleRun;
            }),
          { concurrency: 1 },
        ),
        (runs.at(0)?.seq ?? 1) > 1,
      );
    }),
  );

  const unlinked = guarded(
    Effect.gen(function* () {
      const nodes = yield* nodeRows(null, bundleLimits.unlinked);
      const texts = yield* hideAll(nodes.map((node) => ({ text: node.excerpt, length: node.len })));
      return section(eventsOf(nodes, texts).events, (nodes[0]?.run_total ?? 0) > nodes.length);
    }),
  );

  const runCount = yield* SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: (thread) => sql`SELECT COUNT(*) AS count FROM chat_runs WHERE thread_id = ${thread}`,
  })(session.id).pipe(
    Effect.map((row) => row.count),
    fallbackLogged("report_bundle_run_count_failed", () => 0),
  );
  const title =
    session.title === null
      ? null
      : ((yield* hideAll([
          { text: session.title.slice(0, 200), length: session.title.length },
        ]))[0] ?? null);

  const parts = yield* Effect.all(
    { environment, integrations, loops, defects, boards, timeline, unlinked },
    // One database and one redactor: reading sections in turn keeps other requests moving.
    { concurrency: 1 },
  );
  return {
    version: 3,
    collectedAt: DateTime.formatIso(yield* DateTime.now),
    limits: {
      runs: bundleLimits.runs,
      eventsPerRun: bundleLimits.eventsPerRun,
      textChars: bundleLimits.textChars,
      failureChars: bundleLimits.failureChars,
    },
    session: { ref: yield* ref(session.id), title, runCount },
    ...parts,
  } satisfies ReportBundle;
});

const timeOf = BundleEvent.match({
  Message: ({ at }) => at,
  ToolCall: ({ at }) => at,
  Approval: ({ requestedAt }) => requestedAt,
  Trace: ({ updatedAt }) => updatedAt,
});
