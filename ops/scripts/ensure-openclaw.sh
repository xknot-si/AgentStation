#!/usr/bin/env bash
# Sync Knot's internal agents (Editor and Translator) into the local OpenClaw gateway.
# OPENCLAW_ENABLE_PROCESS=1 also writes the agent id into platform.env and restarts Backend.
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/site-config.sh
source "$SCRIPT_DIR/lib/site-config.sh"
knot_source_platform_env
export KNOT_APP_DIR KNOT_DEPLOY_ROOT KNOT_PUBLIC_ORIGIN
APPLY="$KNOT_APP_DIR/ops/openclaw/apply-config.mjs"
NODE="${KNOT_NODE_BIN:-node}"
NODE="$(command -v "$NODE" 2>/dev/null || true)"
if [[ -z "$NODE" || ! -x "$NODE" ]]; then
  echo "找不到可用的 Node.js；需要 24.16+（24.x）或 26.1+（OpenClaw 不支持 Node 25）。" >&2
  exit 1
fi
# npm / openclaw 的可执行文件都以 `#!/usr/bin/env node` 开头。先把选中的 Node
# 所在目录放到 PATH 最前，否则 keg-only 的 node@24 会被 brew 的默认 node 盖过。
NODE_DIR="$(cd "$(dirname "$NODE")" && pwd)"
export PATH="$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:$PATH"
NPM="npm"
if [[ -x "$NODE_DIR/npm" ]]; then NPM="$NODE_DIR/npm"; fi
ENV_FILE="$KNOT_PLATFORM_ENV"
STATE_DIR="${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
PORT="${OPENCLAW_GATEWAY_PORT:-18789}"
export OPENCLAW_STATE_DIR="$STATE_DIR"

# shellcheck source=lib/lock.sh
source "$SCRIPT_DIR/lib/lock.sh"
knot_lock "$KNOT_SITE_DIR/.ensure-openclaw.lock" "OpenClaw 同步" || exit 1
trap knot_unlock EXIT

if ! command -v "$NPM" >/dev/null 2>&1; then
  echo "需要 npm，找不到 ${NPM}。" >&2
  exit 1
fi
echo "==> node $("$NODE" -v)"

if ! command -v openclaw >/dev/null 2>&1; then
  echo "==> install openclaw"
  "$NPM" install -g openclaw@latest
fi
echo "==> openclaw $(openclaw --version)"

if [[ ! -f "$STATE_DIR/openclaw.json" ]]; then
  echo "==> baseline config"
  openclaw setup --baseline
  openclaw config set gateway.bind loopback || true
  openclaw config set gateway.port "$PORT" || true
fi

if ! openclaw gateway health --port "$PORT" >/dev/null 2>&1; then
  echo "==> install gateway on 127.0.0.1:${PORT}"
  openclaw gateway install --port "$PORT" --runtime node
fi

echo "==> snapshot routing"
"$NODE" "$APPLY" snapshot

while IFS= read -r retired_id; do
  [[ -z "$retired_id" ]] && continue
  echo "==> delete retired agent $retired_id"
  openclaw agents delete "$retired_id" --force >/dev/null || echo "warn: $retired_id 没能删除"
done < <("$NODE" "$APPLY" retired-ids)

while IFS= read -r agent_id; do
  [[ -z "$agent_id" ]] && continue
  workspace="$STATE_DIR/workspace-$agent_id"
  echo "==> seed prompts $agent_id"
  "$NODE" "$APPLY" seed "$agent_id"
  if openclaw agents list 2>/dev/null | grep -q -w "$agent_id"; then
    echo "==> agent $agent_id already registered"
  else
    echo "==> add agent $agent_id"
    openclaw agents add "$agent_id" --workspace "$workspace" --non-interactive
  fi
done < <("$NODE" "$APPLY" ids)

echo "==> sync prompts and skills"
sync_output="$("$NODE" "$APPLY" sync)"
config_changed="$(printf '%s' "$sync_output" | "$NODE" -e '
  let raw = "";
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    let changed = true;
    try { changed = JSON.parse(raw).configChanged !== false; } catch { changed = true; }
    process.stdout.write(changed ? "1" : "0");
  });
')"

if [[ "$config_changed" == "1" ]] || ! openclaw gateway health --port "$PORT" >/dev/null 2>&1; then
  echo "==> restart gateway"
  openclaw gateway restart
  healthy=0
  for _ in $(seq 1 20); do
    if openclaw gateway health --port "$PORT" >/dev/null 2>&1; then
      healthy=1
      break
    fi
    sleep 1
  done
  if [[ "$healthy" != 1 ]]; then
    echo "Gateway 重启后没有恢复" >&2
    exit 1
  fi
else
  echo "==> 配置没有变化，Gateway 不重启"
fi
openclaw gateway health --port "$PORT"
openclaw agents list

if [[ "${OPENCLAW_ENABLE_PROCESS:-}" != 1 ]]; then
  echo "Editor Agent 已同步。启用 Backend 审核：OPENCLAW_ENABLE_PROCESS=1 ./ops/scripts/ensure-openclaw.sh"
  exit 0
fi
if [[ ! -f "$ENV_FILE" ]]; then
  echo "缺少 ${ENV_FILE}，无法写入 OPENCLAW_EDITOR_AGENT" >&2
  exit 1
fi
ensure_line() {
  local key="$1" value="$2"
  if ! grep -q "^${key}=" "$ENV_FILE"; then
    printf '%s=%s\n' "$key" "$value" >>"$ENV_FILE"
  fi
}
ensure_line OPENCLAW_EDITOR_AGENT knot-editor
ensure_line OPENCLAW_TRANSLATE_AGENT knot-translate
ensure_line OPENCLAW_BIN openclaw
ensure_line OPENCLAW_PROCESS_TIMEOUT 120
launchctl kickstart -k "gui/$(id -u)/$(knot_label platform)" 2>/dev/null || true
echo "OK: Knot Backend 会调用 knot-editor 审核邮件投稿，调用 knot-translate 按需翻译卡片。"
