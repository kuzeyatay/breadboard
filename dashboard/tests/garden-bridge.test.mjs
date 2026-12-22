import assert from "node:assert/strict";
import test from "node:test";
import {
  GARDEN_BRIDGE_MIN_SCORE,
  bridgeTitle,
  gardenBridgeWarmed,
  parseBridgeRestatement,
  rankBridgePages,
  renderGardenBridgeContext,
  retrieveGardenBridge,
  restateForBridge,
  fallbackTopicTerms,
  shouldBridgeGardens,
} from "../src/lib/hermes/garden-bridge.ts";
import {
  buildTfidfVectors, centeredCosine, centeredVector, combinedAffinity, embeddingCentering, sparseCosine, vectorNorm,
} from "../src/lib/thought-topology/scoring.ts";

test("reused scoring buffers match fresh vectors across dimension changes and invalid entries", () => {
  const buffer = [];
  const source = Object.freeze([1, 3, 5]);
  const centering = { mean: [1, 2, 1], strength: 0.5 };
  assert.equal(centeredVector(source, centering, buffer), buffer);
  assert.deepEqual(buffer, [0.5, 2, 4.5]);
  assert.equal(vectorNorm(buffer), vectorNorm(buffer.values()));
  const separate = centeredVector(source, centering);
  assert.deepEqual(centeredVector([9], centering, buffer), [9]);
  assert.deepEqual(centeredVector([], undefined, buffer), []);
  assert.deepEqual(centeredVector(source, undefined, buffer), [...source]);
  assert.deepEqual(separate, [0.5, 2, 4.5]);
  assert.equal(vectorNorm([2, NaN]), 0);
  assert.equal(vectorNorm([2, Infinity]), 0);
});

function page(garden, title, embedding, text = title, titleEmbedding = null) {
  return {
    id: `${garden}\u0000${title}\u0000${Math.random()}`, folderId: "", primaryConcepts: [], supportingConcepts: [],
    lexicalText: text, embedding, gardenSlug: garden, gardenName: garden, title,
    relPath: `${title}.md`, summary: `About ${title}.`, titleEmbedding,
  };
}

function corpus(pages) {
  return {
    pages,
    centering: embeddingCentering(pages),
    titleCentering: embeddingCentering(pages.map((entry) => ({ embedding: entry.titleEmbedding }))),
  };
}

// Four pages per Garden so centring is active, as it is for any real Garden.
const control = corpus([
  page("control", "Feedback loop", [1, 0, 0, 0], "feedback loop error reference output"),
  page("control", "Loop gain", [0.9, 0.1, 0, 0], "feedback loop gain"),
  page("control", "Closed loop", [0.8, 0.2, 0, 0], "feedback closed loop"),
  page("control", "Bode plot", [0, 1, 0, 0]),
  page("control", "Root locus", [0, 0, 1, 0]),
  page("control", "Sampling", [0, 0, 0, 1]),
]);
const algebra = corpus([
  page("algebra", "Least squares", [0, 1, 0, 0], "least squares normal equations"),
  page("algebra", "Eigenvalues", [0, 0, 1, 0]),
  page("algebra", "Determinants", [0, 0, 0, 1]),
  page("algebra", "No vector", null, "feedback loop error reference output"),
]);

test("the restater's reply is read as a structure sentence and topic names", () => {
  assert.deepEqual(
    parseBridgeRestatement("<think>hm</think>Structure: A loop that\nfeeds an error back.\nTopics: Negative feedback; Closed-loop gain."),
    { structure: "A loop that feeds an error back.", topics: ["Negative feedback", "Closed-loop gain"] },
  );
  // A model that ignores the two-line form still yields a usable sentence.
  assert.deepEqual(parseBridgeRestatement("A loop that feeds an error back."), {
    structure: "A loop that feeds an error back.", topics: [],
  });
});

test("NONE, empty and reasoning-only replies carry no restatement", () => {
  assert.equal(parseBridgeRestatement("NONE"), null);
  assert.equal(parseBridgeRestatement('"None." It is a greeting.'), null);
  assert.equal(parseBridgeRestatement("<think>hm</think>"), null);
  assert.equal(parseBridgeRestatement(undefined), null);
});

test("pastes and one-word messages are not worth a restatement call", () => {
  assert.equal(shouldBridgeGardens("so ai is basically a feedback system?"), true);
  assert.equal(shouldBridgeGardens("thanks"), false);
  assert.equal(shouldBridgeGardens("word ".repeat(200)), false);
});

test("short named definitions work from titles alone with embeddings off", async (t) => {
  const [fs, os, path] = await Promise.all([import("node:fs"), import("node:os"), import("node:path")]);
  const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "garden-title-"));
  const old = process.env.BREADBOARD_EMBEDDINGS;
  try {
    process.env.BREADBOARD_EMBEDDINGS = "off";
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("no model needed"); });
    const folder = path.join(rootPath, ".breadboard");
    fs.mkdirSync(folder);
    const nodes = ["1.57 Hyperplanes", "Entropy"].map((title, i) => ({
      id: `page:${i}`, title, relPath: `notes/${i}.md`, knowledgeType: "learning-page", activityTimes: [],
    }));
    fs.writeFileSync(path.join(folder, "thought-topology.json"), JSON.stringify({
      schemaVersion: 1, nodes, edges: [], build: { state: "ready" },
    }));
    const gardens = [{ slug: "math", name: "Math", rootPath }];
    for (const [request, expected] of [["Define hyperplanes", "1.57 Hyperplanes"], ["What's entropy?", "Entropy"]]) {
      assert.equal(shouldBridgeGardens(request), true);
      const result = await retrieveGardenBridge({ userId: 1, request, gardens });
      assert.deepEqual(result.candidates.map(c => c.title), [expected]);
      const active = await retrieveGardenBridge({ userId: 1, request, gardens, activeGardenSlug: "math" });
      assert.deepEqual(active.candidates, []);
    }
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(folder), ["thought-topology.json"]);
  } finally {
    if (old === undefined) delete process.env.BREADBOARD_EMBEDDINGS;
    else process.env.BREADBOARD_EMBEDDINGS = old;
    fs.rmSync(rootPath, { recursive: true, force: true });
  }
});

test("a failing first model falls through to the next, and an explicit NONE is final", async () => {
  const seen = [];
  const fetcher = async (_url, init) => {
    const { model, messages } = JSON.parse(init.body);
    seen.push(model);
    assert.match(messages[1].content, /Earlier messages[\s\S]*least squares[\s\S]*BEGIN QUESTION/);
    // The gateway reports an upstream failure as a 200 with no choice.
    if (seen.length === 1) return new Response(JSON.stringify({ error: "rate limited" }));
    return new Response(JSON.stringify({ choices: [{ message: { content: "Structure: A sum.\nTopics: Series" } }] }));
  };
  const restated = await restateForBridge({ request: "is it used anywhere?", priorRequests: ["what is least squares"], fetcher });
  assert.deepEqual(restated, { structure: "A sum.", topics: ["Series"] });
  assert.equal(seen.length, 2);

  let calls = 0;
  const none = await restateForBridge({
    request: "thanks for that",
    fetcher: async () => { calls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: "NONE" } }] })); },
  });
  assert.equal(none, null);
  assert.equal(calls, 1);

  // No model answering is an outage, not a decision: distinct from NONE.
  const down = await restateForBridge({ request: "is ai a feedback system?", fetcher: async () => { throw new Error("hung"); } });
  assert.equal(down, undefined);
});

test("each page keeps its best match across the queries, and says which one it was", () => {
  const ranked = rankBridgePages(
    [
      { text: "a loop that feeds the output error back", embedding: [1, 0, 0, 0] },
      { text: "Least squares and normal equations", embedding: [0, 1, 0, 0] },
    ],
    [algebra, control],
  );
  const feedback = ranked.find((candidate) => candidate.title === "Feedback loop");
  const squares = ranked.find((candidate) => candidate.title === "Least squares");
  assert.equal(feedback.garden, "control");
  assert.equal(feedback.location, "/garden/control?note=Feedback%20loop");
  assert.equal(feedback.matched, "a loop that feeds the output error back");
  assert.equal(squares.matched, "Least squares and normal equations");
  assert.ok(ranked.every((candidate) => candidate.score >= GARDEN_BRIDGE_MIN_SCORE));
  // A page without a stored vector cannot be compared and is never offered.
  assert.ok(!ranked.some((candidate) => candidate.title === "No vector"));
});

test("irrelevant pages still count toward document frequencies, including repeated words", () => {
  const docs = [
    { id: "query", lexicalText: "feedback gain" },
    { id: "hit", lexicalText: "gain loop gain" },
    { id: "skip", lexicalText: "feedback feedback feedback" },
    { id: "other", lexicalText: "noise" },
  ];
  const all = buildTfidfVectors(docs);
  const retained = new Set(["query", "hit"]);
  const subset = buildTfidfVectors(docs, retained);
  assert.deepEqual(subset, new Map([...all].filter(([id]) => retained.has(id))));
  assert.notDeepEqual(subset, buildTfidfVectors(docs.slice(0, 2)));
});

test("a lexical match can lift a weak embedding across the exact cutoff", () => {
  const query = { text: "thermal resistance", embedding: [1, 0] };
  const cutoff = (GARDEN_BRIDGE_MIN_SCORE * .8 - .1) / .7;
  for (const delta of [-1e-8, 1e-8]) {
    const x = cutoff + delta;
    const entry = page("circuits", "Heat", [x, Math.sqrt(1 - x * x)], query.text);
    assert.equal(rankBridgePages([query], [corpus([entry])]).length, delta < 0 ? 0 : 1);
  }
});

test("shortlisting returns the full scorer's matches, ties and ordering across Gardens", () => {
  const queries = [
    { text: "circuit timing", embedding: [1, 0, 0] },
    { text: "voltage gain", embedding: [0, 1, 0] },
    { text: "wrong dimension", embedding: [1, 0] },
  ];
  const pages = Array.from({ length: 140 }, (_, i) => ({
    ...page("g" + i, "Lesson " + i,
      i % 23 === 0 ? null : i % 13 === 0 ? [0, 0, 0] : [i % 7 - 3, i % 5 - 2, i % 3 - 1],
      i % 2 ? "gain circuit timing" : "voltage voltage"), id: "page-" + i,
  }));
  const garden = corpus(pages);
  const terms = buildTfidfVectors([...pages, ...queries.map(({ text }, i) => ({ id: "q" + i, lexicalText: text }))]);
  const expected = [];
  for (const entry of pages) {
    if (!entry.embedding) continue;
    let best = 0, matched;
    queries.forEach(({ embedding, text }, i) => {
      if (embedding.length !== entry.embedding.length) return;
      const score = combinedAffinity({
        embedding: centeredCosine(embedding, entry.embedding, garden.centering),
        lexical: sparseCosine(terms.get("q" + i), terms.get(entry.id)), concept: 0,
      }, true, false);
      if (score > best) { best = score; matched = text; }
    });
    if (best >= GARDEN_BRIDGE_MIN_SCORE) expected.push({ entry, matched, score: best });
  }
  expected.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  assert(expected.length > 10 && expected.length < pages.length);
  assert.deepEqual(
    rankBridgePages(queries, [garden], pages.length).map(x => [x.title, x.matched, x.score]),
    expected.map(x => [x.entry.title, x.matched, Number(x.score.toFixed(3))]),
  );
});

test("one Garden cannot fill the list", () => {
  const ranked = rankBridgePages([{ text: "feedback loop", embedding: [1, 0, 0, 0] }], [control, algebra]);
  // Three control pages clear the floor; only two are offered.
  assert.equal(ranked.filter((candidate) => candidate.garden === "control").length, 2);
  assert.ok(["Feedback loop", "Loop gain", "Closed loop"].includes(ranked[0].title));
});

test("a short note is found by its title when its content says too little, and a repeated title is offered once", () => {
  // The note's content points elsewhere; its title is exactly the topic named.
  const notes = corpus([
    page("calculus", "13.5 Chain Rule", [0, 0, 1, 0], "worked exercise", [1, 0, 0, 0]),
    page("calculus", "13.5 Chain Rule", [0, 0, 0.9, 0.1], "second copy", [1, 0, 0, 0]),
    page("calculus", "Limits", [0, 1, 0, 0], "limits", [0, 1, 0, 0]),
    page("calculus", "Series", [0, 0, 0, 1], "series", [0, 0, 0, 1]),
    page("calculus", "Integrals", [0, 0.5, 0.5, 0], "integrals", [0, 0, 1, 0]),
  ]);
  const query = [{ text: "Chain rule for composite functions", embedding: [1, 0, 0, 0] }];
  const ranked = rankBridgePages(query, [notes]);
  assert.equal(ranked[0].title, "13.5 Chain Rule");
  assert.equal(ranked.filter((candidate) => candidate.title === "13.5 Chain Rule").length, 1);
  // Without a title vector the same note is not reachable by this query.
  const unwarmed = corpus(notes.pages.map((entry) => ({ ...entry, titleEmbedding: null })));
  assert.ok(!rankBridgePages(query, [unwarmed]).some((candidate) => candidate.title === "13.5 Chain Rule"));
  assert.equal(bridgeTitle("13.5 Chain Rule"), "Chain Rule");
  assert.equal(bridgeTitle("Math 1.pdf"), "Math 1");
});

test("nothing above the floor means no block in the turn at all", () => {
  const ranked = rankBridgePages([{ text: "unrelated words entirely", embedding: [-1, -1, -1, -1] }], [algebra]);
  assert.deepEqual(ranked, []);
  assert.equal(renderGardenBridgeContext({ structure: "anything", topics: [] }, ranked), "");
});

test("the block tells the model these are candidates to judge, not evidence", () => {
  const block = renderGardenBridgeContext({ structure: "a loop", topics: ["Feedback"] }, [
    { title: "Feedback loop", garden: "Control", location: "/garden/control?note=x", summary: "s", matched: "Feedback", score: 0.4 },
  ]);
  assert.match(block, /^# connections_to_what_the_user_has_studied/);
  assert.match(block, /candidates only/);
  assert.match(block, /Structure used for the match: a loop/);
  assert.match(block, /where the correspondence stops holding/);
  assert.match(block, /"title":"Feedback loop"/);
  assert.ok(block.length < 520, `one candidate should fit comfortably in 520 characters, got ${block.length}`);
  assert.doesNotMatch(block, /"matched"|"score"/);
});

test("a turn that asked for the bridge carries pages from the user's own Gardens only, and nothing when it did not ask", async () => {
  const [fs, os, path, { registerHooks }, { planTask }] = await Promise.all([
    import("node:fs"), import("node:os"), import("node:path"), import("node:module"),
    import("../src/lib/hermes/task-plan.ts"),
  ]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-bridge-"));
  const oldRoot = process.env.QUARTZ_CONTENT_PATH;
  const oldFetch = globalThis.fetch;
  const authorization = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === "./session-service.ts" && context.parentURL?.endsWith("/terminal-garden-grounding.ts")) {
      const gardens = [{ slug: "mine", name: "Control", isOwner: true }, { slug: "shared", name: "Shared", isOwner: false }];
      return { url: `data:text/javascript,${encodeURIComponent(`export function listAuthorizedGardens() { return ${JSON.stringify(gardens)}; }`)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  try {
    for (const [slug, title] of [["mine", "Feedback loop"], ["shared", "Shared feedback page"]]) {
      const dir = path.join(root, slug, ".breadboard");
      fs.mkdirSync(dir, { recursive: true });
      const node = { id: "page:a", slug: `${slug}/a`, relPath: "notes/a.md", title, folderId: "folder:$root",
        knowledgeType: "learning-page", summary: { state: "ready", text: "Error is fed back." },
        primaryConcepts: [], supportingConcepts: [], claimIds: [], wordCount: 10 };
      fs.writeFileSync(path.join(dir, "thought-topology.json"), JSON.stringify({
        schemaVersion: 1, garden: { slug }, folders: [], nodes: [node], edges: [], build: { state: "ready" } }));
      fs.writeFileSync(path.join(dir, "thought-topology-cache.json"), JSON.stringify({
        schemaVersion: 1, nodes: { "page:a": { lexicalText: "feedback loop error", embedding: [1, 0, 0] } }, edges: {} }));
    }
    process.env.QUARTZ_CONTENT_PATH = root;
    let modelCalls = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/chat/completions")) {
        modelCalls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: "Structure: A loop feeding error back.\nTopics: Negative feedback" } }] }));
      }
      const { input } = JSON.parse(init.body);
      return new Response(JSON.stringify({ data: input.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    };
    const { retrieveTerminalGardenGrounding } = await import("../src/lib/hermes/terminal-garden-grounding.ts");
    const request = "so ai is basically a feedback system?";
    const input = { userId: 1, request, plan: planTask({ request, authenticated: true }) };

    const plain = await retrieveTerminalGardenGrounding(input);
    assert.equal(plain.context, "");
    assert.equal(modelCalls, 0);

    const bridged = await retrieveTerminalGardenGrounding({ ...input, bridge: true });
    assert.equal(bridged.attempted, false, "the bridge is not Garden evidence and must not be audited as such");
    assert.match(bridged.context, /^# connections_to_what_the_user_has_studied/);
    assert.match(bridged.context, /"title":"Feedback loop","garden":"Control"/);
    assert.doesNotMatch(bridged.context, /Shared feedback page/);

    const callsBefore = modelCalls;
    for (const request of ["It says ns Delfin to Lerwick", "Can you find the bus number?", "My flight is at 18:30"]) {
      const incidental = await retrieveTerminalGardenGrounding({...input, bridge:true,request});
      assert.equal(incidental.context,"",request);
      assert.equal(modelCalls,callsBefore,"incidental words never trigger a model call for an analogy");
    }
    const exact = await retrieveTerminalGardenGrounding({ ...input, bridge: true, request: "What is a feedback loop?" });
    assert.match(exact.context, /"title":"Feedback loop"/);
    assert.equal(modelCalls, callsBefore, "an exact named definition has no restatement latency");
    const off = await retrieveTerminalGardenGrounding({ ...input, bridge: true, personalize: false });
    assert.equal(off.context, "");
    const thanks = await retrieveTerminalGardenGrounding({ ...input, bridge: true, request: "Thanks for that!" });
    assert.equal(thanks.context, "");
    const denied = await retrieveTerminalGardenGrounding({ ...input, bridge: true, activeGardenSlug: "unavailable" });
    assert.equal(denied.context, "");
    assert.equal(modelCalls, callsBefore, "none of the excluded turns reaches the helper");

    const selection = await retrieveTerminalGardenGrounding({ ...input, bridge: true, request: "Why?", selection: "A negative feedback loop reduces error." });
    assert.match(selection.context, /"title":"Feedback loop"/);
    assert.equal(modelCalls, callsBefore + 1, "short questions still use the selected passage");

    const optedOut = await retrieveTerminalGardenGrounding({ ...input, bridge: true, request: "is ai a feedback system? don't use my gardens" });
    assert.equal(optedOut.context, "");

    const working = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/chat/completions")) throw new Error("upstream hung");
      return working(url, init);
    };
    const outage = await retrieveTerminalGardenGrounding({ ...input, bridge: true });
    assert.match(outage.context, /"title":"Feedback loop"/, "a restater outage narrows the bridge instead of removing it");
    assert.match(outage.context, /question's own words/);
    globalThis.fetch = working;

    // The first turn warmed the Garden's title vectors in the background,
    // into its private folder, without making that turn wait for them.
    await gardenBridgeWarmed();
    const stored = JSON.parse(fs.readFileSync(path.join(root, "mine", ".breadboard", "bridge-title-vectors.json"), "utf8"));
    assert.deepEqual(Object.keys(stored.vectors), ["Feedback loop"]);
    assert.ok(!fs.existsSync(path.join(root, "shared", ".breadboard", "bridge-title-vectors.json")), "a Garden shared with the user is never written to");
  } finally {
    await gardenBridgeWarmed();
    authorization.deregister();
    globalThis.fetch = oldFetch;
    if (oldRoot === undefined) delete process.env.QUARTZ_CONTENT_PATH;
    else process.env.QUARTZ_CONTENT_PATH = oldRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a highlight question's passage reaches the restater, since the question alone names no topic", async () => {
  let prompt = "";
  const restated = await restateForBridge({
    request: "so its the line where two planes meet?",
    selection: "The thicker dashed line is the decision boundary of the perceptron.",
    fetcher: async (_url, init) => {
      prompt = JSON.parse(init.body).messages[1].content;
      return new Response(JSON.stringify({ choices: [{ message: { content: "Structure: A linear decision boundary.\nTopics: Hyperplanes" } }] }));
    },
  });
  assert.match(prompt, /passage the question is about[\s\S]*decision boundary[\s\S]*BEGIN QUESTION[\s\S]*two planes meet/);
  assert.deepEqual(restated?.topics, ["Hyperplanes"]);
});

test("with no restater, the question's own key terms stand in for topic names", () => {
  assert.deepEqual(fallbackTopicTerms("is that a hyperplane?"), ["hyperplane"]);
  assert.deepEqual(fallbackTopicTerms("can you explain the difference again"), []);
});
