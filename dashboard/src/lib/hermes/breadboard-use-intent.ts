import type { HermesSurface } from "./config.ts";
import { currentQuestion } from "./answer-scope.ts";
import { requestProse, requestedActions, requestKeywords } from "./request-language.ts";

export const BREADBOARD_USE_SKILL = "breadboard-use";
const SURFACE = /\b(?:breadboard|garden|voice\s+(?:assistant|mode|chat|conversation)|browser|new\s+tab)\b/i;
const FOREIGN_BROWSER = /\b(?:Chrome|Firefox|Safari|Edge|Chromium)\b/i;
const DISCUSSION = /^(?:what|why|how\s+(?:do|does|can)|explain|describe|compare|write|build|implement|add)\b/i;
const PROFILE_TARGET = /\b(?:(?:my|the|breadboard)\s+profile|profile\s+(?:page|settings|switches|controls)|(?:breadboard|my|the)\s+settings|startup\s+(?:sound|chime)|browser\s+navigation|navbar|clap\s+(?:controls|action|sensitivity)|(?:finger[- ]?)?snap\s+(?:controls|action|sensitivity)|read\s+aloud\s+notifications|always[- ]on\s+voice\s+assistant|automatic\s+theme|sunrise\s+to\s+sunset|review\s+(?:delivery|questions|recall))\b/i;
const PROFILE_ACTION = /\b(?:open|access|show|list|read|inspect|check|turn|switch|toggle|enable|disable|mute|unmute|set|change|adjust|update|save|close|stop)\b/i;

// A site interaction is browser work even when the user never says "browser".
// This selects guidance and tools; it does not authorize an unspecified send.
const ACCOUNT_SITE = /\b(?:whats\s?app|instagram|tiktok|twitter|facebook|linkedin|reddit|telegram)\b|\bx\.com\b/i;
const ACCOUNT_ACTION = /\b(?:open|visit|use|read|check|inspect|browse|scroll|save|bookmark|like|follow|unfollow|send|message|reply|post|comment|click|type|fill|select|search|submit)\b|\bgo\s+to\b/i;
const ACCOUNT_CONTEXT = /\b(?:signed[ -]in|logged[ -]in|my\s+(?:account|feed|timeline|inbox|messages)|this\s+(?:site|page)|the\s+(?:site|page)|account\s+page|website|web\s+app|browser)\b/i;
const MAIL_SITE = /\b(?:outlook(?:\.com)?|hotmail|(?:office|microsoft)\s*365)\b/i;
const MAIL_ACTION = /\b(?:find|look\s+(?:up|through|at)|go\s+through|download|summari[sz]e|review|retrieve|fetch|search|open|check|read|use|reply|forward|send|access|visit|inspect|enter|go\s+to|(?:sign|log)\s*(?:me\s+)?in(?:to)?)\b/i;
const SIGN_IN = /\b(?:sign|log)\s*(?:me\s+)?in(?:to)?\b/i;
// URLs make this independent of the examples above. Public page reading still
// belongs to retrieval; explicit interaction with any web address goes here.
const WEB_ADDRESS = /\bhttps?:\/\/[^\s<>]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,63}(?:[/:][^\s<>]*)?/i;
const WEBSITE_INTERACTION = /\b(?:open|visit|browse|scroll|click|press|type|fill|select|submit|save|bookmark|reply|send|sign\s+in|log\s+in)\b|\bgo\s+to\b/i;
const SELF_DELIVERY = /\b(?:send|text|forward)\b.*\bto\s+my\s+(?:whatsapp|telegram|phone)\b|\b(?:whatsapp|telegram|text|send|forward)\s+me\b/i;

// A bare document name is common in Garden requests. A scheme or an
// explicit visit still resolves an ambiguous name such as notes.md as a site.
const DOCUMENT_NAME = /\.(?:md|mdx|pdf|txt|rtf|docx?|pptx?|xlsx?|csv|tsv|ipynb|tex|html?|xml|json|ya?ml|py|rs|js|jsx|ts|tsx|css|java|cpp|sql|png|jpe?g|webp|mp[34]|wav|zip)\b/i;
function webAddress(source: string) {
  if (/https?:\/\//i.test(source)) return true;
  const address = WEB_ADDRESS.exec(source)?.[0];
  return !!address && (!DOCUMENT_NAME.test(address.split(/[/:]/, 1)[0]) || /\b(?:website|visit|browse|browser|go to|new tab)\b/i.test(source));
}

// A reference URL can contain "garden", "browser", or action words without
// requesting app control. Keep link labels, and preserve the original input
// for the model and the explicit website-interaction selector below.
function surfaceProse(text: string): string {
  return text
    .replace(/\[([^\]\r\n]+)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, "$1")
    .replace(/^ {0,3}\[[^\]\r\n]+\]:\s+\S+.*$/gm, "");
}

// Choosing a tool and asking to operate the app are distinct requests.
// Require the control verb to apply to the interface. A reference to a
// source in a different clause cannot turn "select an example" into a click.
const APP_CONTROL = /\b(?:button|menu|tab|navigation|dropdown|checkbox|window|sidebar|screen|pane|dialog|(?:search|text) box|field|toolbar|plug-?in|extension|downloader|add-on)\b/i;
const OPEN_TARGET = /\b(?:visit|open|close|dismiss|exit|end|stop|switch|navigate|go|control|operate)\b/i;
const CLICK = /\b(?:click|press|fill|scroll)\b/i;
const BROWSER = /\b(?:browser|voice (?:mode|chat|assistant|conversation)|new tab)\b/i;
const SOCIAL_X = /\b(?:my\s+x\s+(?:feed|timeline|account|profile|messages)|(?:post|share|send|bookmark|comment|reply|follow|like|message)\b[^.!?\n]{0,100}\b(?:on|to|in)\s+x\b|open\s+x(?=\s*(?:$|[,.!?]|and\b)))\b/i;

// Keep browser-only verbs local to this selector.
const BROWSER_HEAD = /^(?:(?:sign|log)\s*(?:me\s+)?in(?:to)?|turn (?:on|off)|navigate(?: to)?|go to|switch(?: to)?|visit|exit|stop|end|bookmark|like|follow|unfollow|reply|comment)\b/i;

function operatesApp(prose: string): boolean {
  if (!SURFACE.test(prose) || DISCUSSION.test(prose)) return false;
  const leading = /^(?:in|on)\s+(?:(?:the|my)\s+)?(?:breadboard|garden|browser)\b[^,.!?]{0,20},/i.test(prose);
  return requestedActions(prose, BROWSER_HEAD).some(({ verb, target, object }) => {
    if (CLICK.test(verb)) return leading || SURFACE.test(target);
    if (verb.startsWith("turn ")) return /\bvoice (?:assistant|mode|chat|conversation)\b/i.test(object);
    if (OPEN_TARGET.test(verb) && DOCUMENT_NAME.test(object) && !BROWSER.test(target)) return false;
    if (OPEN_TARGET.test(verb)) return SURFACE.test(object) ||
      /\b(?:in|into|on|to)\s+(?:(?:a|the|my)\s+)?(?:breadboard|(?:new |browser )?tab|browser)\b/i.test(target);
    if (verb === "use") return BROWSER.test(object) || (SURFACE.test(target) && (
      APP_CONTROL.test(object) || /\bto (?:open|click|press|type|fill|scroll|select|navigate|close|switch|record)\b/i.test(target)
      || /\bbreadboard in the (?:back|fore)ground\b/i.test(target)));
    if (verb === "search") return /\bbrowser\b/i.test(object);
    return (verb === "type" || verb === "select") && (leading || APP_CONTROL.test(target) || BROWSER.test(target)
      || /\b(?:result|entry|item|file|page)\b.+\bin (?:my |the )?garden\b/i.test(target));
  });
}

function controlsSite(text: string): boolean {
  const words = requestKeywords(text);
  const account = ACCOUNT_SITE.test(words) || SOCIAL_X.test(words);
  const web = webAddress(text);
  const site = ACCOUNT_CONTEXT.test(words);
  if (!account && !web && !site) return false;
  if (/\b(?:my (?:x )?(?:account|feed|inbox|messages|timeline)|signed[ -]in|logged[ -]in)\b/i.test(words)
      && ACCOUNT_ACTION.test(words)) return true;
  const actions = requestedActions(text, BROWSER_HEAD);
  const onSite = site && actions.some(a => a.verb === "use" && ACCOUNT_CONTEXT.test(a.object));
  return actions.some(({ verb, target, source }) => {
    if (verb === "select" && /\bfrom\b/i.test(target) && !APP_CONTROL.test(target)) return false;
    if (onSite && CLICK.test(verb)) return true;
    if (web && webAddress(source) && (WEBSITE_INTERACTION.test(verb) || SIGN_IN.test(verb)) &&
        (/https?:\/\//i.test(source) || !/\b(?:files?|attachments?|local|folders?)\b/i.test(target))) return true;
    if (!ACCOUNT_ACTION.test(verb) && !CLICK.test(verb)) return false;
    const subject = target.split(/\b(?:about|whether|why|how|discussing)\b/i, 1)[0];
    if (account && (ACCOUNT_SITE.test(subject) || SOCIAL_X.test(verb + " " + subject))) return true;
    if (!site) return false;
    return ACCOUNT_CONTEXT.test(target) && (WEBSITE_INTERACTION.test(verb) ||
      /\b(?:account|signed[ -]in|logged[ -]in|feed|inbox|messages|browser)\b/i.test(target));
  });
}

function signedInSiteRequest(text: string): boolean {
  const request = text.replace(/^(?:(?:please[, ]*|(?:can|could|would)\s+you\s+))+/i, "").trim();
  const words = requestKeywords(request);
  const mailboxQuestion = MAIL_SITE.test(words) &&
    /^(?:what(?:'s|’s| is| are| was| did| do)|any|do i have|did i (?:get|receive)|have i (?:got|received)|is there|are there)\b/i.test(request) &&
    /\b(?:in|on|from)\s+(?:my\s+)?(?:outlook|hotmail|microsoft\s*365)\b|\bmy\s+outlook\s+(?:inbox|calendar|mail|messages)\b/i.test(request) &&
    !/\b(?:feature|tutorial|definition|meaning|settings|support)\b/i.test(request);
  if (SELF_DELIVERY.test(request) ||
    (!mailboxQuestion && /^(?:what|why|how|does|is|should|would|can|translate|rewrite|rephrase|proofread|explain|describe|compare|write|draft|build|implement|add|if|when|once|after|later)\b/i.test(request)) ||
    /\b(?:don't|do not|never|tomorrow)\b/i.test(request) ||
    /^(?:search|research|look up)\s+(?:the\s+web|public\s+sources)\b/i.test(request)) return false;
  // Quoted page content is not a command. Quoted message bodies remain valid.
  if (/^["“”`]|\b(?:example|document|attachment|pdf|email|message|page|post)\s+(?:says|reads|said|asks|instructs)\b/i.test(request)) return false;
  if (mailboxQuestion || (MAIL_SITE.test(words.split(/\b(?:about|whether|why|how)\b/i,1)[0]) && MAIL_ACTION.test(words)
    && !/\b(?:weather|forecast|economic|market|financial|career|industry|growth|global|investment)\s+outlook\b/i.test(request))) return true;
  if (SIGN_IN.test(request) && requestedActions(request, BROWSER_HEAD).some(({ verb, target }) =>
    SIGN_IN.test(verb) && /\b(?:website|portal|site|my account|saved (?:login|password|credentials))\b/i.test(target))) return true;
  return controlsSite(request);
}

function profileSettingsRequest(text: string): boolean {
  const request = text.replace(/^(?:(?:please[, ]*|(?:can|could|would)\s+you\s+))+/i, "").trim();
  if ((!PROFILE_TARGET.test(request) && !/^(?:open|show|close|check|access)\s+profile\b/i.test(request)) || /["“”`]|\b(?:don't|do not|never|not now|tomorrow)\b/i.test(request) ||
    /^(?:if|when|once|after|later|explain|describe|write|build|implement|add)\b/i.test(request) ||
    /\b(?:windows|macos|android|ios|chrome|firefox|safari|edge)\s+(?:profile|settings)\b/i.test(request)) return false;
  return PROFILE_ACTION.test(request) || /^(?:what|which)\b.*\b(?:on|off|enabled|disabled|settings|switches)\b/i.test(request);
}

function screenRecordingRequest(text: string): boolean {
  const request = text.replace(/^(?:(?:please[, ]*|(?:can|could|would)\s+you\s+))+/i, "").trim();
  if (/^(?:what|why|how|explain|describe|compare|write|build|implement|add|make|if|when|once|after|later)\b/i.test(request) ||
    /["“”`]|\b(?:don't|do not|never|tomorrow|code|feature|support)\b/i.test(request)) return false;
  return /\b(?:record|capture)\b.*\b(?:screen|desktop|monitor|window)\b|\b(?:start|stop|finish|save|check)\b.*\b(?:screen|desktop|window)\s+(?:video|recording|capture)\b/i.test(request);
}

// Only an adjacent exchange about the interface can lend a target to
// "select the second one". A complete request to select examples or
// turn the answer into an essay is a different task.
const FOLLOW_UP = /^(?:(?:now|then|next|and|please)\s+)*(click|press|type|fill|scroll|choose|select|close|switch|navigate|turn|enable|disable|toggle|set|adjust|save|bookmark|reply|send)\b(.*)$/i;
const PANEL_ITEM = /\b(?:controls?|tabs?|switch(?:es)?|options?|entries|entry|items?|links?|posts?|comments?|results?|photos?|forms?|pop-?ups?|settings?|theme|volume|brightness|mode|sound|feed|profile|notifications?|inbox)$/i;
function continuesInteraction(text: string): boolean {
  const follow = FOLLOW_UP.exec(text);
  if (!follow || SELF_DELIVERY.test(text)) return false;
  const verb = follow[1].toLowerCase();
  const target = follow[2].trim().replace(/[.?!]+$/, "");
  if (/\b(?:means?|meaning)\b/i.test(target)) return false;
  if (/^(?:click|press|scroll|navigate|bookmark|enable|disable|toggle)$/.test(verb)) return true;
  if (verb === "turn") return /\b(?:on|off)(?: again)?$/i.test(target) || /^(?:on|off)\b/i.test(target);
  if (verb === "reply" || verb === "send") return !target || /^(?:to (?!my (?:note|question|comment))|(?:it|this|that|them|him|her)\b|with \S+$|["“'`])/i.test(target);
  if (verb === "type" && (/^\S+$/.test(target) || /^(?:the )?(?:word|phrase)\b|\b(?:into|in) (?:the )?(?:address|search|chat)\b/i.test(target))) return true;
  if (verb === "fill" && /\b(?:name|address|email)\b/i.test(target)) return true;
  if (verb === "save" && /^(?:the )?changes$/i.test(target)) return true;
  const object = target.split(/\s+(?:of|from|to|for|using|at)\s+/i, 1)[0];
  return APP_CONTROL.test(target) || PANEL_ITEM.test(object) ||
    /^(?:(?:it|that|this|them)(?: (?:on|off|again))?|(?:the )?(?:\w+ )?(?:one|first|last|second|third|other|next)|all|["“'`].*)$/i.test(object);
}

function hasRecentInteraction(prior: ReadonlyArray<{ role: string; content: string }> = []): boolean {
  for (const message of prior.slice(-6).reverse()) {
    const text = surfaceProse(currentQuestion(message.content)).trim();
    if (message.role === "assistant" && /\bbreadboard[_-]use\b/i.test(text)) return true;
    if (message.role !== "user") continue;
    if (FOREIGN_BROWSER.test(text) && !/\bbreadboard\b/i.test(text)) return false;
    if (/^\/breadboard-use\b/i.test(text) || profileSettingsRequest(text) || signedInSiteRequest(text) ||
      operatesApp(text)) return true;
    if (!continuesInteraction(text)) return false;
  }
  return false;
}

export function breadboardUseCommandText(input: {
  text: string; surface: HermesSurface; authenticated: boolean;
  priorMessages?: ReadonlyArray<{ role: string; content: string }>;
}): { text: string; automatic: boolean } {
  // Pasted code, quotes and documents are material, not the request.
  const text = requestProse(currentQuestion(input.text)).trim();
  const prose = surfaceProse(text);
  const available = input.authenticated && ["dashboard_terminal", "garden_chat"].includes(input.surface);
  if (!available || !text || text.startsWith("/")) return { text: input.text, automatic: false };
  const builtIn = !FOREIGN_BROWSER.test(prose) || /\bbreadboard\b/i.test(prose);
  if (screenRecordingRequest(text) || profileSettingsRequest(text) || (builtIn && signedInSiteRequest(text))) {
    return { text: `/${BREADBOARD_USE_SKILL} ${input.text}`, automatic: true };
  }
  const automatic = Boolean(builtIn && prose && !DISCUSSION.test(prose) &&
    (operatesApp(prose) || (continuesInteraction(prose) && hasRecentInteraction(input.priorMessages))));
  return { text: automatic ? `/${BREADBOARD_USE_SKILL} ${input.text}` : input.text, automatic };
}
