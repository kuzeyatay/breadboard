// Fixture-only instrumentation. Never read a dormant tab's contents getter.
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");

function pageRoles(host) {
  const entries = [];
  function track(page, role, tab) {
    if (!page || page.isDestroyed()) return;
    entries.push({
      role, id: page.id, pid: page.getOSProcessId(), windowId: host.window.id,
      ...(tab ? { tabId: tab.id, generation: tab.generation, active: host.activeId === tab.id } : {}),
    });
  }
  track(host.window.webContents, "window");
  track(host.shell?.contents, "shell");
  track(host.notificationOverlay?.contents, "notifications");
  track(host.browserChrome?.contents, "browser-chrome");
  if (host.preparedNewTab) track(host.preparedNewTab.contents, "prepared");
  for (const kind of ["app", "web"]) {
    for (const spare of host.unified?.spare[kind] ?? []) track(spare.webContents, "spare-" + kind);
  }
  for (const tab of host.tabs) {
    if (tab.dormantHost) continue;
    if (!tab.sharedChrome) track(tab.contents, tab.view?.virtual ? "guest" : "native", tab);
    if (tab.browser?.contents) track(tab.browser.contents, tab.browser.view?.virtual ? "web-guest" : "web-native", tab);
  }
  return entries;
}

function treeSampler(rootPid, { external = false } = {}) {
  const sampler = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "../../../qa/memory/windows-sampler.ps1")], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: sampler.stdout })[Symbol.asyncIterator]();
  return {
    async sample() {
      const start = Date.now();
      sampler.stdin.write("sample-resource-tree:" + rootPid + "\n");
      const line = await lines.next();
      if (line.done) throw Error("Resource sampler exited");
      const result = JSON.parse(line.value);
      if (result.error) throw Error(result.error);
      if (!result.processes.some(p => p.pid === rootPid)) throw Error("Missing root in tree sample");
      // The Playwright worker can also observe a separate Electron child.
      // In this configuration PowerShell is a sibling, outside the app tree.
      if (external && result.processes.some(p => p.pid === sampler.pid)) {
        throw Error("External sampler unexpectedly included in app tree");
      }
      return { ...(external ? result : separateSampler(result, sampler.pid)), sampleElapsedMs: Date.now() - start };
    },
    close() { sampler.stdin.end(); },
  };
}

function separateSampler(sample, samplerPid) {
  const sampler = sample.processes.find(p => p.pid === samplerPid);
  if (!sampler) throw Error("Sampler missing from process tree");
  return { ...sample, sampler, processes: sample.processes.filter(p => p !== sampler) };
}

function roleFor(pid, roles) {
  const members = roles.filter(role => role.pid === pid);
  return members.length === 0 ? "other" : members.length > 1 ? "shared" : members[0].role;
}

function byRole(sample, roles) {
  const groups = {};
  for (const process of new Map(sample.processes.map(p => [p.pid, p])).values()) {
    const key = roleFor(process.pid, roles);
    (groups[key] ??= []).push(process);
  }
  return Object.fromEntries(Object.entries(groups).map(([role, processes]) => {
    const { freeCommitMiB, ...usage } = totals({ ...sample, processes });
    return [role, usage];
  }));
}

function totals(sample) {
  const rows = [...new Map(sample.processes.map(p => [p.pid, p])).values()];
  const result = { processes: rows.length, freeCommitMiB: Math.round(sample.commitLimitMb - sample.commitTotalMb) };
  for (const key of ["privateBytes", "privateWorkingSetBytes", "handles", "gpuDedicatedBytes", "gpuSharedBytes"]) {
    result[key] = rows.every(p => Number.isFinite(p[key])) ? rows.reduce((sum, p) => sum + p[key], 0) : null;
  }
  return result;
}

function cpuDelta(before, after, beforeRoles, afterRoles) {
  const byId = new Map(before.processes.map(p => [p.pid, p]));
  const durationMs = after.sampledAt - before.sampledAt;
  const roleSeconds = new Map();
  let cpuSeconds = 0, matched = 0;
  for (const p of after.processes) {
    const prev = byId.get(p.pid);
    if (!prev || !p.started || prev.started !== p.started || !Number.isFinite(p.cpuSeconds) || !Number.isFinite(prev.cpuSeconds)) continue;
    const seconds = Math.max(0, p.cpuSeconds - prev.cpuSeconds);
    cpuSeconds += seconds;
    if (beforeRoles && afterRoles) {
      // A prepared tab may become a different page between samples. Keep
      // its CPU in the tree without crediting it to either endpoint.
      const start = roleFor(p.pid, beforeRoles);
      const role = start === roleFor(p.pid, afterRoles) ? start : "changed";
      roleSeconds.set(role, (roleSeconds.get(role) ?? 0) + seconds);
    }
    matched++;
  }
  return { durationMs, cpuSecondsPerMinute: matched && durationMs > 0 ? cpuSeconds * 60000 / durationMs : null,
    ...(roleSeconds.size ? { roleSeconds: Object.fromEntries(roleSeconds) } : {}),
    matched, entered: after.processes.length - matched, exited: before.processes.length - matched };
}

// Reject missing counters and membership changes instead of reporting fewer
// private bytes when a renderer is retiring or its PID has been recycled.
function stableGroup(before, after, rows) {
  const pids = [...before.rendererPids, ...before.gpuPids];
  if (!before.rendererPids.length || !before.gpuPids.length || new Set(pids).size !== pids.length) return false;
  for (const group of ["rendererPids", "gpuPids"]) {
    if (before[group].length !== after[group].length || before[group].some((pid, i) => pid !== after[group][i])) {
      return false;
    }
  }
  const present = new Map(rows.map(row => [row.pid, row]));
  return pids.every(pid => {
    const row = present.get(pid);
    return row && row.started && Number.isFinite(row.privateBytes) && row.privateBytes > 0 &&
      Number.isFinite(before.creation[pid]) && before.creation[pid] === after.creation[pid];
  });
}

module.exports = { pageRoles, treeSampler, totals, cpuDelta, separateSampler, byRole, stableGroup };
