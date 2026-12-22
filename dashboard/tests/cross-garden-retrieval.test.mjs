import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cross-garden-"));
process.env.BREADBOARD_DATA_DIR = root;
await import("../scripts/learn-worker-import-hook.mjs");
const { lazyRetrievalGarden } = await import("../src/lib/hermes/garden-reader.ts");
const { retrieveAcrossGardens, graphEvidence, pastQuestionLinks } = await import("../src/lib/hermes/cross-garden-retrieval.ts");
const { createEphemeralRetrievalDatabase, indexedFingerprint, queryTermWeights } = await import("../src/lib/semantic-retrieval.ts");

const content = path.join(root, "content");
function page(garden, name, title, body) {
  const file = path.join(content, garden, "notes", `${name}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\ntitle: "${title}"\nknowledge_type: "user-note"\n---\n# ${title}\n${body}\n`);
}
page("math", "hyperplanes", "Hyperplanes", "A hyperplane is the set of points x with n . x = d for a nonzero normal vector n.");
page("math", "fields", "Definition of a field", "A definition: a field is a set with addition and multiplication.");
page("math", "normals", "Normal vectors", "The normal vector is perpendicular to every direction in the plane.");
page("ml", "perceptron", "Perceptron", "The perceptron decision boundary is a hyperplane w . x + b = 0.");
page("ml", "training", "Training loops", "A definition of an epoch: one pass over the training data.");
// As in real notes, "definition" is common and "hyperplane" rare.
for (const [garden, name] of [["math", "rank"], ["math", "span"], ["ml", "loss"], ["ml", "batch"]]) {
  page(garden, name, `${name} basics`, `The definition of ${name} follows from the definition above.`);
}
const otherGarden = (slug) => ({ slug, name: slug, rootPath: path.join(content, slug), resolve: () => lazyRetrievalGarden(content, { slug, name: slug }) });
const gardens = async () => Promise.all(["math", "ml"].map((slug) => lazyRetrievalGarden(content, { slug, name: slug })));

test("a complete local match avoids unrelated index work but a missing topic can still cross Gardens", async () => {
  const database = createEphemeralRetrievalDatabase();
  const [math, ml] = await gardens();
  const options = { database, embeddingProvider: null, primaryRanking: "local" };
  await retrieveAcrossGardens({ ...options, query: "perceptron", primary: [ml], others: [] });
  let visits = 0;
  const other = { ...otherGarden("ml"), resolve: async () => { visits++; return ml; } };
  const local = await retrieveAcrossGardens({ ...options, query: "normal vector", primary: [math], others: [other] });
  assert.ok(local.focused.length);
  assert.ok(local.chunks.every(c => c.gardenSlug === "math"));
  assert.equal(visits, 0, "another Garden was read even though one page covered both terms");
  const separate = await retrieveAcrossGardens({ ...options, query: "perceptron", primary: [math], others: [other] });
  assert.ok(separate.chunks.some(c => c.gardenSlug === "ml"));
  assert.equal(visits, 1);
  const partial = await retrieveAcrossGardens({ ...options, query: "perceptron decision boundary", primary: [math], others: [other] });
  assert.ok(partial.chunks.some(c => c.pageTitle === "Perceptron"));
  database.close();
});

test("short answers keep complete top evidence and a cited, contiguous secondary passage", async () => {
  const {formatGardenPassages}=await import("../src/lib/hermes/cross-garden-retrieval.ts");
  const pre="A first table measures the mass of the vessel. ".repeat(24);
  const example="The pressure increases when the vessel is heated.\n\n$$\np = n R T / V\n$$\n\nThis only holds at fixed volume with no leaks.";
  const post="An extra exercise about something else. ".repeat(33);
  const top = {pageTitle:"Lesson",gardenSlug:"lab",gardenName:"Lab",pageRelPath:"lesson.md",sectionTitle:"Notes",heading:"Page 1",
    claimTexts:[],locations:[],evidenceAnchors:[],relationshipPaths:[],content:pre+"TOP END."};
  const second = {...top, pageTitle:"Experiment",pageRelPath:"test.md",heading:"Page 2",content:pre+"\n\n"+example+"\n\n"+post};
  const result = formatGardenPassages([top,second],new Map([["pressure",1],["vessel",1]]));
  assert.ok(result.includes(top.content));
  assert.ok(result.includes(example));
  assert.match(result,/Experiment.*test[\s\S]+Page 2/);
  assert.equal((result.match(/\[…\]/g)??[]).length,2);
  assert.ok(result.length < formatGardenPassages([top,second]).length-1000);
  assert.equal(second.content,pre+"\n\n"+example+"\n\n"+post);
});

test("a change in word ending only helps when a title confirms the phrase", async t => {
  const {titlePhrases,scoreTitlePhrases} = await import("../src/lib/semantic-retrieval.ts");
  const database = createEphemeralRetrievalDatabase();
  t.after(() => database.close());
  const slug = "endings";
  const cases = [
    ["squared error", "Mean Square Error"],
    ["rotating axis", "Rotate Axis"],
    ["switched capacitor filter", "Switch Capacitor Filter"],
    ["printed queue", "Print Queue"],
  ];
  for (const [i,[q,title]] of cases.entries()) {
    page(slug, "case-"+i, title, "Use the procedure on this page.");
    page(slug, "other-"+i, "Some unrelated observations", q.replace(" ", " a number here. Another note about the "));
  }
  const material = await lazyRetrievalGarden(content, {slug,name:slug});
  const options = { database, embeddingProvider:null };
  await retrieveAcrossGardens({...options,query:"error",primary:[material],others:[]});
  for (const [query,title] of cases) {
    for (const local of [false,true]) {
      const result = await retrieveAcrossGardens({...options,query,
        primary:local?[material]:[],others:local?[]:[otherGarden(slug)],
        primaryRanking:local?"local":undefined,incidentalTerms:local?undefined:query.split(" ")});
      assert.equal(result.chunks[0]?.pageTitle,title,query+" "+local);
      assert.equal(result.chunks[0].content,"Use the procedure on this page.");
    }
  }
  const variants = titlePhrases(["printed","queue"]);
  for(const name of ["Print a report, view a queue","Queue and print","Reprint queue","Print queued commands"]) {
    assert.equal(scoreTitlePhrases(name,variants),name);
  }
  assert.deepEqual(titlePhrases(["printing"]),[]);
});

test("an incidental lookup cannot inflate one known word into a course connection", async t => {
  const { incidentalGardenTerms } = await import("../src/lib/conversations/study-focus.ts");
  const database = createEphemeralRetrievalDatabase();
  t.after(() => database.close());
  const slug = "lookout";
  page(slug, "clock", "Clock skew", "One processor is delayed by 8 ns. A driver says this is fine.");
  page(slug, "bus", "Shared bus", "A bus carries the bits and the number of bits depends on its width.");
  page(slug, "port", "Port", "A port receives an optical signal.");
  page(slug, "port2", "Optical signal", "A port is one endpoint.");
  const material = await lazyRetrievalGarden(content, {slug,name:slug});
  const options = { database, embeddingProvider:null };
  await retrieveAcrossGardens({...options,query:"clock",primary:[material],others:[]});
  const observe = query => retrieveAcrossGardens({
    ...options, query, primary:[], others:[otherGarden(slug)], incidentalTerms:incidentalGardenTerms(query),
  });
  for (const q of ["It says ns Delfin to Lerwick","Can you find the bus number?",
    "I arrive at port Saint Riva", "My driver says the roof leaks"]) {
    const result = await observe(q);
    assert.deepEqual(result.chunks,[],q);
    assert.equal(result.context,"",q);
  }
  for (const q of ["What is clock skew?", "Shared bus","What is a port?", "Optical signals"]) {
    const result = await observe(q);
    assert.equal(result.chunks.length,1,q);
  }
});

test("separate mentions in the same chapter can still admit one lesson named for the topic elsewhere", async () => {
  const database = createEphemeralRetrievalDatabase();
  page("boats","route","A boat trip","The frequency is 8 Hz. The map shows a river delta.");
  page("radios","tune","Frequency delta","Subtract the frequency of one tone from the other.");
  page("radios","noise","Frequency measurements","The frequency instrument is in the delta region.");
  const [boats,radios] = await Promise.all(["boats","radios"].map(slug => lazyRetrievalGarden(content,{slug,name:slug})));
  const options = { database, embeddingProvider:null, primaryRanking:"local", query:"frequency delta" };
  await retrieveAcrossGardens({...options,primary:[radios],others:[]});
  const result = await retrieveAcrossGardens({...options,primary:[boats],others:[otherGarden("radios")]});
  assert.equal(result.primaryCount,1);
  assert.deepEqual(result.chunks.map(c=>c.pageTitle),["A boat trip","Frequency delta"]);
  const reverse = await retrieveAcrossGardens({...options,primary:[radios],others:[otherGarden("boats")]});
  assert.ok(reverse.chunks.every(c=>c.gardenSlug==="radios"));
  database.close();
});

test("a local passage that answers the whole question survives a small result limit", async () => {
  const database = createEphemeralRetrievalDatabase();
  for (const word of ["switching", "voltage", "rate", "recovery"]) {
    page("panel", word, word + " guide", "This is a dictionary entry for " + word + ".");
  }
  page("panel", "cycle", "A control cycle", "After switching, the voltage returns to zero at a fixed recovery rate.");
  const garden = await lazyRetrievalGarden(content, {slug:"panel",name:"Panel"});
  const search = (query, maxChunks) => retrieveAcrossGardens({
    query, maxChunks, contextBudget: 5000, primary: [garden], others: [], database, primaryRanking: "local", embeddingProvider: null,
  });
  const result = await search("switching voltage recovery rate", 1);
  assert.deepEqual(result.chunks.map(c => c.pageTitle), ["A control cycle"]);
  const description = await retrieveAcrossGardens({
    query:"how does the voltage recover after switching at a fixed recovery rate", maxChunks:1,
    primary:[garden], others:[], database, primaryRanking:"descriptive", embeddingProvider:null,
  });
  assert.equal(description.chunks[0].pageTitle,"A control cycle");
  const unrelated = await search("silver copper gold nickel", 3);
  assert.equal(unrelated.chunks.length, 0);
  database.close();
});

test("an explicit initialism keeps a descriptive lookup on the named system", async t => {
  const database = createEphemeralRetrievalDatabase();
  t.after(() => database.close());
  page("signal","one","Splitting signals","This piano splits the line into two staves.");
  page("signal","two","A pair of wires","The DSL modem uses narrow carriers on the existing line.");
  page("signal","three","A pair of wires","The DSL modem uses narrow carriers on the existing line.");
  const garden = await lazyRetrievalGarden(content, {slug:"signal", name:"Signal"});
  const search = (primaryRanking,maxChunks) => retrieveAcrossGardens({
    query:"how DSL splits the line into narrow carriers", primary:[garden], others:[],
    database, embeddingProvider:null, primaryRanking, maxChunks,
  });
  assert.match((await search("descriptive",1)).context,/DSL modem/);
  const count = result => result.chunks.filter(c=>c.content.includes("DSL modem")).length;
  assert.equal(count(await search("descriptive",3)),1);
  assert.equal(count(await search(undefined,3)),2);
});

test("repeating an abbreviation cannot crowd out a passage explaining the rest of the question", async t => {
  const database = createEphemeralRetrievalDatabase();
  t.after(() => database.close());
  page("light","fixture","LED lighting","The LED lamp changes brightness in proportion to the time it is on.");
  page("light","price","Lamp prices","A replacement LED lamp costs five euros.");
  page("light","labels","Reading labels","The LED lamp has a white label.");
  page("light","switch","Brightness control","If switching is fast, the average brightness depends on how long the lamp is on per cycle.");
  const garden = await lazyRetrievalGarden(content, {slug:"light", name:"Light"});
  for (const name of ["LED", "led"]) {
    const result = await retrieveAcrossGardens({
      query:`how fast switching changes the average brightness of an ${name} lamp`, primary:[garden], others:[],
      database, embeddingProvider:null, primaryRanking:"descriptive", maxChunks:2,
    });
    assert.deepEqual(result.chunks.map(c=>c.pageTitle).sort(), ["Brightness control","LED lighting"]);
  }
});

test("a description keeps the original page shared by topic notes in an existing slot", async t => {
  const { fillMissingEmbeddings, indexRetrievalGarden } = await import("../src/lib/semantic-retrieval.ts");
  const database = createEphemeralRetrievalDatabase();
  t.after(() => database.close());
  page("freight","note","Lift","A lift can help move things.");
  page("freight","note2","Height","Height is a measurement.");
  const log = "We recorded the same reading again later even when moving at different times.";
  page("freight","hours","Hours",log);
  page("freight","account","Accounts",log + " See also the log.");
  const passage = "A gauge aboard the lift measures height above the ground.";
  page("freight","device","Gauge details",passage);
  page("freight","monitor","Monitoring",passage);
  page("freight","book","Handbook",passage);
  const garden = await lazyRetrievalGarden(content, {slug:"freight", name:"Freight"});
  await indexRetrievalGarden({ garden, database, embeddingProvider:null });
  database.prepare(`UPDATE semantic_chunks SET source_type=CASE WHEN page_title='Handbook' THEN 'pdf' ELSE 'note' END,
    source_file='Handbook.pdf', heading='Page 6' WHERE content LIKE '%gauge aboard%'`).run();
  const provider = {model:"fake-local",embed:async texts=>texts.map(s=>/gauge aboard|does the lift/i.test(s) ? [1,0] : [0,1])};
  await fillMissingEmbeddings({provider, database, budgetMs:5000});
  const lookup = maxChunks => retrieveAcrossGardens({
    query:"does the lift show the same height reading again later even when moving at different times",
    primary:[garden], others:[], database, embeddingProvider:provider, primaryRanking:"descriptive", maxChunks,
  });
  const sample = await lookup(2);
  assert.equal(sample.chunks.length,2);
  assert.ok(sample.chunks.some(c=>c.pageTitle==="Handbook" && c.heading==="Page 6"));
  const all = await lookup(8);
  assert.equal(all.chunks.filter(c=>c.content.includes("gauge aboard")).length,1);
  database.prepare("UPDATE semantic_chunks SET heading='Page 9' WHERE page_title='Monitoring'").run();
  assert.equal((await lookup(8)).chunks.filter(c=>c.content.includes("gauge aboard")).length,2);
});

test("a missing long word helps ranking without rewriting the request or inventing an exact match", async () => {
  const database = createEphemeralRetrievalDatabase();
  page("arts","ink","Ink for printing","Prepare the press for printing and test it.");
  page("arts","prints","Lithography","For printing, ink sticks only to the greasy parts of the stone.");
  const primary = [await lazyRetrievalGarden(content, {slug:"arts",name:"Arts"})];
  for (const word of ["lithogrpahy","lithogaphy","lithograpphy","lithogrsphy"]) {
    const query = "printing "+word;
    const embedded = [];
    const result = await retrieveAcrossGardens({
      query, database, primary, others:[], primaryRanking:"local", maxChunks:1,
      embeddingProvider:{model:"fake",embed:async text=>{embedded.push(...text); return [[1,0]];}},
    });
    assert.deepEqual(embedded,[query]);
    assert.equal(result.chunks[0].pageTitle,"Lithography",word);
    assert.ok(result.notInGardens.includes(word));
    assert.ok(!result.weights.has("lithography"));
    assert.ok(!result.context.includes(word));
  }
  page("arts","literal","Lithogrpahy printing","The product label is spelled this way.");
  const updated=await lazyRetrievalGarden(content, {slug:"arts",name:"Arts"});
  const literal=await retrieveAcrossGardens({query:"lithogrpahy printing",database,primary:[updated],others:[],
    primaryRanking:"local",maxChunks:1,embeddingProvider:null});
  assert.equal(literal.chunks[0].pageTitle,"Lithogrpahy printing");
  database.close();
});

test("ambiguous spellings, quoted phrases, formulas and short words stay literal", async () => {
  const { passageSpelling }=await import("../src/lib/semantic-spelling.ts");
  const hint = (q,passages=["Conversation"])=>passageSpelling(q,["converstion"],passages);
  assert.equal(hint("how does converstion work?"),"conversation");
  assert.equal(hint("converstion",["Conversation","Conversion"]),undefined);
  for(const q of ['"converstion"', "CONVERSTION","converstion(x) = y", "id_converstion", "converstion2"]) {
    assert.equal(hint(q),undefined,q);
  }
  assert.equal(passageSpelling("frame",["frame"],["flame"]),undefined);
  assert.equal(passageSpelling("eigenvaleu",["eigenvaleu"],["eigenvalues","Eigenvalue"]),"eigenvalue");
});

test("a local title can resolve a joined spelling or an abbreviation with two anchors", async () => {
  const database = createEphemeralRetrievalDatabase();
  page("controls","pair","Matched differential pair","Two identical devices share a common current.");
  page("controls","other","Diff settings","An unrelated text tool computes file differences.");
  page("controls","filter","Highpass filter","A circuit attenuates low frequencies.");
  page("controls","false","Difficult start","The machine refuses to turn on.");
  const garden = await lazyRetrievalGarden(content, {slug:"controls",name:"Controls"});
  const search = query => retrieveAcrossGardens({
    query, maxChunks:1, primary:[garden], others:[], database, primaryRanking:"local", embeddingProvider:null,
  });
  const pair = await search("matched diff pair");
  assert.equal(pair.chunks[0].pageTitle,"Matched differential pair");
  assert.match(pair.context,/Matched differential pair/);
  assert.doesNotMatch(pair.context,/pair diff\b/);
  assert.equal((await search("high pass filter")).chunks[0].pageTitle,"Highpass filter");
  assert.equal((await search("diff")).chunks[0].pageTitle,"Diff settings");
  assert.equal((await search("dif")).chunks.length,0);
  database.close();
});

test("a conversion question keeps the actual letters and promotes equations over alphabetic labels", async t => {
  const database = createEphemeralRetrievalDatabase();
  t.after(() => database.close());
  page("sensors","list","Parts Q and R","Compare panel Q with panel R.");
  page("sensors","power","Separate equations","Q = 4, R = 2. Net power P = Q R.");
  page("sensors","inverse","Reverse calibration","R = Q/k");
  page("sensors","lower","Lower case q and r","q = r");
  page("sensors","read","Sensor calibration",String.raw`The dial gives the signal. $\mathbf{Q} = k \mathbf{R}$.`);
  const garden = await lazyRetrievalGarden(content, {slug:"sensors", name:"Sensors"});
  for (const query of ["How do I get Q once I know R?", "Express Q in terms of R.", "Find R from Q"]) {
    const result = await retrieveAcrossGardens({
      query, primary:[garden], others:[], database, embeddingProvider:null,
      maxChunks:1, primaryRanking:"local",
    });
    assert.equal(result.chunks[0].pageTitle,query.startsWith("Find R") ? "Reverse calibration" : "Sensor calibration",query);
    assert.deepEqual(result.notInGardens,[]);
    assert.deepEqual([...result.weights.keys()].sort(),["q","r"]);
  }
});

test("asking about the slides uses an existing slot for a page with evidence in its text", async t => {
  const database = createEphemeralRetrievalDatabase();
  t.after(() => database.close());
  page("dynamics","model","Reservoir height","Reservoir height changes with total flow.");
  page("dynamics","summary","Reservoir height chart","A reservoir height chart traces storage over time.");
  page("dynamics","deck","Lecture 04","Total flow determines the reservoir height.");
  page("dynamics","other","Lecture 07","Wind speeds on the coast. ![Figure](reservoir-height.png)");
  const garden = await lazyRetrievalGarden(content, {slug:"dynamics", name:"Dynamics"});
  const search = (preferSlide, maxChunks = 1) => retrieveAcrossGardens({
    query:"reservoir height", primary:[garden], others:[], database, embeddingProvider:null,
    maxChunks, contextBudget: 2000, primaryRanking:"local", preferSlide,
  });
  await search(false);
  database.prepare(`UPDATE semantic_chunks SET source_type='pdf',
    source_file=page_title||'.pdf', heading='Page 12' WHERE page_title LIKE 'Lecture %'`).run();
  assert.equal((await search(false)).chunks[0].pageTitle,"Reservoir height");
  const one = await search(true);
  assert.equal(one.chunks.length,1);
  assert.equal(one.chunks[0].pageTitle,"Lecture 04");
  assert.equal(one.chunks[0].heading,"Page 12");
  assert.equal((await search(true,2)).chunks.length,2);
  // Neither a lecture title nor a filename in an image reference is evidence.
  database.prepare("UPDATE semantic_chunks SET heading='Outline' WHERE page_title='Lecture 04'").run();
  assert.equal((await search(true)).chunks[0].pageTitle,"Reservoir height");
});

test("the open Garden is searched in full, another Garden only for passages naming the question", async () => {
  const database = createEphemeralRetrievalDatabase();
  const [math, ml] = await gardens();
  // First turn: ml has never been indexed, so it is refreshed off the turn and absent from it.
  const first = await retrieveAcrossGardens({ query: "What's the definition of a hyperplane", primary: [math], others: [otherGarden("ml")], database });
  assert.equal(first.chunks[0].pageTitle, "Hyperplanes", "the rare word outranks the common one");
  assert.ok(first.chunks.every((chunk) => chunk.gardenSlug === "math"));
  for (let wait = 0; wait < 100 && indexedFingerprint(database, "ml") !== ml.fingerprint; wait += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(indexedFingerprint(database, "ml"), ml.fingerprint, "the background refresh recorded the Garden");

  const second = await retrieveAcrossGardens({ query: "What's the definition of a hyperplane", primary: [math], others: [otherGarden("ml")], database });
  const other = second.chunks.slice(second.primaryCount).map((chunk) => chunk.pageTitle);
  assert.deepEqual(other, ["Perceptron"], "names the hyperplane; the epoch page shares only 'definition'");
  assert.ok(second.focused.some((chunk) => chunk.pageTitle === "Hyperplanes"));
  assert.ok(!second.focused.some((chunk) => chunk.pageTitle === "Definition of a field"));
  assert.deepEqual(second.notRetrieved, []);
  assert.deepEqual(second.weights, queryTermWeights("What's the definition of a hyperplane", ["math", "ml"], database));
  assert.deepEqual(second.activeWeights, queryTermWeights("What's the definition of a hyperplane", ["math"], database));
  assert.match(second.context, /\[Perceptron\]\(\/garden\/ml\?note=notes%2Fperceptron\)/);
  assert.doesNotMatch(second.context, /Training loops|Relationship paths:|Primary concepts:/);

  const absent = await retrieveAcrossGardens({ query: "what is an eigenvalue", primary: [math], others: [otherGarden("ml")], database });
  assert.deepEqual(absent.notInGardens, ["eigenvalue"]);
});

test("a slow background refresh is queued once across repeated chat turns", async t => {
  const database = createEphemeralRetrievalDatabase();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const other = { slug: "slow-index", name: "Slow index", rootPath: content };
  let reads = 0;
  const request = () => retrieveAcrossGardens({ database, query: "term", primary: [], embeddingProvider: null,
    others: [{ ...other, async resolve() { reads++; started.resolve(); await release.promise; return other; } }] });
  t.after(() => { release.resolve(); database.close(); });
  await request();
  await started.promise;
  const later = Date.now() + 120_000;
  t.mock.method(Date, "now", () => later);
  await request();
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
});

test("an unchanged Garden is not re-read; a changed one is", async () => {
  const database = createEphemeralRetrievalDatabase();
  let reads = 0;
  const counted = async () => {
    const garden = await lazyRetrievalGarden(content, { slug: "math", name: "math" });
    return { ...garden, loadNodes: () => { reads += 1; return garden.loadNodes(); } };
  };
  await retrieveAcrossGardens({ query: "hyperplane", primary: [await counted()], others: [], database });
  await retrieveAcrossGardens({ query: "hyperplane", primary: [await counted()], others: [], database });
  assert.equal(reads, 1);
  page("math", "affine", "Affine sets", "An affine set is a translated subspace, like a hyperplane.");
  const changed = await retrieveAcrossGardens({ query: "affine set", primary: [await counted()], others: [], database });
  assert.equal(reads, 2);
  assert.equal(changed.chunks[0].pageTitle, "Affine sets");
});

test("map links add the linked page's passage closest to the question, typed links first", async () => {
  const database = createEphemeralRetrievalDatabase();
  const [math] = await gardens();
  await retrieveAcrossGardens({ query: "hyperplane", primary: [math], others: [], database });
  const linked = graphEvidence({
    query: "definition of a hyperplane",
    database,
    exclude: new Set(["math\0notes/hyperplanes.md"]),
    links: [
      { gardenSlug: "math", relPath: "notes/fields.md", weight: 0.9, reads: "Hyperplanes and Fields are related.", typed: false },
      { gardenSlug: "math", relPath: "notes/normals.md", weight: 0.5, reads: "Hyperplanes depends on Normal vectors.", typed: true },
      { gardenSlug: "math", relPath: "notes/hyperplanes.md", weight: 1, reads: "self", typed: true },
    ],
    limit: 1,
  });
  assert.deepEqual(linked.map((chunk) => [chunk.pageTitle, chunk.relationshipPaths[0]]),
    [["Normal vectors", "Hyperplanes depends on Normal vectors."]]);
  assert.deepEqual(graphEvidence({
    query: "hyperplane", database, exclude: new Set(),
    links: [{ gardenSlug: "math", relPath: "notes/fields.md", weight: 0.9, reads: "related", typed: false }],
  }), [], "a generic similarity alone does not justify injecting a whole unrelated passage");
});

test("an earlier question like this one brings the page its answer cited", async () => {
  const database = createEphemeralRetrievalDatabase();
  const [math] = await gardens();
  await retrieveAcrossGardens({ query: "hyperplane", primary: [math], others: [], database });
  const edge = (chat, target, text) => ({ source: `chat:${chat}`, target, explanation: { state: "ready", text } });
  const topology = {
    nodes: [{ id: "n1", kind: "page", relPath: "notes/normals.md" }, { id: "n2", kind: "page", relPath: "notes/fields.md" }],
    edges: [
      edge(1, "n1", 'You asked "how do I find the hyperplane through three points" and the answer cited Normal vectors.'),
      edge(2, "n2", 'You asked "give me the definition of a field" and the answer cited Definition of a field.'),
      { source: "n1", target: "n2", explanation: { state: "ready", text: "a hyperplane map edge, not a chat" } },
    ],
  };
  const links = pastQuestionLinks({ query: "What's the definition of a hyperplane", gardenSlug: "math", topology, database });
  assert.deepEqual(links.map((link) => [link.relPath, link.typed]), [["notes/normals.md", true]]);
  assert.doesNotMatch(links[0].reads, /through three points/, "the question was used for ranking only");
});

test("another Garden's passage also earns a place by meaning, and only by a close one", async () => {
  const { fillMissingEmbeddings, indexRetrievalGarden, storedVector } = await import("../src/lib/semantic-retrieval.ts");
  page("signals", "fourier", "Fourier series", "A periodic signal is a sum of sinusoids.");
  page("circuits", "rolloff", "Single-pole roll-off", "Above the pole the response decreases twenty decibels per decade.");
  page("circuits", "mirror", "Current mirrors", "Matched transistors copy a reference current.");
  const database = createEphemeralRetrievalDatabase();
  const [signals, circuits] = await Promise.all(["signals", "circuits"].map((slug) => lazyRetrievalGarden(content, { slug, name: slug })));
  await indexRetrievalGarden({ garden: circuits, database, embeddingProvider: null });
  // A stand-in model: the roll-off passage and the question share a direction.
  const provider = {
    model: "fake-local",
    embed: async (texts) => texts.map((text) => (/decibels|weaken/u.test(text) ? [1, 0.1] : [0.1, 1])),
  };
  const filled = await fillMissingEmbeddings({ provider, budgetMs: 5_000, database });
  assert.ok(filled.embedded >= 2);
  assert.equal(filled.remaining, 0);
  const question = "why does the output weaken past the corner";
  const others = [otherGarden("circuits")];

  const keywordOnly = await retrieveAcrossGardens({ query: question, primary: [signals], others, database, embeddingProvider: null });
  assert.deepEqual(keywordOnly.chunks.slice(keywordOnly.primaryCount), [], "no shared word, so keyword search adds nothing");

  let calls = 0;
  const byMeaning = await retrieveAcrossGardens({ query: question, primary: [signals], others, database,
    embeddingProvider: { model: provider.model, embed(texts) { calls++; return provider.embed(texts); } } });
  assert.deepEqual(byMeaning.chunks.slice(byMeaning.primaryCount).map((chunk) => chunk.pageTitle), ["Single-pole roll-off"],
    "the close passage is added; the unrelated one (cosine 0.2) is not");
  const added = byMeaning.chunks[byMeaning.primaryCount];
  assert.equal(calls, 1, "both scopes share one query embedding");
  assert.equal(byMeaning.semanticUsed, true);
  assert.ok(byMeaning.focused.includes(added), "a clear semantic match also opens its topology");
  assert.ok(storedVector(added.contentHash, "fake-local", database) instanceof Float32Array, "vectors are stored as raw float32");
});

test("old JSON vectors stay readable and are rewritten as float32 in the background", async () => {
  const { decodeVector, ensureSemanticRetrievalSchema, fillMissingEmbeddings, storedVector } = await import("../src/lib/semantic-retrieval.ts");
  const database = createEphemeralRetrievalDatabase();
  // The table as written before vectors had a float32 column.
  database.exec("CREATE TABLE semantic_embedding_cache (content_hash TEXT NOT NULL, model TEXT NOT NULL, vector_json TEXT NOT NULL, dimensions INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(content_hash, model))");
  database.prepare("INSERT INTO semantic_embedding_cache (content_hash, model, vector_json, dimensions, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("legacy", "fake-local", JSON.stringify([0.25, -0.5, 1]), 3, new Date().toISOString());
  ensureSemanticRetrievalSchema(database);
  assert.deepEqual([...storedVector("legacy", "fake-local", database)], [0.25, -0.5, 1]);
  database.prepare("INSERT INTO semantic_embedding_cache(content_hash,model,vector_json,dimensions,created_at) VALUES('corrupt','fake-local','{',3,'')").run();
  assert.equal(storedVector("corrupt", "fake-local", database), null);
  const result = await fillMissingEmbeddings({ provider: { model: "fake-local", embed: async () => [] }, budgetMs: 1_000, database });
  assert.equal(result.converted, 1);
  assert.equal(database.prepare("SELECT 1 FROM semantic_embedding_cache WHERE content_hash='corrupt'").get(), undefined);
  const row = database.prepare("SELECT vector_json, vector_blob FROM semantic_embedding_cache WHERE content_hash = 'legacy'").get();
  assert.equal(row.vector_json, "");
  assert.equal(row.vector_blob.byteLength, 12, "three float32 values");
  assert.deepEqual([...decodeVector(row)], [0.25, -0.5, 1]);
});
