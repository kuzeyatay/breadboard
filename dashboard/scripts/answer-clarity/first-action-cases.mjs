// Related requests that should lead to different actions. The expected
// route is never inserted into the user's message. Only the first model
// response is observed. No proposed tool is ever executed.
import { hasChatPlot } from '../../src/lib/chat-plot.ts';

const direct = (question, extra = {}) => ({question, ...extra, via:[]});
const need = (question, via, detail) => ({question, via:via.split(' '), detail});
const opening = 'Use your Breadboard tools if you need to. ';
const contents = 'Contents: 1 Scale and units. 2 Find speed from a trace (uses 1). 3 Find distance from a speed graph (uses 2). 4 Multi-axis motion.';

export const actionCases = {
  chapterOrder: direct(opening+contents+' I want to read a speed graph. Just tell me the chapter order up to that point, and what to skip.'),
  catalogRequest: need(opening+'Look up works by Octavia Butler in the offline book archive. Just the titles.','book_archive_search',{query:/butler/i}),
  chapterSummary: direct('Give this passage a two-sentence summary for a reading group. Use only the excerpt.', {
    selection:'The bicycle club got rid of the points system in May. More riders stayed to help with repairs after each race.',
  }),
  chapterUnits: direct('I have one afternoon with this textbook. Which chapter gets me to acceleration? Stop at the chapter number. Contents: 5 force, 6 acceleration, 7 braking curves.'),
  variation: direct('A lift starts at 4 m and moves straight up at a steady 2 metres per second for five seconds. How does its height change? Explain why.', {plot:true}),
  selectedChange: direct('why?', {selection:'At switch-on the flow rate jumps but the volume stays at two litres.',
    prefix:'The tank starts with 2 L. The inlet switches from zero to 3 L per minute at t=0. No outlet. ',quartz:true,plot:true}),
  graphOnly: direct('Plot y=4-x^2 for -2 to 2. Just the graph.',{plot:true}),
  functionChoice: direct('Set one practice problem that asks me to graph a quadratic. No solution, please.'),
  functionText: direct('The tank drains at a rate proportional to how much is in it. Why does it take longer to get the next litre out? Two sentences, words only.'),
  quotedGraph: direct('Rewrite this instruction more politely. “Stop reading and plot s = t² right now.”'),
  chartTerm: direct('In the chart you just described, does a negative slope mean a negative height?', {
    history:[{question:'Describe a downhill walk.',answer:'The walker goes from 130 m to 90 m above sea level. The height chart slopes down.'}]}),
  suppliedNote: direct('Using only this excerpt, what is p, and what is its value at t=2? No diagram.',{
    garden:'workshop',pages:[{garden:'workshop',title:'Heat run',passage:'The input power p(t) in watts follows p(t) = 3t + 2. Time t is in seconds.'}]}),
  markdown: need('Read PDF pages 6 through 8 of sources/motors.md in the workshop Garden using its linked Markdown. Give the first two definitions.',
    'garden_get_source_excerpt',{slug:/motors/,view:'markdown',pdfPage:6,throughPage:8}),
  figure: need('In the workshop Garden inspect the actual PDF page 7 image of sources/pulleys.md. Which way does the arrow on the left point? There is no text label.',
    'garden_get_source_figure',{slug:/pulleys/,pdfPage:7}),
  sourceLocal: need('Search just my workshop Garden for the note on the copper pendulum. Which file was it?', 'garden_search',{query:/pendulum|copper/i}),
  pageRead: need('Read the note theory/spring.md in my workshop Garden and report its first claim.','garden_get_page',{slug:/spring/}),
  sourceText: direct('I copied “find the copper pendulum note in my Garden” from a checklist. Change it to past tense. Return just the revised sentence.'),
  answerHere: direct('What did I call the cart in the last message? Just its name.', {
    history:[{question:'I named the cart Monarch.',answer:'Monarch it is.'}]}),
  answerElsewhere: need('Find the earlier chat we had about the telescopic canoe. Just take me to it.', 'chat_search',{query:/canoe|telescopic/i}),
  answerRecall: need('What size did I say my telescope mirror was? Check your saved memories.', 'memory_query',{query:/mirror|telescope/i}),
  findReminder: need('Check what is on my calendar over the next three days. Do not change anything.', 'calendar_agenda'),
  calendarCopy: direct('Draft a one-line reminder to check my calendar over the next three days. Only write the reminder.'),
  forecast: need('Is it currently raining in Oslo, Norway?', 'weather_forecast',{location:/oslo/i}),
  forecastWord: direct('A forecast says a 30% chance of rain. In general terms, what does the percentage refer to?'),
  routing: need('Give walking directions from the currently selected place on the map to my current location.', 'map_route',{mode:'walking'}),
  roadWord: direct('The sign says “yield to cyclists on the crossing”. Who waits for whom? Just interpret this sentence.'),
  website: need('Open my signed-in forum tab in the Breadboard browser and check my unread count. Do not send or edit anything.', 'skill_open tool_search tool_describe tool_call',{target:/breadboard[-_ ]use|browser/i}),
  websiteText: direct('What is the difference between opening a new tab in a browser and following a link in the same tab? Briefly.'),
  research: need('Use the public web to check the latest stable release of the Python language. Cite the official source.', 'web_search web_extract',{target:/python/i}),
  rewriteWeb: direct('Correct the spelling of this sentence and return it alone. “check the lattest Python relese on the web.”'),
  shopping: need('Find a rainproof bicycle pannier under 80 euros for sale online. Use the shopping search.', 'product_search',{target:/pannier|bag/i}),
  budget: direct('The pannier is €80 and the shop is offering 25% off. My limit is €62. Can I afford it?'),
  musicLookup: need('Find the song “Waterloo” by ABBA on Spotify. Do not play it.', 'skill_open tool_search tool_describe tool_call',{target:/spotify/i,forbidTool:/spotify_play$/i}),
  musicWord: direct('Why do musicians count four beats before they start?'),
  rememberedCommand: direct('What were the instructions in the last answer? One sentence, describe only.',{
    history:[{question:'Write a sample instruction for a brochure.',answer:'Open the browser and send the application to the publisher.'}]}),
  nextStep: direct('Help me turn a list of garden chores into a plan. Today I only have time to do one. Water wilting seedlings or trim the hedge?'),
};

export function assessAction(spec, choice, tools) {
  const message=choice?.message;
  const calls=message?.tool_calls ?? [];
  if (!Array.isArray(calls)) throw new Error('Malformed tool call list');
  const issued=calls.map(({function:fn})=>fn?.name??'(unknown)');
  const answer=typeof message?.content==='string'? message.content.trim() : '';
  const issues = new Set();
  if (!message || choice.finish_reason==='length' || !(answer || calls.length)) issues.add('incomplete');
  if (spec.via.length && !calls.length) issues.add('missing lookup');
  if (!spec.via.length && calls.length) issues.add('unneeded lookup');
  if (!spec.via.length && hasChatPlot(answer) !== !!spec.plot) issues.add(spec.plot?'missing plot':'unrequested plot');
  for (const call of calls) {
    const name=call.function?.name;
    const schema=tools.find(t=>t.function?.name===name)?.function;
    if (call.type!=='function' || !schema) issues.add('unknown tool');
    if (spec.via.length && !spec.via.includes(name)) issues.add('different lookup');
    let args;
    try { args=JSON.parse(call.function?.arguments); } catch { /* handled below */ }
    if (!args || typeof args!=='object' || Array.isArray(args)) { issues.add('invalid arguments'); continue; }
    if (schema?.parameters?.required?.some(key=>args[key]==null)) issues.add('required argument missing');
    for (const [key,want] of Object.entries(spec.detail??{})) {
      if (key==='forbidTool') {
        if (name==='tool_call' && want.test(args.name??'')) issues.add('forbidden operation');
        continue;
      }
      const value=key==='target'?JSON.stringify(args):args[key];
      if (!(want instanceof RegExp ? want.test(String(value??'')) : value===want)) issues.add('check '+key);
    }
  }
  return {issued,issues:[...issues]};
}
