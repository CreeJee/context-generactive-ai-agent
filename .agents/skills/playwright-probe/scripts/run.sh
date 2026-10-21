# run_skill network: 127.0.0.1 localhost
#!/bin/sh
# playwright-probe: run one Playwright measurement probe script with node.
# Usage: playwright-probe <script.mjs> [args...]
set -eu
mkdir -p build/tmp
exec node "$@"
