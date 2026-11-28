import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Match } from "effect";
import {
  BotIcon,
  ChevronRightIcon,
  KanbanIcon,
  type LucideIcon,
  MessagesSquareIcon,
  TerminalIcon,
} from "lucide-react";
import type { WaitingNotification } from "../api";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";

type Sent<Tag extends WaitingNotification["_tag"]> = Extract<WaitingNotification, { _tag: Tag }>;

/** How a background task ended. */
const backgroundEndLabels = {
  completed: msg({ message: "끝남", comment: "Waiting notification: the background task ended" }),
  failed: msg({ message: "실패함", comment: "Waiting notification: the background task failed" }),
  cancelled: msg({
    message: "취소됨",
    comment: "Waiting notification: the background task was cancelled",
  }),
  interrupted: msg({
    message: "중단됨",
    comment: "Waiting notification: the background task was interrupted",
  }),
} satisfies Record<Sent<"BackgroundEnd">["status"], MessageDescriptor>;

/** What changed in a subagent's task. */
const taskStatusLabels = {
  completed: msg({ message: "끝남", comment: "Waiting notification: the subagent task ended" }),
  failed: msg({ message: "실패함", comment: "Waiting notification: the subagent task failed" }),
  stopped: msg({ message: "멈춤", comment: "Waiting notification: the subagent task was stopped" }),
  interrupted: msg({
    message: "중단됨",
    comment: "Waiting notification: the subagent task was interrupted",
  }),
  archived: msg({
    message: "보관됨",
    comment: "Waiting notification: the subagent task was archived",
  }),
  deleted: msg({
    message: "삭제됨",
    comment: "Waiting notification: the subagent task was deleted",
  }),
  resume_blocked: msg({
    message: "이어가지 못함",
    comment: "Waiting notification: the subagent task could not be resumed",
  }),
  resumed: msg({
    message: "이어감",
    comment: "Waiting notification: the subagent task was resumed",
  }),
} satisfies Record<Sent<"TaskStatus">["kind"], MessageDescriptor>;

/** One row: who sent the notification, what it says, and the state word of a task. */
interface RowView {
  readonly icon: LucideIcon;
  readonly from: string;
  readonly summary: string | null;
  readonly state: string | null;
}

const rowView = (item: WaitingNotification, t: (message: MessageDescriptor) => string): RowView =>
  Match.valueTags(item, {
    Conversation: ({ fromTitle, body }) => ({
      icon: MessagesSquareIcon,
      from:
        fromTitle ??
        t(
          msg({
            message: "다른 대화",
            comment: "Waiting notification sender: another conversation that has no title",
          }),
        ),
      summary: body,
      state: null,
    }),
    BackgroundEnd: ({ title, status }) => ({
      icon: TerminalIcon,
      from: t(
        msg({
          message: "백그라운드 작업",
          comment: "Waiting notification sender: a background task",
        }),
      ),
      summary: title,
      state: t(backgroundEndLabels[status]),
    }),
    TaskStatus: ({ taskTitle, kind }) => ({
      icon: BotIcon,
      from: t(msg({ message: "서브에이전트", comment: "Waiting notification sender: a subagent" })),
      summary: taskTitle,
      state: t(taskStatusLabels[kind]),
    }),
    BoardCall: () => ({
      icon: KanbanIcon,
      from: t(
        msg({ message: "칸반 보드", comment: "Waiting notification sender: the kanban board" }),
      ),
      summary: t(
        msg({
          message: "확인을 요청함",
          comment: "Waiting notification: the kanban board asks the model to look at it",
        }),
      ),
      state: null,
    }),
  });

/**
 * The top of the composer: what the app tells the model with the next answer and the conversation
 * does not show yet. Read-only; folded until the heading is pressed.
 */
export function WaitingNotifications({ items }: { items: readonly WaitingNotification[] }) {
  const { t } = useLingui();
  if (items.length === 0) return null;
  const count = items.length;

  return (
    <Collapsible className="flex w-full flex-col border-b">
      <CollapsibleTrigger className="group flex cursor-pointer items-center gap-1 px-3 pt-2 pb-1 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon className="size-3 transition-transform group-data-[panel-open]:rotate-90" />
        <span className="font-medium">
          <Trans>다음 답에 함께 전할 알림 {count}개</Trans>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="flex max-h-40 flex-col overflow-y-auto px-1.5 pb-1.5">
          {items.map((item) => {
            const view = rowView(item, t);
            const Icon = view.icon;
            return (
              <li key={item.id} className="flex h-8 items-center gap-2 rounded-md px-1.5 text-sm">
                <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="max-w-40 shrink-0 truncate text-muted-foreground">
                  {view.from}
                </span>
                <span className="min-w-0 flex-1 truncate">{view.summary}</span>
                {view.state !== null && (
                  <span className="shrink-0 text-xs text-muted-foreground">{view.state}</span>
                )}
              </li>
            );
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
