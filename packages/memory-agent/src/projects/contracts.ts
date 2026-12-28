import { Schema } from "effect";

/**
 * Projects as the page reads and changes them. This module imports no server code, so the browser
 * bundle can use it; `projects.ts` stores them.
 */

/**
 * How approval-required tools (commands that do not only look, writes outside the project) are allowed.
 * `ask`: the user answers every call. `auto`: a classifier allows, asks or blocks each call first.
 * `full`: approval-required calls run immediately under the app's path and credential restrictions.
 * `supervised`: as `ask`, and the user also answers every file change inside the project.
 *
 * A run works under its conversation's mode when the conversation has one, and under its
 * project's otherwise (docs/decisions.md "대화마다 권한 모드를 둔다").
 */
export const PermissionMode = Schema.Literals(["supervised", "ask", "auto", "full"]);
export type PermissionMode = typeof PermissionMode.Type;

/** The modes a project keeps; `supervised` is only ever a conversation's own. */
export const ProjectPermissionMode = Schema.Literals(["ask", "auto", "full"]);
export type ProjectPermissionMode = typeof ProjectPermissionMode.Type;

/** The user answers every approval-required call under these modes. */
export const userAnswersEveryCall = (mode: PermissionMode) =>
  mode === "ask" || mode === "supervised";

export const Project = Schema.Struct({
  id: Schema.String,
  root: Schema.String,
  name: Schema.String,
  crossRecallExcluded: Schema.Boolean,
  permissionMode: PermissionMode,
  createdAt: Schema.String,
  /** When it was taken out of the sidebar; its memory is still there and still searched. */
  hiddenAt: Schema.NullOr(Schema.String),
});
export type Project = typeof Project.Type;

/** A project as the list shows it: also whether its folder was gone when the list was read. */
export const ListedProject = Schema.Struct({ ...Project.fields, folderMissing: Schema.Boolean });
export type ListedProject = typeof ListedProject.Type;
