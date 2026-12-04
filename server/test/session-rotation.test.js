"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { QueueManager } = require("../../electron/queueManager");
const { installSessionRotation } = require("../queue-policy");

function fixture({ taskLimit = 30, maxAgeMs = 7200000, generate, memoryPressure } = {}) {
  let time = 1000000, created = 0;
  const closed = [];
  const driver = {
    getBrowserEngine: () => "chrome", uploadCoordinator: { resume() {} },
    async createIsolatedWorker() {
      const id = created++;
      const worker = {
        id, usesPrimaryPage: false, hasLivePage: () => true, hasPendingTaskOperations: () => false,
        conversationKey: url => url?.includes("/c/") ? url : null,
        pageUrl: () => worker.url || "https://chatgpt.com/",
        async generate() {
          if (generate) await generate(id);
          worker.url = `https://chatgpt.com/c/${id}`;
          return { success: true, image_paths: [`${id}.png`] };
        },
      };
      return worker;
    },
    async releaseIsolatedWorker(worker) { closed.push(worker.id); },
  };
  const queue = new QueueManager(driver, { resetFailedWorkers: true, taskTimeoutMs: 10000 });
  const policy = installSessionRotation(queue, driver, { taskLimit, maxAgeMs, provider: "test", now: () => time, memoryPressure });
  return { queue, driver, policy, closed, setTime: value => { time = value; }, getCreated: () => created };
}

test("memory pressure retires a finished tab while another task keeps running", async () => {
  let pressured = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ memoryPressure: () => pressured, generate: async id => { if (id === 0) await gate; } });
  const first = f.queue.enqueue("still running");
  const pending = f.queue.runJob(first, { slotId: 0 });
  await new Promise(resolve => setImmediate(resolve));
  pressured = true;
  const second = f.queue.enqueue("finished");
  await f.queue.runJob(second, { slotId: 1 });
  assert.equal(second.status, "done");
  assert.equal(first.status, "running");
  assert.deepEqual(f.closed, [1]);
  release();
  await pending;
  assert.equal(first.status, "done");
  assert.deepEqual(f.closed, [1, 0]);
});

test("expired idle slot closes its tab and next task creates a fresh one", async () => {
  const { queue, policy, closed, setTime, getCreated } = fixture();
  await queue.runJob(queue.enqueue("first"), { slotId: 0 });
  setTime(1000000 + 3600000);
  await queue.runJob(queue.enqueue("other"), { slotId: 1 });
  setTime(1000000 + 7200000);
  queue.activeSlots.add(0);
  assert.equal(await policy.retireExpiredWorkers(), 0);
  queue.activeSlots.delete(0);
  assert.equal(await policy.retireExpiredWorkers(), 1);
  assert.deepEqual(closed, [0]);
  assert.equal(queue.workerSlots.has("chrome:1"), true);
  const next = queue.enqueue("next");
  await queue.runJob(next, { slotId: 0 });
  assert.equal(next.status, "done");
  assert.equal(getCreated(), 3);
});

test("an expired running task completes before its worker tab is closed", async () => {
  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const { queue, policy, closed, setTime } = fixture({ generate: async () => { start(); await gate; } });
  const job = queue.enqueue("running");
  const task = queue.runJob(job, { slotId: 0 });
  await started;
  setTime(1000000 + 7200000);
  assert.equal(await policy.retireExpiredWorkers(), 0);
  assert.deepEqual(closed, []);
  finish();
  await task;
  assert.equal(job.status, "done");
  assert.equal(await policy.retireExpiredWorkers(), 1);
  assert.deepEqual(closed, [0]);
});

test("a session at its completed-task limit is replaced before reuse", async () => {
  const { queue, closed, getCreated } = fixture({ taskLimit: 2 });
  for (let i = 0; i < 2; i++) await queue.runJob(queue.enqueue(`first ${i}`), { slotId: 0 });
  assert.equal(getCreated(), 1);
  const third = queue.enqueue("third");
  await queue.runJob(third, { slotId: 0 });
  assert.equal(third.status, "done");
  assert.equal(getCreated(), 2);
  assert.deepEqual(closed, [0]);
});

test("an environment becoming active during another tab closure is not retired", async () => {
  const { queue, driver, policy, closed, setTime } = fixture();
  await queue.runJob(queue.enqueue("first"), { slotId: 0 });
  await queue.runJob(queue.enqueue("second"), { slotId: 1 });
  setTime(1000000 + 7200000);
  let started, release;
  const closing = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  driver.releaseIsolatedWorker = async worker => { if (worker.id === 0) { started(); await gate; } closed.push(worker.id); };
  const sweep = policy.retireExpiredWorkers();
  await closing;
  queue.activeSlots.add(1);
  release();
  assert.equal(await sweep, 1);
  assert.deepEqual(closed, [0]);
  assert.equal(queue.workerSlots.has("chrome:1"), true);
});
