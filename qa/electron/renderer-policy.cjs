// Only for disposable standalone comparisons. Never
// accept a user-provided Chromium argument or an arbitrary process count.
const modes = new Map([
  ["control", {}],
  ["critical", { notify: true }],
  ["low-end", { lowEnd: true }],
  ["limit-control", { inspectPartitions: true }],
  ["limit", { limit: "12" }],
  ["limit-low-end", { limit: "12", lowEnd: true }],
  ["limit-six-low-end", { limit: "6", lowEnd: true }],
  ["limit-four-low-end", { limit: "4", lowEnd: true }],
  ["limit-six-small-heap-low-end", { limit: "6", lowEnd: true, smallHeap: true }],
  ["limit-four-small-heap-low-end", { limit: "4", lowEnd: true, smallHeap: true }],
  ["site-low-end", { perSite: true, lowEnd: true }],
]);

function rendererPolicy(mode) {
  const values = modes.get(mode);
  if (!values) throw Error("Invalid pressure mode");
  const { limit = "", perSite = false, notify = false, lowEnd = false, smallHeap = false } = values;
  const shared = !!limit || perSite;
  return { limit, perSite, notify, lowEnd, smallHeap, shared, inspectPartitions: shared || !!values.inspectPartitions };
}

// Keep the long idle comparison free of injected pressure notifications,
// site-wide sharing and unrelated layout or broadcast changes.
function soakRendererTrial(mode, arm) {
  if (mode === "limit-control") return arm === "defaults" || arm === "rollback";
  return arm === "defaults" && ["limit-low-end", "limit-six-low-end",
    "limit-six-small-heap-low-end"].includes(mode);
}

// These arms observe guest placement without applying a CSS treatment.
// The same whitelist governs the launcher and the offline comparison.
function preparedRendererTrial(mode, layout) {
  return layout === "control" &&
    (mode === "limit-six-small-heap-low-end" || mode === "limit-four-small-heap-low-end");
}

// Exercise only the two optional larger cache sizes. Never accept a raw
// feature name or alter allocator safety mechanisms from environment input.
const spanRing = "PartitionAllocLargeEmptySlotSpanRing";
const threadCache = "PartitionAllocLargeThreadCacheSize";
function allocatorFeatures(mode) {
  switch (mode) {
    case "default": return [];
    case "spans": return [spanRing];
    case "thread": return [threadCache];
    default: throw Error("Invalid allocator cache trial");
  }
}

module.exports = { rendererPolicy, allocatorFeatures, preparedRendererTrial, soakRendererTrial };
