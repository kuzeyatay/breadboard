import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openOfficeSession, officeSession, officeInvoke, subscribeOfficeSession, closeOfficeSession } from "../src/lib/office/editor-sessions.ts";
import { officeEditorApp } from "../src/lib/office/types.ts";

test("a disconnected Office host ends its stream and settles outstanding calls while the dashboard stays up", { timeout: 12_000 }, async t => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-office-host-test-"));
  const previous = process.env.BREADBOARD_GENOFFICE_HOST_DIR;
  process.env.BREADBOARD_GENOFFICE_HOST_DIR = hostDir;
  t.after(() => {
    if (previous === undefined) delete process.env.BREADBOARD_GENOFFICE_HOST_DIR;
    else process.env.BREADBOARD_GENOFFICE_HOST_DIR = previous;
    fs.rmSync(hostDir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(hostDir, officeEditorApp("document.xlsx") + ".cjs"), `
    process.on("message", message => {
      if (message.type === "open") process.send({ type: "ready" });
      if (message.type === "invoke") process.disconnect();
    });
    process.send({ type: "booted" });
  `);
  const { id } = await openOfficeSession({
    userId: 7, theme: "light", ai: { baseUrl: "", model: "" },
    target: { name: "document.xlsx", read: () => Buffer.from("sample"), current: () => "sample", save: assert.fail },
  });
  t.after(() => closeOfficeSession(id));
  const session = officeSession(id, 7);
  const records = [];
  subscribeOfficeSession(session, record => records.push(record));
  await Promise.all([1, 2].map(() => assert.rejects(officeInvoke(session, "test", []), /closed|ended|IPC|pipe/i)));
  assert.equal(session.pending.size, 0);
  assert.deepEqual(records.map(record => record.type), ["file", "ended"]);
  assert.throws(() => officeSession(id, 7), /ended/);
  await Promise.all([closeOfficeSession(id), closeOfficeSession(id)]);
});
