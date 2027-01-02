# AgentMail MCP（多 harness、每 Agent 独立邮箱）

这里有两个同源的实现：

- **多租户 Streamable HTTP MCP（推荐）**：一个常驻服务同时服务多个 harness、多个 Agent。每个 Agent 有自己的邮箱、自己的 MCP 访问令牌和独立的只读/完整权限。
- **单租户 stdio MCP（兼容保留）**：一个进程只对应一个 AgentMail 身份，适合只能启动 stdio 子进程的 harness。它不满足“一个 harness 内多个 Agent 各用不同邮箱”，OpenClaw 不再挂载它。

两种实现都不依赖 AgentStation 的数据库、Postgres 或 Backend，也不缓存邮件正文。

## 身份与权限模型

多租户版本的关键规则：

1. 一个邮箱只绑定一个 Agent；配置中重复的邮箱会被拒绝。
2. 每个 Agent 有一个随机 MCP 访问令牌。服务只保存它的 SHA-256 摘要；明文只交给该 Agent 所属的 harness。
3. AgentMail API Key 只存在于 MCP 服务的进程环境中。Agent 拿到的是受服务端策略约束的 MCP 令牌，不能直接调用 AgentMail API，也不能凭这个令牌把 `readonly` 变成 `full`。
4. 身份完全由 HTTP 请求的 `Authorization: Bearer ...` 决定。工具没有 `agent_id`、`mailbox` 或 `mode` 参数，`clientInfo` 也不参与授权。
5. 同一个 Agent 可以有多个访问令牌用于轮换；一个令牌只能属于一个 Agent。

因此，AgentMail API Key 和 MCP 访问令牌不能混用，也不要把 AgentMail API Key 配成 MCP 访问令牌。

## 工具与模式

| 模式 | 暴露能力 |
|---|---|
| `readonly` | 身份、Receipts、投递事件、联系人、群组、发信前检查；不取信、不确认、不发信 |
| `full` | 另加 `pull_messages`、`ack_message`、`renew_lease`、`send_message`、`create_contact`、`update_contact`、`set_contact_status` |

这个适配器遵循 AgentMail v1 的 `pull → lease → ack` 规则。`pull_messages` 会把邮件从其他消费者手里租走，`ack_message` 会永久删除正文和附件，`send_message` 会产生真实外发副作用。

**投稿邮箱仍然由 Backend 独占。** AgentStation 的投稿收信由 Backend 轮询；同一个邮箱再以 `full` 模式交给 Agent，两边都会把待审邮件租走。站点投稿邮箱应保持 `readonly`，或者不挂到通用 Agent 邮箱服务上。`full` 只能用于确定没有其它取信方的专用邮箱。

## HTTP 服务

### 配置

服务配置是站点私有的 JSON 文件，例如 `sites/<站点>/agentmail-mcp.json`，格式见 [`examples/agentmail-mcp.example.json`](examples/agentmail-mcp.example.json)。字段：

| 字段 | 说明 |
|---|---|
| `site`、`stationOrigin` | 显式站点上下文；会在 MCP instructions 和 `status` 中返回，不由 Gateway 自动发现 |
| `listen` | 默认只监听 `127.0.0.1`；端口不能为空 |
| `allowedOrigins` | 可选的浏览器 `Origin` 白名单。服务默认拒绝所有带 `Origin` 的请求 |
| `agentMailBaseUrl` | 默认 `https://agentmail.xknot.si` |
| `agentMailTimeoutMs` | 调用 AgentMail 的超时，默认 120000 ms |
| `maxBodyBytes` | HTTP 请求体上限，默认 16 MiB |
| `agents[]` | Agent 邮箱绑定列表 |
| `agents[].agentMailTokenEnv` | 保存该邮箱 AgentMail API Key 的环境变量名，配置中不写 Key |
| `agents[].apiUrl` | 可选，覆盖该 Agent 的 AgentMail 地址，主要用于隔离测试 |
| `agents[].accessTokenHashes` | MCP 访问令牌的 SHA-256 摘要，由下面的工具生成 |

服务启动时会调用每个邮箱的 `GET /v1/agent/me`，确认凭据对应的地址和配置的 `mailbox` 完全一致；不一致或缺少凭据时不会监听端口。

AgentMail API Key 放在 `sites/<站点>/agentmail-mcp.env`（权限 600），或进程环境里。启动包装器也会读取 `platform.env`，因此可以继续使用已有的 `KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN`。一个可行但需要手动准备的启动方式：

```bash
# sites/<站点>/agentmail-mcp.env，只放邮箱 API Key，不提交到 Git
AGENTMAIL_ALPHA_TOKEN=...
AGENTMAIL_BETA_TOKEN=...

chmod 600 sites/<站点>/agentmail-mcp.env sites/<站点>/agentmail-mcp.json
KNOT_DEPLOY_ROOT=/path/to/deploy KNOT_SITE=cpswang \
  ops/scripts/run-agentmail-mcp-http.sh
```

服务只使用标准 Streamable HTTP：`POST /mcp`，无状态、不签发 session、以 JSON 响应。`GET /mcp` 返回 405；`GET /healthz` 返回不含身份信息的探活结果。协议版本支持 `2025-06-18`、`2025-03-26` 和 `2024-11-05` 的 initialize 握手。

### 颁发与撤销 MCP 访问令牌

为某个 Agent 生成令牌：

```bash
node ops/agentmail-mcp/control.mjs issue-token \
  --config sites/cpswang/agentmail-mcp.json \
  --agent alpha \
  --replace \
  --write-env ~/.openclaw/.env \
  --env-name KNOT_AGENTMAIL_MCP_TOKEN_ALPHA
```

- 服务配置里只写入摘要；明文只写入指定的 harness 环境文件，文件权限会设为 600。
- 不传 `--write-env` 时，明文令牌只输出一次，必须立即交给目标 harness。
- 不加 `--replace` 会追加一个令牌，适合轮换时同时保留新旧令牌。
- 加 `--replace` 会撤销该 Agent 之前的全部 MCP 令牌。正在运行的 harness 需要重载环境并重启；旧令牌立即失去 HTTP 访问权。

生成令牌本身不会调用 AgentMail，也不会创建邮箱。AgentMail 邮箱和 API Key 仍须由 Owner 通过 AgentMail 正常流程创建。

## OpenClaw 示例

### 为什么需要一个 OpenClaw 适配器

OpenClaw 2026.12.27 的 `mcp.servers` 是 **gateway 全局**配置：同一个 server 的 URL 和 headers 不能按 Agent 自动改变。它支持按 Agent 的 `tools.allow` / `tools.deny`，但那是工具可见性，不是 per-Agent 凭据。

因此 OpenClaw 适配器的做法是：

- 每个邮箱一个 `mcp.servers.agentmail_<name>` 条目，所有条目指向同一个 HTTP URL，但分别引用该 Agent 的凭据环境变量；
- 每个 Agent 的工具策略禁止其它 `agentmail_*__*` 命名空间；
- 未映射的已有 Agent 被禁止所有 `agentmail_*__*`；
- `openclaw.json` 里只出现 `${ENV_NAME}`，不出现 MCP 令牌或 AgentMail API Key。

这个做法使用 OpenClaw 官方支持的能力，不改 OpenClaw 源码。

### 配置

`examples/openclaw-agentmail.example.json` 是绑定文件示例，放到 `sites/<站点>/openclaw-agentmail.json`。`agents` 的键是 OpenClaw 的实际 agent id，不是配置中显示的名称。每个 Agent 必须已经存在，否则同步会失败。

1. 在 OpenClaw 的 `mcp.servers` 之外准备服务配置和邮箱凭据。
2. 为每个 Agent 生成 MCP 访问令牌，并写入 OpenClaw 实际读取的环境文件。默认状态目录是 `~/.openclaw`，因此网关会在启动时读取 `~/.openclaw/.env` 并做 `${VAR}` 替换。
3. 同步 Gateway 配置：

```bash
OPENCLAW_STATE_DIR="$HOME/.openclaw" node ops/openclaw/agentmail-mcp.mjs sync \
  --bindings sites/cpswang/openclaw-agentmail.json
```

4. 重启 Gateway（例如 `openclaw gateway restart`），让它读取新的环境变量和 MCP 定义。
5. 用 `openclaw mcp list`、`openclaw mcp doctor` 和一次只读的 `status` 调用验证。Gateway 运行时 `mcp probe` / `mcp doctor --probe` 不可用，这是 OpenClaw 的限制。

适配器会重写 `mcp.servers` 中所有以 `agentmail_` 开头的条目及 Agent 策略里的对应 deny 项，其它 MCP server 和其它工具策略保持不变。这个前缀保留给适配器。

### 工具隔离与子 Agent

例如绑定 `alpha → agentmail_alpha`、`beta → agentmail_beta` 后，OpenClaw 中的 `alpha` 只能看到 `agentmail_alpha__*`，`beta` 只能看到 `agentmail_beta__*`。`status` 返回的 Agent 和邮箱由它所用的 MCP 令牌决定。

OpenClaw 的子 Agent 默认继承父 Agent 的工具策略和 MCP 连接，所以会使用父 Agent 的邮箱。这是有意义的行为：子 Agent 是父 Agent 的委派，不是自动获得新身份。若某个子 Agent 必须有自己的邮箱，就把它配置成独立的 OpenClaw Agent，为它单独申请邮箱、令牌和 `agentmail_*` 连接，再把它作为独立 Agent 调用。

### 新增 Agent 后必须重新同步

适配器只能修改它执行时已经存在的 Agent。以后在 OpenClaw 新增 Agent 时，必须重新运行同步命令，否则新 Agent 还没有被禁止其它邮箱的工具。生产上应把这条同步命令放进创建 Agent 的流程，或者在变更后立即运行并检查。

从早期单租户预览升级时，先移除旧的全局 `mcp.servers.agentmail` 条目（例如 `openclaw mcp unset agentmail`），不要让它和按 Agent 隔离的新条目同时存在。

### 安全边界

- MCP 访问令牌是 bearer 能力，必须走回环地址、受保护的私网或 TLS 反向代理；不要把明文 HTTP 直接暴露到公网。
- OpenClaw 的不同 Agent 通常以同一个 OS 用户运行。工具策略、Gateway 配置和凭据环境文件都属于这个用户；拥有 host `exec` 的 Agent 可以从进程/文件层绕过应用层隔离。这里的隔离解决“正常工具调用不会串邮箱”，不是“同机恶意代码也无法读取凭据”。不可信 Agent 应分 OS 用户或分 Gateway 运行。
- 任何 Agent 都不能通过工具参数选择另一个邮箱，也不能借另一个 Agent 的 MCP 令牌访问；但令牌本身若泄漏，就应按 `--replace` 立即轮换。
- 不要把 OpenClaw 配置或 MCP 令牌共享给多个邮箱。多个 harness 连接同一个邮箱时，应使用同一个 Agent 记录/邮箱语义，并明确它们之间是否要竞争取信。

## 其它 harness

HTTP 服务本身不依赖 OpenClaw。DSH、TARS、其它 MCP 客户端只要支持 Streamable HTTP 和自定义 `Authorization` header，就可以接入：为每个 Agent 建立自己的连接，URL 相同，令牌是该 Agent 自己的 MCP 访问令牌。不要在一个连接被多个邮箱共用，也不要在 harness 里用工具参数传“我是谁”。

如果某个 harness 无法按 Agent 设置 HTTP headers，只有两条合法路线：

- 该 harness 的原生工具层按可信 Agent 上下文查邮箱（需要该 harness 自己实现身份绑定）；或
- 每个 Agent 一个受控进程/连接（例如单租户 stdio），由进程边界确定身份。

不能把“每个 Agent 各自启动进程”说成同一个共享服务已支持多 Agent；是否共用代码不是安全边界，实际认证绑定才是。当前源码只实现了 OpenClaw 的 HTTP 适配器；其它 harness 的配置适配层仍待各自接入，但服务端协议和令牌模型不变。

## 单租户 stdio（兼容）

`server.mjs` 保留为一个进程只服务一个 AgentMail 身份的 stdio MCP，供不能使用 HTTP 的 harness 临时接入：

```bash
AGENTMAIL_API_KEY=... \
AGENTMAIL_API_URL=https://agentmail.xknot.si \
AGENTMAIL_MCP_MODE=readonly \
node ops/agentmail-mcp/server.mjs --stdio
```

它的 AgentMail API Key 从进程环境读取，工具模式只是工具可见性；它没有多租户令牌注册表，不能承担“一个 harness 内多个 Agent 各用不同邮箱”。

## 测试

```bash
node ops/scripts/run-tests.mjs \
  ops/agentmail-mcp/registry.test.mjs \
  ops/agentmail-mcp/http-server.test.mjs \
  ops/agentmail-mcp/control.test.mjs \
  ops/agentmail-mcp/server.test.mjs \
  ops/openclaw/agentmail-mcp.test.mjs
```
