#!/usr/bin/env bash
# 隧道看门狗：经公网入口探一次 /api/health，连续失败就重启隧道单元。
#
# 为什么需要它：隧道是一条 ssh 长连接，进程还活着不等于还在传数据。
# 2026-11-27 的事故就是这样——本机 Backend、入口 nginx、隧道进程都正常，
# 但两个方向都不再流动；launchd 的 KeepAlive 只看进程在不在，看不到「活着但僵住」。
#
# 只看公网入口，不看本机：本机 Backend 由 platform 单元自己管，
# 它不通时重启隧道治不了任何事，只会把「谁真的坏了」搅浑。
#
# 节奏与阈值与 gc 同一类运维缺省值，写死在脚本与 plist 里：
# 每 60 秒一次，连续 3 次失败才动，动完 5 分钟内不再动。
#
# 不判失败：本文件不返回非零。看门狗自己的失败不该让 launchd 记一笔错误，
# 更不该改变任何东西的加载状态。

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/site-config.sh
source "$SCRIPT_DIR/lib/site-config.sh"

TUNNEL_ENV="${KNOT_SITE_DIR:-}/tunnel.env"
if [[ -n "${KNOT_SITE_DIR:-}" && -f "$TUNNEL_ENV" ]]; then
  # shellcheck disable=SC1090
  source "$TUNNEL_ENV"
fi

if ! knot_enabled KNOT_TUNNEL; then
  echo "KNOT_TUNNEL 未开启，不看看门狗"
  exit 0
fi
if [[ -z "${KNOT_TUNNEL_SSH:-}" ]]; then
  echo "没有隧道账号，不看看门狗（接通流程还没写完 tunnel.env）"
  exit 0
fi

# 对外地址必须是一个真正穿过入口的域名。本机调试站点没有入口，
# 这时 /api/health 直连本机，探它永远成功，看门狗只会让日志变长。
watch_host="${KNOT_PUBLIC_ORIGIN:-}"
watch_host="${watch_host#*://}"
watch_host="${watch_host%%/*}"
case "$watch_host" in
  "" | 127.* | localhost | ::1 | \[::1\])
    echo "对外地址是 ${KNOT_PUBLIC_ORIGIN:-<空>}，不经过入口，不看看门狗"
    exit 0
    ;;
esac

PUBLIC_URL="${KNOT_PUBLIC_ORIGIN%/}/api/health"
LOCAL_URL="http://127.0.0.1:${KNOT_PORT}/api/health"
STATE_FILE="${KNOT_DEPLOY_ROOT}/var/run/tunnel-watch.state"
ERR_LOG="${KNOT_DEPLOY_ROOT}/var/log/entry-tunnel.err.log"
LABEL="$(knot_label entry-tunnel)" || exit 0

# 连续失败到几次才动手，动完冷却多久（秒）。与 60 秒的节拍合起来是：
# 约 3 分钟发现，5 分钟内不会第二次重启。
THRESHOLD=3
COOLDOWN=300
VERIFY_WAIT=10

# 探一次 /api/health。只认后端自己写的 {"ok":true,...}：
# 入口占了位、nginx 回一张占位页或缓存里的旧壳，都不算通。
probe_health() {
  local url="$1" limit="$2" body
  body="$(curl -sf --noproxy '*' -m "$limit" "$url" 2>/dev/null || true)"
  case "$body" in
    *'"ok":true'*) return 0 ;;
    *) return 1 ;;
  esac
}

read_state() {
  failures=0
  last_restart=0
  [[ -f "$STATE_FILE" ]] || return 0
  local line
  while IFS= read -r line; do
    case "$line" in
      failures=*) failures="${line#failures=}" ;;
      last_restart=*) last_restart="${line#last_restart=}" ;;
    esac
  done <"$STATE_FILE"
  # 状态文件是给人看得懂、给机器读得住的：坏值按 0 处理，不让一次手改卡死看门狗。
  case "$failures" in "" | *[!0-9]*) failures=0 ;; esac
  case "$last_restart" in "" | *[!0-9]*) last_restart=0 ;; esac
}

write_state() {
  mkdir -p "$(dirname "$STATE_FILE")"
  printf 'failures=%s\nlast_restart=%s\n' "$1" "$2" >"$STATE_FILE"
}

read_state
now="$(date +%s)"

if probe_health "$PUBLIC_URL" 10; then
  if (( failures > 0 )); then echo "公网入口已恢复"; fi
  write_state 0 "$last_restart"
  exit 0
fi

failures=$((failures + 1))

# 本机都不通时先修 Backend：重启隧道既不解决问题，还会掩盖真正的原因。
if ! probe_health "$LOCAL_URL" 5; then
  write_state "$failures" "$last_restart"
  echo "公网入口探活失败（第 ${failures} 次），本机 Backend 也不通，等 platform 单元恢复，不重启隧道"
  exit 0
fi

if (( failures < THRESHOLD )); then
  write_state "$failures" "$last_restart"
  echo "公网入口探活失败（第 ${failures}/${THRESHOLD} 次），继续观察"
  exit 0
fi

if (( last_restart > 0 && now - last_restart < COOLDOWN )); then
  write_state "$failures" "$last_restart"
  echo "公网入口仍不通，但 $((now - last_restart)) 秒前刚重启过隧道，等冷却结束"
  exit 0
fi

echo "公网入口连续 ${failures} 次探活失败，重启 ${LABEL}"
if ! launchctl kickstart -k "gui/$(id -u)/${LABEL}" >/dev/null 2>&1; then
  echo "kickstart 失败：${LABEL} 可能没有装。先跑一次部署，把隧道单元装回来。" >&2
fi
# 先记时间再探活：重启失败时下一轮也要等满冷却，不能每 60 秒踢一次。
write_state 0 "$now"

sleep "$VERIFY_WAIT"
if probe_health "$PUBLIC_URL" 10; then
  echo "重启后隧道已恢复"
  exit 0
fi

# 重启之后仍然不通，最常见的一种是入口那侧还没放手：上一次的会话
# 在公网接口换过地址（VPN、宽带重播）之后变成半死，进程不退、回源端口
# 一直被它占着，本机重连只会得到 remote port forwarding failed。
if tail -n 20 "$ERR_LOG" 2>/dev/null | grep -q "remote port forwarding failed"; then
  echo "重启后仍不通，且隧道日志报 remote port forwarding failed：入口主机上还留着上一次的会话，占着回源端口 ${KNOT_TUNNEL_REMOTE_PORT:-<未知>}。本机踢不掉它——中枢会在探测持续失败后清理这类会话；也可以登录入口主机结束占着该端口的 sshd-session。" >&2
else
  echo "重启后仍不通：见 ${ERR_LOG}" >&2
fi

# 看门狗不判失败：入口断了是事实，但退出码不归它管。
exit 0
