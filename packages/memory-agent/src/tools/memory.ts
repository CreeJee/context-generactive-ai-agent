import {
  Cache,
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Result,
  Schema,
} from "effect";
import { Graph } from "../memory/graph.ts";
import { readStructuredEvidence, traceStructuredEvidence } from "../memory/evidence.ts";
import { Interpretations } from "../memory/interpretations.ts";
import { Nodes } from "../memory/nodes.ts";
import { MemorySearch, type RecallProject } from "../memory/search.ts";
import { optionalProperty } from "../optional-property.ts";
import { runTool } from "./run-tool.ts";

export const memoryToolNames = [
  "find_memory",
  "read_evidence",
  "read_tool_result",
  "trace_evidence",
] as const;

const findMemoryInput = Schema.Struct({
  query: Schema.String.annotate({
    description:
      "What to look for. Phrase it as you would ask it; wording does not need to match the original.",
  }),
});
/** Where find_memory searches, when the run may read other projects. */
const searchScope = Schema.Union([
  Schema.Literals(["project", "all"]),
  Schema.Struct({
    projects: Schema.NonEmptyArray(Schema.String).annotate({
      description: "Names from the list of other projects in this tool's description.",
    }),
  }),
]).annotate({
  description:
    'Where to search. "project" (default): this project only. {projects: [...]}: this project and the named ones. "all": this project and every other listed project.',
});
const findMemoryAcrossInput = Schema.Struct({
  ...findMemoryInput.fields,
  scope: Schema.optionalKey(searchScope),
});
const readEvidenceInput = Schema.Struct({
  id: Schema.String.annotate({ description: "Node id from find_memory or trace_evidence." }),
  offset: Schema.optionalKey(
    Schema.Finite.annotate({ description: "nextOffset from the previous page, if any." }),
  ),
});
const readToolResultInput = Schema.Struct({
  id: Schema.NonEmptyString.annotate({
    description: "Recorded tool-result node ID from a result summary in this session.",
  }),
  offset: Schema.Finite.pipe(
    Schema.check(Schema.isInt()),
    Schema.check(Schema.isGreaterThanOrEqualTo(0)),
    Schema.withDecodingDefaultTypeKey(Effect.succeed(0)),
  ),
  search: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Text to find instead of reading a page, case aside, such as an element id or name. Returns each match's line with the offset to read it from; with offset, finds matches from there on.",
    }),
  ),
});
const traceEvidenceInput = Schema.Struct({
  id: Schema.String.annotate({ description: "Node id to trace back to its cause." }),
});

/** How to read find_memory's answer; the engine's MCP endpoint gives its find_memory the same. */
export const findMemoryUse =
  "supersededBy marks corrections/retractions; latest names where those chains end (read the head before relying on it; heads are interpretations, not user confirmation; branched is an anomaly: read every head and ask the user unless the originals show they cover different facts); ask about unconfirmedChallenges and unconfirmedAfter. degraded names search paths that were skipped (text: exact-word matching ran out of time); search again with fewer, more specific words when the answer depends on them.";

/** find_memory when the run reads only its own project. */
const findMemory = {
  name: "find_memory",
  description: `Search earlier conversations of this project. ${findMemoryUse}`,
  parameters: findMemoryInput,
} as const;

/** find_memory when the run may also read the other projects in `others`. */
const findMemoryAcross = (others: readonly RecallProject[]) =>
  ({
    name: "find_memory",
    description: `Search earlier conversations. By default only this project; widen scope to other projects when the answer is not here or the user points at another project. Other projects, most recently used first: ${
      others.length === 0 ? "none" : JSON.stringify(others.map((other) => other.label))
    }. ${findMemoryUse}`,
    parameters: findMemoryAcrossInput,
  }) as const;

/**
 * read_evidence and trace_evidence as the model calls them. The engine's MCP endpoint gives other
 * agents the same tools, with the project named by a folder.
 */
export const readEvidence = {
  name: "read_evidence",
  description:
    "Read an exact original page with evidenceContext: source spans, provenance and recorded corrections/retractions. When find_memory returns matchedSpan, pass its start as offset to read the matching part of a long original. recorded_change flags this source; context_changed flags an ancestor. Check the change's scope before using affected evidence as current. A change source's own changes are not expanded here.",
  parameters: readEvidenceInput,
} as const;

export const traceEvidence = {
  name: "trace_evidence",
  description:
    "Follow a memory node back to its cause: tool result -> tool call -> assistant message -> the user turn it answered. Also lists later user corrections/retractions and unconfirmed challenges.",
  parameters: traceEvidenceInput,
} as const;

const readToolResult = {
  name: "read_tool_result",
  description:
    "Read a bounded page of the saved, redacted original result behind a compact tool summary, or search it for text. Only tool results from this project's conversation and its subagents are accessible; use nextOffset for later pages or matches.",
  parameters: readToolResultInput,
} as const;

const notFound = (id: string) => ({ error: "not_found", id });
/** The conversation a run's memory tools read saved tool results from. */
export interface MemoryToolRunBinding {
  readonly projectId: string;
  readonly sessionId: string;
}

/** Live owner services; their storage and search resources remain owned by their Layers. */
export interface MemoryToolEnvironment {
  readonly search: MemorySearch["Service"];
  readonly nodes: Nodes["Service"];
  readonly graph: Graph["Service"];
  readonly interpretations: Interpretations["Service"];
}

/**
 * Which projects' memory the tools read: only the bound one, or also the other projects cross
 * recall allows. With the others, find_memory lists them by label and the model picks where to
 * search; read_evidence and trace_evidence read any of them.
 */
export type MemoryToolScope = Data.TaggedEnum<{
  Project: {};
  AllowedProjects: { readonly others: readonly RecallProject[] };
}>;
export const MemoryToolScope = Data.taggedEnum<MemoryToolScope>();

/** The memory services the tools' calls use. */
type MemoryService = MemorySearch | Nodes | Graph | Interpretations;
const memoryServices = (env: MemoryToolEnvironment): Context.Context<MemoryService> =>
  Context.make(MemorySearch, env.search).pipe(
    Context.add(Nodes, env.nodes),
    Context.add(Graph, env.graph),
    Context.add(Interpretations, env.interpretations),
  );

/**
 * The conversations the user linked in the run's conversation, which read_evidence and
 * trace_evidence also read (`LinkedSessions`). find_memory does not search them.
 */
export type LinkedSessionIds = Effect.Effect<ReadonlyArray<string>>;
const noLinkedSessions: LinkedSessionIds = Effect.succeed([]);

/**
 * What a find_memory scope reads besides this project, or the names in it that are not among
 * `others`.
 */
const pickedProjects = (
  scope: typeof searchScope.Type | undefined,
  others: readonly RecallProject[],
) =>
  Match.value(scope).pipe(
    Match.when(Match.undefined, () => Result.succeed({ crossProject: false })),
    Match.when("project", () => Result.succeed({ crossProject: false })),
    Match.when("all", () => Result.succeed({ crossProject: true })),
    Match.orElse(({ projects }) => {
      const unknown = projects.filter((name) => !others.some((other) => other.label === name));
      return unknown.length > 0
        ? Result.fail(unknown)
        : Result.succeed({
            crossProject: true,
            otherProjects: others
              .filter((other) => projects.includes(other.label))
              .map((other) => other.id),
          });
    }),
  );

/** What the read-only memory tools do for one project. */
const memoryReads = (projectId: string, scope: MemoryToolScope, linked: LinkedSessionIds) => {
  const crossProject = scope._tag === "AllowedProjects";
  const others = scope._tag === "AllowedProjects" ? scope.others : [];
  return {
    scope,
    findMemory: ({
      query,
      scope: searched,
    }: typeof findMemoryInput.Type & Partial<typeof findMemoryAcrossInput.Type>) =>
      Effect.gen(function* () {
        const picked = pickedProjects(searched, others);
        if (Result.isFailure(picked)) return { error: "unknown_project", names: picked.failure };
        const search = yield* MemorySearch;
        return yield* search.find({ query, projectId, ...picked.success, rerank: true });
      }),
    readEvidence: ({ id, offset }: typeof readEvidenceInput.Type) =>
      Effect.map(
        Effect.flatMap(linked, (sessions) =>
          readStructuredEvidence(id, offset ?? 0, projectId, crossProject, sessions),
        ),
        (evidence) => evidence ?? notFound(id),
      ),
    traceEvidence: ({ id }: typeof traceEvidenceInput.Type) =>
      Effect.map(
        Effect.flatMap(linked, (sessions) =>
          traceStructuredEvidence(id, projectId, crossProject, sessions),
        ),
        (trace) => trace ?? notFound(id),
      ),
  };
};

/** Runs a call of {@link memoryReads} on these services, keeping the caller's fiber and span. */
const providedBy =
  (context: Context.Context<MemoryService>) =>
  <I, A, E>(call: (input: I) => Effect.Effect<A, E, MemoryService>) =>
  (input: I) =>
    Effect.provideContext(call(input), context);

const readRunTools = (
  calls: ReturnType<typeof memoryReads>,
  provided: ReturnType<typeof providedBy>,
) => [
  calls.scope._tag === "AllowedProjects"
    ? runTool({ ...findMemoryAcross(calls.scope.others), handler: provided(calls.findMemory) })
    : runTool({ ...findMemory, handler: provided(calls.findMemory) }),
  runTool({ ...readEvidence, handler: provided(calls.readEvidence) }),
  runTool({ ...traceEvidence, handler: provided(calls.traceEvidence) }),
];

/** The read-only memory tools, with no conversation bound. The calls run on the loop's fiber. */
export const memoryReadRunTools = ({
  env,
  projectId,
  scope,
}: {
  readonly env: MemoryToolEnvironment;
  readonly projectId: string;
  readonly scope: MemoryToolScope;
}) =>
  readRunTools(memoryReads(projectId, scope, noLinkedSessions), providedBy(memoryServices(env)));

/**
 * The memory tools of one chat run, which also read the conversation's saved tool results. The
 * calls run on the loop's fiber, so their spans nest under the run.
 */
export const memoryRunTools = ({
  env,
  binding,
  scope,
  linked = noLinkedSessions,
}: {
  readonly env: MemoryToolEnvironment;
  readonly binding: MemoryToolRunBinding;
  readonly scope: MemoryToolScope;
  readonly linked?: LinkedSessionIds;
}) => {
  const provided = providedBy(memoryServices(env));
  const readToolResultPage = ({ id, offset, search }: typeof readToolResultInput.Type) =>
    Effect.gen(function* () {
      const nodes = yield* Nodes;
      const page =
        search === undefined
          ? yield* nodes.readToolResultPage(id, binding.projectId, binding.sessionId, offset)
          : yield* nodes.searchToolResult(id, binding.projectId, binding.sessionId, search, offset);
      return page ?? notFound(id);
    });
  return [
    ...readRunTools(memoryReads(binding.projectId, scope, linked), provided),
    runTool({ ...readToolResult, handler: provided(readToolResultPage) }),
  ];
};

/** A conversation, as the key of the other projects its find_memory listed. */
class ListedFor extends Data.Class<{ readonly projectId: string; readonly sessionId: string }> {}

const make = Effect.gen(function* () {
  const env: MemoryToolEnvironment = {
    search: yield* MemorySearch,
    nodes: yield* Nodes,
    graph: yield* Graph,
    interpretations: yield* Interpretations,
  };
  // The other projects each conversation's find_memory last listed. The list sits in the tool
  // definitions at the head of every request, so its order only changes when the projects do:
  // reordering it as other conversations run would void the conversation's prompt cache.
  const listed = yield* Cache.make({
    lookup: ({ projectId }: ListedFor) => env.search.otherProjects(projectId),
    capacity: 1024,
    timeToLive: Duration.days(1),
  });
  const sameProjects = (left: readonly RecallProject[], right: readonly RecallProject[]) =>
    left.length === right.length &&
    left.every((project) =>
      right.some((other) => other.id === project.id && other.label === project.label),
    );
  /**
   * The scope of `binding`'s memory tools: only its project, or with `crossProject` also the
   * other projects cross recall allows, listed in the order this conversation first saw them.
   */
  const scopeFor = Effect.fn("MemoryTools.scopeFor")(function* (
    binding: MemoryToolRunBinding,
    crossProject: boolean,
  ) {
    if (!crossProject) return MemoryToolScope.Project();
    const key = new ListedFor({ projectId: binding.projectId, sessionId: binding.sessionId });
    const current = yield* env.search.otherProjects(binding.projectId);
    const kept = Option.filter(yield* Cache.getOption(listed, key), (before) =>
      sameProjects(before, current),
    );
    if (Option.isNone(kept)) yield* Cache.set(listed, key, current);
    return MemoryToolScope.AllowedProjects({ others: Option.getOrElse(kept, () => current) });
  });
  return {
    scopeFor,
    /** {@link memoryRunTools} over the agent's own memory. */
    toolsFor: (binding: MemoryToolRunBinding, scope: MemoryToolScope, linked?: LinkedSessionIds) =>
      memoryRunTools({ env, binding, scope, ...optionalProperty("linked", linked) }),
  };
});

export class MemoryTools extends Context.Service<MemoryTools, Effect.Success<typeof make>>()(
  "memory-agent/tools/memory/MemoryTools",
) {
  static readonly layer = Layer.effect(MemoryTools, make);
}
