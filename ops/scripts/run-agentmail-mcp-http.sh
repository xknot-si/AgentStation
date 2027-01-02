#!/usr/bin/env bash
# Launch the multi-tenant AgentMail Streamable HTTP MCP service.
#
# The non-secret binding config lives in the site directory. Agent identities
# and MCP-token hashes stay in that file; mailbox state and AgentMail API keys
# live only in the configured state file. The Owner session is read from a
# separate private file on demand and is never given to an agent.
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
SERVER="$SCRIPT_DIR/../agentmail-mcp/http-server.mjs"
ROOT="${KNOT_DEPLOY_ROOT:-}"
SITE="${KNOT_SITE:-}"

CONFIG="${AGENTMAIL_MCP_CONFIG:-}"
if [[ -z "$CONFIG" ]]; then
  if [[ -z "$ROOT" || -z "$SITE" ]]; then
    echo "run-agentmail-mcp-http: set AGENTMAIL_MCP_CONFIG, or KNOT_DEPLOY_ROOT and KNOT_SITE" >&2
    exit 1
  fi
  CONFIG="$ROOT/sites/$SITE/agentmail-mcp.json"
fi
if [[ ! -r "$CONFIG" ]]; then
  echo "run-agentmail-mcp-http: cannot read config $CONFIG" >&2
  exit 1
fi
if [[ ! -f "$SERVER" ]]; then
  echo "run-agentmail-mcp-http: missing $SERVER" >&2
  exit 1
fi

NODE_BIN="${KNOT_NODE_BIN:-node}"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node || true)"
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "run-agentmail-mcp-http: node is not available" >&2
  exit 1
fi
exec "$NODE_BIN" "$SERVER" --config "$CONFIG"
