'use strict';

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');

const {
  projectSessionMessagesPage,
  applyConversationCompactionToPage,
} = require('../lib/session-messages-projection');

let savedFlag;
before(() => { savedFlag = process.env.CTM_MSG_STABLE_ID; });
after(() => {
  if (savedFlag === undefined) delete process.env.CTM_MSG_STABLE_ID;
  else process.env.CTM_MSG_STABLE_ID = savedFlag;
});

const BASE = [
  { role: 'user', text: 'run the tests', timestamp: '2026-06-19T10:00:00.000Z', uuid: 'U1', parentUuid: 'P0' },
  { role: 'assistant', text: 'on it', timestamp: '2026-06-19T10:00:05.000Z', uuid: 'U2', parentUuid: 'P1' },
];

test('projectSessionMessagesPage stamps a stable id on every served message (default on)', () => {
  delete process.env.CTM_MSG_STABLE_ID;
  const out = projectSessionMessagesPage({ baseMessages: BASE });
  assert.ok(out.messages.length === 2);
  assert.ok(out.messages.every(m => typeof m.id === 'string' && m.id.length > 0), 'every message has an id');
  assert.equal(new Set(out.messages.map(m => m.id)).size, 2, 'ids unique');
});

test('the same message content yields the same id across two projections', () => {
  delete process.env.CTM_MSG_STABLE_ID;
  const a = projectSessionMessagesPage({ baseMessages: BASE });
  const b = projectSessionMessagesPage({ baseMessages: BASE });
  assert.deepEqual(b.messages.map(m => m.id), a.messages.map(m => m.id));
});

test('CTM_MSG_STABLE_ID=0 opts out (no id stamped) for a conservative fallback', () => {
  process.env.CTM_MSG_STABLE_ID = '0';
  const out = projectSessionMessagesPage({ baseMessages: BASE });
  assert.ok(out.messages.every(m => !('id' in m)), 'no id when disabled');
});

test('budget-compacted conversation pages stamp an id on every row, including the omission summary', () => {
  delete process.env.CTM_MSG_STABLE_ID;
  // Activity rows are no longer represented by synthetic durable-history
  // summaries. The responsive page budget still synthesizes an omission row,
  // and that row must participate in the same stable-ID contract.
  const base = [
    { role: 'user', text: 'do the work', timestamp: '2026-06-19T10:00:00.000Z', uuid: 'U1' },
    { role: 'assistant', text: 'step one', timestamp: '2026-06-19T10:00:01.000Z', uuid: 'U2' },
    { role: 'user', text: 'continue', timestamp: '2026-06-19T10:00:02.000Z', uuid: 'U3' },
    { role: 'assistant', text: 'step two', timestamp: '2026-06-19T10:00:03.000Z', uuid: 'U4' },
    { role: 'assistant', text: 'all done', timestamp: '2026-06-19T10:00:04.000Z', uuid: 'U5' },
  ];
  const resp = applyConversationCompactionToPage(
    { messages: base, total: base.length },
    { compactConversation: true, maxMessages: 3 },
  );
  assert.equal(resp.conversationCompact.summaryMessages, 0, 'retired activity summaries stay retired');
  assert.ok(resp.conversationBudget && resp.conversationBudget.omittedMessages > 0, 'the page budget omitted rows');
  assert.ok(resp.messages.some((message) => message.metadata?.sourceKind === 'ctm-page-budget-summary'),
    'a budget omission summary was produced');
  assert.ok(resp.messages.every(m => typeof m.id === 'string' && m.id.length > 0), 'every compacted row has an id');
  assert.equal(new Set(resp.messages.map(m => m.id)).size, resp.messages.length, 'ids unique');
});
