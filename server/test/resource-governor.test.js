"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { ResourceGovernor } = require("../resource-governor");
const { memorySnapshot } = require("../runtime-memory");
const { serverSettings } = require("../settings");
function fixture() {
  let now = 1000000, ratio = 0.5;
  const providers = {};
  for (const model of ["chatgpt", "gemini"]) {
    const a = { config: { id: "default", enabled: true }, loginState: "ready", lastActivityAt: 1,
      driver: { live: true, hasLivePage() { return this.live; }, async close() { this.live = false; } } };
    providers[model] = { driver: { accounts: new Map([["default", a]]), count: 0, activeCount() { return this.count; } },
      queue: { jobs: [], pickNext() { return this.jobs.find(j => j.status === "queued"); }, status() { return { dispatch_hold: this.accountHold || null }; }, async retireAccount() {}, emitEvent() {}, publicJob(j) { return j; } } };
  }
  const governor = new ResourceGovernor(providers, { sample: () => ({ ratio }), now: () => now, idleMs: 900000 });
  return { providers, governor, tick: n => now += n, pressure: n => { ratio = n; now += 1001; } };
}
test("memory pressure holds both queues without changing their independent capacity, then automatically releases", () => {
  const f = fixture();
  for (const p of Object.values(f.providers)) p.queue.jobs.push({ status: "queued" });
  f.pressure(0.86);
  for (const p of Object.values(f.providers)) assert.equal(p.queue.pickNext(), null);
  f.pressure(0.75); assert.equal(f.governor.snapshot().dispatch_held, true);
  f.pressure(0.69);
  for (const p of Object.values(f.providers)) assert.equal(p.queue.pickNext().status, "queued");
});
test("resource starvation fails an unsent task rather than leaving it stuck", () => {
  const f = fixture(), q = f.providers.chatgpt.queue, job = { status: "queued" };
  const next = {status:"queued"};
  q.jobs.push(job, next); f.pressure(0.9); q.pickNext(); f.tick(120001); q.pickNext(); q.pickNext();
  assert.equal(job.status, "failed"); assert.match(job.error, /未发送/);
  assert.equal(next.status, "failed");
});
test("normal memory pressure reporting preserves an account recovery hold", () => {
  const f = fixture(), q = f.providers.chatgpt.queue;
  q.accountHold = "等待账号恢复";
  assert.equal(q.status().dispatch_hold, q.accountHold);
  f.pressure(0.86);
  assert.match(q.status().dispatch_hold, /内存紧张/);
  f.pressure(0.69);
  assert.equal(q.status().dispatch_hold, q.accountHold);
});
test("idle browsers sleep but active accounts and user desktop sessions are preserved", async () => {
  const f = fixture(); f.providers.chatgpt.driver.count = 1;
  await f.governor.sweep();
  assert.equal(f.providers.chatgpt.driver.accounts.get("default").driver.live, true);
  assert.equal(f.providers.gemini.driver.accounts.get("default").sleeping, true);
  f.providers.chatgpt.driver.count = 0; f.governor.externallyBusy = () => true;
  await f.governor.sweep(); assert.equal(f.providers.chatgpt.driver.accounts.get("default").driver.live, true);
});
test("a queue waits during idle browser closure, then can wake its enabled account", async () => {
  const f = fixture(), p = f.providers.chatgpt, a = p.driver.accounts.get("default");
  let release; a.driver.close = () => new Promise(r => { release = r; });
  const sweep = f.governor.sweep(); await new Promise(r => setImmediate(r));
  p.queue.jobs.push({status:"queued"}); assert.equal(p.queue.pickNext(), null);
  release(); await sweep; assert.equal(p.queue.pickNext().status, "queued");
});
test("memory accounting discounts reclaimable page cache", () => {
  const values = { '/proc/meminfo': 'MemTotal: 1000000 kB\nMemAvailable: 900000 kB', '/sys/fs/cgroup/memory.max': '100000', '/sys/fs/cgroup/memory.current': '90000', '/sys/fs/cgroup/memory.stat': 'inactive_file 30000' };
  const s = memorySnapshot(p => { if (!(p in values)) throw Error(); return values[p]; });
  assert.equal(s.ratio, 0.6); assert.equal(s.source, "container");
});
test("migration origin is configurable without accepting insecure or malformed origins", () => {
  assert.equal(serverSettings({ IMAGE_PUBLIC_ORIGIN:"https://image.home.arpa:8443", IMAGE_IDLE_BROWSER_MINUTES:"15" }).idleBrowserMs, 900000);
  for (const origin of ["http://example.com", "https://name:secret@example.com", "https://example.com/path"]) assert.throws(() => serverSettings({IMAGE_PUBLIC_ORIGIN:origin}));
});
