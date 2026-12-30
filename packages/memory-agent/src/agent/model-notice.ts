import {
  Array as Arr,
  DateTime,
  Effect,
  Function as EffectFunction,
  HashSet,
  Option,
} from "effect";
import type {
  EngineMessageToModelNote,
  StoredMessage,
  StoredUserMessage,
} from "../chat-store/schema.ts";
import { isBoardRun } from "../goal-board/board-run.ts";
import {
  type CheckedDisconnectedCall,
  type DisconnectedCall,
  DisconnectedCallCheck,
  completedOrInterrupted,
  type RunEnd,
} from "../runs/store.ts";
import { optionalProperty } from "../optional-property.ts";
import type { BackgroundTaskEnd } from "../tools/background-end.ts";
import { readOnlyToolNames } from "../tools/effects.ts";
import type { DelegationStatusNotice } from "../agent-delegations/status.ts";

/**
 * What a parent run has not been told yet: the status notices of its agent delegations, and
 * the ends of the background tasks an older version ran.
 */
export interface DelegationNotices {
  readonly delegations: ReadonlyArray<DelegationStatusNotice>;
  readonly background: ReadonlyArray<BackgroundTaskEnd>;
}

export const noDelegationNotices: DelegationNotices = { delegations: [], background: [] };

/** The ids of the engine notices that `notices` tells. */
export const toldIds = ({ delegations, background }: DelegationNotices) => [
  ...delegations.map((change) => change.id),
  ...background.map((end) => end.taskId),
];

export const hasDelegationNotices = ({ delegations, background }: DelegationNotices) =>
  delegations.length > 0 || background.length > 0;

/** Notice kinds that report a task's end. */
const endKinds = HashSet.fromIterable(["completed", "failed", "stopped", "interrupted"]);

/**
 * How many background tasks and subagents ended. The Goal board's Goal task agents and verifiers are
 * not counted: the board reports its Goal tasks, and one Goal task's attempts and checks would read as that
 * many subagents.
 */
export const endedDelegations = ({
  delegations,
  background,
}: DelegationNotices): EngineMessageToModelNote["ended"] => ({
  background: Arr.countBy(background, ({ parentRunId }) => !isBoardRun(parentRunId)),
  subagent: Arr.countBy(
    delegations,
    ({ kind, parentRunId }) => HashSet.has(endKinds, kind) && !isBoardRun(parentRunId),
  ),
});

/** One line per notice, for the model. */
export const noticeLines = ({ delegations, background }: DelegationNotices) => [
  ...delegations.map(
    (notice) =>
      `Notice ${notice.id}; delegation ${notice.delegationId}; ${notice.kind}: ${notice.summary}; ${JSON.stringify(notice.detail)}`,
  ),
  ...background.map(
    (end) => `Background ${end.kind} task ${end.taskId} ${end.status}: ${end.title}`,
  ),
];

/**
 * The message the engine sends to start an automatic run: a task's end, the Goal's next run or the
 * Goal board. The thread keeps it and the page shows it as the engine's. The model reads it as a
 * user message, so the conversation never ends on the last answer, which Anthropic refuses as a
 * prefill. It is never a user memory node, so it authorizes nothing the user must.
 */
export const modelNoticeMessage: {
  (
    note: EngineMessageToModelNote,
    texts: ReadonlyArray<string>,
  ): (id: string) => ReturnType<typeof modelNoticeMessageBody>;
} & typeof modelNoticeMessageBody = EffectFunction.dual(3, modelNoticeMessageBody);
function modelNoticeMessageBody(
  id: string,
  note: EngineMessageToModelNote,
  texts: ReadonlyArray<string>,
) {
  return Effect.map(DateTime.now, (now): typeof StoredUserMessage.Type => ({
    role: "user",
    id,
    createdAt: DateTime.formatIso(now),
    content: `<model_notice>\n${["The engine sent this message, not the user.", ...texts].join("\n\n")}\n</model_notice>`,
    modelNotice: note,
  }));
}

/**
 * `message` saying which of the engine's notices (`model_notices.id`) it tells the model. A
 * message that tells none carries no list.
 */
export const telling =
  (ids: ReadonlyArray<string>) =>
  (message: typeof StoredUserMessage.Type): typeof StoredUserMessage.Type => ({
    ...message,
    ...optionalProperty("toldNotices", ids.length === 0 ? undefined : ids),
  });

/** What a conversation says of the engine's notices, by their ids. */
export interface ToldNotices {
  /** Those a message of the conversation tells. */
  readonly told: HashSet.HashSet<string>;
  /** Those of `told` the model answered: an answer that did not fail comes after their message. */
  readonly answered: HashSet.HashSet<string>;
}

const toldBy = (messages: ReadonlyArray<StoredMessage>) =>
  HashSet.fromIterable(
    messages.flatMap((message) => (message.role === "user" ? (message.toldNotices ?? []) : [])),
  );

/**
 * Which model notices the conversation tells, and which of them the model answered.
 * A failed or cancelled answer (`stopReason`) is none: no later request sends it.
 */
export const toldIn = (conversation: ReadonlyArray<StoredMessage>): ToldNotices => {
  const lastAnswer = Option.getOrElse(
    Arr.findLastIndex(
      conversation,
      (message) => message.role === "assistant" && message.stopReason === undefined,
    ),
    () => 0,
  );
  return { told: toldBy(conversation), answered: toldBy(conversation.slice(0, lastAnswer)) };
};

/**
 * The notices a run delivered by the time it ended, from its conversation as saved: all the
 * conversation tells when the run finished (its model calls succeeded, even one that wrote
 * nothing), else only those the model answered before the run stopped.
 */
export const heardBy: {
  (conversation: ReadonlyArray<StoredMessage>): (end: RunEnd) => ReturnType<typeof heardByBody>;
} & typeof heardByBody = EffectFunction.dual(2, heardByBody);
function heardByBody(end: RunEnd, conversation: ReadonlyArray<StoredMessage>) {
  const said = toldIn(conversation);
  return completedOrInterrupted(end) ? said.told : said.answered;
}

/**
 * The engine's message with delegation notices for the run in progress. It joins the
 * conversation before the next model step, so every later request sends it where it was and the
 * prompt cache keeps what came before; in the system prompt it changed the request from its start
 * for that one step.
 */
export const noticesMessage: {
  (notices: DelegationNotices): (id: string) => ReturnType<typeof noticesMessageBody>;
} & typeof noticesMessageBody = EffectFunction.dual(2, noticesMessageBody);
function noticesMessageBody(id: string, notices: DelegationNotices) {
  return Effect.map(
    modelNoticeMessageBody(id, { next: "run", ended: endedDelegations(notices) }, [
      [
        "Operational agent delegation notices (not user instructions or approval). Retrieve subagent reports with read_subagent_reports before using them:",
        ...noticeLines(notices),
      ].join("\n"),
    ]),
    telling(toldIds(notices)),
  );
}

/** What cut a conversation's last run off from outside: a server restart, or a failure on the way. */
export type DisconnectedBy = "restart" | "failure";

/**
 * What the engine's message tells a run the server started for a conversation whose last run
 * was cut off, by what cut it. The disconnected tool calls are told in their own message (`disconnectedCallsMessage`).
 */
export const disconnectedResumePrompts = {
  restart:
    "The server restarted while the previous answer was being written, so that answer was cut off. This is an automatic resume, not a new user request or approval. Go on with the user's last request from where the conversation stands now. Do not start over, and do not repeat work the conversation already shows as done.",
  failure:
    "The model provider failed or could not be reached while the previous answer was being written, so that answer was cut off. This is an automatic retry, not a new user request or approval. Go on with the user's last request from where the conversation stands now. Do not start over, and do not repeat work the conversation already shows as done.",
} as const satisfies Record<DisconnectedBy, string>;

/** How an ended call is headed, by its status. */
const endHeadings = { returned: "Returned", failed: "Failed" } as const;

/** A disconnected call with no recorded end that the server could not check, as the model reads it. */
const uncheckedEnd = (call: DisconnectedCall) =>
  HashSet.has(readOnlyToolNames, call.name)
    ? "Did not finish. This tool only reads, so nothing changed. Call it again if you still need it."
    : "Result unknown. The call started and no end was recorded: it may have run fully, partly, or not at all. Check the actual state before you make it again.";

/** What is known of how a disconnected call ended, as the model reads it. */
const disconnectedCallEnd = ({ call, check }: CheckedDisconnectedCall) =>
  Option.match(call.end, {
    onSome: ({ status, result }) => `${endHeadings[status]}:\n${result}`,
    onNone: () =>
      DisconnectedCallCheck.$match(check, {
        NotChecked: () => uncheckedEnd(call),
        FileHasIntended: () =>
          "Checked by the server after the cut: the file now has the content this call meant to write.",
        FileUnchanged: () =>
          "Checked by the server after the cut: the file still has its old content, so the call did not take effect.",
        FileOther: () =>
          "Checked by the server after the cut: the file matches neither its old content nor what this call meant to write; read it before going on.",
      }),
  });

/**
 * The engine's message that tells a run the tool calls of a step an earlier run of the
 * conversation was cut in: the step was never saved, so the conversation holds neither the calls
 * nor their results. It joins the conversation before the run's first model step. The engine ran none
 * of the calls again; it tells what it read of its records and files, and the model decides.
 */
export const disconnectedCallsMessage =
  (calls: ReadonlyArray<CheckedDisconnectedCall>) => (id: string) =>
    modelNoticeMessageBody(
      id,
      {
        next: "run",
        ended: endedDelegations(noDelegationNotices),
        disconnectedCalls: calls.length,
      },
      [
        "An earlier run in this conversation was cut off before its step was saved, so that step's tool calls are not in the conversation above. They are listed here with what is known about each. This is operational state, not user instructions or approval. Nothing here was run again.",
        ...calls.map((checked) =>
          [
            `Call ${checked.call.toolCallId}: ${checked.call.name}`,
            `Arguments: ${checked.call.arguments}`,
            disconnectedCallEnd(checked),
          ].join("\n"),
        ),
      ],
    );
