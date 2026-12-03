#!/bin/sh
# Installs the context-agent CLI from the project's GitHub Releases.
# Usage: sh install.sh [target-directory]
#   CONTEXT_AGENT_VERSION      release tag to install (default: the latest release)
#   CONTEXT_AGENT_INSTALL_DIR  where to put the binary (default: ~/.local/bin)
#   CONTEXT_AGENT_REPO         GitHub repository (default: CreeJee/context-generactive-ai-agent)
set -eu

REPO="${CONTEXT_AGENT_REPO:-CreeJee/context-generactive-ai-agent}"
DEST="${1:-${CONTEXT_AGENT_INSTALL_DIR:-$HOME/.local/bin}}"

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "context-agent installer: '$1' is required." >&2
    exit 1
  }
}
need curl
need tar

# The releases publish a checksum file per archive; its line layout differs between
# platforms, so compare the two hashes instead of asking the tool to check the file.
verify_checksum() {
  computed="$(checksum_tool "$TMP/$ARCHIVE" | awk '{print $1}')"
  expected="$(awk '{print $1}' "$TMP/$ARCHIVE.sha256" | head -n 1)"
  [ -n "$expected" ] && [ "$computed" = "$expected" ]
}

checksum_tool() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$@"
  else
    sha256sum "$@"
  fi
}

case "$(uname -s)" in
  Darwin)
    case "$(uname -m)" in
      arm64) TARGET="darwin-arm64"; EXT="tar.gz"; EXTRACT="tar" ;;
      *)
        echo "context-agent installer: no build for darwin/$(uname -m) yet (supported: darwin-arm64)." >&2
        exit 1
        ;;
    esac
    BIN_NAME="context-agent"
    ;;
  MINGW* | MSYS* | CYGWIN* | *NT-*)
    TARGET="win32-x64"
    EXT="zip"
    EXTRACT="unzip"
    need unzip
    BIN_NAME="context-agent.exe"
    ;;
  *)
    echo "context-agent installer: no build for $(uname -s) yet (supported: darwin-arm64, win32-x64)." >&2
    exit 1
    ;;
esac

if [ -n "${CONTEXT_AGENT_VERSION:-}" ]; then
  TAG="$CONTEXT_AGENT_VERSION"
else
  echo "Resolving the latest context-agent release..."
  TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" |
    sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$TAG" ] || {
    echo "context-agent installer: could not resolve the latest release tag." >&2
    exit 1
  }
fi

ARCHIVE="context-agent-$TAG-$TARGET.$EXT"
BASE="https://github.com/$REPO/releases/download/$TAG"
# The default temp location can be unavailable on some systems; fall back to /tmp.
TMP="$(mktemp -d 2>/dev/null || true)"
if [ -z "$TMP" ]; then
  TMP="/tmp/context-agent-install.$$"
  mkdir -p "$TMP"
fi
trap 'rm -rf "$TMP"' EXIT

echo "Downloading ${ARCHIVE}..."
curl -fsSL -o "$TMP/$ARCHIVE" "$BASE/$ARCHIVE"
curl -fsSL -o "$TMP/$ARCHIVE.sha256" "$BASE/$ARCHIVE.sha256"
verify_checksum || {
  echo "context-agent installer: the downloaded archive failed its checksum." >&2
  exit 1
}

case "$EXTRACT" in
  tar) tar -xzf "$TMP/$ARCHIVE" -C "$TMP" ;;
  unzip) unzip -oq "$TMP/$ARCHIVE" -d "$TMP" ;;
esac

[ -f "$TMP/$BIN_NAME" ] || {
  echo "context-agent installer: the archive did not contain the context-agent executable." >&2
  exit 1
}

mkdir -p "$DEST"
mv "$TMP/$BIN_NAME" "$DEST/$BIN_NAME"
chmod +x "$DEST/$BIN_NAME"

echo "Installed context-agent $TAG into $DEST/$BIN_NAME"
case ":$PATH:" in
  *":$DEST:"*) ;;
  *)
    echo "Add the install directory to your PATH, for example:"
    echo "  echo 'export PATH=\"$DEST:\$PATH\"' >> ~/.zshrc && source ~/.zshrc"
    ;;
esac
echo "Next: T3 Code → Settings → Providers → context-agent (Command: context-agent)."
