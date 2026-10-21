---
name: playwright-probe
description: "Run a Playwright-based measurement probe script (tools/*.mjs) in this repo; for card s1 UI history measurement."
---

playwright-probe tools/ui-history-cost-probe46.mjs runs that probe; output goes to stdout and build/ui-history-cost-*.json.

Run with the `run_skill` tool (name `playwright-probe`). The script is `scripts/run.sh`; arguments arrive as `$1`, `$2`, ….
