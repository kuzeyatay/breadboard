import { ExactProcessTracker, processIdentity } from "./run-command-observer.mjs";

export function runtimeFromReceipt(sample, tracker, pid) {
  const runtime = tracker.observe(sample).liveCaptured.find(process => process.pid === pid);
  if (pid === tracker.rootPid || (!runtime && sample.processes.some(process => process.pid === pid))) {
    throw new Error("Runtime endpoint receipt PID is not owned by the isolated packaged launch.");
  }
  return runtime ?? null;
}

function rootForPort(sample, port, runtimeIdentity) {
  const listeners = sample.listeningPorts.filter(
    (listener) => listener.port === port && listener.localAddress === "127.0.0.1",
  );
  if (listeners.length === 0) return null;
  if (listeners.length > 1) throw new Error(`AMBIGUOUS_RUNTIME_LISTENER: port ${port} has ${listeners.length} listeners.`);
  const byPid = new Map(sample.processes.map(p => [p.pid, p]));
  const visited = new Set();
  let current = byPid.get(listeners[0].ownerPid);
  // Runtime reserves each loopback port until it hands it to the service.
  // Its own listener is a pre-start sample; it identifies no service tree.
  if (current && processIdentity(current) === runtimeIdentity) return null;
  while (current && processIdentity(current)) {
    if (visited.has(current.pid)) throw new Error("PROCESS_TREE_CYCLE: listener ancestry is cyclic.");
    visited.add(current.pid);
    const parent = byPid.get(current.parentPid);
    if (!processIdentity(parent) || BigInt(parent.creationTime) > BigInt(current.creationTime)) break;
    if (processIdentity(parent) === runtimeIdentity) return current;
    current = parent;
  }
  throw new Error(`EXTERNAL_PROCESS_NOT_RUNTIME_OWNED: listener ${listeners[0].ownerPid} is not a Runtime descendant.`);
}

export function treeMeasurement(sample, tracker) {
  const selected = tracker.observe(sample).liveCaptured;
  const rootPresent = selected.some(p => processIdentity(p) === tracker.rootIdentity);
  return {
    sampledAt: sample.sampledAt,
    commitTotalMb: sample.commitTotalMb,
    commitLimitMb: sample.commitLimitMb,
    freeCommitMb: sample.commitLimitMb - sample.commitTotalMb,
    privateBytes: selected.reduce((total, p) => total + p.privateBytes, 0),
    workingSetBytes: selected.reduce((total, p) => total + p.workingSetBytes, 0),
    processCount: selected.length,
    descendantCount: selected.length - Number(rootPresent),
    ...(rootPresent ? { rootPid: tracker.rootPid } : {}),
  };
}

function trackRoot(root, tracker) {
  const rootIdentity = processIdentity(root);
  if (tracker && tracker.rootIdentity !== rootIdentity) {
    throw new Error("SERVICE_GENERATION_CHANGED: the listener moved to a different process during measurement.");
  }
  return tracker ?? new ExactProcessTracker({
    rootPid: root.pid, rootIdentity, rootCreationTime: root.creationTime, candidateRoots: [],
  });
}

export function serviceMeasurement(sample, port, runtimeIdentity, tracker) {
  const root = rootForPort(sample, port, runtimeIdentity);
  if (!root) throw new Error(`NO_RUNTIME_LISTENER: port ${port} has no listener.`);
  tracker = trackRoot(root, tracker);
  return { tracker, measurement: treeMeasurement(sample, tracker) };
}

export function peakServiceMeasurement(samples, port, runtimeIdentity, tracker) {
  let peak;
  let sawListener = false;
  function measure(sample) {
    const point = treeMeasurement(sample, tracker);
    if (point.processCount && (!peak || point.privateBytes > peak.privateBytes)) peak = point;
  }
  for (const [index, sample] of samples.entries()) {
    // The sample window starts before launching the application. An unrelated
    // listener in an earlier snapshot has nothing to do with this generation.
    if (!tracker && !sample.processes.some(p => processIdentity(p) === runtimeIdentity)) continue;
    const root = rootForPort(sample, port, runtimeIdentity);
    if (root) {
      const firstIdentity = !tracker;
      tracker = trackRoot(root, tracker);
      if (firstIdentity) {
        // The listener proves the owner's exact PID and creation time. Replay
        // earlier snapshots in order to count its pre-listen startup workers.
        for (let earlier = 0; earlier < index; earlier++) measure(samples[earlier]);
      }
      sawListener = true;
    }
    if (tracker) measure(sample);
  }
  if (!sawListener) throw new Error(`NO_RUNTIME_LISTENER: port ${port} has no listener.`);
  return { tracker, measurement: peak };
}
