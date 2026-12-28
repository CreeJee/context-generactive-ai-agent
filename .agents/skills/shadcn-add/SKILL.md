---
name: shadcn-add
description: "Adds shadcn/ui components to apps/agent with the locally installed shadcn CLI (registry ui.shadcn.com), keeping existing component files (answers \"no\" to overwrite prompts) and printing only the CLI summary. Use whenever apps/agent UI needs a shadcn component it does not have yet (AGENTS.md requires shadcn components to be added through shadcn, not hand-written)."
---

Pass component names as arguments, e.g. `combobox`. Prints the CLI output and the resulting ui folder listing.

Run `sh .agents/skills/shadcn-add/scripts/run.sh` from the project root, followed by the arguments.
