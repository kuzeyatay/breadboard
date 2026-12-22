import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

test("garden_grep finds every line with the term, in authorized Gardens only", async (t) => {
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    const candidate = specifier.startsWith("@/")
      ? new URL(`../src/${specifier.slice(2)}${path.extname(specifier) ? "" : ".ts"}`, import.meta.url)
      : /^\.{1,2}\//.test(specifier) && !path.extname(specifier) && context.parentURL?.startsWith("file:")
        ? new URL(`${specifier}.ts`, context.parentURL) : null;
    if (candidate && fs.existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
    return nextResolve(specifier, context);
  } });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-grep-"));
  process.env.BREADBOARD_DATA_DIR = root;
  process.env.QUARTZ_CONTENT_PATH = path.join(root, "content");
  const { default: db } = await import("../src/lib/db.ts");
  const { executeGardenTool } = await import("../src/lib/hermes/garden-tools.ts");
  const { issueCapabilityToken } = await import("../src/lib/hermes/capability-token.ts");
  t.after(() => { hooks.deregister(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const userId = Number(db.prepare("INSERT INTO users (username,email,password_hash) VALUES ('g','g@example.test','x')").run().lastInsertRowid);
  const otherId = Number(db.prepare("INSERT INTO users (username,email,password_hash) VALUES ('o','o@example.test','x')").run().lastInsertRowid);
  const ids = {};
  for (const [slug, owner] of [["math", userId], ["ml", userId], ["private", otherId]]) {
    ids[slug] = Number(db.prepare("INSERT INTO clusters (user_id,name,slug) VALUES (?,?,?)").run(owner, `Garden ${slug}`, slug).lastInsertRowid);
    fs.mkdirSync(path.join(root, "content", slug, "sources"), { recursive: true });
  }
  // The definition sits on page 31 of a source; the frontmatter mentions the
  // term too, and must not count, since it lists topics rather than content.
  fs.writeFileSync(path.join(root, "content", "math", "sources", "math-1.md"), [
    "---", 'title: "Math 1.pdf"', 'topics: ["hyperplanes-and-linear-functionals"]', "---",
    "## Page 30", "The dot product of two vectors.",
    "## Page 31", "A Hyperplane is defined implicitly as the set of points with n . x = d.",
    "Definition of a field: a set with two operations.",
  ].join("\n"));
  fs.writeFileSync(path.join(root, "content", "ml", "sources", "perceptron.md"), "# Perceptron\nThe decision boundary is a hyperplane w . x + b = 0.\n");
  fs.writeFileSync(path.join(root, "content", "private", "sources", "x.md"), "# Secret\nhyperplane in someone else's notes\n");

  const token = issueCapabilityToken({
    userId, surface: "garden_chat", hermesSessionId: "grep", gardenId: "math", activeGardenId: ids.math,
    allowedGardenIds: [ids.math, ids.ml], allowedTools: ["garden_grep"],
  });
  const grep = (args, signal) => executeGardenTool({ rawToken: token, tool: "garden_grep", args, signal });

  // Both entry points must release the worker when the chat cancels a search.
  for (const scope of ["active", "all"]) {
    const controller = new AbortController();
    const cancelled = grep({ pattern: "hyperplane", scope }, controller.signal);
    controller.abort(new Error("Chat cancelled the search"));
    const result = await cancelled;
    assert.equal(result.ok, false);
    assert.match(result.error, /Chat cancelled the search/);
  }

  const active = await grep({ pattern: "hyperplane" });
  assert.equal(active.ok, true);
  assert.deepEqual(active.data.matches.map((match) => [match.relPath, match.line, match.under]),
    [["sources/math-1.md", 8, "Page 31"]], "case-insensitive, frontmatter skipped, page heading carried");

  const everywhere = await grep({ pattern: "hyperplane", scope: "all" });
  assert.deepEqual(everywhere.data.matches.map((match) => match.gardenId).sort(), ["math", "ml"], "never the unauthorized Garden");

  const regex = await grep({ pattern: "hyperplanes?|decision boundary", regex: true, scope: "all" });
  assert.equal(regex.data.totalMatches, 2);
  // Literal by default: regex syntax in a phrase is just characters.
  assert.equal((await grep({ pattern: "n . x" })).data.totalMatches, 1);
  assert.equal((await grep({ pattern: "w . x", scope: "all" })).data.totalMatches, 1);
  assert.equal((await grep({ pattern: "eigenvalue" })).data.totalMatches, 0);
  assert.equal((await grep({ pattern: "(", regex: true })).ok, false);
  assert.equal((await grep({ pattern: " " })).ok, false);

  const folder = path.join(root, "content", "math", "sources");
  fs.writeFileSync(path.join(folder, "boundary.md"), "x".repeat(65_535) + "\r\n" +
    "# A section\r\n" + "𝑉 measured boundary\r\n".repeat(10));
  const boundary = (await grep({ pattern: "𝑉 measured boundary" })).data;
  assert.equal(boundary.totalMatches, 10);
  assert.deepEqual(boundary.matches.map(m => m.line), [3, 4, 5, 6, 7, 8]);
  assert.equal(boundary.matches[0].under, "A section");
  assert.equal(boundary.moreInFiles[0].matches, 10);
  fs.writeFileSync(path.join(folder, "open-header.md"), "---\r\n# An ordinary rule\r\nStill searchable.\n");
  const malformed = (await grep({ pattern: "Still searchable" })).data.matches[0];
  assert.equal(malformed.line, 3);
  assert.equal(malformed.under, "An ordinary rule");

  // More than two batches. Make the first page slower than its neighbours.
  // Neither completion order nor the display limit may change totalMatches.
  const many = path.join(folder, "ordered");
  fs.mkdirSync(many);
  const name = i => "volume-" + String(i).padStart(3, "0") + ".md";
  for (let i=0; i<75; i++) {
    const body = [
      "---", 'title: "Record ' + i + '"', "other: count_me", "---",
      "## Part " + i,
      (i === 0 ? "x".repeat(262_144) : "") + "count_me",
      ...Array(i % 3 === 0 ? 8 : 0).fill("count_me"),
    ].join(i % 2 ? "\n" : "\r\n");
    fs.writeFileSync(path.join(many, name(i)), body);
  }
  const result = await grep({pattern:"count_me"});
  const expected = Array.from({length:75},(_,i)=>i);
  assert.equal(result.data.totalMatches, 75+25*8);
  assert.equal(result.data.shown,60);
  assert.deepEqual(result.data.matches.map(m=>[m.title,m.line,m.under]),expected.flatMap(i=>
    Array.from({length:i%3===0 ? 6 : 1},(_,k)=>["Record "+i,6+k,"Part "+i])
  ).slice(0,60));
  assert.deepEqual(result.data.moreInFiles,expected.filter(i=>i%3===0).slice(0,20)
    .map(i=>({gardenId:"math",relPath:"sources/ordered/"+name(i),matches:9})));
  assert.ok(result.data.matches[0].text.startsWith("…"));

  // Each possible split of a four-byte character, plus a malformed tail.
  for (let n=1;n<4;n++) {
    fs.writeFileSync(path.join(many, "symbol-"+n+".md"),
      Buffer.concat([Buffer.from("z".repeat(65536-n)+"𝑉 across\r\nKeep me "),Buffer.of(0xe2,0x82)]));
  }
  const split = await grep({pattern:"𝑉 across$" ,regex:true});
  assert.equal(split.data.totalMatches,3);
  assert.ok(split.data.matches.every(m=>m.line===1 && m.text.endsWith("𝑉 across")));
  const tail = await grep({pattern:"Keep me �"});
  assert.equal(tail.data.totalMatches,3);
  assert.ok(tail.data.matches.every(m=>m.line===2));
  // Follow-up requests see changes even when byte length stays the same.
  fs.writeFileSync(path.join(many,"current.md"),"# Draft\nsame length A");
  assert.equal((await grep({pattern:"same length A"})).data.totalMatches,1);
  fs.writeFileSync(path.join(many,"current.md"),"# Draft\nsame length B");
  assert.equal((await grep({pattern:"same length A"})).data.totalMatches,0);
  assert.equal((await grep({pattern:"same length B"})).data.totalMatches,1);
});
