import type { PermissionOption, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { msg } from "@lingui/core/runtime-macro";
import { Effect, HashSet, Match, Option, Ref, Semaphore } from "effect";
import { ApprovalRequester } from "../approvals/relayed-state.ts";
import { i18n } from "../i18n.ts";

/** A call the editor is asked about. `reason` is why the permission review wants the user to decide. */
export interface AskedCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly argumentsJson: string;
  readonly requester?: ApprovalRequester;
  readonly reason?: string;
}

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

const isExternalAgentRequest = (call: AskedCall) =>
  Option.exists(Option.fromNullishOr(call.requester), ApprovalRequester.guards.external_agent);

/**
 * The engine tool name an `allow_always` answer remembers for this conversation. An external
 * agent's request carries only a display title (`"external tool"`), not an engine tool id.
 */
const rememberedToolName = (call: AskedCall): Option.Option<string> =>
  Option.liftPredicate(call.toolName, () => !isExternalAgentRequest(call));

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

const permissionOptionsFor = (rememberedTool: Option.Option<string>): PermissionOption[] => [
  allowOnceOption(),
  ...Option.toArray(Option.as(rememberedTool, allowForConversationOption())),
  rejectOnceOption(),
];

const applyPermissionOutcome = (
  allowedTools: Ref.Ref<HashSet.HashSet<string>>,
  rememberedTool: Option.Option<string>,
  outcome: RequestPermissionResponse["outcome"],
) =>
  Match.value(outcome).pipe(
    Match.when({ outcome: "selected", optionId: "allow" }, () => Effect.succeed(true)),
    Match.when({ outcome: "selected", optionId: "always" }, () =>
      Option.match(rememberedTool, {
        onNone: () => Effect.succeed(false),
        onSome: (toolName) => Ref.update(allowedTools, HashSet.add(toolName)).pipe(Effect.as(true)),
      }),
    ),
    Match.orElse(() => Effect.succeed(false)),
  );

const alreadyAllowedTool = (
  allowedTools: HashSet.HashSet<string>,
  rememberedTool: Option.Option<string>,
) => Option.filter(rememberedTool, (toolName) => HashSet.has(allowedTools, toolName));

export const createConversationToolApprovals: Effect.Effect<ConversationToolApprovals> = Effect.gen(
  function* () {
    const allowedTools = yield* Ref.make(HashSet.empty<string>());
    const approvalPrompt = yield* Semaphore.make(1);
    return {
      decide: (call, promptEditor) => {
        const rememberedTool = rememberedToolName(call);
        return approvalPrompt.withPermits(1)(
          Ref.get(allowedTools).pipe(
            Effect.flatMap((granted) =>
              Option.match(alreadyAllowedTool(granted, rememberedTool), {
                onSome: () => Effect.succeed(true),
                onNone: () =>
                  promptEditor(permissionOptionsFor(rememberedTool)).pipe(
                    Effect.flatMap((outcome) =>
                      applyPermissionOutcome(allowedTools, rememberedTool, outcome),
                    ),
                  ),
              }),
            ),
          ),
        );
      },
      reset: Ref.set(allowedTools, HashSet.empty()),
    };
  },
);
