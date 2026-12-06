import { i18n, type MessageDescriptor } from "@lingui/core";
import { Function as EffectFunction, Option } from "effect";
import { isTruthy } from "../../truthy.ts";
import {
  ApprovalRequester,
  type BoardAgentRole,
  type RelayedApprovalView,
  type SubagentStatusView,
} from "../api";
import { useProjectScope } from "../events/context";
import { useApprovalsQuery, useSubagentStatusQuery } from "../queries/session";
import { msg, t } from "@lingui/core/macro";

interface DelegatedState {
  readonly subagents: readonly SubagentStatusView[];
  readonly approvals: readonly RelayedApprovalView[];
}

/** Subagent and relayed-approval snapshots, refreshed by their session SSE topics. */
export const useDelegatedWork: {
  (_generating: boolean): (sessionId: string) => ReturnType<typeof useDelegatedWorkBody>;
} & typeof useDelegatedWorkBody = EffectFunction.dual(2, useDelegatedWorkBody);
function useDelegatedWorkBody(sessionId: string, _generating: boolean) {
  const projectId = useProjectScope("delegated_work");
  const subagents = useSubagentStatusQuery(projectId, sessionId);
  const approvals = useApprovalsQuery(projectId, sessionId);
  const state: DelegatedState = {
    subagents: subagents.data ?? [],
    approvals: approvals.data ?? [],
  };
  return { state };
}

export const requesterLabel = ApprovalRequester.match({
  subagent: ({ name }) =>
    isTruthy(name)
      ? t({
          message: `서브에이전트 ${name}`,
          comment: "Who asks for an approval; {name} is the subagent's name",
        })
      : t({ message: "서브에이전트", comment: "Who asks for an approval: an unnamed subagent" }),
  external_agent: ({ agent }) =>
    t({
      message: `외부 에이전트 ${agent}`,
      comment: "Who asks for an approval; {agent} is the external coding agent's name",
    }),
});

/** What each agent the kanban board starts does, as a running agent's item names it. */
const boardAgentRoles = {
  card: msg({ message: "카드 작업", comment: "A running board agent that works on a card" }),
  card_verify: msg({
    message: "카드 검증",
    comment: "A running board agent that checks a card's work",
  }),
  outcome_verify: msg({
    message: "결과 검증",
    comment: "A running board agent that checks whether the Goal meets one of its outcomes",
  }),
  goal_verify: msg({
    message: "Goal 검증",
    comment: "A running board agent that checks the whole Goal branch before it merges",
  }),
  goal_merge: msg({
    message: "Goal 브랜치 충돌 해결",
    comment: "A running board agent that resolves conflicts between the Goal branch and the user's",
  }),
} satisfies Record<BoardAgentRole, MessageDescriptor>;

/**
 * How a running agent's item names it, in place of its task: a board agent by its role and the
 * title of its card when it has one, any other agent by its name.
 */
export const runningAgentLabel = (agent: SubagentStatusView) =>
  Option.match(Option.fromNullishOr(agent.board), {
    onNone: () => ({
      title: requesterLabel(
        ApprovalRequester.cases.subagent.make({ subagentId: agent.id, name: agent.name }),
      ),
      card: null,
    }),
    onSome: (board) => ({ title: i18n._(boardAgentRoles[board.role]), card: board.cardTitle }),
  });
