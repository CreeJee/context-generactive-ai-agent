import { describe, expect, it } from "vite-plus/test";
import type { StoredMessage } from "../chat-store/schema.ts";
import { boardRunId } from "../goal-board/board-run.ts";
import { RunEnd } from "../run-loop/store.ts";
import type { DelegationStatusNotice } from "../agent-delegations/status.ts";
import { endedDelegations, heardBy, telling, toldIds, toldIn } from "./model-notice.ts";

const notice = (
  delegationId: string,
  parentRunId: string,
  kind: DelegationStatusNotice["kind"] = "completed",
): DelegationStatusNotice => ({
  _tag: "DelegationStatus",
  id: `n-${delegationId}`,
  delegationId,
  parentRunId,
  kind,
  summary: "Subagent completed",
  detail: {},
});

describe("endedDelegations", () => {
  it("counts the tasks the chat started, not the board's Goal task attempts and checks", () => {
    expect(
      endedDelegations({
        delegations: [
          notice("t1", "chat-run"),
          notice("t2", "chat-run", "failed"),
          notice("t3", "chat-run", "resumed"),
          notice("c1", boardRunId("goal-1", "p1", 1)),
          notice("c2", boardRunId("goal-1", "p1", "verify", "x")),
          notice("c3", boardRunId("goal-1", "p1", 2), "failed"),
        ],
        background: [
          {
            _tag: "BackgroundEnd",
            taskId: "b1",
            parentRunId: "chat-run",
            kind: "shell",
            title: "ls",
            status: "completed",
          },
          {
            _tag: "BackgroundEnd",
            taskId: "b2",
            parentRunId: boardRunId("goal-1", "p1", 1),
            kind: "shell",
            title: "ls",
            status: "failed",
          },
        ],
      }),
    ).toEqual({ background: 1, subagent: 2 });
  });
});

describe("toldIds", () => {
  it("lists the status changes and the background ends", () => {
    expect(
      toldIds({
        delegations: [notice("t-1", "run-1")],
        background: [
          {
            _tag: "BackgroundEnd",
            taskId: "b-1",
            parentRunId: "run-1",
            kind: "shell",
            title: "ls",
            status: "completed",
          },
        ],
      }),
    ).toEqual(["n-t-1", "b-1"]);
  });
});

/** The ids of a set, in order. */
const sorted = (ids: Iterable<string>) => Array.from(ids).toSorted();

/** A conversation whose last message tells two notices, with no answer after it. */
const told: ReadonlyArray<StoredMessage> = [
  { role: "user", content: "a" },
  telling(["n-1", "n-2"])({ role: "user", content: "<model_notice>…" }),
];

describe("toldIn", () => {
  it("reads the ids the conversation's messages tell", () => {
    const said = toldIn(told);
    expect(sorted(said.told)).toEqual(["n-1", "n-2"]);
    expect(sorted(said.answered)).toEqual([]);
  });

  it("counts a notice answered once an answer comes after its message", () => {
    const said = toldIn([...told, { role: "assistant", content: "ok" }]);
    expect(sorted(said.answered)).toEqual(["n-1", "n-2"]);
  });

  it("does not count a failed answer", () => {
    const said = toldIn([...told, { role: "assistant", content: "half", stopReason: "error" }]);
    expect(sorted(said.answered)).toEqual([]);
    expect(sorted(said.told)).toEqual(["n-1", "n-2"]);
  });

  it("a message that tells none carries no list", () => {
    expect(telling([])({ role: "user", content: "x" })).toEqual({ role: "user", content: "x" });
  });
});

describe("heardBy", () => {
  it("a run that finished delivered everything its conversation tells", () => {
    expect(sorted(heardBy(RunEnd.Completed(), told))).toEqual(["n-1", "n-2"]);
    expect(sorted(heardBy(RunEnd.Interrupted(), told))).toEqual(["n-1", "n-2"]);
  });

  it("a run that did not finish delivered only what the model answered", () => {
    expect(sorted(heardBy(RunEnd.Aborted(), told))).toEqual([]);
    expect(
      sorted(heardBy(RunEnd.Aborted(), [...told, { role: "assistant", content: "ok" }])),
    ).toEqual(["n-1", "n-2"]);
  });
});
