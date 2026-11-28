import { Effect } from "effect";
import { Sessions } from "memory-agent";
import type { PermissionMode } from "../../src/projects/projects.ts";
import type { DispatchDelivery } from "../../src/sessions/dispatches.ts";
import { freshProject } from "../agents/agent-env.ts";
import { selectTestModel } from "../support/provider.ts";

export interface Handover {
  readonly toSession: string;
  readonly body: string;
  readonly delivery?: DispatchDelivery;
}

/** What the user types to have the test model call notify_session with `input`. */
export const notifyMessage = (input: Handover) => `call notify_session ${JSON.stringify(input)}`;

/** Two conversations of a project of their own in `mode`: the one that notifies and its target. */
export const twoSessions = Effect.fnUntraced(function* (mode: PermissionMode) {
  yield* selectTestModel();
  const { project, sessionId: source } = yield* freshProject(mode);
  const target = (yield* (yield* Sessions).create(project.id)).id;
  return { source, target };
});
