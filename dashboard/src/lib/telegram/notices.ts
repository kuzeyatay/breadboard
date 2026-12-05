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

/** The opening of an answer, cut at a sentence when one ends in range. */
export function gist(value: string, limit = FALLBACK_GIST_CHARS): string {
  const text = oneLine(value.replace(/[#*_`>]+/g, " "));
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
    return {
      event:
        "Work running in another Breadboard chat has stopped on a question only the owner can answer. Ask them that question; they can answer right here.",
      facts: { chat: subject, task: gist(notice.taskPrompt || subject), question, choices },
      mustInclude: [subject, ...(task ? [task] : []), question],
      fallback: `${task ? `In ${chat}, you asked me to work on “${task}”. ` : `I'm working on ${chat}. `}${question}${
        choices.length ? ` (${choices.join(" / ")})` : ""
      }`,
      maxChars: 1_200,
    };
  }

  if (kind === "chat_approval" && notice.approval) {
    const description = oneLine(notice.approval.description);
    return {
      event:
        "Work running in another Breadboard chat is waiting for the owner's approval before it can continue. Tell them what it wants to do and that it is waiting.",
      facts: { chat: subject, wantsTo: description },
      mustInclude: [subject, gist(description, 160)],
      fallback: `${chat} is waiting on your go-ahead before I continue: ${description}`,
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
        "A chat the owner started in the Breadboard app failed while they were away. Tell them it did not finish and, if the facts say why, why.",
      facts: { chat: subject, task: gist(notice.taskPrompt || subject), whatWentWrong: answer.slice(0, 600) },
      mustInclude: [subject, ...(task ? [task] : [])],
      fallback: `${chat} didn't finish${task ? ` the task “${task}”` : ""}${answer.trim() ? `: ${gist(answer, 200)}` : "."}`,
    };
  }
  return {
    event:
      "A chat the owner started in the Breadboard app finished while they were away. Tell them it is done and give the key result in a sentence or two, then let them know they can ask you for the whole answer here. Do not paste the whole answer.",
    facts: { chat: subject, answer: answer.slice(0, ANSWER_FACT_CHARS) },
    mustInclude: [subject],
    fallback: `${chat} is done. ${gist(answer)} Say the word and I'll send you the whole thing.`,
  };
}
