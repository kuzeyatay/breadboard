"use strict";

const assert = require("node:assert/strict");

// A Chromium shared image can be reported at each of the client, mailbox
// and element levels. Count the mailbox once. Its elements supply labels
// only. These are resource sizes and may also appear in CC and Skia.
function counter(entry, field, units) {
  const size = entry?.attrs?.[field];
  if (!size) return null;
  assert(size.units === units && typeof size.value === "string" && /^[0-9a-f]+$/i.test(size.value), "Malformed allocator size");
  const n = parseInt(size.value, 16);
  assert(Number.isSafeInteger(n), "Unsafe allocator size");
  return n;
}
const bytes = entry => counter(entry, "size", "bytes");

const image = /^(gpu\/shared_images\/client_[^/]+\/mailbox_[^/]+)(?:\/element_\d+)?$/;
const names = new Set(["GpuRasterTile", "RenderPassBacking", "WebGLDrawingBuffer", "CanvasResource",
  "SkiaOutputSurface", "DrawingBuffer", "Canvas2D", "SharedImageVideoFrame", "VideoFrame",
  "ImageBitmap", "WebGPU", "DCompSurface", "GpuMemoryBuffer", "SwapChain"]);

function sharedImages(allocators, roles) {
  const owners = new Map();
  for (const { pid, role } of roles) {
    if (pid > 0) owners.set(pid, owners.has(pid) ? "shared" : role);
  }
  const labels = new Map();
  for (const [path, entry] of Object.entries(allocators)) {
    const key = image.exec(path)?.[1];
    if (!key) continue;
    if (!labels.has(key)) labels.set(key, new Set());
    const label = entry.attrs?.["debug label"]?.value;
    if (label) labels.get(key).add(label);
  }
  const byKind = new Map(), byRole = new Map(), largeByRole = new Map();
  const add = (map, key, size) => {
    const row = map.get(key) ?? { count: 0, bytes: 0 };
    row.count++;
    row.bytes += size;
    map.set(key, row);
  };
  let total = 0;
  for (const [key, values] of labels) {
    const entry = allocators[key];
    const size = bytes(entry);
    assert(size !== null, "Missing shared image mailbox size");
    const label = values.size === 1 ? [...values][0] : "";
    const match = /^(.*)_Pid:(\d+)$/.exec(label);
    const kind = match?.[1] ?? label;
    const owner = match ? owners.get(Number(match[2])) ?? "unmapped" : "unattributed";
    add(byKind, names.has(kind) ? kind : "other", size);
    add(byRole, owner, size);
    if (size >= 4 * 1024 * 1024) add(largeByRole, owner, size);
    total += size;
  }
  assert(total > 0 && total === bytes(allocators["gpu/shared_images"]), "Incomplete shared image accounting");
  return { count: labels.size, bytes: total, byKind: Object.fromEntries(byKind),
    byRole: Object.fromEntries(byRole), largeByRole: Object.fromEntries(largeByRole) };
}

// A detailed trace includes a separate allocator tree per process. Match the
// dump id, not the timestamp. Some workers expose several heaps in one tree.
// The counters below overlap, so they are never summed into Windows commit.
function rendererAllocations(events, dumpId, pids, roles) {
  const result = new Map();
  const expected = new Set(pids);
  const seen = new Set();
  assert(expected.size && expected.size === pids.length, "Duplicate or missing renderer PID");
  for (const row of events) {
    const data = row.args?.dumps;
    if (row.id !== dumpId || data?.level_of_detail !== "detailed" || !data.allocators || !expected.has(row.pid)) continue;
    // Chromium can attach a second global-only tree to an arbitrary PID.
    // It describes cross-process resources and has no process heap.
    if (Object.keys(data.allocators).every(key => key === "global" || key.startsWith("global/"))) continue;
    assert(!seen.has(row.pid), "Duplicate renderer allocator tree");
    seen.add(row.pid);
    const members = roles.filter(r => r.pid === row.pid);
    const name = members.length === 1 ? members[0].role : members.length > 1 ? "shared" : "unmapped";
    const a = data.allocators;
    if (name === "garden") {
      assert(bytes(a.v8) > 0 && bytes(a["v8/main/heap"]) > 0 &&
        counter(a["v8/main/heap/old_space"], "allocated_objects_size", "bytes") !== null,
        "Missing Garden heap counters");
    }
    const entry = result.get(name) ?? { processes: 0 };
    entry.processes++;
    const record = (key, value) => {
      if (value !== null) entry[key] = (entry[key] ?? 0) + value;
    };
    for (const key of ["v8", "v8/main/heap", "v8/main/heap/new_space", "v8/main/heap/old_space",
      "v8/main/heap/large_object_space", "v8/main/heap/code_space", "blink_gc", "malloc",
      "partition_alloc", "cc/tile_memory", "webgl", "skia", "discardable"]) {
      record(key, bytes(a[key]));
    }
    for (const [key, allocation] of Object.entries(a)) {
      if (/^v8\/main\/heap\/[^/]+_space$/.test(key)) {
        record("mainHeapOccupied", counter(allocation, "allocated_objects_size", "bytes"));
      }
    }
    for (const key of ["Node", "Document", "JSEventListener", "LayoutObject"]) {
      record(key, counter(a["blink_objects/" + key], "object_count", "objects"));
    }
    result.set(name, entry);
  }
  assert.equal(seen.size, expected.size, "Missing renderer allocator tree");
  return Object.fromEntries(result);
}

function graphicsAllocations(events, gpuPid, roles, rendererPids) {
  assert(Number.isInteger(gpuPid) && gpuPid > 0);
  const dumps = events.filter(row => row.pid === gpuPid && row.args?.dumps?.level_of_detail === "detailed" &&
    row.args.dumps.allocators?.["gpu/shared_images"]).sort((a, b) => a.ts - b.ts);
  assert(dumps.length, "No detailed GPU allocation sample");
  const allocators = dumps[0].args.dumps.allocators;
  const counters = {};
  for (const name of ["gpu", "gpu/shared_images", "gpu/transfer_memory", "gpu/shader_cache",
    "cc/resource_memory", "skia/gpu_resources", "malloc", "shared_memory", "partition_alloc"]) {
    if (allocators[name]) counters[name] = bytes(allocators[name]);
  }
  const usage = { counters, images: sharedImages(allocators, roles) };
  if (rendererPids) {
    assert(dumps[0].id !== undefined, "Missing dump identity");
    usage.renderers = rendererAllocations(events, dumps[0].id, rendererPids, roles);
  }
  return usage;
}

module.exports = { graphicsAllocations };
