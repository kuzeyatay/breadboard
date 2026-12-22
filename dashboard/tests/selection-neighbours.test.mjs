import assert from "node:assert/strict";
import test from "node:test";
import { getEncoding } from "js-tiktoken";
import { inlineQuestionTrail } from "../src/lib/conversations/inline-questions.ts";
import { SELECTED_TEXT_SCOPE_PROMPT, earlierQuestionContext, normalizeChatTextSelectionReference } from "../src/lib/chat-text-selection.ts";
import { normalizeQuartzAssistantSelection } from "../src/lib/quartz-assistant-selection.ts";
import { replyDepthPolicy } from "../src/lib/hermes/explanation-turn.ts";

const selection = {
  id:"highlight:1",mode:"inline",sourceMessageId:"quartz:1",start:0,end:14,quote:"Nothing jumps.",
  prefix:"Another claim. ".repeat(275)+"At first dB/dt = 4. ",
  suffix:" The rate starts increasing. "+"Other prose. ".repeat(80),
};

function branch(extra = {}) {
  const rows = ["user","assistant"].map((role,i)=>({
    id:10+i,role,conversation_id:1,order_index:i,client_message_id:"parent",
    content:i?"First attempt.":"Why?",status:"complete",metadata:JSON.stringify({textSelection:selection,...extra}),
  }));
  return inlineQuestionTrail(rows,1,2,"client:parent:assistant");
}

test("the text right before the selection is the closest context, including outside the saved limit",()=>{
  const compact = normalizeChatTextSelectionReference(selection);
  assert.equal(compact.prefix,selection.prefix.slice(-160));
  assert.equal(compact.suffix,selection.suffix.slice(0,160));
  const fromPage = normalizeQuartzAssistantSelection({...selection,requestId:"request",text:selection.quote});
  assert.equal(fromPage.prefix,selection.prefix.slice(-4000));
  assert.match(replyDepthPolicy("Why?",[],true,compact),/bb-plot/);
  assert.ok(getEncoding("o200k_base").encode(SELECTED_TEXT_SCOPE_PROMPT).length<130);
});

test("a first follow-up on a short passage carries its conditions within the original budget",()=>{
  const data = earlierQuestionContext(branch().anchor);
  assert.equal(data.originalPassage,selection.quote);
  assert.ok(data.originalContext.before.endsWith("At first dB/dt = 4. "));
  assert.match(data.originalContext.after,/^ The rate starts/);
  assert.ok(data.originalPassage.length+data.originalContext.before.length+data.originalContext.after.length<=240);
  assert.equal(earlierQuestionContext(branch({personalContextAllowed:false}).anchor).originalContext,undefined);
  assert.equal(earlierQuestionContext(branch({personalContextAllowed:0}).anchor).originalContext,undefined);
  const withSecret={...selection,prefix:"Password: redacted"};
  assert.equal(earlierQuestionContext(branch({textSelection:withSecret}).anchor).originalContext,undefined);
  const other={...selection,sourceMessageId:"client:other:assistant"};
  assert.equal(earlierQuestionContext(branch({textSelection:other}).anchor).originalContext,undefined);
});

test("a condition above the final line can use the unused space after it",()=>{
  const before = "Only until t = 4. " + "a".repeat(124);
  for (const after of [undefined,".", "b".repeat(10)]) {
    const data = earlierQuestionContext({question:"why?", passage:"So the integral is finite.", nearby:{before,after}});
    assert.equal(data.originalContext.before,before);
    assert.equal(data.originalContext.after,after);
  }
});

test("a stored selection never starts or ends in half a character",()=>{
  const data=normalizeChatTextSelectionReference({...selection,prefix:"🏁"+"x".repeat(159),suffix:"z".repeat(159)+"🏁"});
  assert.equal(data.prefix,"x".repeat(159));
  assert.equal(data.suffix,"z".repeat(159));
  const original=earlierQuestionContext({question:"why",passage:"y",nearby:{before:"🏁"+"x".repeat(119),after:"z".repeat(120)+"🏁"}});
  assert.ok(original.originalContext.before.isWellFormed() && original.originalContext.after.isWellFormed());
  assert.equal(original.originalContext.before.length+original.originalContext.after.length,239);
});
