// Runs real chat turns through the companion pipeline exactly as the app does:
// the turn is reserved (beginInteractiveAnswer fires from the reservation), the
// answer is saved (scheduleInteractiveAnswer fires from the save), and the
// companion is whatever ends up attached to the saved message. The model is the
// live gateway and the Gardens are the real ones; only the database is a
// throwaway copy-free one, so nothing of the user's is written.
//
//   node --experimental-strip-types scripts/generative-ui/live-turns.mjs --base-url http://127.0.0.1:<port>/v1 \
//        --content <Garden content dir> [--out qa/generative-ui]
//
// It is the check that the pieces the usefulness eval measures one by one also
// work wired together: routing before and after the answer, the one-view-per-
// thread rule across turns of one conversation, Garden scope from the chat's
// own Garden, and the status the chat polls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : fallback);
const baseUrl = flag("--base-url");
const contentPath = flag("--content", process.env.QUARTZ_CONTENT_PATH ?? "");
if (!baseUrl) {
  console.error("Usage: live-turns.mjs --base-url <ChatMock /v1 URL> [--content <Garden content dir>] [--out dir]");
  process.exit(2);
}
const outDir = path.resolve(flag("--out", path.join(here, "..", "..", "..", "qa", "generative-ui")));
fs.mkdirSync(outDir, { recursive: true });

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bb-live-turns-"));
process.env.BREADBOARD_INTERACTIVE_ANSWERS = "1";
process.env.OPENAI_LOCAL_BASE_URL = baseUrl;
if (contentPath) process.env.QUARTZ_CONTENT_PATH = contentPath;
register(pathToFileURL(path.join(here, "..", "learn-worker-import-hook.mjs")));
const lib = (file) => pathToFileURL(path.join(here, "..", "..", "src", "lib", file)).href;
const { default: db } = await import(lib("db.ts"));
const store = await import(lib("conversations/store.ts"));
const answers = await import(lib("generative-ui/interactive-answers.ts"));

const stamp = Date.now();
const userId = Number(db.prepare("INSERT INTO users (username, email, password_hash) VALUES (?, ?, 'x')").run(`live-${stamp}`, `live-${stamp}@example.invalid`).lastInsertRowid);
const gardenId = (slug) => (contentPath && fs.existsSync(path.join(contentPath, slug))
  ? Number(db.prepare("INSERT INTO clusters (user_id, name, slug) VALUES (?, ?, ?)").run(userId, slug, slug).lastInsertRowid)
  : null);

const until = async (check, ms) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

/** One conversation, its turns in order. `garden` makes it a Garden chat in that Garden. */
const THREADS = [
  {
    name: "perceptron study thread (the kind that got a view under every turn)",
    turns: [
      { want: ["view"], question: "what is the curse of dimensionality? i dont get it, show me",
        answer: "The curse of dimensionality is that space grows much faster than your data as you add features.\n\nSplit each feature into 10 bins. With 1 feature, 100 samples cover 10 bins well: 10 samples per bin. With 2 features there are 100 squares, so 1 sample per square. With 3 features there are 1,000 cubes, and at least 900 of them are empty.\n\nSo a neighbourhood that holds a fixed share of the data has to stretch across most of each feature's range, and \"nearby\" stops meaning similar." },
      { want: ["none"], question: "how", answer: "Each feature you add multiplies the number of bins by 10, while the number of samples stays at 100. One feature: 10 bins. Two: 10 × 10 = 100. Three: 10 × 10 × 10 = 1,000. The samples cannot multiply with them, so the share of bins that hold anything falls by a factor of ten each time." },
      { want: ["none"], question: "so am i right that more data fixes it", answer: "Partly. More data does fill the space, but the amount you need grows exponentially: to keep 10 samples per bin you need 100 samples for one feature, 1,000 for two and 10,000 for three. In practice you run out of data long before you run out of features, so the usual fixes are fewer features, or a model that assumes structure." },
      { want: ["none"], question: "write me a short paragraph about this for my notes", answer: "Curse of dimensionality: as the number of features grows, the volume of the feature space grows exponentially while the data stays the same size, so the data becomes sparse. Distances between points become similar, neighbourhoods must cover most of each feature's range to contain any data, and methods that rely on nearby examples, such as k-nearest neighbours, stop working unless the amount of data grows exponentially too." },
    ],
  },
  {
    name: "travel question",
    turns: [
      { want: ["photos"], question: "What should I see in Budapest in one day?",
        answer: "With one day, stay on the river. Start at Fisherman's Bastion on Castle Hill for the view over the Danube, then walk down to the Széchenyi Chain Bridge and cross to Pest.\n\nSee the Hungarian Parliament Building from the outside, then take tram 2 along the embankment. Spend the late afternoon at the Széchenyi Thermal Bath, and end the day on Gellért Hill for the city lights." },
      { want: ["none"], question: "and how do i get from the airport to the centre", answer: "Take the 100E Airport Express bus. It leaves from outside Terminal 2 every 10 to 20 minutes, takes about 40 minutes and stops at Kálvin tér and Deák Ferenc tér in the centre. It needs its own ticket, which you can buy at the stop's machine or in the BudapestGO app; ordinary single tickets are not valid on it." },
    ],
  },
  {
    name: "Garden chat in the telecom Garden", garden: "telecom-1",
    turns: [
      { want: ["photos"], question: "What do the decision regions of QPSK look like in the signal space?",
        answer: "QPSK has four constellation points, one in each quadrant of the signal space. With equally likely symbols the decision boundary between any two points is the perpendicular bisector of the line joining them, so the two axes are the decision boundaries and each decision region is one quadrant.\n\nA symbol error happens when noise pushes the received point across an axis into a neighbouring quadrant." },
      { want: ["none"], question: "What is the decision boundary of a perceptron, and how do the weights set where it is?",
        answer: "The decision boundary of a perceptron is the set of inputs where its score is exactly zero: w1 x1 + w2 x2 + b = 0. In two dimensions that is a straight line. The weights (w1, w2) set its direction, because the line is perpendicular to the weight vector, and the bias b shifts it away from the origin by b divided by the length of the weight vector.\n\nPoints on the side the weight vector points to get a positive score and are classified as 1; the others as 0." },
    ],
  },
];

const rows = [];
for (const thread of THREADS) {
  const garden = thread.garden ? gardenId(thread.garden) : null;
  if (thread.garden && !garden) {
    console.log(`\n${thread.name}: skipped (no --content, or the Garden is not there)`);
    continue;
  }
  const surface = garden ? "garden_chat" : "dashboard_terminal";
  const conversation = store.createConversation({ userId, surface, title: "Live QA", ...(garden ? { defaultGardenId: garden } : {}) });
  if (garden) db.prepare("UPDATE conversations SET default_garden_id = ? WHERE id = ?").run(garden, conversation.id);
  console.log(`\n${thread.name}`);
  for (const turn of thread.turns) {
    const clientMessageId = `live-${Math.random().toString(36).slice(2)}`;
    const started = Date.now();
    const reserved = store.reserveConversationTurn({ conversation, clientMessageId, surface, content: turn.question });
    // What the app does at reservation; some surfaces call it from the store, so it is safe to call again.
    answers.beginInteractiveAnswer({ conversationId: conversation.id, clientMessageId });
    // The agent takes a while to answer; the companion's routing runs meanwhile.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    store.completeAssistantMessage({ conversationId: conversation.id, clientMessageId, content: turn.answer, metadata: { toolCalls: [] } });
    answers.scheduleInteractiveAnswer({ conversationId: conversation.id, clientMessageId });
    const settled = await until(() => {
      const progress = answers.interactiveProgress(conversation.id, clientMessageId);
      return progress && ["ready", "none", "failed"].includes(progress.status) ? progress : null;
    }, 5 * 60_000);
    const metadata = JSON.parse(db.prepare("SELECT metadata FROM conversation_message_reads WHERE id = ?").get(reserved.assistantMessage.id).metadata ?? "{}");
    const resource = (metadata.uiResources ?? []).find((item) => item.kind === "openui-answer");
    const got = !settled ? "timeout" : settled.status === "ready" ? settled.kind : "none";
    const ok = turn.want.includes(got) && (got === "none") === !resource;
    rows.push({
      thread: thread.name, question: turn.question, want: turn.want, got, ok,
      reason: settled?.reason ?? null, usefulness: settled?.usefulness ?? null,
      stored: metadata.interactiveAnswer ?? null, seconds: Math.round((Date.now() - started) / 1000),
      placeAfter: resource?.data?.placeAfter ?? null, program: resource?.data?.program ?? null,
    });
    console.log(`  ${ok ? "✓" : "✗"} "${turn.question.slice(0, 60)}" → ${got}${settled?.reason ? ` (${settled.reason})` : ""}${settled?.usefulness ? ` · ${settled.usefulness}` : ""} · ${rows.at(-1).seconds}s`);
  }
}

fs.writeFileSync(path.join(outDir, "live-turns.json"), JSON.stringify({ rows }, null, 1));
// The same shape render-views.mjs reads, so the attached companions can be looked at.
fs.writeFileSync(path.join(outDir, "live-turns-results.json"), JSON.stringify({
  rows: rows.filter((row) => row.program).map((row, index) => ({ id: `live-${index + 1}-${row.got}`, question: row.question, build: { outcome: "shown", program: row.program } })),
}, null, 1));
const failed = rows.filter((row) => !row.ok);
console.log(`\n${rows.length - failed.length} of ${rows.length} turns ended as they should.`);
process.exit(failed.length ? 1 : 0);
