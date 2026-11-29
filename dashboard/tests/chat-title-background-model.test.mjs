import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-title-model-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;
const { generateAndApplyConversationTitle } = await import("../src/lib/conversations/title-service.ts");
const { selectedModelForUser } = await import("../src/lib/selected-model.ts");
const { default: db } = await import("../src/lib/db.ts");
after(() => { db.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

const conversation = { id: 999_001, user_id: 1, title: "New chat", temporary: 0 };
const reply = title => new Response(JSON.stringify({ choices: [{ message: { content: title } }] }), { status: 200 });

test("a chat title is written by the background model, not the chat's model", async () => {
  const models = [];
  await generateAndApplyConversationTitle({
    conversation, firstPrompt: "How do I size a pneumatic cylinder?", model: "cliproxy/claude-opus-5-5",
    fetcher: async (_url, init) => { models.push(JSON.parse(init.body).model); return reply("Sizing a pneumatic cylinder"); },
  });
  assert.deepEqual(models, [selectedModelForUser(1)]);
  assert.notEqual(models[0], "cliproxy/claude-opus-5-5");
});

test("when the background model cannot answer, the chat's model names the chat", async () => {
  const models = [];
  await generateAndApplyConversationTitle({
    conversation, firstPrompt: "How do I size a pneumatic cylinder?", model: "cliproxy/claude-opus-5-5",
    fetcher: async (_url, init) => {
      const model = JSON.parse(init.body).model;
      models.push(model);
      return model === "cliproxy/claude-opus-5-5" ? reply("Sizing a pneumatic cylinder") : new Response("no", { status: 503 });
    },
  });
  assert.deepEqual(models, [selectedModelForUser(1), "cliproxy/claude-opus-5-5"]);
});
