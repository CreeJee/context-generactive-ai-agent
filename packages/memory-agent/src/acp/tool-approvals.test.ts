import type { PermissionOption, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { describe, expect } from "vite-plus/test";
import { ApprovalRequester } from "../approvals/relayed-state.ts";
import { optionalProperty } from "../optional-property.ts";
import { createConversationToolApprovals, type AskedCall } from "./tool-approvals.ts";

const toolCall = (
  toolName: string,
  toolCallId: string,
  requester?: ApprovalRequester,
): AskedCall => ({
  toolCallId,
  toolName,
  argumentsJson: "{}",
  ...optionalProperty("requester", requester),
});

describe("ConversationToolApprovals", () => {
  it.effect("allow approves once and prompts again on the next call of the same tool", () =>
    Effect.gen(function* () {
      const approvals = yield* createConversationToolApprovals;
      let promptCount = 0;
      const askOnce = () => {
        promptCount += 1;
        return Effect.succeed({
          outcome: "selected",
          optionId: "allow",
        } satisfies RequestPermissionResponse["outcome"]);
      };

      expect(yield* approvals.decide(toolCall("write_file", "call-1"), askOnce)).toBe(true);
      expect(yield* approvals.decide(toolCall("write_file", "call-2"), askOnce)).toBe(true);
      expect(promptCount).toBe(2);
    }),
  );

  it.effect(
    "always remembers the tool for the conversation and auto-approves concurrent queued calls",
    () =>
      Effect.gen(function* () {
        const approvals = yield* createConversationToolApprovals;
        const offeredOptions: Array<ReadonlyArray<PermissionOption>> = [];
        const firstPromptOpened = yield* Deferred.make<void>();
        const firstPromptAnswer = yield* Deferred.make<RequestPermissionResponse["outcome"]>();

        const firstCall = yield* Effect.forkChild(
          approvals.decide(toolCall("write_file", "call-1"), (options) => {
            offeredOptions.push(options);
            return Deferred.succeed(firstPromptOpened, undefined).pipe(
              Effect.andThen(Deferred.await(firstPromptAnswer)),
            );
          }),
        );
        yield* Deferred.await(firstPromptOpened);

        const queuedCall = yield* Effect.forkChild(
          approvals.decide(toolCall("write_file", "call-2"), (options) => {
            offeredOptions.push(options);
            return Effect.succeed({
              outcome: "selected",
              optionId: "reject",
            } satisfies RequestPermissionResponse["outcome"]);
          }),
        );

        yield* Deferred.succeed(firstPromptAnswer, {
          outcome: "selected",
          optionId: "always",
        });

        expect(yield* Fiber.join(firstCall)).toBe(true);
        expect(yield* Fiber.join(queuedCall)).toBe(true);
        expect(offeredOptions).toHaveLength(1);
        expect(offeredOptions[0]?.map((option) => option.kind)).toEqual([
          "allow_once",
          "allow_always",
          "reject_once",
        ]);
      }),
  );

  it.effect(
    "external_agent requests offer only allow_once and reject_once and never remember the tool",
    () =>
      Effect.gen(function* () {
        const approvals = yield* createConversationToolApprovals;
        const offeredOptions: Array<ReadonlyArray<PermissionOption>> = [];
        const externalCall = (toolCallId: string) =>
          toolCall(
            "external tool",
            toolCallId,
            ApprovalRequester.cases.external_agent.make({ agent: "codex" }),
          );

        expect(
          yield* approvals.decide(externalCall("ext-1"), (options) => {
            offeredOptions.push(options);
            return Effect.succeed({
              outcome: "selected",
              optionId: "always",
            } satisfies RequestPermissionResponse["outcome"]);
          }),
        ).toBe(false);

        expect(
          yield* approvals.decide(externalCall("ext-2"), (options) => {
            offeredOptions.push(options);
            return Effect.succeed({
              outcome: "selected",
              optionId: "allow",
            } satisfies RequestPermissionResponse["outcome"]);
          }),
        ).toBe(true);

        expect(offeredOptions).toHaveLength(2);
        expect(offeredOptions[0]?.map((option) => option.kind)).toEqual([
          "allow_once",
          "reject_once",
        ]);
      }),
  );

  it.effect("reset clears remembered tools so the next call prompts again", () =>
    Effect.gen(function* () {
      const approvals = yield* createConversationToolApprovals;
      let promptCount = 0;
      const grantAlways = () => {
        promptCount += 1;
        return Effect.succeed({
          outcome: "selected",
          optionId: "always",
        } satisfies RequestPermissionResponse["outcome"]);
      };

      expect(yield* approvals.decide(toolCall("write_file", "call-1"), grantAlways)).toBe(true);
      expect(yield* approvals.decide(toolCall("write_file", "call-2"), grantAlways)).toBe(true);
      expect(promptCount).toBe(1);

      yield* approvals.reset;
      expect(yield* approvals.decide(toolCall("write_file", "call-3"), grantAlways)).toBe(true);
      expect(promptCount).toBe(2);
    }),
  );
});
