import type { PermissionOption, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { msg } from "@lingui/core/runtime-macro";
import { Effect, HashSet, Match, Option, Ref, Semaphore } from "effect";
import { i18n } from "../i18n.ts";
import { ListedRequester } from "./app-api.ts";

/** A call the editor is asked about. `reason` is why the permission review wants the user to decide. */
export interface AskedCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly argumentsJson: string;
  readonly requester?: ListedRequester;
  readonly reason?: string;
}

/** An external agent's call carries a title for its name, no engine tool a grant could cover. */
const namesEngineTool = (call: AskedCall) =>
  !Option.exists(Option.fromNullishOr(call.requester), ListedRequester.guards.external_agent);

/**
 * Conversation-scoped tool permission decisions in the ACP bridge: remembers `allow_always`
 * grants per engine tool for the rest of the conversation, serializes concurrent prompts so
 * queued calls see a fresh grant, and clears grants when the conversation's permission mode changes.
 */
export interface ConversationToolApprovals {
  readonly decide: <E>(
    call: AskedCall,
    promptEditor: (
      options: ReadonlyArray<PermissionOption>,
    ) => Effect.Effect<RequestPermissionResponse["outcome"], E>,
  ) => Effect.Effect<boolean, E>;
  readonly reset: Effect.Effect<void>;
}

const allowOnceOption = (): PermissionOption => ({
  optionId: "allow",
  name: i18n._(
    msg({
      message: "이번 한 번 허용",
      comment: "Choice of a permission request in the editor: allow this one tool call",
    }),
  ),
  kind: "allow_once",
});

const allowForConversationOption = (): PermissionOption => ({
  optionId: "always",
  name: i18n._(
    msg({
      message: "이 대화에서 항상 허용",
      comment:
        "Choice of a permission request in the editor: allow this tool for the rest of the conversation",
    }),
  ),
  kind: "allow_always",
});

const rejectOnceOption = (): PermissionOption => ({
  optionId: "reject",
  name: i18n._(
    msg({
      message: "거부",
      comment: "Choice of a permission request in the editor: reject this tool call",
    }),
  ),
  kind: "reject_once",
});

const permissionOptions = (call: AskedCall): PermissionOption[] => [
  allowOnceOption(),
  ...(namesEngineTool(call) ? [allowForConversationOption()] : []),
  rejectOnceOption(),
];

const applyPermissionOutcome = (
  allowedTools: Ref.Ref<HashSet.HashSet<string>>,
  toolName: string,
  outcome: RequestPermissionResponse["outcome"],
) =>
  Match.value(outcome).pipe(
    Match.when({ outcome: "selected", optionId: "allow" }, () => Effect.succeed(true)),
    Match.when({ outcome: "selected", optionId: "always" }, () =>
      Ref.update(allowedTools, HashSet.add(toolName)).pipe(Effect.as(true)),
    ),
    Match.orElse(() => Effect.succeed(false)),
  );

export const createConversationToolApprovals: Effect.Effect<ConversationToolApprovals> = Effect.gen(
  function* () {
    const allowedTools = yield* Ref.make(HashSet.empty<string>());
    const approvalPrompt = yield* Semaphore.make(1);
    return {
      decide: (call, promptEditor) =>
        approvalPrompt.withPermits(1)(
          Effect.gen(function* () {
            if (namesEngineTool(call) && HashSet.has(yield* Ref.get(allowedTools), call.toolName))
              return true;
            const outcome = yield* promptEditor(permissionOptions(call));
            return yield* applyPermissionOutcome(allowedTools, call.toolName, outcome);
          }),
        ),
      reset: Ref.set(allowedTools, HashSet.empty()),
    };
  },
);
