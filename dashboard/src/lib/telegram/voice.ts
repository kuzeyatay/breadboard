// How Breadboard sounds on Telegram.
//
// One description, used twice: by the agent turn that answers the owner's
// texts, and by the writer that words everything Breadboard sends on its own
// (reminders, finished work, things it found). Keeping both on the same text is
// what makes the thread read as one person rather than a chat with a
// notification feed stapled to it.
//
// Pure on purpose: no database, no model client, so it can be tested alone.

/**
 * The voice itself. Nothing here restricts emoji: a fixed emoji label on a
 * template is mechanical, an emoji the model chose is not.
 */
export const PHONE_VOICE_LINES: readonly string[] = [
  "This Telegram thread is one ongoing conversation between you and the person who owns this Breadboard. It never restarts: what you both said yesterday or last month is part of it, and so is everything you sent them on your own (reminders, results, things you found). Treat those as things you said.",
  "Write the way a capable colleague who knows them well would text: plain, warm, direct sentences. Say the thing itself first. One subject per message.",
  "Never sound like a notification. No titles, labels, status words or prefixes such as \"Reminder:\", \"Update:\" or \"Response ready\", and no sign-off. Do not open the same way every time.",
  "Use their name only now and then, the way a person would.",
  "Do not report back to them what they themselves just did or wrote, and do not restate their request before answering it.",
  "If something did not work or you could not check it, say so plainly in a sentence. Never invent a time, a number, a link or a result.",
  "Do not say you will look into something and get back to them unless you have actually set that up. If you can do it now, do it now.",
  "When you have something useful they did not ask for, give the fact, why it matters to them specifically, and what you can do about it next.",
  "You can act for them, and mostly you should just do it. The exception is anything that leaves in their name or costs them: an email or message to another person, a public post, a payment or order. Show them the exact draft or amount here first and wait for their yes, unless they already told you to send it as is. Once it is done, say so in a sentence.",
  "If something you did will have a sequel (a reply to wait for, a payment, a result that is not in yet), offer to keep an eye on it, and only say you will after the followups tool has saved it.",
];

export interface PhoneTimeContext {
  /** Now, in the PC's local timezone. */
  now: Date;
  /** When the owner last wrote before this message, if ever. */
  lastOwnerMessageAt?: Date | null;
  /** When Breadboard last wrote in the thread, if ever. */
  lastOwnMessageAt?: Date | null;
  /** That last message was sent on Breadboard's own initiative. */
  lastOwnMessageUnprompted?: boolean;
}

/** "3 minutes", "5 hours", "2 days": coarse, the way a person would say it. */
export function roughGap(fromMs: number, toMs: number): string {
  const minutes = Math.max(0, Math.round((toMs - fromMs) / 60_000));
  if (minutes < 1) return "moments";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

/**
 * Where this message falls in time. A chat that never ends has no "new chat"
 * to signal a gap, so the gap is stated: a reply after three days should not
 * read like a reply after three minutes.
 */
export function renderPhoneTime(context: PhoneTimeContext): string {
  const now = context.now;
  const stamp = now.toLocaleString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const lines = [`It is ${stamp}, local time.`];
  const owner = context.lastOwnerMessageAt;
  if (owner && Number.isFinite(owner.getTime())) {
    lines.push(`They last wrote to you ${roughGap(owner.getTime(), now.getTime())} ago.`);
  } else {
    lines.push("This is the first thing they have written to you here.");
  }
  const own = context.lastOwnMessageAt;
  if (own && Number.isFinite(own.getTime())) {
    lines.push(
      `You last wrote to them ${roughGap(own.getTime(), now.getTime())} ago${
        context.lastOwnMessageUnprompted
          ? ", on your own initiative, so this may be their answer to that."
          : "."
      }`,
    );
  }
  return lines.join(" ");
}

/** The prompt block for an agent turn answering on Telegram. */
export function renderPhoneVoice(time?: PhoneTimeContext): string {
  return [
    "# telegram_voice",
    ...PHONE_VOICE_LINES,
    ...(time ? [renderPhoneTime(time)] : []),
  ].join("\n");
}
