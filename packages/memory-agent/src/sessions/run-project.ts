import { Effect, FileSystem, Function as EffectFunction } from "effect";
import { ProjectWorktrees, ProjectWorktree } from "../conversation-imports/worktree-projects.ts";
import type { Project } from "../projects/contracts.ts";
import { projectUnder, type Session, type SessionSetting } from "./contracts.ts";

type Rooted = Pick<Project, "permissionMode" | "root">;

/**
 * The folder a run of the conversation works in now: the conversation's own folder while it is
 * there, otherwise its project's. An editor removes a thread's worktree while the conversation
 * stays, and its next run must still start instead of failing on every path.
 *
 * A conversation made here had its folder checked when it was created, so it only has to be on
 * disk. A migrated conversation's folder is another tool's record of where it ran: git is asked,
 * at each run, whether it is the project's place in a worktree of the project's repository, as it
 * is asked for a new conversation. So a migrated conversation goes on in the worktree it ran in,
 * as an editor's own import of it does.
 */
export const runFolder: {
  (
    session: Pick<Session, "worktreePath" | "importedFrom">,
  ): (
    projectRoot: string,
  ) => Effect.Effect<string, never, FileSystem.FileSystem | ProjectWorktrees>;
  (
    projectRoot: string,
    session: Pick<Session, "worktreePath" | "importedFrom">,
  ): Effect.Effect<string, never, FileSystem.FileSystem | ProjectWorktrees>;
} = EffectFunction.dual(
  2,
  Effect.fnUntraced(function* (
    projectRoot: string,
    session: Pick<Session, "worktreePath" | "importedFrom">,
  ) {
    const folder = session.worktreePath;
    if (folder === null) return projectRoot;
    if (session.importedFrom !== null) {
      const worktree = yield* (yield* ProjectWorktrees).projectWorktree(projectRoot, folder);
      return ProjectWorktree.$is("OtherWorktree")(worktree) ? worktree.path : projectRoot;
    }
    const fs = yield* FileSystem.FileSystem;
    const present = yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false));
    return present ? folder : projectRoot;
  }),
);

/**
 * The project a run of the conversation works in now: {@link projectUnder}, rooted at
 * {@link runFolder}.
 */
export const projectForRun: {
  (
    session: SessionSetting,
  ): <P extends Rooted>(
    project: P,
  ) => Effect.Effect<P, never, FileSystem.FileSystem | ProjectWorktrees>;
  <P extends Rooted>(
    project: P,
    session: SessionSetting,
  ): Effect.Effect<P, never, FileSystem.FileSystem | ProjectWorktrees>;
} = EffectFunction.dual(2, <P extends Rooted>(project: P, session: SessionSetting) =>
  Effect.map(runFolder(project.root, session), (root): P => ({
    ...projectUnder(project, session),
    root,
  })),
);
