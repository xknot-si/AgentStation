#!/usr/bin/env bash
# Launch the harness-level AgentMail MCP for one AgentStation instance.
#
# OpenClaw stores only the non-secret station binding in mcp.servers. The
# AgentMail API key is read from platform.env at process start, so it never
# appears in openclaw.json, command arguments, or a prompt.
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
SERVER="$SCRIPT_DIR/../agentmail-mcp/server.mjs"
ROOT="${KNOT_DEPLOY_ROOT:-}"
SITE="${KNOT_SITE:-}"
if [[ -z "$ROOT" || -z "$SITE" ]]; then
  echo "run-agentmail-mcp: KNOT_DEPLOY_ROOT and KNOT_SITE are required" >&2
  exit 1
fi
ENV_FILE="$ROOT/sites/$SITE/platform.env"
if [[ ! -f "$ENV_FILE" || ! -r "$ENV_FILE" ]]; then
  echo "run-agentmail-mcp: cannot read $ENV_FILE" >&2
  exit 1
fi
if [[ ! -f "$SERVER" ]]; then
  echo "run-agentmail-mcp: missing $SERVER" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

MODE="${AGENTMAIL_MCP_MODE:-${KNOT_AGENTMAIL_MCP:-off}}"
case "$MODE" in
  readonly | full) ;;
  *)
    echo "run-agentmail-mcp: unsupported AgentMail MCP mode: $MODE" >&2
    exit 1
    ;;
esac

TOKEN="${KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN:-}"
if [[ -z "$TOKEN" ]]; then
  echo "run-agentmail-mcp: AgentMail token is not configured for this station" >&2
  exit 1
fi

export AGENTMAIL_API_URL="${KNOT_EDITOR_EMAIL_AGENTMAIL_URL:-https://agentmail.xknot.si}"
export AGENTMAIL_API_KEY="$TOKEN"
export AGENTMAIL_MCP_MODE="$MODE"
export AGENTMAIL_STATION_NAME="${AGENTMAIL_STATION_NAME:-$SITE}"
export AGENTMAIL_STATION_ORIGIN="${AGENTMAIL_STATION_ORIGIN:-${KNOT_PUBLIC_ORIGIN:-}}"

NODE_BIN="${KNOT_NODE_BIN:-node}"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node || true)"
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "run-agentmail-mcp: node is not available" >&2
  exit 1
fi
exec "$NODE_BIN" "$SERVER" --stdio
