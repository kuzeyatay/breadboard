import { typedByOwner } from "../initiative/gate.ts";
import { planTask } from "../hermes/task-plan.ts";

/** Fast feedback before an agent or a device wakes. Only describe the kind of
 * work requested. Never echo search terms, file contents or an intended recipient. */
export function primaryAcknowledgment(text: string, clientId: string, metadata?: {
  internalAgentContinuation?: unknown; goalContinuation?: unknown; chatCoordination?: unknown;
  scheduledChatReceipt?: unknown; textSelection?: unknown; delegatedAgentRun?: unknown;
}) {
  if (!typedByOwner(clientId) || /^(?:steer:|review-|primary-ack:)/.test(clientId) ||
      metadata?.internalAgentContinuation || metadata?.goalContinuation || metadata?.chatCoordination ||
      metadata?.scheduledChatReceipt || metadata?.textSelection || metadata?.delegatedAgentRun) return null;
  const request = text.trim().toLowerCase().replace(/^(?:hey[, ]+)?(?:bread[, ]+)?(?:please\s+)?(?:(?:can|could|would|will) you\s+|i(?:'d like| want| need) you to\s+)?(?:please\s+)?/, "");
  if (!request || request.startsWith("/") || /^(?:remind me|set (?:a |an )?(?:timer|reminder)|(?:what does .+ mean|how (?:do i|do you|does|to) (?:search|use|check))\b)/.test(request)) return null;
  if (/^what(?: is|'s|’s) (?:a |an |the )?(?:calendar|canvas|inbox|recall)\s*[?!.]*$/.test(request) ||
      /^(?:check|verify|find|calculate)\s+(?:whether\s+|if\s+)?[\d\s+*/=().?!×÷−-]+$/.test(request)) return null;
  const lookup = /^(?:(?:go (?:and )?)?(?:check|search|look (?:up|into|through|over|at)|go through|browse|research|investigate|find|verify|track down|dig (?:up|into)|pull up|read through)\b|(?:when|where|what|which|who)\b.{0,90}\b(?:calendar|canvas|inbox|recall|on my screen|last (?:worked|opened)|assigned to me)\b)/.test(request);
  if (lookup) {
    // “Search my inbox for the Canvas email” is mail. The first named
    // source describes the work more faithfully than a later search term.
    const source = request.match(/\b(canvas|calendar|schedule|appointments?|inbox|emails?|mailbox|recall|activity|what i was|on my screen|web|online|internet|sources|sites)\b/)?.[0];
    if (source === "canvas") return /\b(deadlines?|due)\b/.test(request)
      ? "I’ll check Canvas for the due date." : "I’ll take a look in Canvas.";
    if (/^(calendar|schedule|appointments?)$/.test(source ?? "")) return "I’ll check your calendar.";
    if (/^(inbox|emails?|mailbox)$/.test(source ?? "")) return "I’ll look through your mail.";
    if (/^(recall|activity|what i was|on my screen)$/.test(source ?? "")) return "I’ll look through your recent activity.";
    if (source || /\b(prices|latest|news)\b|https?:\/\//.test(request)) return "I’ll look that up and check what I find.";
    if (/\b(files?|folder|repo|codebase|spreadsheet|workbook|document|paper)\b/.test(request)) return "I’ll look through the material and get back to you here.";
    if (/^(?:find|check|look at) (?:out )?(?:this|that|it|me)\s*[.!?]*$/.test(request)) return null;
    return "I’ll look into that and get back to you here.";
  }
  if (/^(?:compare|review|analyse|analyze|audit|summari[sz]e|read)\b/.test(request) &&
      /\b(files?|papers?|reports?|docs?|documents?|drafts?|notes|sheets?|spreadsheets?|attachments?|options|proposals?|offers?|quotes?|contracts?|changes|folder|data|code|links?|article|these|attached)\b|https?:\/\//.test(request))
    return request.startsWith("compare") ? "I’ll compare them and pull out the differences." : "I’ll read through it and pull out what matters.";
  if (/^(?:fix|debug|diagnose|troubleshoot|test|implement|build)\s+\S/.test(request)) return "I’ll start working on that and let you know what I find.";
  if (/^(?:prepare|make|create|draft|put together|write)\b.{0,100}\b(?:report|spreadsheet|presentation|slides|proposal|document|itinerary|budget|script|plan)\b/.test(request))
    return "I’ll put that together for you.";
  // Use the same local planner that will select the tools. This also covers
  // implicit requests for live information and instructions inside longer prose.
  const plan = planTask({ request: text, authenticated: true });
  if (plan.requiresWebEvidence || /\b(?:current|today.s) exchange rates?\b/.test(request)) return "I’ll look that up and check what I find.";
  if (plan.requiresCoding) return "I’ll start working on that and let you know what I find.";
  return null;
}

export async function acknowledgePrimaryPhoneWork(
  isPrimary: boolean, text: string, clientId: string, send?: (text: string) => Promise<void>,
) {
  if (!isPrimary || !send) return;
  const acknowledgment = primaryAcknowledgment(text, clientId);
  if (acknowledgment) {
    // The gateway already claimed this inbound message. A receipt delivery
    // failure must not discard the request or suppress its eventual answer.
    await send(acknowledgment).catch(() => undefined);
  }
}
