---
name: eval-recall-copy
description: "Runs the synthetic recall evaluation (packages/memory-agent eval/recall.ts, same as `vp run eval:recall`) with the models from the git-ignored copy node_modules/.vp-tmp/cga-bench and a temp folder inside node_modules/.vp-tmp, since the sandbox cannot read ~/.context-generactive-agent/models. Prints the score lines (## ...) only, or misses too with --misses."
---

Args: [--misses] [configuration name, e.g. \"vector(cpu file) + trigram + morph\"]. Exit status is the eval's.

Run `sh .agents/skills/eval-recall-copy/scripts/run.sh` from the project root, followed by the arguments.
