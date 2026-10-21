---
name: git-helper
description: "Run read-only git inspection commands (log, show, status, diff) and print their output."
---

Each argument is one git command (without the leading "git"). Prints each command's header and full output.

Run with the `run_skill` tool (name `git-helper`). The script is `scripts/run.sh`; arguments arrive as `$1`, `$2`, ….
