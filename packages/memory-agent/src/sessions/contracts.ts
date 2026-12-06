import { Function as EffectFunction, Schema } from "effect";
import { PermissionMode, type Project } from "../projects/contracts.ts";
import { ModelSelection } from "../providers/contracts.ts";

/**
 * Conversations, as the page reads them. This module imports no server code, so the browser bundle
 * can use it; `sessions.ts` keeps them.
 */

export const Session = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  /** The external ACP agent this conversation talks to directly; null for the app's own model. */
  agent: Schema.NullOr(Schema.String),
  /** When the user archived it: out of the session list, still part of memory. */
  archivedAt: Schema.NullOr(Schema.String),
  /** The coding agent whose transcript this conversation was migrated from; null for one held here. */
  importedFrom: Schema.NullOr(Schema.String),
  /** The git worktree of the project's repository it ran in; null for the checkout itself. */
  worktreePath: Schema.NullOr(Schema.String),
  /** The branch it ran on, when that was recorded. */
  branch: Schema.NullOr(Schema.String),
  /** The model this conversation runs on; null follows the app's selected model. */
  model: Schema.NullOr(ModelSelection),
  /** The permission mode this conversation's runs work under; null follows its project's. */
  permissionMode: Schema.NullOr(PermissionMode),
});
export type Session = typeof Session.Type;

/**
 * The project as a conversation's runs see it: under the conversation's own permission mode when
 * it has one. A Goal's cards, verifiers and Plan approval read it with the Goal's conversation.
 */
export const projectUnder: {
  (
    session: Pick<Session, "permissionMode">,
  ): <P extends Pick<Project, "permissionMode">>(project: P) => P;
  <P extends Pick<Project, "permissionMode">>(
    project: P,
    session: Pick<Session, "permissionMode">,
  ): P;
} = EffectFunction.dual(
  2,
  <P extends Pick<Project, "permissionMode">>(
    project: P,
    session: Pick<Session, "permissionMode">,
  ): P =>
    session.permissionMode === null
      ? project
      : { ...project, permissionMode: session.permissionMode },
);
