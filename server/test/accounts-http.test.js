"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

test("server account administration and the existing async API work together", { timeout: 25000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "image-accounts-http-"));
  const child = spawn(process.execPath, [path.resolve(__dirname, "../server.js")], {
    env: { ...process.env, IMAGE_DATA_DIR: root, IMAGE_HTTP_PORT: "0", IMAGE_PUBLIC_ORIGIN: "https://migration.test" }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
  });
  let errors = "";
  child.stderr.on("data", part => { errors += part.toString().slice(0, 1000); });
  t.after(async () => {
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  let port;
  const deadline = Date.now() + 10000;
  while (!port && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("test server exited: " + errors);
    try {
      const entries = fs.readFileSync(path.join(root, "logs", "app.log"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      port = entries.find(entry => entry.message === "remote.service.ready")?.meta.port;
    } catch {}
    if (!port) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(port, "test server did not start");
  const { api_key } = JSON.parse(fs.readFileSync(path.join(root,"config","local_api.json"),"utf8"));
  const base=`http://127.0.0.1:${port}`;
  async function call(url, body, status = 200) {
    const response=await fetch(base+url,{headers:{authorization:`Bearer ${api_key}`,"content-type":"application/json"},
      ...(body===undefined?{}:{method:"POST",body:JSON.stringify(body)})});
    const data=await response.json();assert.equal(response.status,status,JSON.stringify(data));return data;
  }
  assert.equal((await fetch(base+"/healthz")).status,200);
  const original=await call("/admin/status");
  await call("/admin/reset-browsers",{},400);
  for(const model of ["chatgpt","gemini"])assert.deepEqual(original.providers[model].accounts.map(a=>a.id),["default"]);
  const added=await call("/admin/accounts",{model:"chatgpt",name:"second"});
  const id=added.accounts.find(a=>a.id!=="default").id;
  assert.equal(added.accounts[1].enabled,false);
  await call("/admin/accounts/update",{model:"chatgpt",account_id:id,enabled:true},409);
  await call("/admin/accounts/update",{model:"chatgpt",account_id:id,name:"renamed"});
  assert.equal((await call("/admin/status")).providers.gemini.accounts.length,1);
  await call("/admin/accounts",{model:"invalid",name:"invalid"},400);
  await call("/admin/accounts/remove",{model:"chatgpt",account_id:"default"},409);
  for(const model of ["chatgpt","gemini"])await call("/admin/accounts/update",{model,account_id:"default",enabled:false});
  const reset = await call("/admin/reset-browsers",{confirm:true},202);
  assert.equal(reset.browser_reset.running,true);
  let resetState;
  do { resetState = (await call("/admin/status")).browser_reset; } while (resetState.running);
  assert.equal(resetState.completed,0);
  assert.deepEqual(resetState.errors,[]);
  await call("/admin/api",{enabled:true});
  assert.deepEqual((await call("/api/health")).supported_models,["chatgpt","gemini"]);
  for(const model of ["chatgpt","gemini"]) {
    const submitted=await call("/api/generate",{model,prompt:"isolated test fixture",count:1},202);
    assert.equal(submitted.jobs.length,1);
    let job;
    const end=Date.now()+4000;
    do {job=await call(`/api/jobs/${submitted.jobs[0]}`);if(job.status!=="failed")await new Promise(resolve=>setTimeout(resolve,25));}
    while(job.status!=="failed"&&Date.now()<end);
    assert.equal(job.status,"failed");assert.match(job.error,/没有可用账号/);
  }
  await call("/admin/accounts/remove",{model:"chatgpt",account_id:id});
  const final=await call("/admin/status");assert.equal(final.providers.chatgpt.accounts.length,1);
  assert.equal(final.providers.chatgpt.queue.paused,false);
  const saved=JSON.parse(fs.readFileSync(path.join(root,"config","accounts.json"),"utf8"));
  assert.equal(saved.providers.chatgpt[0].enabled,false);
});
