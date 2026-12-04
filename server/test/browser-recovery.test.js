"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { ChatGPTDriver } = require("../../electron/chatgptDriver");

function driver() {
  return Object.assign(Object.create(ChatGPTDriver.prototype), {
    isolatedWorkersUseNewPages: true, workerGeneration: 4, activeWorkers: 2,
  });
}

function worker(generation) {
  return {
    workerGeneration: generation, usesPrimaryPage: false,
    page: { isClosed: () => true },
    async detachDebugger() {}, releaseDeferredReferences() {},
  };
}

test("browser disconnect retires old reservations and late releases cannot affect new workers", async () => {
  const d = driver();
  const old = worker(4);
  d.resetRuntimeRefs();
  assert.equal(d.workerGeneration, 5);
  assert.equal(d.activeWorkers, 0);
  d.activeWorkers = 2;
  await d.releaseIsolatedWorker(old);
  assert.equal(d.activeWorkers, 2);
  const current = worker(5);
  await d.releaseIsolatedWorker(current);
  await d.releaseIsolatedWorker(current);
  assert.equal(d.activeWorkers, 1);
});

test("a failed old page creation cannot release a new browser reservation", async () => {
  const d = driver();
  d.activeWorkers = 0;
  let rejectPage, startedPage;
  const started = new Promise(resolve => { startedPage = resolve; });
  d.context = { newPage: () => { startedPage(); return new Promise((_, reject) => { rejectPage = reject; }); } };
  d.ensurePage = async () => {};
  const pending = d.createIsolatedWorker(null, 1);
  await started;
  assert.equal(d.activeWorkers, 1);
  d.resetRuntimeRefs();
  d.activeWorkers = 1;
  rejectPage(new Error("old browser disconnected"));
  await assert.rejects(pending, /old browser disconnected/);
  assert.equal(d.activeWorkers, 1);
});

test("a page arriving after browser replacement is closed and never returned", async () => {
  const d = driver();
  d.activeWorkers = 0;
  let resolvePage, startedPage, closed = false;
  const started = new Promise(resolve => { startedPage = resolve; });
  d.context = { newPage: () => { startedPage(); return new Promise(resolve => { resolvePage = resolve; }); } };
  d.ensurePage = async () => {};
  const pending = d.createIsolatedWorker(null, 1);
  await started;
  d.resetRuntimeRefs();
  d.activeWorkers = 1;
  resolvePage({ isClosed: () => closed, async close() { closed = true; } });
  await assert.rejects(pending, /环境已重置/);
  assert.equal(closed, true);
  assert.equal(d.activeWorkers, 1);
});

test("a hung main-tab recovery times out once for concurrent callers and allows a fresh browser", async () => {
  const d = driver();
  d.activeWorkers = 0;
  d.cfg = { timing: { main_page_recovery_timeout_ms: 30 } };
  d.browser = { isConnected: () => true };
  let resolvePage;
  d.context = { newPage: () => new Promise(resolve => { resolvePage = resolve; }) };
  d.detachDebugger = async () => {};
  const child = new EventEmitter();
  Object.assign(child, { exitCode: null, signalCode: null, kill() { setImmediate(() => { child.exitCode = 0; child.emit('exit'); }); } });
  d.browserProcess = child;
  const attempts = await Promise.allSettled([d.ensurePage(), d.ensurePage(), d.ensurePage()]);
  assert.ok(attempts.every(result => result.status === 'rejected' && result.reason.code === 'MAIN_PAGE_RECOVERY_TIMEOUT'));
  assert.equal(d.workerGeneration, 5);
  assert.equal(d.mainPageRecoveryPromise, null);
  assert.equal(d.browserProcess, null);
  let closed = false;
  resolvePage({ isClosed: () => closed, async close() { closed = true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, true);
  assert.equal(d.page, null);
  const replacement = { isClosed: () => false };
  d.init = async () => { d.browser = { isConnected: () => true }; d.context = {}; d.page = replacement; };
  assert.equal(await d.ensurePage(), replacement);
});

test("a recovery timeout does not close a browser with active workers and ignores a late tab", async () => {
  const d = driver();
  d.cfg = { timing: { main_page_recovery_timeout_ms: 30 } };
  d.browser = { isConnected: () => true };
  let resolvePage;
  d.context = { newPage: () => new Promise(resolve => { resolvePage = resolve; }) };
  d.detachDebugger = async () => {};
  let killed = false;
  d.browserProcess = { exitCode: null, signalCode: null, kill() { killed = true; } };
  await assert.rejects(d.ensurePage(), error => error.code === 'MAIN_PAGE_RECOVERY_TIMEOUT');
  assert.equal(killed, false);
  assert.equal(d.workerGeneration, 4);
  assert.equal(d.activeWorkers, 2);
  let closed = false;
  resolvePage({ isClosed: () => closed, async close() { closed = true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, true);
});
