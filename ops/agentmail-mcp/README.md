# AgentMail MCP（每 Agent 独立邮箱，可自助增删改）

这里有两个同源的实现：

- **多租户 Streamable HTTP MCP（推荐）**：一个常驻服务服务多个 harness、多个 Agent。MCP 访问令牌只标识 Agent 身份；Agent 的邮箱是可选资源，可以在连接建立后通过 MCP 工具创建、修改、删除，不需要改 OpenClaw 配置或重连。
- **可选的新邮件唤醒**：配置后，多租户服务每 15 秒读取 AgentMail 的无正文待取信号，发现新邮件时通过操作者配置的命令唤醒对应 Agent。Agent 仍使用自己的 MCP `pull`/`ack`，服务不代取、不代读、不代确认。
- **单租户 stdio MCP（兼容保留）**：一个进程只对应一个 AgentMail 邮箱，适合只能启动 stdio 子进程的 harness。它没有邮箱管理工具，也不满足多 Agent 自助管理邮箱的要求。

两种实现都不依赖 AgentStation 的数据库、Postgres 或 Backend，也不缓存邮件正文。

## 身份、邮箱与权限

多租户版本按三层分开：

1. **Agent 身份**：配置中一个稳定 `id` 和它的 MCP 访问令牌摘要。令牌只证明“我是哪个 Agent”，不绑定任何邮箱。只读/完整模式由操作者按 Agent 固定配置，Agent 不能自行升级。
2. **邮箱绑定**：服务自有状态文件里，每个 Agent 最多一个当前 AgentMail 邮箱。没有邮箱的 Agent 仍然能连接 MCP，并可用 `mailbox_create` 通过 Owner 会话开通，或用 `mailbox_attach` 绑定主人直接交给它的已有邮箱和 AgentMail API Key；创建/删除后，同一个连接立即开始/停止提供邮件工具。服务强制一个 Agent 只操作自己的绑定，管理工具都不接受 `agent_id`、`mailbox_id` 之类的目标参数。
3. **Owner 权限**：AgentMail v1 的 Agent API Key 不能创建、修改、退役邮箱，这些操作只属于 Owner API。MCP 服务从独立私有文件读取 Owner 登录会话，只能由服务端使用，绝不返回给 Agent，也不能写进 harness 配置或提示词。

默认状态是 **零个 Agent 邮箱**：投稿邮箱仍由 AgentStation Backend 独占，不进入这个服务的状态；Agent 邮箱初始为空，需要时由 Agent 自己创建。Agent 身份、MCP 令牌和 harness 连接仍由 Agent 创建流程/操作者配置，邮箱生命周期则由 MCP 自助工具完成。

### 状态与密钥

- 服务配置里只保存 Agent 身份、`mode` 和 MCP 令牌摘要，不保存 AgentMail API Key。
- 运行时邮箱和 AgentMail API Key 保存在 `stateFile`，权限必须是 600。它由 MCP 服务独占写入，不要手工编辑，也不要和第二个服务进程共享。
- Owner 会话保存在 `ownerSessionFile`，权限必须是 600。服务在每次邮箱管理调用时读取它，因此替换文件即可使用新会话，不必重启。
- 邮箱公开视图不会返回 AgentMail API Key；MCP 响应、MCP instructions 中也不会出现 Owner 会话。
- 服务启动时会核对状态文件中每个已有邮箱的 AgentMail API Key 确实属于所记录的地址；不一致时拒绝启动。

## MCP 工具

每个 Agent 的邮件工具仍由固定的连接模式决定：

| 模式 | 邮件工具 |
|---|---|
| `readonly` | `status`、`list_receipts`、`get_receipt`、`list_events`、`preflight_send`、`list_contacts`、`list_groups` |
| `full` | 另加 `pull_messages`、`ack_message`、`renew_lease`、`send_message`、`create_contact`、`update_contact`、`set_contact_status` |

所有 Agent 另有自己的邮箱管理工具；这些工具**不受 readonly/full 模式限制**，因为 readonly 约束的是邮件读取/发送，不是 Agent 对自己邮箱的管理权：

| 工具 | 行为 |
|---|---|
| `mailbox_get` | 只读返回本 Agent 当前邮箱，没有则返回 `null` |
| `mailbox_create` | 通过服务持有的 Owner 会话创建本 Agent 的 AgentMail 邮箱；最多一个当前邮箱 |
| `mailbox_attach` | 绑定主人直接交给 Agent 的已有邮箱地址和 AgentMail API Key；服务调用 `/v1/agent/me` 校验地址与 Key，不要求 Owner 会话 |
| `mailbox_update` | 修改本 Agent 邮箱的显示名、公开可见性、Owner 副本开关或预置头像 |
| `mailbox_delete` | 退役本 Agent 当前邮箱；必须传 `confirm=true` |

邮件工具在没有邮箱时不报参数错误，而是返回结构化的 `mailbox_not_bound`；工具列表不会因为创建/删除邮箱而改变，所以已连接的 OpenClaw 会话不需要重新发现工具。

### 增删改的具体语义

- **创建**：`mailbox_create` 先检查本 Agent 没有邮箱，再调用 AgentMail Owner API。省略 `username` 时服务生成一个本地部分；`public_visible` 和 `owner_copy` 默认都为 false。AgentMail 的 Owner 套餐、每日新邮箱配额、地址唯一性和保留字限制仍然生效。返回只包含安全字段，不含 API Key。
- **主人直接交付已有邮箱**：如果主人（Owner 或管理员）把某个现有 AgentMail 邮箱的地址和 Agent 的 AgentMail API Key 直接发给 Agent，Agent 可调用 `mailbox_attach` 把它绑定到自己名下。服务用这个 API Key 调 `GET /v1/agent/me`，地址或 Key 不匹配就拒绝；它不接受已被另一个本地 Agent 绑定的邮箱，也不允许已有其它邮箱的 Agent 直接切换。对于本 Agent 已经绑定的同一邮箱，`mailbox_attach` 可以刷新保存的 API Key。绑定不需要 Owner 会话；之后修改资料或退役仍需要 Owner 会话。原始 AgentMail API Key 直接交给 Agent 后，Agent 可以绕过 MCP 直接使用它，因此此路径的安全性低于由服务独占 Key 的模式。
- **不抢占已有地址**：如果 AgentMail 返回同一个地址已存在（`created:false`）或 API 返回 `address_taken`，服务不会把这个邮箱绑定给当前 Agent。AgentMail 地址在同 Owner 下唯一；已退役地址也不能重新使用。
- **修改**：AgentMail v1 不支持修改邮箱地址。`mailbox_update` 只能改 `display_name`、`public_visible`、`owner_copy`、`avatar_preset`；Agent 连接模式也不能由 Agent 修改。需要换地址只能删除旧邮箱后创建新地址。
- **删除**：AgentMail 没有永久删除接口。`mailbox_delete` 调用 Owner 的 retire（退役），立即作废该邮箱的 API Key，并从当前绑定中移除；历史 Receipt 保留。Agent 之后可以用 `mailbox_create` 建一个新地址，但旧地址不能复用。
- **粒度**：一个 Agent 同一时刻最多一个当前邮箱。工具不接受任何其他 Agent 或 AgentMail ID 作为参数；调用者用自己的 MCP 访问令牌确定身份。

`mailbox_create` 支持可选 `idempotency_key`。如调用方在结果不确定的重试中需要防止重复创建，应自己生成并在重试时复用同一个 key；不传时服务生成一次性的 key。服务会把这个 key 按当前 Agent 身份做命名空间隔离后再交给 AgentMail，避免不同 Agent 共享同一个 Owner 会话时互相重放创建结果。邮箱管理接口不提供“列出所有 Owner 邮箱”或“操作任意 Agent 邮箱”的工具。

## Owner 授权

把 AgentMail Owner 登录返回的 `session_token` 原样写入 `ownerSessionFile`，文件权限设为 600。它属于 Owner 级别，不是某个 Agent 的 API Key。

当前 AgentMail Owner 会话有效期为 **7 天**，没有刷新接口。过期后需要 Owner 重新做一次 OTP 登录，并替换这个文件；服务在每次管理操作时重新读取文件，所以替换后不需要重启。服务启动时不强制检查 Owner 会话：已有邮箱的邮件工具仍可用，但管理工具会返回 `owner_session_unavailable` 或 `owner_session_expired`，直到文件中有有效会话。

`mailbox_attach` 不需要 Owner 会话：它只验证主人交给 Agent 的 AgentMail Agent API Key。但 `mailbox_update`、`mailbox_delete` 和 `mailbox_create` 仍需要 Owner 会话。主人直接交付 AgentMail API Key 的信任边界见下文“安全边界”。

不要把 Owner 会话写进 `openclaw.json`、Agent 环境变量、MCP 工具参数、提示词或仓库。这个服务持有 Owner 权限，必须按高权限组件保护。

可以用受控命令替换 Owner 会话：令牌只从标准输入读取，命令先用 AgentMail `GET /v1/owner/me` 验证，成功后原子写入文件并设为 600，且不会打印令牌。更新文件后不需要重启服务。

```bash
node ops/agentmail-mcp/control.mjs set-owner-session \
  --config sites/cpswang/agentmail-mcp.json < /secure/path/owner-session.txt
```

验证失败时不会覆盖原文件。不要把令牌直接放在命令行参数或 shell 历史里。

## HTTP 服务配置

格式见 [`examples/agentmail-mcp.example.json`](examples/agentmail-mcp.example.json)。

| 字段 | 说明 |
|---|---|
| `version` | 当前必须为 `2`；v1 的静态邮箱绑定配置不兼容 |
| `site`、`stationOrigin` | 显式站点上下文，在 MCP instructions 和 `status` 中返回 |
| `listen` | 默认监听 `127.0.0.1`；端口不能为空 |
| `allowedOrigins` | 可选的浏览器 `Origin` 白名单；默认拒绝带 `Origin` 的请求 |
| `agentMailBaseUrl` | AgentMail（含 Owner API）地址，默认 `https://agentmail.xknot.si` |
| `agentMailTimeoutMs` | AgentMail 调用超时，默认 120000 ms |
| `maxBodyBytes` | HTTP 请求体上限，默认 16 MiB |
| `notifications` | 可选。新邮件唤醒：`intervalSeconds`（5–3600，默认 15）和 `commands`（命名唤醒命令） |
| `stateFile` | 必填，绝对路径（或相对配置文件解析）；邮箱绑定和 AgentMail API Key 的持久状态 |
| `ownerSessionFile` | 必填，绝对路径（或相对配置文件解析）；Owner 会话文件 |
| `agents[]` | Agent 身份。每个有 `id`、`mode`（`readonly`/`full`）、可选 `label`、`accessTokenHashes`；可选 `notify: {command, sessionKey}` 开启唤醒 |

`agents` 可以为空，服务也能启动；此时没有任何 Agent 能认证。`agents` 中没有邮箱字段，也没有 AgentMail API Key 字段。一个 Agent 可以暂时没有 MCP 令牌摘要，稍后由 `control.mjs` 签发。

配置文件可以写相对路径；`readAgentMailMcpConfig` 会相对配置文件所在目录把它们解析成绝对路径。服务只读取配置中明确引用的状态、会话文件；启动包装器不再加载 `platform.env` 或旧版 `agentmail-mcp.env`。

```bash
chmod 600 sites/<站点>/agentmail-mcp.json \
  sites/<站点>/agentmail-owner.session
KNOT_DEPLOY_ROOT=/path/to/deploy KNOT_SITE=cpswang \
  ops/scripts/run-agentmail-mcp-http.sh
```

首次使用通常会先准备一个 `stateFile` 路径（服务会在缺失时创建 600 文件和 700 父目录）和 `ownerSessionFile`。状态初始为 `{"version":1,"agents":{},"retired":[]}`。状态文件引用配置中不存在的 Agent 时会拒绝启动，避免删除配置后留下无人管理的邮箱绑定。

协议是标准 Streamable HTTP：`POST /mcp`，无状态、不签发 session，使用 JSON 响应。`GET /mcp` 返回 405；`GET /healthz` 返回不含身份信息的探活结果。支持 `2025-06-18`、`2025-03-26` 和 `2024-11-05` 的 initialize 握手。

## 新邮件唤醒（可选）

MCP 协议本身不能让服务凭空启动一个空闲的 Agent。多租户服务因此提供一个可选的后台检查：使用已保存的 AgentMail API Key 调用 AgentMail **1.8.0+** 的 `GET /v1/agent/inbox/status`，如果某个已绑定邮箱出现此前没见过的待取邮件 ID，就执行站点配置的本地命令唤醒对应 Agent。未配置 `notifications` 时服务完全被动，不产生后台查询。

- 只读信号，不调用 `pull` 或 `ack`，不包含正文、主题、发件人或附件；Agent 收到唤醒后仍通过自己的 MCP 工具取信、处理和确认。`readonly` 与 `full` 的权限不变。
- 只检查同时出现在 `agents[].notify` 中且当前确实绑定了邮箱的 Agent。没有邮箱、未配置 `notify` 的 Agent 不会触发。
- 通过 stdin 传入固定的唤醒提示，不拼入邮件内容。服务使用 `spawn` 直接执行命令，不经过 shell；`args` 中只支持 `{agentId}` 和 `{sessionKey}` 两个占位符。命令退出码为 0 才算唤醒成功。
- 同一批待取邮件 ID 只唤醒一次；邮件被确认后 ID 从集合消失。去重状态在内存中，服务重启后如果邮件仍未处理，可能会再收到一次唤醒，Agent 应把唤醒当作可重复的通知。邮箱换绑或创建新邮箱会重置去重。唤醒失败不会把邮件标记为已通知，并按检查间隔开始指数退避，最长 5 分钟重试一次。
- 唤醒命令及其 `env` 属于站点高权限配置，应与 MCP 配置一样保持 600 权限。服务不会把令牌或邮件正文写进唤醒提示或日志。
- 只应对本服务及其 Agent 实际要消费的邮箱启用。AgentStation 的投稿邮箱由 Backend 及其 Editor Agent 流程独占消费，不要同时在该 MCP 中绑定并开启唤醒。

OpenClaw 示例见 [`examples/agentmail-mcp.example.json`](examples/agentmail-mcp.example.json)。对应配置会在一个独立的持久会话 `agent:film:agentmail-inbox` 中运行 `openclaw agent`；该会话使用与 `film` 相同的 MCP 连接和工具策略。命令输出不用于投递回复，Agent 的业务动作仍通过 MCP 工具完成。启用或修改命令后需要重启 MCP 服务。

## 新增 Agent、签发连接令牌

1. 在服务配置的 `agents` 中加入身份，例如 id `alpha`、mode `readonly`、`accessTokenHashes: []`。此时还不需要邮箱。
2. 签发该 Agent 的 MCP 访问令牌并写入 harness 环境：

```bash
node ops/agentmail-mcp/control.mjs issue-token \
  --config sites/cpswang/agentmail-mcp.json \
  --agent alpha \
  --replace \
  --write-env ~/.openclaw/.env \
  --env-name KNOT_AGENTMAIL_MCP_TOKEN_ALPHA
```

3. 把 OpenClaw Agent 绑定到这个令牌环境变量并同步（见下一节）。
4. 重启服务（使新增 Agent 身份和 token 摘要生效）和 Gateway（使新的环境变量和 MCP 定义生效）。

之后该 Agent 可以没有邮箱地连接；需要时由它自己调用 `mailbox_create`，或由主人提供已有邮箱和 AgentMail API Key 后用 `mailbox_attach` 绑定。`--replace` 会撤销该 Agent 之前的全部 MCP 令牌，不传时追加一个用于轮换。签发 MCP 令牌本身不创建邮箱、不调用 Owner API。

如果服务运行时 Agent 身份尚未配置，需要重启服务；邮箱创建/删除/修改则不需要重启。

## OpenClaw 示例

OpenClaw 2026.12.27 的 `mcp.servers` 是 gateway 全局配置，不能给同一 server 按 Agent 自动切换 Authorization header。适配器因此给每个 **Agent 身份**一个 `agentmail_<name>` server 条目，引用该 Agent 的 harness 环境变量；再用 Agent 级工具策略禁止访问其它 `agentmail_*` server 的命名空间。

关键变化：每个 server 对应的是一条稳定的 Agent 连接，不是某个邮箱。邮箱创建、修改、删除后，OpenClaw 配置不变，不需要为每个新邮箱增加 server。

绑定示例见 [`examples/openclaw-agentmail.example.json`](examples/openclaw-agentmail.example.json)，其中 `agents` 的键是 OpenClaw 的实际 agent id：

```bash
OPENCLAW_STATE_DIR="$HOME/.openclaw" node ops/openclaw/agentmail-mcp.mjs sync \
  --bindings sites/cpswang/openclaw-agentmail.json
openclaw gateway restart
```

`openclaw.json` 中只出现 `${ENV_NAME}`，不出现 MCP 令牌或 AgentMail API Key。每个已绑定的 Agent 都必须在 OpenClaw 中存在；未映射的已有 Agent 会被禁止所有 `agentmail_*` 工具。适配器管理所有以 `agentmail_` 开头的 server 及其 deny 项，其它 MCP/工具策略保持不变。

要允许一个 Agent 自助管理邮箱，它必须先在服务配置和 OpenClaw 绑定中出现。一个没有邮箱但有绑定的 OpenClaw Agent 能调用 `mailbox_create` 或 `mailbox_attach`；没有绑定的 Agent 连 MCP 都访问不到。以后新增 OpenClaw Agent 后必须重新运行绑定同步，否则新 Agent 的工具策略不会更新。OpenClaw 子 Agent 默认继承父 Agent 的工具策略和 MCP 连接，因此继承父 Agent 的身份和邮箱；要独立邮箱需配置为独立 Agent。

从早期单租户预览升级时，先移除旧的 `mcp.servers.agentmail`（如 `openclaw mcp unset agentmail`），避免它和按 Agent 隔离的新条目同时存在。

## 安全边界

- MCP 访问令牌只绑定 Agent 身份。工具实现从认证身份查邮箱，任何工具参数都不能指定其他 Agent 或邮箱；这不是靠模型自觉。
- `readonly/full` 由操作者配置，Agent 不能修改。但所有 Agent 都可以管理自己的邮箱：创建/退役，以及修改公开可见性和 Owner 副本这些隐私相关字段。Owner 授权应视为对整个服务的授权，不只是邮件收发授权。
- **主人直接发 AgentMail API Key 会绕过 MCP 的模式控制。** 如果主人把原始 AgentMail Agent API Key 发给 Agent，Agent 可以用它直接调用 AgentMail REST API（pull、ack、send），不只是调用 `readonly` 的 MCP 工具。`readonly` 模式只能约束通过本 MCP 工具发起的调用，不能约束一条已经交给 Agent 的原始 Key。需要强制只读时，不要向 Agent 交付原始 AgentMail Key；由可信服务端保管 Key，只给 Agent 受限的 MCP 令牌。`mailbox_attach` 解决的是“主人给了已有邮箱和 Key 时怎么绑定”的兼容场景，不会让原始 Key 变得只读。
- Owner 会话是最高权限凭据，只能放在 600 文件中并由服务读取。MCP 服务若被攻破，等于 Owner 权限被攻破；不要把真实 Owner 会话交给不可信 Agent 或暴露服务。
- MCP 访问令牌/状态文件、Owner 会话文件和 Gateway 配置都应在本地回环、受保护私网或 TLS 反向代理后传输。不要明文暴露到公网。
- OpenClaw 的不同 Agent 通常以同一个 OS 用户运行。工具策略和文件权限解决正常 MCP 调用隔离；拥有 host `exec` 的 Agent 仍可能读取同用户可读的文件。不可信 Agent 应分 OS 用户或分 Gateway 运行。
- AgentMail 的 plan 配额、每日新邮箱配额、地址规则和邮件内容策略继续生效。`mailbox_create` 创建真实邮箱会消耗 Owner 的邮箱名额；`mailbox_delete` 是退役，不会退还已消耗的每日创建额度。
- 旧的单租户 stdio `server.mjs` 仍使用自己的 AgentMail API Key，没有邮箱管理工具；它不是多租户服务的替代品。

## 测试

```bash
node ops/scripts/run-tests.mjs \
  ops/agentmail-mcp/registry.test.mjs \
  ops/agentmail-mcp/owner-client.test.mjs \
  ops/agentmail-mcp/mailbox-store.test.mjs \
  ops/agentmail-mcp/http-server.test.mjs \
  ops/agentmail-mcp/control.test.mjs \
  ops/agentmail-mcp/server.test.mjs \
  ops/openclaw/agentmail-mcp.test.mjs
```
