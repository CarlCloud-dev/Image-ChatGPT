"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cleanupImagesAndJobs } = require("../image-retention");

test("expired images and associated finished jobs are removed without disturbing other jobs", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "image-retention-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, "output"), folder = path.join(out, "2026-11-11"), gemini = path.join(out, "Gemini", "2026-11-11");
  fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(gemini, { recursive: true });
  const make = (dir, name) => { const file = path.join(dir, name); fs.writeFileSync(file, "fixture"); return file; };
  const old = make(folder, "1_old.png"), shared = make(folder, "2_shared.png"), fresh = make(folder, "3_fresh.png"), unknown = make(folder, "4_unknown.png"), failedImage = make(gemini, "5_failed.png"), outside = make(root, "outside.png");
  const now = Date.now(), retentionMs = 7200000, older = (now - retentionMs - 1000) / 1000, newer = (now - 1000) / 1000;
  const jobs = [
    { job_id: "old", status: "done", finished_at: older, image_paths: [old] },
    { job_id: "missing", status: "done", finished_at: older, image_paths: [path.join(folder, "missing.png")] },
    { job_id: "shared-old", status: "done", finished_at: older, image_paths: [shared] },
    { job_id: "fresh", status: "done", finished_at: newer, image_paths: [fresh] },
    { job_id: "failure", status: "failed", finished_at: older, image_paths: [] },
    { job_id: "legacy-failure", status: "failed", finished_at: older },
    { job_id: "fresh-failure", status: "failed", finished_at: newer, image_paths: [] },
    { job_id: "active", status: "running", finished_at: older, image_paths: [], input_images: [shared] },
    { job_id: "queued", status: "queued", finished_at: older, image_paths: [] },
    { job_id: "unknown", status: "done", finished_at: null, image_paths: [unknown] },
    { job_id: "outside", status: "done", finished_at: older, image_paths: [outside] },
  ];
  const saved = [];
  const queue = items => ({ jobs: items, byId: new Map(items.map(j => [j.job_id,j])), saveState() { saved.push(this.jobs.map(j => j.job_id)); } });
  const chatgpt = queue(jobs), other = queue([{ job_id: "partial", status: "failed", finished_at: older, image_paths: [failedImage] }]);
  const providers = { chatgpt: { queue: chatgpt }, gemini: { queue: other } };
  assert.equal(cleanupImagesAndJobs({providers,outputDir:out,retentionMs,now}), 6);
  assert.equal(fs.existsSync(old), false); assert.equal(fs.existsSync(failedImage), false);
  for (const file of [shared, fresh, unknown, outside]) assert.equal(fs.existsSync(file), true);
  assert.deepEqual(chatgpt.jobs.map(j => j.job_id), ["fresh", "fresh-failure", "active", "queued", "unknown", "outside"]);
  assert.equal(chatgpt.byId.has("old"), false); assert.equal(chatgpt.byId.has("active"), true);
  assert.equal(other.jobs.length, 0); assert.equal(saved.length, 2);
  assert.equal(cleanupImagesAndJobs({providers,outputDir:out,retentionMs,now}), 0);
  assert.equal(saved.length, 2);
});
