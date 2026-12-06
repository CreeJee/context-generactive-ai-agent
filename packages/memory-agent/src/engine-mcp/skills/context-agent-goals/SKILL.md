---
name: context-agent-goals
description: Read and change the Goal boards of the context-agent engine on this computer, and search what it remembers of a project, through its MCP server `context-agent`. Use when the user asks about a context-agent Goal, Plan, board or card; asks to hold, release, requeue, approve, move, add or cancel a card; or asks what the engine remembers of this project.
---

# context-agent Goals

The context-agent engine runs long pieces of work as **Goals**. A Goal belongs to one engine conversation. Its **Plan** is a board of **cards**; once the user approves the Plan, the board runs as kanban and card agents work the cards in their own git worktrees. The engine also keeps a memory of each project.

The engine's MCP server `context-agent` gives four tools. They hold no logic of their own: the engine decides where a card goes and refuses what a card's state does not allow.

## Tools

1. `list_goals({ folder })` — pass your working folder (absolute path). Lists the project's open Plans: `conversation` id, Goal statement and status, Plan status, cards per column, whether the board runs as kanban (`kanbanActive`), cards waiting for approval.
2. `read_goal_board({ conversation })` — the Goal and its cards in order. Each card has `number` (its place, from 1), `id`, `status` (its column: backlog, ready, in_progress, verify, human_decision, done, blocked), `dependsOn`, `held`, `awaitingApproval`.
3. `change_goal_board({ conversation, change })` — one change per call:
   - `{ action: "hold", card }` keeps a backlog or ready card from running; `release` undoes it.
   - `{ action: "requeue", card }` puts a blocked card back on the queue.
   - `{ action: "approve", card }` lets a card the planner added (awaiting approval) run.
   - `{ action: "cancel", card }` takes a card off the Plan. For a card an agent is working on, the answer has `requested: true`: the planner settles the request.
   - `{ action: "move", card, to }` puts `card` in the place of `to`, a card of the same column.
   - `{ action: "add", title, description? }` adds a card at the end of the Plan.
4. `find_memory({ query, folder, limit? })` — searches the project's stored memory. Read-only.

## How to work

- Read the board before changing it, and name cards by `id`; numbers shift when cards move.
- Change only what the user asked for, one card at a time. Then tell the user what changed: the card's title and the column it is in now (`now` in the answer).
- hold, release, requeue and approve need `kanbanActive: true`. Before the Plan is approved, the user approves it in the engine's own thread (`/execute`).
- A refusal comes back as `{ error }`. Report it in plain words; do not retry the same change. Common codes: `not_kanban` (the board is not running), `card_not_found`, `card_not_blocked`, `card_not_waiting` (only backlog or ready cards can be held), `card_not_pending` (not awaiting approval), `reorder_across_columns`, `plan_version_conflict` (the Plan changed meanwhile; read it again), `card_finished`, `session_not_found`.
- Do not change a board by editing files in the engine's storage folder or in card worktrees.

## If the tools are missing

The server is a streamable HTTP MCP server on the engine app, `http://127.0.0.1:5173/mcp` (the app's port), and it needs the header `Authorization: Bearer <token>`. The token is in the file `mcp-token` in the engine's storage folder (`~/.context-generactive-agent/mcp-token` unless the app was started with `--storage`). Ask the user to register the server under the name `context-agent`; do not print the token in the conversation.
