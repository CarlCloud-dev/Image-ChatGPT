"use strict";

// Track completed work for each provider's session rotation without sharing
// execution permits between the providers' independent queues.
function trackCompletedSessions(queue, driver, sessionStats, afterCompleted) {
  const runJob = queue.runJob.bind(queue);
  queue.runJob = async (job, options = {}) => {
    if (queue.shuttingDown || job.status !== "queued") return;
    await runJob(job, options);
    if (job.status !== "done") return;
    const key = `${driver.getBrowserEngine()}:${options.slotId || 0}`;
    const state = sessionStats.get(queue.workerSlots.get(key));
    if (state) state.completed += 1;
    if (afterCompleted) await afterCompleted(options.slotId || 0, queue.workerSlots.get(key));
  };
}

function installSessionRotation(queue, driver, { taskLimit, maxAgeMs, provider, logger, memoryPressure = () => false, now = Date.now }) {
  const sessionStats = new WeakMap();
  const acquire = queue.acquireWorker.bind(queue);
  const session = record => {
    let state = sessionStats.get(record);
    if (!state) { state = { startedAt: now(), completed: 0 }; sessionStats.set(record, state); }
    return state;
  };
  const reasonDue = record => {
    const state = sessionStats.get(record);
    if (!state) return null;
    if (state.completed > 0 && memoryPressure()) return "memory_pressure";
    if (state.completed >= taskLimit) return "task_limit";
    if (now() - state.startedAt >= maxAgeMs) return "age_limit";
    return null;
  };
  queue.acquireWorker = async (slotId, progress, signal) => {
    let record = await acquire(slotId, progress, signal);
    session(record);
    const reason = reasonDue(record);
    if (!reason) return record;
    if (signal?.aborted) throw signal.reason;
    if (progress) await progress("ready", "正在更换会话环境");
    await queue.resetWorker(slotId);
    if (signal?.aborted) throw signal.reason;
    record = await acquire(slotId, progress, signal);
    session(record);
    logger?.info("remote.session.rotated", { provider, slot: slotId + 1, reason });
    return record;
  };
  trackCompletedSessions(queue, driver, sessionStats, async (slotId, record) => {
    if (!record || !memoryPressure() || record.worker?.usesPrimaryPage || record.worker?.hasPendingTaskOperations?.()) return;
    await queue.resetWorker(slotId);
    logger?.info("remote.session.retired", { provider, slot: slotId + 1, reason: "memory_pressure" });
  });
  let sweeping = false;
  async function retireExpiredWorkers() {
    if (sweeping || queue.shuttingDown || queue.browserSwitching) return 0;
    sweeping = true;
    let retired = 0;
    try {
      for (const [key, record] of [...queue.workerSlots]) {
        const prefix = `${driver.getBrowserEngine()}:`;
        if (!key.startsWith(prefix)) continue;
        const slotId = Number(key.slice(prefix.length));
        if (!Number.isSafeInteger(slotId) || slotId < 0 || !record.worker || record.worker.usesPrimaryPage || record.pending || record.cleanupPending) continue;
        if (queue.activeSlots.has(slotId) || queue.jobs.some(job => job.status === "running" && job.worker_slot === slotId + 1)) continue;
        if (record.worker.hasPendingTaskOperations?.()) continue;
        const reason = reasonDue(record);
        if (!reason || queue.workerSlots.get(key) !== record) continue;
        await queue.resetWorker(slotId);
        retired += 1;
        logger?.info("remote.session.retired", { provider, slot: slotId + 1, reason });
      }
      return retired;
    } finally { sweeping = false; }
  }
  return { retireExpiredWorkers };
}

module.exports = { trackCompletedSessions, installSessionRotation };
