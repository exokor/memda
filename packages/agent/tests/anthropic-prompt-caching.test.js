'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { applyAnthropicPromptCaching } = require('../llm/anthropic');

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

test('places breakpoints on system, last tool, and last message block', () => {
  const out = applyAnthropicPromptCaching({
    model: 'claude-sonnet-4-6',
    system: 'You are an agent.',
    tools: [
      { name: 'read_file', input_schema: { type: 'object' } },
      { name: 'edit_file', input_schema: { type: 'object' } },
    ],
    messages: [
      { role: 'user', content: 'do the task' },
    ],
  });

  assert.deepEqual(out.system, [
    { type: 'text', text: 'You are an agent.', cache_control: { type: 'ephemeral' } },
  ]);
  assert.equal(out.tools[0].cache_control, undefined);
  assert.deepEqual(out.tools[1].cache_control, { type: 'ephemeral' });
  assert.deepEqual(out.messages[0].content, [
    { type: 'text', text: 'do the task', cache_control: { type: 'ephemeral' } },
  ]);
});

test('slides the message breakpoint: only the LAST message carries cache_control', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'task' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] },
  ];
  const out = applyAnthropicPromptCaching({ messages });

  assert.equal(out.messages[0].content[0].cache_control, undefined);
  assert.equal(out.messages[1].content[0].cache_control, undefined);
  assert.deepEqual(out.messages[2].content[0].cache_control, { type: 'ephemeral' });
});

test('strips stale breakpoints from earlier turns (never exceeds the 4-breakpoint API limit)', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'task', cache_control: { type: 'ephemeral' } }] },
    { role: 'user', content: [{ type: 'text', text: 'follow-up' }] },
  ];
  const out = applyAnthropicPromptCaching({
    system: [
      { type: 'text', text: 'stable', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'also stable' },
    ],
    messages,
  });

  const breakpoints = [];
  for (const block of out.system) if (block.cache_control) breakpoints.push(block);
  for (const msg of out.messages) {
    for (const block of msg.content) if (block.cache_control) breakpoints.push(block);
  }
  assert.equal(breakpoints.length, 2); // system last block + last message only
  assert.equal(out.system[0].cache_control, undefined);
  assert.deepEqual(out.system[1].cache_control, { type: 'ephemeral' });
  assert.equal(out.messages[0].content[0].cache_control, undefined);
});

test('never mutates caller objects (loop reuses message objects across turns)', () => {
  const messages = deepFreeze([
    { role: 'user', content: 'task' },
    { role: 'user', content: [{ type: 'text', text: 'more' }] },
  ]);
  const tools = deepFreeze([{ name: 'read_file', input_schema: { type: 'object' } }]);

  const out = applyAnthropicPromptCaching({ system: 'sys', tools, messages });
  assert.deepEqual(out.messages[1].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(messages[1].content[0].cache_control, undefined);
  assert.equal(tools[0].cache_control, undefined);
});

test('turn N+1 prefix is byte-identical to turn N request (append-only property)', () => {
  const turnN = [
    { role: 'user', content: [{ type: 'text', text: 'task' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'glob', input: { pattern: '*' } }] },
  ];
  const outN = applyAnthropicPromptCaching({ system: 'sys', messages: turnN });

  const turnN1 = [...turnN, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.js' }] }];
  const outN1 = applyAnthropicPromptCaching({ system: 'sys', messages: turnN1 });

  // Everything except the (previous) last message must serialize identically,
  // and the moved breakpoint is the only difference on that message.
  assert.equal(JSON.stringify(outN1.system), JSON.stringify(outN.system));
  assert.equal(JSON.stringify(outN1.messages[0]), JSON.stringify(outN.messages[0]));
  const prevLastWithoutBreakpoint = JSON.parse(JSON.stringify(outN.messages[1]));
  delete prevLastWithoutBreakpoint.content[0].cache_control;
  assert.equal(JSON.stringify(outN1.messages[1]), JSON.stringify(prevLastWithoutBreakpoint));
});

test('pins the explicit stable system prefix while leaving volatile retrieval outside the cache breakpoint', () => {
  const stable = 'You are MEMDA. Follow the durable operating policy.';
  const first = applyAnthropicPromptCaching({
    system: `${stable}\n\n## Retrieved context\nProject A is active.`,
    cacheStableSystem: stable,
    messages: [{ role: 'user', content: 'What should I do next?' }],
  });
  const second = applyAnthropicPromptCaching({
    system: `${stable}\n\n## Retrieved context\nProject B supersedes Project A.`,
    cacheStableSystem: stable,
    messages: [{ role: 'user', content: 'What should I do next?' }],
  });

  assert.equal(first.cacheStableSystem, undefined, 'internal cache metadata never reaches Anthropic');
  assert.equal(first.system.length, 2);
  assert.deepEqual(first.system[0], {
    type: 'text', text: stable, cache_control: { type: 'ephemeral' },
  });
  assert.equal(first.system[1].cache_control, undefined);
  assert.match(first.system[1].text, /Project A/);
  assert.equal(JSON.stringify(second.system[0]), JSON.stringify(first.system[0]));
  assert.match(second.system[1].text, /Project B/);
});

test('skips uncacheable terminal blocks (thinking, empty text)', () => {
  const out = applyAnthropicPromptCaching({
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] }],
  });
  assert.equal(out.messages[0].content[0].cache_control, undefined);

  const out2 = applyAnthropicPromptCaching({
    messages: [{ role: 'user', content: [{ type: 'text', text: '' }] }],
  });
  assert.equal(out2.messages[0].content[0].cache_control, undefined);

  const out3 = applyAnthropicPromptCaching({ system: '', messages: [] });
  assert.equal(out3.system, '');
});
