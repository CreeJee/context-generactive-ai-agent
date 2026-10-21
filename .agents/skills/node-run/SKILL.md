---
name: node-run
description: "Run a Node script or one-liner in this repo; sandbox TMPDIR is /tmp/claude and browser processes are allowed."
---

node-run -e "console.log(process.version)" or node-run tools/foo.mjs

Run with the `run_skill` tool (name `node-run`). The script is `scripts/run.sh`; arguments arrive as `$1`, `$2`, ….
