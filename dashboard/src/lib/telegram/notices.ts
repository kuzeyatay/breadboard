// What Breadboard says on Telegram when work in another chat finished, failed
// or needs the owner, in place of the old "Response ready" forward of the whole
// raw answer.
//
// The owner gets a short account of what happened and can ask for the rest;
// the full answer stays in its own chat, and the note records which chat that
// is so "send it" can be answered from this thread.
//
// Pure: it only turns a notice into the facts and the plain fallback. Wording
// and sending live in ./owner-thread.ts.

import type { ChatNotificationRecord } from "../chat-notification-inbox.ts";
import type { OwnerNote } from "./owner-thread.ts";

const ANSWER_FACT_CHARS = 3_000;
const FALLBACK_GIST_CHARS = 260;

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function plainAnswer(value: string) {
  return oneLine(value.replace(/[#*_`>]+/g, " "));
}

/** The opening of an answer, cut at a sentence when one ends in range. */
export function gist(value: string, limit = FALLBACK_GIST_CHARS): string {
  const text = plainAnswer(value);
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
  return stop > limit * 0.4 ? head.slice(0, stop + 1) : `${head.trimEnd()}…`;
}

function named(chatTitle: string): string {
  const title = oneLine(chatTitle);
  return title ? `"${title}"` : "that chat";
}

/** Facts and fallback for one notice. */
export function noticeNote(notice: ChatNotificationRecord): OwnerNote {
  const title = oneLine(notice.sourceChatTitle || notice.chatTitle);
  const generic = !title || /^(?:new chat|untitled|assistant conversation|bread|telegram|whatsapp)$/i.test(title);
  const subject = gist(generic && notice.taskPrompt ? notice.taskPrompt : title || notice.chatTitle, 112);
  const chat = named(subject);
  const prompt = gist(notice.taskPrompt || "", 140);
  const task = !generic && prompt && !prompt.toLowerCase().includes(subject.toLowerCase()) ? prompt : "";
  const kind = notice.kind ?? "chat_response";

  if (kind === "chat_question" && notice.clarification) {
    const question = oneLine(notice.clarification.question);
    const choices = notice.clarification.choices.map(oneLine).filter(Boolean);
    const showChoices = choices.some(choice => !question.toLocaleLowerCase().includes(choice.toLocaleLowerCase()));
    return {
      event:
        "You need their answer to continue work in another chat. Give just enough context to recognize the task, then ask the exact question. They can answer here. Only list choices if the question leaves them out.",
      facts: { chat: subject, task: gist(notice.taskPrompt || subject), question, choices },
      mustInclude: [subject, ...(task ? [task] : []), question],
      fallback: `${task ? `I need your input on “${task}” in ${chat}. ` : `I'm working on ${chat}. `}${question}${
        showChoices ? ` (${choices.join(" / ")})` : ""
      }`,
      maxChars: 1_200,
    };
  }

  if (kind === "chat_approval" && notice.approval) {
    const description = oneLine(notice.approval.description);
    return {
      event:
        "You need their approval before continuing in another chat. Name the task and the exact action you are waiting to take. Make clear it has not happened yet. Ask them to review the request in Breadboard on their computer. A chat reply cannot grant this approval.",
      facts: { chat: subject, wantsTo: description },
      mustInclude: [subject, gist(description, 160), "Breadboard"],
      fallback: `I need your approval before I continue in ${chat}.\n\n${description}\n\nOpen Breadboard on your computer to review the request.`,
      maxChars: 1_200,
    };
  }

  if (kind === "learn" || kind === "organization") {
    const detail = oneLine(notice.message || notice.response);
    return {
      event:
        kind === "learn"
          ? "A Learn run in one of the owner's Gardens changed state. Tell them in a sentence."
          : "Something happened in the owner's organization space. Tell them in a sentence.",
      facts: { status: notice.title, about: notice.chatTitle, detail },
      fallback: `${oneLine(notice.title)} for ${chat}${detail ? `: ${detail}` : "."}`,
    };
  }

  const answer = notice.message || notice.response;
  if (notice.type === "error") {
    return {
      event:
        "You couldn't finish work in another chat. Name the task and explain what stopped you in everyday words. Only suggest a next step if the error points to one.",
      facts: { chat: subject, task: gist(notice.taskPrompt || subject), whatWentWrong: answer.slice(0, 600) },
      mustInclude: [subject, ...(task ? [task] : [])],
      fallback: [task ? `I couldn't finish “${task}” in ${chat}.` : `I couldn't finish the work in ${chat}.`, gist(answer, 200)].filter(Boolean).join(" "),
    };
  }
  const summary = gist(answer);
  const hasMore = plainAnswer(answer) !== summary;
  return {
    event:
      "You finished a reply in another chat. Give the actual answer in the context of what they asked. A bot's name alone doesn't identify the task. For a short answer like 'yes', say what it means for their question in the same sentence. A finished reply alone doesn't prove the task succeeded. Do not paste the whole answer or give a status report. Only offer to share more here if you left out useful detail.",
    facts: { chat: subject, ...(task ? { task } : {}), answer: answer.slice(0, ANSWER_FACT_CHARS) },
    mustInclude: [subject],
    fallback: task ? `You asked “${task}” in ${chat}.\n\n${summary}${hasMore ? "\n\nWant the rest of the answer here?" : ""}`
      : hasMore ? `${summary}\n\nWant the rest of my answer from ${chat} here?`
      : [summary, `I left my reply in ${chat}.`].filter(Boolean).join("\n\n"),
  };
}
