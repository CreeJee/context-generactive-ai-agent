# run_skill network: 127.0.0.1 localhost
#!/bin/sh
# node-run: run a Node script or -e expression from the project root.
# Usage: node-run -e "<expression>"   |   node-run <script.js> [args...]
set -eu
if [ "$1" = "-e" ]; then
  shift
  exec node -e "$@"
fi
exec node "$@"
