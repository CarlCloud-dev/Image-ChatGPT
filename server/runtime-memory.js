"use strict";
const fs = require("node:fs");
const os = require("node:os");

function memorySnapshot(read = file => fs.readFileSync(file, "utf8")) {
  let limit = os.totalmem(), used = limit - os.freemem(), source = "host";
  try {
    const info = read("/proc/meminfo");
    const total = Number(info.match(/^MemTotal:\s+(\d+)/m)?.[1]) * 1024;
    const available = Number(info.match(/^MemAvailable:\s+(\d+)/m)?.[1]) * 1024;
    if (total > 0 && available >= 0) { limit = total; used = total - available; }
  } catch {}
  for (const [limitPath, usedPath, statPath, cacheKey] of [
    ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory.stat", "inactive_file"],
    ["/sys/fs/cgroup/memory/memory.limit_in_bytes", "/sys/fs/cgroup/memory/memory.usage_in_bytes", "/sys/fs/cgroup/memory/memory.stat", "total_inactive_file"],
  ]) {
    try {
      const max = Number(read(limitPath)), current = Number(read(usedPath));
      if (!(max > 0 && max <= limit && Number.isFinite(current) && current >= 0)) continue;
      let reclaimable = 0;
      try { reclaimable = Number(read(statPath).match(new RegExp(`^${cacheKey} (\\d+)`, "m"))?.[1]) || 0; } catch {}
      const containerUsed = Math.max(0, current - reclaimable);
      // Host-wide pressure still matters when other services share the machine.
      if (containerUsed / max >= used / limit) { limit = max; used = containerUsed; source = "container"; }
      break;
    } catch {}
  }
  return { used_bytes: used, limit_bytes: limit, ratio: limit > 0 ? used / limit : 0, source };
}

function browserMemoryPressure(read = file => fs.readFileSync(file, "utf8")) {
  try {
    const limit = Number(read("/sys/fs/cgroup/memory.max"));
    const used = Number(read("/sys/fs/cgroup/memory.current"));
    return Number.isFinite(limit) && limit > 0 && Number.isFinite(used) && used >= limit * 0.75;
  } catch { return false; }
}

module.exports = { browserMemoryPressure, memorySnapshot };
