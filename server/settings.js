"use strict";

function serverSettings(env = process.env) {
  const origin = new URL(env.IMAGE_PUBLIC_ORIGIN || "http://192.168.31.105:8080");
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("IMAGE_PUBLIC_ORIGIN 必须是 http/https 来源地址，不能包含路径或凭据");
  }
  const extra = (env.IMAGE_EXTRA_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const origins = new Set([origin.origin]);
  for (const value of extra) {
    const item = new URL(value);
    if (!["http:", "https:"].includes(item.protocol) || item.username || item.password || item.pathname !== "/" || item.search || item.hash) {
      throw new Error("IMAGE_EXTRA_ORIGINS 必须是 http/https 来源地址，不能包含路径或凭据");
    }
    origins.add(value.replace(/\/+$/, ""));
  }
  const minutes = Number(env.IMAGE_IDLE_BROWSER_MINUTES ?? 0);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) throw new Error("IMAGE_IDLE_BROWSER_MINUTES 须为 0–1440");
  return { origin: origin.origin, origins: [...origins], idleBrowserMs: minutes * 60000, resourceGuard: env.IMAGE_RESOURCE_GUARD !== "0" };
}

module.exports = { serverSettings };
