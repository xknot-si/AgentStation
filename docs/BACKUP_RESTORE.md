# 备份与迁移：现状、风险与手工步骤

本文说明当前仓库提供的备份能力，以及把站点迁到另一台 macOS 时还需要人工完成的事情。**当前没有自动恢复命令，也没有一键迁移命令。**

## 1. 已经具备

`ops/scripts/backup-knot.sh` 生成 `$KNOT_BACKUP_DIR/knot-<YYYYMMDD-HHMMSS>/`：

| 内容 | 说明 |
|---|---|
| `knot.dump` | `pg_dump -Fc`；脚本用 `pg_restore --list` 做过可读性校验，并记录数据库 sha256 |
| `uploads/` | 上传原件、转写、公开快照；排除 `tmp/` 与可再生成的 `derived/display`、`derived/packets`、`derived/shares` |
| `sites/` | 整个 `sites/`：`site.env`、`platform.env`、`profile.json`、智能体凭据、`xknot.env`、`tunnel.env`、隧道私钥、`pg-knot-password` 等 |
| `openclaw/` | `openclaw.json`、凭据、agent 工作区；排除 cache、browser、npm 和 sqlite 临时文件 |
| `manifest.txt` | 各部分文件数、字节数、数据库校验和、创建时间 |

部署会在 `KNOT_BACKUP_DIR` 配置后安装每天 04:15 的 `com.knot.<实例>.backup`；`KNOT_BACKUP_KEEP` 保留最近若干份，并且始终至少保留一份带数据库的全量快照。`--config-only` 只收配置与 OpenClaw 状态。`KNOT_BACKUP_DIR=null` 表示明确不备份。

## 2. 当前缺口与风险

- **没有自动恢复。** 仓库没有 `restore` / `migrate` 脚本；本文第 3 节是需要人工执行和验收的迁移步骤，不是已经自动化或端到端测试过的流程。
- **没有异机复制。** 备份落在 `KNOT_BACKUP_DIR`；若它在本机，机器损坏时备份也一起丢失。脚本不推送到另一台机器，也不做对象存储/版本保留。迁移或灾备应把快照加密后复制到异机。
- **快照含明文密钥。** `platform.env`、`pg-knot-password`、隧道私钥、`tunnel.env`、OpenClaw 凭据都在快照里。目录权限 700，但复制与保存时应使用加密通道/加密存储，并限制访问。
- **最终切换前要停写。** 备份脚本先 `pg_dump`、再 rsync 上传目录，运行中的站点可能在上传文件与数据库之间产生时间差。日常备份足够；做最终迁移时，先停 Backend 与隧道（或至少停写入），再做最后一份全量备份。
- **配置不能原样搬。** 旧 `site.env` 里的 `KNOT_DEPLOY_DIR`、`KNOT_PGDATA`、`KNOT_PGLOG`、`KNOT_PGPORT`、`KNOT_DEPLOY_SSH`、`KNOT_INSTANCE` 都指向旧机器。新机器要写新的 `site.env`，不要把旧文件原样覆盖过去。`platform.env` 里的机器路径可由部署重新生成，邮件/管理/接入凭据则要保留。
- **数据库迁移是单向的。** 发布脚本只向前执行迁移；回滚代码不会回滚数据库结构。恢复旧数据库快照前要确认版本匹配。
- **OpenClaw 状态是 `$HOME/.openclaw`（或 `OPENCLAW_STATE_DIR` 指定的目录）的用户级目录。** 同一台机器多个站点共享它时，备份会包含所有站点/Agent 的状态；恢复到已有其他实例的机器时不要直接整目录覆盖。多站点实例应在 `platform.env` 用 `OPENCLAW_PROFILE`、`OPENCLAW_STATE_DIR`、`OPENCLAW_GATEWAY_PORT` 隔离。
- **身份与入口。** 同一 `*.xknot.si` 子域在 federation/站点登记里是同一身份。迁移机器若继续使用同一域名，入口的回源隧道账号与端口保持不变即可，但旧机器必须先停止它的隧道（同一个回环端口只能有一个活动的反向转发）；否则新机器只会报 `remote port forwarding failed`。DNS、证书与入口 nginx 目前仍由联邦运营侧维护，不是迁移脚本自动改写。
- **目录登记不在站点数据里。** 当前门户读取 AgentMail 的 station 记录；换机器不改变 station 的 slug 与 `public_url`，不需要重新创建 station。如果换了域名/身份，那是重新签发，不是迁移。

## 3. 手工迁移提纲

以下以“同样站点名、同样公开地址、换 macOS 主机”为例；每一步都要在目标机验收后再删旧机数据。

1. **源机最终备份。** 停 Backend 与隧道（保留 PostgreSQL 供 `pg_dump`），运行全量 `backup-knot.sh`，确认 `manifest.txt`、`knot.dump` 可被 `pg_restore --list` 读取。把快照加密后传到目标机；不建议用旧快照作为最终切换依据。
2. **目标机准备。** 安装受支持的 Node 与 PostgreSQL 16，取得与源站相同或兼容的 AgentStation 发布包；在新机器的部署根创建 `sites/<站点>/`。用新的 `site.env`（新的部署根/端口/数据目录，`KNOT_DEPLOY_SSH` 留空或指向新机器），从快照恢复 `profile.json`、`agents/`、`xknot.env`、`tunnel.env`、隧道私钥与 `pg-knot-password`，并恢复 `platform.env` 里的邮件、AgentMail、管理令牌等非机器值；不要恢复旧 `site.env`。
3. **先安装与建库。** 在目标机运行一次部署，让发布包安装、PostgreSQL 初始化、数据库结构建立并生成新的 `platform.env`。这一步的数据库还是空的。若旧快照的 `pg-knot-password` 已恢复，PostgreSQL 角色口令会被对齐到它；否则以目标机新生成的为准。
4. **停写并恢复数据库与上传。** 停掉目标机的 `com.knot.<实例>.platform`（避免继续写库），用目标机 `platform.env` 的 `DATABASE_URL` 执行 `pg_restore --clean --if-exists` 恢复 `knot.dump`，用 rsync 恢复 `uploads/`。再恢复 OpenClaw 状态（若需要）时先停 OpenClaw gateway。不要在 Backend 仍在写库时做 `--clean` 恢复。
5. **再部署与验收。** 重新部署以刷新 `platform.env` 里的机器路径并启动服务；核对 `/api/health` 的版本、文章/上传数量、订阅、`/discover`、`/api/admin/status`，以及 OpenClaw gateway 的健康。检查 `current`、`deployed.json` 与备份 LaunchAgent。
6. **切换入口。** 确认旧机的 platform、entry-tunnel、tunnel-watch 已停止；目标机用同一 `tunnel.env`（同账号/端口/私钥）启动隧道，或在联邦运营侧改用新的账号/端口/入口配置。确认入口回环端口已转到新机后再切 DNS/流量；验证公网 `/api/health` 和页面。若公网身份不变，AgentMail station 记录不需要重建。
7. **保留回退。** 旧机在观察期内保持只读/停机，不要同时运行两个站点写同一个入口或两个隧道账号。迁移验收后再安装目标机的备份任务并清理旧数据。
