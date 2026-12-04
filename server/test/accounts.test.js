"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AccountStore, AccountPool, AccountQueueManager } = require("../accounts");
const { createAccountDriverFactory, waitForBrowserExit } = require("../account-browser");
const { EventEmitter } = require("node:events");
const { installSessionRotation } = require("../queue-policy");

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "image-accounts-test-"));
  t.after(() => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}
function fixture(t, generate = async () => ({ success: true, image_paths: ["fixture.png"] }), model = "chatgpt") {
  const store = new AccountStore(directory(t)), created = [], closed = [], starts = [];
  let sequence = 0;
  const pool = new AccountPool(model, store, (provider, config) => ({
    live: true, loggedIn: true, uploadCoordinator: { resume() {}, block() {} },
    hasLivePage() { return this.live; }, async isLoggedIn() { return this.loggedIn; },
    async init() { this.live = true; }, async showWindow() {}, async close() { this.live = false; },
    async createIsolatedWorker(url, slot) {
      const serial = sequence++;
      created.push({ account: config.id, url, slot, serial });
      const worker = { serial, url: url || `https://${provider}.example/`,
        hasLivePage: () => true, hasPendingTaskOperations: () => false,
        conversationKey: value => value?.includes("/c/") ? value : null, pageUrl: () => worker.url,
        async generate(options) {
          worker.url = `https://${provider}.example/c/${config.id}-${serial}`;
          starts.push({ account: config.id, slot, ...options });
          return generate(config.id, options);
        } };
      return worker;
    },
    async releaseIsolatedWorker(worker) { closed.push({ account: config.id, serial: worker.serial }); },
  }));
  const queue = new AccountQueueManager(pool, { resetFailedWorkers: true, taskTimeoutMs: 15000 });
  t.after(() => queue.stop());
  return { store, pool, queue, created, closed, starts };
}
async function addReady(pool, name) {
  const account = pool.add(name);
  assert.equal(account.config.enabled, false);
  await pool.update(account.config.id, { enabled: true });
  return account.config.id;
}
async function until(condition, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition(), "condition was not reached");
}

test("upload quota disables only the affected ChatGPT account, persists the label, and closes it after its other task finishes", async t => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const running = new Promise(resolve => { started = resolve; });
  let f;
  f = fixture(t, async (id, options) => {
    if (options.prompt === "ongoing") { started(); await gate; return { success: true, image_paths: ["other.png"] }; }
    if (options.prompt === "limited") {
      f.pool.get(id).driver.uploadCoordinator.block({ uploadKind: "limit" });
      return { success: false, error: "upload limit reached" };
    }
    return { success: true, image_paths: ["next.png"] };
  });
  const other = await addReady(f.pool, "second");
  const first = f.queue.enqueue("ongoing");
  const firstRun = f.queue.runJob(first, { slotId: 0 });
  await running;
  const second = f.queue.enqueue("limited");
  // Occupy the second account so the third claim selects the first account.
  const reserved = f.pool.claim(1);
  assert.equal(reserved.account.config.id, other);
  await f.queue.runJob(second, { slotId: 2 });
  assert.equal(second.status, "failed");
  assert.equal(f.pool.get("default").config.enabled, false);
  assert.equal(f.pool.get("default").config.disabled_reason, "limit");
  assert.equal(f.pool.get("default").driver.live, true);
  assert.equal(new AccountStore(f.store.root).entries("chatgpt")[0].disabled_reason, "limit");
  const next = f.pool.claim(3);
  assert.equal(next.account.config.id, other);
  f.pool.releaseClaim(3, next);
  f.pool.releaseClaim(1, reserved);
  release(); await firstRun;
  assert.equal(first.status, "done");
  assert.equal(f.pool.get("default").driver.live, false);
  await f.pool.open("default");
  await f.pool.update("default", { enabled: true });
  assert.equal(f.pool.get("default").config.enabled, true);
  assert.equal(f.pool.get("default").config.disabled_reason, undefined);
});

test("ordinary upload failures and Gemini quota do not disable ChatGPT accounts", async t => {
  const f = fixture(t);
  f.pool.get("default").driver.uploadCoordinator.block({ uploadKind: "network", httpStatus: 500 });
  assert.equal(f.pool.get("default").config.enabled, true);
  const g = fixture(t, undefined, "gemini");
  g.pool.get("default").driver.uploadCoordinator.block({ uploadKind: "limit", httpStatus: 429 });
  assert.equal(g.pool.get("default").config.enabled, true);
});

test("restored drafts match only completed automation from the same account", async t => {
  const f = fixture(t);
  const second = await addReady(f.pool, "second");
  const known = f.queue.enqueue("known  automation\n prompt");
  Object.assign(known, { account_id: "default", started_at: 1, status: "failed" });
  const running = f.queue.enqueue("still running");
  Object.assign(running, { account_id: "default", started_at: 1, status: "running" });
  assert.equal(f.pool.get("default").driver.findAutomationDraft("known automation prompt"), known.job_id);
  assert.equal(f.pool.get(second).driver.findAutomationDraft("known automation prompt"), null);
  assert.equal(f.pool.get("default").driver.findAutomationDraft("still running"), null);
  assert.equal(f.pool.get("default").driver.findAutomationDraft("unrelated manual draft"), null);
});

test("first-run migration preserves default profiles and new accounts have distinct paths", t => {
  const root = directory(t), store = new AccountStore(root);
  const paths = { dataRoot: root, configDir: path.join(root,"config"), selectorsJson: path.resolve(__dirname,"../../config/selectors.json"), outputDir:path.join(root,"output") };
  const factory = createAccountDriverFactory(paths, store);
  const original = factory("chatgpt", store.entries("chatgpt")[0]);
  const gemini = factory("gemini", store.entries("gemini")[0]);
  assert.equal(original.browserProfileDir(), path.join(root,"browser_profile"));
  assert.equal(gemini.browserProfileDir(), path.join(root,"browser_profile_gemini_chrome"));
  const account = { id:"a1234567890abcdef", name:"other", enabled:false };
  const other = factory("chatgpt",account);
  assert.notEqual(other.browserProfileDir(),original.browserProfileDir());
  assert.equal(other.paths.dataRoot, path.join(root,"accounts","chatgpt",account.id));
  assert.equal(other.paths.stateJson,path.join(other.paths.dataRoot,"config","chat_state.json"));
  assert.equal(other.outputDir(),original.outputDir());
  assert.equal(new AccountStore(root).entries("chatgpt")[0].enabled,true);
});

for (const model of ["chatgpt", "gemini"]) {
  test(`${model}: three simultaneous tasks use three independent accounts`, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const f = fixture(t, async () => { await gate; return {success:true,image_paths:["fixture.png"]}; }, model);
    const second = await addReady(f.pool,"second"), third = await addReady(f.pool,"third");
    const jobs = Array.from({length:3},(_,i)=>f.queue.enqueue(`fixture ${i}`,{inputImages:["ref-1.png","ref-2.png"]}));
    const runs = jobs.map((job,slotId)=>f.queue.runJob(job,{slotId}));
    try {
      await until(()=>f.starts.length===3);
      assert.deepEqual(f.starts.map(s=>s.account),["default",second,third]);
      assert.deepEqual([...f.pool.claims.values()].map(c=>f.pool.activeCount(c.account.config.id)),[1,1,1]);
      assert.ok(f.starts.every(s=>s.inputImages.join(",")==="ref-1.png,ref-2.png"));
    } finally { release(); await Promise.all(runs); }
    assert.ok(jobs.every(job=>job.status==="done"));
    assert.deepEqual(jobs.map(j=>j.account_name),["账号 1","second","third"]);
    assert.equal(f.pool.claims.size,0);
  });
}

test("five provider slots balance across two accounts without reducing total concurrency", async t => {
  let release;
  const gate=new Promise(resolve=>{release=resolve});
  const f=fixture(t,async()=>{await gate;return {success:true,image_paths:["fixture.png"]}});
  const second=await addReady(f.pool,"second");
  const jobs=Array.from({length:5},()=>f.queue.enqueue("fixture"));
  const runs=jobs.map((job,slotId)=>f.queue.runJob(job,{slotId}));
  try {
    await until(()=>f.starts.length===5);
    assert.equal(f.pool.activeCount("default"),3);
    assert.equal(f.pool.activeCount(second),2);
  } finally {release();await Promise.all(runs)}
});

test("disabling a busy account drains its task and routes later work to another account", async t => {
  let release;
  const gate=new Promise(resolve=>{release=resolve});
  const f=fixture(t,async id=>{if(id==="default")await gate;return {success:true,image_paths:["fixture.png"]}});
  const second=await addReady(f.pool,"second");
  const first=f.queue.enqueue("first"), next=f.queue.enqueue("next");
  const run=f.queue.runJob(first,{slotId:0});
  await until(()=>f.starts.length===1);
  await f.pool.update("default",{enabled:false});
  assert.equal(f.pool.get("default").driver.live,true);
  await f.queue.runJob(next,{slotId:1});
  assert.equal(next.account_id,second); assert.equal(next.status,"done");
  assert.equal(first.status,"running");
  release();await run; assert.equal(first.status,"done");
  assert.equal(f.pool.get("default").driver.live,false);
  assert.equal(f.pool.get(second).driver.live,true);
});

for (const model of ["chatgpt", "gemini"]) {
  test(`${model} disabling an idle account closes its browser and enabling it reopens it`, async t => {
    const f = fixture(t, undefined, model), account = f.pool.get("default");
    await f.queue.runJob(f.queue.enqueue("first"), { slotId: 0 });
    await f.pool.update("default", { enabled: false });
    assert.equal(account.driver.live, false);
    assert.equal(f.queue.workerSlots.size, 0);
    await f.pool.update("default", { enabled: true });
    assert.equal(account.driver.live, true);
    assert.equal(account.config.enabled, true);
    const next = f.queue.enqueue("next");
    await f.queue.runJob(next, { slotId: 0 });
    assert.equal(next.status, "done");
    assert.equal(f.created.at(-1).url, null);
  });
}

test("disabling an account waits for all its concurrent tasks", async t => {
  let releaseFirst, releaseSecond;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const f = fixture(t, async (id, options) => {
    await (options.prompt === "first" ? firstGate : secondGate);
    return { success: true, image_paths: ["fixture.png"] };
  });
  const first = f.queue.runJob(f.queue.enqueue("first"), { slotId: 0 });
  const second = f.queue.runJob(f.queue.enqueue("second"), { slotId: 1 });
  await until(() => f.starts.length === 2);
  await f.pool.update("default", { enabled: false });
  releaseFirst(); await first;
  assert.equal(f.pool.get("default").driver.live, true);
  releaseSecond(); await second;
  assert.equal(f.pool.get("default").driver.live, false);
});

test("sequential work rotates accounts and never carries a conversation into a different login", async t => {
  const f=fixture(t); const second=await addReady(f.pool,"second");
  for(let i=0;i<3;i++)await f.queue.runJob(f.queue.enqueue("fixture"),{slotId:0});
  assert.deepEqual(f.starts.map(s=>s.account),["default",second,"default"]);
  assert.ok(f.created.every(c=>c.url===null));
  assert.deepEqual(f.closed.map(c=>c.account),["default",second]);
});

test("a failed account tab is retired once and cannot disturb a different account", async t => {
  const f=fixture(t,async id=>id==="default"?{success:false,error:"upload failed"}:{success:true,image_paths:["fixture.png"]});
  const second=await addReady(f.pool,"second");
  const jobs=[f.queue.enqueue("first"),f.queue.enqueue("second")];
  await Promise.all(jobs.map((job,slotId)=>f.queue.runJob(job,{slotId})));
  assert.equal(jobs[0].status,"failed");assert.equal(jobs[1].status,"done");
  assert.equal(f.starts.length,2);assert.deepEqual(f.closed.map(c=>c.account),["default"]);
  assert.equal(f.queue.workerSlots.get("chrome:1").worker.accountId,second);
  assert.equal(f.queue.status().paused,false);
});

test("late setup keeps its original browser owner after the slot changes accounts", async t => {
  const f=fixture(t);const second=await addReady(f.pool,"second");
  const account=f.pool.get("default");const create=account.driver.createIsolatedWorker;
  let release;const gate=new Promise(resolve=>{release=resolve});
  account.driver.createIsolatedWorker=async(...args)=>{await gate;return create(...args)};
  const oldClaim=f.pool.claim(0);const pending=f.pool.createIsolatedWorker(null,1);
  f.pool.releaseClaim(0,oldClaim);const nextClaim=f.pool.claim(0);
  assert.equal(nextClaim.account.config.id,second);
  release();const late=await pending;
  await f.pool.releaseIsolatedWorker(late);
  assert.deepEqual(f.closed.map(c=>c.account),["default"]);
  assert.equal(f.pool.activeCount(second),1);
  f.pool.releaseClaim(0,nextClaim);
});

test("a clear expired-login failure excludes only that account until login succeeds again", async t => {
  const f=fixture(t,async id=>id==="default"?{success:false,error:"登录态已失效，请先登录"}:{success:true,image_paths:["fixture.png"]});
  const second=await addReady(f.pool,"second");
  await f.queue.runJob(f.queue.enqueue("first"),{slotId:0});
  assert.equal(f.pool.get("default").loginState,"login_required");
  const next=f.queue.enqueue("next");await f.queue.runJob(next,{slotId:0});
  assert.equal(next.account_id,second);
  await f.pool.loggedIn(f.pool.get("default"));
  assert.equal(f.pool.get("default").loginState,"ready");
});

test("account settings persist and login is required before a new account can be enabled", async t => {
  const f=fixture(t);const account=f.pool.add("new"); account.driver.loggedIn=false;
  await assert.rejects(f.pool.update(account.config.id,{enabled:true}),/先打开.*登录/);
  assert.equal(account.config.enabled,false);
  account.driver.loggedIn=true;await f.pool.update(account.config.id,{enabled:true,name:"renamed"});
  const loaded=new AccountStore(f.store.root).entries("chatgpt");
  assert.equal(loaded[1].name,"renamed");assert.equal(loaded[1].enabled,true);
  assert.throws(()=>f.pool.add("\u0000bad"),/名称/);
  assert.throws(()=>f.store.directory("chatgpt","../../escape"),/目录/);
});

test("no enabled account produces a terminal error rather than a stalled queue", async t => {
  const f=fixture(t);await f.pool.update("default",{enabled:false});
  const job=f.queue.enqueue("fixture");await f.queue.runJob(job,{slotId:0});
  assert.equal(job.status,"failed");assert.match(job.error,/没有可用账号/);
  assert.equal(f.queue.status().paused,false);assert.equal(f.created.length,0);
});

test("the dispatcher keeps jobs queued while the only enabled account is recovering", async t => {
  const f = fixture(t), account = f.pool.get("default");
  account.repairing = true;
  const job = f.queue.enqueue("fixture");
  f.queue.start();
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(job.status, "queued");
  assert.equal(f.queue.status().dispatch_hold, "等待账号恢复");
  assert.equal(f.created.length, 0);
  account.repairing = false;
  await until(() => job.status === "done");
  assert.equal(f.queue.status().dispatch_hold, null);
});

test("an inconclusive account probe keeps the prior login state", async t => {
  const f = fixture(t), account = f.pool.get("default");
  account.driver.probeLoginState = async () => "unknown";
  account.loginState = "ready";
  assert.equal(await f.pool.probeLoginState(account), "unknown");
  assert.equal(f.pool.enabledCount(), 1);
  account.driver.probeLoginState = async () => "login_required";
  assert.equal(await f.pool.probeLoginState(account), "login_required");
  assert.equal(f.pool.enabledCount(), 0);
});

test("default account is protected and removing another account only removes its own files", async t => {
  const f=fixture(t);const account=f.pool.add("removable"), id=account.config.id;
  const folder=f.store.directory("chatgpt",id);fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,"fixture"),"fixture");
  const original=path.join(f.store.root,"browser_profile");fs.mkdirSync(original);fs.writeFileSync(path.join(original,"keep"),"fixture");
  await assert.rejects(f.pool.remove("default",f.queue),/不能移除/);
  await f.pool.remove(id,f.queue);assert.equal(fs.existsSync(folder),false);assert.equal(fs.existsSync(path.join(original,"keep")),true);
  assert.equal(new AccountStore(f.store.root).entries("chatgpt").length,1);
});

test("removing an account also cleans cache files written during browser shutdown", async t => {
  const f=fixture(t);const account=f.pool.add("removable"), id=account.config.id;
  const folder=f.store.directory("chatgpt",id);
  account.driver.close=async()=>{setTimeout(()=>{fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,"late-cache"),"fixture")},100)};
  await f.pool.remove(id,f.queue);
  assert.equal(fs.existsSync(folder),false);
  assert.equal(f.pool.accounts.has(id),false);
});

test("browser shutdown waits for process exit before allowing profile deletion", async () => {
  const child=Object.assign(new EventEmitter(),{exitCode:null,signalCode:null});
  let settled=false;
  const waiting=waitForBrowserExit(child).then(()=>{settled=true});
  await Promise.resolve();assert.equal(settled,false);
  child.exitCode=0;child.emit("exit",0);await waiting;assert.equal(settled,true);
});

test("session rotation still retires the tab of its owning account", async t => {
  const f=fixture(t);let clock=0;
  const rotation=installSessionRotation(f.queue,f.pool,{taskLimit:30,maxAgeMs:1000,now:()=>clock});
  await f.queue.runJob(f.queue.enqueue("fixture"),{slotId:0});
  clock=2000;
  assert.equal(await rotation.retireExpiredWorkers(),1);
  assert.deepEqual(f.closed.map(c=>c.account),["default"]);
});

test("the live dispatcher spreads a burst across accounts", async t => {
  let release;const gate=new Promise(resolve=>{release=resolve});
  const f=fixture(t,async()=>{await gate;return {success:true,image_paths:["fixture.png"]}});
  await addReady(f.pool,"second");await addReady(f.pool,"third");f.queue.concurrency=3;
  for(let i=0;i<3;i++)f.queue.enqueue("fixture");
  f.queue.start();
  try {await until(()=>f.starts.length===3,5000);assert.equal(new Set(f.starts.map(s=>s.account)).size,3);}
  finally {release();await Promise.allSettled([...f.queue.activeRuns]);f.queue.stop()}
});
