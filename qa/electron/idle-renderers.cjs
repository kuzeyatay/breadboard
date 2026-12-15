"use strict";

const assert = require("node:assert/strict");
const { byRole, cpuDelta, stableGroup, totals } = require("../../desktop/tests/helpers/tab-resource-sampling.cjs");

// Never export event arguments, page identifiers, URLs or renderer PIDs.
const counters = new Set(["TimerFire", "FireAnimationFrame", "UpdateLayoutTree", "Layout",
  "Paint", "RasterTask", "ResourceSendRequest", "RunTask"]);

function timeline(events, roles) {
  const members = new Map(), rows = {};
  for (const { role, pid } of roles) {
    assert(!members.has(pid), "Ambiguous timeline attribution");
    members.set(pid, role);
    rows[role] ??= Object.fromEntries([...counters].map(name => [name, 0]));
  }
  for (const event of events) {
    const role = members.get(event.pid);
    if (!role || !counters.has(event.name) || !["B", "X", "I", "i"].includes(event.ph)) continue;
    rows[role][event.name]++;
  }
  assert(Object.values(rows).some(r => r.TimerFire || r.FireAnimationFrame), "No page callbacks in trace");
  return rows;
}

// Attribute a page only while it has its own live renderer. Reject process
// reuse instead of counting one renderer for every tab that uses it.
function identify(group, pages) {
  const tabs = new Map(pages.map(page => [page.pid, page]));
  assert.equal(tabs.size, pages.length, "A document shared a renderer");
  const unique = new Set([...group.rendererPids, ...group.gpuPids]);
  assert([...tabs.keys()].every(pid => group.rendererPids.includes(pid)), "Unaccounted page process");
  const roles = group.roles.filter(r => unique.has(r.pid)).map(({ pid, role }) => {
    const page = tabs.get(pid);
    if (!page) return { pid, role };
    assert.equal(role, page.role, "Incorrect renderer role");
    return { pid, role: page.label };
  });
  assert.equal(roles.length, unique.size, "Unexpected renderer membership");
  assert.equal(new Set(roles.map(r => r.pid)).size, unique.size, "Duplicate renderer");
  return roles.sort((a, b) => a.pid - b.pid);
}

function interval(group, roles, first, last) {
  const pids = new Set([...group.rendererPids, ...group.gpuPids]);
  const subset = raw => {
    assert(stableGroup(group, group, raw.processes), "Missing Windows process");
    const processes = raw.processes.filter(p => pids.has(p.pid));
    assert.equal(processes.length, pids.size);
    return { ...raw, processes };
  };
  const a = subset(first), b = subset(last);
  const cpu = cpuDelta(a, b, roles, roles);
  assert(cpu.matched === pids.size && cpu.durationMs > 0, "Renderer changed during CPU measurement");
  const usage = byRole(b, roles), combined = totals(b);
  assert.equal(Object.values(usage).reduce((sum, row) => sum + row.privateBytes, 0), combined.privateBytes);
  return { durationMs: cpu.durationMs, combinedPrivateBytes: combined.privateBytes,
    cpuSecondsPerMinute: cpu.cpuSecondsPerMinute, groups: Object.fromEntries(Object.entries(usage).map(([name, row]) =>
      [name, { count: row.processes, privateBytes: row.privateBytes, privateWorkingSetBytes: row.privateWorkingSetBytes,
        cpuSeconds: cpu.roleSeconds[name] }])) };
}

function summarizeActivity(activity, population) {
  assert.deepEqual(activity.map(row => row.phase), ["garden", "terminal", "minimized", "restored"]);
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const positive = n => Number.isFinite(n) && n > 0;
  const sum = (rows, field) => rows.reduce((acc, r) => acc + r[field], 0);
  return activity.map(({ phase, minimized, durationMs, clean, traced, before, after, events, terminalDraws, allocation }) => {
    assert.equal(minimized, phase === "minimized", "Wrong window state");
    const active = phase === "garden" ? 1 : population.findIndex(p => p.role === "terminal");
    const labels = population.map((p, i) => (i === active ? phase === "minimized" ? "minimized" : "visible"
      : p.kept ? "kept" : "background") + "-" + p.role);
    for (const list of [before, after]) {
      assert.deepEqual(list.map(page => page.label), labels, "Wrong page assignment");
      for (const page of list) {
        assert(page.captured === false && [page.throttled, page.hidden, page.focused].every(v => typeof v === "boolean"),
          "Capture or unverified page visibility");
        assert(count(page.canvases) && count(page.animated));
      }
    }
    assert(count(durationMs) && durationMs >= 11900 && terminalDraws.length === 2 && terminalDraws.every(count));
    const names = Object.keys(clean.groups).sort();
    assert.deepEqual(Object.keys(traced.groups).sort(), names);
    assert.deepEqual(Object.keys(events).sort(), names);
    assert(names.includes("gpu") && labels.every(label => names.includes(label)));
    for (const reading of [clean, traced]) {
      const groups = Object.values(reading.groups);
      assert(positive(reading.durationMs) && reading.durationMs >= 11900);
      assert.equal(sum(groups, "privateBytes"), reading.combinedPrivateBytes, "Incorrect memory accounting");
      assert(Math.abs(sum(groups, "cpuSeconds") * 60000 / reading.durationMs - reading.cpuSecondsPerMinute) < 1e-6,
        "Incorrect CPU accounting");
    }
    const states = (rows, label) => {
      const pages = rows.filter(p => p.label === label);
      return { hidden: sum(pages, "hidden"), focused: sum(pages, "focused"), throttled: sum(pages, "throttled"),
        canvases: sum(pages, "canvases"), runningAnimations: sum(pages, "animated") };
    };
    const groups = Object.fromEntries(names.map(name => {
      const row = clean.groups[name], second = traced.groups[name], heap = allocation.renderers[name];
      const docs = labels.filter(label => label === name).length;
      assert(docs || ["gpu", "shell-or-spare", "app-blank", "browser-blank", "prepared-home", "voice", "dictation",
        "notification-overlay", "helper", "browser"].includes(name), "Unknown renderer role");
      assert(count(row.count) && row.count && row.count === second.count && (!docs || row.count === docs));
      if (name !== "gpu") assert.equal(heap?.processes, row.count, "Missing renderer memory dump");
      for (const r of [row, second]) {
        assert(count(r.privateBytes) && r.privateBytes && Number.isFinite(r.cpuSeconds) && r.cpuSeconds >= 0);
      }
      const callbacks = Object.fromEntries([...counters].map(key => {
        assert(count(events[name][key]));
        return [key, events[name][key]];
      }));
      const images = allocation.images.byRole[name]?.bytes ?? 0;
      assert(count(images));
      const memory = {};
      if (heap) for (const field of ["v8/main/heap", "mainHeapOccupied", "blink_gc", "malloc", "partition_alloc",
        "Node", "Document", "JSEventListener", "LayoutObject"]) {
        if (heap[field] !== undefined) {
          assert(count(heap[field]));
          memory[field] = heap[field];
        }
      }
      return [name, { count: row.count, privateBytes: row.privateBytes, tracedPrivateBytes: second.privateBytes,
        cpuSeconds: row.cpuSeconds, tracedCpuSeconds: second.cpuSeconds, sharedImageBytes: images, memory, callbacks,
        ...(docs ? { before: states(before, name), after: states(after, name) } : {}) }];
    }));
    const sharedImageBytes = allocation.images.bytes;
    assert(count(sharedImageBytes) && sharedImageBytes > 0 && sharedImageBytes === allocation.counters["gpu/shared_images"]);
    assert(sum(Object.values(groups), "sharedImageBytes") <= sharedImageBytes);
    return { phase, durationMs, terminalDraws, groups, sharedImageBytes,
      cleanMs: clean.durationMs, tracedMs: traced.durationMs, combinedPrivateBytes: clean.combinedPrivateBytes,
      cleanCpuSecondsPerMinute: clean.cpuSecondsPerMinute, tracedCpuSecondsPerMinute: traced.cpuSecondsPerMinute };
  });
}

// The timeline spans both Windows samples as well as the wait between
// samples. Keep raw callbacks separate from untraced CPU time. In particular
// JS animation callbacks are not presented frames.
function comparePointerTimers(control, trial) {
  assert(control.cadOnDemand === false && trial.cadOnDemand === true, "Expected fixed then on-demand CAD timers");
  for (const field of ["scenario", "revision", "processors", "display", "count", "pins", "population", "build",
    "focusEmulation", "tabEvents"]) {
    assert.deepEqual(control[field], trial[field], "Mismatched " + field);
  }
  const phases = ["garden", "terminal", "minimized", "restored"];
  for (const run of [control, trial]) {
    assert.deepEqual(run.activity.map(row => row.phase), phases);
    assert(run.count === 26 && run.pins && run.tabEvents.shared && run.pressure.mode === "limit-control");
  }
  const membership = row => Object.fromEntries(Object.entries(row.groups).map(([name, group]) =>
    [name, [group.count, group.before?.hidden, group.after?.hidden]]));
  const totals = row => {
    const groups = Object.values(row.groups);
    const sum = (list, get) => list.reduce((n, group) => n + get(group), 0);
    const hidden = groups.filter(group => group.before?.hidden === group.count && group.after?.hidden === group.count);
    return {
      timers: sum(groups, g => g.callbacks.TimerFire),
      fullyHiddenTabs: sum(hidden, g => g.count),
      hiddenTimers: sum(hidden, g => g.callbacks.TimerFire),
      hiddenAnimationCallbacks: sum(hidden, g => g.callbacks.FireAnimationFrame),
      hiddenRequests: sum(hidden, g => g.callbacks.ResourceSendRequest),
      rendererCpuSecondsPerMinute: sum(groups.filter(g => g !== row.groups.gpu), g => g.cpuSeconds) * 60000 / row.cleanMs,
      gpuCpuSecondsPerMinute: row.groups.gpu.cpuSeconds * 60000 / row.cleanMs,
      combinedPrivateBytes: row.combinedPrivateBytes,
    };
  };
  return phases.map((phase, i) => {
    const a = control.activity[i], b = trial.activity[i];
    assert.deepEqual(membership(a), membership(b), "Different renderer count or page visibility in " + phase);
    return { phase, fixed: totals(a), onDemand: totals(b) };
  });
}

module.exports = { identify, interval, timeline, summarizeActivity, comparePointerTimers };
