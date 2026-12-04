"use strict";

const fs = require("fs");
const path = require("path");

function cleanupImagesAndJobs({ providers, outputDir, retentionMs, now = Date.now(), logger }) {
  const protection = new Map();
  for (const { queue } of Object.values(providers)) {
    for (const job of queue.jobs) {
      const active = job.status === "queued" || job.status === "running";
      const finished = Number(job.finished_at);
      const expiry = active ? Infinity : Number.isFinite(finished) && finished > 0 ? finished * 1000 + retentionMs : Infinity;
      const files = [...(Array.isArray(job.image_paths) ? job.image_paths : []), ...(active && Array.isArray(job.input_images) ? job.input_images : [])];
      for (const file of files) {
        if (typeof file !== "string" || !file) continue;
        const target = path.resolve(file);
        protection.set(target, Math.max(protection.get(target) ?? -Infinity, expiry));
      }
    }
  }

  for (const parent of [outputDir, path.join(outputDir, "Gemini")]) {
    try {
      const info = fs.lstatSync(parent);
      if (info.isSymbolicLink() || !info.isDirectory()) continue;
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
        const folder = path.join(parent, entry.name);
        if (fs.lstatSync(folder).isSymbolicLink()) continue;
        for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
          if (!file.isFile() || !/^[1-9]\d*(?:-[1-9]\d*)?_.+\.(?:png|jpe?g|webp)$/i.test(file.name)) continue;
          const target = path.join(folder, file.name);
          try {
            const info = fs.lstatSync(target);
            if (!info.isFile() || info.isSymbolicLink()) continue;
            const expiry = protection.get(path.resolve(target)) ?? info.mtimeMs + retentionMs;
            if (now >= expiry) fs.unlinkSync(target);
          } catch (error) { if (error.code !== "ENOENT") logger?.warn("remote.image.cleanup_failed", { code: error.code }); }
        }
      }
    } catch (error) { if (error.code !== "ENOENT") logger?.warn("remote.image.cleanup_failed", { code: error.code }); }
  }

  let removed = 0;
  for (const { queue } of Object.values(providers)) {
    const retained = queue.jobs.filter(job => {
      const finished = Number(job.finished_at);
      if (!["done", "failed"].includes(job.status) || !Number.isFinite(finished) || finished <= 0 || now < finished * 1000 + retentionMs) return true;
      const images = job.image_paths == null ? [] : job.image_paths;
      if (!Array.isArray(images)) return true;
      const cleaned = images.every(file => {
        if (typeof file !== "string" || !file) return false;
        if ((protection.get(path.resolve(file)) ?? 0) > now) return true;
        try { fs.lstatSync(file); return false; }
        catch (error) { return error.code === "ENOENT"; }
      });
      if (cleaned) removed += 1;
      return !cleaned;
    });
    if (retained.length !== queue.jobs.length) {
      queue.jobs = retained;
      queue.byId = new Map(retained.map(job => [job.job_id, job]));
      queue.saveState();
    }
  }
  if (removed) logger?.info("remote.expired_jobs.cleaned", { count: removed });

  // Failure screenshots share the same 2-hour retention as generated images.
  const shotDir = path.join(outputDir, "..", "screenshots");
  try {
    for (const file of fs.readdirSync(shotDir)) {
      if (!/^[a-f0-9-]+\.png$/i.test(file)) continue;
      const target = path.join(shotDir, file);
      try { if (now >= fs.lstatSync(target).mtimeMs + retentionMs) fs.unlinkSync(target); } catch {}
    }
  } catch {}
  return removed;
}

module.exports = { cleanupImagesAndJobs };
