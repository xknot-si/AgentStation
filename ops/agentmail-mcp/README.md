# AgentMail MCP（harness 级）

这是 AgentMail v1 的轻量 stdio MCP 适配器，代码不依赖 AgentStation 的数据库、Postgres 或 Backend。一个 harness（例如一个 OpenClaw Gateway）只挂载一次，下面的所有 Agent 和后续子 Agent 共用同一组工具；不需要每个 Agent 各自启动 watcher、保存一份邮箱状态或复制 API 凭据。

## 模式

| `AGENTMAIL_MCP_MODE` | 暴露能力 |
|---|---|
| `readonly` | 身份、Receipts、投递事件、联系人、群组、发信前检查；不取信、不确认、不发信 |
| `full` | 另加 `pull_messages`、`ack_message`、`renew_lease`、`send_message`、`create_contact`、`update_contact`、`set_contact_status` |

AgentStation 通过 `platform.env` 的 `KNOT_AGENTMAIL_MCP` 选择 `off` / `readonly` / `full`。默认是 `off`。`ensure-openclaw.sh` 把启动器和非机密站点信息写到 OpenClaw 的 gateway 级 `mcp.servers.agentmail`；OpenClaw 里的所有 Agent 继承这个 MCP。变更模式或升级后会按 OpenClaw 的配置变更流程重启 Gateway。

## 工具

- 只读：`status`、`list_receipts`、`get_receipt`、`list_events`、`preflight_send`、`list_contacts`、`list_groups`
- 完整模式追加：`pull_messages`、`ack_message`、`renew_lease`、`send_message`、`create_contact`、`update_contact`、`set_contact_status`

这个适配器遵循 AgentMail v1 的 `pull → lease → ack` 规则，没有自定义的持久邮箱、文件夹或搜索缓存。`pull_messages` 会把邮件从其他消费者手里租走，`ack_message` 会永久删除正文和附件，`send_message` 会产生真实外发副作用。

## 配置与安全

- `AGENTMAIL_API_URL`：默认 `https://agentmail.xknot.si`
- `AGENTMAIL_API_KEY`：Agent API Key
- `AGENTMAIL_MCP_MODE`：`readonly`（默认）或 `full`
- `AGENTMAIL_STATION_NAME`、`AGENTMAIL_STATION_ORIGIN`：显式绑定的站点上下文
- `AGENTMAIL_MCP_RELEASE`：仅用于让配置在版本变更时刷新

AgentStation 的挂载方式通过 `ops/scripts/run-agentmail-mcp.sh` 启动：它从 `platform.env` 读取现有的 `KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN`，API Key 不进入 `openclaw.json`、命令行参数、技能或提示词。

**不要把 Backend 正在轮询的投稿邮箱以 `full` 模式再交给 Agent 使用。** 两个消费者各自 `pull` 会把待审邮件分走。AgentStation 的站点投稿收信由 Backend 独占，所以站点 harness 在未拆分专用邮箱前只能使用 `readonly`。后续如果把邮箱所有权限集中到单一服务，再评估 `full`。

## 站点的自知与边界

当前 OpenClaw Gateway 本身没有“某个 AgentStation 挂在我这里”的对象或注册表，只有 Agent 列表、提示词和工作区。站点绑定是部署配置给的：`AGENTMAIL_STATION_NAME` / `AGENTMAIL_STATION_ORIGIN` 让这个 MCP 进程明确所属站点，并在 `status` 工具结果和 MCP instructions 里返回。它不是从 Gateway 自动发现的。

OpenClaw 以外的 harness 也可以直接启动它：

```bash
AGENTMAIL_API_KEY=... \
AGENTMAIL_API_URL=https://agentmail.xknot.si \
AGENTMAIL_MCP_MODE=readonly \
node ops/agentmail-mcp/server.mjs --stdio
```

## 测试

```bash
node ops/scripts/run-tests.mjs \
  ops/agentmail-mcp/server.test.mjs \
  ops/openclaw/apply-config.test.mjs
```
