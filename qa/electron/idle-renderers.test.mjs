import assert from "node:assert/strict";
import test from "node:test";
import { comparePointerTimers, identify, interval, timeline, summarizeActivity } from "./idle-renderers.cjs";

const group = {
  rendererPids: [4, 5, 6], gpuPids: [7],
  creation: { 4: 10, 5: 11, 6: 12, 7: 13 },
  roles: ["garden", "garden", "garden", "gpu", "other"].map((role, i) => ({ role, pid: i + 4 })),
};
const pages = ["visible-garden", "kept-garden", "kept-garden"].map((label, i) =>
  ({ pid: i + 4, label, role: "garden" }));
const sample = index => ({ sampledAt: 1000 + index * 12000, processes:
  group.roles.map(({ pid }) => ({ pid, privateBytes: pid * 1024, privateWorkingSetBytes: pid * 512,
    started: 100 + pid, cpuSeconds: 2 + index * (pid - 4) / 4 })) });

test("idle samples split visible and kept documents and include GPU bytes once", () => {
  const roles = identify(group, pages);
  const measured = interval(group, roles, sample(0), sample(1));
  assert.equal(measured.combinedPrivateBytes, 22 * 1024);
  assert.equal(measured.cpuSecondsPerMinute, 7.5);
  assert.equal(measured.groups["visible-garden"].cpuSeconds, 0);
  assert.deepEqual(measured.groups["kept-garden"], {
    count: 2, privateBytes: 11 * 1024, privateWorkingSetBytes: 11 * 512, cpuSeconds: 0.75,
  });
  assert.equal(measured.groups.gpu.cpuSeconds, 0.75);
  assert.equal(measured.groups.other, undefined);
});

test("reject reused processes, missing pages, duplicate and unclassified samples", () => {
  const roles = identify(group, pages);
  assert.throws(() => identify(group, [...pages, pages[0]]), /shared/);
  assert.throws(() => identify(group, [...pages, { pid: 3 }]), /Unaccounted/);
  assert.throws(() => identify(group, [{ ...pages[0], role: "pdf" }]), /Incorrect renderer role/);
  for (const change of [
    rows => rows[0].started++, rows => rows.splice(1, 1),
    rows => rows.push(rows[1]), rows => rows[2].privateBytes = 0, rows => delete rows[1].cpuSeconds,
  ]) {
    const raw = sample(1);
    change(raw.processes);
    assert.throws(() => interval(group, roles, sample(0), raw));
  }
});

test("timeline aggregates by verified role without exporting browser metadata or counting end events", () => {
  const roles = identify(group, pages);
  const event = { pid: 5, name: "TimerFire", ph: "B", args: { title: "sensitive" } };
  const result = timeline([event, { ...event, ph: "E" }, { ...event, pid: 6, ph: "X" },
    { ...event, pid: 4, name: "FireAnimationFrame", ph: "X" }, { ...event, pid: 8 },
    { ...event, name: "sensitive" }], roles);
  assert.equal(result["kept-garden"].TimerFire, 2);
  assert.equal(result["visible-garden"].FireAnimationFrame, 1);
  assert(!JSON.stringify(result).includes("sensitive"));
  assert.throws(() => timeline([], roles), /No page callbacks/);
  assert.throws(() => timeline([event], [...roles, roles[0]]), /Ambiguous/);
});

test("activity reports reject an incomplete phase or capture and export only measured counters", () => {
  const population = [{ role: "garden" }, { role: "garden", kept: true }, { role: "terminal" }, { role: "terminal" }];
  const activity = ["garden", "terminal", "minimized", "restored"].map(phase => {
    const active = phase === "garden" ? 1 : 2;
    const before = population.map((p, index) => ({
      label: (index === active ? phase === "minimized" ? "minimized" : "visible" : p.kept ? "kept" : "background")
        + "-" + p.role,
      canvases: 0, animated: 0, hidden: index !== active, captured: false, throttled: false, focused: index === active,
      details: "sensitive",
    }));
    const roles = [...before, { label: "gpu" }].map(({ label }, i) => ({ role: label, pid: i + 1 }));
    const groups = {}, renderers = {};
    for (const { role } of roles) {
      groups[role] ??= { count: 0, privateBytes: 0, cpuSeconds: 0 };
      groups[role].count++;
      groups[role].privateBytes += 100;
      if (role !== "gpu") renderers[role] = { processes: groups[role].count };
    }
    const clean = { durationMs: 12000, combinedPrivateBytes: 500, cpuSecondsPerMinute: 0, groups };
    const events = timeline([{ pid: 3, name: "TimerFire", ph: "X" }], roles);
    return { phase, minimized: phase === "minimized", durationMs: 12000, terminalDraws: [0, 0], before, after: structuredClone(before),
      clean, traced: structuredClone(clean), events, allocation: { renderers, images: { bytes: 42, byRole: {} },
        counters: { "gpu/shared_images": 42 } } };
  });
  const summary = summarizeActivity(activity, population);
  assert.equal(summary[0].groups["background-terminal"].before.hidden, 2);
  assert(!JSON.stringify(summary).includes("sensitive"));
  for (const change of [
    rows => rows.pop(), rows => rows[0].after[0].captured = true, rows => rows[2].minimized = false,
    rows => rows[1].clean.groups.gpu.privateBytes++, rows => rows[0].terminalDraws.pop(),
    rows => rows[1].traced.groups.gpu.cpuSeconds++, rows => rows[0].events.gpu.TimerFire = -1,
    rows => delete rows[1].allocation.renderers["kept-garden"], rows => rows[2].after.reverse(),
  ]) {
    const broken = structuredClone(activity);
    change(broken);
    assert.throws(() => summarizeActivity(broken, population));
  }
});

test("pointer profiles match visibility and isolate clean CPU from raw timer counts", () => {
  const bucket = (count, hidden, TimerFire, cpuSeconds) => ({
    count, before: { hidden }, after: { hidden }, cpuSeconds,
    callbacks: { TimerFire, FireAnimationFrame: 0, ResourceSendRequest: 1 },
  });
  const control = {
    count: 26, pins: true, cadOnDemand: false, build: { app: "fixture" }, tabEvents: { shared: true },
    pressure: { mode: "limit-control" },
    activity: ["garden", "terminal", "minimized", "restored"].map(phase => ({
      phase, cleanMs: 12000, combinedPrivateBytes: 12345, groups: {
        "kept-garden": bucket(7, 7, 700, 1), "background-garden": bucket(2, 1, 200, 1),
        gpu: bucket(1, undefined, 0, 3),
      },
    })),
  };
  const trial = structuredClone(control);
  trial.cadOnDemand = true;
  trial.activity[0].groups["kept-garden"].callbacks.TimerFire = 42;
  const [first] = comparePointerTimers(control, trial);
  assert.equal(first.fixed.timers, 900);
  assert.equal(first.onDemand.hiddenTimers, 42);
  assert.equal(first.onDemand.fullyHiddenTabs, 7);
  assert.equal(first.onDemand.rendererCpuSecondsPerMinute, 10);
  assert.equal(first.onDemand.gpuCpuSecondsPerMinute, 15);
  for (const change of [
    run => run.build.app = "different", run => run.cadOnDemand = false, run => run.activity.pop(),
    run => run.activity[3].groups["background-garden"].after.hidden++,
    run => run.activity[1].groups.gpu.count++,
  ]) {
    const broken = structuredClone(trial);
    change(broken);
    assert.throws(() => comparePointerTimers(control, broken));
  }
});
