#!/usr/bin/env bash
# Disposable, isolated pi environment for testing this extension and its UI.
#
#   bash scripts/isolated-pi.sh list     # headless: pi --list-models against a stub
#   bash scripts/isolated-pi.sh ui       # interactive: pi in tmux against a stub
#   bash scripts/isolated-pi.sh cleanup <dir>  # tear down a `ui` environment
#   bash scripts/isolated-pi.sh list --kind radiance  # Radiance-shaped stub catalog
#
# Pass --url <url> to test against a real llama-swap server instead of the
# stub. The server must already be running and reachable at that URL.
#
#   bash scripts/isolated-pi.sh list --url http://192.168.1.27:8080
#   bash scripts/isolated-pi.sh ui --url http://100.113.199.63:8080
#
# Everything lives in a fresh mktemp -d directory: a throwaway agent dir
# (settings.json only), a stub llama-swap (scripts/stub-llama-swap.mjs),
# and tmux session. The real ~/.pi/agent is never read or written.
# `list` cleans up on exit; `ui` leaves the environment running until
# `cleanup` is run with the printed directory.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)
STUB="$SCRIPT_DIR/stub-llama-swap.mjs"

usage() {
  echo "usage: $0 list|ui [--url <url>]|cleanup <dir>" >&2
  exit 2
}

[ $# -ge 1 ] || usage

cleanup_env() {
  local dir="$1"
  # Guard: only ever delete a directory we created (marker file + temp root).
  if [ -f "$dir/.isolated-pi-harness" ] && case "$dir" in "${TMPDIR:-/tmp}"/*) true ;; *) false ;; esac; then
    local info="$dir/stub-info.json" session="$dir/tmux-session"
    if [ -f "$session" ]; then tmux kill-session -t "$(cat "$session")" 2>/dev/null || true; fi
    if [ -f "$info" ]; then kill "$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).pid)" "$info")" 2>/dev/null || true; fi
    rm -rf "$dir"
    echo "cleaned up $dir"
  else
    echo "refusing to clean up $dir: missing marker or outside temp root" >&2
    exit 1
  fi
}

if [ "$1" = "cleanup" ]; then
  [ $# -eq 2 ] || usage
  cleanup_env "$2"
  exit 0
fi

MODE="$1"
shift

# Parse --url / --kind flags if present
REAL_URL=""
KIND="llama-swap"
while [ $# -gt 0 ]; do
  case "$1" in
    --url)
      [ $# -ge 2 ] || usage
      REAL_URL="$2"
      shift 2
      ;;
    --kind)
      [ $# -ge 2 ] || usage
      KIND="$2"
      shift 2
      ;;
    *)
      usage
      ;;
  esac
done
case "$KIND" in llama-swap|radiance) ;; *) usage ;; esac

case "$MODE" in list|ui) ;; *) usage ;; esac

TMP=$(mktemp -d "${TMPDIR:-/tmp}/pi-isolated.XXXXXX")
AGENT_DIR="$TMP/agent"
mkdir -p "$AGENT_DIR"
touch "$TMP/.isolated-pi-harness"

write_settings() {
  local base_url="$1"
  if [ "$KIND" = "radiance" ]; then
    node -e '
      const fs = require("node:fs");
      const settings = {
        packages: [process.argv[1]],
        defaultProvider: "radiance",
        defaultModel: "Radiance-7B",
        // Dead llama-swap section: without it loadConfig adds a default
        // instance that discovers against whatever real server is local.
        "llama-swap": { url: "http://127.0.0.1:1" },
        radiance: {
          url: process.argv[2],
          provider: "radiance",
          apiKey: "test-key",
          maxTokens: 16384,
        },
      };
      fs.writeFileSync(process.argv[3], JSON.stringify(settings, null, 2) + "\n");
    ' "$REPO_ROOT" "$base_url" "$AGENT_DIR/settings.json"
  else
    node -e '
      const fs = require("node:fs");
      const settings = {
        packages: [process.argv[1]],
        defaultProvider: "llama-swap",
        defaultModel: "Enriched-8B",
        "llama-swap": {
          url: process.argv[2],
          provider: "llama-swap",
          apiKey: "test-key",
          contextWindow: 128000,
          maxTokens: 32768,
          promptLoad: true,
          timeoutMs: 2000,
          loadTimeoutMs: 5000,
          verbose: true,
        },
      };
      fs.writeFileSync(process.argv[3], JSON.stringify(settings, null, 2) + "\n");
    ' "$REPO_ROOT" "$base_url" "$AGENT_DIR/settings.json"
  fi
}

start_stub() {
  STUB_MODE="$KIND" STUB_INFO_FILE="$TMP/stub-info.json" node "$STUB" >"$TMP/stub.log" 2>&1 &
  local tries=50
  while [ ! -f "$TMP/stub-info.json" ] && [ "$tries" -gt 0 ]; do sleep 0.1; tries=$((tries - 1)); done
  [ -f "$TMP/stub-info.json" ] || { echo "stub did not start; see $TMP/stub.log" >&2; exit 1; }
  node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).baseUrl)" "$TMP/stub-info.json"
}

PI_FLAGS=(--agent-dir "$AGENT_DIR" --no-session --no-context-files --no-skills --no-prompt-templates --no-themes --no-mcp)

if [ "$MODE" = "list" ]; then
  if [ -n "$REAL_URL" ]; then
    BASE_URL="$REAL_URL"
    # Verify the real server is reachable before proceeding
    for _ in 1 2 3 4 5; do curl -fsS "$BASE_URL/v1/models" >/dev/null 2>&1 && break || sleep 0.2; done
    curl -fsS "$BASE_URL/v1/models" >/dev/null 2>&1 || { echo "error: cannot reach $BASE_URL/v1/models" >&2; exit 1; }
  else
    BASE_URL=$(start_stub)
    # Wait until the stub answers discovery, then list models headlessly.
    for _ in 1 2 3 4 5 6 7 8 9 10; do curl -fsS "$BASE_URL/v1/models" >/dev/null && break || sleep 0.2; done
  fi
  write_settings "$BASE_URL"
  trap 'cleanup_env "$TMP"' EXIT
  set +e
  pi "${PI_FLAGS[@]}" --list-models
  STATUS=$?
  set -e
  exit "$STATUS"
fi

# ui: leave the stub (or real server reference) and a tmux session running; user attaches manually.
if [ -n "$REAL_URL" ]; then
  BASE_URL="$REAL_URL"
else
  BASE_URL=$(start_stub)
fi
write_settings "$BASE_URL"
SESSION="pi-isolated-$(basename "$TMP" | tr -cd 'A-Za-z0-9-')"
echo "$SESSION" > "$TMP/tmux-session"
tmux new-session -d -s "$SESSION" -c "$REPO_ROOT" \
  "PI_CODING_AGENT_DIR='$AGENT_DIR' pi ${PI_FLAGS[*]} --verbose; echo; echo 'pi exited; run: bash $SCRIPT_DIR/isolated-pi.sh cleanup $TMP'; exec bash"
echo "Isolated environment ready:"
echo "  agent dir: $AGENT_DIR"
if [ -n "$REAL_URL" ]; then
  echo "  server:    $BASE_URL (real llama-swap)"
else
  echo "  stub:      $BASE_URL (state: curl $BASE_URL/__state; log: curl $BASE_URL/__log)"
fi
echo "  tmux:      tmux attach -t $SESSION"
echo "  cleanup:   bash $SCRIPT_DIR/isolated-pi.sh cleanup $TMP"
