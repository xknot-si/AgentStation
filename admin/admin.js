// Minimal local administration: content moderation, subscriptions and the public-board switch.
// Authentication is the fixed KNOT_ADMIN_TOKEN. It is kept in sessionStorage only.

const TOKEN_KEY = "knot.admin.token";
const labels = {
  pending: "待审",
  passed: "已发布",
  rejected: "未采用",
  removed: "已撤下",
};
const reasonLabels = {
  blocked_sender: "发件人拒收",
  missing_subject: "主题为空",
  empty_body: "正文为空",
  body_too_short: "正文过短",
  wrong_recipient: "收件地址不对",
  sender_hourly_limit: "发件频率超限",
  sender_daily_limit: "发件频率超限",
  global_hourly_limit: "站点投稿繁忙",
  automated_notice: "自动通知",
  automated_sender: "自动发件人",
  automated_message: "自动邮件",
  auto_reply: "自动回复",
  reply_message: "线程回复",
  missing_sender: "缺少发件人",
};
const guideLabels = {
  sent: "已回信",
  skipped: "不回信",
  cooldown: "冷却中",
  guide_budget: "额度用尽",
  audit_failed: "反馈记录失败",
  failed: "回信失败",
  pending: "待回信",
};
const states = { token: "", view: "overview", status: null };

const byId = (id) => document.getElementById(id);

function message(text, kind = "error") {
  const box = byId("banner");
  box.textContent = text || "";
  box.classList.toggle("is-ok", kind === "ok");
  box.hidden = !text;
}

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

async function api(path, options = {}) {
  const response = await fetch(`/api/admin${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${states.token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) showLogin("管理令牌无效");
    const error = new Error(data.error || "request_failed");
    error.code = data.error || "request_failed";
    throw error;
  }
  return data;
}

function showLogin(errorText = "") {
  states.token = "";
  byId("admin-view").hidden = true;
  byId("login-view").hidden = false;
  const box = byId("login-error");
  box.textContent = errorText;
  box.hidden = !errorText;
  byId("token-input").focus();
}

function showAdmin() {
  byId("login-view").hidden = true;
  byId("admin-view").hidden = false;
  setView(states.view || "overview");
}

function setView(name) {
  states.view = name;
  document.querySelectorAll(".view").forEach((section) => {
    section.hidden = section.dataset.view !== name;
  });
  document.querySelectorAll(".nav-button").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.view === name);
  });
  message("");
  if (name === "overview") void loadOverview();
  if (name === "content") void loadPosts();
  if (name === "intake") void loadIntake();
  if (name === "subscriptions") void loadSubscriptions();
  if (name === "site") void loadSystem();
}

function updateIntakeBadge(count) {
  const badge = byId("intake-badge");
  const n = Number(count) || 0;
  badge.textContent = n > 99 ? "99+" : String(n);
  badge.hidden = n < 1;
}

function countCard(label, value) {
  const card = node("div", "count-card");
  card.append(node("span", "count-value", String(value ?? 0)), node("span", "count-label", label));
  return card;
}

function factRow(label, value) {
  const row = node("div", "fact-row");
  row.append(node("span", "fact-label", label), node("span", "fact-value", value));
  return row;
}

async function loadOverview() {
  try {
    const status = await api("/status");
    states.status = status;
    const counts = status.counts || {};
    updateIntakeBadge(counts.intake24h);
    const grid = byId("overview-counts");
    grid.replaceChildren(
      countCard("全部内容", counts.total),
      countCard("公开", counts.public),
      countCard("待审", counts.pending),
      countCard("已确认订阅", counts.subscribers)
    );
    const services = byId("overview-service");
    services.replaceChildren(
      factRow("Editor Agent", status.editor?.configured ? "已配置" : "未配置"),
      factRow("邮件投稿轮询", status.mail?.submissionReady ? "就绪" : "未就绪"),
      factRow("本机发信", status.mail?.localReady ? "就绪" : "未就绪"),
      factRow("订阅模块", status.subscription?.enabled ? "已开启" : "未开启"),
      factRow("投稿失败记录", counts.failedSubmissions ?? 0),
      factRow("24 小时未接收投稿", counts.intake24h ?? 0),
      factRow("后台拒收名单", counts.blockedSenders ?? 0),
      factRow("上次状态更新时间", formatDate(new Date()))
    );
  } catch (error) {
    message(`读取概览失败：${error.code}`);
  }
}

async function loadIntake() {
  try {
    const data = await api("/mail");
    const counts = data.counts || {};
    updateIntakeBadge(counts.recent24);
    byId("intake-counts").replaceChildren(
      countCard("24 小时未接收", counts.recent24),
      countCard("累计未接收", counts.total),
      countCard("后台拒收名单", counts.managed),
      countCard("部署级名单", counts.deployment)
    );
    const list = byId("block-list");
    list.replaceChildren();
    const managed = data.blocked?.managed || [];
    const deployment = (data.blocked?.deployment || []).map((pattern) => ({
      pattern,
      note: "部署配置，只读",
      source: "deployment",
    }));
    if (!managed.length && !deployment.length) {
      list.append(node("p", "empty", "当前没有拒收名单"));
    }
    for (const item of [...managed, ...deployment]) {
      const row = node("div", "card subscription-row");
      const copy = node("div", "subscription-copy");
      copy.append(
        node("strong", "", item.pattern),
        node("span", "muted small", [item.note, item.source === "managed" ? `后台管理 · ${formatDate(item.createdAt)}` : "部署配置"].filter(Boolean).join(" · "))
      );
      row.append(copy);
      if (item.source === "managed") {
        const remove = node("button", "button danger compact", "移除");
        remove.type = "button";
        remove.addEventListener("click", async () => {
          if (!window.confirm(`从拒收名单移除 ${item.pattern}？`)) return;
          try {
            await api(`/mail/blocked/${encodeURIComponent(item.id)}`, { method: "DELETE" });
            message("已移除；后续新邮件立即生效", "ok");
            await loadIntake();
          } catch (error) {
            message(`移除失败：${error.code}`);
          }
        });
        row.append(remove);
      }
      list.append(row);
    }

    const intake = byId("intake-list");
    intake.replaceChildren();
    if (!data.intake?.length) {
      intake.append(node("p", "empty", "还没有未接收邮件记录"));
    }
    for (const item of data.intake || []) {
      const card = node("article", "card post-card");
      const head = node("div", "post-head");
      head.append(
        node("span", "tag tag-rejected", reasonLabels[item.reason] || item.reason),
        node("strong", "post-author", item.from || "未知发件人"),
        node("span", "muted small", formatDate(item.createdAt))
      );
      card.append(head, node("p", "post-body", item.subject || "（无主题）"));
      card.append(
        node(
          "p",
          "muted small",
          `原因代码：${item.reason} · 反馈：${guideLabels[item.guideStatus] || item.guideStatus}`
        )
      );
      intake.append(card);
    }
  } catch (error) {
    message(`读取投稿拦截数据失败：${error.code}`);
  }
}

async function loadPosts() {
  const query = new URLSearchParams();
  const status = byId("posts-status").value;
  const text = byId("posts-q").value.trim();
  if (status) query.set("status", status);
  if (text) query.set("q", text);
  try {
    const data = await api(`/posts${query.toString() ? `?${query}` : ""}`);
    const summary = byId("posts-summary");
    summary.textContent = `共 ${data.total} 条，当前显示 ${data.posts.length} 条`;
    summary.hidden = false;
    const list = byId("posts-list");
    list.replaceChildren();
    if (!data.posts.length) {
      list.append(node("p", "empty", "没有符合条件的内容"));
      return;
    }
    for (const post of data.posts) {
      const card = node("article", "card post-card");
      const head = node("div", "post-head");
      head.append(
        node("span", `tag tag-${post.verdict}`, labels[post.verdict] || post.verdict),
        node("strong", "post-author", post.authorName || "未署名"),
        node("span", "muted small", formatDate(post.createdAt))
      );
      card.append(head);
      const meta = node("p", "muted small", [post.category, post.rejectReason ? `原因：${post.rejectReason}` : ""].filter(Boolean).join(" · "));
      if (meta.textContent) card.append(meta);
      card.append(node("p", "post-body", post.body || "（无正文）"));
      if (post.verdict !== "removed") {
        const remove = node("button", "button danger compact", "撤下");
        remove.type = "button";
        remove.addEventListener("click", async () => {
          const reason = window.prompt("撤下原因（必填）", "");
          if (!reason || !reason.trim()) return;
          try {
            await api(`/posts/${encodeURIComponent(post.id)}/remove`, {
              method: "POST",
              body: JSON.stringify({ reason: reason.trim() }),
            });
            message("已撤下", "ok");
            await loadPosts();
          } catch (error) {
            message(`撤下失败：${error.code}`);
          }
        });
        card.append(remove);
      }
      list.append(card);
    }
  } catch (error) {
    message(`读取内容失败：${error.code}`);
  }
}

async function loadSubscriptions() {
  try {
    const data = await api("/subscriptions");
    const counts = data.counts || {};
    byId("subscription-counts").replaceChildren(
      countCard("已确认", counts.active),
      countCard("待确认", counts.pending),
      countCard("已退订", counts.unsubscribed),
      countCard("全部", counts.total)
    );
    const list = byId("subscriptions-list");
    list.replaceChildren();
    if (!data.subscriptions.length) {
      list.append(node("p", "empty", "暂无订阅"));
      return;
    }
    for (const item of data.subscriptions) {
      const row = node("div", "card subscription-row");
      const copy = node("div", "subscription-copy");
      copy.append(
        node("strong", "", item.email),
        node("span", "muted small", `${item.locale} · ${item.status === "active" ? "已确认" : item.status === "pending" ? "待确认" : "已退订"} · ${formatDate(item.createdAt)}`)
      );
      const remove = node("button", "button danger compact", "移除");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!window.confirm(`移除订阅 ${item.email}？`)) return;
        try {
          await api(`/subscriptions/${encodeURIComponent(item.id)}/remove`, { method: "POST", body: "{}" });
          message("已移除", "ok");
          await loadSubscriptions();
        } catch (error) {
          message(`移除失败：${error.code}`);
        }
      });
      row.append(copy, remove);
      list.append(row);
    }
  } catch (error) {
    message(`读取订阅失败：${error.code}`);
  }
}

async function loadSystem() {
  try {
    const data = await api("/system");
    byId("system-board").checked = Boolean(data.publicBoard);
    byId("system-updated").textContent = data.updatedAt ? `上次修改：${formatDate(data.updatedAt)}` : "尚未修改过";
  } catch (error) {
    message(`读取站点开关失败：${error.code}`);
  }
}

async function enterToken(token) {
  states.token = String(token || "").trim();
  if (!states.token) {
    showLogin("请输入管理令牌");
    return;
  }
  try {
    await api("/status");
    sessionStorage.setItem(TOKEN_KEY, states.token);
    showAdmin();
  } catch (error) {
    if (error.code !== "bad_token") showLogin(`无法连接管理接口：${error.code}`);
  }
}

byId("login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void enterToken(byId("token-input").value);
});

byId("logout-button").addEventListener("click", () => {
  sessionStorage.removeItem(TOKEN_KEY);
  byId("token-input").value = "";
  showLogin();
});

document.querySelectorAll(".nav-button").forEach((button) => {
  button.addEventListener("click", () => setView(button.dataset.view));
});

byId("overview-refresh").addEventListener("click", () => void loadOverview());
byId("posts-refresh").addEventListener("click", () => void loadPosts());
byId("intake-refresh").addEventListener("click", () => void loadIntake());
byId("subscriptions-refresh").addEventListener("click", () => void loadSubscriptions());
byId("posts-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void loadPosts();
});

byId("block-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const patterns = byId("block-patterns").value.trim();
  const note = byId("block-note").value.trim();
  if (!patterns) return;
  try {
    await api("/mail/blocked", {
      method: "POST",
      body: JSON.stringify({ patterns, note }),
    });
    byId("block-patterns").value = "";
    byId("block-note").value = "";
    message("已保存；下一次轮询立即生效", "ok");
    await loadIntake();
  } catch (error) {
    message(`保存拒收名单失败：${error.code}`);
  }
});

byId("system-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/system", {
      method: "PATCH",
      body: JSON.stringify({ publicBoard: byId("system-board").checked }),
    });
    message("已保存", "ok");
    await loadSystem();
  } catch (error) {
    message(`保存失败：${error.code}`);
  }
});

const saved = sessionStorage.getItem(TOKEN_KEY) || "";
if (saved) void enterToken(saved);
else showLogin();
