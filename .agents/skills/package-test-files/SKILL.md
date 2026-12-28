---
name: package-test-files
description: "Runs only the given test files (or vitest filters) of one workspace package and prints failing tests with their output, or a pass summary. Use after changing a module to check its own unit and feature tests quickly, instead of the whole monorepo suite; run it in the package's folder (e.g. packages/memory-agent)."
---

Arguments are test file paths relative to the package, or vitest name filters. Prints a pass summary, or failing tests and the last 80 lines; exits non-zero on failure.

Run `sh ../../.agents/skills/package-test-files/scripts/run.sh` from the package's folder (packages/memory-agent, apps/agent), followed by the arguments.
