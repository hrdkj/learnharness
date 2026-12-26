#!/usr/bin/env bash
# Run `npm run dev` from any checkout against its own disposable COPY of
# the Study app's data, so manual tests never touch real sessions and two
# servers never share one data directory.
#
#   scripts/local/dev-server.sh --name personal --port 3011
#   scripts/local/dev-server.sh --name upstream --port 3010 --root ~/gen/learnharness
#   add --fresh to re-copy the Study data first
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NAME="personal"
PORT="3011"
FRESH=false
PROFILE="${LH_STUDY_PROFILE:-$HOME/.local/share/learnharness-electron45/profile}"

while [ $# -gt 0 ]; do
	case "$1" in
		--root) ROOT="$(cd "$2" && pwd)"; shift 2 ;;
		--name) NAME="$2"; shift 2 ;;
		--port) PORT="$2"; shift 2 ;;
		--fresh) FRESH=true; shift ;;
		*) echo "Unknown option: $1" >&2; exit 2 ;;
	esac
done

COPY="${XDG_CACHE_HOME:-$HOME/.cache}/learnharness-dev/$NAME"
if $FRESH; then rm -rf "$COPY"; fi
if [[ ! -d "$COPY/data" ]]; then
	mkdir -p "$COPY"
	cp -r "$PROFILE/data" "$COPY/data"
	for f in auth.json chatgpt-credentials.json github-copilot-credentials.json xai-credentials.json; do
		[[ -f "$PROFILE/$f" ]] && cp "$PROFILE/$f" "$COPY/"
	done
	echo "Copied Study data to $COPY"
fi

echo "Serving $ROOT on http://localhost:$PORT (data: $COPY/data)"
cd "$ROOT"
LH_DATA_DIR="$COPY/data" LH_AUTH_FILE="$COPY/auth.json" exec npm run dev -- --port "$PORT"
