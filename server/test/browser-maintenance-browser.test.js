"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { BrowserMaintenance } = require("../browser-maintenance");
const executablePath = process.env.IMAGE_CHATGPT_TEST_BROWSER;

test("browser rotation closes and reopens an isolated persistent profile", { skip: !executablePath, timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "image-browser-reset-test-"));
  let context;
  t.after(async () => {
    if (context) await context.close().catch(() => {});
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("image-browser-reset-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function launch() {
    context = await chromium.launchPersistentContext(root, { executablePath, headless: true, chromiumSandbox: process.platform === "linux" });
    await context.route("http://fixture.local/**", route => route.fulfill({ status: 200, contentType: "text/html", body: "<title>fixture</title>" }));
    const page = context.pages()[0] || await context.newPage();
    await page.goto("http://fixture.local/");
    return page;
  }
  let page = await launch();
  await page.evaluate(() => localStorage.setItem("test-profile-data", "preserved"));
  const original = context;
  const driver = { browserStartedAt: 0, hasLivePage: () => !!context, isInitializing: () => false,
    async close() { await context.close(); context = null; },
    async init() { page = await launch(); } };
  const account = { config: { id: "fixture", name: "fixture", enabled: true }, driver, mutating: false, loginState: "unknown" };
  const pool = { accounts: new Map([["fixture", account]]), activeCount: () => 0 };
  const queue = { activeRuns: new Set(), jobs: [], browserSwitching: false, async retireAccount() {} };
  const maintenance = new BrowserMaintenance({ chatgpt: { driver: pool, queue } }, { maxAgeMs: 7200000, now: () => 7200001 });
  assert.equal(maintenance.sweep(), true);
  await maintenance.running;
  assert.notEqual(context, original);
  assert.equal(original.pages().length, 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("test-profile-data")), "preserved");
  assert.deepEqual(maintenance.state.errors, []);
});
