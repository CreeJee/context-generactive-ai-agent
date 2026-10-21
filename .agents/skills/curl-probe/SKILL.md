---
name: curl-probe
description: "Fetch local dev-server URLs with curl and print the HTTP status plus optional body head; for probe readiness checks."
---

curl-probe http://127.0.0.1:5173/api/projects --body --head 200 prints the status line and the first 200 body bytes.

Run with the `run_skill` tool (name `curl-probe`). The script is `scripts/run.sh`; arguments arrive as `$1`, `$2`, ….
