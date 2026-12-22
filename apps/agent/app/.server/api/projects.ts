import {
  Array as Arr,
  Effect,
  FileSystem,
  HashMap,
  HashSet,
  Iterable,
  Match,
  Number as Num,
  Option,
  Result,
  Schema,
} from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { ChildProcessSpawner } from "effect/process";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  AgentChat,
  allCopyText,
  AppEvents,
  Boards,
  ExternalAgents,
  GoalOrder,
  GoalQuestions,
  GoalSchedules,
  Graph,
  HumanDecisions,
  Interpretations,
  McpServers,
  meaningfulNodeFilter,
  MemorySearch,
  NodeKind,
  Nodes,
  overlayDiff,
  type Project,
  ProjectNotFound,
  ProjectKnowledgeJobs,
  Projects,
  ProjectScheduler,
  ProjectSkills,
  projectAtFolder,
  questionBundles,
  readStructuredEvidence,
  renderWikiMarkdown,
  Sessions,
  traceStructuredEvidence,
  Wiki,
} from "memory-agent";
import {
  AppApi,
  type ChallengedProvenanceNode,
  ProjectKnowledgeJobCommand,
  type ProjectMemoryItem,
  type ProjectMemoryKindFilter,
  type ProjectTopicSummary,
} from "memory-agent/app-api";
import { pickFolder } from "../folder-picker.ts";
import { kanbanRefusal } from "../kanban-failures.ts";

const projectNotFound = () => Effect.fail({ error: "project_not_found" } as const);
const wikiProposalNotPending = () => Effect.fail({ error: "wiki_proposal_not_pending" } as const);
const memoryNodeNotFound = () => Effect.fail({ error: "memory_node_not_found" } as const);

const OverlaySessionRow = Schema.Struct({
  goal_instance_id: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  session_title: Schema.NullOr(Schema.String),
});

const ProvenanceChallengeRow = Schema.Struct({
  target_id: Schema.String,
  node_id: Schema.String,
  kind: Schema.Literals(["corrects", "retracts"]),
  status: Schema.Literals(["applied", "unconfirmed"]),
  reason: Schema.String,
});

const KindCountRow = Schema.Struct({
  kind: Schema.String,
  count: Schema.Int,
});

const CountValueRow = Schema.Struct({
  count: Schema.Int,
});

const TopTopicRow = Schema.Struct({
  topic_id: Schema.String,
  label: Schema.String,
  linked_count: Schema.Int,
});

const BrowseMemoryRow = Schema.Struct({
  seq: Schema.Int,
  id: Schema.String,
  project_id: Schema.String,
  project_name: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  session_title: Schema.NullOr(Schema.String),
  kind: NodeKind,
  text: Schema.String,
  created_at: Schema.String,
});

const TopicLinkRow = Schema.Struct({
  from_id: Schema.String,
  topic_text: Schema.String,
});

const SessionTitleRow = Schema.Struct({
  id: Schema.String,
  title: Schema.NullOr(Schema.String),
});

const matchesKindFilter = (
  kind: NodeKind,
  filter: ProjectMemoryKindFilter,
  isChallenged = false,
): boolean =>
  Match.value(filter).pipe(
    Match.when("curated", () => kind === "note" || kind === "plan" || isChallenged),
    Match.when("all", () => true),
    Match.when("topic", () => kind === "topic"),
    Match.when("note", () => kind === "note"),
    Match.when("statement", () => kind === "user" || kind === "assistant"),
    Match.when("plan", () => kind === "plan"),
    Match.when("observation", () => kind === "file_observation"),
    Match.exhaustive,
  );

const browseKindSql = (filter: ProjectMemoryKindFilter): string =>
  Match.value(filter).pipe(
    Match.when(
      "curated",
      () => "node.kind IN ('note', 'plan', 'user', 'assistant', 'file_observation')",
    ),
    Match.when(
      "all",
      () => "node.kind IN ('topic', 'note', 'user', 'assistant', 'plan', 'file_observation')",
    ),
    Match.when("topic", () => "node.kind = 'topic'"),
    Match.when("note", () => "node.kind = 'note'"),
    Match.when("statement", () => "node.kind IN ('user', 'assistant')"),
    Match.when("plan", () => "node.kind = 'plan'"),
    Match.when("observation", () => "node.kind = 'file_observation'"),
    Match.exhaustive,
  );

const toMemoryLatest = (
  kind: "unchanged" | "changed" | "branched",
): "unchanged" | "superseded" | "branched" => (kind === "changed" ? "superseded" : kind);

/** The projects group of `AppApi` (`/api/projects/*`). */
export const ProjectsApiHandlers = HttpApiBuilder.group(
  AppApi,
  "projects",
  Effect.fn(function* (handlers) {
    const projects = yield* Projects;
    const events = yield* AppEvents;
    const agents = yield* ExternalAgents;
    const servers = yield* McpServers;
    const skills = yield* ProjectSkills;
    const schedules = yield* GoalSchedules;
    const goalOrder = yield* GoalOrder;
    const scheduler = yield* ProjectScheduler;
    const sessions = yield* Sessions;
    const boards = yield* Boards;
    const decisions = yield* HumanDecisions;
    const chat = yield* AgentChat;
    const wiki = yield* Wiki;
    const goalQuestions = yield* GoalQuestions;
    const memorySearch = yield* MemorySearch;
    const knowledgeJobs = yield* ProjectKnowledgeJobs;
    const sql = yield* SqlClient.SqlClient;
    const memoryContext = yield* Effect.context<MemorySearch | Nodes | Interpretations | Graph>();
    // The folder dialog runs a process and reads the chosen path.
    const pickerServices = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
    >();

    /**
     * Runs `use` on the project the path names; an unregistered one is refused. These routes
     * declared no other refusals, so any other failure stays a 500, as before.
     */
    const withProject = <A, E, R>(id: string, use: (project: Project) => Effect.Effect<A, E, R>) =>
      projects
        .get(id)
        .pipe(
          Effect.flatMap(use),
          Effect.catchIf(Schema.is(ProjectNotFound), projectNotFound, Effect.die),
        );

    const fs = yield* FileSystem.FileSystem;
    /** Marks projects whose folder is gone; a folder that cannot be checked is not marked. */
    const listed = (all: ReadonlyArray<Project>) =>
      Effect.forEach(
        all,
        (project) =>
          fs.exists(project.root).pipe(
            Effect.orElseSucceed(() => true),
            Effect.map((exists) => ({ ...project, folderMissing: !exists })),
          ),
        { concurrency: 8 },
      );

    const kanbanSettings = (projectId: string) =>
      Effect.all(
        {
          protectedBranches: schedules.protectedBranches(projectId),
          goalOrder: goalOrder.goals(projectId),
        },
        { concurrency: 1 },
      );

    const overlaySessionRows = SqlSchema.findAll({
      Request: Schema.String,
      Result: OverlaySessionRow,
      execute: (projectId) => sql`
        SELECT o.goal_instance_id, g.session_id AS session_id, s.title AS session_title
        FROM wiki_overlays o
        LEFT JOIN workflow_goal_instances g ON g.goal_instance_id = o.goal_instance_id
        LEFT JOIN sessions s ON s.id = g.session_id
        WHERE o.project_id = ${projectId}`,
    });

    const challengeRowsFor = (targetIds: ReadonlyArray<string>) =>
      targetIds.length === 0
        ? Effect.succeed(Arr.empty<typeof ProvenanceChallengeRow.Type>())
        : SqlSchema.findAll({
            Request: Schema.Array(Schema.String),
            Result: ProvenanceChallengeRow,
            execute: (ids) => sql`
              SELECT target_id, node_id, kind, status, reason
              FROM interpretations
              WHERE target_id IN ${sql.in(ids)} AND kind IN ('corrects', 'retracts')
              ORDER BY id DESC`,
          })(targetIds);

    const topicRowsFor = (nodeIds: ReadonlyArray<string>) =>
      nodeIds.length === 0
        ? Effect.succeed(Arr.empty<typeof TopicLinkRow.Type>())
        : SqlSchema.findAll({
            Request: Schema.Array(Schema.String),
            Result: TopicLinkRow,
            execute: (ids) => sql`
              SELECT e.from_id, t.text AS topic_text
              FROM edges e
              JOIN nodes t ON t.id = e.to_id
              WHERE e.kind = 'about' AND e.from_id IN ${sql.in(ids)} AND t.kind = 'topic'`,
          })(nodeIds);

    const sessionTitleRowsFor = (sessionIds: ReadonlyArray<string>) =>
      sessionIds.length === 0
        ? Effect.succeed(Arr.empty<typeof SessionTitleRow.Type>())
        : SqlSchema.findAll({
            Request: Schema.Array(Schema.String),
            Result: SessionTitleRow,
            execute: (ids) => sql`
              SELECT id, title FROM sessions WHERE id IN ${sql.in(ids)}`,
          })(sessionIds);

    const memoryKindCountsFor = SqlSchema.findAll({
      Request: Schema.String,
      Result: KindCountRow,
      execute: (projectId) => sql`
        SELECT node.kind AS kind, count(*) AS count
        FROM nodes node
        WHERE node.project_id = ${projectId}
          AND node.kind IN ('user', 'assistant', 'tool_call', 'tool_result', 'file_observation', 'topic', 'note', 'plan')
          AND ${sql.literal(meaningfulNodeFilter)}
        GROUP BY node.kind`,
    });

    const challengedCountFor = SqlSchema.findOne({
      Request: Schema.String,
      Result: CountValueRow,
      execute: (projectId) => sql`
        SELECT count(DISTINCT i.target_id) AS count
        FROM interpretations i
        JOIN nodes node ON node.id = i.target_id
        WHERE i.kind IN ('corrects', 'retracts')
          AND node.project_id = ${projectId}
          AND ${sql.literal(meaningfulNodeFilter)}`,
    });

    const memoryCountsFor = (projectId: string) =>
      Effect.all([memoryKindCountsFor(projectId), challengedCountFor(projectId)], {
        concurrency: 1,
      }).pipe(
        Effect.map(([rows, challenged]) => {
          const countOf = (kind: string) => rows.find((row) => row.kind === kind)?.count ?? 0;
          const totalNodes = rows.reduce((sum, row) => sum + row.count, 0);
          return {
            totalNodes,
            topicCount: countOf("topic"),
            noteCount: countOf("note"),
            planCount: countOf("plan"),
            challengedCount: challenged.count,
          };
        }),
      );

    const topTopicsFor = SqlSchema.findAll({
      Request: Schema.String,
      Result: TopTopicRow,
      execute: (projectId) => sql`
        SELECT node.id AS topic_id, node.text AS label, count(e.from_id) AS linked_count
        FROM nodes node
        JOIN edges e ON e.to_id = node.id AND e.kind = 'about'
        WHERE node.project_id = ${projectId}
          AND node.kind = 'topic'
          AND ${sql.literal(meaningfulNodeFilter)}
        GROUP BY node.id
        ORDER BY linked_count DESC, node.seq DESC
        LIMIT 24`,
    });

    const topicIdsByLabel = SqlSchema.findAll({
      Request: Schema.Struct({ projectId: Schema.String, label: Schema.String }),
      Result: Schema.Struct({ id: Schema.String }),
      execute: ({ projectId, label }) => sql`
        SELECT node.id FROM nodes node
        WHERE node.project_id = ${projectId} AND node.kind = 'topic' AND lower(node.text) = lower(${label})`,
    });

    const outgoingCorrectionIdsFor = (nodeIds: ReadonlyArray<string>) =>
      nodeIds.length === 0
        ? Effect.succeed(HashSet.empty<string>())
        : SqlSchema.findAll({
            Request: Schema.Array(Schema.String),
            Result: Schema.Struct({ node_id: Schema.String }),
            execute: (ids) => sql`
              SELECT DISTINCT node_id FROM interpretations
              WHERE node_id IN ${sql.in(ids)} AND kind IN ('corrects', 'retracts')`,
          })(nodeIds).pipe(
            Effect.map((rows) => HashSet.fromIterable(Iterable.map(rows, (row) => row.node_id))),
          );

    const summarizeChallenges = (
      rows: ReadonlyArray<typeof ProvenanceChallengeRow.Type>,
    ): ReadonlyArray<ChallengedProvenanceNode> => {
      const ids = Arr.dedupe(rows.map((row) => row.target_id));
      return ids.map((nodeId) => {
        const mine = rows.filter((row) => row.target_id === nodeId);
        const latest = mine[0];
        return {
          nodeId,
          appliedCount: Arr.countBy(mine, (row) => row.status === "applied"),
          unconfirmedCount: Arr.countBy(mine, (row) => row.status === "unconfirmed"),
          latestReason: latest?.reason ?? null,
          latestChallengingNodeId: latest?.node_id ?? null,
        };
      });
    };

    const wikiNodeIdsOf = (view: import("memory-agent").WikiView): ReadonlyArray<string> =>
      Arr.dedupe(
        [
          ...view.domainPages.flatMap(({ value }) =>
            value.rules.map((rule) => rule.provenance.nodeId),
          ),
          ...view.knowledgeArticles.map(({ value }) => value.provenance.nodeId),
          ...view.glossaryTerms.map(({ value }) => value.provenance.nodeId),
        ].filter((id): id is string => id !== undefined && id.length > 0),
      );

    const storageFailure = () => Effect.fail({ error: "storage_failed" } as const);

    return handlers.handleAll({
      list: ({ query }) =>
        Effect.orDie(
          query.hidden === "1"
            ? Effect.map(projects.listAll, (all) =>
                all.filter((project) => project.hiddenAt !== null),
              )
            : projects.list,
        ).pipe(Effect.flatMap(listed)),
      add: ({ payload }) =>
        projects.add(payload.root).pipe(
          Effect.tap(() => events.publishGlobal("projects")),
          Effect.catchTag(
            "ProjectRootRejected",
            ({ reason }) => Effect.fail({ error: "project_rejected", reason } as const),
            // `Effect.die` itself would type the other failures as `unknown` and lose the tag.
            (failure) => Effect.die(failure),
          ),
        ),
      pick: () => pickFolder().pipe(Effect.orDie, Effect.provide(pickerServices)),
      update: ({ params, payload }) =>
        withProject(params.project, ({ id }) =>
          Effect.gen(function* () {
            const { crossRecallExcluded, permissionMode, hidden } = payload;
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(crossRecallExcluded), (excluded) =>
                projects.setCrossRecallExcluded(id, excluded),
              ),
            );
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(permissionMode), (mode) =>
                projects.setPermissionMode(id, mode),
              ),
            );
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(hidden), (hide) => projects.setHidden(id, hide)),
            );
            yield* events.publishGlobal("projects");
            return yield* projects.get(id);
          }),
        ),
      agents: ({ params }) => withProject(params.project, agents.overview),
      agentAction: ({ params, payload }) =>
        withProject(params.project, (project) =>
          Match.valueTags(payload, {
            trust: ({ scope, name, trusted }) => agents.setTrusted(project, scope, name, trusted),
            reconnect: ({ name }) => agents.reconnect(project, name),
          }),
        ),
      mcp: ({ params }) => withProject(params.project, servers.overview),
      mcpAction: ({ params, payload }) =>
        withProject(params.project, (project) =>
          Match.valueTags(payload, {
            trust: ({ scope, name, trusted }) => servers.setTrusted(project, scope, name, trusted),
            login: ({ scope, name, clientName }) => servers.login(project, scope, name, clientName),
            cancelLogin: ({ scope, name }) => servers.cancelLogin(project, scope, name),
            logout: ({ scope, name }) => servers.logout(project, scope, name),
            toolHint: (change) => servers.setToolHint(project, change),
          }),
        ),
      skills: ({ params }) => withProject(params.project, (project) => skills.catalog(project)),
      folderSkills: ({ query: { folder } }) =>
        Effect.gen(function* () {
          // Roots are stored as real paths; an editor may name the folder through a link.
          const real = yield* fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
          const owner = yield* projectAtFolder(yield* projects.list, real).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          );
          // A worktree's runs read the committed skill folders of the worktree, not the project's.
          return yield* Option.match(owner, {
            onSome: (project) => skills.catalog({ ...project, root: real }),
            onNone: () => skills.folderCatalog(real),
          });
        }).pipe(Effect.orDie),
      kanban: ({ params }) =>
        projects.get(params.project).pipe(
          Effect.andThen(kanbanSettings(params.project)),
          Effect.catchTags({
            ProjectNotFound: kanbanRefusal.ProjectNotFound,
            GoalScheduleStorageFailed: kanbanRefusal.GoalScheduleStorageFailed,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      kanbanAction: ({ params, payload }) =>
        projects.get(params.project).pipe(
          Effect.andThen(
            Match.valueTags(payload, {
              SetProtectedBranches: ({ protectedBranches }) =>
                schedules.setProtectedBranches(params.project, protectedBranches),
              MoveGoal: ({ sessionId, before }) =>
                Effect.gen(function* () {
                  yield* sessions.get(sessionId);
                  yield* Effect.transposeOption(
                    Option.map(Option.fromNullOr(before), sessions.get),
                  );
                  yield* scheduler.moveGoal(params.project, sessionId, before);
                  // The board list carries each Goal's place, so open boards read it again.
                  yield* events.publishProject(params.project, "sessions");
                }),
            }),
          ),
          Effect.andThen(kanbanSettings(params.project)),
          Effect.catchTags({
            ProjectNotFound: kanbanRefusal.ProjectNotFound,
            SessionNotFound: kanbanRefusal.SessionNotFound,
            GoalScheduleRefused: kanbanRefusal.GoalScheduleRefused,
            GoalScheduleStorageFailed: kanbanRefusal.GoalScheduleStorageFailed,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      boards: ({ params }) =>
        projects.get(params.project).pipe(
          Effect.andThen(boards.list(params.project)),
          Effect.catchTags({
            ProjectNotFound: kanbanRefusal.ProjectNotFound,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      running: ({ params }) =>
        withProject(params.project, () =>
          Effect.gen(function* () {
            const running = HashSet.fromIterable(yield* chat.runningSessions);
            const listed = yield* Effect.orDie(sessions.list(params.project));
            return listed
              .filter((session) => HashSet.has(running, session.id))
              .map((session) => session.id);
          }),
        ),
      decisions: ({ params }) =>
        projects.get(params.project).pipe(
          Effect.andThen(decisions.inbox(params.project)),
          Effect.catchTags({
            ProjectNotFound: kanbanRefusal.ProjectNotFound,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      approvals: ({ params }) =>
        withProject(params.project, () => Effect.orDie(chat.waitingApprovals(params.project))),
      wiki: ({ params, query }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) =>
            Effect.gen(function* () {
              const selectedGoal = Option.filter(
                Option.map(Option.fromNullishOr(query.goalInstanceId), (id) => id.trim()),
                (id) => id.length > 0,
              );
              const selectedOverlay = yield* Option.match(selectedGoal, {
                onNone: () => Effect.succeedNone,
                onSome: (goal) => wiki.activeOverlay(project.id, goal),
              });
              const base = yield* wiki.readBase(project.id);
              const view = yield* Option.match(selectedOverlay, {
                onNone: () => Effect.succeed(base),
                onSome: wiki.readOverlayView,
              });
              const conflicts = yield* Option.match(selectedOverlay, {
                onNone: () => Effect.succeed([]),
                onSome: wiki.detectOverlayConflicts,
              });
              const [overlayList, sessionMeta, questions, assumptions, challenges] =
                yield* Effect.all(
                  [
                    wiki.listOverlays(project.id),
                    overlaySessionRows(project.id),
                    goalQuestions.listProjectQuestions(project.id),
                    goalQuestions.listProjectAssumptions(project.id),
                    challengeRowsFor(wikiNodeIdsOf(view)),
                  ],
                  { concurrency: 1 },
                );
              const sessionMap = HashMap.fromIterable(
                Iterable.map(sessionMeta, (row) => [row.goal_instance_id, row] as const),
              );
              const overlays = yield* Effect.forEach(
                overlayList,
                (overlay) =>
                  Effect.gen(function* () {
                    const active = overlay.status === "draft" || overlay.status === "approved";
                    const conflictCount = active
                      ? (yield* wiki.detectOverlayConflicts({ ...overlay, projectId: project.id }))
                          .length
                      : 0;
                    const meta = Option.getOrUndefined(
                      HashMap.get(sessionMap, overlay.goalInstanceId),
                    );
                    return {
                      goalInstanceId: overlay.goalInstanceId,
                      sessionId: meta?.session_id ?? null,
                      sessionTitle: meta?.session_title ?? null,
                      origin: overlay.origin,
                      status: overlay.status,
                      baseRevisionAtOpen: overlay.baseRevisionAtOpen,
                      openedAt: overlay.openedAt,
                      promotedRevision: overlay.promotedRevision,
                      entryCount: overlay.entryCount,
                      conflictCount,
                    };
                  }),
                { concurrency: 4 },
              );
              const openQuestions = questions
                .filter((entry) => entry.question.answer === null)
                .map((entry) => entry.question);
              return {
                projectId: project.id,
                baseRevision: yield* wiki.readBaseRevision(project.id),
                selectedGoalInstanceId: Option.getOrNull(
                  Option.map(selectedOverlay, ({ goalInstanceId }) => goalInstanceId),
                ),
                overlayStatus: Option.getOrNull(
                  Option.map(selectedOverlay, ({ status }) => status),
                ),
                view,
                diff: Option.getOrNull(
                  Option.map(selectedOverlay, () => overlayDiff({ base, effective: view })),
                ),
                conflicts,
                overlays,
                challengedProvenance: summarizeChallenges(challenges),
                questions,
                assumptions,
                openBundles: questionBundles(openQuestions),
                openAllCopyText: allCopyText(openQuestions),
                markdownFiles: renderWikiMarkdown(view),
              };
            }),
          ),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
      memory: ({ params, query }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) =>
            Effect.gen(function* () {
              const trimmed = (query.q ?? "").trim();
              const rawTopic = (query.topic ?? "").trim();
              const activeTopic = rawTopic.length > 0 ? rawTopic.slice(0, 120) : null;
              const beforeSeq =
                query.beforeSeq !== undefined && Number.isFinite(query.beforeSeq)
                  ? Math.trunc(query.beforeSeq)
                  : null;
              const kindFilter: ProjectMemoryKindFilter = query.kind ?? "curated";
              const crossProject = query.crossProject === "1";
              const challengedOnly = query.challengedOnly === "1";
              const limit = Num.clamp(Math.trunc(query.limit ?? 30), { minimum: 1, maximum: 80 });
              const [counts, topicRows] = yield* Effect.all(
                [memoryCountsFor(project.id), topTopicsFor(project.id)],
                { concurrency: 1 },
              );
              const topTopics: ReadonlyArray<ProjectTopicSummary> = topicRows.map((row) => ({
                topicId: row.topic_id,
                label: row.label.slice(0, 120),
                linkedCount: row.linked_count,
              }));
              const buildEnrichment = (
                nodeIds: ReadonlyArray<string>,
                sessionIds: ReadonlyArray<string>,
              ) =>
                Effect.all(
                  [
                    challengeRowsFor(nodeIds),
                    topicRowsFor(nodeIds),
                    sessionTitleRowsFor(Arr.dedupe(sessionIds)),
                    outgoingCorrectionIdsFor(nodeIds),
                  ],
                  { concurrency: 1 },
                );
              const enrichBrowseRows = (rows: ReadonlyArray<typeof BrowseMemoryRow.Type>) =>
                Effect.gen(function* () {
                  const nodeIds = rows.map((row) => row.id);
                  const sessionIds = rows.flatMap((row) =>
                    row.session_id === null ? [] : [row.session_id],
                  );
                  const [challenges, topics, ,] = yield* buildEnrichment(nodeIds, sessionIds);
                  return rows.map((row): ProjectMemoryItem => {
                    const nodeChallenges = challenges.filter((entry) => entry.target_id === row.id);
                    const superseded = Arr.dedupe(
                      nodeChallenges
                        .filter((entry) => entry.status === "applied")
                        .map((entry) => entry.node_id),
                    );
                    const unconfirmed = Arr.dedupe(
                      nodeChallenges
                        .filter((entry) => entry.status === "unconfirmed")
                        .map((entry) => entry.node_id),
                    );
                    const nodeTopics = Arr.dedupe(
                      topics
                        .filter((entry) => entry.from_id === row.id)
                        .map((entry) => entry.topic_text.slice(0, 120)),
                    );
                    return {
                      nodeId: row.id,
                      projectId: row.project_id,
                      projectName: row.project_name,
                      fromOtherProject: row.project_id !== project.id,
                      sessionId: row.session_id,
                      sessionTitle: row.session_title,
                      kind: row.kind,
                      isNote: row.kind === "note",
                      createdAt: row.created_at,
                      snippet: row.text.slice(0, 300),
                      matchedSpan: null,
                      score: null,
                      latest: superseded.length > 0 ? "superseded" : "unchanged",
                      supersededBy: superseded,
                      unconfirmedChallenges: unconfirmed,
                      topics: nodeTopics,
                    };
                  });
                });
              const browseQueryRows = (options: {
                readonly rowLimit: number;
                readonly terms: ReadonlyArray<string>;
                readonly excludeIds: ReadonlyArray<string>;
              }) =>
                Effect.gen(function* () {
                  const beforeClause =
                    beforeSeq === null ? sql`` : sql`AND node.seq < ${beforeSeq}`;
                  const termClause =
                    options.terms.length === 0
                      ? sql``
                      : sql.and(
                          options.terms.map(
                            (term) => sql`instr(lower(node.text), lower(${term})) > 0`,
                          ),
                        );
                  const termWhere = options.terms.length === 0 ? sql`` : sql`AND ${termClause}`;
                  const excludeWhere =
                    options.excludeIds.length === 0
                      ? sql``
                      : sql`AND node.id NOT IN ${sql.in(options.excludeIds)}`;
                  const kindSql = sql.literal(browseKindSql(kindFilter));
                  const meaningful = sql.literal(meaningfulNodeFilter);

                  if (activeTopic !== null) {
                    const matchedTopics = yield* topicIdsByLabel({
                      projectId: project.id,
                      label: activeTopic,
                    });
                    if (matchedTopics.length === 0) return [];
                    const topicIds = matchedTopics.map((row) => row.id);
                    const challengedWhere = challengedOnly
                      ? sql`AND EXISTS (SELECT 1 FROM interpretations i WHERE i.target_id = node.id AND i.kind IN ('corrects', 'retracts'))`
                      : sql``;
                    return yield* SqlSchema.findAll({
                      Request: Schema.Void,
                      Result: BrowseMemoryRow,
                      execute: () => sql`
                        SELECT node.seq, node.id, node.project_id, p.name AS project_name, node.session_id,
                          s.title AS session_title, node.kind, node.text, node.created_at
                        FROM edges e
                        JOIN nodes node ON node.id = e.from_id
                        JOIN projects p ON p.id = node.project_id
                        LEFT JOIN sessions s ON s.id = node.session_id
                        WHERE e.to_id IN ${sql.in(topicIds)}
                          AND e.kind = 'about'
                          AND node.project_id = ${project.id}
                          AND ${meaningful}
                          AND ${kindSql}
                          ${challengedWhere}
                          ${beforeClause}
                          ${termWhere}
                          ${excludeWhere}
                        GROUP BY node.id
                        ORDER BY node.seq DESC
                        LIMIT ${options.rowLimit}`,
                    })();
                  }

                  if (challengedOnly) {
                    return yield* SqlSchema.findAll({
                      Request: Schema.Void,
                      Result: BrowseMemoryRow,
                      execute: () => sql`
                        SELECT node.seq, node.id, node.project_id, p.name AS project_name, node.session_id,
                          s.title AS session_title, node.kind, node.text, node.created_at
                        FROM interpretations i
                        JOIN nodes node ON node.id = i.target_id
                        JOIN projects p ON p.id = node.project_id
                        LEFT JOIN sessions s ON s.id = node.session_id
                        WHERE i.kind IN ('corrects', 'retracts')
                          AND node.project_id = ${project.id}
                          AND ${meaningful}
                          AND ${kindSql}
                          ${beforeClause}
                          ${termWhere}
                          ${excludeWhere}
                        GROUP BY node.id
                        ORDER BY node.seq DESC
                        LIMIT ${options.rowLimit}`,
                    })();
                  }

                  if (kindFilter === "curated") {
                    const [notesAndPlans, targeted, authored] = yield* Effect.all(
                      [
                        SqlSchema.findAll({
                          Request: Schema.Void,
                          Result: BrowseMemoryRow,
                          execute: () => sql`
                            SELECT node.seq, node.id, node.project_id, p.name AS project_name, node.session_id,
                              s.title AS session_title, node.kind, node.text, node.created_at
                            FROM nodes node
                            JOIN projects p ON p.id = node.project_id
                            LEFT JOIN sessions s ON s.id = node.session_id
                            WHERE node.project_id = ${project.id}
                              AND node.kind IN ('note', 'plan')
                              AND ${meaningful}
                              ${beforeClause}
                              ${termWhere}
                              ${excludeWhere}
                            ORDER BY node.seq DESC
                            LIMIT ${options.rowLimit}`,
                        })(),
                        SqlSchema.findAll({
                          Request: Schema.Void,
                          Result: BrowseMemoryRow,
                          execute: () => sql`
                            SELECT node.seq, node.id, node.project_id, p.name AS project_name, node.session_id,
                              s.title AS session_title, node.kind, node.text, node.created_at
                            FROM interpretations i
                            JOIN nodes node ON node.id = i.target_id
                            JOIN projects p ON p.id = node.project_id
                            LEFT JOIN sessions s ON s.id = node.session_id
                            WHERE i.kind IN ('corrects', 'retracts')
                              AND node.project_id = ${project.id}
                              AND ${meaningful}
                              ${beforeClause}
                              ${termWhere}
                              ${excludeWhere}
                            GROUP BY node.id
                            ORDER BY node.seq DESC
                            LIMIT ${options.rowLimit}`,
                        })(),
                        SqlSchema.findAll({
                          Request: Schema.Void,
                          Result: BrowseMemoryRow,
                          execute: () => sql`
                            SELECT node.seq, node.id, node.project_id, p.name AS project_name, node.session_id,
                              s.title AS session_title, node.kind, node.text, node.created_at
                            FROM interpretations i
                            JOIN nodes node ON node.id = i.node_id
                            JOIN projects p ON p.id = node.project_id
                            LEFT JOIN sessions s ON s.id = node.session_id
                            WHERE i.kind IN ('corrects', 'retracts')
                              AND node.project_id = ${project.id}
                              AND ${meaningful}
                              ${beforeClause}
                              ${termWhere}
                              ${excludeWhere}
                            GROUP BY node.id
                            ORDER BY node.seq DESC
                            LIMIT ${options.rowLimit}`,
                        })(),
                      ],
                      { concurrency: 1 },
                    );
                    const merged = new Map<string, typeof BrowseMemoryRow.Type>();
                    for (const row of [...notesAndPlans, ...targeted, ...authored]) {
                      merged.set(row.id, row);
                    }
                    return [...merged.values()]
                      .toSorted((a, b) => b.seq - a.seq)
                      .slice(0, options.rowLimit);
                  }

                  return yield* SqlSchema.findAll({
                    Request: Schema.Void,
                    Result: BrowseMemoryRow,
                    execute: () => sql`
                      SELECT node.seq, node.id, node.project_id, p.name AS project_name, node.session_id,
                        s.title AS session_title, node.kind, node.text, node.created_at
                      FROM nodes node
                      JOIN projects p ON p.id = node.project_id
                      LEFT JOIN sessions s ON s.id = node.session_id
                      WHERE node.project_id = ${project.id}
                        AND ${meaningful}
                        AND ${kindSql}
                        ${beforeClause}
                        ${termWhere}
                        ${excludeWhere}
                      ORDER BY node.seq DESC
                      LIMIT ${options.rowLimit}`,
                  })();
                });

              if (trimmed.length > 0) {
                const narrowFilter = kindFilter !== "all" || challengedOnly || activeTopic !== null;
                const fetchLimit = narrowFilter ? 80 : limit;
                const found = yield* memorySearch.find({
                  query: trimmed,
                  projectId: project.id,
                  crossProject,
                  limit: fetchLimit,
                  rerank: true,
                });
                const nodeIds = found.matches.map((match) => match.id);
                const sessionIds = found.matches.flatMap((match) =>
                  match.sessionId === null ? [] : [match.sessionId],
                );
                const [challenges, topics, titles, outgoing] = yield* buildEnrichment(
                  nodeIds,
                  sessionIds,
                );
                const titleMap = HashMap.fromIterable(
                  Iterable.map(titles, (row) => [row.id, row.title] as const),
                );
                const primaryItems: ReadonlyArray<ProjectMemoryItem> = Arr.filterMap(
                  found.matches,
                  (match) => {
                    const nodeChallenges = challenges.filter((row) => row.target_id === match.id);
                    const unconfirmed = Arr.dedupe(
                      nodeChallenges
                        .filter((row) => row.status === "unconfirmed")
                        .map((row) => row.node_id),
                    );
                    const superseded = Arr.dedupe([
                      ...match.supersededBy.map((entry) => entry.id),
                      ...nodeChallenges
                        .filter((row) => row.status === "applied")
                        .map((row) => row.node_id),
                    ]);
                    const isChallenged =
                      superseded.length > 0 ||
                      unconfirmed.length > 0 ||
                      HashSet.has(outgoing, match.id);
                    if (!matchesKindFilter(match.kind, kindFilter, isChallenged)) {
                      return Result.failVoid;
                    }
                    if (challengedOnly && superseded.length === 0 && unconfirmed.length === 0) {
                      return Result.failVoid;
                    }
                    const nodeTopics = Arr.dedupe(
                      topics
                        .filter((row) => row.from_id === match.id)
                        .map((row) => row.topic_text.slice(0, 120)),
                    );
                    if (
                      activeTopic !== null &&
                      !nodeTopics.some((label) => label.toLowerCase() === activeTopic.toLowerCase())
                    ) {
                      return Result.failVoid;
                    }
                    const sessionTitle =
                      match.sessionId === null
                        ? null
                        : HashMap.get(titleMap, match.sessionId).pipe(
                            Option.flatMap(Option.fromNullOr),
                            Option.getOrNull,
                          );
                    return Result.succeed<ProjectMemoryItem>({
                      nodeId: match.id,
                      projectId: match.projectId,
                      projectName: match.projectName,
                      fromOtherProject: match.fromOtherProject,
                      sessionId: match.sessionId,
                      sessionTitle,
                      kind: match.kind,
                      isNote: match.kind === "note",
                      createdAt: match.createdAt,
                      snippet: match.snippet,
                      matchedSpan:
                        match.matchedSpan === undefined
                          ? null
                          : {
                              offset: match.matchedSpan.start,
                              length: Math.max(0, match.matchedSpan.end - match.matchedSpan.start),
                            },
                      score: match.utility,
                      latest: toMemoryLatest(match.latest.kind),
                      supersededBy: superseded,
                      unconfirmedChallenges: unconfirmed,
                      topics: nodeTopics,
                    });
                  },
                ).slice(0, limit);

                let items = primaryItems;
                if (narrowFilter && primaryItems.length < limit) {
                  const terms = Arr.dedupe(
                    trimmed.split(/\s+/u).filter((token) => token.length > 0),
                  ).slice(0, 6);
                  const supplementRows = yield* browseQueryRows({
                    rowLimit: limit - primaryItems.length,
                    terms,
                    excludeIds: primaryItems.map((item) => item.nodeId),
                  });
                  if (supplementRows.length > 0) {
                    const supplementItems = yield* enrichBrowseRows(supplementRows);
                    items = [...primaryItems, ...supplementItems].slice(0, limit);
                  }
                }
                return {
                  projectId: project.id,
                  query: trimmed,
                  mode: "search" as const,
                  counts,
                  topTopics,
                  activeTopic,
                  hasMore: false,
                  nextBeforeSeq: null,
                  items,
                };
              }

              const rows = yield* browseQueryRows({
                rowLimit: limit + 1,
                terms: [],
                excludeIds: [],
              });
              const hasMore = rows.length > limit;
              const pageRows = rows.slice(0, limit);
              const items = yield* enrichBrowseRows(pageRows);
              return {
                projectId: project.id,
                query: "",
                mode: "browse" as const,
                counts,
                topTopics,
                activeTopic,
                hasMore,
                nextBeforeSeq: hasMore ? (pageRows.at(-1)?.seq ?? null) : null,
                items,
              };
            }),
          ),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
      knowledgeJobs: ({ params }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) => knowledgeJobs.status(project.id)),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
      knowledgeJobAction: ({ params, payload }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) =>
            ProjectKnowledgeJobCommand.match(payload, {
              start_tracking: ({ retryFailed }) =>
                knowledgeJobs.startTracking(project.id, { retryFailed }),
              stop_tracking: () => knowledgeJobs.stopTracking(project.id),
              start_wiki: () => knowledgeJobs.startWiki(project.id),
              stop_wiki: () => knowledgeJobs.stopWiki(project.id),
              approve_wiki_proposal: ({ proposalId }) =>
                knowledgeJobs.approveWikiProposal(project.id, proposalId),
              discard_wiki_proposal: ({ proposalId }) =>
                knowledgeJobs.discardWikiProposal(project.id, proposalId),
            }),
          ),
          Effect.catchTags(
            {
              ProjectNotFound: projectNotFound,
              WikiProposalNotPending: wikiProposalNotPending,
            },
            storageFailure,
          ),
        ),
      memoryNode: ({ params, query }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) =>
            Effect.gen(function* () {
              const offset = Math.max(0, Math.trunc(query.offset ?? 0));
              const crossProject = query.crossProject === "1";
              const [evidence, trace] = yield* Effect.all(
                [
                  readStructuredEvidence(params.node, offset, project.id, crossProject),
                  traceStructuredEvidence(params.node, project.id, crossProject),
                ],
                { concurrency: 1 },
              );
              if (evidence === null) return yield* memoryNodeNotFound();
              const mapExcerpt = (
                source: (typeof evidence.evidenceContext.provenance)[number],
              ) => ({
                id: source.id,
                kind: source.kind,
                projectId: source.projectId,
                sessionId: source.sessionId,
                recordedAt: source.recordedAt,
                text: source.text,
                nextOffset: source.nextOffset,
                length: source.length,
              });
              return {
                nodeId: evidence.id,
                kind: evidence.kind,
                createdAt: evidence.createdAt,
                projectId: evidence.projectId,
                sessionId: evidence.sessionId,
                text: evidence.text,
                offset: evidence.offset,
                endOffset: evidence.evidenceContext.sourceSpan.end,
                totalChars: evidence.length,
                hasMore: evidence.nextOffset !== null,
                nextOffset: evidence.nextOffset,
                assessment: evidence.evidenceContext.assessment.kind,
                hasUnconfirmedChanges: evidence.evidenceContext.hasUnconfirmedChanges,
                provenanceScopeLimited: evidence.evidenceContext.provenanceScopeLimited,
                provenance: evidence.evidenceContext.provenance.map(mapExcerpt),
                changes: evidence.evidenceContext.changes.map((change) => ({
                  source: mapExcerpt(change.source),
                  targetId: change.targetId,
                  relation: change.relation,
                  status: change.status,
                })),
                trace:
                  trace === null
                    ? { chain: [], challengedBy: [], unconfirmed: [] }
                    : {
                        chain: trace.chain.map(({ id, kind, projectId, createdAt, snippet }) => ({
                          id,
                          kind,
                          projectId,
                          createdAt,
                          snippet,
                        })),
                        challengedBy: trace.challengedBy.map(
                          ({
                            id,
                            kind,
                            projectId,
                            createdAt,
                            snippet,
                            relation,
                            target,
                            reason,
                          }) => ({
                            id,
                            kind,
                            projectId,
                            createdAt,
                            snippet,
                            relation,
                            target,
                            reason,
                          }),
                        ),
                        unconfirmed: trace.unconfirmed.map(
                          ({
                            id,
                            kind,
                            projectId,
                            createdAt,
                            snippet,
                            possibleRelation,
                            target,
                            reason,
                          }) => ({
                            id,
                            kind,
                            projectId,
                            createdAt,
                            snippet,
                            possibleRelation,
                            target,
                            reason,
                          }),
                        ),
                      },
              };
            }).pipe(Effect.provide(memoryContext)),
          ),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
    });
  }),
);
