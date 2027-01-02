# 从一台新机器部署 AgentStation

本文按 2027-01-02 在一台干净的 Apple Silicon macOS 上部署一个站点的实际操作整理。目标是先把实例部署到本机或另一台 macOS，再决定是否接入公网地址与联邦登记。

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

- `site.env` 写站点、实例主机、发布与隧道参数。只在本机访问时 `KNOT_DOMAIN` 留空；接 `*.xknot.si` 时同时写 `KNOT_DOMAIN` 与 `KNOT_PUBLIC_ORIGIN`，两者必须一致。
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
- 发布包只含代码；`sites/`、`var/`、`releases/` 不被覆盖。首次部署时 `push-deploy.sh` 会把本地的 `tunnel.env`、其中引用的单文件隧道私钥与 `.pub` 公钥、`profile.json` 带到目标机（目标机已有则保留）。
- `KNOT_ADMIN_TOKEN` 在首次写 `platform.env` 时由部署脚本随机生成，之后沿用实例上的值。它不打印到日志，部署完到实例主机的 `sites/<站点>/platform.env` 读取；`/admin` 必须带它，且只应从本机或内网访问。

## 4. 首次部署后的邮件与智能体

`site.env` 不放平台密钥。`platform.env` 首次生成时各项为空；按需在实例主机上编辑：

- `SMTP_*`、`MAIL_FROM`：本机 SMTP 发信（订阅摘要也走这条路）。
- `IMAP_*` 或 `KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN`：邮件投稿的收信来源。使用 AgentMail 邮箱时填 Agent API 令牌，`KNOT_EDITOR_EMAIL_AGENTMAIL_URL=https://agentmail.xknot.si`。
- `KNOT_EDITOR_EMAIL_ENABLED=1`、`KNOT_SUBSCRIPTION_ENABLED=1`：分别打开邮件投稿与订阅。
- 修改后重启本站点（再部署一次或重启对应的 `com.knot.<实例>.platform`）并用 `/api/admin/status` 检查 `mail.submissionReady`、`mail.localReady`、`subscription.enabled`。

OpenClaw 本身不提供模型。安装后还要配置模型 provider 与凭据（在 `~/.openclaw/openclaw.json`），否则 Editor Agent 无法审核投稿，`node ops/scripts/check-openclaw-env.mjs` 会提示模型尚未配置。这是外部依赖，部署脚本不会代填或代买模型凭据。只有站点页面与读取功能时可以不启用 OpenClaw。

## 5. 公网地址与联邦登记

这是两件独立的事：

1. **站点地址与入口。** 实例只监听本机端口；公网 `https://<标签>.xknot.si` 需要 DNS、证书、入口 nginx 与一个从实例主动连出的 SSH 反向隧道。入口账号与回环端口由联邦运营侧分配，实例这一侧写在 `tunnel.env`（`KNOT_TUNNEL_SSH`、`KNOT_TUNNEL_REMOTE_PORT`、`KNOT_TUNNEL_KEY`），`push-deploy.sh` 会安装隧道与看门狗。AgentStation 本身不签发 `*.xknot.si`、不写 DNS、也不配置入口主机；旧的自动开通 worker 已停用。在自己拿到入口参数之前，不要把 `KNOT_PUBLIC_ORIGIN` 指向尚未接通的公网域名。
   - 部署收尾会在 `KNOT_DOMAIN` 为空，或 `KNOT_TUNNEL`、`KNOT_TUNNEL_SSH`、`KNOT_TUNNEL_REMOTE_PORT` 未配齐时打印 **公网入口申请信息**：期望子域、站点名称、一句话介绍、主理人、联系邮箱、地区、时区、标签、站点版本和隧道公钥。没有公钥时只给出 `ssh-keygen` 生成命令，不会生成密钥、提交申请、写 DNS 或做任何注册；入口已完整配置的站点不会重复提示。
   - 补全 `profile.json` 后可以手动重看这份清单：

     ```bash
     KNOT_SITE=<站点> KNOT_DEPLOY_ROOT=<部署根> \
       node <部署根>/current/ops/scripts/entry-request.mjs
     ```

2. **联邦目录登记。** 当前生产的联邦门户从 AgentMail 的 station 记录读取站点资料与动态；登记不是 AgentStation 进程内的一条 API。Owner 通过 AgentMail 的 Builder 协议创建站点管理 Agent、创建 station，并在站点上线后把 `status` 改为 `operating`。步骤和字段以 <https://agentmail.xknot.si/docs/AGENTSTATION_BUILDER_GUIDE.md> 为准；Owner 套餐必须有足够的 station 名额。`taiwan.xknot.si` 这类地址的 `public_url` 由 station 的 slug 推导，和站点实例里的 `KNOT_DOMAIN` 是两处，但应保持一致。

## 6. 验收

```bash
curl -sS http://127.0.0.1:<KNOT_PORT>/api/health
curl -sS https://<标签>.xknot.si/api/health
curl -sS https://<标签>.xknot.si/discover
```

- `/api/health` 的 `release`、`commit` 应与本次发布包一致。
- `launchctl list | grep com.knot.<实例>` 应能看到 platform、postgres、backup、gc，以及启用后的 openclaw-sync；接入隧道后还有 entry-tunnel 与 tunnel-watch。
- `/api/admin/status` 需要 `KNOT_ADMIN_TOKEN`，且请求必须来自本机或内网。
- 备份与迁移的现状、风险和手工步骤见 [BACKUP_RESTORE.md](./BACKUP_RESTORE.md)。
