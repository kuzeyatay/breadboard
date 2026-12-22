import assert from "node:assert/strict";
import { test } from "node:test";
import type { WebContents } from "electron";
import { outlookInboxUrl, readOutlookPreviews } from "../src/main/browser-outlook-inbox";

test("the Outlook reader recognizes only HTTPS inbox lists, not mail, logins or lookalikes", () => {
  for (const url of ["https://outlook.live.com/mail/0/", "https://outlook.office.com/mail/inbox",
    "https://outlook.cloud.microsoft/mail/", "https://outlook.office365.com/mail/1/inbox/"]) {
    assert.equal(outlookInboxUrl(url),true,url);
  }
  for (const url of ["https://outlook.office.com.fake.test/mail/inbox", "https://login.microsoftonline.com/mail/",
    "https://outlook.live.com/mail/inbox/id/abc", "https://outlook.live.com/mail/drafts", "https://outlook.live.com/mail/?q=abc",
    "https://account@outlook.office.com/mail/", "https://outlook.office.com:9000/mail/", "http://outlook.live.com/mail/"]) {
    assert.equal(outlookInboxUrl(url),false,url);
  }
});

test("inbox snapshots grant no activation and disappear if a page moves", async () => {
  let url = "https://outlook.office.com/mail/inbox", moved = false;
  const row = { text:"EE325 Lab moved to Hall 7.", received:"2026-12-19T10:39:00Z" };
  const page = { getURL:()=>url, isDestroyed:()=>false, isLoadingMainFrame:()=>false,
    async executeJavaScriptInIsolatedWorld(world: number, scripts: {code:string}[], activation: boolean) {
      assert.ok(world >= 1000);
      assert.equal(activation,false);
      assert.doesNotMatch(scripts[0]!.code, /(?:\\bfetch|\.(?:click|focus|submit|scroll))\s*\(/);
      if (moved) url = "https://login.microsoftonline.com";
      return [row, { text: row.text, received: null }];
    },
  } as unknown as WebContents;
  assert.deepEqual(await readOutlookPreviews([]), []);
  assert.deepEqual(await readOutlookPreviews([page]),[row]);
  moved = true;
  assert.deepEqual(await readOutlookPreviews([page]),[]);
  assert.deepEqual(await readOutlookPreviews([page]),[]);
});
