import { describe, expect, it } from "vite-plus/test";
import { healthyLoop, LoopHealth } from "../runtime/loop-health.ts";
import { BoardAuthor } from "../workflow/card.ts";
import { type AllHeldCard, type AllHeldInput, boardAllHeld } from "./all-held.ts";

const hold = { by: BoardAuthor.cases.User.make({}), at: "2026-12-18T00:00:00Z" };
const approval = { requestedBy: BoardAuthor.cases.User.make({}), at: "2026-12-18T00:00:00Z" };

const card = (id: string, extra: Partial<AllHeldCard> = {}): AllHeldCard => ({
  id,
  status: "ready",
  dependsOn: [],
  notBefore: null,
  ...extra,
});

const board = (extra: Partial<AllHeldInput> = {}): AllHeldInput => ({
  active: true,
  goalPaused: false,
  orchestration: healthyLoop,
  goalChange: null,
  openDecisions: 0,
  cards: [card("a", { hold }), card("d", { status: "done" })],
  ...extra,
});

describe("boardAllHeld", () => {
  it("is true for a held card and for an unheld card behind a held unfinished one", () => {
    expect(boardAllHeld(board())).toBe(true);
    expect(
      boardAllHeld(
        board({
          cards: [
            card("a", { hold }),
            card("b", { status: "backlog", dependsOn: ["a"] }),
            card("c", { status: "backlog", dependsOn: ["b"] }),
          ],
        }),
      ),
    ).toBe(true);
  });

  it.each<[string, Partial<AllHeldInput>]>([
    ["paused Goal", { goalPaused: true }],
    [
      "stopped orchestration",
      { orchestration: LoopHealth.cases.Exhausted.make({ error: "Boom" }) },
    ],
    ["open decision", { openDecisions: 1 }],
    ["in_progress card", { cards: [card("a", { hold }), card("b", { status: "in_progress" })] }],
    ["verify card", { cards: [card("a", { hold }), card("b", { status: "verify" })] }],
    ["notBefore card", { cards: [card("a", { hold, notBefore: 5 })] }],
    ["approval card", { cards: [card("a", { hold }), card("b", { approval, dependsOn: ["a"] })] }],
    ["blocked card", { cards: [card("a", { hold }), card("b", { status: "blocked" })] }],
    ["assignable unheld card", { cards: [card("a", { hold }), card("b")] }],
    [
      "unheld card behind a done held card",
      { cards: [card("a", { hold, status: "done" }), card("b", { dependsOn: ["a"] })] },
    ],
    ["no unfinished card", { cards: [card("d", { status: "done" })] }],
  ])("is false for %s", (_name, extra) => {
    expect(boardAllHeld(board(extra))).toBe(false);
  });
});
