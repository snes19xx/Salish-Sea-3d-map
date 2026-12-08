#!/usr/bin/env bash
# Starts the Vite dev server and opens the app on the high quality preset.
#   ./launcher.sh          high graphics
#   ./launcher.sh --debug  high graphics with the debug panel open
set -euo pipefail
cd "$(dirname "$0")/web"

query="quality=high"
for arg in "$@"; do
  case "$arg" in
    --debug) query+="&gui" ;;
    *) echo "unknown option: $arg (use --debug)" >&2; exit 1 ;;
  esac
done

[ -d node_modules ] || npm install
exec npx vite --open "/?$query"
