// Minimal local administration: content moderation, subscriptions and the public-board switch.
// Authentication is the fixed KNOT_ADMIN_TOKEN. It is kept in sessionStorage only.

const TOKEN_KEY = "knot.admin.token";
const labels = {
  pending: "待审",
  passed: "已发布",
  rejected: "未采用",
  removed: "已撤下",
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
  if (name === "subscriptions") void loadSubscriptions();
  if (name === "site") void loadSystem();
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
      factRow("上次状态更新时间", formatDate(new Date()))
    );
  } catch (error) {
    message(`读取概览失败：${error.code}`);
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
byId("subscriptions-refresh").addEventListener("click", () => void loadSubscriptions());
byId("posts-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void loadPosts();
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
