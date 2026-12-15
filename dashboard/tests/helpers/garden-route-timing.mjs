import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

// Use the route test's disposable schema, not a second approximation of
// the SQL. Include Request construction, response serialization and parsing.
// Do not emit identifiers, transcripts, headers or URLs.
export async function timeGardenReads(route, db, url, output) {
  const ordinary = () => route.GET(new Request(url));
  const prepare = () => route.GET(new Request(url + "&prepareTranscript=1"));
  const body = async read => {
    const response = await read();
    assert.equal(response.status, 200);
    return response.json();
  };
  const measure = async (control, candidate, expected) => {
    const samples = [];
    for (let pair = 0; pair <= 20; pair++) {
      const row = {};
      for (const read of pair % 2 ? [control, candidate] : [candidate, control]) {
        const start = performance.now();
        const value = await read();
        const elapsed = performance.now() - start;
        assert.deepEqual(value, expected);
        row[read === control ? "control" : "candidate"] = Number(elapsed.toFixed(3));
      }
      if (pair) samples.push(row);
    }
    const stats = key => {
      const sorted = samples.map(s => s[key]).sort((a,b) => a - b);
      return { median: Number(((sorted[9] + sorted[10]) / 2).toFixed(3)), p95: sorted[18], max: sorted[19] };
    };
    return { control: stats("control"), candidate: stats("candidate"), samples };
  };
  const expected = await body(ordinary);
  assert.equal(expected.sessions[0].messages.length, 256);
  const supported = await measure(() => body(ordinary), () => body(prepare), expected);

  // Simulate a selection that reaches the server before speculation has
  // finished. Charge the full cost of declining and then opening normally.
  db.exec("SAVEPOINT slow_selection");
  let fallback;
  try {
    db.prepare("UPDATE chat_messages SET tool_calls = ? WHERE session_id = 4 AND order_index = 255")
      .run(JSON.stringify({ customMetadata: true }));
    const previous = await body(ordinary);
    fallback = await measure(() => body(ordinary), async () => {
      assert.deepEqual((await body(prepare)).sessions, []);
      return body(ordinary);
    }, previous);
  } finally { db.exec("ROLLBACK TO slow_selection; RELEASE slow_selection"); }
  writeFileSync(output, JSON.stringify({ units: "ms", rows: 256, supported, fallback }, null, 2) + "\n", { flag: "wx" });
}
