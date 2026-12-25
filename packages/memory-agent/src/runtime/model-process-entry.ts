// The app's first module (`apps/agent/server/entry.ts`) imports this before it knows whether to be
// the app: only Node's own modules may be imported here.
import { createRequire } from "node:module";

/** The executable's first argument when it is to run a model script (`memory/model-process.ts`). */
export const modelProcessArgument = "model-process";

/**
 * Runs the model script the command line names, and answers whether it named one. The executable
 * is no `node` that takes a script's path, and it cannot `import` a file from disk, so it loads the
 * script with `require`. Only the app starts it so, with an IPC channel.
 */
export function runModelProcess(): boolean {
  const [, , argument, script] = process.argv;
  if (argument !== modelProcessArgument || script === undefined || process.send === undefined)
    return false;
  createRequire(script)(script);
  return true;
}
