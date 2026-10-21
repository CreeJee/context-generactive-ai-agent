#!/bin/sh
# git-helper: run read-only git inspection commands given as arguments.
# Usage: git-helper "<git args>" [more args...]
set -eu
for cmd in "$@"; do
  echo "== git $cmd =="
  git $cmd
done
