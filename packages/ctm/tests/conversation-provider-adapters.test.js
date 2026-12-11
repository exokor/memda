'use strict';

// messagesToDurableItems owns turn ownership (the human prompt's turn id is
// carried forward), reasoning durability, the one-per-entry hidden-reasoning
// collapse, and the single activity line per assistant entry.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  messageIdentity,
  messagesToDurableItems,
  sourcePositionKey,
} = require('../lib/conversation-provider-adapters');
const { reasoningMessage, toolCallMessage, shellMessage } = require('../lib/structured-capture');
const {
  MAX_REASONING_BYTES,
} = require('@memda/shared/conversation-admission');

const SESSION = 'ctm-session-1';

test('sourcePositionKey matches durable positions across main and backup member order', () => {
  const timestamp = '2026-09-19T00:00:00.000Z';
  const mainMessages = [
    { ...userMessage('Prompt line 1', 'human', { uuid: 'prompt-1', timestamp }), sourceSeq: 10 },
    { role: 'assistant', text: 'Reply line 2', uuid: 'reply-2', timestamp, sourceSeq: 20 },
  ];
  const backupMessages = [
    { ...userMessage('Prompt line 1 backup', 'human', { uuid: 'backup-1', timestamp }), sourceSeq: 10 },
  ];
  const main = items(mainMessages, { memberOrder: 1 });
  const backup = items(backupMessages, { memberId: 'file.jsonl.bak', memberOrder: 0 });
  const promptIdentity = messageIdentity(mainMessages[0], 0).semanticMessageKey;
  const replyIdentity = messageIdentity(mainMessages[1], 1).semanticMessageKey;
  const backupIdentity = messageIdentity(backupMessages[0], 0).semanticMessageKey;

  assert.equal(sourcePositionKey({ timestamp, memberOrder: 1, sourceSeq: 10, semanticKey: promptIdentity }), main[0].positionKey);
  assert.equal(sourcePositionKey({ timestamp, memberOrder: 1, sourceSeq: 20, semanticKey: replyIdentity }), main[1].positionKey);
  assert.equal(sourcePositionKey({ timestamp, memberOrder: 0, sourceSeq: 10, semanticKey: backupIdentity }), backup[0].positionKey);
  assert.ok(main[0].positionKey < main[1].positionKey, 'source sequence orders lines within a member');
  assert.ok(backup[0].positionKey < main[0].positionKey, 'backup member order precedes the main member');
});

test('sourcePositionKey rejects invalid timestamp, offset, and source coordinates', () => {
  assert.equal(typeof sourcePositionKey, 'function');
  const valid = { timestamp: '2026-09-19T00:00:00.000Z', sourceSeq: 0, semanticKey: 'event' };
  for (const input of [
    { ...valid, timestamp: 'yesterday' },
    { ...valid, timestamp: '2026-09-19T00:00:00+25:00' },
    { ...valid, timestamp: '2026-09-19T00:00:00' },
    { ...valid, sourceSeq: -1 },
    { ...valid, sourceSeq: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, memberOrder: 2 },
    { ...valid, semanticKey: '  ' },
  ]) assert.throws(() => sourcePositionKey(input), TypeError);
});

function items(messages, options = {}) {
  return messagesToDurableItems(messages, {
    provider: 'claude',
    canonicalSessionId: SESSION,
    memberId: 'file.jsonl',
    memberOrder: 1,
    ...options,
  });
}

function userMessage(text, provenance, extra = {}) {
  return {
    role: 'user',
    text,
    provenance,
    timestamp: extra.timestamp || '2026-09-19T00:00:00.000Z',
    metadata: { provenance, ...(extra.metadata || {}) },
    ...(extra.uuid ? { uuid: extra.uuid } : {}),
  };
}

test('a human prompt mints the turn and every later item inherits it', () => {
  const out = items([
    { role: 'assistant', text: 'Preamble before any prompt.', uuid: 'a0', timestamp: '2026-09-19T00:00:00.000Z' },
    userMessage('First ask', 'human', { uuid: 'u1' }),
    { role: 'assistant', text: 'Working on it.', uuid: 'a1', terminal: false, timestamp: '2026-09-19T00:00:01.000Z' },
    { role: 'assistant', text: 'Done.', uuid: 'a2', timestamp: '2026-09-19T00:00:02.000Z' },
    userMessage('Second ask', 'human', { uuid: 'u2' }),
    { role: 'assistant', text: 'Done again.', uuid: 'a3', timestamp: '2026-09-19T00:00:03.000Z' },
  ]);
  const byText = new Map(out.map((item) => [item.text, item]));
  assert.equal(byText.get('Preamble before any prompt.').turnId, 'setup');
  const turn1 = byText.get('First ask').turnId;
  const turn2 = byText.get('Second ask').turnId;
  assert.notEqual(turn1, 'setup');
  assert.notEqual(turn1, turn2);
  assert.equal(byText.get('Working on it.').turnId, turn1);
  assert.equal(byText.get('Working on it.').kind, 'assistant_progress');
  assert.equal(byText.get('Done.').turnId, turn1);
  assert.equal(byText.get('Done again.').turnId, turn2);
});

// ownership by POSITION. The store's human prompts are handed in sorted
// by position_key; a slice item with no human prompt of its own in the slice is
// owned by the newest STORED prompt that precedes it, never by the session's
// newest prompt outright. That is the defect this pins: a subagent
// transcript was filed under a prompt minted later because the
// carry was "latest prompt at ingest time".
test('storedHumanTurns files a slice item under the newest stored prompt that PRECEDES it by position', () => {
  const storedHumanTurns = [
    { turnId: 'turn-A', positionKey: '0:2026-09-19T01:00:00.000Z:source:00000001:00000000000000000000:aaaaaaaaaaaaaaaa' },
    { turnId: 'turn-B', positionKey: '0:2026-09-19T03:00:00.000Z:source:00000001:00000000000000000010:bbbbbbbbbbbbbbbb' },
  ];
  const out = items([
    { role: 'assistant', text: 'Before any prompt.', uuid: 's0', timestamp: '2026-09-19T00:30:00.000Z' },
    { role: 'assistant', text: 'Between A and B.', uuid: 's1', timestamp: '2026-09-19T02:00:00.000Z' },
    { role: 'assistant', text: 'After B.', uuid: 's2', timestamp: '2026-09-19T04:00:00.000Z' },
  ], { storedHumanTurns });
  const byText = new Map(out.map((item) => [item.text, item]));
  assert.equal(byText.get('Before any prompt.').turnId, 'setup');
  assert.equal(byText.get('Between A and B.').turnId, 'turn-A', 'a subagent row from the middle of the session belongs to the prompt it followed');
  assert.equal(byText.get('After B.').turnId, 'turn-B');
});

test('a human prompt inside the slice owns what follows it in file order, ahead of any stored prompt', () => {
  const storedHumanTurns = [
    { turnId: 'turn-A', positionKey: '0:2026-09-19T01:00:00.000Z:source:00000001:00000000000000000000:aaaaaaaaaaaaaaaa' },
  ];
  const out = items([
    { role: 'assistant', text: 'Mid-turn tail of A.', uuid: 's0', timestamp: '2026-09-19T02:00:00.000Z' },
    userMessage('Fresh ask', 'human', { uuid: 'u1', timestamp: '2026-09-19T05:00:00.000Z' }),
    { role: 'assistant', text: 'Answer to fresh ask.', uuid: 's1', timestamp: '2026-09-19T05:00:01.000Z' },
  ], { storedHumanTurns });
  const byText = new Map(out.map((item) => [item.text, item]));
  assert.equal(byText.get('Mid-turn tail of A.').turnId, 'turn-A');
  const fresh = byText.get('Fresh ask').turnId;
  assert.notEqual(fresh, 'turn-A');
  assert.equal(byText.get('Answer to fresh ask.').turnId, fresh);
  const orphan = items([{ role: 'assistant', text: 'Orphan.', uuid: 'a0' }]);
  assert.equal(orphan[0].turnId, 'setup', 'no stored prompt and no slice prompt is the setup group');
});

// _batchOwnerBefore is the defensive fallback between
// _storedOwnerAt and 'setup' — a human prompt already appended to THIS
// batch's result owns a later item even with no storedHumanTurns at all.
test('a batch of [human prompt, reasoning, final] with no storedHumanTurns files both assistant items under the prompt', () => {
  const out = items([
    userMessage('One ask', 'human', { uuid: 'u1', timestamp: '2026-09-19T00:00:00.000Z' }),
    reasoningMessage({ provider: 'claude', text: 'thinking it through', timestamp: '2026-09-19T00:00:01.000Z' }),
    { role: 'assistant', text: 'Final answer.', uuid: 'a1', timestamp: '2026-09-19T00:00:02.000Z' },
  ], { storedHumanTurns: [] });
  const byText = new Map(out.map((item) => [item.text, item]));
  const prompt = byText.get('One ask');
  assert.notEqual(prompt.turnId, 'setup');
  const reasoning = out.find((item) => item.kind === 'assistant_reasoning');
  assert.equal(reasoning.turnId, prompt.turnId, 'the reasoning row carries the prompt\'s turn id');
  assert.equal(byText.get('Final answer.').turnId, prompt.turnId, 'the final row carries the prompt\'s turn id');
});

test('a batch of only an assistant item with no stored turns is still setup (unchanged behavior)', () => {
  const out = items([
    { role: 'assistant', text: 'Solo assistant row.', uuid: 'a0', timestamp: '2026-09-19T00:00:00.000Z' },
  ], { storedHumanTurns: [] });
  assert.equal(out[0].turnId, 'setup');
});

test('a non-human user row is stored as a typed context_note, not dropped and not a turn start', () => {
  const out = items([
    userMessage('First ask', 'human', { uuid: 'u1' }),
    userMessage('Another Claude session sent a message: rebase please', 'peer', { uuid: 'u2' }),
  ]);
  assert.equal(out.length, 2);
  const [prompt, note] = out;
  assert.equal(prompt.kind, 'user_prompt');
  assert.equal(prompt.provenance, 'human');
  assert.equal(note.kind, 'context_note');
  assert.equal(note.provenance, 'peer');
  assert.equal(note.turnId, prompt.turnId, 'a relay belongs to the turn it interrupted');
});

test('reasoning rows become assistant_reasoning and encrypted ones collapse to one reasoning_hidden', () => {
  const out = items([
    userMessage('Go', 'human', { uuid: 'u1' }),
    reasoningMessage({ provider: 'claude', text: 'first thought', timestamp: '2026-09-19T00:00:01.000Z' }),
    reasoningMessage({ provider: 'claude', encrypted: true, timestamp: '2026-09-19T00:00:02.000Z' }),
    reasoningMessage({ provider: 'claude', encrypted: true, timestamp: '2026-09-19T00:00:03.000Z' }),
    { role: 'assistant', text: 'Done.', uuid: 'a1', timestamp: '2026-09-19T00:00:04.000Z' },
  ]);
  const kinds = out.map((item) => item.kind);
  assert.deepEqual(kinds, ['user_prompt', 'assistant_reasoning', 'reasoning_hidden', 'assistant_final']);
  const reasoning = out[1];
  assert.match(reasoning.text, /first thought/);
  assert.equal(reasoning.provenance, '');
  assert.equal(out[2].text, '');
  assert.equal(out[1].turnId, out[0].turnId);
});

test('two assistant entries separated only by tool calls each keep their own reasoning_hidden', () => {
  const out = items([
    userMessage('Go', 'human', { uuid: 'u1' }),
    reasoningMessage({ provider: 'claude', encrypted: true, timestamp: '2026-09-19T00:00:01.000Z' }),
    toolCallMessage({ provider: 'claude', tool: 'Read', callId: 'c1', timestamp: '2026-09-19T00:00:02.000Z' }),
    reasoningMessage({ provider: 'claude', encrypted: true, timestamp: '2026-09-19T00:00:03.000Z' }),
    toolCallMessage({ provider: 'claude', tool: 'Bash', callId: 'c2', timestamp: '2026-09-19T00:00:04.000Z' }),
    { role: 'assistant', text: 'Done.', uuid: 'a1', timestamp: '2026-09-19T00:00:05.000Z' },
  ]);
  assert.equal(out.filter((i) => i.kind === 'reasoning_hidden').length, 2);
});

// Tool calls are never durable conversation rows (user ruling): no
// activity_summary, no names, no counts, no arguments. The rows are simply not
// part of the conversation the store keeps.
test('tool rows yield no durable item at all', () => {
  const out = items([
    userMessage('Go', 'human', { uuid: 'u1' }),
    toolCallMessage({ provider: 'claude', tool: 'Read', callId: 'c1', args: { file_path: '/secret/path' }, timestamp: '2026-09-19T00:00:01.000Z' }),
    toolCallMessage({ provider: 'claude', tool: 'Read', callId: 'c2', args: { file_path: '/secret/other' }, timestamp: '2026-09-19T00:00:02.000Z' }),
    shellMessage({ provider: 'claude', command: ['rm', '-rf', '/secret'], callId: 'c3', timestamp: '2026-09-19T00:00:03.000Z' }),
    { role: 'assistant', text: 'Done.', uuid: 'a1', timestamp: '2026-09-19T00:00:04.000Z' },
  ]);
  assert.deepEqual(out.map((i) => i.kind), ['user_prompt', 'assistant_final']);
  assert.ok(!out.some((i) => /tool call|secret|rm -rf|file_path/.test(i.text)));
  const toolsOnly = items([
    userMessage('Go', 'human', { uuid: 'u1' }),
    ...Array.from({ length: 200 }, (_, i) => toolCallMessage({ provider: 'claude', tool: `T${i}`, callId: `c${i}`, timestamp: '2026-09-19T00:00:01.000Z' })),
  ]);
  assert.deepEqual(toolsOnly.map((i) => i.kind), ['user_prompt'], 'a tool-only entry leaves only the prompt');
});

test('an oversize thinking block is capped, never dropped', () => {
  // structured-capture caps at 8192 CHARACTERS then prepends '[Reasoning]\n',
  // so the part is over the 8192-BYTE admission cap: it used to be rejected as
  // text_too_large and the row vanished entirely.
  const out = items([
    userMessage('Go', 'human', { uuid: 'u1' }),
    reasoningMessage({ provider: 'claude', text: 'x'.repeat(9000), timestamp: '2026-09-19T00:00:01.000Z' }),
  ]);
  const reasoning = out.filter((i) => i.kind === 'assistant_reasoning');
  assert.equal(reasoning.length, 1, 'the reasoning row must survive');
  assert.ok(Buffer.byteLength(reasoning[0].text, 'utf8') <= MAX_REASONING_BYTES);
  assert.match(reasoning[0].text, /\[…truncated\]$/);
  assert.equal(out.filter((i) => i.kind === 'reasoning_hidden').length, 0);
});

test('a multi-byte oversize thinking block is cut on a codepoint boundary', () => {
  const out = items([
    userMessage('Go', 'human', { uuid: 'u1' }),
    reasoningMessage({ provider: 'claude', text: '🙂'.repeat(5000), timestamp: '2026-09-19T00:00:01.000Z' }),
  ]);
  const reasoning = out.find((i) => i.kind === 'assistant_reasoning');
  assert.ok(Buffer.byteLength(reasoning.text, 'utf8') <= MAX_REASONING_BYTES);
  assert.doesNotMatch(reasoning.text, /�/, 'no replacement char from a split surrogate pair');
});
