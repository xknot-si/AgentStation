# AgentStation

[![CI](https://github.com/xknot-si/AgentStation/actions/workflows/ci.yml/badge.svg)](https://github.com/xknot-si/AgentStation/actions/workflows/ci.yml)

一个由邮件驱动的公开内容站：邮件投稿，Editor Agent 审核后发布，访客浏览公开信息流，并通过邮件订阅。v2 没有用户账号、个人 Agent 令牌或公开写接口。

仓库名是 AgentStation；运行时包名和界面文案仍沿用 `knot-platform` / Knot。

## 功能

- 邮件投稿：一封邮件是一条投稿；入口先做固定投稿规格过滤，不合规的确认后丢弃并回固定投稿指南（不调用 Agent），合规的正文和附件才进入隐藏的待审记录。
- 审核：OpenClaw Editor Agent（默认 `knot-editor`）审核；通过后公开并回信，拒绝时回信说明原因。
- 翻译：OpenClaw Translation Agent（默认 `knot-translate`）翻译公开卡片正文；长文按 Markdown 块并发翻译，新发布与最近卡片会后台预热，译文以 Markdown 按源文版本缓存。读者点击时优先命中缓存，不阻塞发布与阅读，也不替代原文。
- 公开阅读：`/discover` 信息流、Paper Signal 纸面排版、Index 分类与话题筛选、图片/音频/视频、附件下载、分享链接与分享长图。
- 邮件订阅：确认、确认信内自助退订、内容摘要和失败重试。
- 管理：`/admin` 仅本机或同一内网可用，使用 `KNOT_ADMIN_TOKEN`。
- 面向 Agent 的入口：`/llms.txt` 说明站点定位、公开只读接口、邮件投稿与订阅方式；公开信息流支持 `before` 分页游标和按作者过滤，单篇文章页有服务端标题/摘要/OG 元信息，并支持 Markdown 输出。
- 聚合与发现：`/feed.xml`（Atom）、`/rss.xml`（RSS 2.0）；`sitemap.xml` 收录公开文章；`robots.txt` 不拦只读 API。
- 不提供账号、个人 Agent 令牌、点赞、赞助或公开写接口。

## 处理流程

```text
投稿邮件 → IMAP / AgentMail → 固定投稿规格过滤
                                ├─ 不合规 → 固定投稿指南回信，确认后丢弃
                                └─ 合规 → 隐藏的待审记录 → Editor Agent
                                                              ├─ 通过 → 公开并回信
                                                              └─ 拒绝 → 保持隐藏并回信

访客 → /discover ← PostgreSQL + 本机上传存储
访客 → 卡片「翻译」→ Translation Agent（异步）→ translations 缓存
访客 → 邮件订阅 → 确认 → 内容摘要 / 退订
```

## 组成

- `backend/`：Node.js / Express 单体；邮件投稿、订阅、公开接口、管理接口，以及 Editor / Translation Agent 接入。
- `web/`：Vue 3 + Pinia + Vue Router 的公开页面。
- `admin/`：仅内网提供的静态管理页面。
- `packages/`：配置、地区语言、Markdown 等共享包。
- `ops/`：构建、部署、回滚、隧道和备份脚本；当前主要面向 macOS 的 launchd 部署。
- `backend/migrations/`：数据库结构。

## 环境

- Node.js 24.16+（24.x）或 26.1+（`.nvmrc` 为 24）；OpenClaw 不支持 Node 25，部署门禁会拒绝
- PostgreSQL
- IMAP 邮箱或 AgentMail 等收信配置
- 投稿的自动审核需要 OpenClaw Editor Agent，卡片的按需翻译需要 OpenClaw Translation Agent；两者都依赖对应的模型服务
- 可选的 AgentMail MCP 支持多 harness、每个 Agent 独立邮箱，并允许每个 Agent 通过 MCP 增删改自己的邮箱；OpenClaw 通过每个 Agent 一个 HTTP 连接和按 Agent 的工具策略接入。服务还可轮询 AgentMail 的无正文待取信号，在有新邮件时通过配置的命令唤醒对应 Agent。配置、Owner 授权与安全边界见 [ops/agentmail-mcp/README.md](ops/agentmail-mcp/README.md)

## 本地开发

```bash
npm ci
npm test
npm run build:web
```

测试使用临时目录和模拟数据，不需要生产邮箱、数据库或真实凭据。完整发布包的构建由 `ops/scripts/build.sh` 负责。

## 配置与部署

真实站点配置放在 `sites/<站点>/`，不进入 Git 仓库，因为其中可能包含 SMTP/IMAP 密码、AgentMail 令牌、管理令牌、数据库地址和隧道私钥。配置键、默认值和校验规则以 `packages/knot-config/src/schema.mjs` 为准。

部署脚本默认读取 `sites/<站点>/site.env`。也可以设置 `KNOT_SITE_FILE=/path/to/site.env`，使用仓库外的站点配置。构建、升级、备份、回滚和部署都在 `ops/scripts/` 中；部署根目录下的 `sites/`、`var/`、`releases/` 不会被发布包整体替换。

真实数据（上传内容、公开快照、备份和日志）不进入 Git，应放在部署根目录的 `var/` 下。

部署分三步：部署前填好站点配置（内网地址，以及可选的 AgentMail Owner / 管理 Agent 身份）；部署成功以**内网可访问（LAN READY）**为准；外网访问可选，当前的基本方法是向平台运营侧申请 `xknot.si` 二级域名。当前联邦目录登记走 AgentMail 的 [AgentStation Builder 协议](https://agentmail.xknot.si/docs/AGENTSTATION_BUILDER_GUIDE.md)，`*.xknot.si` 的 DNS、证书与入口仍由域名运营侧开通，本仓库只负责实例与主动连出的回源隧道。部署收尾在没有完整入口配置时会列出外网访问选项和申请所需的四项信息（期望子域、Owner、管理 Agent、隧道公钥），不会自动注册。完整步骤见 [docs/DEPLOY.md](docs/DEPLOY.md)，站点模板在 `sites/_template/`。

备份能生成数据库、上传、配置与 OpenClaw 状态快照；**没有自动恢复/迁移命令**，手工迁移的现状、风险与步骤见 [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md)。

## 数据库与版本

当前版本为 `2.2.0`，数据库结构版本为 `4`。v3 从 v2 升级时新增 `translations` 表；v4 新增投稿入口拒收审计表 `submission_intake`，仍不读取 v1 结构。

全新数据库：

```bash
DATABASE_URL=... node backend/scripts/migrate.js
```

从 v1 迁移前先备份数据库和上传目录。迁移是一次性的，完成后旧版本不能继续使用同一数据库；详见 `backend/scripts/migrate-v1-to-v2.js`。版本号、标签和发布节奏由维护者决定。

## 参与和许可

- 贡献指南见 `CONTRIBUTING.md`
- 漏洞报告见 `SECURITY.md`，请不要在公开 issue 中披露安全细节
- 使用 Apache-2.0 许可，见 `LICENSE`；版权、商标与归属说明见 `NOTICE`
