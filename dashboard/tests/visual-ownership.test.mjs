import assert from 'node:assert/strict';
import test from 'node:test';
import { companionExclusion, requestedStudyTask, wantsFunctionGraph } from '../src/lib/hermes/answer-scope.ts';
import { diagramCommandText } from '../src/lib/hermes/diagram-intent.ts';
import { visualizerCommandText } from '../src/lib/hermes/interactive-visualizer-intent.ts';

const request = (text,priorMessages) => ({text,priorMessages,surface:'garden_chat',authenticated:true});
const diagram = (text,prior) => diagramCommandText(request(text,prior)).automatic;
const interactive = (text,prior) => visualizerCommandText(request(text,prior)).automatic;

test('a control or change in the subject does not order an interactive model',()=>{
  for (const text of [
    'Explain how changing the load changes the current.',
    'Show how x and y change the cost with numbers.',
    'Explain how air drag slows a cyclist.',
    'Explain how the control variable changes over time.',
    'Show how to adjust a camera by hand.',
    'Explain why the reset button changes the state.',
    'Explain how the change of basis works. Compare with my example.',
    'Show how play affects what children learn.',
    'Make a chart showing how the drag force changes with speed.',
    'Describe how an interactive simulation would work.',
    'Explain how I can change my settings.',
    'Explain how gravity works. Do not build a slider.',
  ]) assert.equal(interactive(text),false,text);
  for (const text of [
    'Show how the temperature changes. Let me change the loss rate.',
    'Show me the position and velocity as I drag the point.',
    'Please visualize this cycle with a speed slider.',
    'Build an interactive model with adjustable prices.',
    'Make an interactive animation showing how the ball moves.',
    'Explain how air drag works using an interactive simulation.',
    'Show me how it moves. I want to be able to rotate the system.',
  ]) assert.equal(interactive(text),true,text);
});

test('the diagram skill gets diagrams and data, the local curve renderer gets a mathematical function',()=>{
  const prior = [{role:'assistant',content:'The position obeys s(t) = t², with t in seconds.'}];
  for (const text of [
    'Draw a graph of y=3x+1.',
    'Please show me the graph of the function we just derived.',
    'Draw the cost graph and solve for the intersection of the two equations.',
    'Draw my position graph for a velocity 6−3t m/s for four seconds.',
    'Sketch a graph of velocity versus time.',
    'Draw the graph and show me the slope at the turning point.',
    'Show me a graph of how the amount changes over time.',
  ]) {
    assert.equal(wantsFunctionGraph(text),true,text);
    assert.equal(diagram(text),false,text);
    assert.equal(interactive(text),false,text);
  }
  assert.equal(wantsFunctionGraph('Show me the graph.'),false);
  assert.equal(wantsFunctionGraph('Show me the graph.',prior),true);
  assert.equal(diagram('Show me the graph.',prior),false);
  for (const text of [
    'Draw a flowchart of the steps in the calculation.',
    'Draw a graph of the network nodes and edges.',
    'Make a graph of data from the CSV file.',
    'Make a bar chart of sales versus costs.',
    'Make a scatter plot of the measurements over time.',
    'Make a diagram of the inputs to each function.',
  ]) {
    assert.equal(wantsFunctionGraph(text,prior),false,text);
    assert.equal(diagram(text,prior),true,text);
  }
});

test('prefer the requested resource, exercise or text even if it describes a graphic',()=>{
  for (const text of [
    'I want to understand how to plot the curve. Help me pick a first book and suggest a simulation.',
    'Which chapters should I read in what order? I want to learn to draw the graph.',
    'Write two exam questions that require graphing a function.',
    'Recommend an activity for students to explore a simulation on their own.',
    'One line I can use to ask someone to draw a timeline.',
    'Write a short email asking the author to make a chart of the data.',
    'Create a lesson plan about variable rates. Students should draw a graph showing how income changes.',
    'Translate “Draw a diagram of the model” into French.',
    'If I were to draw a diagram here, would these be the two branches?',
    'Make a file in my Garden containing every graph from the slides.',
    'No need to sketch the graphs.',
    'I dont need to sketch the plots.',
  ]) {
    assert.equal(diagram(text),false,text);
    assert.equal(interactive(text),false,text);
    assert.ok(companionExclusion(text),text);
  }
  assert.equal(requestedStudyTask('Write two exam questions using these numbers.'),'exercise');
  assert.equal(requestedStudyTask('Give me the chapter order and a simulation I can try.'),'plan');
  assert.equal(requestedStudyTask('Recommend a short activity for a pair of students.'),'activity');
  assert.equal(diagram('Write a caption and then draw the diagram here.'),true);
  assert.equal(interactive('Recommend a book. Then create an interactive model with a slider.'),true);
});

test('a diagram in the recent conversation does not own edits to unrelated prose',()=>{
  const prior = [{role:'assistant',content:'Here is the diagram of the system.'}];
  for (const text of ['Fix the derivation.', 'Add the missing details to that explanation.',
    'Make the section clearer', 'Change my list', 'Make the note more precise.']) {
    assert.equal(diagram(text,prior),false,text);
  }
  assert.equal(diagram('Make the boxes wider',prior),true);
  assert.equal(diagram('Move the label down',prior),true);
  assert.equal(diagram('Draw a diagram for the explanation',prior),true);
});
test('a discussion, a reference and a requested output can use exactly the same words',()=>{
  const prior = [{role:'assistant',content:'The curve is r(t)=3t, where t is time.'}];
  for (const text of [
    'Explain how to make an interactive model in my app.',
    'Show me how this animation works.',
    'Give me values I can use to plot the function.',
    'Show me where I can change the rate.',
    'Tell me how to draw the graph over time in my notebook.',
    'Write Python code to draw a graph of the time course.',
    'I have to plot the equation on my exam. What should I know?',
    'Show me the formula I need to draw a graph of velocity over time.',
    'Why does the author plot x vs time here?',
    'Create a table with the data from the interactive model.',
    'Give me a graph theory textbook list.',
    'Explain the physics using the interactive diagram I sent.',
    'Make the caption more legible. Text only.',
  ]) {
    assert.equal(diagram(text,prior),false,text);
    assert.equal(interactive(text,prior),false,text);
    assert.equal(wantsFunctionGraph(text,prior),false,text);
  }
  for (const text of [
    'Make a timeline without any animation.',
    'Draw the diagram. No sliders.',
    'Skip the graphs and then draw a flowchart.',
    'Draw a diagram of the toolbar with a slider and a reset button.',
    'Give me a diagram of how to use the meter.',
  ]) {
    assert.equal(diagram(text),true,text);
    assert.equal(interactive(text),false,text);
  }
  for (const text of [
    'Sketch y=x^2 for x from -3 to 3.',
    'Plot sin(x) for one period.',
    'Graph the function x squared without a slider.',
    'Draw a linear graph for 2x+1.',
    'Make a graph of y=x^3. Do it without a separate diagram.',
  ]) {
    assert.equal(wantsFunctionGraph(text),true,text);
    assert.equal(diagram(text),false,text);
    assert.equal(interactive(text),false,text);
  }
  for (const text of [
    'Draw a sine wave with a slider for the frequency.',
    'I want a slider that changes the frequency.',
    'Create a graph where I can adjust the slope.',
    'Animate a rolling ball.',
    'Build me a free fall demo where I can change the height.',
    'Show me the relationship between these variables. I should be able to move each point.',
    'Skip the plot. Build an interactive model.',
  ]) assert.equal(interactive(text),true,text);
});

test('separate a proposed task, its rationale and an independent request to do the work',()=>{
  for (const [head,expected] of [
    ['Recommend a chapter on waves','plan'],
    ['Give me a reading list','plan'],
    ['Write a practice problem on waves','exercise'],
    ['Suggest a classroom experiment on waves','activity'],
  ]) {
    for (const ending of [
      ' and tell me why you chose it',
      ' and briefly explain your reasoning',
      ' so that I can draw my own graphs',
      ' that asks the students to draw a graph',
    ]) {
      const text = head + ending;
      assert.equal(requestedStudyTask(text),expected,text);
      assert.equal(companionExclusion(text),expected,text);
      assert.equal(interactive(text),false,text);
      assert.equal(diagram(text),false,text);
    }
    for (const ending of [
      ' and explain why the frequency doubles',
      ' and also give me a worked example',
      ' and plot the displacement over time',
      ' and then show me how the wave forms',
      '. Can you explain the phase shift too?',
      '. Why does the slope have to be zero?',
    ]) {
      const text = head + ending;
      assert.equal(requestedStudyTask(text),undefined,text);
      assert.equal(companionExclusion(text),undefined,text);
    }
  }
  assert.equal(interactive('Suggest a textbook, then let me change the input with a slider.'),true);
});

test('requests to organize prerequisites differ from questions or writing about the same material',()=>{
  for (const text of [
    'I want to get into archaeology but have no idea what to read. Give me a list.',
    'Which sections of these notes should we study?',
    'What slides do I need to study to follow the example?',
    'Should I learn functions before learning derivatives?',
    'Make a complete learning map where each idea uses the previous one.',
    'Pick a textbook that derives the step response.',
    'Can you suggest a book with a worked example and a simulation for each idea?',
    'Which paper would you start with to learn how to measure drag?',
  ]) assert.equal(requestedStudyTask(text),'plan',text);
  assert.equal(requestedStudyTask('Which chapter first introduced velocity?'), 'location');
  for (const text of [
    'The paper suggests the rate doubles. Why?',
    'The lecture recommends 10 Hz. Why go that high?',
    'Which theory first explained this in these books?',
    'Write me an intuitive textbook chapter about drag. You can pick the topic order.',
    'I learn faster with a learning map, why is that?',
    'What do you think of this reading order? Explain your reasoning.',
    'I have a reading plan, but can you compare drag and lift in detail?',
    'Should I read this book as a critique of imperialism?',
    'Should we take the readings before or after switch-on?',
  ]) assert.equal(requestedStudyTask(text),undefined,text);
});
