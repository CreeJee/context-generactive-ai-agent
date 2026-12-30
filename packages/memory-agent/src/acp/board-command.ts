import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/runtime-macro";
import { Array as Arr, Data, Effect, Match, Option, Result } from "effect";
import {
  type BoardChange,
  type BoardChanged,
  BoardChangeRefused,
  goalTaskNamed,
  type DecisionAnswered,
  type DecisionChoice,
  type DecisionReply,
  goalBoard,
  type GoalBoard,
  type GoalBoardApi,
  type NamedGoal,
  type ProjectGoal,
  type ProjectGoals,
  type ShownGoalTask,
  type ShownDecision,
} from "../goal-board-client/goal-board-client.ts";
import { i18n } from "../i18n.ts";
import type { EngineRequestFailed } from "./engine-api.ts";
import { DecisionKind } from "../goal-board/developer-decision-schema.ts";
import { optionalProperty } from "../optional-property.ts";
import type { GoalTaskRisk, GoalTaskStatus } from "../goals/goal-task.ts";
import type { PlanStatus } from "../goals/contracts.ts";

/**
 * The `/board` composer command: the conversation's Goal board read and changed at once, without
 * the model. It answers in the thread with what it did, or in plain words why it did not.
 */

/** What a `/board` line asks: its help, the board or one Goal task as text, the project's Plans, a change, an answer. */
type BoardCommand = Data.TaggedEnum<{
  Help: { readonly notice: Option.Option<string> };
  Show: { readonly goalTask: Option.Option<string> };
  Goals: {};
  Change: { readonly change: BoardChange };
  Answer: { readonly reply: DecisionReply };
}>;
const BoardCommand = Data.taggedEnum<BoardCommand>();

/** Each word of `/board` and how it is written. */
const usageTexts = {
  show: msg`\`/board show [Goal 태스크]\`: 보드를 Goal 태스크 번호와 함께 보입니다. Goal 태스크를 적으면 그 Goal 태스크의 설명과 완료 조건을 보입니다.`,
  goals: msg`\`/board goals\`: 이 프로젝트의 열린 Plan을 Goal 실행 순서대로 대화 id와 함께 보입니다.`,
  add: msg`\`/board add <제목>\`: Goal 태스크를 끝에 더합니다. 다음 줄부터는 Goal 태스크 설명입니다.`,
  edit: msg`\`/board edit <Goal 태스크> [새 제목]\`: Goal 태스크의 제목을 바꿉니다. 다음 줄부터 적은 글은 새 설명이 되고, 제목 없이 설명만 바꿔도 됩니다.`,
  criteria: msg`\`/board criteria <Goal 태스크>\`: Goal 태스크의 완료 조건을 다음 줄부터 한 줄에 하나씩 적은 것으로 바꿉니다. 줄이 없으면 모두 지웁니다.`,
  depends: msg`\`/board depends <Goal 태스크> [Goal 태스크…]\`: Goal 태스크가 먼저 끝나기를 기다릴 Goal 태스크를 정합니다. 적지 않으면 아무 Goal 태스크도 기다리지 않습니다.`,
  move: msg`\`/board move <Goal 태스크> <자리 Goal 태스크>\`: Goal 태스크를 같은 열에 있는 다른 Goal 태스크의 자리로 옮깁니다.`,
  suspend: msg`\`/board suspend <Goal 태스크>\`: Goal 태스크를 보류합니다. 풀 때까지 실행되지 않습니다.`,
  resume: msg`\`/board resume <Goal 태스크>\`: Goal 태스크의 보류를 풉니다.`,
  requeue: msg`\`/board requeue <Goal 태스크>\`: 막힌 Goal 태스크를 다시 대기열에 넣습니다.`,
  approve: msg`\`/board approve <Goal 태스크>\`: 승인을 기다리는 Goal 태스크를 승인합니다.`,
  cancel: msg`\`/board cancel <Goal 태스크>\`: Goal 태스크를 취소합니다. 에이전트가 일하는 Goal 태스크에는 취소 요청을 남깁니다.`,
  transfer: msg`\`/board transfer <Goal 태스크> <대화>\`: Goal 태스크를 같은 프로젝트에 있는 다른 대화의 Plan 끝으로 옮깁니다.`,
  answer: msg`\`/board answer <Goal 태스크|goal> <답>\`: Goal 태스크나 Goal이 기다리는 판단에 답합니다. 고를 수 있는 답은 \`/board show\`에 나옵니다.`,
  close: msg`\`/board close\`: Plan을 닫습니다. 끝나지 않은 Goal 태스크는 막힘으로 남습니다.`,
  start: msg`\`/board start\`: 실행 중인 Plan의 보드를 시작합니다. Goal 태스크마다 에이전트가 따로 일합니다.`,
  restart: msg`\`/board restart\`: 멈춘 Goal 오케스트레이션을 다시 시작합니다.`,
  reverify: msg`\`/board reverify\`: 결과 없이 끝난 검증을 다시 합니다.`,
  retarget: msg`\`/board retarget\`: 프로젝트에 지금 checkout한 브랜치를 Goal 대상 브랜치로 삼습니다. Goal 태스크 브랜치가 생기기 전에만 됩니다.`,
  wait: msg`\`/board wait <대화>\`: 그 대화의 Goal이 먼저 merge될 때까지 이 Goal의 Goal 태스크를 시작하지 않습니다.`,
  unwait: msg`\`/board unwait <대화>\`: 그 대화의 Goal을 더는 기다리지 않습니다.`,
  order: msg`\`/board order <대화|last>\`: 프로젝트의 Goal 실행 순서에서 이 Goal을 그 대화의 Goal 앞에 둡니다. \`last\`면 맨 뒤로 보냅니다.`,
} as const satisfies Record<string, MessageDescriptor>;
type BoardWord = keyof typeof usageTexts;
const isBoardWord = (word: string): word is BoardWord => Object.hasOwn(usageTexts, word);

/** The help's groups, each with the words it lists in order. */
const usageGroups = [
  {
    title: msg({ message: "보기", comment: "Help heading: /board words that only read" }),
    words: ["show", "goals"],
  },
  {
    title: msg({
      message: "Goal 태스크",
      comment: "Help heading: /board words that change one Goal task",
    }),
    words: [
      "add",
      "edit",
      "criteria",
      "depends",
      "move",
      "suspend",
      "resume",
      "requeue",
      "approve",
      "cancel",
      "transfer",
    ],
  },
  {
    title: msg({ message: "판단", comment: "Help heading: /board word that answers a decision" }),
    words: ["answer"],
  },
  {
    title: msg({
      message: "Plan과 보드",
      comment: "Help heading: /board words for the Plan and its board as a whole",
    }),
    words: ["close", "start", "restart", "reverify", "retarget", "wait", "unwait", "order"],
  },
] as const satisfies ReadonlyArray<{
  readonly title: MessageDescriptor;
  readonly words: ReadonlyArray<BoardWord>;
}>;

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

const changeCommand = (change: BoardChange) => BoardCommand.Change({ change });

/** A word that names one Goal task and nothing else. */
const oneGoalTask =
  (action: "suspend" | "resume" | "requeue" | "approve" | "cancel") =>
  ({ words }: BoardLine): BoardCommand =>
    Option.match(Option.fromUndefinedOr(words[0]), {
      onNone: () => misused(action),
      onSome: (goalTask) => changeCommand({ action, goalTask }),
    });

/** A word that names another conversation's Goal and nothing else. */
const oneGoal =
  (action: "wait" | "unwait") =>
  ({ words }: BoardLine): BoardCommand =>
    Option.match(Option.fromUndefinedOr(words[0]), {
      onNone: () => misused(action),
      onSome: (goal) => changeCommand({ action, goal }),
    });

/** The lines of a list as written: one item a line, a leading bullet dropped, blank lines left out. */
const listItems = (body: string) =>
  Arr.filterMap(body.split("\n"), (line) => {
    const item = line.trim().replace(/^[-*•]\s*/u, "");
    return item.length > 0 ? Result.succeed(item) : Result.failVoid;
  });

const readers = {
  show: ({ words }) => BoardCommand.Show({ goalTask: Option.fromUndefinedOr(words[0]) }),
  goals: () => BoardCommand.Goals(),
  add: ({ rest, body }) => {
    const title = rest.trim();
    return title.length === 0
      ? misused("add")
      : changeCommand({ action: "add", title, description: body.trim() });
  },
  edit: ({ words, rest, body }) =>
    Option.match(Option.fromUndefinedOr(words[0]), {
      onNone: () => misused("edit"),
      onSome: (goalTask) => {
        const title = rest.trim().slice(goalTask.length).trim();
        const description = body.trim();
        return title.length === 0 && description.length === 0
          ? misused("edit")
          : changeCommand({
              action: "edit",
              goalTask,
              ...optionalProperty("title", title.length === 0 ? undefined : title),
              ...optionalProperty(
                "description",
                description.length === 0 ? undefined : description,
              ),
            });
      },
    }),
  criteria: ({ words, body }) =>
    Option.match(Option.fromUndefinedOr(words[0]), {
      onNone: () => misused("criteria"),
      onSome: (goalTask) =>
        changeCommand({ action: "edit", goalTask, acceptanceCriteria: listItems(body) }),
    }),
  depends: ({ words }) => {
    const [goalTask, ...dependsOn] = words;
    return goalTask === undefined
      ? misused("depends")
      : changeCommand({ action: "edit", goalTask, dependsOn });
  },
  move: ({ words }) => {
    const [goalTask, to] = words;
    return goalTask === undefined || to === undefined
      ? misused("move")
      : changeCommand({ action: "move", goalTask, to });
  },
  suspend: oneGoalTask("suspend"),
  resume: oneGoalTask("resume"),
  requeue: oneGoalTask("requeue"),
  approve: oneGoalTask("approve"),
  cancel: oneGoalTask("cancel"),
  transfer: ({ words }) => {
    const [goalTask, to] = words;
    return goalTask === undefined || to === undefined
      ? misused("transfer")
      : changeCommand({ action: "transfer", goalTask, to });
  },
  answer: ({ words }) => {
    const [decision, choice] = words;
    return decision === undefined || choice === undefined
      ? misused("answer")
      : BoardCommand.Answer({ reply: { decision, choice } });
  },
  close: () => changeCommand({ action: "close" }),
  start: () => changeCommand({ action: "start" }),
  restart: () => changeCommand({ action: "restart" }),
  reverify: () => changeCommand({ action: "reverify" }),
  retarget: () => changeCommand({ action: "retarget" }),
  wait: oneGoal("wait"),
  unwait: oneGoal("unwait"),
  order: ({ words }) =>
    Option.match(Option.fromUndefinedOr(words[0]), {
      onNone: () => misused("order"),
      onSome: (goal) => changeCommand({ action: "order", before: goal === "last" ? null : goal }),
    }),
} as const satisfies Record<BoardWord, (line: BoardLine) => BoardCommand>;

/** Reads what follows `/board`; an unknown word or a missing Goal task answers with the help. */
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
    ...usageGroups.map(({ title, words }) =>
      [`**${i18n._(title)}**`, ...words.map((word) => `- ${i18n._(usageTexts[word])}`)].join("\n"),
    ),
    i18n._(
      msg`\`<Goal 태스크>\`는 \`/board show\`에 나오는 \`#번호\`나 Goal 태스크 id입니다. \`<대화>\`는 \`/board goals\`에 나오는 대화 id이고, 앞의 여덟 글자만 적어도 됩니다.`,
    ),
  ].join("\n\n");

/** Each column's name, as the engine's board names it. */
const columnTexts = {
  backlog: msg({ message: "백로그", comment: "Goal task status: not ready to run yet" }),
  ready: msg({ message: "준비", comment: "Goal task status: waiting for an agent" }),
  in_progress: msg({ message: "진행 중", comment: "Goal task status: an agent works on it" }),
  verify: msg({ message: "검증", comment: "Goal task status: its result is checked" }),
  developer_decision: msg({
    message: "판단 필요",
    comment: "Goal task status: waits for a person's decision",
  }),
  done: msg({ message: "완료", comment: "Goal task status: finished" }),
  blocked: msg({ message: "막힘", comment: "Goal task status: cannot go on" }),
} satisfies Record<GoalTaskStatus, MessageDescriptor>;

/** Each Plan status's name, as the engine's Goal panel names it. */
const planStatusTexts = {
  draft: msg({ message: "작성 중", comment: "Plan status: still being written" }),
  ready: msg({ message: "준비 완료", comment: "Plan status: ready to approve and run" }),
  executing: msg({ message: "실행 중", comment: "Plan status: its Goal tasks are running" }),
  completed: msg({ message: "완료", comment: "Plan status: finished" }),
  blocked: msg({ message: "막힘", comment: "Plan status: cannot go on" }),
  closed: msg({ message: "닫음", comment: "Plan status: closed by the user" }),
} satisfies Record<PlanStatus, MessageDescriptor>;

/** Each Goal task risk's name, as the Goal task editor names it. */
const riskTexts = {
  low: msg({ message: "낮음", comment: "Goal task risk level" }),
  medium: msg({ message: "보통", comment: "Goal task risk level" }),
  high: msg({ message: "높음", comment: "Goal task risk level" }),
} satisfies Record<GoalTaskRisk, MessageDescriptor>;

/** Each answer a decision may take, as the page's decision buttons name them. */
const choiceTexts = {
  resolved: msg({
    message: "직접 해결함, 다시 진행",
    comment: "Decision answer: the user resolved the conflict by hand",
  }),
  rework: msg({
    message: "Goal 태스크 다시 작업",
    comment: "Decision answer: redo the Goal task's work",
  }),
  stop: msg({
    message: "멈춤",
    comment: "Decision answer: stop the Goal task, or stop merging automatically",
  }),
  continue: msg({
    message: "그대로 진행",
    comment: "Decision answer: keep the Goal task as it is after the Goal changed",
  }),
  replace: msg({
    message: "새 Goal 태스크로 대체",
    comment: "Decision answer: replace the Goal task with a new one",
  }),
  requeue: msg({
    message: "다시 대기열에 넣기",
    comment: "Decision answer: put the Goal task back in the queue",
  }),
  create_pr: msg({
    message: "PR 만들기",
    comment: "Decision answer: open a pull request instead of merging",
  }),
  manual_merge: msg({
    message: "직접 merge",
    comment: "Decision answer: the user merges the branch by hand",
  }),
  wait: msg({
    message: "다른 Goal merge 뒤에",
    comment: "Decision answer: run this Goal task after the other Goal merges",
  }),
  proceed: msg({
    message: "지금 진행",
    comment: "Decision answer: go ahead now despite the overlap",
  }),
  redesign: msg({
    message: "다시 설계",
    comment: "Decision answer: redesign the Goal's code so the spec verification passes",
  }),
  merge: msg({
    message: "merge",
    comment: "Decision answer: merge the Goal branch into the target branch",
  }),
  update_wiki: msg({
    message: "위키 스펙 고치기",
    comment: "Decision answer: change the wiki spec the verification used, then verify again",
  }),
} satisfies Record<DecisionChoice, MessageDescriptor>;

/** What a decision asks, from its safe metadata only, as the page's decision prompt says it. */
const decisionTexts: (kind: DecisionKind) => {
  readonly title: MessageDescriptor;
  readonly detail: MessageDescriptor;
} = DecisionKind.match({
  IntegrationConflict: ({ files }) => ({
    title: msg`Goal 태스크 병합 충돌`,
    detail: msg`Goal 태스크가 충돌을 여러 번 풀었지만 Goal 브랜치와 다시 충돌했습니다. Goal 태스크 작업 폴더에 병합이 진행 중인 채로 남아 있습니다. 충돌한 파일: ${{ files: files.join(", ") }}`,
  }),
  ImpactUnclear: ({ fromGoalVersion, toGoalVersion }) => ({
    title: msg`Goal 변경의 영향 판단`,
    detail: msg`Goal v${{ fromGoalVersion }} → v${{ toGoalVersion }} 변경이 이 Goal 태스크에 어떤 영향을 주는지 플래너가 판단하지 못했습니다.`,
  }),
  RetryExhausted: ({ attempts }) => ({
    title: msg`시도를 모두 실패`,
    detail: msg`${{ attempts }}번 시도했지만 끝내지 못했습니다.`,
  }),
  ProtectedBranchMerge: ({ targetBranch, prAvailable }) => ({
    title: msg`보호 브랜치로 Goal 병합`,
    detail: prAvailable
      ? msg`${{ targetBranch }}는 보호 브랜치라 자동으로 병합하지 않습니다. PR을 만들거나 직접 병합해 주십시오.`
      : msg`${{ targetBranch }}는 보호 브랜치라 자동으로 병합하지 않습니다. PR은 gh가 없어 만들 수 없습니다. Goal 브랜치를 남겨 두었으니 직접 병합해 주십시오.`,
  }),
  MergeConflict: ({ targetBranch, files }) => ({
    title: msg`Goal 병합 충돌`,
    detail: msg`${{ targetBranch }}를 Goal 브랜치에 반영하다 충돌했습니다. 충돌한 파일: ${{ files: files.join(", ") }}`,
  }),
  FileOverlap: ({ otherGoalTaskId, files }) => ({
    title: msg`다른 Goal과 파일 겹침`,
    detail: msg`다른 Goal의 Goal 태스크 ${{ otherGoalTaskId }}가 같은 파일(${{ files: files.join(", ") }})을 이미 바꿨지만 아직 merge되지 않았습니다. 어느 쪽을 먼저 할지 정해 주십시오.`,
  }),
  SpecVerificationRejected: ({ rejections, specSummary, extractedSignature, rejectionReason }) => ({
    title: msg`스펙 검증 연속 거절`,
    detail: msg`Goal 브랜치가 스펙 검증에서 ${{ rejections }}번 연속 거절됐습니다. 스펙 요약: ${{ specSummary }} / 추출 시그니처: ${{ extractedSignature }} / 거절 사유: ${{ rejectionReason }}. 코드를 다시 설계하거나 위키 스펙을 고쳐 주십시오. 검증을 건너뛰는 답은 없습니다.`,
  }),
  GoalMergeReview: ({
    targetBranch,
    domainChanges,
    adrChanges,
    vocabularyChanges,
    unansweredDefaults,
    assumptions,
  }) => ({
    title: msg`Goal 병합 검토`,
    detail: msg`${{ targetBranch }}에 Goal을 병합하기 전에 다음 내용을 검토하십시오. 도메인 변경 ${{ domainChanges }}건, ADR 변경 ${{ adrChanges }}건, 어휘 변경 ${{ vocabularyChanges }}건, 답 없이 기본값으로 진행한 질문 ${{ unansweredDefaults }}건, 에이전트 가정 ${{ assumptions }}건입니다.`,
  }),
});

const goalTaskLabel = (goalTask: ShownGoalTask) => `#${goalTask.number} 「${goalTask.title}」`;

/** Another Goal by its conversation's title, or by the start of its id when it has none. */
const goalLabel = (goal: NamedGoal) =>
  goal.title === null ? `\`${goal.conversation.slice(0, 8)}\`` : `「${goal.title}」`;

const goalTaskMarks = (goalTask: ShownGoalTask) => [
  i18n._(columnTexts[goalTask.status]),
  ...(goalTask.suspended
    ? [i18n._(msg({ message: "보류", comment: "Mark of a Goal task that is suspended" }))]
    : []),
  ...(goalTask.awaitingApproval
    ? [i18n._(msg({ message: "승인 대기", comment: "Mark of a Goal task waiting for approval" }))]
    : []),
];

const goalTaskLine = (goalTask: ShownGoalTask) =>
  `- #${goalTask.number} [${goalTaskMarks(goalTask).join(" · ")}] ${goalTask.title} (\`${goalTask.id}\`)`;

/** A decision as a line: what it is about, what it asks, and the answers it takes. */
const decisionLine = (board: GoalBoard, decision: ShownDecision) => {
  const { title, detail } = decisionTexts(decision.kind);
  const about = Option.match(
    Option.flatMap(Option.fromNullOr(decision.goalTask), (id) => goalTaskNamed(board, id)),
    {
      onNone: () => (decision.goalTask === null ? "Goal" : `\`${decision.goalTask}\``),
      onSome: goalTaskLabel,
    },
  );
  const choices = decision.choices
    .map((choice) => `\`${choice}\` ${i18n._(choiceTexts[choice])}`)
    .join(", ");
  return [
    `- ${about}: **${i18n._(title)}** ${i18n._(detail)}`,
    ...(decision.factsChanged ? [i18n._(msg`처음 물은 뒤로 상황이 바뀌었습니다.`)] : []),
    i18n._(msg`답: ${{ choices }}`),
  ].join(" ");
};

/** What the running board says beyond its Goal tasks, a line each. */
const runningLines = (board: GoalBoard) =>
  Option.match(Option.fromNullOr(board.running), {
    onNone: () =>
      board.plan?.status === "executing"
        ? [i18n._(msg`보드가 실행 중이 아닙니다. \`/board start\`로 시작합니다.`)]
        : [],
    onSome: (running) => [
      ...(running.orchestrationStopped
        ? [i18n._(msg`Goal 오케스트레이션이 멈췄습니다. \`/board restart\`로 다시 시작합니다.`)]
        : []),
      ...(running.paused
        ? [i18n._(msg`Goal이 일시 중지돼 새 Goal 태스크를 시작하지 않습니다.`)]
        : []),
      ...(running.unverifiedGoalTasks.length > 0
        ? [
            i18n._(
              msg`결과 없이 끝난 Goal 태스크 검증이 ${{ count: running.unverifiedGoalTasks.length }}개 있습니다. \`/board reverify\`로 다시 검증합니다.`,
            ),
          ]
        : []),
      ...(running.unverifiedExpectedResults.length > 0
        ? [
            i18n._(
              msg`결과 없이 끝난 기대 결과 검증이 ${{ count: running.unverifiedExpectedResults.length }}개 있습니다. \`/board reverify\`로 다시 검증합니다.`,
            ),
          ]
        : []),
      ...(running.targetBranch === null
        ? []
        : [i18n._(msg`Goal 대상 브랜치: \`${{ branch: running.targetBranch }}\``)]),
      ...Option.toArray(
        Option.map(
          Option.liftPredicate(
            running.otherGoals.filter(({ waitedFor }) => waitedFor),
            (waited) => waited.length > 0,
          ),
          (waited) =>
            i18n._(
              msg`먼저 merge될 Goal을 기다립니다: ${{ goals: waited.map(goalLabel).join(", ") }}`,
            ),
        ),
      ),
    ],
  });

/** The board as text: the Plan's state, each Goal task, the open decisions and the board's own state. */
const boardText = (board: GoalBoard) => {
  const { plan } = board;
  if (plan === null)
    return i18n._(
      msg`이 대화에는 아직 Plan이 없습니다. Goal을 정하면 이 대화의 모델이 Plan을 씁니다.`,
    );
  const state = [
    `Plan v${plan.version}`,
    i18n._(planStatusTexts[plan.status]),
    ...(board.running !== null
      ? [
          i18n._(
            msg({ message: "보드 실행 중", comment: "Goal orchestration runs the Goal tasks" }),
          ),
        ]
      : []),
  ].join(" · ");
  const running = runningLines(board);
  return [
    `**${state}**`,
    ...(plan.summary.trim().length > 0 ? [plan.summary.trim()] : []),
    board.goalTasks.length === 0
      ? i18n._(msg`Goal 태스크가 없습니다.`)
      : board.goalTasks.map(goalTaskLine).join("\n"),
    ...(board.decisions.length === 0
      ? []
      : [
          [
            `**${i18n._(msg({ message: "판단을 기다리는 것", comment: "Heading of the open decisions in the board text" }))}**`,
            ...board.decisions.map((decision) => decisionLine(board, decision)),
          ].join("\n"),
        ]),
    ...(running.length === 0 ? [] : [running.map((line) => `- ${line}`).join("\n")]),
    i18n._(
      msg`Goal 태스크는 \`#번호\`나 Goal 태스크 id로 가리킵니다. 명령 목록은 \`/board\`로 봅니다.`,
    ),
  ].join("\n\n");
};

/** One Goal task as text: its marks, description, contract, the Goal tasks it waits for and its decision. */
const goalTaskText = (board: GoalBoard, goalTask: ShownGoalTask) => {
  const waitsFor = goalTask.dependsOn.map((id) =>
    Option.match(goalTaskNamed(board, id), {
      onNone: () => `\`${id}\``,
      onSome: goalTaskLabel,
    }),
  );
  const items = (heading: MessageDescriptor, values: ReadonlyArray<string>) =>
    values.length === 0
      ? []
      : [[`**${i18n._(heading)}**`, ...values.map((value) => `- ${value}`)].join("\n")];
  return [
    `**${goalTaskLabel(goalTask)}** · ${goalTaskMarks(goalTask).join(" · ")} (\`${goalTask.id}\`)`,
    ...(goalTask.description.trim().length > 0 ? [goalTask.description.trim()] : []),
    ...items(
      msg({ message: "완료 조건", comment: "Heading of a Goal task's acceptance criteria" }),
      goalTask.acceptanceCriteria,
    ),
    ...items(
      msg({
        message: "먼저 끝낼 Goal 태스크",
        comment: "Heading of the Goal tasks a Goal task waits for",
      }),
      waitsFor,
    ),
    ...items(
      msg({ message: "건드리지 않을 것", comment: "Heading of a Goal task's boundaries" }),
      goalTask.boundaries ?? [],
    ),
    ...items(
      msg({
        message: "필요한 근거",
        comment: "Heading of the evidence a Goal task's check asks for",
      }),
      goalTask.requiredEvidence ?? [],
    ),
    ...Option.toArray(
      Option.map(Option.fromUndefinedOr(goalTask.risk), (risk) =>
        i18n._(msg`위험: ${{ risk: i18n._(riskTexts[risk]) }}`),
      ),
    ),
    ...Option.toArray(
      Option.map(Option.fromUndefinedOr(goalTask.developerDecision), (decision) =>
        i18n._(msg`사람이 정할 것: ${{ decision }}`),
      ),
    ),
    ...board.decisions
      .filter((decision) => decision.goalTask === goalTask.id)
      .map((decision) => decisionLine(board, decision)),
  ].join("\n\n");
};

/** The project's open Plans in Goal Execution Order, this conversation's and the ones it waits for marked. */
const goalsText = (project: ProjectGoals, board: GoalBoard, sessionId: string) => {
  const waited = (conversation: string) =>
    (board.running?.otherGoals ?? []).some(
      (other) => other.conversation === conversation && other.waitedFor,
    );
  const line = (goal: ProjectGoal) => {
    const marks = [
      i18n._(planStatusTexts[goal.plan.status]),
      ...(goal.boardRunning
        ? [
            i18n._(
              msg({ message: "보드 실행 중", comment: "Goal orchestration runs the Goal tasks" }),
            ),
          ]
        : []),
      ...(goal.conversation === sessionId
        ? [
            i18n._(
              msg({
                message: "이 대화",
                comment: "Mark of the conversation the command came from",
              }),
            ),
          ]
        : []),
      ...(waited(goal.conversation)
        ? [
            i18n._(
              msg({
                message: "먼저 merge되기를 기다림",
                comment: "Mark of a Goal this Goal waits for",
              }),
            ),
          ]
        : []),
    ];
    const title =
      goal.title ??
      i18n._(msg({ message: "제목 없음", comment: "A conversation without a title" }));
    return `${goal.order}. ${title} (\`${goal.conversation.slice(0, 8)}\`) · ${marks.join(" · ")}`;
  };
  return [
    `**${i18n._(msg({ message: "이 프로젝트의 열린 Plan", comment: "Heading of the project's open Plans in Goal Execution Order" }))}**`,
    project.goals.map(line).join("\n"),
    i18n._(
      msg`번호는 Goal 실행 순서입니다. 빈자리가 생기면 실행 가능한 Goal에 이 순서대로 배정합니다. 대화는 괄호 안의 id로 가리킵니다.`,
    ),
  ].join("\n\n");
};

/** What a change did, in a sentence. */
const changedText = (change: BoardChange, done: BoardChanged) => {
  const named = Option.match(done.goalTask, {
    onNone: () => "",
    onSome: goalTaskLabel,
  });
  const column = Option.match(done.now, {
    onNone: () => "",
    onSome: (goalTask) => i18n._(columnTexts[goalTask.status]),
  });
  const goal = Option.match(done.other, { onNone: () => "", onSome: goalLabel });
  return Match.value(change).pipe(
    Match.discriminatorsExhaustive("action")({
      suspend: () =>
        i18n._(msg`${{ named }} Goal 태스크를 보류했습니다. 풀 때까지 실행되지 않습니다.`),
      resume: ({ goalTask }) =>
        goalTask === undefined
          ? i18n._(msg`Goal을 다시 시작했습니다.`)
          : i18n._(
              msg`${{ named }} Goal 태스크의 보류를 풀었습니다. 지금 ${{ column }} 열에 있습니다.`,
            ),
      requeue: () => i18n._(msg`${{ named }} Goal 태스크를 다시 대기열에 넣었습니다.`),
      approve: () =>
        i18n._(msg`${{ named }} Goal 태스크를 승인했습니다. 보드가 차례대로 실행합니다.`),
      cancel: () =>
        done.requested
          ? i18n._(
              msg`${{ named }} Goal 태스크는 에이전트가 일하고 있어 취소 요청을 남겼습니다. 플래너가 처리합니다.`,
            )
          : i18n._(msg`${{ named }} Goal 태스크를 취소했습니다.`),
      move: () =>
        Option.match(done.now, {
          onNone: () => i18n._(msg`${{ named }} Goal 태스크를 옮겼습니다.`),
          onSome: ({ number }) =>
            i18n._(msg`${{ named }} Goal 태스크를 #${{ number }} 자리로 옮겼습니다.`),
        }),
      add: ({ title }) =>
        Option.match(done.now, {
          onNone: () => i18n._(msg`「${{ title }}」 Goal 태스크를 더했습니다.`),
          onSome: (goalTask) =>
            i18n._(msg`${{ added: goalTaskLabel(goalTask) }} Goal 태스크를 더했습니다.`),
        }),
      edit: () =>
        done.requested
          ? i18n._(
              msg`${{ named }} Goal 태스크는 에이전트가 일하고 있어 수정 요청을 남겼습니다. 플래너가 처리합니다.`,
            )
          : i18n._(msg`${{ named }} Goal 태스크를 고쳤습니다.`),
      transfer: () =>
        i18n._(msg`${{ named }} Goal 태스크를 ${{ goal }} 대화의 Plan 끝으로 옮겼습니다.`),
      close: () => i18n._(msg`Plan을 닫았습니다. 끝나지 않은 Goal 태스크는 막힘으로 남습니다.`),
      start: () =>
        i18n._(msg`Plan의 보드를 시작했습니다. Goal 태스크마다 에이전트가 따로 일합니다.`),
      restart: () => i18n._(msg`Goal 오케스트레이션을 다시 시작했습니다.`),
      pause: () =>
        i18n._(msg`Goal을 일시 중지했습니다. 실행 중이던 Goal 태스크는 끝까지 실행합니다.`),
      reverify: () => i18n._(msg`결과 없이 끝난 검증을 다시 합니다.`),
      retarget: () =>
        Option.match(Option.fromNullishOr(done.board.running?.targetBranch), {
          onNone: () => i18n._(msg`Goal 대상 브랜치를 바꿨습니다.`),
          onSome: (branch) =>
            i18n._(
              msg`Goal 대상 브랜치를 \`${{ branch }}\` 브랜치로 바꿨습니다. Goal 브랜치는 그 브랜치에서 다시 시작합니다.`,
            ),
        }),
      wait: () =>
        i18n._(
          msg`이 Goal은 이제 ${{ goal }} 대화의 Goal이 merge된 뒤에 Goal 태스크를 시작합니다.`,
        ),
      unwait: () => i18n._(msg`이 Goal은 더는 ${{ goal }} 대화의 Goal을 기다리지 않습니다.`),
      order: () =>
        Option.isNone(done.other)
          ? i18n._(msg`프로젝트의 Goal 실행 순서에서 이 Goal을 맨 뒤로 옮겼습니다.`)
          : i18n._(
              msg`프로젝트의 Goal 실행 순서에서 이 Goal을 ${{ goal }} 대화의 Goal 앞으로 옮겼습니다.`,
            ),
    }),
  );
};

/** What an answer did, in a sentence. */
const answeredText = (choice: string, done: DecisionAnswered) =>
  Option.match(done.goalTask, {
    onNone: () => i18n._(msg`Goal의 판단에 \`${{ choice }}\`라고 답했습니다.`),
    onSome: (goalTask) =>
      Option.match(done.now, {
        onNone: () =>
          i18n._(
            msg`${{ named: goalTaskLabel(goalTask) }} Goal 태스크의 판단에 \`${{ choice }}\`라고 답했습니다.`,
          ),
        onSome: (now) =>
          i18n._(
            msg`${{ named: goalTaskLabel(goalTask) }} Goal 태스크의 판단에 \`${{ choice }}\`라고 답했습니다. 지금 ${{ column: i18n._(columnTexts[now.status]) }} 열에 있습니다.`,
          ),
      }),
  });

/**
 * Why the board refused a change, in plain words, by the engine's refusal code. A code without words
 * of its own is named as it is.
 */
const refusalTexts = {
  plan_missing: msg`이 대화에는 아직 Plan이 없습니다.`,
  plan_closed: msg`끝난 Plan은 바꿀 수 없습니다.`,
  plan_version_conflict: msg`그사이 Plan이 바뀌었습니다. \`/board show\`로 보드를 다시 보고 시도해 주십시오.`,
  plan_not_listed: msg`이 대화의 Plan이 프로젝트의 열린 Plan에 없습니다. 끝났거나 닫힌 Plan, 보관한 대화에서는 할 수 없습니다.`,
  goal_task_missing: msg`그 Goal 태스크는 이제 보드에 없습니다.`,
  goal_task_finished: msg`완료된 Goal 태스크는 바꿀 수 없습니다.`,
  goal_task_status_changed: msg`그사이 Goal 태스크의 열이 바뀌었습니다. \`/board show\`로 다시 보십시오.`,
  goal_task_transition_invalid: msg`그 Goal 태스크는 지금 열에서 그렇게 옮길 수 없습니다.`,
  goal_task_not_waiting: msg`아직 시작하지 않은 Goal 태스크(백로그나 준비)만 보류할 수 있습니다.`,
  goal_task_suspended: msg`이미 보류한 Goal 태스크입니다.`,
  goal_task_not_suspended: msg`보류하지 않은 Goal 태스크입니다.`,
  goal_task_not_pending: msg`승인을 기다리는 Goal 태스크가 아닙니다.`,
  board_not_running: msg`보드가 실행 중일 때만 할 수 있습니다. Plan을 승인하면(\`/execute\`) 보드가 시작합니다.`,
  goal_task_running: msg`에이전트가 일하는 Goal 태스크에는 할 수 없습니다.`,
  goal_task_not_blocked: msg`막힌 Goal 태스크만 다시 대기열에 넣을 수 있습니다.`,
  goal_task_not_running: msg`에이전트가 일하는 Goal 태스크가 아닙니다.`,
  reorder_across_columns: msg`같은 열에 있는 Goal 태스크의 자리로만 옮길 수 있습니다.`,
  goal_task_waiting: msg`개발자 판단을 기다리는 Goal 태스크입니다. 판단에 답하면 옮겨집니다.`,
  goal_task_has_dependents: msg`다른 Goal 태스크가 이 Goal 태스크를 기다리고 있어 옮길 수 없습니다. 그 Goal 태스크의 \`/board depends\`를 먼저 고쳐 주십시오.`,
  transfer_target_invalid: msg`같은 프로젝트에서 Plan이 있는 다른 대화로만 옮길 수 있습니다.`,
  plan_dependencies_rejected: msg`Goal 태스크 사이의 순서(의존 관계)가 맞지 않게 됩니다.`,
  plan_expected_results_rejected: msg`Goal에 없는 기대 결과를 가리키는 Goal 태스크입니다.`,
  nothing_to_change: msg`바꿀 내용이 없습니다.`,
  session_not_found: msg`이 대화를 엔진에서 찾지 못했습니다.`,
  project_not_found: msg`이 대화의 프로젝트를 엔진에서 찾지 못했습니다.`,
  queue_item_changed: msg`그사이 Goal 태스크가 대기열에서 처리됐습니다. \`/board show\`로 다시 보십시오.`,
  worktree_in_use: msg`Goal 태스크의 작업 폴더를 다른 작업이 쓰고 있습니다. 잠시 뒤에 다시 시도해 주십시오.`,
  goal_missing: msg`이 대화에는 Goal이 없습니다.`,
  plan_not_executing: msg`승인한 Plan이 실행 중일 때만 보드를 시작할 수 있습니다. Plan은 \`/execute\`로 승인합니다.`,
  worktree_unavailable: msg`Goal 태스크의 작업 폴더를 만들 수 없어 보드를 시작하지 못했습니다.`,
  not_worktree: msg`Goal 태스크를 프로젝트 폴더에서 하나씩 실행하는 보드라서 바꿀 Goal 대상 브랜치가 없습니다.`,
  merge_started: msg`Goal 병합이 이미 시작돼 Goal 대상 브랜치를 바꿀 수 없습니다.`,
  detached_head: msg`프로젝트에 checkout한 브랜치가 없어 대상으로 삼을 수 없습니다.`,
  goal_has_work: msg`Goal 브랜치에 두 브랜치 어디에도 없는 작업이 있어 Goal 대상 브랜치를 바꿀 수 없습니다.`,
  goal_tasks_started: msg`Goal 태스크 브랜치가 이미 생겨 Goal 대상 브랜치를 바꿀 수 없습니다.`,
  self_dependency: msg`Goal은 자기 자신을 기다릴 수 없습니다.`,
  other_project: msg`다른 프로젝트의 Goal은 기다릴 수 없습니다.`,
  dependency_cycle: msg`Goal끼리 서로 기다리게 되어 그렇게 할 수 없습니다.`,
  request_missing: msg`판단 요청을 찾지 못했습니다.`,
  request_mismatch: msg`판단 요청을 찾지 못했습니다.`,
  request_closed: msg`이 판단 요청은 닫혔습니다. Goal 태스크가 멈췄거나 실행이 취소됐습니다.`,
  goal_superseded: msg`Goal이 바뀌어 이 판단 요청은 더 쓰이지 않습니다.`,
  answer_invalid: msg`이 판단에는 그 답을 할 수 없습니다.`,
  answer_conflict: msg`이미 다른 답이 기록됐습니다. \`/board show\`로 다시 보십시오.`,
  facts_changed: msg`답을 고르는 사이 상황이 바뀌었습니다. \`/board show\`로 바뀐 내용을 보고 다시 답해 주십시오.`,
} satisfies Record<string, MessageDescriptor>;
const hasRefusalText = (reason: string): reason is keyof typeof refusalTexts =>
  Object.hasOwn(refusalTexts, reason);

const refusalText = ({ reason, goalTask, conversation, decision, choices }: BoardChangeRefused) =>
  Match.value(reason).pipe(
    Match.when("goal_task_not_found", () =>
      i18n._(
        msg`\`${{ goalTask: goalTask ?? "" }}\` Goal 태스크가 보드에 없습니다. \`/board show\`로 번호를 확인해 주십시오.`,
      ),
    ),
    Match.when("conversation_not_found", () =>
      i18n._(
        msg`\`${{ conversation: conversation ?? "" }}\`에 맞는 다른 대화의 Goal이 없습니다. \`/board goals\`로 대화 id를 확인해 주십시오.`,
      ),
    ),
    Match.when("decision_not_found", () =>
      i18n._(
        msg`\`${{ decision: decision ?? "" }}\`에 열린 판단이 없습니다. \`/board show\`로 판단을 기다리는 것을 확인해 주십시오.`,
      ),
    ),
    Match.when("choice_invalid", () =>
      i18n._(
        msg`이 판단에 고를 수 있는 답이 아닙니다. 고를 수 있는 답: ${{ choices: (choices ?? []).map((choice) => `\`${choice}\``).join(", ") }}`,
      ),
    ),
    Match.orElse((code) =>
      hasRefusalText(code)
        ? i18n._(refusalTexts[code])
        : i18n._(msg`요청이 거절됐습니다: ${{ code }}`),
    ),
  );

/**
 * Answers a `/board` line of the conversation: its help, its board or one Goal task as text, the
 * project's open Plans, or the change or answer it asks for and how the board took it. A refused
 * change answers why; only an engine that cannot answer fails.
 */
export const answerBoardCommand = Effect.fn("AcpAgent.answerBoardCommand")(function* (request: {
  readonly api: GoalBoardApi;
  readonly sessionId: string;
  readonly argument: string;
}) {
  const board = goalBoard(request.api);
  /** A refusal is the command's answer, in words. */
  const said = <R>(effect: Effect.Effect<string, EngineRequestFailed | BoardChangeRefused, R>) =>
    Effect.catchTag(effect, "BoardChangeRefused", (refused) =>
      Effect.succeed(refusalText(refused)),
    );
  return yield* BoardCommand.$match(boardCommandOf(request.argument), {
    Help: ({ notice }) => Effect.succeed(helpText(notice)),
    Show: ({ goalTask }) =>
      Effect.map(board.read(request.sessionId), (shown) =>
        Option.match(goalTask, {
          onNone: () => boardText(shown),
          onSome: (name) =>
            Option.match(goalTaskNamed(shown, name), {
              onNone: () =>
                refusalText(
                  BoardChangeRefused.make({ reason: "goal_task_not_found", goalTask: name }),
                ),
              onSome: (found) => goalTaskText(shown, found),
            }),
        }),
      ),
    Goals: () =>
      Effect.map(
        Effect.all([board.goals(request.sessionId), board.read(request.sessionId)], {
          concurrency: 2,
        }),
        ([project, shown]) => goalsText(project, shown, request.sessionId),
      ).pipe(said),
    Change: ({ change }) =>
      board.change(request.sessionId, change).pipe(
        Effect.map((done) => changedText(change, done)),
        said,
      ),
    Answer: ({ reply }) =>
      board.answer(request.sessionId, reply).pipe(
        Effect.map((done) => answeredText(reply.choice.trim(), done)),
        said,
      ),
  });
});
