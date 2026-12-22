"use strict";

const list = document.querySelector("#answers");
const copy = document.querySelector("#copy");
const statusLine = document.querySelector('[role="status"]');
const hint = document.querySelector("#hint");

function writeAnswer(answer) {
  let written = false;
  function onCopy(event) {
    // New Note accepts only text/plain. Preserve embeds there too.
    event.clipboardData.setData("text/plain", answer.markdown);
    event.clipboardData.setData("text/x-breadboard-markdown", answer.markdown);
    event.preventDefault();
    written = true;
  }
  document.addEventListener("copy", onCopy);
  try { return document.execCommand("copy") && written; }
  finally { document.removeEventListener("copy", onCopy); }
}

async function openPopup() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!/^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(tab?.url)) {
    statusLine.textContent = "Open a ChatGPT conversation in a regular tab, then open this menu again.";
    return;
  }
  async function run(script) {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", ...script });
    return frame?.result;
  }
  await run({ files: ["plot-tools.js", "copy.js"] });
  const answers = await run({ func: () => window[Symbol.for("breadboard.chatgpt-quartz")].list() });
  if (!answers.length) {
    statusLine.textContent = "Scroll to a completed answer and reopen this menu.";
    return;
  }
  copy.hidden = hint.hidden = false;
  let selected;
  function select(answer, button) {
    selected?.setAttribute("aria-pressed", "false");
    selected = button;
    selected.setAttribute("aria-pressed", "true");
    statusLine.textContent = answer.visuals ? "" : "No loaded visuals found in this answer. Scroll to the chart to load it.";
  }
  const preferred = Math.max(...answers.map(answer => answer.visible));
  for (const [index, answer] of answers.reverse().entries()) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-pressed", "false");
    button.dataset.id = answer.id;
    const label = document.createElement("small");
    label.textContent = (index ? "Earlier answer" : "Last loaded answer") + " · " +
      answer.visuals + (answer.visuals === 1 ? " visual" : " visuals");
    button.append(label, answer.text || "ChatGPT answer");
    button.onclick = () => select(answer, button);
    list.append(button);
    if (!selected && answer.visible === preferred) select(answer, button);
  }
  selected.scrollIntoView({ block: "nearest" });
  copy.onclick = async () => {
    copy.disabled = true;
    try {
      const answer = await run({
        func: id => window[Symbol.for("breadboard.chatgpt-quartz")]?.get(id), args: [selected.dataset.id]
      });
      if (!answer?.markdown) {
        statusLine.textContent = "The answer changed or is no longer loaded. Reopen this menu.";
        return;
      }
      if (!writeAnswer(answer)) throw new Error("Copy failed");
      const counts = [];
      if (answer.copied > answer.snapshots) counts.push((answer.copied - answer.snapshots) + " interactive");
      if (answer.snapshots) counts.push(answer.snapshots + " static");
      if (answer.missing) counts.push(answer.missing + " linked to ChatGPT");
      statusLine.textContent = counts.length ? "Copied for Quartz · " + counts.join(", ") : "Copied text only. No loaded visuals found.";
    } catch {
      statusLine.textContent = "Copy failed. Use Copy to Quartz under the answer in ChatGPT.";
    } finally { copy.disabled = false; }
  };
}

openPopup().catch(() => {
  statusLine.textContent = "Couldn’t read this conversation. Refresh the ChatGPT tab and try again.";
});
