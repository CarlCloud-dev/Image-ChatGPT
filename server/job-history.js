"use strict";

const fs = require("fs");
const path = require("path");

function createJobHistory(providers, retentionMs, shotDir) {
  function expiresAt(job) {
    return job.finished_at ? Number(job.finished_at) * 1000 + retentionMs : 0;
  }
  function available(file) {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }
  function list(params, now = Date.now()) {
    const model = ["chatgpt", "gemini"].includes(params.get("model")) ? params.get("model") : "all";
    const pageSize = 10;
    const items = [];
    for (const [name, { queue }] of Object.entries(providers)) {
      if (model !== "all" && model !== name) continue;
      for (const job of queue.jobs) items.push({ name, job });
    }
    items.sort((a, b) => Number(b.job.created_at || 0) - Number(a.job.created_at || 0));
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    const requested = Number(params.get("page"));
    const page = Math.max(1, Math.min(pages, Number.isSafeInteger(requested) ? requested : 1));
    const jobs = items.slice((page - 1) * pageSize, page * pageSize).map(({ name, job }) => {
      const expiry = expiresAt(job);
      const files = job.status === "done" && Array.isArray(job.image_paths) ? job.image_paths : [];
      const images = files.flatMap((file, index) => {
        if (!expiry || now >= expiry || !available(file)) return [];
        const url = `/admin/jobs/${encodeURIComponent(job.job_id)}/images/${index}?model=${encodeURIComponent(name)}`;
        return [{ url, download_url: `${url}&download=1` }];
      });
      return {
        job_id: job.job_id, model: name, status: job.status,
        account_id: job.account_id || null, account_name: job.account_name || null,
        prompt: String(job.display_prompt || job.prompt || "").slice(0, 500),
        error: job.error || null, detail: job.detail || "",
        created_at: job.created_at, finished_at: job.finished_at,
        images, images_expired: files.length > 0 && (!expiry || now >= expiry || images.length === 0),
      };
    });
    return { jobs, page, pages, total: items.length, page_size: pageSize };
  }
  function image(req, res, model, id, index, download, json, now = Date.now()) {
    const job = providers[model]?.queue.byId.get(id);
    const file = job?.status === "done" && Number.isSafeInteger(index) && index >= 0 ? job.image_paths?.[index] : null;
    if (!file) return json(res, 404, { error: "图片不存在" });
    if (!expiresAt(job) || now >= expiresAt(job)) return json(res, 410, { error: "图片已超过两小时保留期限" });
    if (!available(file)) return json(res, 404, { error: "图片已不存在" });
    const ext = path.extname(file).toLowerCase();
    const mime = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }[ext];
    if (!mime) return json(res, 404, { error: "图片格式不可用" });
    const filename = encodeURIComponent(path.basename(file)).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    const stream = fs.createReadStream(file);
    stream.once("error", () => res.destroy());
    res.writeHead(200, {
      "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="image${ext}"; filename*=UTF-8''${filename}`,
    });
    stream.pipe(res);
  }
  function screenshot(req, res, id, json, now = Date.now()) {
    if (!shotDir) return json(res, 404, { error: "未开启截图" });
    let file = null;
    try {
      file = fs.readdirSync(shotDir).filter(name => name.startsWith(`${id}-`) && name.endsWith(".png")).sort().pop() || null;
    } catch { return json(res, 404, { error: "截图不存在" }); }
    if (!file) return json(res, 404, { error: "截图不存在" });
    const target = path.join(shotDir, file);
    const job = Object.values(providers).flatMap(({ queue }) => queue.jobs).find(j => j.job_id === id);
    const expiry = job?.finished_at ? Number(job.finished_at) * 1000 + retentionMs : fs.lstatSync(target).mtimeMs + retentionMs;
    if (now >= expiry) return json(res, 410, { error: "截图已过期" });
    const stream = fs.createReadStream(target);
    stream.once("error", () => res.destroy());
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    stream.pipe(res);
  }
  return { list, image, screenshot };
}

module.exports = { createJobHistory };
