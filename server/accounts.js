"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const logger = require("../electron/logger");
const { QueueManager } = require("../electron/queueManager");

const MODELS = ["chatgpt", "gemini"];
const accountError = (message, status = 409) => Object.assign(new Error(message), { status });
function accountName(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 40 || /[\x00-\x1f\x7f]/.test(value)) {
    throw accountError("账号名称须为 1–40 个字符", 400);
  }
  return value.trim();
}

class AccountStore {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, "config", "accounts.json");
    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (this.data.version !== 1) throw new Error("账号配置版本不受支持");
      for (const model of MODELS) {
        const accounts = this.data.providers?.[model];
        const ids = new Set();
        if (!Array.isArray(accounts) || !accounts.some(a => a.id === "default")) throw new Error("账号配置缺少默认账号");
        for (const account of accounts) {
          if (!/^(?:default|a[0-9a-f]{16})$/.test(account.id) || ids.has(account.id) || typeof account.enabled !== "boolean") throw new Error("账号配置无效");
          account.name = accountName(account.name);
          ids.add(account.id);
        }
      }
    } else {
      this.data = { version: 1, providers: Object.fromEntries(MODELS.map(model => [model, [{ id: "default", name: "账号 1", enabled: true }]])) };
      this.save();
    }
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.data, null, 2), { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, this.file);
    } finally { try { fs.unlinkSync(temporary); } catch {} }
  }
  entries(model) { return this.data.providers[model]; }
  directory(model, id) {
    if (!MODELS.includes(model) || !/^a[0-9a-f]{16}$/.test(id)) throw accountError("账号目录无效", 400);
    return path.join(this.root, "accounts", model, id);
  }
}

class AccountPool {
  constructor(model, store, createDriver) {
    this.model = model;
    this.store = store;
    this.createDriver = createDriver;
    this.accounts = new Map();
    this.claims = new Map();
    this.owners = new WeakMap();
    this.sequence = 0;
    for (const config of store.entries(model)) this.install(config);
    this.uploadCoordinator = { resume: () => { for (const account of this.accounts.values()) account.driver.uploadCoordinator.resume(); } };
  }
  install(config) {
    const account = { config, driver: this.createDriver(this.model, config), lastAssigned: 0, loginState: "unknown", mutating: false,
      consecutiveFailures: 0, cooldownUntil: 0, lastError: null, repairing: false };
    this.accounts.set(config.id, account);
    if (this.model === "chatgpt" && account.driver.uploadCoordinator?.block) {
      const block = account.driver.uploadCoordinator.block.bind(account.driver.uploadCoordinator);
      account.driver.uploadCoordinator.block = error => {
        if (error?.uploadKind === "limit") this.markLimited(account);
        return block(error);
      };
    }
    account.driver.findAutomationDraft = text => {
      const normalize = value => String(value || "").replace(/[\u200b\ufeff]/g, "").replace(/\s+/g, " ").trim();
      const expected = normalize(text);
      if (!expected) return null;
      const job = this.jobSource?.().findLast(job => job.account_id === config.id && job.started_at
        && ["done", "failed"].includes(job.status) && normalize(job.prompt) === expected);
      return job?.job_id || null;
    };
    return account;
  }
  markLimited(account) {
    if (!account.config.enabled && account.config.disabled_reason === "limit") return;
    const previous = { ...account.config };
    account.config.enabled = false;
    account.config.disabled_reason = "limit";
    account.config.limited_at = Date.now();
    try { this.store.save(); }
    catch (error) { Object.assign(account.config, previous); if (!previous.disabled_reason) delete account.config.disabled_reason; if (!previous.limited_at) delete account.config.limited_at; throw error; }
    logger.warn("remote.account.limit", { model: this.model, accountId: account.config.id });
  }
  async autoRecoverLimited(queue) {
    const RECOVER_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const account of this.accounts.values()) {
      if (account.config.disabled_reason !== "limit" || account.config.enabled) continue;
      const limitedAt = Number(account.config.limited_at || 0);
      if (!limitedAt || now - limitedAt < RECOVER_MS) continue;
      try {
        logger.info("remote.account.auto_recover", { model: this.model, accountId: account.config.id, hours: Math.round((now - limitedAt) / 3600000) });
        await this.update(account.config.id, { enabled: true }, queue);
      } catch (error) {
        logger.warn("remote.account.auto_recover_failed", { model: this.model, accountId: account.config.id, error: error.message });
        // Stop retrying every cycle: keep disabled, stamp the attempt so we don't hammer the browser.
        account.config.limited_at = now;
        try { this.store.save(); } catch {}
      }
    }
  }
  async closeDisabledWhenIdle(account, queue, { throwOnError = false } = {}) {
    if (account.config.enabled || this.activeCount(account.config.id) || account.mutating) return;
    account.mutating = true;
    try {
      if (queue) await queue.retireAccount(account.config.id);
      await account.driver.close();
    } catch (error) {
      logger.warn("remote.account.disabled_close_failed", { model: this.model, accountId: account.config.id, error: error.message });
      if (throwOnError) throw error;
    }
    finally { account.mutating = false; }
  }
  get(id = "default") {
    const account = this.accounts.get(id);
    if (!account) throw accountError("账号不存在", 404);
    return account;
  }
  getBrowserEngine() { return "chrome"; }
  activeCount(id) { return [...this.claims.values()].filter(claim => claim.account.config.id === id).length; }
  eligibleAccounts() {
    return [...this.accounts.values()].filter(a => a.config.enabled && a.loginState !== "login_required");
  }
  availableAccounts(eligible = this.eligibleAccounts()) {
    const now = Date.now();
    return eligible.filter(a => !a.mutating && !a.repairing && now >= (a.cooldownUntil || 0));
  }
  enabledCount() { return this.availableAccounts().length; }
  dispatchHoldReason() {
    const eligible = this.eligibleAccounts();
    return eligible.length && !this.availableAccounts(eligible).length ? "等待账号恢复" : null;
  }
  claim(slotId) {
    if (this.claims.has(slotId)) return this.claims.get(slotId);
    const available = this.availableAccounts();
    const account = available.length ? available[slotId % available.length] : undefined;
    if (!account) throw accountError("没有可用账号，请先登录并启用至少一个账号");
    account.lastAssigned = ++this.sequence;
    account.lastActivityAt = Date.now();
    account.sleeping = false;
    const claim = { account };
    this.claims.set(slotId, claim);
    return claim;
  }
  releaseClaim(slotId, claim) {
    if (claim) claim.account.lastActivityAt = Date.now();
    if (this.claims.get(slotId) === claim) this.claims.delete(slotId);
  }
  async createIsolatedWorker(conversationUrl, slotNumber, progress) {
    // Capture the owner before awaiting: timed-out setup can finish after a
    // later job has already acquired this provider slot for another account.
    const account = this.claims.get(slotNumber - 1)?.account;
    if (!account) throw accountError("账号尚未分配");
    const worker = await account.driver.createIsolatedWorker(conversationUrl, slotNumber,
      progress ? (stage, detail) => progress(stage, `${account.config.name} · ${detail}`) : null);
    worker.accountId = account.config.id;
    worker.accountName = account.config.name;
    this.owners.set(worker, account);
    return worker;
  }
  async releaseIsolatedWorker(worker, options) {
    const account = this.owners.get(worker);
    if (account) await account.driver.releaseIsolatedWorker(worker, options);
  }
  add(name) {
    const config = { id: `a${crypto.randomBytes(8).toString("hex")}`, name: accountName(name), enabled: false };
    const account = this.install(config);
    this.store.entries(this.model).push(config);
    try { this.store.save(); }
    catch (error) { this.store.entries(this.model).pop(); this.accounts.delete(config.id); throw error; }
    return account;
  }
  async loggedIn(account) {
    return (await this.probeLoginState(account)) === "ready";
  }
  async probeLoginState(account) {
    if (!account.driver.hasLivePage()) return "unknown";
    if (!account.loginProbe) {
      const probe = Promise.resolve().then(async () => {
        if (account.driver.probeLoginState) return account.driver.probeLoginState({ start: false });
        return (await account.driver.isLoggedIn({ start: false })) ? "ready" : "unknown";
      });
      account.loginProbe = probe;
      const settled = () => { if (account.loginProbe === probe) account.loginProbe = null; };
      probe.then(settled, settled);
    }
    let timer;
    try {
      const state = await Promise.race([account.loginProbe, new Promise(resolve => { timer = setTimeout(() => resolve("unknown"), 3500); })]);
      if (state === "ready" || state === "login_required") account.loginState = state;
      return state;
    } finally { clearTimeout(timer); }
  }
  async update(id, body, queue = this.queue) {
    const account = this.get(id);
    if (account.mutating) throw accountError("该账号正在处理浏览器操作，请稍后重试");
    const name = body.name === undefined ? account.config.name : accountName(body.name);
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw accountError("enabled 须为布尔值", 400);
    account.mutating = true;
    try {
      if (body.enabled === true && !account.config.enabled) {
        const started = !account.driver.hasLivePage();
        if (started) await account.driver.init({ headless: false });
        let authenticated = false;
        const deadline = Date.now() + (started ? 15000 : 0);
        do {
          authenticated = await this.loggedIn(account);
          if (authenticated || Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, 1000));
        } while (true);
        if (!authenticated) {
          if (started) await account.driver.close();
          throw accountError("请先打开该账号浏览器并完成登录，再启用账号");
        }
      }
      const previous = { ...account.config };
      account.config.name = name;
      if (body.enabled !== undefined) account.config.enabled = body.enabled;
      if (body.enabled === true) {
        delete account.config.disabled_reason;
        delete account.config.limited_at;
        account.lastActivityAt = Date.now(); account.sleeping = false;
      }
      try { this.store.save(); }
      catch (error) { Object.assign(account.config, previous); if (!previous.disabled_reason) delete account.config.disabled_reason; throw error; }
    } finally { account.mutating = false; }
    if (body.enabled === false) await this.closeDisabledWhenIdle(account, queue, { throwOnError: true });
  }
  async open(id = "default") {
    const account = this.get(id);
    if (account.mutating || this.activeCount(id)) throw accountError("该账号正在执行任务或浏览器操作，请稍后再打开");
    account.mutating = true;
    account.lastActivityAt = Date.now(); account.sleeping = false;
    try {
      await account.driver.init({ headless: false });
      await account.driver.showWindow();
      await account.driver.page?.bringToFront();
      if (await this.loggedIn(account)) account.loginState = "ready";
    } finally { account.mutating = false; }
  }
  async remove(id, queue) {
    if (id === "default") throw accountError("原有账号可以停用，不能移除");
    const account = this.get(id);
    if (account.mutating || this.activeCount(id) || account.driver.isInitializing?.()) throw accountError("请等待该账号的任务或浏览器准备完成后再移除");
    account.mutating = true;
    try {
      account.config.enabled = false;
      this.store.save();
      await queue.retireAccount(id);
      await account.driver.close();
      const directory = this.store.directory(this.model, id);
      // Chrome helpers can finish writing after Browser.close responds. Wait
      // for a quiet interval so a removed profile cannot immediately reappear.
      const deadline = Date.now() + 5000;
      let quietSince = Date.now();
      while (true) {
        if (fs.existsSync(directory)) {
          if (fs.lstatSync(directory).isSymbolicLink()) throw accountError("账号目录异常，请检查服务器");
          await fs.promises.rm(directory, { recursive: true, force: true });
          quietSince = Date.now();
        }
        if (Date.now() - quietSince >= 500) break;
        if (Date.now() >= deadline) throw accountError("浏览器缓存仍在退出，请稍后重试移除");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const entries = this.store.entries(this.model), index = entries.indexOf(account.config);
      entries.splice(index, 1);
      try { this.store.save(); }
      catch (error) { entries.splice(index, 0, account.config); throw error; }
      this.accounts.delete(id);
    } finally { account.mutating = false; }
  }
  async snapshot(queue) {
    return Promise.all([...this.accounts.values()].map(async account => {
      const browser = account.driver.hasLivePage();
      let loggedIn = false;
      try { loggedIn = browser && await this.loggedIn(account); } catch {}
      const cooling = (account.cooldownUntil || 0) > Date.now();
      return { id: account.config.id, name: account.config.name, enabled: account.config.enabled,
        disabled_reason: account.config.disabled_reason || null, sleeping: account.config.enabled && !!account.sleeping && !browser,
        browser, logged_in: loggedIn, login_state: account.loginState, busy: account.mutating || Boolean(account.driver.isInitializing?.()),
        active: this.activeCount(account.config.id),
        consecutive_failures: account.consecutiveFailures || 0,
        cooldown_until: cooling ? Math.round(account.cooldownUntil / 1000) : null,
        repairing: !!account.repairing,
        last_error: account.lastError || null,
        environments: [...queue.workerSlots.values()].filter(record => record.worker?.accountId === account.config.id).length };
    }));
  }
  async close() { await Promise.all([...this.accounts.values()].map(account => account.driver.close())); }
}

class AccountQueueManager extends QueueManager {
  constructor(pool, options) { super(pool, options); this.slotJobs = new Map(); pool.jobSource = () => this.jobs; pool.queue = this; }
  status() { return { ...super.status(), dispatch_hold: this.driver.dispatchHoldReason() }; }
  normalizeLoadedJob(raw) {
    const job = super.normalizeLoadedJob(raw);
    if (job) {
      job.account_id = typeof raw.account_id === "string" ? raw.account_id : null;
      job.account_name = typeof raw.account_name === "string" ? raw.account_name.slice(0, 40) : null;
    }
    return job;
  }
  async runJob(job, options = {}) {
    const slotId = options.slotId || 0;
    this.slotJobs.set(slotId, job);
    job.account_id = null;
    job.account_name = null;
    try {
      await super.runJob(job, options);
      const account = this.driver.claims.get(slotId)?.account;
      if (account && job.status === "failed" && /登录态已失效|当前在登录页/.test(job.error || "")) account.loginState = "login_required";
      if (account && job.status === "done") {
        account.consecutiveFailures = 0;
        account.lastError = null;
      } else if (account && job.status === "failed" && !job.stop_requested) {
        const limitError = /限额|达到.*上限|上传.*限|rate.?limit|too many|quota/i.test(String(job.error || ""));
        if (!limitError) {
          account.consecutiveFailures = (account.consecutiveFailures || 0) + 1;
          account.lastError = String(job.error || "任务失败").slice(0, 200);
        }
      }
    }
    finally {
      const claim = this.driver.claims.get(slotId);
      this.driver.releaseClaim(slotId, claim);
      const account = claim?.account;
      if (account?.config.enabled && account.loginState !== "login_required" && account.consecutiveFailures >= 2
          && !account.mutating && !account.repairing && !this.shuttingDown && !this.driver.activeCount(account.config.id)) {
        account.repairing = true;
        account.cooldownUntil = Date.now() + 90000;
        logger.warn("remote.account.auto_repair", { model: this.driver.model, accountId: account.config.id, failures: account.consecutiveFailures });
        setImmediate(() => this.repairAccount(account).catch(error => {
          logger.warn("remote.account.repair_failed", { model: this.driver.model, accountId: account.config.id, error: error.message || String(error) });
        }).finally(() => { account.repairing = false; }));
      }
      if (claim) await this.driver.closeDisabledWhenIdle(claim.account, this);
      this.slotJobs.delete(slotId);
      if (claim && this.onAccountIdle) setImmediate(() => {
        Promise.resolve(this.onAccountIdle(claim.account)).catch(error => logger.warn("remote.browser_rotation.idle_failed", { error: error.message }));
      });
    }
  }
  async repairAccount(account) {
    if (this.shuttingDown || !account.config.enabled || account.mutating || this.driver.activeCount(account.config.id)) return;
    account.mutating = true;
    try {
      await this.retireAccount(account.config.id);
      await account.driver.close();
      await account.driver.init({ headless: false });
      account.driver.browserStartedAt = Date.now();
      let loginState;
      const deadline = Date.now() + 15000;
      do {
        loginState = await this.driver.probeLoginState(account);
        if (loginState !== "unknown" || this.shuttingDown || Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, 1000));
      } while (true);
      logger.info("remote.account.repaired", { model: this.driver.model, accountId: account.config.id, loginState });
    } finally { account.mutating = false; }
  }
  async acquireWorker(slotId, progress, signal) {
    const claim = this.driver.claim(slotId), account = claim.account;
    const job = this.slotJobs.get(slotId);
    if (job) {
      job.account_id = account.config.id;
      job.account_name = account.config.name;
      this.emitEvent({ type: "job_updated", job: this.publicJob(job) });
    }
    const previous = this.workerSlots.get(`${this.driver.getBrowserEngine()}:${slotId}`);
    if (previous && previous.worker?.accountId !== account.config.id) await this.resetWorker(slotId);
    const record = await super.acquireWorker(slotId, progress, signal);
    record.accountId = account.config.id;
    return record;
  }
  async retireAccount(id) {
    for (const [key, record] of [...this.workerSlots]) {
      const slotId = Number(key.slice(key.lastIndexOf(":") + 1));
      if (record.worker?.accountId === id && !this.activeSlots.has(slotId)) await this.resetWorker(slotId);
    }
  }
}

module.exports = { AccountStore, AccountPool, AccountQueueManager };
