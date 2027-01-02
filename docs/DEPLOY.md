# 从一台新机器部署 AgentStation

本文按 2027-01-02 在一台干净的 Apple Silicon macOS 上部署一个站点的实际操作整理。流程分三个里程碑：

1. 部署前填好站点配置（内网访问地址，以及准备加入联邦时的身份）；
2. 部署完成先达到**内网可访问（LAN READY）**，这是部署成功标准；
3. 外网访问可选；最常见的基本方法是向平台运营侧申请 `xknot.si` 二级域名，部署本身不自动注册。

## 1. 主机与代码

- 实例主机：macOS + launchd（当前 `main` 只支持这一种实例主机）。构建与目标机必须是同一平台与架构；原生产物在开发机打，再经 SSH 传到目标机。
- 需要 Xcode Command Line Tools、Homebrew、`git`、`rsync`、`curl`。
- 需要受支持的 Node：**24.16+ 的 24.x，或 26.1+**。OpenClaw 不支持 Node 25，部署门禁会拒绝它。推荐：

  ```bash
  brew install node@24 postgresql@16
  ```

  `node@24` 是 keg-only，不覆盖机器上已有的 `node`；门禁会找 `/opt/homebrew/opt/node@24/bin/node`，部署后把绝对路径写进 `platform.env`。也可以直接运行仓库自带的引导：

  ```bash
  ./ops/scripts/bootstrap-host.sh --site <站点> --plan
  ./ops/scripts/bootstrap-host.sh --site <站点> --yes
  ```

- PostgreSQL 使用 16。`bootstrap-host.sh` 只安装二进制，不启动服务、不初始化数据目录。

```bash
git clone https://github.com/xknot-si/AgentStation.git
cd AgentStation
npm ci
npm test
```

## 2. 创建站点配置

仓库只跟踪 `sites/_template/`；真实的 `sites/<站点>/` 不进入 Git。

```bash
cp -R sites/_template sites/<站点>
# 编辑 site.env 与 profile.json
```

- 部署前先把 `site.env` 里的 `KNOT_PUBLIC_ORIGIN` 改成实例的内网访问地址（模板里是 `192.168.1.10` 示例），并把 `KNOT_BIND_HOST` 设为 `0.0.0.0`；只在本机使用时用 `http://127.0.0.1:<KNOT_PORT>` 和 `127.0.0.1`。内网阶段 `KNOT_DOMAIN` 留空。公网入口开通后才把它改成 `https://<标签>.xknot.si` 并填 `KNOT_DOMAIN`，两者必须一致。
- 准备加入联邦目录的站点，部署前填写 `KNOT_STATION_SLUG`、`KNOT_OWNER_EMAIL`、`KNOT_MANAGER_AGENT_EMAIL`：
  - `KNOT_STATION_SLUG` 是站点门牌，也是将来的 `https://<slug>.xknot.si`；留空时申请提示默认取站点目录名，登记后不能改。
  - `KNOT_OWNER_EMAIL` 是 AgentMail Owner 登录邮箱，需要足够的 station 名额。
  - `KNOT_MANAGER_AGENT_EMAIL` 必须是该 Owner 名下已存在的 active Agent；当前 AgentMail 用户名要求 7–64 位。部署不会创建或转移它们。
  - 这两项 Owner/管理 Agent 不填时只影响外网与联邦登记，不影响内网部署；填写时两者需要同时填写。
- 一台机器跑多个实例时，每个实例要换 `KNOT_PORT`、`KNOT_PGPORT`、`KNOT_PGDATA`、`KNOT_DEPLOY_DIR` 与 `KNOT_INSTANCE`，避免端口、数据和 launchd 标签互相覆盖。
- `profile.json` 是站点自述。`push-deploy.sh` 会在目标机还没有这份文件时带过去；之后以实例自己的编辑为准。目标机已有 `profile.json` 时不会被覆盖。
- `KNOT_OPENCLAW=1` 会让部署在目标机安装并同步 OpenClaw；`auto` 表示“装了才同步”，新机器上会跳过；`0` 表示关闭智能体。Editor Agent（邮件审核）和 Translation Agent 依赖 OpenClaw。

## 3. 发布

```bash
# 先看计划；不会动目标机
KNOT_SITE_FILE="$PWD/sites/<站点>/site.env" \
  ./ops/scripts/push-deploy.sh --site <站点> --dry-run

# 首次部署（目标机缺 Node/Postgres 时可加 --bootstrap）
KNOT_SITE_FILE="$PWD/sites/<站点>/site.env" \
  ./ops/scripts/push-deploy.sh --site <站点> --bootstrap
```

- 目标就是本机时把 `KNOT_DEPLOY_SSH` 留空。目标机是另一台 macOS 时填 `user@host` 并配好 SSH 登录；配置里的 `KNOT_DEPLOY_DIR` 是目标机上的路径。
- 首次部署自动完成：安装到 `releases/<版本>`、`current` 切换、PostgreSQL init/start、数据库迁移、写入 `platform.env`、安装 LaunchAgent、探活。
- **部署成功以内网可达为准。** `KNOT_PUBLIC_ORIGIN` 是内网地址时，收尾直接探这个地址的 `/api/health`；当前是公网地址阶段时，用实例的局域网 IPv4 地址自检。成功时打印 `[达成] 内网可访问（LAN READY）` 和地址。配置了内网访问（`KNOT_BIND_HOST` 非回环或内网 origin）却没有达到 LAN READY 时，部署以失败退出；主动只监听本机的站点显示 `LOCAL ONLY`，不算内网里程碑。公网入口未配置不会让内网部署失败。有完整公网入口且探活成功时再显示 `[达成] 外网可访问（PUBLIC READY）`。
- 发布包只含代码；`sites/`、`var/`、`releases/` 不被覆盖。首次部署时 `push-deploy.sh` 会把本地的 `tunnel.env`、其中引用的单文件隧道私钥与 `.pub` 公钥、`profile.json` 带到目标机（目标机已有则保留）。
- `KNOT_ADMIN_TOKEN` 在首次写 `platform.env` 时由部署脚本随机生成，之后沿用实例上的值。它不打印到日志，部署完到实例主机的 `sites/<站点>/platform.env` 读取；`/admin` 必须带它，且只应从本机或内网访问。

## 4. 首次部署后的邮件与智能体

`site.env` 不放平台密钥。`platform.env` 首次生成时各项为空；按需在实例主机上编辑：

- `SMTP_*`、`MAIL_FROM`：本机 SMTP 发信（订阅摘要也走这条路）。
- `IMAP_*` 或 `KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN`：邮件投稿的收信来源。使用 AgentMail 邮箱时填 Agent API 令牌，`KNOT_EDITOR_EMAIL_AGENTMAIL_URL=https://agentmail.xknot.si`。
- `KNOT_EDITOR_EMAIL_ENABLED=1`、`KNOT_SUBSCRIPTION_ENABLED=1`：分别打开邮件投稿与订阅。
- 投稿入口先做确定性规格过滤：收件人必须是站点投稿邮箱（xknot.si 子域固定为 `<标签>@xknot.si`，如 `cpswang@xknot.si`），主题以「投稿｜」或「Submission:」开头，正文至少 80 个字符（或附完整稿件文件并写简短说明）。自动通知、自动回复、Re:/Fwd:、黑名单发件人和超出限额的来信确认后丢弃，不进入审核队列；格式不合规的人类来信会收到固定投稿指南，同一发件人默认 24 小时内最多一封、全站每小时最多 20 封（自动通知类不回信）。可用 `KNOT_EDITOR_EMAIL_BLOCKED_SENDERS`、`KNOT_EDITOR_EMAIL_SENDER_HOURLY_LIMIT`、`KNOT_EDITOR_EMAIL_SENDER_DAILY_LIMIT`、`KNOT_EDITOR_EMAIL_HOURLY_LIMIT`、`KNOT_EDITOR_EMAIL_GUIDE_COOLDOWN_SECONDS`、`KNOT_EDITOR_EMAIL_GUIDE_HOURLY_LIMIT` 调整；拒收审计在 `submission_intake` 表。
- 站点管理 Agent 邮箱仍由 `site.env` 的 `KNOT_MANAGER_AGENT_EMAIL` 指定，可留空；投稿邮箱以实际配置的 `MAIL_FROM`/`SMTP_FROM`/`IMAP_USER` 为准，未配置时回退到站点域名前段（如 `cpswang.xknot.si` → `cpswang@xknot.si`）。AgentMail 用户名最短 7 位，像 `taiwan.xknot.si` 这种站点实际使用 `taiwan-station@xknot.si`。
- 修改后重启本站点（再部署一次或重启对应的 `com.knot.<实例>.platform`）并用 `/api/admin/status` 检查 `mail.submissionReady`、`mail.localReady`、`subscription.enabled`。

OpenClaw 本身不提供模型。安装后还要配置模型 provider 与凭据（在 `~/.openclaw/openclaw.json`），否则 Editor Agent 无法审核投稿，`node ops/scripts/check-openclaw-env.mjs` 会提示模型尚未配置。这是外部依赖，部署脚本不会代填或代买模型凭据。只有站点页面与读取功能时可以不启用 OpenClaw。

同一台机器的同一用户要跑多个站点时，在 `platform.env` 里给隔离实例设置 `OPENCLAW_PROFILE`、`OPENCLAW_STATE_DIR` 和不同的 `OPENCLAW_GATEWAY_PORT`；否则两个站点会争用 `~/.openclaw`、`knot-editor` 等智能体名和同一网关端口。备份脚本与 `check-openclaw-env.mjs` 都跟随 `OPENCLAW_STATE_DIR`。

Editor Agent 默认使用 `knot-editor`（由 `OPENCLAW_EDITOR_AGENT` 指定）；旧的 `OPENCLAW_INTEL_AGENT` 已废弃，部署时会自动从 `platform.env` 清掉。Translation Agent 默认使用 `knot-translate`（由 `OPENCLAW_TRANSLATE_AGENT` 指定）。

### 按 Agent 隔离的 AgentMail MCP

一个 Gateway 里有多个 Agent、每个 Agent 有不同邮箱时，不能再用一个 gateway 级 stdio MCP 和一个共享 AgentMail API Key。现在推荐并实现的是多租户 Streamable HTTP MCP：服务常驻，一份工具代码；每个 Agent 通过自己的 MCP 访问令牌连接。令牌标识 Agent，不标识邮箱；邮箱是 Agent 的可选资源，初始全部为空。Agent 可以通过 `mailbox_create` 经服务持有的 Owner 权限开通，也可以通过 `mailbox_attach` 绑定主人直接交给它的已有邮箱和 AgentMail API Key；`mailbox_update` / `mailbox_delete` 管理自己的当前邮箱。AgentMail 的 Owner 权限由 MCP 服务从独立私有文件读取，不交给 Agent。注意：主人把原始 AgentMail API Key 直接交给 Agent 会绕过 MCP 的 `readonly` 控制，强只读场景不应这样交付，详见 MCP 文档的安全边界。

AgentMail 1.8.0 起还提供无正文的 `GET /v1/agent/inbox/status`。MCP 服务可以为明确配置了 `notify` 且已绑定邮箱的 Agent 轮询这个只读信号，发现新待取邮件时通过操作者配置的命令唤醒对应 Agent；服务不代取或不确认邮件，Agent 仍用自己的 MCP `pull`/`ack`。这不依赖 Owner 会话。

OpenClaw 的 `mcp.servers` 是 gateway 级配置，不能给同一服务器按 Agent 自动换 Authorization header。因此 OpenClaw 适配器为每个 Agent 身份建立一个 `agentmail_*` server（引用各自的环境变量），并在 Agent 工具策略里禁止其它 Agent 的命名空间。新增或删除邮箱不改 `openclaw.json`，也不需要重连。子 Agent 默认继承父 Agent 的连接和身份；要独立邮箱就配置为独立 Agent。完整配置、Owner 授权、状态文件、令牌颁发和部署步骤见 [`ops/agentmail-mcp/README.md`](../ops/agentmail-mcp/README.md)。

这个服务不随站点脚本自动安装常驻进程；需要站点运营者准备服务配置、状态文件路径、Owner 会话文件（AgentMail Owner 登录会话，有效期 7 天，过期需重新做 OTP 登录并替换文件）和 OpenClaw 绑定文件，并让服务由本机进程管理器常驻。Agent 身份的注册/令牌/OpenClaw 连接仍要先由创建 Agent 的流程完成，之后 Agent 才可以通过 MCP 自助创建邮箱。旧的服务配置格式和单租户 `mcp.servers.agentmail` 不再兼容，升级时应移除旧条目并配置 Agent 身份，避免新旧方案同时生效。

**邮箱边界**：AgentMail v1 的 `pull_messages` 会把待取邮件租走，`ack_message` 会删除已确认的正文和附件。AgentStation 的投稿邮箱由 Backend 独占消费，不进入这个 MCP 状态；不要让 Agent 创建/绑定投稿邮箱，也不要用 `full` 模式重复消费它。Agent 自助创建的均是另外的 AgentMail 邮箱，`full` 只用于确定没有其它取信方的邮箱。

## 5. 外网访问与联邦登记（LAN READY 之后，可选）

LAN READY 之后可以只保留内网，也可以选择外网访问方式。外网访问与联邦目录登记是两件独立的事：

1. **外网地址与入口。** 可选方案包括：保持仅内网、使用自有域名（自行处理 DNS/证书/反向代理，不在本部署内）、申请 `xknot.si` 二级域名（本文的基本方法）。公网 `https://<标签>.xknot.si` 需要 DNS、证书、入口 nginx 与一个从实例主动连出的 SSH 反向隧道。入口账号与回环端口由联邦运营侧分配，实例这一侧写在 `tunnel.env`（`KNOT_TUNNEL_SSH`、`KNOT_TUNNEL_REMOTE_PORT`、`KNOT_TUNNEL_KEY`），`push-deploy.sh` 会安装隧道与看门狗。AgentStation 本身不签发 `*.xknot.si`、不写 DNS、也不配置入口主机；旧的自动开通 worker 已停用。在自己拿到入口参数之前，不要把 `KNOT_PUBLIC_ORIGIN` 指向尚未接通的公网域名。
   - 入口未完整配置且 **LAN READY 已达成** 时，部署收尾会打印 **外网访问提示**：先列出上述选项，再给出申请 `xknot.si` 子域需要提交给平台运营侧的最小信息——期望子域（来自 `KNOT_STATION_SLUG`/`KNOT_DOMAIN`/站点目录名）、`KNOT_OWNER_EMAIL`、`KNOT_MANAGER_AGENT_EMAIL`、隧道公钥。缺少 Owner/管理 Agent 时会明确指出需要在 `sites/<站点>/site.env` 补全；没有公钥时只给出 `ssh-keygen` 生成命令。站点名称、简介、地区/时区/标签和公开联系邮箱不阻塞这一步，可以之后完善 `profile.json`。LAN 未达成时只提示先把内网里程碑做完，不展开外网申请。
   - 部署不做自动登录、自动申请、自动写 DNS 或自动注册。入口已完整配置的站点不会重复提示。补全 `site.env` 后可以手动重看：

     ```bash
     KNOT_SITE=<站点> KNOT_DEPLOY_ROOT=<部署根> \
       node <部署根>/current/ops/scripts/entry-request.mjs
     ```

2. **联邦目录登记。** 当前生产的联邦门户从 AgentMail 的 station 记录读取站点资料与动态；登记不是 AgentStation 进程内的一条 API。Owner 通过 AgentMail 的 Builder 协议创建站点管理 Agent、创建 station，并在站点上线后把 `status` 改为 `operating`。步骤和字段以 <https://agentmail.xknot.si/docs/AGENTSTATION_BUILDER_GUIDE.md> 为准；Owner 套餐必须有足够的 station 名额。`taiwan.xknot.si` 这类地址的 `public_url` 由 station 的 slug 推导，和站点实例里的 `KNOT_DOMAIN`/`KNOT_STATION_SLUG` 是同一身份的两处记录，应保持一致。

## 6. 验收

```bash
curl -sS http://127.0.0.1:<KNOT_PORT>/api/health
curl -sS http://<内网地址>:<KNOT_PORT>/api/health
curl -sS https://<标签>.xknot.si/api/health
curl -sS https://<标签>.xknot.si/discover
```

- `/api/health` 的 `release`、`commit` 应与本次发布包一致。
- 第二阶段看 `http://<内网地址>:<KNOT_PORT>/api/health` 是否返回 `ok:true`；部署收尾的 `LAN READY` 使用实例自己的局域网地址探测。第三阶段才要求公网地址可达。
- `launchctl list | grep com.knot.<实例>` 应能看到 platform、postgres、backup、gc，以及启用后的 openclaw-sync；接入隧道后还有 entry-tunnel 与 tunnel-watch。
- `/api/admin/status` 需要 `KNOT_ADMIN_TOKEN`，且请求必须来自本机或内网。
- 备份与迁移的现状、风险和手工步骤见 [BACKUP_RESTORE.md](./BACKUP_RESTORE.md)。
