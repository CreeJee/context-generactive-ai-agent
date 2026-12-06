import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/runtime-macro";
import { Data, Effect, Match, Option } from "effect";
import {
  type BoardChange,
  type BoardChanged,
  type BoardChangeRefused,
  goalBoard,
  type GoalBoard,
  type GoalBoardApi,
  type ShownCard,
} from "../goal-board/goal-board.ts";
import { i18n } from "../i18n.ts";
import type { CardStatus } from "../workflow/card.ts";
import type { PlanStatus } from "../workflow/contracts.ts";

/**
 * The `/board` composer command: the conversation's Goal board read and changed at once, without
 * the model. It answers in the thread with what it did, or in plain words why it did not.
 */

/** What a `/board` line asks: the list of its words, the board as text, or one change. */
type BoardCommand = Data.TaggedEnum<{
  Help: { readonly notice: Option.Option<string> };
  Show: {};
  Change: { readonly change: BoardChange };
}>;
const BoardCommand = Data.taggedEnum<BoardCommand>();

/** Each word of `/board` and how it is written, in the order the help lists them. */
const usageTexts = {
  show: msg`\`/board show\`: 보드를 카드 번호와 함께 보입니다.`,
  hold: msg`\`/board hold <카드>\`: 카드를 보류합니다. 풀 때까지 실행되지 않습니다.`,
  release: msg`\`/board release <카드>\`: 카드의 보류를 풉니다.`,
  requeue: msg`\`/board requeue <카드>\`: 막힌 카드를 다시 대기열에 넣습니다.`,
  approve: msg`\`/board approve <카드>\`: 승인을 기다리는 카드를 승인합니다.`,
  move: msg`\`/board move <카드> <자리 카드>\`: 카드를 같은 열에 있는 다른 카드의 자리로 옮깁니다.`,
  add: msg`\`/board add <제목>\`: 카드를 끝에 더합니다. 다음 줄부터는 카드 설명입니다.`,
  cancel: msg`\`/board cancel <카드>\`: 카드를 취소합니다. 에이전트가 일하는 카드에는 취소 요청을 남깁니다.`,
} as const satisfies Record<string, MessageDescriptor>;
type BoardWord = keyof typeof usageTexts;
const isBoardWord = (word: string): word is BoardWord => Object.hasOwn(usageTexts, word);

/** The words after `/board`: the first line's words, and the lines below it. */
interface BoardLine {
  /** The first line's words after the command's own word. */
  readonly words: ReadonlyArray<string>;
  /** The first line after the command's own word, as written. */
  readonly rest: string;
  /** The lines below the first one. */
  readonly body: string;
}

const misused = (word: BoardWord) =>
  BoardCommand.Help({
    notice: Option.some(i18n._(msg`이렇게 씁니다: ${{ usage: i18n._(usageTexts[word]) }}`)),
  });

/** A word that names one card and nothing else. */
const oneCard =
  (action: "hold" | "release" | "requeue" | "approve" | "cancel") =>
  ({ words }: BoardLine): BoardCommand =>
    Option.match(Option.fromUndefinedOr(words[0]), {
      onNone: () => misused(action),
      onSome: (card) => BoardCommand.Change({ change: { action, card } }),
    });

const readers = {
  show: () => BoardCommand.Show(),
  hold: oneCard("hold"),
  release: oneCard("release"),
  requeue: oneCard("requeue"),
  approve: oneCard("approve"),
  cancel: oneCard("cancel"),
  move: ({ words }) => {
    const [card, to] = words;
    return card === undefined || to === undefined
      ? misused("move")
      : BoardCommand.Change({ change: { action: "move", card, to } });
  },
  add: ({ rest, body }) => {
    const title = rest.trim();
    return title.length === 0
      ? misused("add")
      : BoardCommand.Change({ change: { action: "add", title, description: body.trim() } });
  },
} as const satisfies Record<BoardWord, (line: BoardLine) => BoardCommand>;

/** Reads what follows `/board`; an unknown word or a missing card answers with the help. */
const boardCommandOf = (argument: string): BoardCommand => {
  const [first = "", ...below] = argument.split("\n");
  const word = /^\s*(\S*)/.exec(first)?.[1] ?? "";
  const rest = first.trim().slice(word.length);
  if (word.length === 0) return BoardCommand.Help({ notice: Option.none() });
  if (!isBoardWord(word))
    return BoardCommand.Help({
      notice: Option.some(i18n._(msg`\`/board ${{ word }}\`라는 명령은 없습니다.`)),
    });
  return readers[word]({
    words: rest.split(/\s+/).filter((part) => part.length > 0),
    rest,
    body: below.join("\n"),
  });
};

const helpText = (notice: Option.Option<string>) =>
  [
    ...Option.toArray(notice),
    i18n._(msg`\`/board\`는 이 대화의 Goal 보드를 모델을 거치지 않고 바로 고칩니다.`),
    Object.values(usageTexts)
      .map((usage) => `- ${i18n._(usage)}`)
      .join("\n"),
    i18n._(msg`\`<카드>\`는 \`/board show\`에 나오는 \`#번호\`나 카드 id입니다.`),
  ].join("\n\n");

/** Each column's name, as the app's board names it. */
const columnTexts = {
  backlog: msg({ message: "백로그", comment: "Kanban card status: not ready to run yet" }),
  ready: msg({ message: "준비", comment: "Kanban card status: waiting for an agent" }),
  in_progress: msg({ message: "진행 중", comment: "Kanban card status: an agent works on it" }),
  verify: msg({ message: "검증", comment: "Kanban card status: its result is checked" }),
  human_decision: msg({
    message: "판단 필요",
    comment: "Kanban card status: waits for a person's decision",
  }),
  done: msg({ message: "완료", comment: "Kanban card status: finished" }),
  blocked: msg({ message: "막힘", comment: "Kanban card status: cannot go on" }),
} satisfies Record<CardStatus, MessageDescriptor>;

/** Each Plan status's name, as the app's Goal panel names it. */
const planStatusTexts = {
  draft: msg({ message: "작성 중", comment: "Plan status: still being written" }),
  ready: msg({ message: "준비 완료", comment: "Plan status: ready to approve and run" }),
  executing: msg({ message: "실행 중", comment: "Plan status: its cards are running" }),
  completed: msg({ message: "완료", comment: "Plan status: finished" }),
  blocked: msg({ message: "막힘", comment: "Plan status: cannot go on" }),
  closed: msg({ message: "닫음", comment: "Plan status: closed by the user" }),
} satisfies Record<PlanStatus, MessageDescriptor>;

const cardLabel = (card: ShownCard) => `#${card.number} 「${card.title}」`;

const cardLine = (card: ShownCard) => {
  const marks = [
    i18n._(columnTexts[card.status]),
    ...(card.held
      ? [i18n._(msg({ message: "보류", comment: "Mark of a kanban card put on hold" }))]
      : []),
    ...(card.awaitingApproval
      ? [
          i18n._(
            msg({ message: "승인 대기", comment: "Mark of a kanban card waiting for approval" }),
          ),
        ]
      : []),
  ];
  return `- #${card.number} [${marks.join(" · ")}] ${card.title} (\`${card.id}\`)`;
};

/** The board as text: the Plan's state, then each card with its number, column and id. */
const boardText = (board: GoalBoard) => {
  const { plan } = board;
  if (plan === null)
    return i18n._(
      msg`이 대화에는 아직 Plan이 없습니다. Goal을 정하면 이 대화의 모델이 Plan을 씁니다.`,
    );
  const state = [
    `Plan v${plan.version}`,
    i18n._(planStatusTexts[plan.status]),
    ...(board.kanbanActive
      ? [i18n._(msg({ message: "칸반 실행 중", comment: "The board's loop runs the cards" }))]
      : []),
  ].join(" · ");
  return [
    `**${state}**`,
    ...(plan.summary.trim().length > 0 ? [plan.summary.trim()] : []),
    board.cards.length === 0 ? i18n._(msg`카드가 없습니다.`) : board.cards.map(cardLine).join("\n"),
    i18n._(msg`카드는 \`#번호\`나 카드 id로 가리킵니다. 명령 목록은 \`/board\`로 봅니다.`),
  ].join("\n\n");
};

/** What a change did, in a sentence. */
const changedText = (change: BoardChange, changed: BoardChanged) => {
  const named = Option.match(changed.card, {
    onNone: () => "",
    onSome: cardLabel,
  });
  const column = Option.match(changed.now, {
    onNone: () => "",
    onSome: (card) => i18n._(columnTexts[card.status]),
  });
  return Match.value(change).pipe(
    Match.discriminatorsExhaustive("action")({
      hold: () => i18n._(msg`${{ named }} 카드를 보류했습니다. 풀 때까지 실행되지 않습니다.`),
      release: () =>
        i18n._(msg`${{ named }} 카드의 보류를 풀었습니다. 지금 ${{ column }} 열에 있습니다.`),
      requeue: () => i18n._(msg`${{ named }} 카드를 다시 대기열에 넣었습니다.`),
      approve: () => i18n._(msg`${{ named }} 카드를 승인했습니다. 보드가 차례대로 실행합니다.`),
      cancel: () =>
        changed.requested
          ? i18n._(
              msg`${{ named }} 카드는 에이전트가 일하고 있어 취소 요청을 남겼습니다. 오케스트레이터가 처리합니다.`,
            )
          : i18n._(msg`${{ named }} 카드를 취소했습니다.`),
      move: () =>
        Option.match(changed.now, {
          onNone: () => i18n._(msg`${{ named }} 카드를 옮겼습니다.`),
          onSome: ({ number }) =>
            i18n._(msg`${{ named }} 카드를 #${{ number }} 자리로 옮겼습니다.`),
        }),
      add: ({ title }) =>
        Option.match(changed.now, {
          onNone: () => i18n._(msg`「${{ title }}」 카드를 더했습니다.`),
          onSome: (card) => i18n._(msg`${{ added: cardLabel(card) }} 카드를 더했습니다.`),
        }),
    }),
  );
};

/**
 * Why the board refused a change, in plain words, by the app's refusal code. A code without words
 * of its own is named as it is.
 */
const refusalTexts = {
  plan_missing: msg`이 대화에는 아직 Plan이 없습니다.`,
  plan_closed: msg`끝난 Plan은 바꿀 수 없습니다.`,
  plan_version_conflict: msg`그사이 Plan이 바뀌었습니다. \`/board show\`로 보드를 다시 보고 시도해 주십시오.`,
  card_missing: msg`그 카드는 이제 보드에 없습니다.`,
  card_finished: msg`완료된 카드는 바꿀 수 없습니다.`,
  card_status_changed: msg`그사이 카드의 열이 바뀌었습니다. \`/board show\`로 다시 보십시오.`,
  card_transition_invalid: msg`그 카드는 지금 열에서 그렇게 옮길 수 없습니다.`,
  card_not_waiting: msg`아직 시작하지 않은 카드(백로그나 준비)만 보류할 수 있습니다.`,
  card_held: msg`이미 보류한 카드입니다.`,
  card_not_held: msg`보류하지 않은 카드입니다.`,
  card_not_pending: msg`승인을 기다리는 카드가 아닙니다.`,
  not_kanban: msg`보드가 칸반으로 실행 중일 때만 할 수 있습니다. Plan을 승인하면(\`/execute\`) 보드가 시작합니다.`,
  card_running: msg`에이전트가 일하는 카드에는 할 수 없습니다.`,
  card_not_blocked: msg`막힌 카드만 다시 대기열에 넣을 수 있습니다.`,
  card_not_running: msg`에이전트가 일하는 카드가 아닙니다.`,
  reorder_across_columns: msg`같은 열에 있는 카드의 자리로만 옮길 수 있습니다.`,
  card_waiting: msg`사람의 판단을 기다리는 카드입니다. 판단에 답하면 옮겨집니다.`,
  plan_dependencies_rejected: msg`카드 사이의 순서(의존 관계)가 맞지 않게 됩니다.`,
  plan_outcomes_rejected: msg`Goal에 없는 결과를 가리키는 카드입니다.`,
  session_not_found: msg`이 대화를 앱에서 찾지 못했습니다.`,
  queue_item_changed: msg`그사이 카드가 대기열에서 처리됐습니다. \`/board show\`로 다시 보십시오.`,
  worktree_in_use: msg`카드의 작업 폴더를 다른 작업이 쓰고 있습니다. 잠시 뒤에 다시 시도해 주십시오.`,
} satisfies Record<string, MessageDescriptor>;
const hasRefusalText = (reason: string): reason is keyof typeof refusalTexts =>
  Object.hasOwn(refusalTexts, reason);

const refusalText = ({ reason, card }: BoardChangeRefused) =>
  reason === "card_not_found"
    ? i18n._(
        msg`\`${{ card: card ?? "" }}\` 카드가 보드에 없습니다. \`/board show\`로 번호를 확인해 주십시오.`,
      )
    : hasRefusalText(reason)
      ? i18n._(refusalTexts[reason])
      : i18n._(msg`요청이 거절됐습니다: ${{ code: reason }}`);

/**
 * Answers a `/board` line of the conversation: its help, its board as text, or the change it asks
 * for and how the board took it. A refused change answers why; only an app that cannot answer fails.
 */
export const answerBoardCommand = Effect.fn("AcpAgent.answerBoardCommand")(function* (request: {
  readonly api: GoalBoardApi;
  readonly sessionId: string;
  readonly argument: string;
}) {
  const board = goalBoard(request.api);
  return yield* BoardCommand.$match(boardCommandOf(request.argument), {
    Help: ({ notice }) => Effect.succeed(helpText(notice)),
    Show: () => Effect.map(board.read(request.sessionId), boardText),
    Change: ({ change }) =>
      board.change(request.sessionId, change).pipe(
        Effect.map((changed) => changedText(change, changed)),
        Effect.catchTag("BoardChangeRefused", (refused) => Effect.succeed(refusalText(refused))),
      ),
  });
});
