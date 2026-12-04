"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { ChatGPTDriver } = require("../../electron/chatgptDriver");
const selectors = require("../../config/selectors.json");

// Explicit opt-in keeps this isolated test from starting a browser on production.
const executablePath = process.env.IMAGE_CHATGPT_TEST_BROWSER;
describe("unattended composer draft detection", { skip: !executablePath }, () => {
  let browser;
  before(async () => { browser = await chromium.launch({ executablePath, headless: true }); });
  after(async () => { await browser?.close(); });

  async function inPage(markup, run, { isolated = true } = {}) {
    const page = await browser.newPage();
    try {
      await page.setContent(`<style>textarea,[contenteditable=true]{display:block;min-width:200px;min-height:40px}</style>${markup}`);
      const driver = Object.assign(Object.create(ChatGPTDriver.prototype), {
        cfg: selectors, page, isolatedWorkersUseNewPages: isolated, workerSlot: 1,
        assertTaskActive() {}, ensurePage: async () => page, taskOperation: async operation => operation,
        taskSleep: async () => {}, hasLivePage: () => !page.isClosed(),
        pageUrl: () => "https://chatgpt.com/", isManagedPageUrl: () => true,
        inputState: async () => ({ count: 0, busy: false }),
      });
      await run(driver, page);
    } finally { await page.close(); }
  }

  it("ignores hidden child text in draft and submission checks", async () => {
    await inPage(`<div id="prompt-textarea" contenteditable="true"><span style="display:none">hidden fixture</span></div>`, async driver => {
      const draft = await driver.readComposerDraft();
      assert.equal(draft.found, true);
      assert.equal(draft.text, "");
      assert.equal(draft.mode, "innerText");
      assert.ok(draft.rawLength > 0);
      const submission = await driver.capturePromptSubmissionState("example");
      assert.equal(submission.composerFound, true);
      assert.equal(submission.composerText, "");
      await driver.assertPrimaryComposerClear({ requireComposer: true });
    });
  });

  it("reads and writes the same scoped composer when other editors precede it", async () => {
    await inPage(`<div id="unrelated" contenteditable="true">unrelated fixture</div><textarea>another fixture</textarea>
      <div class="ComposerLayoutInput-hidden" aria-hidden="true"><div contenteditable="true" role="textbox">hidden editor</div></div>
      <form><div class="ComposerLayoutInput-live"><div contenteditable="true" role="textbox"></div></div><div class="composer-attachment-surface" style="width:40px;height:40px"></div><button data-testid="send-button">Send</button></form>`, async (driver, page) => {
      assert.equal((await driver.readComposerDraft()).text, "");
      assert.equal((await driver.composerInteractionState()).writable, true);
      assert.equal((await driver.capturePromptSubmissionState("fixture prompt")).composerText, "");
      assert.equal((await driver.composerAttachmentState()).count, 1);
      const selected = await driver.trySelectors(driver.list("composer"));
      await driver.typeText(selected.sel, "fixture prompt", selected.index);
      assert.equal(await page.locator("#unrelated").innerText(), "unrelated fixture");
      assert.equal(await page.locator("textarea").inputValue(), "another fixture");
      assert.equal(await page.locator(".ComposerLayoutInput-hidden [contenteditable]").innerText(), "hidden editor");
      assert.equal(await page.locator(".ComposerLayoutInput-live [contenteditable]").innerText(), "fixture prompt");
    });
  });

  it("recognizes a logged-in ChatGPT homepage and opens the full editor on desktop", async () => {
    await inPage(`
      <button aria-label="Open profile menu">Profile</button>
      <div id="unrelated" contenteditable="true">Unrelated editor</div>
      <textarea id="pending-home-input" aria-label="Ask ChatGPT"></textarea>
      <script>
        document.getElementById("pending-home-input").addEventListener("click", event => {
          const form = document.createElement("form");
          form.innerHTML = '<div class="ProseMirror" contenteditable="true" role="textbox" aria-label="Ask ChatGPT"></div><input type="file" multiple>';
          event.currentTarget.replaceWith(form);
        });
      </script>`, async (driver, page) => {
      driver.ensureAuthenticatedPageWindowControls = async () => {};
      assert.equal((await driver.composerInteractionState()).hasComposer, false);
      assert.equal(await driver.probeLoginState({ start: false }), "ready");
      await driver.waitForChatPageReady({ stableRounds: 2 });
      const state = await driver.composerInteractionState();
      assert.equal(state.hasComposer, true);
      assert.equal(state.writable, true);
      await driver.assertPrimaryComposerClear({ requireComposer: true });
      await driver.fillComposer("fixture prompt");
      assert.equal(await page.locator("form .ProseMirror").innerText(), "fixture prompt");
      assert.equal(await page.locator("#unrelated").innerText(), "Unrelated editor");
    }, { isolated: false });
  });

  it("does not activate the homepage placeholder when it contains an unsent draft", async () => {
    await inPage('<textarea id="pending-home-input">Existing draft</textarea>', async (driver, page) => {
      await assert.rejects(driver.activatePendingHomeComposer(), error => error.blockWorker && /草稿/.test(error.message));
      assert.equal(await page.locator("#pending-home-input").inputValue(), "Existing draft");
    });
  });

  for (const [name, markup, text] of [
    ["legacy contenteditable", `<div id="prompt-textarea" contenteditable="true">visible draft</div>`, "visible draft"],
    ["legacy textarea", `<textarea id="prompt-textarea">visible draft</textarea>`, "visible draft"],
    ["Gemini editor", `<input-area-v2><div class="ql-editor" contenteditable="true" role="textbox">visible draft</div></input-area-v2>`, "visible draft"],
  ]) {
    it(`recognizes ${name}`, async () => {
      await inPage(markup, async driver => { assert.equal((await driver.readComposerDraft()).text, text); });
    });
  }

  it("preserves and rejects a persistent real draft", async () => {
    await inPage(`<div id="prompt-textarea" contenteditable="true">real draft</div>`, async (driver, page) => {
      let checks = 0;
      const read = driver.readComposerDraft.bind(driver);
      driver.readComposerDraft = async () => { checks++; return read(); };
      await assert.rejects(driver.assertPrimaryComposerClear({ requireComposer: true }), error => error.blockWorker && /草稿/.test(error.message));
      assert.equal(checks, 2);
      assert.equal(await page.locator("#prompt-textarea").innerText(), "real draft");
    });
  });

  it("clears only a recognized restored automation draft before a server task", async () => {
    await inPage(`<div id="prompt-textarea" contenteditable="true">previous automation prompt</div>`, async (driver, page) => {
      driver.findAutomationDraft = text => text === "previous automation prompt" ? "previous-job" : null;
      await driver.assertPrimaryComposerClear({ requireComposer: true, jobId: "next-job", phase: "before_task" });
      assert.equal((await page.locator("#prompt-textarea").innerText()).trim(), "");
    });
  });

  it("does not clear an unknown manual draft even when an automation history is available", async () => {
    await inPage(`<div id="prompt-textarea" contenteditable="true">manual prompt</div>`, async (driver, page) => {
      driver.findAutomationDraft = () => null;
      await assert.rejects(driver.assertPrimaryComposerClear({ requireComposer: true, phase: "before_task" }), /草稿/);
      assert.equal(await page.locator("#prompt-textarea").innerText(), "manual prompt");
    });
  });

  it("rechecks a transient draft before proceeding", async () => {
    await inPage(`<div id="prompt-textarea" contenteditable="true">transient</div>`, async (driver, page) => {
      driver.taskSleep = async () => { await page.locator("#prompt-textarea").fill(""); };
      await driver.assertPrimaryComposerClear({ requireComposer: true });
      assert.equal((await driver.readComposerDraft()).text, "");
    });
  });

  it("fails safely when the composer disappears during recheck", async () => {
    await inPage(`<div id="prompt-textarea" contenteditable="true">transient</div>`, async (driver, page) => {
      driver.taskSleep = async () => { await page.locator("#prompt-textarea").evaluate(el => el.remove()); };
      await assert.rejects(driver.assertPrimaryComposerClear({ requireComposer: true }), /输入区尚未就绪/);
    });
  });

  it("does not treat an unrelated editor as the composer", async () => {
    await inPage(`<div contenteditable="true">unrelated</div><textarea>unrelated</textarea>`, async driver => {
      assert.equal((await driver.readComposerDraft()).found, false);
      await assert.rejects(driver.assertPrimaryComposerClear({ requireComposer: true }), /输入区尚未就绪/);
    });
  });

  it("does not treat another editor as the desktop composer", async () => {
    await inPage(`<div contenteditable="true">unrelated</div><textarea>unrelated</textarea>`, async driver => {
      assert.equal((await driver.readComposerDraft()).found, false);
    }, { isolated: false });
  });

  it("counts a decoded 50 by 28 reference preview without counting loose small icons", async () => {
    await inPage(`
      <form>
        <div id="prompt-textarea" contenteditable="true"></div>
        <div class="composer-attachment-surface"><img id="reference"></div>
        <img id="icon">
      </form>`, async (driver, page) => {
      await page.evaluate(async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 50;
        canvas.height = 28;
        for (const id of ["reference", "icon"]) {
          const image = document.getElementById(id);
          image.src = canvas.toDataURL("image/png");
          await image.decode();
        }
      });
      const state = await driver.composerAttachmentState();
      assert.equal(state.rawImages, 2);
      assert.equal(state.count, 1);
      assert.equal(state.ready, 1);
      assert.equal(state.busy, false);
    }, { isolated: false });
  });

  it("ignores hidden text added after filling the composer", async () => {
    await inPage(`<div id="prompt-textarea" contenteditable="true"></div>`, async (driver, page) => {
      await page.evaluate(() => document.querySelector("#prompt-textarea").addEventListener("input", event => {
        const hidden = document.createElement("span");
        hidden.style.display = "none";
        hidden.textContent = "hidden fixture";
        event.target.append(hidden);
      }));
      await driver.typeText("#prompt-textarea", "fixture prompt");
      assert.equal((await driver.readComposerDraft()).text, "fixture prompt");
    });
  });
});
