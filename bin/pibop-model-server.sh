#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIBOP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

: "${VIBE_MODEL_HOST:=127.0.0.1}"
: "${VIBE_MODEL_PORT:=8787}"
export VIBE_MODEL_HOST VIBE_MODEL_PORT

if ! command -v node >/dev/null 2>&1; then
  echo "[pibop] Error: Node.js 18+ not found on PATH." >&2
  exit 1
fi

exec node "$PIBOP_ROOT/src/pibop-openai-bridge.mjs" "$@"
