import type { WebContents } from "electron";

/** An inbox view, never an arbitrary page, message body, search, or login. */
export function outlookInboxUrl(value: string) {
  try {
    const url = new URL(value);
    return ["https://outlook.office.com", "https://outlook.office365.com",
      "https://outlook.live.com", "https://outlook.cloud.microsoft"].includes(url.origin) &&
      !url.username && !url.password && !url.search && !url.hash &&
      /^\/mail\/(?:\d+\/)?(?:inbox\/?)?$/i.test(url.pathname);
  } catch { return false; }
}

/** Serialized into a separate JS world. Only collect text already rendered in
 * the message list. Do not select, scroll, navigate or mark a message read. */
export function visibleOutlookRows(expected: string) {
  if (location.href !== expected || document.querySelector('input[type="password"]')) return [];
  const rows: { text: string; received: string }[] = [];
  const nodes = document.querySelectorAll<HTMLElement>(
    '[role="listbox"] [role="option"], [role="listbox"] [data-convid], [role="grid"] [role="row"][data-convid]',
  );
  for (const node of Array.from(nodes).slice(0, 40)) {
    if (node.closest('[aria-hidden="true"], [hidden], [contenteditable="true"], [role="dialog"]') ||
        !node.getClientRects().length || getComputedStyle(node).visibility !== "visible") continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) continue;
    const text = node.innerText.trim().replace(/\s+/g," ");
    if (text.length < 20 || text.length > 800 || rows.some(row => row.text === text)) continue;
    const received = node.querySelector("time[datetime]")?.getAttribute("datetime") ||
      Array.from(node.querySelectorAll<HTMLElement>("span[title]")).find(element =>
        /^\D{0,14}\s*(?:\d{1,2}\s+[A-Za-z]+|[A-Za-z]+\s+\d{1,2}),?\s+20\d\d,?\s+\d{1,2}:\d\d(?:\s*[ap]m)?$/i.test(element.title)
      )?.title;
    if (received && received.length < 80) rows.push({ text, received });
    if (rows.length === 8) break;
  }
  return rows;
}

export async function readOutlookPreviews(pages: readonly WebContents[]) {
  const page = pages.find(p => !p.isDestroyed() && !p.isLoadingMainFrame() && outlookInboxUrl(p.getURL()));
  if (!page) return [];
  const url = page.getURL();
  const result: unknown = await page.executeJavaScriptInIsolatedWorld(1004, [
    { code: `(${visibleOutlookRows.toString()})(${JSON.stringify(url)})` },
  ], false);
  if (page.isDestroyed() || page.getURL() !== url || !Array.isArray(result)) return [];
  return result.slice(0,8).flatMap(row => {
    if (typeof row?.text !== "string" || row.text.length > 800 ||
        typeof row.received !== "string" || row.received.length >= 80) return [];
    return [{ text: row.text, received: row.received }];
  });
}
