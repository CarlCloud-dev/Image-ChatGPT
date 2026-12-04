"use strict";

function conflict(message) { return Object.assign(new Error(message), { status: 409 }); }

class BrowserMaintenance {
  constructor(providers, { maxAgeMs, now = Date.now, logger, externallyBusy = () => false, timeoutMs = 90000, loginWaitMs = 15000, loginPollMs = 1000 } = {}) {
    this.providers = providers;
    this.maxAgeMs = maxAgeMs;
    this.now = now;
    this.logger = logger;
    this.externallyBusy = externallyBusy;
    this.timeoutMs = timeoutMs;
    this.loginWaitMs = loginWaitMs;
    this.loginPollMs = loginPollMs;
    this.running = null;
    this.retryAfter = new WeakMap();
    this.state = { running: false, mode: null, current: null, completed: 0, total: 0, errors: [], finished_at: null };
  }
  snapshot() { return { ...this.state, errors: [...this.state.errors] }; }
  hasTasks() {
    return Object.values(this.providers).some(({ queue }) => queue.activeRuns.size || queue.jobs.some(job => job.status === "queued" || job.status === "running"));
  }
  hasBusyAccounts() {
    return Object.values(this.providers).some(({ driver }) => [...driver.accounts.values()].some(a => a.mutating || a.driver.isInitializing?.()));
  }
  entries() {
    return Object.entries(this.providers).flatMap(([model, item]) => [...item.driver.accounts.values()].map(account => ({ model, ...item, account })));
  }
  isOpen(account) {
    return account.driver.hasLivePage() || !!(account.driver.browserProcess && account.driver.browserProcess.exitCode === null && !account.driver.browserProcess.signalCode);
  }
  due(account) {
    const started = account.driver.browserStartedAt;
    if (!account.config.enabled || account.loginState === "login_required" || this.now() < (this.retryAfter.get(account) || 0)) return false;
    if (this.retryAfter.has(account)) return true;
    return this.isOpen(account) && Number.isFinite(started) && this.now() - started >= this.maxAgeMs;
  }
  startManual() {
    if (this.running || this.externallyBusy() || this.hasBusyAccounts()) throw conflict("浏览器正在处理其他操作，请稍后重试");
    if (Object.values(this.providers).some(({ queue }) => queue.browserSwitching || queue.shuttingDown)) throw conflict("浏览器正在切换或服务正在退出，请稍后重试");
    if (this.hasTasks()) throw conflict("仍有任务排队或运行，请等待全部任务结束后重置");
    const entries = this.entries().filter(({ account }) => this.isOpen(account) || account.config.enabled);
    const previous = Object.values(this.providers).map(({ queue }) => [queue, queue.browserSwitching]);
    for (const [queue] of previous) queue.browserSwitching = true;
    this.start(entries, "manual", () => { for (const [queue, value] of previous) queue.browserSwitching = value; });
    return this.snapshot();
  }
  start(entries, mode, cleanup = () => {}) {
    this.state = { running: true, mode, current: null, completed: 0, total: entries.length, errors: [], finished_at: null };
    const run = async () => {
      try {
        for (const entry of entries) {
          this.state.current = { model: entry.model, name: entry.account.config.name };
          try { await this.resetAccount(entry); this.state.completed += 1; }
          catch (error) {
            this.state.errors.push({ model: entry.model, name: entry.account.config.name, error: error.message });
            this.retryAfter.set(entry.account, this.now() + 60000);
            this.logger?.warn("remote.browser_rotation.failed", { model: entry.model, accountId: entry.account.config.id, error: error.message });
          }
        }
      } finally {
        cleanup();
        this.state.running = false;
        this.state.current = null;
        this.state.finished_at = this.now();
        this.running = null;
      }
    };
    // Start on the next turn so callers can observe the synchronously acquired lock.
    this.running = Promise.resolve().then(run);
  }
  async resetAccount({ model, driver: pool, queue, account }) {
    if (account.mutating || pool.activeCount(account.config.id) || account.driver.isInitializing?.()) throw conflict("账号正在执行任务或处理浏览器操作");
    account.mutating = true;
    const wasLoggedIn = account.loginState === "ready";
    let expired = false, timeout;
    const operation = (async () => {
      await queue.retireAccount(account.config.id);
      await account.driver.close();
      if (expired || !account.config.enabled) return;
      await account.driver.init({ headless: false });
      if (expired) return;
      account.driver.browserStartedAt = this.now();
      if (wasLoggedIn) {
        const deadline = Date.now() + this.loginWaitMs;
        let loginState;
        do {
          loginState = await pool.probeLoginState(account);
          if (loginState !== "unknown" || expired || Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, this.loginPollMs));
        } while (true);
        if (expired) return;
        if (loginState === "login_required") throw new Error("浏览器已打开，但登录状态未恢复，请检查账号");
        if (loginState !== "ready") throw new Error("浏览器已打开，页面尚未就绪，稍后重试");
      }
      this.retryAfter.delete(account);
      this.logger?.info("remote.browser_rotation.done", { model, accountId: account.config.id });
    })();
    try {
      await Promise.race([operation, new Promise((_, reject) => { timeout = setTimeout(() => {
        expired = true;
        const child = account.driver.browserProcess;
        if (child && child.exitCode === null && !child.signalCode) {
          try { child.kill(); } catch { /* Keep the account reserved until cleanup settles. */ }
        }
        reject(new Error("浏览器重启超时"));
      }, this.timeoutMs); })]);
    } finally {
      clearTimeout(timeout);
      if (expired) operation.then(() => { account.mutating = false; }, () => { account.mutating = false; });
      else account.mutating = false;
    }
  }
  sweep() {
    if (this.running || this.externallyBusy()) return false;
    const entry = this.entries().find(({ driver, queue, account }) => this.due(account) && !queue.browserSwitching && !queue.shuttingDown && !account.mutating && !driver.activeCount(account.config.id) && !account.driver.isInitializing?.());
    if (!entry) return false;
    // When this is the last available account, hold new queued jobs until it restarts.
    const others = [...entry.driver.accounts.values()].some(a => a !== entry.account && a.config.enabled && !a.mutating && a.loginState !== "login_required");
    const previous = entry.queue.browserSwitching;
    if (!others) entry.queue.browserSwitching = true;
    this.start([entry], "auto", () => { if (!others) entry.queue.browserSwitching = previous; });
    return true;
  }
}

module.exports = { BrowserMaintenance };
