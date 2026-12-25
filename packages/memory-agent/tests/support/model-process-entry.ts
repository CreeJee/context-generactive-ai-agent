/** The executable's first module without the app (`apps/agent/server/entry.ts`). */
import { runModelProcess } from "../../src/runtime/model-process-entry.ts";

if (!runModelProcess()) process.exit(9);
