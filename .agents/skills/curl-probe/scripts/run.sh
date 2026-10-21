# run_skill network: 127.0.0.1 localhost
#!/bin/sh
# curl-probe: print status code (and optional body) of a local URL.
# Usage: curl-probe <url> [--body] [--head N]
set -eu
url="$1"; shift
body=0; headn=0
while [ $# -gt 0 ]; do
  case "$1" in
    --body) body=1 ;;
    --head) headn="$2"; shift ;;
  esac
  shift
done
out="build/tmp/curl-probe.out"
mkdir -p build/tmp
code=$(curl -s -o "$out" -w '%{http_code}' "$url")
echo "status $code"
if [ "$body" = 1 ]; then
  if [ "$headn" -gt 0 ]; then head -c "$headn" "$out"; echo; else cat "$out"; echo; fi
fi
