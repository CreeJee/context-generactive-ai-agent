import { runModelProcess } from "memory-agent/model-process-entry";

// The first module of the bundle and the executable. The executable is also what runs a model
// script in a process of its own, and such a process must not load the app: that took 100 MB more
// (2026-12-25). So the app is imported only here, after the command line has been read.
if (!runModelProcess()) await import("./main.ts");
