import assert from "node:assert/strict";
import { test } from "node:test";
import { graphicsAllocations } from "./graphics-allocations.cjs";

const base = "gpu/shared_images";
const key = base + "/client_0x4/mailbox_FF:BC:12";
const entry = (value, label = "") => ({ attrs: {
  size: { units: "bytes", value }, "debug label": { value: label },
} });
const sample = (pid, ts, overrides) => ({ pid, ts, args: { dumps: {
  level_of_detail: "detailed",
  allocators: {
    gpu: entry("900000"), [base]: entry("800010"),
    [key]: entry("800000"), [key + "/element_0"]: entry("800000", "GpuRasterTile_Pid:34"),
    [key + "A"]: entry("10", "WebGLDrawingBuffer_Pid:19"),
    ...overrides,
  },
} } });
const roles = [{pid: 34, role: "pdf"}, {pid: 19, role: "garden"}];

test("one GPU dump, mailbox bytes once, labeled elements identify their renderer", () => {
  const events = [sample(1, 0), sample(2, 10, { gpu: entry("0") }), sample(2, 2)];
  const usage = graphicsAllocations(events, 2, roles);
  assert.equal(usage.counters.gpu, 0x900000);
  assert.equal(usage.images.bytes, 0x800010);
  assert.equal(usage.images.count, 2);
  assert.deepEqual(usage.images.byKind.GpuRasterTile, { count: 1, bytes: 0x800000 });
  assert.equal(usage.images.byRole.garden.bytes, 16);
  assert.deepEqual(usage.images.largeByRole, { pdf: { count: 1, bytes: 0x800000 } });
  assert.equal(JSON.stringify(usage).includes("mailbox"), false);
});

test("unknown, shared and conflicting owners stay separate from a named renderer", () => {
  const shared = graphicsAllocations([sample(2, 0)], 2, [roles[0], roles[0]]);
  assert.equal(shared.images.byRole.shared.bytes, 0x800000);
  assert.equal(shared.images.byRole.unmapped.bytes, 16);
  const event = sample(2, 0, { [key + "/element_1"]: entry("10", "private_Pid:81") });
  const result = graphicsAllocations([event], 2, roles);
  assert.equal(result.images.byRole.unattributed.bytes, 0x800000);
  assert.equal(JSON.stringify(result).includes("private"), false);
});

test("reject missing GPU, malformed counters and omitted images", () => {
  assert.throws(() => graphicsAllocations([sample(2, 0)], 1, roles), /No detailed/);
  const check = changes => graphicsAllocations([sample(2, 0, changes)], 2, roles);
  assert.throws(() => check({ [base]: entry("800011") }), /Incomplete/);
  assert.throws(() => check({ [key]: entry("0oops") }), /Malformed/);
  assert.throws(() => check({ [key]: {} }), /mailbox size/);
});

test("renderer totals require one matching dump per process and keep occupied bytes separate", () => {
  const gpu = { ...sample(2, 0), id: "0x1" };
  const space = value => ({ attrs: { allocated_objects_size: { units: "bytes", value } } });
  const renderer = (pid, id = gpu.id) => ({ id, pid, args: { dumps: {
    level_of_detail: "detailed",
    allocators: {
      v8: entry("900"), "v8/main/heap": entry("800"),
      "v8/main/heap/old_space": space("31"), "v8/main/heap/new_space": space("10"),
      "v8/main/heap/old_space/nested_space": space("FF"),
      "blink_objects/Node": { attrs: { object_count: { units: "objects", value: "A" } } },
    },
  } } });
  const check = rows => graphicsAllocations([gpu, ...rows], 2,
    [...roles, { pid: 12871, role: "garden" }], [19, 12871]);
  const rows = [renderer(19), renderer(12871)];
  const global = renderer(19);
  global.args.dumps.allocators = { "global/allocator": entry("1000") };
  const usage = check([global, ...rows, renderer(19, "0x2"), renderer(34)]);
  assert.deepEqual(usage.renderers, { garden: {
    processes: 2, v8: 0x1200, "v8/main/heap": 0x1000, mainHeapOccupied: 0x82, Node: 20,
  } });
  assert(!JSON.stringify(usage).includes("12871"));
  assert.throws(() => check([renderer(19), renderer(12871, "0x2")]), /Missing renderer/);
  assert.throws(() => check([...rows, renderer(19)]), /Duplicate renderer/);
  assert.throws(() => check([global, renderer(12871)]), /Missing renderer/);
  const missing = renderer(19);
  delete missing.args.dumps.allocators["v8/main/heap/old_space"];
  assert.throws(() => check([missing, renderer(12871)]), /Missing Garden heap/);
  assert.throws(() => graphicsAllocations([sample(2, 0)], 2, roles, [19]), /dump identity/);
});
