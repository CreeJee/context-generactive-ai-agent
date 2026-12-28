---
name: fetch-page-text
description: "Fetches a web page with curl and prints its readable text (scripts/styles removed, tags stripped, capped), plus same-site links. Use to research an external product, docs page or GitHub README."
---

args: <url> [maxChars=12000]. Prints HTTP status and final URL, the page's links (to find docs/pricing/github pages), then stripped text.

Run `sh .agents/skills/fetch-page-text/scripts/run.sh` from the project root, followed by the arguments.
