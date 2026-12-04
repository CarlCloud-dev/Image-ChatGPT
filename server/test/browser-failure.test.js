"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { ChatGPTDriver } = require("../../electron/chatgptDriver");
const { browserMemoryPressure } = require("../runtime-memory");

function driver(evaluate) {
  const page = { evaluate, isClosed: () => false };
  return Object.assign(Object.create(ChatGPTDriver.prototype), {
    cfg: {}, page, browser: { isConnected: () => true }, context: {},
    isolatedWorkersUseNewPages: true, busy: true, pendingTaskOperations: new Set(),
    ensurePage: async () => page,
  });
}

test("a crashed image-generation page fails immediately instead of polling for ten minutes", async () => {
  const instance = driver(async () => { throw new Error("page.evaluate: Target crashed"); });
  await assert.rejects(instance.waitForNewImage(new Set()), error => error.code === "PAGE_UNAVAILABLE");
  assert.equal(instance.hasLivePage(), false);
});

test("transient navigation evaluation errors do not permanently retire a page", async () => {
  const instance = driver(async () => { throw new Error("Execution context was destroyed, most likely because of a navigation"); });
  await assert.rejects(instance.evaluate(() => 1), /Execution context/);
  assert.equal(instance.pageFailure, undefined);
  assert.equal(instance.hasLivePage(), true);
});

test("an unresponsive page has a bounded individual evaluation deadline", async () => {
  const instance = driver(() => new Promise(() => {}));
  instance.cfg.timing = { page_evaluation_timeout_ms: 1000 };
  await assert.rejects(instance.evaluate(() => 1), error => error.code === "PAGE_UNRESPONSIVE");
  assert.equal(instance.hasLivePage(), false);
});

test("a crash after a saved image returns that image and retires the tab", async () => {
  const instance = driver(async () => null);
  let readinessChecks = 0;
  Object.assign(instance, {
    composerInteractionState: async () => ({ centered: false }),
    waitForChatPageReady: async () => {
      if (++readinessChecks === 2) {
        const error = Object.assign(new Error("page crashed"), { code: "PAGE_UNAVAILABLE" });
        instance.pageFailure = { page: instance.page, error };
        throw error;
      }
    },
    withInputLock: action => action(), withUploadLock: (_files, _progress, action) => action(),
    recoverAutomationDraft: async () => {}, assertPrimaryComposerClear: async () => {},
    composerAttachmentState: async () => ({ count: 0 }), uploadInputImages: async () => [],
    collectImageSrcs: async () => new Set(), captureResponseBoundary: async () => ({ assistants: 0, users: 0 }),
    submitPrompt: async () => ({ lastUserKey: "fixture-user" }), waitForNewImage: async () => "fixture-source",
    downloadImage: async () => "saved-image.png",
  });
  const result = await instance.generate({ prompt: "fixture prompt", jobId: "fixture" });
  assert.equal(result.success, true);
  assert.deepEqual(result.image_paths, ["saved-image.png"]);
  assert.equal(result.retireWorker, true);
});

test("memory pressure uses the container limit and tolerates other operating systems", () => {
  const read = values => file => values[file.split("/").pop()];
  assert.equal(browserMemoryPressure(read({ "memory.max": "1000", "memory.current": "750" })), true);
  assert.equal(browserMemoryPressure(read({ "memory.max": "1000", "memory.current": "749" })), false);
  assert.equal(browserMemoryPressure(read({ "memory.max": "max", "memory.current": "100000" })), false);
  assert.equal(browserMemoryPressure(() => { throw new Error("not Linux"); }), false);
});
