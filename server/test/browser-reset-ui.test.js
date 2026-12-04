"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");
const executablePath = process.env.IMAGE_CHATGPT_TEST_BROWSER;

test("reset control confirms, checks task state and shows reset progress", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8").replace('<script src="/app.js" defer></script>', "");
    await page.route("http://fixture.local/**", route => route.request().url().endsWith("/app.css")
      ? route.fulfill({ status: 200, contentType: "text/css", body: fs.readFileSync(path.join(__dirname, "../public/app.css"), "utf8") })
      : route.fulfill({ status: 200, contentType: "text/html", body: html }));
    await page.goto("http://fixture.local/");
    await page.evaluate(() => {
      const account = { id: "default", name: "测试账号", enabled: true, logged_in: true, browser: true, active: 0, environments: 0 };
      const provider = { browser: true, logged_in: true, accounts: [account], queue: { concurrency: 3, active: 0, queued: 0 } };
      window.fixtureStatus = { api_enabled: true, providers: { chatgpt: structuredClone(provider), gemini: structuredClone(provider) }, browser_reset: { running: false, errors: [] } };
      window.fixtureCalls = [];
      window.fetch = async (url, options = {}) => {
        window.fixtureCalls.push({ url, body: options.body });
        if (url === "/admin/reset-browsers") {
          if (window.fixtureStatus.providers.chatgpt.queue.active) return { ok: false, status: 409, json: async () => ({ error: "仍有任务运行" }) };
          window.fixtureStatus.browser_reset = { running: true, completed: 0, total: 2, errors: [] };
          return { ok: true, json: async () => ({ ok: true }) };
        }
        const result = url === "/admin/status" ? window.fixtureStatus : url === "/admin/key" ? { api_key: "fixture" } : { jobs: [], page: 1, pages: 1, total: 0 };
        return { ok: true, json: async () => result };
      };
    });
    await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8") });
    const reset = page.locator("#reset-browsers");
    await reset.waitFor({ state: "visible" });
    assert.equal(await reset.isEnabled(), true);
    assert.equal(await page.evaluate(() => document.querySelector("#reset-browsers").nextElementSibling.id), "connection");
    await reset.click();
    assert.equal(await page.locator("#reset-browsers-dialog").evaluate(el => el.open), true);
    if (process.env.IMAGE_RESET_TEST_SCREENSHOT) await page.screenshot({ path: process.env.IMAGE_RESET_TEST_SCREENSHOT });
    assert.equal(await page.evaluate(() => fixtureCalls.some(c => c.url === "/admin/reset-browsers")), false);
    await page.locator("#cancel-reset").click();
    await reset.click();
    await page.evaluate(() => { fixtureStatus.providers.chatgpt.queue.active = 1; });
    await page.locator("#confirm-reset").click();
    await page.waitForFunction(() => document.querySelector("#notice").textContent.includes("仍有任务运行"));
    assert.equal(await reset.isDisabled(), true);
    await page.evaluate(async () => { fixtureStatus.providers.chatgpt.queue.active = 0; await refresh(); });
    await reset.click();
    await page.locator("#confirm-reset").click();
    await page.waitForFunction(() => document.querySelector("#reset-browsers").textContent.includes("重置中"));
    assert.equal(await reset.isDisabled(), true);
    assert.equal(await page.evaluate(() => JSON.parse(fixtureCalls.find(c => c.url === "/admin/reset-browsers").body).confirm), true);
  } finally { await browser.close(); }
});
