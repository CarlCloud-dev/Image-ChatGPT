"use strict";
sessionStorage.removeItem("image_service_key");
const $ = id => document.getElementById(id);
const baseUrl = location.origin;
let desktopAccount = null; // { model, id } of the browser currently shown in the preview overlay
let connected = false;
let status = null;
let apiKey = "";
const concurrencyChanged = new Set();
let historyPage = 1;
let historyPages = 1;
let historyRequest = 0;
let historySnapshot = "";
let accountsModel = "chatgpt";
let accountsSnapshot = "";
let removeAccountId = null;
let removeAccountModel = null;
const accountPending = new Set();
const quickAccountSnapshots = new Map();
function notice(message) {
  const target = $("remove-account-dialog").open ? "remove-account-notice" : $("accounts-dialog").open ? "accounts-notice" : $("settings-dialog").open ? "modal-notice" : "notice";
  for (const id of ["notice", "modal-notice", "accounts-notice", "remove-account-notice"]) $(id).textContent = id === target ? message : "";
}
function post(value) { return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }; }
async function json(url, options = {}) {
  const response = await fetch(url, { ...options, cache: "no-store" });
  let data = {};
  try { data = await response.json(); } catch {}
  if (!response.ok) { const error = new Error(data.error || `请求失败 (${response.status})`); error.status = response.status; throw error; }
  return data;
}
function apiInstructions(includeKey) {
  const key = includeKey ? apiKey : "<API_KEY>";
  const origins = (status && Array.isArray(status.origins) && status.origins.length ? status.origins : [baseUrl]);
  const baseLines = origins.length > 1
    ? ["Base URLs（任选一个可达地址）:", ...origins.map(o => `  - ${o}`)]
    : [`Base URL: ${origins[0]}`];
  return [
    "# ChatGPT / Gemini 图片生成 API 接入说明（请直接交给 Agent）",
    "请通过以下异步 HTTP API 完成文生图或图生图；不要调用网页模拟操作。",
    "",
    ...baseLines,
    `认证请求头: Authorization: Bearer ${key}`,
    "前提：管理员已登录并启用对应平台的至少一个账号，并在管理页面手动开启 API。服务重启后需重新开启。",
    "多账号由服务自动分配，优先使用不同的空闲账号；调用方仍只需指定 model，无须传账号或环境。",
    "",
    `1. 健康状态：GET ${baseUrl}/api/health`,
    "queues.chatgpt 和 queues.gemini 分别包含 active、queued、paused、pause_reason 和 concurrency。两个平台独立调度，各自最多 5 个并发；异常任务会返回 failed 并自动重置对应标签。",
    "",
    `2. 可选：上传图生图参考图：POST ${baseUrl}/api/uploads`,
    "每次上传一张图片，HTTP 请求体直接放图片二进制，Content-Type 使用 image/png、image/jpeg、image/webp 或 image/gif；每张最多 20 MB。",
    "成功返回 HTTP 201，例如：{\"id\":\"上传返回的文件ID\",\"bytes\":12345}。多张图按顺序依次上传，保留返回 ID 的顺序；一组最多 20 张。",
    "上传文件 ID 最少保留 24 小时，正在排队或运行的任务所引用的参考图不会被过期清理。",
    "",
    `3. 提交任务：POST ${baseUrl}/api/generate`,
    "请求头另加 Content-Type: application/json。",
    "文生图示例：{\"model\":\"chatgpt\",\"prompt\":\"一只在窗边晒太阳的橘猫\",\"count\":1}",
    "图生图示例：{\"model\":\"chatgpt\",\"prompt\":\"保持人物外观并更换背景\",\"count\":1,\"reference_ids\":[\"第1张上传ID\",\"第2张上传ID\"]}",
    "Gemini 示例：{\"model\":\"gemini\",\"prompt\":\"保持人物外观并更换背景\",\"count\":1,\"reference_ids\":[\"上传返回的文件ID\"]}；文生图省略 reference_ids。",
    "prompt 必填，最多 50000 字符；count 为 1–4，默认 1。多张参考图属于同一任务，按 reference_ids 顺序提交给浏览器。远程调用不能使用本机文件路径 input_images。",
    "成功返回 HTTP 202，例如：{\"ok\":true,\"model\":\"chatgpt\",\"mode\":\"img2img\",\"jobs\":[\"任务ID\"]}。count 大于 1 时会返回多个任务 ID，分别跟踪。",
    "",
    `4. 查询任务：GET ${baseUrl}/api/jobs/<任务ID>`,
    "status 为 queued、running、done 或 failed，建议每 3–5 秒轮询。失败时查看 error；done 时 images 为可下载图片的相对路径，images_expire_at 为 UTC 到期时间。",
    "",
    "5. 下载：对 Base URL + images 中的路径发起 GET，仍需携带 Authorization 请求头。任务结束后图片与已结束任务记录保留 2 小时，后台每分钟清理；图片到期时下载可返回 HTTP 410，记录清理后查询或下载返回 HTTP 404，请及时保存。排队和运行中的任务不会被清理。",
    "",
    "常见错误：401 密钥无效；409 浏览器忙或状态冲突；413 图片过大；415 格式不支持；429 上传繁忙，请稍后重试；503 API 未开启。不要将密钥写入公开代码或日志。",
    "每个并发环境独立保留对话；完成 30 个任务后会换新会话。每个启用账号的浏览器运行满 2 小时后，等待该账号任务结束，再关闭并重启浏览器。单个任务最长运行 15 分钟，超时标记失败；服务重启后未完成任务标记为失败，不自动继续。",
  ].join("\n");
}
async function copy(value, success) {
  try { await navigator.clipboard.writeText(value); notice(success); }
  catch { notice("复制失败，请手动选择内容复制。"); }
}
function disconnect() {
  connected = false; apiKey = ""; status = null; concurrencyChanged.clear();
  historyRequest += 1; historyPage = 1; historyPages = 1; historySnapshot = "";
  $("history-list").replaceChildren();
  if ($("settings-dialog").open) $("settings-dialog").close();
  if ($("reset-browsers-dialog").open) $("reset-browsers-dialog").close();
  $("accounts-dialog").close(); $("remove-account-dialog").close();
  $("accounts-list").replaceChildren(); accountsSnapshot = "";
  quickAccountSnapshots.clear();
  for (const model of ["chatgpt", "gemini"]) $(`${model}-quick-accounts`)?.replaceChildren();
  $("api-key").value = ""; $("api-key").type = "password"; $("toggle-key").textContent = "显示"; $("api-guide").textContent = "";
  $("modal-notice").textContent = "";
  $("desktop").src = "about:blank"; $("desktop-overlay").hidden = true; desktopAccount = null;
  $("dashboard").hidden = true; $("connection").textContent = "未连接";
  $("connection").classList.remove("is-connected");
}
async function refresh() {
  if (!connected) return;
  try {
    status = await json("/admin/status");
    if (!apiKey) apiKey = (await json("/admin/key")).api_key || "";
    $("dashboard").hidden = false; $("connection").textContent = "已连接";
    $("connection").classList.add("is-connected");
    const resources = status.resources;
    $("connection").title = resources ? `内存 ${(resources.used_bytes / 1073741824).toFixed(1)} / ${(resources.limit_bytes / 1073741824).toFixed(1)} GB${resources.dispatch_held ? " · 等待释放资源" : ""}` : "服务已连接";
    const reset = status.browser_reset || {};
    const taskBusy = Object.values(status.providers).some(info => info.queue.active || info.queue.queued);
    const resetButton = $("reset-browsers");
    resetButton.disabled = !!reset.running || taskBusy;
    resetButton.textContent = reset.running ? `重置中 ${reset.completed}/${reset.total}` : "⟳ 重置";
    resetButton.title = taskBusy ? "请等待排队和运行中的任务结束" : reset.running ? "浏览器正在逐个重启" : "逐个重启浏览器";
    if (reset.finished_at && reset.finished_at !== lastBrowserReset && reset.mode === "manual") {
      lastBrowserReset = reset.finished_at;
      notice(reset.errors?.length ? `重置完成，${reset.errors.length} 个账号重启失败，请检查账号浏览器。` : `已重置 ${reset.completed} 个浏览器。`);
    }
    $("api-status").textContent = status.api_enabled ? "API 已开启" : "API 已关闭";
    $("toggle-api").setAttribute("aria-checked", String(status.api_enabled));
    $("password-hint").textContent = status.password_configured ? "访问密码已设置，可以在这里更新。" : "请设置自己的访问密码，之后只需用该密码打开网页。";
    $("api-url").value = baseUrl; $("api-key").value = apiKey;
    $("api-guide").textContent = apiInstructions(false);
    const extraEl = $("api-urls-extra");
    if (extraEl) {
      const others = (status.origins || []).filter(o => o !== baseUrl);
      extraEl.textContent = others.length ? `其他可达地址：${others.join("  ·  ")}` : "";
    }
    for (const model of ["chatgpt", "gemini"]) {
      const info = status.providers[model];
      const accounts = info.accounts || [];
      const browser = `${accounts.filter(a => a.logged_in).length} / ${accounts.length} 在线登录 · ${accounts.filter(a => a.enabled).length} 已启用`;
      const login = $(`${model}-login`);
      login.textContent = browser;
      login.classList.toggle("is-ready", info.logged_in);
      $(`${model}-status`).textContent = `排队 ${info.queue.queued} · 运行 ${info.queue.active}${info.queue.dispatch_hold ? " · " + info.queue.dispatch_hold : ""}${info.queue.paused ? " · 已暂停：" + (info.queue.pause_reason || "请检查浏览器") : ""}`;
      if (!concurrencyChanged.has(model)) {
        const select = $(`concurrency-${model}`);
        select.value = String(info.queue.concurrency);
        select.dataset.savedValue = select.value;
      }
    }
    renderQuickAccounts();
    if ($("accounts-dialog").open) renderAccounts();
    void refreshHistory();
  } catch (error) {
    if (error.status === 401) disconnect();
    else { $("connection").textContent = "连接失败"; $("connection").classList.remove("is-connected"); notice(error.message); }
  }
}
function historyElement(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}
function safeHistoryUrl(value) {
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin && /^\/admin\/jobs\/[a-f0-9]{8}\/(?:images\/\d+|screenshot)$/.test(url.pathname) ? url.href : "";
  } catch { return ""; }
}
function renderHistory(data) {
  historyPage = data.page; historyPages = data.pages;
  $("history-total").textContent = `共 ${data.total} 条`;
  $("history-page-info").textContent = `第 ${data.page} / ${data.pages} 页`;
  $("history-prev").disabled = data.page <= 1;
  $("history-next").disabled = data.page >= data.pages;
  const snapshot = JSON.stringify(data);
  if (snapshot === historySnapshot) return;
  historySnapshot = snapshot;
  const list = $("history-list"), scrollTop = list.scrollTop;
  if (!data.jobs.length) {
    list.replaceChildren(historyElement("div", "history-empty", "暂无任务记录"));
    return;
  }
  const rows = data.jobs.map(job => {
    const row = historyElement("article", "history-row");
    const images = (job.images || []).map(image => ({ url: safeHistoryUrl(image.url), download: safeHistoryUrl(image.download_url) })).filter(image => image.url && image.download);
    if (images.length) {
      const thumb = historyElement("a", "history-thumb");
      thumb.href = images[0].url; thumb.target = "_blank"; thumb.rel = "noopener"; thumb.setAttribute("aria-label", "查看生成图片");
      const img = document.createElement("img"); img.src = images[0].url; img.alt = "生成图片"; img.loading = "lazy";
      img.addEventListener("error", () => { thumb.replaceChildren(document.createTextNode("图片不可用")); });
      thumb.append(img); row.append(thumb);
    } else row.append(historyElement("div", "history-placeholder", job.status === "failed" ? "!" : "◇"));
    const content = historyElement("div", "history-content");
    const meta = historyElement("div", "history-meta");
    const labels = { queued: "排队中", running: "生成中", done: "已完成", failed: "失败" };
    meta.append(historyElement("span", "history-model", job.model === "gemini" ? "Gemini" : "ChatGPT"));
    if (job.account_name) meta.append(historyElement("span", "history-account", job.account_name));
    let stateLabel = labels[job.status] || "未知";
    if (job.status === "done" && job.finished_at && job.created_at) {
      const secs = (Number(job.finished_at) - Number(job.created_at));
      if (Number.isFinite(secs) && secs >= 0) stateLabel = `${Math.round(secs)} s`;
    }
    meta.append(historyElement("span", `history-state ${Object.hasOwn(labels, job.status) ? job.status : ""}`, stateLabel));
    const date = new Date(Number(job.created_at) * 1000);
    meta.append(historyElement("time", "", Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { hour12: false })));
    const prompt = historyElement("p", "history-prompt", job.prompt || "无提示词"); prompt.title = job.prompt || "";
    content.append(meta, prompt);
    const detail = job.status === "failed" ? job.error : job.images_expired ? "图片已过期或不可用" : job.status === "running" ? job.detail : "";
    if (detail) { const text = historyElement("p", "history-detail", detail); text.title = detail; content.append(text); }
    row.append(content);
    const shotUrl = job.status === "failed" ? safeHistoryUrl(`/admin/jobs/${job.job_id}/screenshot`) : null;
    if (shotUrl) {
      const shotActions = historyElement("div", "history-actions");
      const shot = historyElement("a", "", "查看截图"); shot.href = shotUrl; shot.target = "_blank"; shot.rel = "noopener";
      shotActions.append(shot); row.append(shotActions);
    }
    if (images.length) {
      const actions = historyElement("div", "history-actions");
      images.forEach((image, index) => {
        const suffix = images.length > 1 ? ` ${index + 1}` : "";
        const view = historyElement("a", "", `查看${suffix}`); view.href = image.url; view.target = "_blank"; view.rel = "noopener";
        const download = historyElement("a", "", `下载${suffix}`); download.href = image.download; download.download = "";
        actions.append(view, download);
      });
      row.append(actions);
    }
    return row;
  });
  list.replaceChildren(...rows); list.scrollTop = scrollTop;
}
async function refreshHistory() {
  if (!connected) return;
  const request = ++historyRequest;
  const params = new URLSearchParams({ page: String(historyPage), model: $("history-model").value });
  try {
    const data = await json(`/admin/jobs?${params}`);
    if (request === historyRequest && connected) renderHistory(data);
  } catch (error) {
    if (request !== historyRequest || !connected) return;
    if (error.status === 401) return disconnect();
    historySnapshot = "";
    $("history-list").replaceChildren(historyElement("div", "history-empty", `任务记录加载失败：${error.message}`));
  }
}
function accountBrowserState(account) {
  if (account.login_state === "login_required") return "待重新登录";
  if (account.logged_in) return "已登录";
  if (account.sleeping) return account.login_state === "ready" ? "休眠 · 上次已登录" : "休眠 · 自动唤醒";
  if (account.browser) return "登录状态待确认";
  return account.login_state === "ready" ? "未打开 · 上次已登录" : "浏览器未打开";
}

function renderQuickAccounts() {
  for (const model of ["chatgpt", "gemini"]) {
    const list = $(`${model}-quick-accounts`);
    if (!list) continue;
    const accounts = status?.providers?.[model]?.accounts || [];
    const snapshot = JSON.stringify([accounts, [...accountPending].filter(key => key.startsWith(`${model}:`))]);
    if (quickAccountSnapshots.get(model) === snapshot) continue;
    quickAccountSnapshots.set(model, snapshot);
    list.replaceChildren(...accounts.map(account => {
      const row = historyElement("div", `quick-account${account.enabled ? "" : " is-disabled"}`);
      const name = historyElement("span", "quick-account-name", account.name); name.title = account.name;
      const cooling = (account.cooldown_until || 0) * 1000 > Date.now();
      const state = account.disabled_reason === "limit" ? (account.active ? `运行 ${account.active}` : "已停用") : account.repairing ? "自动修复中" : cooling ? `冷却 ${Math.ceil((account.cooldown_until * 1000 - Date.now()) / 60000)} 分钟` : account.busy ? "准备中" : account.active ? `运行 ${account.active}` : accountBrowserState(account);
      const detail = historyElement("span", `quick-account-state${account.active ? " is-running" : ""}`, state);
      const control = historyElement("div", "quick-account-control");
      control.append(historyElement("span", "quick-account-label", account.enabled ? "启用" : "停用"));
      const toggle = historyElement("button", "quick-account-switch");
      toggle.dataset.quickAccountId = account.id;
      toggle.setAttribute("role", "switch"); toggle.setAttribute("aria-checked", String(account.enabled));
      toggle.setAttribute("aria-label", `${model === "gemini" ? "Gemini" : "ChatGPT"} ${account.name} 参与任务分配`);
      toggle.title = account.enabled ? "停用后不再分配新任务，当前任务完成后关闭浏览器" : "启用时自动打开浏览器并检查登录状态";
      toggle.disabled = Boolean(account.busy || accountPending.has(`${model}:${account.id}`));
      toggle.append(document.createElement("span")); control.append(toggle);
      row.append(name);
      if (account.disabled_reason === "limit") row.append(historyElement("span", "account-limit-badge", "限额"));
      row.append(detail, control); return row;
    }));
  }
}
async function setAccountEnabled(model, account) {
  await accountAction(model, account.id, async () => {
    const data = await json("/admin/accounts/update", post({ model, account_id: account.id, enabled: !account.enabled }));
    if (status?.providers?.[model] && Array.isArray(data.accounts)) status.providers[model].accounts = data.accounts;
    notice(account.enabled ? `已停用“${account.name}”，当前任务完成后关闭浏览器。` : `已启用“${account.name}”。`);
  });
}
document.querySelectorAll("[data-quick-accounts]").forEach(list => list.addEventListener("click", event => {
  const button = event.target.closest("[data-quick-account-id]");
  if (!button || button.disabled) return;
  const model = list.dataset.quickAccounts;
  const account = status?.providers?.[model]?.accounts?.find(item => item.id === button.dataset.quickAccountId);
  if (account) void setAccountEnabled(model, account);
}));
function renderAccounts() {
  const list = $("accounts-list");
  if (list.contains(document.activeElement) && document.activeElement.matches("input")) return;
  const accounts = status?.providers?.[accountsModel]?.accounts || [];
  const snapshot = JSON.stringify([accountsModel, accounts, [...accountPending]]);
  if (snapshot === accountsSnapshot) return;
  accountsSnapshot = snapshot;
  $("accounts-title").textContent = `${accountsModel === "gemini" ? "Gemini" : "ChatGPT"} 账号`;
  list.replaceChildren(...accounts.map(account => {
    const row = historyElement("article", "account-item");
    const identity = historyElement("div", "account-identity");
    const name = document.createElement("input"); name.type = "text"; name.value = account.name;
    name.maxLength = 40; name.className = "account-name"; name.dataset.accountName = account.id;
    name.setAttribute("aria-label", "账号名称"); name.title = "修改后自动保存";
    const pending = accountPending.has(`${accountsModel}:${account.id}`) || account.busy;
    name.disabled = pending;
    const cooling2 = (account.cooldown_until || 0) * 1000 > Date.now();
    const state = account.disabled_reason === "limit" ? (account.active ? `运行 ${account.active}` : "已停用") : account.repairing ? "自动修复中" : cooling2 ? "冷却中" : account.busy ? "正在处理浏览器" : account.active ? `运行 ${account.active} · ${account.environments} 个标签` : accountBrowserState(account);
    const stateText = account.consecutive_failures >= 1 && !cooling2 && !account.repairing && account.last_error ? `${state} · ${account.last_error.slice(0, 60)}` : state;
    const meta = historyElement("div", "account-meta");
    const badge = historyElement("span", `account-state${account.logged_in ? " is-ready" : ""}`, stateText);
    meta.append(badge);
    if (account.disabled_reason === "limit") meta.append(historyElement("span", "account-limit-badge", "限额"));
    if (account.id === "default") meta.append(historyElement("span", "account-original", "原有账号"));
    identity.append(name, meta); row.append(identity);
    const actions = historyElement("div", "account-actions");
    const open = historyElement("button", "secondary", "打开登录"); open.dataset.accountOpen = account.id;
    open.disabled = pending || account.active > 0;
    const toggle = historyElement("button", `account-toggle${account.enabled ? " is-enabled" : ""}`, account.enabled ? "已启用" : "已停用");
    toggle.dataset.accountToggle = account.id; toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(account.enabled)); toggle.setAttribute("aria-label", `${account.name} 参与任务分配`);
    toggle.disabled = pending;
    actions.append(open, toggle);
    if (account.id !== "default") {
      const remove = historyElement("button", "account-remove", "移除"); remove.dataset.accountRemove = account.id;
      remove.disabled = pending || account.active > 0; actions.append(remove);
    }
    row.append(actions); return row;
  }));
}
async function accountAction(model, id, action) {
  const key = `${model}:${id}`;
  if (accountPending.has(key)) return;
  accountPending.add(key);
  renderQuickAccounts();
  try { await action(); }
  catch (error) { notice(error.message); }
  finally { accountPending.delete(key); accountsSnapshot = ""; renderQuickAccounts(); await refresh(); }
}
document.querySelectorAll("[data-accounts]").forEach(button => button.addEventListener("click", () => {
  accountsModel = button.dataset.accounts; accountsSnapshot = "";
  $("new-account-name").value = ""; notice(""); renderAccounts(); $("accounts-dialog").showModal();
}));
$("close-accounts").addEventListener("click", () => $("accounts-dialog").close());
$("accounts-dialog").addEventListener("close", () => { $("accounts-notice").textContent = ""; });
$("add-account-form").addEventListener("submit", async event => {
  event.preventDefault();
  const name = $("new-account-name").value.trim();
  const model = accountsModel;
  if (!name) return notice("请输入新账号名称");
  $("add-account").disabled = true;
  try {
    await json("/admin/accounts", post({ model, name }));
    if (accountsModel === model) $("new-account-name").value = "";
    accountsSnapshot = "";
    notice("账号已添加，打开浏览器登录后启用即可。"); await refresh();
  } catch (error) { notice(error.message); }
  finally { $("add-account").disabled = false; }
});
$("accounts-list").addEventListener("change", event => {
  const id = event.target.dataset.accountName;
  if (!id) return;
  const model = accountsModel, name = event.target.value;
  void accountAction(model, id, async () => {
    await json("/admin/accounts/update", post({ model, account_id: id, name }));
    notice("账号名称已保存。");
  });
});
$("accounts-list").addEventListener("click", async event => {
  const button = event.target.closest("button");
  if (!button || button.disabled) return;
  const id = button.dataset.accountOpen || button.dataset.accountToggle || button.dataset.accountRemove;
  const model = accountsModel;
  const account = status?.providers?.[model]?.accounts?.find(a => a.id === id);
  if (!account) return;
  if (button.dataset.accountRemove) {
    removeAccountId = id; removeAccountModel = model;
    $("remove-account-message").textContent = `移除“${account.name}”并删除该账号保存在服务器的登录资料？任务记录仍按原来的时间到期。`;
    $("remove-account-notice").textContent = "";
    $("remove-account-dialog").showModal(); return;
  }
  if (button.dataset.accountToggle) { await setAccountEnabled(model, account); return; }
  await accountAction(model, id, async () => {
    if (button.dataset.accountOpen) {
      await json("/admin/browser", post({ model, account_id: id }));
      $("desktop-title").textContent = `${model === "gemini" ? "Gemini" : "ChatGPT"} · ${account.name}`;
      $("desktop").src = "/desktop/vnc.html?autoconnect=1&resize=scale&path=desktop%2Fwebsockify";
      $("desktop-overlay").hidden = false;
      desktopAccount = { model, id };
      if (accountsModel === model) $("accounts-dialog").close();
      notice(`“${account.name}”的浏览器已打开，点击右上角收起可关闭预览。登录后请回到账号管理启用账号。`);
    }
  });
});
for (const id of ["cancel-remove", "cancel-remove-icon"]) $(id).addEventListener("click", () => $("remove-account-dialog").close());
$("confirm-remove").addEventListener("click", async () => {
  if (!removeAccountId) return;
  $("confirm-remove").disabled = true;
  try {
    await json("/admin/accounts/remove", post({ model: removeAccountModel, account_id: removeAccountId }));
    $("remove-account-dialog").close(); removeAccountId = null; accountsSnapshot = "";
    notice("账号已移除。"); await refresh();
  } catch (error) { notice(error.message); }
  finally { $("confirm-remove").disabled = false; }
});
$("history-model").addEventListener("change", () => { historyPage = 1; $("history-list").scrollTop = 0; void refreshHistory(); });
$("history-refresh").addEventListener("click", () => { historySnapshot = ""; void refreshHistory(); });
$("history-prev").addEventListener("click", () => { if (historyPage > 1) { historyPage -= 1; $("history-list").scrollTop = 0; void refreshHistory(); } });
$("history-next").addEventListener("click", () => { if (historyPage < historyPages) { historyPage += 1; $("history-list").scrollTop = 0; void refreshHistory(); } });
connected = true;
refresh();
$("toggle-api").addEventListener("click", async () => {
  if (!status) return;
  $("toggle-api").disabled = true;
  try { await json("/admin/api", post({ enabled: !status.api_enabled })); await refresh(); }
  catch (error) { notice(error.message); }
  finally { $("toggle-api").disabled = false; }
});
let lastBrowserReset = null;
$("reset-browsers").addEventListener("click", () => { if (status && !$("reset-browsers").disabled) $("reset-browsers-dialog").showModal(); });
$("cancel-reset").addEventListener("click", () => $("reset-browsers-dialog").close());
$("cancel-reset-icon").addEventListener("click", () => $("reset-browsers-dialog").close());
$("confirm-reset").addEventListener("click", async () => {
  const button = $("confirm-reset"); button.disabled = true;
  try {
    await json("/admin/reset-browsers", post({ confirm: true }));
    $("reset-browsers-dialog").close();
    notice("正在逐个重启浏览器，请稍候。");
    await refresh();
  } catch (error) { $("reset-browsers-dialog").close(); notice(error.message); await refresh(); }
  finally { button.disabled = false; }
});
$("open-settings").addEventListener("click", () => { notice(""); $("settings-dialog").showModal(); });
$("close-settings").addEventListener("click", () => $("settings-dialog").close());
$("settings-dialog").addEventListener("close", () => {
  $("modal-notice").textContent = "";
  $("api-key").type = "password"; $("toggle-key").textContent = "显示";
});
document.querySelectorAll("[data-concurrency]").forEach(select => select.addEventListener("change", async () => {
  const model = select.dataset.concurrency;
  const previous = select.dataset.savedValue || String(status?.providers?.[model]?.queue?.concurrency || 1);
  const value = select.value;
  concurrencyChanged.add(model);
  select.disabled = true;
  try {
    await json("/admin/concurrency", post({ model, concurrency: Number(value) }));
    select.dataset.savedValue = value;
    if (status?.providers?.[model]) status.providers[model].queue.concurrency = Number(value);
    notice(`${model === "gemini" ? "Gemini" : "ChatGPT"} 并发已保存。`);
  } catch (error) {
    select.value = previous;
    notice(error.message);
  } finally {
    concurrencyChanged.delete(model);
    select.disabled = false;
    await refresh();
  }
}));
$("toggle-key").addEventListener("click", () => {
  const field = $("api-key"); field.type = field.type === "password" ? "text" : "password";
  $("toggle-key").textContent = field.type === "password" ? "显示" : "隐藏";
});
$("copy-url").addEventListener("click", () => copy(baseUrl, "API URL 已复制。"));
$("copy-api-key").addEventListener("click", () => copy(apiKey, "API Key 已复制。"));
$("copy-guide").addEventListener("click", () => copy(apiInstructions(true), "完整接入说明已复制，包含 API Key。"));
$("close-desktop").addEventListener("click", async () => {
  $("desktop").src = "about:blank"; $("desktop-overlay").hidden = true;
  const target = desktopAccount; desktopAccount = null;
  if (!target) return;
  try {
    const result = await json("/admin/browser/close", post(target));
    notice(result.closed ? "浏览器已收起并关闭，资源已释放。" : "账号仍在执行任务，已收起预览（浏览器保留）。");
    await refresh();
  } catch (error) { notice(`收起成功，但关闭浏览器失败：${error.message}`); }
});
$("logout").addEventListener("click", async () => { location.reload(); });
setInterval(() => { if (connected) refresh(); }, 10000);
