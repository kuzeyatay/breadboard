import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addressDestination, addressFilePath } from "../src/main/address-document";
import { isTabsCommand } from "../src/shared/ipc-contract";

test("Explorer paths preserve spaces, punctuation and literal percent escapes", () => {
  const file = "C:\\Study notes\\a #1 (50%20).md";
  for (const input of [file, '"' + file + '"', "'" + file + "'", "file:///C:/Study%20notes/a%20%231%20(50%2520).md"]) {
    assert.ok(isTabsCommand({ type: "open-local-document", input }));
    assert.equal(addressFilePath(input), file);
  }
  assert.equal(addressFilePath("D:/files/../notes.txt"), "D:\\notes.txt");
  assert.equal(addressFilePath("C:\\"), "C:\\");
});

test("the address field cannot select relative paths, devices, remote shares or streams", () => {
  for (const invalid of ["hello", "https://example.com/notes.md", "C:notes.md", "..\\a.md", "\\\\server\\share\\a.md",
    "\\\\?\\C:\\a.md", "file://host/docs/a.md", "file:///C:/a%00.md", "C:\\a.md:secret", '"C:\\a.md" "C:\\b.md"']) {
    assert.equal(addressFilePath(invalid), null, invalid);
  }
  assert.equal(isTabsCommand({ type: "open-local-document", input: "C:\\one.md\nC:\\two.md" }), false);
  assert.equal(isTabsCommand({ type: "open-local-document", input: 10 }), false);
});

test("resolve folders, documents, unsupported files and missing paths without launching them",
  { skip: process.platform !== "win32" }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "bb-address-destination-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    assert.equal((await addressDestination(dir))?.kind, "folder");
    for (const name of ["sample.MD", "sample.markdown", "a.txt", "a.pdf", "a.docx", "a.png", "a.mp4", "a.pdf.exe"]) {
      const file = join(dir, name);
      await writeFile(file, "");
      assert.equal((await addressDestination(file))?.kind, name.endsWith(".exe") ? "reveal" : "document");
    }
    assert.equal(await addressDestination(join(dir, "missing.md")), null);
  });
