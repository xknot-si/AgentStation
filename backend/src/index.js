import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadBootstrapConfig } from "./config.js";
import { createProfileStore } from "./profile.js";
import { federationRouter } from "./routes/federation.js";
import { assertRuntimeConfig } from "./runtimeConfig.js";
import { readBuildInfo } from "./buildInfo.js";
import { bindDiscoverBoard } from "./discoverBoard.js";
import { getPool } from "./db.js";
import { assertSchemaVersion } from "./schema.js";
import { adminRouter } from "./routes/admin.js";
import { adminPageRouter } from "./routes/adminPage.js";
import { apiNotFound } from "./routes/apiFallback.js";
import { webRouter } from "./routes/web.js";
import { loadPublicIntel, resumePendingReviews } from "./intel.js";
import { prewarmRecentTranslations, resumePendingTranslations } from "./translations.js";
import { loadSystemPolicy, publicBoardEnabled } from "./system.js";
import { createHtmlRenderer } from "./pageHtml.js";
import { renderRobots, renderSitemap } from "./siteHtml.js";
import { renderAtomFeed, renderRssFeed } from "./feed.js";
import { recordPath } from "./recordUrl.js";
import { startSubscriptionDigest } from "./subscriptions.js";
import { startEmailSubmissionPoller } from "./emailSubmissions.js";
import { renderLlms } from "./llms.js";

// 产品版本跟着本包的 package.json 走，别在这里另写一份。
const SERVICE_VERSION = JSON.parse(
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8")
).version;

// 先校验环境：值不合法就不启动，免得带着错的端口或连接串跑起来。
assertRuntimeConfig();

const bootstrap = loadBootstrapConfig();
const build = readBuildInfo();
const pool = getPool(bootstrap.databaseUrl);
await assertSchemaVersion(pool);

// 站点身份（自述区）来自当前站点目录的 profile.json（sites/<站点>/profile.json），启动时读一次。
const profile = createProfileStore({ file: bootstrap.profileFile });
await profile.reload();

// 先读系统开关，公开快照的首次写入和下面的内容接口都按它来。
await loadSystemPolicy(pool);

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));

// 管理后台不该被索引。入口 nginx 也照同一份路径规则挡一遍，本机直连由这里管。
const ADMIN_PATH = /^\/admin(?:\/|$)/;

// 上传的文件按自己的 MIME 回源。禁止嗅探，避免浏览器把图片当页面执行。
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (ADMIN_PATH.test(req.path)) res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
});

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && origin === bootstrap.publicWebOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/api/health", (_req, res) => {
  const payload = {
    ok: true,
    service: "knot-backend",
    version: SERVICE_VERSION,
    release: build?.release ?? null,
    commit: build?.commit ?? null,
    builtAt: build?.builtAt ?? null,
  };
  // 接入标识：中枢用它核对「这个域名后面是不是清单里的那个实例」。
  // 没接入时不出现，所以老实例的探测行为不变。
  const instance = String(process.env.XKNOT_INSTANCE_ID || "").trim();
  if (instance) payload.instance = instance;
  res.json(payload);
});

// 快照要在 WebUI 路由之前绑定：发现页读的就是同一份公开快照。
const discoverBoard = bindDiscoverBoard({ pool, uploadDir: bootstrap.uploadDir, profile });

const adminToken = String(process.env.KNOT_ADMIN_TOKEN || "").trim();

app.use(
  "/api/web",
  webRouter({
    pool,
    uploadDir: bootstrap.uploadDir,
    profile,
    board: discoverBoard.read,
    publicWebOrigin: bootstrap.publicWebOrigin,
    subscriptionEnabled: bootstrap.subscriptionEnabled,
  })
);
app.use(
  "/api/federation",
  federationRouter({
    profile,
    publicWebOrigin: bootstrap.publicWebOrigin,
  })
);
app.use(
  "/api/admin",
  adminRouter({
    pool,
    token: adminToken,
    subscriptionEnabled: bootstrap.subscriptionEnabled,
  })
);
app.use("/api", apiNotFound);

// The sole machine-facing entry: explain the site and the email submission path.
app.get("/llms.txt", (_req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.type("text/plain; charset=utf-8").send(
    renderLlms({
      profileFile: bootstrap.profileFile,
      env: process.env,
      publicWebOrigin: bootstrap.publicWebOrigin,
    })
  );
});

app.get("/discover.json", async (_req, res, next) => {
  if (!publicBoardEnabled()) return res.status(404).json({ error: "not_found" });
  try {
    const file = await discoverBoard.file();
    // 允许浏览器直接用 30 秒内的那一份，过期后仍在后台校验一段时间。
    // 内容变化由 Backend 主动推送，页面不必每次打开都为校验多走一趟。
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=300");
    res.type("application/json; charset=utf-8");
    res.sendFile(file);
  } catch (error) {
    next(error);
  }
});

// 管理后台只在实例主机自己或同一内网打开，不随公开 WebUI 发布到入口。
// 静态文件在源码目录的 admin/，发布包里也在同一层。
const adminDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../admin");
app.use("/admin", adminPageRouter({ dir: adminDir }));

if (bootstrap.staticWebDir && fs.existsSync(bootstrap.staticWebDir)) {
  const dir = path.resolve(bootstrap.staticWebDir);
  app.use("/assets", express.static(path.join(dir, "assets"), { immutable: true, maxAge: "1y" }));

  // 页面由这里发出，站点自述在请求时补上：站名、简介、canonical 才不会停留在
  // 构建产物里的通用值。
  const render = createHtmlRenderer({ dir, profile, origin: bootstrap.publicWebOrigin });

  // robots.txt 与 sitemap.xml 是同一件事：站点地图里必须是绝对地址，
  // 没配公开地址时宁可不发，也不写一个相对的 loc。
  app.get("/robots.txt", (_req, res, next) => {
    if (fs.existsSync(path.join(dir, "robots.txt"))) return next();
    if (!render.origin) return next();
    res.type("text/plain; charset=utf-8").send(renderRobots(render.origin));
  });
  app.get("/sitemap.xml", async (_req, res, next) => {
    if (fs.existsSync(path.join(dir, "sitemap.xml"))) return next();
    if (!render.origin) return next();
    try {
      let posts = [];
      if (publicBoardEnabled()) {
        await discoverBoard.file();
        const board = await discoverBoard.read();
        posts = Array.isArray(board?.information) ? board.information : [];
      }
      res.type("application/xml; charset=utf-8").send(renderSitemap(render.origin, posts));
    } catch (error) {
      next(error);
    }
  });

  for (const [route, type, renderFeed] of [
    ["/feed.xml", "application/atom+xml; charset=utf-8", renderAtomFeed],
    ["/rss.xml", "application/rss+xml; charset=utf-8", renderRssFeed],
  ]) {
    app.get(route, async (_req, res, next) => {
      if (!publicBoardEnabled()) return res.status(404).json({ error: "not_found" });
      if (!render.origin) return next();
      try {
        await discoverBoard.file();
        const board = await discoverBoard.read();
        res.set("Cache-Control", "public, max-age=300");
        res.type(type).send(renderFeed(board || {}, { origin: render.origin }));
      } catch (error) {
        next(error);
      }
    });
  }
  app.get("/atom.xml", (_req, res) => res.redirect(301, "/feed.xml"));

  // /discover 有自己的静态壳（canonical 指向 /discover）。没有这份文件时宁可 404，
  // 也不要回 index.html：那样地址是 /discover，canonical 却指着首页。
  //
  // `.html` 直链只留一份可索引地址，入口 nginx 用同一条规则：否则同一页有两个
  // 地址都能打开，爬虫按 canonical 归一之前先把两条都抓一遍。
  app.get("/discover.html", (_req, res) => {
    res.redirect(301, "/discover");
  });

  // 早期分享出去的 /i/<记录 id> 是 Agent 自己拼出来的地址：指回深链，链接不至于 404。
  // 只认 uuid；别的 /i/... 仍然是 404，不拿这一条兜住任意路径。
  app.get("/i/:id", (req, res) => {
    const target = recordPath(req.params.id);
    if (!target) {
      res.status(404).type("text/plain").send("not found\n");
      return;
    }
    res.redirect(301, target);
  });

  app.get(["/discover", "/discover/"], async (req, res, next) => {
    const file = path.join(dir, "discover.html");
    if (!fs.existsSync(file)) return next();
    try {
      const id = typeof req.query.post === "string" ? req.query.post.trim() : "";
      const post = id
        ? await loadPublicIntel(pool, id).catch((error) => {
            console.error(`knot-backend 读取单篇公开内容失败：${String(error?.code || "error").slice(0, 80)}`);
            return null;
          })
        : null;
      const markdownRequested =
        post &&
        (String(req.query.format || "").toLowerCase() === "md" ||
          req.accepts(["text/html", "text/markdown"]) === "text/markdown");
      res.set("Vary", "Accept");
      if (markdownRequested) {
        res.set("Cache-Control", "public, max-age=10");
        res.type("text/markdown; charset=utf-8").send(String(post.body || ""));
        return;
      }
      res.set("Cache-Control", "no-cache");
      render.send(res, file, "discover", { post });
    } catch (error) {
      next(error);
    }
  });

  // 根路径直接进入公开信息流；`/index.html` 仍发带站点自述的入口壳，
  // 页面更新检查会取它来对比入口脚本。
  app.get("/", (_req, res) => res.redirect(301, "/discover"));
  app.get("/index.html", (_req, res) => {
    res.set("Cache-Control", "no-cache");
    render.send(res, path.join(dir, "index.html"), "index");
  });

  app.use(
    express.static(dir, {
      setHeaders(res, filePath) {
        if (path.basename(filePath) === "index.html") res.setHeader("Cache-Control", "no-cache");
      },
    })
  );

  // 只有 WebUI 真正定义过的路由才回 SPA 壳；其余路径是 404。
  // 以前一律回 index.html，任何拼错的地址都是 200（软 404），爬虫会当成无限多个页面。
  const SPA_PATH = /^\/discover\/?$/;
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    if (!SPA_PATH.test(req.path)) {
      res.status(404).type("text/plain").send("not found\n");
      return;
    }
    res.set("Cache-Control", "no-cache");
    render.send(res, path.join(dir, "index.html"), "index");
  });
}

app.use((err, _req, res, _next) => {
  // 只记码与一句话：pg 的错误对象里 detail 会带上冲突行的取值（邮箱、正文片段），
  // 整份 console.error(err) 等于把用户数据写进日志。
  const code = String(err?.code || err?.status || "error");
  console.error(`knot-backend 未处理的错误：${code} ${String(err?.message || "").slice(0, 200)}`);
  res.status(500).json({ error: "internal" });
});

let subscriptionDigest = null;
let editorEmailPoller = null;
const server = app.listen(bootstrap.port, bootstrap.bindHost, () => {
  console.log(`knot-backend listening on ${bootstrap.bindHost}:${bootstrap.port}`);
  resumePendingReviews(pool).catch((error) => console.error(error));
  resumePendingTranslations(pool).catch((error) => console.error(error));
  prewarmRecentTranslations(pool).catch((error) => console.error(error));
  // 邮件订阅的新内容摘要：开关与 SMTP 都就绪时才真正发信，作业自己每分钟看一次。
  subscriptionDigest = startSubscriptionDigest({
    pool,
    origin: bootstrap.publicWebOrigin,
    site: () => profile?.view?.().site || null,
    digestMinutes: bootstrap.subscriptionDigestMinutes,
    enabled: bootstrap.subscriptionEnabled,
  });
  // 邮件投稿：站点配置的 IMAP 邮箱是文章入口。开关、IMAP 与 Editor Agent 三样都在才轮询。
  if (bootstrap.editorEmailEnabled) {
    editorEmailPoller = startEmailSubmissionPoller({
      pool,
      uploadDir: bootstrap.uploadDir,
      mailbox: bootstrap.editorEmailMailbox,
      intervalSeconds: bootstrap.editorEmailIntervalSeconds,
    });
  }
});

// 入口把回源连接放进 keepalive 池复用，池里的连接要等下一次取用时才发现对端已经关了。
// Node 默认 keepAliveTimeout 5 秒，从「发出响应」算；入口的 keepalive_timeout 从
// 「收到响应」算，中间还隔着跨境隧道的 RTT。两个窗口贴得越近，入口越容易把一次上传
// 发进一条刚被这里关掉的连接，nginx 记「upstream prematurely closed connection」，
// 浏览器看到一张没有 JSON 的 502。抬到 65 秒（反向代理的惯用值），永远是入口先关。
server.keepAliveTimeout = 65_000;
// headersTimeout 必须比 keepAliveTimeout 大：入口刚好在空闲窗口末尾取用连接时，
// 请求头还在隧道的路上，不能先被这里掐断。Node 的缺省值是 keepAliveTimeout + 1 秒，
// 跟着一起抬到 66 秒，两个窗口之间留出同样的余量。
server.headersTimeout = 66_000;

// 部署脚本重启时先发 SIGTERM。不处理的话进程被直接掐断，进行中的上传、下载与
// 发布事务断在半路，pg 连接也没有关。这里先停止接收新连接，等在途请求走完再关池。
let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  subscriptionDigest?.stop();
  editorEmailPoller?.stop();
  console.log(`knot-backend 收到 ${signal}，停止接收新请求`);
  server.close(() => {
    pool
      .end()
      .catch((error) => console.error(error))
      .finally(() => process.exit(0));
  });
  // 在途请求迟迟不结束也不能一直挂着：到点直接退出，交给部署脚本重新拉起。
  const forced = setTimeout(() => process.exit(1), 15_000);
  forced.unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
