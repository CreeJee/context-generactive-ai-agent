import { Array as Arr, Option } from "effect";
import type { BoardAgent, BoardAgentRole } from "../subagents/subagent-state.ts";

/**
 * Run ids of the runs the Goal board starts: its own orchestration, Goal task agents and verifiers.
 * They begin with `board:` and the Goal, so an agent under one is the board's, not one the chat
 * started.
 */
export const boardRunId = (goalInstanceId: string, ...parts: ReadonlyArray<string | number>) =>
  ["board", goalInstanceId, ...parts].join(":");

/** Whether the board started the run, rather than a chat. */
export const isBoardRun = (runId: string) => runId.startsWith("board:");

const runIdRest = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** A Goal task's working agent: the Goal task, then the generation of the conversation it keeps. */
const goalTaskAgentName = /^goal-task-(.+)-g(\d+)$/u;

/**
 * The names `goal-task-agent-runner.ts` gives the board's agents, each Goal task id in the first
 * group. Verifiers saved before each verification got an agent of its own end without the run id.
 */
const boardAgentNames: ReadonlyArray<{ readonly role: BoardAgentRole; readonly name: RegExp }> = [
  { role: "goal_task", name: goalTaskAgentName },
  { role: "goal_task_verify", name: new RegExp(`^goal-task-(.+)-verify(?:-${runIdRest})?$`, "u") },
  { role: "goal_verify", name: new RegExp(`^goal-verify(?:-${runIdRest})?$`, "u") },
  {
    role: "expected_result_verify",
    name: new RegExp(`^expected-result-.+-verify(?:-${runIdRest})?$`, "u"),
  },
  { role: "goal_merge", name: new RegExp(`^goal-merge-${runIdRest}$`, "u") },
];

/**
 * The Goal and role of an agent the board started, read from the run it last ran under and its
 * name; none for an agent a chat run started, whatever it is named.
 */
export const boardAgentOf = (agent: {
  readonly runId: string;
  readonly name: string | null;
}): Option.Option<BoardAgent> =>
  Option.all({
    goalInstanceId: Option.filter(Arr.get(agent.runId.split(":"), 1), () =>
      isBoardRun(agent.runId),
    ),
    named: Option.flatMap(Option.fromNullishOr(agent.name), (name) =>
      Arr.findFirst(boardAgentNames, ({ role, name: pattern }) =>
        Option.map(Option.fromNullishOr(pattern.exec(name)), (match) => ({
          role,
          goalTaskId: match[1] ?? null,
        })),
      ),
    ),
  }).pipe(Option.map(({ goalInstanceId, named }) => ({ goalInstanceId, ...named })));

/**
 * The generation of the conversation a Goal task's working agent keeps, read from its name; none for
 * any other agent.
 */
export const goalTaskAgentGeneration = (name: string | null): Option.Option<number> =>
  Option.map(
    Option.flatMap(Option.fromNullishOr(name), (named) =>
      Option.fromNullishOr(goalTaskAgentName.exec(named)?.[2]),
    ),
    Number,
  );
