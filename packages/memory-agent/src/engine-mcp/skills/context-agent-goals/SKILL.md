---
name: context-agent-goals
description: Read and change the Goal boards of the context-agent engine on this computer, answer the decisions they wait for, and search what it remembers of a project, through its MCP server `context-agent`. Use when the user asks about a context-agent Goal, Plan, board, card or decision; asks to add, edit, move, hold, release, requeue, approve, cancel or transfer a card; to close a Plan, start, restart or retarget a board, make one Goal wait for another or reorder the project's Goals; asks what the engine remembers of this project; or asks about the project wiki, its domain pages, ADRs or glossary terms.
---

# context-agent Goals

The context-agent engine runs long pieces of work as **Goals**. A Goal belongs to one engine conversation. Its **Plan** is a board of **cards**; once the user approves the Plan, the board runs as kanban and card agents work the cards in their own git worktrees. When the board cannot go on by itself (a card failed every attempt, work conflicts, a protected branch) it waits for a person's **decision**. The engine also keeps a memory of each project.

The engine's MCP server `context-agent` gives these tools. They hold no logic of their own: the engine decides where a card goes and refuses what a card's state does not allow. Every change acts at once, as the user's own change on the engine's board does.

## Tools

1. `list_goals({ folder })` — pass your working folder (absolute path). Lists the project's open Plans: `conversation` id, Goal statement and status, Plan status, `order` (the Goal's place in the project's order, from 1), cards per column, whether the board runs as kanban (`kanbanActive`), cards waiting for approval. A conversation with a draft Goal and no Plan yet is listed too, with `plan` and `order` null and zero counts. Each item also has `goalInstanceId`, `goalBranch` and `stageOnly`.
   - To start a Goal: `start_goal({ conversation })` or `start_goal({ folder, title? })` (makes a new conversation). A Chat conversation moves to Goal planning; `stageOnly: true` makes a ready Plan wait for review until `change_goal_board` start. On a planning conversation only a given `stageOnly` changes. Answers `{ conversation, projectId, phase, stageOnly, goalInstanceId }`; a running Goal is `goal_already_running`, neither argument `invalid_input`.
2. `read_goal_board({ conversation })` — the Goal, its cards in order, its open decisions, and how a running board stands.
   - Each card: `number` (its place, from 1), `id`, `title`, `description`, `status` (backlog, ready, in_progress, verify, human_decision, done, blocked), `dependsOn`, `acceptanceCriteria`, optional `boundaries`, `risk`, `requiredEvidence`, `humanDecision`, `held`, `awaitingApproval`.
   - `running` (null unless the board runs as kanban): `loopStopped`, `paused`, `uncheckedOutcomes`, `targetBranch`, `otherGoals` (the project's other kanban Goals, each with `waitedFor`).
   - `decisions`: each has `request`, `card` (null for the whole Goal), `kind`, `facts`, `factsChanged`, `choices`.
   - To wait for the board instead of polling, call `wait_goal_board({ conversation, timeoutMs?, waitForChange? })` (read-only). It answers the full board plus `overlay` (`{ status, specEntries }`), `reason` and `timedOut`. `reason`, first that holds: decision, approval (tool call or card awaiting approval, or a draft Overlay with a page, rule or ADR), all_held, loop_stopped, planner_stalled, blocked, staged, merged, completed, closed. Without `waitForChange` it answers at once when a reason holds; with `waitForChange: true` it answers when the board changed (its reason or `changed`). After `timeoutMs` (default 30000, 100–120000) it answers `reason: "timeout"`, `timedOut: true`. Call it again in a loop while you supervise a Goal.
3. `change_goal_board({ conversation, change })` — one change per call.
   - Cards: `add` (`title`, optional `description`, `acceptanceCriteria`, `dependsOn`, `boundaries`, `risk`, `requiredEvidence`, `humanDecision`); `edit` (`card` and only the fields to change; null clears `boundaries`, `risk`, `requiredEvidence` or `humanDecision`); `move` (`card` takes the place of `to`, a card of the same column); `hold` / `release`; `requeue` (a blocked card); `approve` (a card the planner added, awaiting approval); `cancel`; `transfer` (a backlog, ready or blocked `card` goes to the end of `to`'s Plan, another conversation of the same project).
   - The Plan and its board: `close` (end the Plan without completing it); `start` (run an approved, executing Plan as a kanban board); `restart` (the board's loop stopped); `recheck` (outcomes whose check ended without a verdict); `retarget` (target the branch checked out in the project now, before any card branch exists); `wait` / `unwait` (`goal`: this Goal starts no card until that Goal merges / stops waiting); `order` (`before`: put this Goal in front of that Goal in the project's order, or last with null).
   - An `edit` or `cancel` of a card an agent is working on comes back with `requested: true`: the Goal's planner settles the request.
4. `answer_goal_decision({ conversation, decision, choice })` — answers one open decision; the engine moves the card. `decision` is the decision's `request` id, its card (`#2` or id), or `goal`. `choice` must be one of its `choices`.
5. `find_memory({ query, folder, limit? })` — searches the project's stored memory. Read-only. Each match has a node `id`, a cut snippet, `matchedSpan` and where it came from.
6. `read_evidence({ id, folder, offset? })` — reads a node's whole original, a page at a time (`nextOffset`), with its provenance and the corrections recorded on it. Pass a match's `matchedSpan.start` as `offset` to start at the matching part.
7. `trace_evidence({ id, folder })` — follows a node back to its cause (tool result → tool call → assistant message → the user turn it answered), and lists later corrections, retractions and unconfirmed challenges.
8. `list_wiki({ folder, conversation? })` — the project's wiki: domain pages, ADRs and the glossary size. Use it before designing or naming things to see the project's agreed domain and decisions.
9. `read_wiki_page({ folder, kind: "domain" | "adr", slug, conversation? })` — one domain page with its rules, or one ADR (its adrId as `slug`).
10. `read_glossary({ folder, query?, conversation? })` — Korean domain terms with their English code terms and forbidden synonyms; `query` matches part of either term, case aside. Use the codeTerm when naming code.
    The wiki tools are read-only. Pass `conversation` to see that Goal's Overlay on top of Base (`fromOverlay` marks what it changed); without it you see Base.

## How to work

- Read the board before changing it, and name cards by `id`; numbers shift when cards move. Name another conversation's Goal by its conversation id from `list_goals`.
- Change only what the user asked for, one change at a time. Then tell the user what changed: the card's title and the column it is in now (`now` in the answer), or what the board does now.
- Answer a decision only with the choice the user made. Show them the decision's `kind`, `facts` and `choices` first if they have not seen it.
- hold, release, requeue, approve, restart, retarget, wait and unwait need `kanbanActive: true`. Before the Plan is approved, the user approves it in the engine's own thread (`/execute`).
- A refusal comes back as `{ error }`. Report it in plain words; do not retry the same change. Common codes: `not_kanban` (the board is not running), `card_not_found`, `conversation_not_found`, `card_not_blocked`, `card_not_waiting` (only backlog or ready cards can be held), `card_not_pending` (not awaiting approval), `card_has_dependents` (other cards wait for it), `reorder_across_columns`, `plan_version_conflict` (the Plan changed meanwhile; read it again), `plan_not_executing`, `cards_started`, `card_finished`, `plan_closed`, `decision_not_found`, `choice_invalid` (comes with the `choices`), `facts_changed` (the situation changed; read the board and ask the user again), `session_not_found`.
- Do not change a board by editing files in the engine's storage folder or in card worktrees.
- Memory: snippets are cut, so read the original with `read_evidence` before relying on a number, a name or a code in it. Before treating a remembered decision as current, check `supersededBy` / `latest` in the match or the corrections `trace_evidence` lists. `find_memory` always answers some matches: when none of them is about the question, say the memory does not hold it rather than guess.

## If the tools are missing

The server is a streamable HTTP MCP server on the engine app, `http://127.0.0.1:5173/mcp` (the app's port), and it needs the header `Authorization: Bearer <token>`. The token is in the file `mcp-token` in the engine's storage folder (`~/.context-generactive-agent/mcp-token` unless the app was started with `--storage`). Ask the user to register the server under the name `context-agent`; do not print the token in the conversation.
