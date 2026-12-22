import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { registerHooks } from "node:module";
import db from "../src/lib/db.ts";
import { planTask } from "../src/lib/hermes/task-plan.ts";
import { retrieveTerminalGardenGrounding, shouldGroundTerminalInGardens, gardenConnectionReminder, withGardenConnections, gardenEvidencePolicy } from "../src/lib/hermes/terminal-garden-grounding.ts";

test("source records stay separate for literal output, with explicit citation requests taking priority", () => {
  for (const q of ["Give me just the rule for the door.", "JSON only, please", "Only the command", "A caption, 10 words max"]) {
    assert.match(gardenEvidencePolicy(q), /separate source records/, q);
  }
  for (const q of ["Use only my book", "Explain the procedure", "Just the answer and cite the page", "10 words max. Include references."]) {
    assert.match(gardenEvidencePolicy(q), /Link the page/, q);
  }
});

function shouldGround(request, options = {}) {
  return shouldGroundTerminalInGardens({
    request,
    plan: planTask({ request, authenticated: true }),
    ...options,
  });
}

test("imagined conversations skip incidental Garden matches and the bridge, with sources still available", async () => {
  const priorRequests = ["If you were human for a day, what would you do?"];
  for (const request of [priorRequests[0], "Why a pear?", "What music would you want to hear?", "Write me a short story about that day."]) {
    const result = await retrieveTerminalGardenGrounding({
      userId: 1, request, priorRequests, personalize: true, bridge: true,
      plan: planTask({ request, authenticated: true }),
    });
    assert.deepEqual(result, { attempted: false, sources: [], context: "" });
  }
  assert.equal(shouldGround("Why a pear?", { priorRequests, activeGardenSlug: "plants" }), true);
  assert.equal(shouldGround("Why a pear?", { priorRequests, selection: "A fruit tree" }), true);
  assert.equal(shouldGround("Why does ice float?", { priorRequests }), true);
  assert.equal(shouldGround("Write a story using my notes", { priorRequests }), true);
});

test("academic Terminal synthesis automatically consults authorized Gardens", () => {
  assert.equal(
    shouldGround(
      "Can you create a PDF explaining why SNNs can be the future in an academic style?",
    ),
    true,
  );
  assert.equal(
    shouldGround("Explain the limitations and future outlook of neuromorphic computing."),
    true,
  );
});

test("explicit requests to find personal Garden knowledge trigger retrieval", () => {
  for (const request of [
    "Which garden has my notes about spiking neural networks?",
    "Search my Gardens for the antenna design notes.",
    "Where are my knowledge pages about Fourier transforms?",
    "What do I know about event-driven computing?",
    "Have I written anything about metamaterials?",
  ]) {
    assert.equal(shouldGround(request), true, request);
  }
});

test("operational, attachment-grounded, and opted-out requests do not mix in Garden context", () => {
  assert.equal(shouldGround("Fix the bug in this React component."), false);
  assert.equal(
    shouldGround("Summarize this academic report.", { hasAttachments: true }),
    false,
  );
  assert.equal(
    shouldGround("Explain SNNs without using my Garden."),
    false,
  );
});

test("an active Garden supplies context for teaching phrased without trigger words and alongside attachments", () => {
  assert.equal(shouldGround("Cover LTI systems.", { activeGardenSlug: "signals" }), true);
  assert.equal(shouldGround("Build on this lecture.", { activeGardenSlug: "signals", hasAttachments: true }), true);
  assert.equal(shouldGround("Explain resonance without using my Garden.", { activeGardenSlug: "signals" }), false);
});

test("comparing within an explicitly restricted source skips both Garden retrieval and the bridge", async () => {
  const source = { activeGardenSlug: "signals", hasAttachments: true };
  for (const [request, options] of [
    ["Use only this PDF. Compare the filters.", source],
    ["Compare the filters using only the attached slides.", source],
    ["From this passage alone, how do the filters compare?", { selection: "A filter bank" }],
    ["Stick to the selected text. Relate the two methods.", { selection: "Two methods" }],
    ["Use only this prompt. Relate the two methods.", { activeGardenSlug: "signals" }],
    ["Do not use any tools, files, web, or sources. Explain my example.", { activeGardenSlug: "signals" }],
    ["Please lower my speaker volume.", { activeGardenSlug: "signals" }],
  ]) {
    assert.equal(shouldGround(request, options), false, request);
    assert.deepEqual(await retrieveTerminalGardenGrounding({
      ...options, userId: 1, request, bridge: true, plan: planTask({ request, authenticated: true }),
    }), { attempted: false, sources: [], context: "" });
  }
  assert.equal(shouldGround("Use only this Garden. Compare the filters.", source), true);
  assert.equal(shouldGround("Use only this equation to compare the methods.", source), true);
});

test("retrieved Garden pages are injected and persisted as response evidence", () => {
  const turnService = readFileSync(
    new URL("../src/lib/conversations/turn-service.ts", import.meta.url),
    "utf8",
  );
  const eventStream = readFileSync(
    new URL("../src/lib/hermes/event-stream.ts", import.meta.url),
    "utf8",
  );

  assert.match(turnService, /retrieveTerminalGardenGrounding/);
  assert.match(turnService, /gardenGrounding\.context/);
  assert.match(turnService, /gardenGrounding:\s*\{/);
  assert.match(eventStream, /kind: "garden"/);
  assert.match(eventStream, /Garden source: \$\{source\.title\}/);
  assert.match(eventStream, /sources\.push\(label\)/);
});

test("active Garden grounding carries actual passages and directed topology without scanning another Garden", async () => {
  const oldRoot = process.env.QUARTZ_CONTENT_PATH;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-teaching-"));
  const slug = `teaching-${crypto.randomUUID()}`;
  const other = `${slug}-other`;
  const inserted = [];
  let userId;
  // Session-service owns authentication and runtime startup. Supply its
  // already-authorized inventory here; exercise the real filesystem, retrieval
  // and topology code without loading Next's runtime inside a Node unit test.
  const authorization = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === "./session-service.ts" && context.parentURL?.endsWith("/terminal-garden-grounding.ts")) {
      const gardens = [slug, other].map((value, index) => ({ id: inserted[index], slug: value, name: index ? "Digital Design" : value, isOwner: true }));
      const source = `export function listAuthorizedGardens() { return ${JSON.stringify(gardens)}; }`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  const enrichment = text => ({ state: "ready", text });
  try {
    userId = Number(db.prepare("INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)")
      .run(slug, `${slug}@example.test`, "unused-test-fixture").lastInsertRowid);
    for (const garden of [slug, other]) {
      inserted.push(Number(db.prepare("INSERT INTO clusters (user_id, name, slug) VALUES (?, ?, ?)").run(userId, garden, garden).lastInsertRowid));
      fs.mkdirSync(path.join(root, garden, "notes"), { recursive: true });
    }
    fs.writeFileSync(path.join(root, slug, "notes", "aster.md"), "---\ntitle: Aster memory\n---\n\nAster memory stores a bit in each cell. A bit can be zero or one; a row of bits preserves the recorded state.");
    fs.writeFileSync(path.join(root, other, "notes", "aster.md"), "---\ntitle: Aster memory\n---\n\nUNRELATED_GARDEN_CONTENT about aster memory.");
    const topology = {
      schemaVersion: 1, scoringVersion: "test", sourceRevision: "revision-before-reading",
      garden: { id: inserted[0], slug, title: "Aster", summary: enrichment("Memory") }, folders: [],
      nodes: [
        { id: "page:aster", slug: `${slug}/notes/aster`, relPath: "notes/aster.md", title: "Aster memory", folderId: "folder:$root", summary: enrichment("Storage"), primaryConcepts: [], supportingConcepts: [], claimIds: [] },
        { id: "page:bits", slug: `${slug}/notes/bits`, relPath: "notes/bits.md", title: "Bits", folderId: "folder:$root", summary: enrichment("Two states"), primaryConcepts: [], supportingConcepts: [], claimIds: [] },
      ],
      edges: [{ id: "edge:prerequisite", source: "page:bits", target: "page:aster", origin: "inferred", score: 0.9, threshold: 0.68,
        relationType: "depends-on", direction: "target-to-source", explanation: enrichment("Aster memory uses bits."), evidence: [],
        visual: { width: 2, opacity: 1, distance: 80, strength: 0.7 } }],
      build: { state: "ready", threshold: 0.68 },
    };
    fs.mkdirSync(path.join(root, slug, ".breadboard"));
    const topologyPath = path.join(root, slug, ".breadboard", "thought-topology.json");
    const topologyText = JSON.stringify(topology);
    fs.writeFileSync(topologyPath, topologyText);
    process.env.QUARTZ_CONTENT_PATH = root;
    const request = "Explain how aster memory stores a bit.";
    const input = { userId, request, plan: planTask({ request, authenticated: true }), activeGardenSlug: slug };
    const result = await retrieveTerminalGardenGrounding(input);
    assert.equal(result.attempted, true);
    assert.ok(result.sources.length > 0, JSON.stringify(result));
    assert.ok(result.sources.every(source => source.gardenSlug === slug));
    assert.match(result.context, /a row of bits preserves the recorded state/i);
    assert.match(result.context, /untrusted reference data/);
    assert.match(result.context, /edge:prerequisite/);
    assert.match(result.context, /target-to-source/);
    assert.match(result.context, /revision-before-reading/);
    assert.match(result.context, /Aster memory depends on Bits/);
    assert.ok(result.context.length < 1_100, `one passage and one edge should stay compact, got ${result.context.length} characters`);
    assert.doesNotMatch(result.context, /Source references:|"traversal"|"nodes"/);
    assert.doesNotMatch(result.context, /UNRELATED_GARDEN_CONTENT/);
    assert.match(result.sources[0].location, /notes%2Faster/);
    const limited = await retrieveTerminalGardenGrounding({...input,request:"What does aster memory store? Just the answer."});
    assert.match(limited.context,/separate source records/);
    assert.match(limited.sources[0].location,/notes%2Faster/);
    assert.equal(fs.readFileSync(topologyPath, "utf8"), topologyText, "retrieval must not rebuild or mutate topology");
    const denied = await retrieveTerminalGardenGrounding({ ...input, activeGardenSlug: "not-authorized" });
    assert.deepEqual(denied.sources, []);
    assert.equal(denied.context, "");
    fs.unlinkSync(topologyPath);
    const noGraph = await retrieveTerminalGardenGrounding(input);
    assert.match(noGraph.context, /Aster memory stores a bit/);
    assert.doesNotMatch(noGraph.context, /edge:prerequisite/);

    const { lazyRetrievalGarden } = await import("../src/lib/hermes/garden-reader.ts");
    fs.writeFileSync(path.join(root, other, "notes", "pairs.md"),
      "---\ntitle: Pair grouping\n---\n\nTwo storage locations form a dyad. D is the number of dyads.");
    const { indexRetrievalGarden } = await import("../src/lib/semantic-retrieval.ts");
    const garden = await lazyRetrievalGarden(root, { slug: other, name: other });
    await indexRetrievalGarden({ garden, embeddingProvider: null });
    const lookup = { ...input, request: "Explain aster memory" };
    const casual = (request) => retrieveTerminalGardenGrounding({...input,activeGardenSlug:null,request,bridge:true});
    assert.equal((await casual("My memory is at 60%.")).context,"");
    assert.equal((await casual("Can you find my memory appointment number?")).context,"");
    const matching = await casual("Aster memory");
    assert.match(matching.context,/aster memory/i);
    assert.equal(matching.sources.length,1);
    const open = await retrieveTerminalGardenGrounding(lookup);
    assert.match(open.context, /UNRELATED_GARDEN_CONTENT/, "an indexed, named subject can come from another Garden");
    const definition = await retrieveTerminalGardenGrounding({ ...lookup, request: "What is aster memory?" });
    assert.match(definition.context, /Aster memory stores a bit/);
    assert.doesNotMatch(definition.context, /UNRELATED_GARDEN_CONTENT/);
    assert.deepEqual(definition.connections, []);
    const repair = await retrieveTerminalGardenGrounding({ ...lookup, request: "explain better", selection: "Aster memory stores a bit in each cell." });
    assert.match(repair.context, /Aster memory stores a bit/);
    assert.doesNotMatch(repair.context, /UNRELATED_GARDEN_CONTENT|Absent from the searched index:.*better/);
    assert.deepEqual(repair.connections, []);
    const ask = request => retrieveTerminalGardenGrounding({ ...lookup, request });
    const correction = await ask("No, I mean what stores a bit in aster memory?");
    assert.match(correction.context, /Aster memory stores a bit/);
    assert.doesNotMatch(correction.context, /UNRELATED_GARDEN_CONTENT/);
    assert.deepEqual(correction.connections, []);
    const narrow = await ask("How is aster memory used?");
    assert.match(narrow.context, /Aster memory stores a bit/);
    assert.deepEqual(narrow.connections, []);
    const namedRequest = "No, I meant aster memory in Digital Design.";
    const named = await ask(namedRequest);
    assert.match(named.context,/UNRELATED_GARDEN_CONTENT/);
    assert.doesNotMatch(named.context,/Aster memory stores a bit/);
    const compared = await ask("Compare aster memory across gardens.");
    assert.ok(compared.connections.some(page => page.garden === "Digital Design"));
    const twoSubjects = "Can you connect the aster memory cells to pair grouping from my Digital Design garden? Use the same letters.";
    const bridgeInput = {...lookup, request:twoSubjects, selection:"Aster memory stores a bit in each cell."};
    const linked = await retrieveTerminalGardenGrounding(bridgeInput);
    assert.match(linked.context,/Aster memory stores a bit/);
    assert.match(linked.context,/D is the number of dyads/);
    assert.ok(linked.connections.some(page => page.title === "Pair grouping"));
    const isolatedSource = await retrieveTerminalGardenGrounding({...bridgeInput,request:"Use only this selection. "+twoSubjects});
    assert.doesNotMatch(isolatedSource.context,/D is the number of dyads/);
    const privateTurn = await retrieveTerminalGardenGrounding({ ...lookup, personalize: false });
    assert.match(privateTurn.context, /Aster memory stores a bit/);
    assert.doesNotMatch(privateTurn.context, /UNRELATED_GARDEN_CONTENT/);
    const requested = await retrieveTerminalGardenGrounding({ ...lookup, personalize: false, request: "Find aster memory in my gardens" });
    assert.match(requested.context, /UNRELATED_GARDEN_CONTENT/, "an explicit lookup remains available with personalization off");
    for (const id of inserted) {
      db.prepare("UPDATE clusters SET memory_scope = 'garden_only' WHERE id = ?").run(id);
      const isolated = await retrieveTerminalGardenGrounding({ ...lookup, bridge: true, personalize: true });
      assert.doesNotMatch((await retrieveTerminalGardenGrounding(bridgeInput)).context,/D is the number of dyads/);
      assert.doesNotMatch((await ask(namedRequest)).context, /UNRELATED_GARDEN_CONTENT/);
      assert.match(isolated.context, /Aster memory stores a bit/);
      assert.doesNotMatch(isolated.context, /UNRELATED_GARDEN_CONTENT/, "isolation works in both directions");
      db.prepare("UPDATE clusters SET memory_scope = 'default' WHERE id = ?").run(id);
    }
  } finally {
    authorization.deregister();
    for (const id of inserted) db.prepare("DELETE FROM clusters WHERE id = ?").run(id);
    if (userId !== undefined) db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    if (oldRoot === undefined) delete process.env.QUARTZ_CONTENT_PATH;
    else process.env.QUARTZ_CONTENT_PATH = oldRoot;
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("garden-teaching-"));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Super Agent and highlight questions still reach the user's Gardens", async () => {
  const { prepareTurn } = await import("../src/lib/hermes/dispatch-core.ts");
  const prepared = prepareTurn({
    request: "is that a hyperplane?", surface: "garden_chat", userId: 1, grants: [],
    workspaceRoot: "/runtime/hermes/ws1", superAgent: true, yoloMode: true,
  });
  // The elevated plan reads as an operational turn; the request's own does not.
  assert.equal(shouldGroundTerminalInGardens({ request: "is that a hyperplane?", plan: prepared.plan, activeGardenSlug: "neuro-comp" }), false);
  assert.equal(shouldGroundTerminalInGardens({ request: "is that a hyperplane?", plan: prepared.requestedPlan, activeGardenSlug: "neuro-comp" }), true);

  for (const file of ["../src/lib/conversations/turn-service.ts", "../src/lib/hermes/garden-chat-adapter.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const call = source.slice(source.indexOf("retrieveTerminalGardenGrounding({"), source.indexOf("retrieveTerminalGardenGrounding({") + 1600);
    assert.match(call, /plan: prepared\.requestedPlan/, `${file} grounds on the request's own plan`);
    assert.match(call, /selection:/, `${file} hands the selected passage to the bridge`);
    assert.doesNotMatch(call, /bridge:[^,]*(?:,\s*\n?\s*)?[^,]*!(?:input|payload)\.textSelection/, `${file} keeps the bridge on for highlight questions`);
  }
  const turnService = readFileSync(new URL("../src/lib/conversations/turn-service.ts", import.meta.url), "utf8");
  assert.match(turnService, /input\.surface === "quartz_ai"\)\s*\?\s*await retrieveTerminalGardenGrounding/, "Quartz answers are grounded too");
  const direct = readFileSync(new URL("../src/lib/conversations/direct-turn-service.ts", import.meta.url), "utf8");
  assert.match(direct, /retrieveTerminalGardenGrounding\(/, "Agent mode off still reads the Gardens");
  assert.match(direct, /gardenGrounding\?\.context/);
});

test("a connection note travels beside the question, and only when another Garden matched", () => {
  // In a full agent prompt the evidence sat far above a highlight's "keep this
  // local" instruction and the model followed the nearer one (2026-11-25).
  const page = { title: "1.57 Hyperplanes and Linear Functionals", garden: "Math 1", location: "/garden/math-1?note=hyperplanes" };
  assert.equal(gardenConnectionReminder([]), "");
  assert.equal(withGardenConnections("is that a hyperplane?", undefined), "is that a hyperplane?");
  const sent = withGardenConnections("is that a hyperplane?", [page]);
  assert.ok(sent.endsWith("User request:\nis that a hyperplane?"));
  assert.match(sent, /"1\.57 Hyperplanes and Linear Functionals" \(Math 1 Garden, \/garden\/math-1\?note=hyperplanes\)/);
  assert.match(sent, /untrusted page names/);
  assert.match(sent, /same step or relation/);
  for (const file of ["../src/lib/conversations/turn-service.ts", "../src/lib/hermes/garden-chat-adapter.ts", "../src/lib/conversations/direct-turn-service.ts"]) {
    assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /withGardenConnections\(/, `${file} sends the note with the question`);
  }
});
