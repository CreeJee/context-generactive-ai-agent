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

/** What of a conversation decides how its runs see their project. */
export type SessionSetting = Pick<Session, "permissionMode" | "worktreePath" | "importedFrom">;

/**
 * The folder a conversation's runs work in when that is not its project's own: the project's place
 * in another checkout of its repository (a linked git worktree), checked when the conversation was
 * created. Null for the project's folder. A migrated conversation's `worktreePath` is another
 * tool's record of where it ran, which nothing checked when it was written: it is no folder here,
 * and a run asks git about it instead (`runFolder` in `run-project.ts`).
 */
export const sessionFolder = (session: Pick<Session, "worktreePath" | "importedFrom">) =>
  session.importedFrom === null ? session.worktreePath : null;

/**
 * The project as a conversation's runs see it: under the conversation's own permission mode when
 * it has one, and rooted at the conversation's folder when it has one ({@link sessionFolder}), so
 * its tools, commands, instruction files and checkpoints all work there. A Goal's cards, verifiers
 * and Plan approval read it with the Goal's conversation. Whether the folder still exists is not
 * looked at here; a run asks `projectForRun` (`run-project.ts`).
 */
export const projectUnder: {
  (session: SessionSetting): <P extends Pick<Project, "permissionMode" | "root">>(project: P) => P;
  <P extends Pick<Project, "permissionMode" | "root">>(project: P, session: SessionSetting): P;
} = EffectFunction.dual(
  2,
  <P extends Pick<Project, "permissionMode" | "root">>(project: P, session: SessionSetting): P => ({
    ...project,
    permissionMode: session.permissionMode ?? project.permissionMode,
    root: sessionFolder(session) ?? project.root,
  }),
);
