import { isTruthy } from "../../truthy.ts";
import { useState } from "react";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon } from "lucide-react";
import type { Types } from "effect";
import type { BoardAuthor, CardDraft, CardRisk, CardStatus, PlanStep } from "memory-agent";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../../components/ui/field";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Textarea } from "../../components/ui/textarea";
import { isApiError, type ApiErrorCode, type BoardEdit } from "../api";
import { useBoardQuery, useDecisionsQuery, useKanbanQuery } from "../queries/session";
import { DecisionPrompt } from "./decision-prompt";
import { useEditBoardMutation, useKanbanMutation } from "../queries/mutations/session";
import { koreanLocalTime } from "../shared/local-time";

export const cardStatusLabels: Readonly<Record<CardStatus, string>> = {
  backlog: "백로그",
  ready: "준비",
  in_progress: "진행 중",
  verify: "검증",
  human_decision: "판단 필요",
  done: "완료",
  blocked: "막힘",
};

const columns: readonly CardStatus[] = [
  "backlog",
  "ready",
  "in_progress",
  "verify",
  "human_decision",
  "done",
  "blocked",
];

const riskLabels: Readonly<Record<CardRisk, string>> = {
  low: "위험 낮음",
  medium: "위험 보통",
  high: "위험 높음",
};

const riskItems = [
  { value: "none", label: "지정 안 함" },
  { value: "low", label: riskLabels.low },
  { value: "medium", label: riskLabels.medium },
  { value: "high", label: riskLabels.high },
] as const;

export function authorLabel(author: BoardAuthor | null): string {
  if (author === null) return "기록 없음";
  switch (author._tag) {
    case "User":
      return "사용자";
    case "Orchestrator":
      return "오케스트레이터";
  }
}

const errorText = (code: ApiErrorCode) => {
  switch (code) {
    case "plan_version_conflict":
      return "그사이 계획이 바뀌었어요. 최신 보드를 다시 확인해 주세요.";
    case "plan_dependencies_rejected":
      return "의존 관계가 올바르지 않아요. 없는 카드나 순환 의존을 확인해 주세요.";
    case "card_finished":
      return "완료된 카드는 수정하거나 취소할 수 없어요.";
    case "card_missing":
      return "카드를 찾을 수 없어요.";
    case "plan_closed":
      return "완료된 계획은 바꿀 수 없어요.";
    case "session_in_use":
      return "다른 창에서 이 대화를 쓰고 있어요.";
    case "plan_not_executing":
      return "실행 중인 계획만 칸반으로 돌릴 수 있어요.";
    case "worktree_unavailable":
      return "카드 작업 폴더를 만들 수 없어요.";
    default:
      return "보드를 바꾸지 못했어요.";
  }
};
const editErrorText = (error: Error) =>
  isApiError(error) ? errorText(error.code) : "보드를 바꾸지 못했어요.";

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
const ids = (text: string) =>
  text
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

/** The editor's text fields; contract fields left empty are cleared. */
interface CardForm {
  readonly title: string;
  readonly description: string;
  readonly dependsOn: string;
  readonly acceptanceCriteria: string;
  readonly outcome: string;
  readonly boundaries: string;
  readonly risk: CardRisk | "none";
  readonly requiredEvidence: string;
  readonly humanDecision: string;
}

const formOf = (card: PlanStep | null): CardForm => ({
  title: card?.title ?? "",
  description: card?.description ?? "",
  dependsOn: card?.dependsOn.join(", ") ?? "",
  acceptanceCriteria: card?.acceptanceCriteria.join("\n") ?? "",
  outcome: card?.outcome ?? "",
  boundaries: card?.boundaries?.join("\n") ?? "",
  risk: card?.risk ?? "none",
  requiredEvidence: card?.requiredEvidence?.join("\n") ?? "",
  humanDecision: card?.humanDecision ?? "",
});

const blankToNull = (text: string) => (text.trim().length === 0 ? null : text.trim());
const listOrNull = (text: string) => {
  const items = lines(text);
  return items.length === 0 ? null : items;
};

type Editing = { readonly _tag: "New" } | { readonly _tag: "Edit"; readonly card: PlanStep };

/** Kanban view of the Plan: cards by status, who changed them and changes waiting to apply. */
export function WorkflowBoard({
  projectId,
  sessionId,
  holder,
  disabled,
  focusCardId = null,
}: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly holder: string;
  readonly disabled: boolean;
  /** A card the page was opened for, from the inbox; it is marked and scrolled to. */
  readonly focusCardId?: string | null;
}) {
  const board = useBoardQuery(projectId, sessionId);
  const decisions = useDecisionsQuery(projectId, sessionId).data ?? [];
  const edit = useEditBoardMutation(projectId, sessionId, holder);
  const kanban = useKanbanQuery(projectId, sessionId);
  const kanbanAction = useKanbanMutation(projectId, sessionId, holder);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);

  const view = board.data;
  if (!isTruthy(view)) return <p className="text-muted-foreground">보드를 불러오는 중이에요.</p>;
  const plan = view.plan;
  if (plan === null) return <p className="text-muted-foreground">아직 계획이 없어요.</p>;
  const closed = plan.status === "completed";
  const cards = view.cards.map(({ card }) => card);
  const titleOf = (cardId: string) => cards.find((card) => card.id === cardId)?.title ?? cardId;
  const loop = kanban.data?.active === true ? kanban.data : null;
  const loopCard = (cardId: string) => loop?.cards.find((card) => card.cardId === cardId);
  const runKanban = (action: Parameters<typeof kanbanAction.mutate>[0]) => {
    setMoveError(null);
    kanbanAction.mutate(action, { onError: (error) => setMoveError(editErrorText(error)) });
  };

  const move = (cardId: string, index: number) => {
    setMoveError(null);
    edit.mutate(
      { _tag: "MoveCard", planVersion: plan.version, cardId, index },
      { onError: (error) => setMoveError(editErrorText(error)) },
    );
  };

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">Plan v{plan.version}</span>
        {loop !== null ? (
          <Badge variant="secondary">칸반 실행 중</Badge>
        ) : (
          plan.status === "executing" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || kanbanAction.isPending}
              onClick={() => runKanban({ _tag: "Start" })}
            >
              칸반으로 실행
            </Button>
          )
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-auto"
          disabled={disabled || closed}
          onClick={() => setEditing({ _tag: "New" })}
        >
          <PlusIcon />
          카드 추가
        </Button>
      </div>
      {moveError !== null && (
        <p className="text-destructive" role="alert">
          {moveError}
        </p>
      )}
      {view.pendingChanges.length > 0 && (
        <div className="space-y-1 rounded-md border border-dashed px-3 py-2" role="status">
          <p className="font-medium">오케스트레이터 확인을 기다리는 변경</p>
          <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
            {view.pendingChanges.map((request) => (
              <li key={request.id}>
                {titleOf(request.cardId)} · {request.change._tag === "Edit" ? "수정" : "취소"} 요청
                · {koreanLocalTime(request.createdAt)}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex w-0 min-w-full gap-3 overflow-x-auto pb-2">
        {columns.map((status) => {
          const column = view.cards.filter(({ card }) => card.status === status);
          return (
            <section
              key={status}
              aria-label={cardStatusLabels[status]}
              className="flex w-56 shrink-0 flex-col gap-2 rounded-md bg-muted/40 p-2"
            >
              <h4 className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
                {cardStatusLabels[status]}
                <span>{column.length}</span>
              </h4>
              {column.map(({ card, lastChange }) => {
                const index = cards.findIndex((candidate) => candidate.id === card.id);
                const waiting = view.pendingChanges.some((request) => request.cardId === card.id);
                const focused = card.id === focusCardId;
                return (
                  <Card
                    key={card.id}
                    size="sm"
                    variant={focused ? "warning" : "default"}
                    ref={(element) => {
                      if (focused) element?.scrollIntoView({ block: "nearest", inline: "nearest" });
                    }}
                  >
                    <CardHeader>
                      <CardTitle>{card.title}</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="space-y-1.5 text-muted-foreground">
                        <div className="flex flex-wrap gap-1">
                          <Badge variant="secondary">{card.id}</Badge>
                          {isTruthy(card.risk) && (
                            <Badge variant="outline">{riskLabels[card.risk]}</Badge>
                          )}
                          {waiting && <Badge variant="outline">변경 요청 대기</Badge>}
                        </div>
                        {card.dependsOn.length > 0 && <p>의존: {card.dependsOn.join(", ")}</p>}
                        {isTruthy(loopCard(card.id)?.reason) && (
                          <p>사유: {loopCard(card.id)?.reason}</p>
                        )}
                        {isTruthy(card.outcome) && <p>결과: {card.outcome}</p>}
                        {decisions
                          .filter((request) => request.cardId === card.id)
                          .map((request) => (
                            <DecisionPrompt
                              key={request.requestId}
                              projectId={projectId}
                              holder={holder}
                              request={request}
                              disabled={disabled}
                            />
                          ))}
                        <p>
                          마지막 변경:{" "}
                          {lastChange === null
                            ? "기록 없음"
                            : `${authorLabel(lastChange.author)} · ${koreanLocalTime(lastChange.at)}`}
                        </p>
                        <div className="flex justify-end gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="mr-auto"
                            disabled={disabled || closed || card.status === "done"}
                            onClick={() => setEditing({ _tag: "Edit", card })}
                          >
                            편집
                          </Button>
                          {loopCard(card.id)?.requeueable === true && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={disabled || kanbanAction.isPending}
                              onClick={() => runKanban({ _tag: "Requeue", cardId: card.id })}
                            >
                              다시 대기열에
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`${card.title} 앞으로`}
                            disabled={disabled || closed || index <= 0 || edit.isPending}
                            onClick={() => move(card.id, index - 1)}
                          >
                            <ChevronUpIcon />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`${card.title} 뒤로`}
                            disabled={
                              disabled || closed || index >= cards.length - 1 || edit.isPending
                            }
                            onClick={() => move(card.id, index + 1)}
                          >
                            <ChevronDownIcon />
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </section>
          );
        })}
      </div>
      {view.history.length > 0 && (
        <div className="space-y-1">
          <p className="font-medium">보드 변경 이력</p>
          <ol className="space-y-0.5 text-xs text-muted-foreground">
            {view.history.map((revision) => (
              <li key={revision.revisionId}>
                <Badge variant={revision.author === null ? "outline" : "secondary"}>
                  {authorLabel(revision.author)}
                </Badge>{" "}
                {koreanLocalTime(revision.at)} · {revision.detail || revision.cardIds.join(", ")}
              </li>
            ))}
          </ol>
        </div>
      )}
      {editing !== null && (
        <CardEditor
          key={editing._tag === "Edit" ? editing.card.id : "new"}
          editing={editing}
          planVersion={plan.version}
          cardCount={cards.length}
          pending={edit.isPending}
          onClose={() => setEditing(null)}
          onSubmit={(change) =>
            edit.mutateAsync(change).then(
              () => {
                setEditing(null);
                return null;
              },
              (error: Error) => editErrorText(error),
            )
          }
        />
      )}
    </div>
  );
}

function CardEditor({
  editing,
  planVersion,
  cardCount,
  pending,
  onClose,
  onSubmit,
}: {
  readonly editing: Editing;
  readonly planVersion: number;
  readonly cardCount: number;
  readonly pending: boolean;
  readonly onClose: () => void;
  /** Resolves with an error message, or null once the change was accepted. */
  readonly onSubmit: (edit: BoardEdit) => Promise<string | null>;
}) {
  const [form, setForm] = useState<CardForm>(() =>
    formOf(editing._tag === "Edit" ? editing.card : null),
  );
  const [error, setError] = useState<string | null>(null);
  const set = (key: keyof CardForm) => (value: string) => setForm({ ...form, [key]: value });
  const executing = editing._tag === "Edit" && editing.card.status === "in_progress";

  const submit = (change: BoardEdit) => void onSubmit(change).then((message) => setError(message));
  const save = () => {
    switch (editing._tag) {
      case "New":
        return submit({
          _tag: "AddCard",
          planVersion,
          index: cardCount,
          card: {
            title: form.title.trim(),
            description: form.description,
            dependsOn: ids(form.dependsOn),
            acceptanceCriteria: lines(form.acceptanceCriteria),
            ...contractFields(form),
          },
        });
      case "Edit":
        return submit({
          _tag: "EditCard",
          planVersion,
          cardId: editing.card.id,
          patch: {
            title: form.title.trim(),
            description: form.description,
            dependsOn: ids(form.dependsOn),
            acceptanceCriteria: lines(form.acceptanceCriteria),
            outcome: blankToNull(form.outcome),
            boundaries: listOrNull(form.boundaries),
            risk: form.risk === "none" ? null : form.risk,
            requiredEvidence: listOrNull(form.requiredEvidence),
            humanDecision: blankToNull(form.humanDecision),
          },
        });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {editing._tag === "Edit" ? `카드 수정 · ${editing.card.id}` : "카드 추가"}
          </DialogTitle>
          <DialogDescription>
            {executing
              ? "진행 중인 카드라 바로 바뀌지 않아요. 변경 요청으로 저장되고 오케스트레이터가 반영할지 정해요."
              : "저장하면 보드에 바로 반영되고 작성자가 사용자로 남아요."}
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="card-title">제목</FieldLabel>
            <Input
              id="card-title"
              value={form.title}
              onChange={(event) => set("title")(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="card-description">설명</FieldLabel>
            <Textarea
              id="card-description"
              value={form.description}
              onChange={(event) => set("description")(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="card-depends">의존 카드</FieldLabel>
            <Input
              id="card-depends"
              value={form.dependsOn}
              onChange={(event) => set("dependsOn")(event.target.value)}
            />
            <FieldDescription>카드 id를 쉼표로 구분해요.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="card-criteria">완료 조건</FieldLabel>
            <Textarea
              id="card-criteria"
              value={form.acceptanceCriteria}
              onChange={(event) => set("acceptanceCriteria")(event.target.value)}
            />
            <FieldDescription>한 줄에 하나씩 적어요.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="card-outcome">결과</FieldLabel>
            <Input
              id="card-outcome"
              value={form.outcome}
              onChange={(event) => set("outcome")(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="card-boundaries">경계</FieldLabel>
            <Textarea
              id="card-boundaries"
              value={form.boundaries}
              onChange={(event) => set("boundaries")(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="card-risk">위험</FieldLabel>
            <Select
              value={form.risk}
              items={riskItems}
              onValueChange={(value) => {
                const item = riskItems.find((option) => option.value === value);
                if (isTruthy(item)) setForm({ ...form, risk: item.value });
              }}
            >
              <SelectTrigger id="card-risk" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {riskItems.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel htmlFor="card-evidence">필요한 근거</FieldLabel>
            <Textarea
              id="card-evidence"
              value={form.requiredEvidence}
              onChange={(event) => set("requiredEvidence")(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="card-decision">사람 판단</FieldLabel>
            <Input
              id="card-decision"
              value={form.humanDecision}
              onChange={(event) => set("humanDecision")(event.target.value)}
            />
          </Field>
        </FieldGroup>
        {error !== null && (
          <p className="text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          {editing._tag === "Edit" && (
            <Button
              type="button"
              variant="destructive"
              className="sm:mr-auto"
              disabled={pending}
              onClick={() => submit({ _tag: "CancelCard", planVersion, cardId: editing.card.id })}
            >
              카드 취소
            </Button>
          )}
          <Button type="button" variant="outline" onClick={onClose}>
            닫기
          </Button>
          <Button type="button" disabled={pending || form.title.trim().length === 0} onClick={save}>
            {executing ? "변경 요청" : "저장"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Contract fields a new card carries; empty ones are left out. */
function contractFields(form: CardForm) {
  const contract: Types.Mutable<Partial<Pick<CardDraft, ContractKey>>> = {};
  const outcome = blankToNull(form.outcome);
  if (outcome !== null) contract.outcome = outcome;
  const boundaries = listOrNull(form.boundaries);
  if (boundaries !== null) contract.boundaries = boundaries;
  if (form.risk !== "none") contract.risk = form.risk;
  const requiredEvidence = listOrNull(form.requiredEvidence);
  if (requiredEvidence !== null) contract.requiredEvidence = requiredEvidence;
  const humanDecision = blankToNull(form.humanDecision);
  if (humanDecision !== null) contract.humanDecision = humanDecision;
  return contract;
}

type ContractKey = "outcome" | "boundaries" | "risk" | "requiredEvidence" | "humanDecision";
