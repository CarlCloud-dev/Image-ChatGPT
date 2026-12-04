"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { BrowserMaintenance } = require("../browser-maintenance");

function fixture() {
  let now = 10000000;
  const events = [];
  const providers = {};
  function add(model, id, { enabled = true, open = true, age = 7200001 } = {}) {
    let item = providers[model];
    if (!item) {
      const pool = { accounts: new Map(), activeCount: key => pool.active.get(key) || 0, active: new Map(),
        async probeLoginState(account) {
          const state = account.probeState || "ready";
          if (state !== "unknown") account.loginState = state;
          return state;
        },
      };
      item = providers[model] = { driver: pool, queue: { jobs: [], activeRuns: new Set(), browserSwitching: false, async retireAccount(key) { events.push(`retire:${key}`); } } };
    }
    const driver = { live: open, browserStartedAt: now - age, hasLivePage() { return this.live; }, isInitializing: () => false,
      async close() { events.push(`close:${id}`); this.live = false; },
      async init() { events.push(`open:${id}`); this.live = true; } };
    const account = { config: { id, name: id, enabled }, driver, mutating: false, loginState: "ready" };
    item.driver.accounts.set(id, account);
    return account;
  }
  const maintenance = new BrowserMaintenance(providers, { maxAgeMs: 7200000, now: () => now, timeoutMs: 30 });
  return { providers, maintenance, events, add, tick: n => { now += n; } };
}

test("manual reset requires an idle queue and explicit serialization", async () => {
  const f = fixture(), a = f.add("chatgpt", "a"), b = f.add("gemini", "b"), disabled = f.add("chatgpt", "disabled", { enabled: false, open: false });
  f.providers.chatgpt.queue.jobs.push({ status: "queued" });
  assert.throws(() => f.maintenance.startManual(), error => error.status === 409);
  f.providers.chatgpt.queue.jobs.length = 0;
  f.providers.gemini.queue.jobs.push({ status: "running" });
  assert.throws(() => f.maintenance.startManual(), error => error.status === 409);
  f.providers.gemini.queue.jobs.length = 0;
  const status = f.maintenance.startManual();
  assert.equal(status.running, true);
  assert.equal(status.total, 2);
  assert.ok(Object.values(f.providers).every(p => p.queue.browserSwitching));
  assert.throws(() => f.maintenance.startManual(), error => error.status === 409);
  await f.maintenance.running;
  assert.deepEqual(f.events, ["retire:a", "close:a", "open:a", "retire:b", "close:b", "open:b"]);
  assert.equal(a.driver.live, true); assert.equal(b.driver.live, true); assert.equal(disabled.driver.live, false);
  assert.ok(Object.values(f.providers).every(p => !p.queue.browserSwitching));
  assert.equal(f.maintenance.snapshot().completed, 2);
});

test("automatic rotation skips active accounts and holds pending work only when necessary", async () => {
  const f = fixture(), a = f.add("chatgpt", "a"), b = f.add("chatgpt", "b");
  f.providers.chatgpt.driver.active.set("a", 1);
  assert.equal(f.maintenance.sweep(), true);
  await f.maintenance.running;
  assert.deepEqual(f.events, ["retire:b", "close:b", "open:b"]);
  assert.equal(a.driver.live, true);
  assert.equal(f.maintenance.sweep(), false);
  f.providers.chatgpt.driver.active.delete("a");
  b.config.enabled = false;
  assert.equal(f.maintenance.sweep(), true);
  assert.equal(f.providers.chatgpt.queue.browserSwitching, true);
  await f.maintenance.running;
  assert.equal(f.providers.chatgpt.queue.browserSwitching, false);
  assert.equal(a.driver.live, true);
  assert.equal(f.maintenance.sweep(), false);
});

test("automatic rotation restarts due ChatGPT and Gemini browsers independently", async () => {
  const f = fixture(), a = f.add("chatgpt", "chat"), b = f.add("gemini", "gemini");
  assert.equal(f.maintenance.sweep(), true); await f.maintenance.running;
  assert.equal(f.maintenance.sweep(), true); await f.maintenance.running;
  assert.deepEqual(f.events, ["retire:chat", "close:chat", "open:chat", "retire:gemini", "close:gemini", "open:gemini"]);
  assert.equal(a.driver.live, true); assert.equal(b.driver.live, true);
});

test("manual reset closes a disabled browser without reopening it", async () => {
  const f = fixture(), account = f.add("gemini", "disabled", { enabled: false, open: true });
  f.maintenance.startManual(); await f.maintenance.running;
  assert.deepEqual(f.events, ["retire:disabled", "close:disabled"]);
  assert.equal(account.driver.live, false);
});

test("one failed browser does not prevent the remaining browsers from restarting", async () => {
  const f = fixture(), a = f.add("chatgpt", "a"), b = f.add("gemini", "b");
  a.driver.close = async () => { throw new Error("fixture close failure"); };
  f.maintenance.startManual();
  await f.maintenance.running;
  assert.equal(f.maintenance.state.errors.length, 1);
  assert.equal(f.maintenance.state.completed, 1);
  assert.equal(a.mutating, false); assert.equal(b.driver.live, true);
  assert.ok(Object.values(f.providers).every(p => !p.queue.browserSwitching));
});

test("a timed-out close stays reserved and cannot reopen later", async () => {
  const f = fixture(), a = f.add("chatgpt", "a");
  let release, killed = false; a.driver.close = () => new Promise(resolve => { release = resolve; });
  a.driver.browserProcess = { exitCode: null, signalCode: null, kill() { killed = true; } };
  f.maintenance.startManual();
  await f.maintenance.running;
  assert.equal(f.maintenance.state.errors.length, 1);
  assert.equal(killed, true);
  assert.equal(a.mutating, true);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.mutating, false);
  assert.equal(f.events.includes("open:a"), false);
});

test("an enabled browser that failed to reopen is retried after a short delay", async () => {
  const f = fixture(), a = f.add("chatgpt", "a");
  const init = a.driver.init;
  let attempts = 0;
  a.driver.init = async function () { if (++attempts === 1) throw new Error("temporary startup failure"); return init.call(this); };
  assert.equal(f.maintenance.sweep(), true);
  await f.maintenance.running;
  assert.equal(a.driver.live, false);
  assert.equal(f.maintenance.sweep(), false);
  f.tick(60000);
  assert.equal(f.maintenance.sweep(), true);
  await f.maintenance.running;
  assert.equal(a.driver.live, true);
  assert.equal(attempts, 2);
});

test("a temporarily unreadable page stays eligible and browser maintenance can retry", async () => {
  const f = fixture(), a = f.add("chatgpt", "a");
  a.probeState = "unknown";
  f.maintenance.loginWaitMs = 5;
  f.maintenance.loginPollMs = 1;
  assert.equal(f.maintenance.sweep(), true);
  await f.maintenance.running;
  assert.equal(a.driver.live, true);
  assert.equal(a.loginState, "ready");
  assert.match(f.maintenance.state.errors[0].error, /页面尚未就绪/);
  assert.equal(f.maintenance.sweep(), false);
  a.probeState = "ready";
  f.tick(60000);
  assert.equal(f.maintenance.sweep(), true);
  await f.maintenance.running;
  assert.equal(f.maintenance.snapshot().completed, 1);
});

test("a confirmed sign-in page excludes the account after rotation", async () => {
  const f = fixture(), a = f.add("chatgpt", "a");
  a.probeState = "login_required";
  assert.equal(f.maintenance.sweep(), true);
  await f.maintenance.running;
  assert.equal(a.loginState, "login_required");
  assert.match(f.maintenance.state.errors[0].error, /登录状态未恢复/);
  f.tick(60000);
  assert.equal(f.maintenance.sweep(), false);
});
