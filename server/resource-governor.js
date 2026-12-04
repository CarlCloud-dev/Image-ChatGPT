"use strict";
const { memorySnapshot } = require("./runtime-memory");

class ResourceGovernor {
  constructor(providers, { sample = memorySnapshot, now = Date.now, enabled = true, idleMs = 0, externallyBusy = () => false, logger } = {}) {
    Object.assign(this, { providers, sample, now, enabled, idleMs, externallyBusy, logger });
    this.held = false; this.sampleAt = -Infinity; this.sweeping = false;
    this.waiting = new WeakMap();
    for (const { driver, queue } of Object.values(providers)) {
      const pick = queue.pickNext.bind(queue), status = queue.status.bind(queue);
      queue.pickNext = () => {
        const job = pick();
        if (!job) return null;
        const accounts = [...driver.accounts.values()].filter(a => a.config.enabled);
        if (accounts.length && accounts.every(a => a.mutating)) return null;
        if (!this.snapshot().dispatch_held) { this.waiting.delete(job); return job; }
        for (const pending of queue.jobs) {
          if (pending.status === "queued" && !this.waiting.has(pending)) this.waiting.set(pending, this.now());
        }
        // Resource starvation is a terminal error, never an indefinite queue or replay.
        if (this.now() - this.waiting.get(job) >= 120000) {
          job.status = "failed"; job.finished_at = this.now() / 1000;
          job.error = "服务器内存紧张，等待资源超过 2 分钟，本次任务未发送，请稍后重新提交";
          job.stage = "failed"; job.detail = job.error;
          queue.emitEvent({ type: "job_updated", job: queue.publicJob(job) });
          this.waiting.delete(job);
        }
        return null;
      };
      queue.status = () => {
        const current = status();
        return this.snapshot().dispatch_held ? { ...current, dispatch_hold: "内存紧张，等待释放资源" } : current;
      };
    }
  }
  snapshot() {
    if (this.now() - this.sampleAt >= 1000) {
      this.memory = this.sample(); this.sampleAt = this.now();
      this.held = this.enabled && this.memory.ratio >= (this.held ? 0.70 : 0.85);
      if (!this.held) this.waiting = new WeakMap();
    }
    return { ...this.memory, dispatch_held: this.held, idle_browser_minutes: this.idleMs / 60000 };
  }
  async sweep() {
    if (this.sweeping || this.externallyBusy()) return;
    this.sweeping = true;
    try {
      for (const [model, { driver: pool, queue }] of Object.entries(this.providers)) {
        if (queue.browserSwitching || queue.shuttingDown) continue;
        for (const account of pool.accounts.values()) {
          if (this.externallyBusy()) return;
          if (!account.config.enabled || account.loginState !== "ready" || account.mutating || pool.activeCount(account.config.id) || account.driver.isInitializing?.() || !account.driver.hasLivePage()) continue;
          const pressure = this.snapshot().dispatch_held;
          const idle = this.now() - (account.lastActivityAt || account.driver.browserStartedAt || this.now());
          if (!pressure && (!this.idleMs || idle < this.idleMs || queue.jobs.some(j => j.status === "queued"))) continue;
          account.mutating = true;
          try {
            await queue.retireAccount(account.config.id);
            await account.driver.close();
            account.sleeping = true;
            this.logger?.info("remote.account.sleep", { model, accountId: account.config.id, reason: pressure ? "memory" : "idle" });
          } catch (e) { this.logger?.warn("remote.account.sleep_failed", { model, error: e.message }); }
          finally { account.mutating = false; }
        }
      }
    } finally { this.sweeping = false; }
  }
}
module.exports = { ResourceGovernor };
