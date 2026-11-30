import { ph } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useQueryClient } from "@tanstack/react-query";
import { Match } from "effect";
import { useState } from "react";
import { InboxIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { BoardIntent, refusalOf, type WaitingApproval } from "../api";
import { ApprovalCard } from "../chat/approval";
import { DecisionPrompt } from "../chat/decision-prompt";
import { relayedPendingApproval } from "../chat/pending-approval";
import { intentErrorText } from "../chat/board/board-surface";
import {
  KanbanAction,
  useBoardsKanbanMutation,
  useRelayedApprovalMutation,
} from "../queries/mutations/session";
import { projectQueries, useAllWaitingDecisions } from "../queries/project";
import type { ProjectWaiting } from "../queries/project";
import { LoadFailed } from "../shared/load-failed";
import { koreanLocalTime } from "../shared/local-time";
import { requesterLabel } from "../session/delegated-work";

/**
 * How many things of one project wait for a person: decisions to answer, cards to approve, tool
 * approvals and Plans to approve.
 */
const waitingCount = (waiting: ProjectWaiting) =>
  waiting.decisions.length +
  waiting.boards.reduce((total, board) => total + board.awaitingApproval.length, 0) +
  waiting.approvals.length;

/**
 * The inbox: every tool approval, every Plan awaiting approval, every card decision and every card
 * awaiting approval, across conversations and Goals of every listed project. A card's decision or
 * approval and a relayed tool approval can be answered here; a conversation's own tool approval
 * and a Plan's approval are answered in the conversation. Each one opens where it came from.
 */
export function DecisionInbox({
  projects,
  onOpenCard,
  onOpenSession,
}: {
  /** Every listed project; the inbox gathers what waits in each. */
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly onOpenCard: (projectId: string, sessionId: string, cardId: string) => void;
  readonly onOpenSession: (projectId: string, sessionId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { waiting, failed, refetch } = useAllWaitingDecisions(projects);
  const visible = waiting.filter((project) => waitingCount(project) > 0);
  const count = visible.reduce((total, project) => total + waitingCount(project), 0);
  return (
    <SidebarMenuItem>
      <SidebarMenuButton onClick={() => setOpen(true)}>
        <InboxIcon />
        <span>
          <Trans comment="Sidebar menu item: card decisions waiting for a person">판단 대기</Trans>
        </span>
      </SidebarMenuButton>
      {/* Only a waiting decision asks for attention; none is the usual state. */}
      {count > 0 && (
        <SidebarMenuBadge>
          <Badge>{count}</Badge>
        </SidebarMenuBadge>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left">
          <SheetHeader>
            <SheetTitle>
              <Trans comment="Sheet title: card decisions waiting for a person">판단 대기</Trans>
            </SheetTitle>
            <SheetDescription>
              <Trans>
                모든 프로젝트에서 사람의 판단이나 승인을 기다리는 것입니다. 여기서 답하거나
                승인하고, 그 대화나 카드로 이동합니다.
              </Trans>
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-4 text-xs text-muted-foreground">
            {/* A list that did not load is not an empty one. */}
            {failed && (
              <LoadFailed onRetry={refetch}>
                <Trans>판단 대기 목록을 불러오지 못했습니다.</Trans>
              </LoadFailed>
            )}
            {count === 0 && !failed && (
              <p>
                <Trans>판단이나 승인을 기다리는 것이 없습니다.</Trans>
              </p>
            )}
            {visible.map((project) => (
              <div key={project.projectId} className="space-y-1.5">
                {visible.length > 1 && (
                  <h4 className="text-xs font-medium text-foreground">{project.name}</h4>
                )}
                <ProjectWaitingList
                  waiting={project}
                  onOpenCard={(sessionId, cardId) => {
                    setOpen(false);
                    onOpenCard(project.projectId, sessionId, cardId);
                  }}
                  onOpenSession={(sessionId) => {
                    setOpen(false);
                    onOpenSession(project.projectId, sessionId);
                  }}
                />
              </div>
            ))}
          </div>
        </SheetContent>
      </Sheet>
    </SidebarMenuItem>
  );
}

/** The button that opens the conversation a tool approval or a Plan's approval waits in. */
function OpenSessionButton({ onOpen }: { readonly onOpen: () => void }) {
  return (
    <Button type="button" size="sm" variant="outline" onClick={onOpen}>
      <Trans comment="Button that opens the conversation a tool approval or a Plan's approval waits in">
        대화 열기
      </Trans>
    </Button>
  );
}

/**
 * One tool approval relayed from delegated work, answered here. The answer mutation is bound to
 * the conversation, so each row keeps its own component and the hook stays out of the list loop.
 */
function RelayedApprovalRow({
  projectId,
  waiting,
  onOpenSession,
}: {
  readonly projectId: string;
  readonly waiting: Extract<WaitingApproval, { readonly _tag: "Relayed" }>;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useLingui();
  const client = useQueryClient();
  const { sessionId, approval } = waiting;
  const answerMutation = useRelayedApprovalMutation(projectId, sessionId);
  // The list is read again after a failed answer, so the alert says why and what is left.
  const refusal = refusalOf(answerMutation.error);
  const problem =
    answerMutation.error === null
      ? null
      : refusal?.code === "approval_not_pending"
        ? t`이미 답했거나 더 이상 기다리지 않는 요청입니다. 남은 요청을 다시 불러왔습니다.`
        : t`승인 응답을 전송하지 못했습니다.`;
  return (
    <section
      aria-label={t({
        message: `${ph({ toolName: approval.toolName })} 도구 승인`,
        comment: "Label of one waiting tool approval; toolName is the tool the call would run",
      })}
      className="space-y-1.5 rounded-md border p-2"
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 truncate font-medium text-foreground">
          {waiting.sessionTitle ?? t`제목 없는 대화`}
        </p>
        <OpenSessionButton onOpen={() => onOpenSession(sessionId)} />
      </div>
      {problem !== null && (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
      <ApprovalCard
        requester={requesterLabel(approval.requester)}
        approval={relayedPendingApproval(approval)}
        disabled={answerMutation.isPending}
        onAnswer={(approved) =>
          answerMutation.mutate(
            { approvalId: approval.id, approved },
            {
              onSettled: () =>
                client.invalidateQueries({
                  queryKey: projectQueries.approvals(projectId).queryKey,
                }),
            },
          )
        }
      />
    </section>
  );
}

/**
 * A conversation's own run that stopped on tool approvals. It is answered in the conversation,
 * where the answer starts the run again, so the row only leads there.
 */
function ConversationApprovalRow({
  waiting,
  onOpenSession,
}: {
  readonly waiting: Extract<WaitingApproval, { readonly _tag: "Conversation" }>;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useLingui();
  const sessionTitle = waiting.sessionTitle ?? t`제목 없는 대화`;
  const count = waiting.toolNames.length;
  return (
    <section
      aria-label={t({
        message: `${ph({ sessionTitle })} 도구 승인`,
        comment:
          "Label of a conversation whose run waits for tool approvals; sessionTitle is its title",
      })}
      className="space-y-1.5 rounded-md border p-2"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-foreground">
            <Trans comment="How many tool calls of one conversation wait for approval">
              도구 승인 {count}개
            </Trans>
          </p>
          <p className="truncate">
            {sessionTitle} · {koreanLocalTime(waiting.requestedAt)} · {waiting.toolNames.join(", ")}
          </p>
        </div>
        <OpenSessionButton onOpen={() => onOpenSession(waiting.sessionId)} />
      </div>
    </section>
  );
}

/**
 * A conversation's Plan that waits for approval. A Plan is read and approved in the conversation,
 * whose workflow bar shows it in full, so the row only leads there.
 */
function PlanApprovalRow({
  waiting,
  onOpenSession,
}: {
  readonly waiting: Extract<WaitingApproval, { readonly _tag: "Plan" }>;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useLingui();
  const sessionTitle = waiting.sessionTitle ?? t`제목 없는 대화`;
  const count = waiting.cardCount;
  return (
    <section
      aria-label={t({
        message: `${ph({ sessionTitle })} Plan 승인`,
        comment:
          "Label of a conversation whose Plan waits for the user's approval; sessionTitle is its title",
      })}
      className="space-y-1.5 rounded-md border p-2"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-foreground">
            <Trans comment="Heading of a Plan that waits for the user's approval">Plan 승인</Trans>
          </p>
          <p className="truncate">
            {sessionTitle} · {koreanLocalTime(waiting.requestedAt)} · {waiting.summary} ·{" "}
            <Trans comment="How many cards a Plan waiting for approval has">카드 {count}개</Trans>
          </p>
        </div>
        <OpenSessionButton onOpen={() => onOpenSession(waiting.sessionId)} />
      </div>
    </section>
  );
}

/**
 * What waits in one project. The approve mutation is bound to the project, so each project keeps
 * its own component and the hook stays out of the project loop.
 */
function ProjectWaitingList({
  waiting,
  onOpenCard,
  onOpenSession,
}: {
  readonly waiting: ProjectWaiting;
  readonly onOpenCard: (sessionId: string, cardId: string) => void;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useLingui();
  const approve = useBoardsKanbanMutation(waiting.projectId);
  const [approveError, setApproveError] = useState<string | null>(null);
  const approvals = waiting.boards.flatMap((board) =>
    board.awaitingApproval.map((card) => ({ ...card, board })),
  );
  return (
    <div className="space-y-3">
      {waiting.approvals.map(
        Match.valueTags({
          Relayed: (entry) => (
            <RelayedApprovalRow
              key={`${entry.sessionId}:${entry.approval.id}`}
              projectId={waiting.projectId}
              waiting={entry}
              onOpenSession={onOpenSession}
            />
          ),
          Conversation: (entry) => (
            <ConversationApprovalRow
              key={`${entry.sessionId}:${entry.runId}`}
              waiting={entry}
              onOpenSession={onOpenSession}
            />
          ),
          Plan: (entry) => (
            <PlanApprovalRow
              key={`${entry.sessionId}:plan`}
              waiting={entry}
              onOpenSession={onOpenSession}
            />
          ),
        }),
      )}
      {waiting.decisions.map((item) => (
        <section
          key={item.requestId}
          aria-label={t({
            message: `${ph({ cardTitle: item.cardTitle })} 판단`,
            comment: "Label of one waiting decision; cardTitle is its kanban card's title",
          })}
          className="space-y-1.5 rounded-md border p-2"
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-foreground">{item.cardTitle}</p>
              <p className="truncate">
                {item.sessionTitle ?? t`제목 없는 대화`} · {koreanLocalTime(item.createdAt)}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenCard(item.sessionId, item.cardId)}
            >
              <Trans comment="Button that opens the decision's card on its board">카드 보기</Trans>
            </Button>
          </div>
          <DecisionPrompt projectId={waiting.projectId} request={item} disabled={false} />
        </section>
      ))}
      {approveError !== null && (
        <p role="alert" className="text-destructive">
          {approveError}
        </p>
      )}
      {approvals.map(({ cardId, title, board }) => (
        <section
          key={`${board.sessionId}:${cardId}`}
          aria-label={t({
            message: `${ph({ cardTitle: title })} 승인`,
            comment: "Label of one card awaiting approval; cardTitle is its kanban card's title",
          })}
          className="space-y-1.5 rounded-md border p-2"
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-foreground">{title}</p>
              <p className="truncate">
                {board.sessionTitle ?? t`제목 없는 대화`} ·{" "}
                <Trans comment="A card waiting for the user's approval">승인 대기</Trans>
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenCard(board.sessionId, cardId)}
            >
              <Trans comment="Button that opens the decision's card on its board">카드 보기</Trans>
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={approve.isPending}
              onClick={() => {
                setApproveError(null);
                approve.mutate(
                  {
                    sessionId: board.sessionId,
                    action: KanbanAction.Intent({ intent: BoardIntent.Approve({ cardId }) }),
                  },
                  { onError: (error) => setApproveError(intentErrorText("Approve")(error)) },
                );
              }}
            >
              <Trans comment="Button that approves a card the planner added">승인</Trans>
            </Button>
          </div>
        </section>
      ))}
    </div>
  );
}
