"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createJobHistory } = require("../job-history");

test("history pages both providers, hides paths, and enforces image retention", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "image-history-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "1-1_测试.png");
  fs.writeFileSync(file, "image fixture");
  const now = Date.now();
  const jobs = Array.from({ length: 24 }, (_, i) => ({
    job_id: i.toString(16).padStart(8, "0"), status: "done", display_prompt: `prompt ${i}`,
    created_at: now / 1000 - i, finished_at: now / 1000, image_paths: [file], input_images: ["secret-reference"],
  }));
  const queues = [jobs.slice(0, 12), jobs.slice(12)].map(items => ({ jobs: items, byId: new Map(items.map(job => [job.job_id, job])) }));
  const history = createJobHistory({ chatgpt: { queue: queues[0] }, gemini: { queue: queues[1] } }, 7200000);
  const first = history.list(new URLSearchParams("page=1"), now);
  assert.equal(first.total, 24); assert.equal(first.pages, 3); assert.equal(first.jobs.length, 10);
  assert.equal(first.jobs[0].job_id, "00000000");
  assert.equal(JSON.stringify(first).includes(directory), false);
  assert.equal(JSON.stringify(first).includes("secret-reference"), false);
  assert.equal(history.list(new URLSearchParams("page=999&model=gemini"), now).jobs.length, 2);
  const expired = history.list(new URLSearchParams(), now + 7200001);
  assert.equal(expired.jobs[0].images_expired, true); assert.deepEqual(expired.jobs[0].images, []);

  const json = (res, code, body) => { res.writeHead(code, {"Content-Type":"application/json"}); res.end(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    history.image(req, res, url.searchParams.get("model"), url.searchParams.get("id"), 0, url.searchParams.has("download"), json, url.searchParams.has("expired") ? now + 7200001 : now);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/?model=chatgpt&id=00000000`;
  const image = await fetch(base); assert.equal(image.status, 200); assert.match(image.headers.get("content-disposition"), /^inline;/); assert.equal(await image.text(), "image fixture");
  const download = await fetch(`${base}&download=1`); assert.match(download.headers.get("content-disposition"), /^attachment;.*filename\*=UTF-8''/); await download.arrayBuffer();
  assert.equal((await fetch(`${base}&expired=1`)).status, 410);
  assert.equal((await fetch(`${base.replace("chatgpt", "gemini")}`)).status, 404);
});
