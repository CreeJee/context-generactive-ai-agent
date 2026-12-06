import { Effect, FileSystem, Function as EffectFunction } from "effect";
import type { Project } from "../projects/contracts.ts";
import { projectUnder, sessionFolder, type Session, type SessionSetting } from "./contracts.ts";

type Rooted = Pick<Project, "permissionMode" | "root">;

/**
 * The folder a run of the conversation works in now: the conversation's own folder
 * ({@link sessionFolder}) while it is on disk, otherwise its project's. An editor removes a
 * thread's worktree while the conversation stays, and its next run must still start instead of
 * failing on every path.
 */
export const runFolder: {
  (
    session: Pick<Session, "worktreePath" | "importedFrom">,
  ): (projectRoot: string) => Effect.Effect<string, never, FileSystem.FileSystem>;
  (
    projectRoot: string,
    session: Pick<Session, "worktreePath" | "importedFrom">,
  ): Effect.Effect<string, never, FileSystem.FileSystem>;
} = EffectFunction.dual(
  2,
  Effect.fnUntraced(function* (
    projectRoot: string,
    session: Pick<Session, "worktreePath" | "importedFrom">,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const folder = sessionFolder(session);
    if (folder === null) return projectRoot;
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
  ): <P extends Rooted>(project: P) => Effect.Effect<P, never, FileSystem.FileSystem>;
  <P extends Rooted>(
    project: P,
    session: SessionSetting,
  ): Effect.Effect<P, never, FileSystem.FileSystem>;
} = EffectFunction.dual(2, <P extends Rooted>(project: P, session: SessionSetting) =>
  Effect.map(runFolder(project.root, session), (root): P => ({
    ...projectUnder(project, session),
    root,
  })),
);
