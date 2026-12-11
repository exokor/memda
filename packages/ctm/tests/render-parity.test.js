'use strict';

// Option C (Phase 0 — the render-parity gate the redesign requires BEFORE folding
// renderers). The structured-capture cards are already unified: both the Review
// page (MR.renderReviewMsg) and the Conversation tab (MR.renderConversationEvent →
// _cardElFromHtml) build each card from the SAME primitive, MR.renderMetaCardHtml.
// This test LOCKS that: every known structured kind must render through the shared
// card markup, so the two surfaces can never silently drift. Folding the separate
// public/js/memda-session.js chat renderer onto this same primitive is the remaining
// Option C work and is tracked separately.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const rendererPath = path.resolve(__dirname, '../public/js/message-renderer.js');
delete require.cache[rendererPath];
const MR = require(rendererPath);

const TS = '2026-06-19T10:00:00.000Z';
const KIND_FIXTURES = [
  { kind: 'reasoning', text: '[Reasoning]\nthinking it through', meta: {} },
  { kind: 'tool_call', text: '[Tool: Bash]', meta: { tool: 'Bash', callId: 'c1', argsPreview: 'ls -la' } },
  { kind: 'tool_result', text: '[Tool result: Bash]\nok', meta: { tool: 'Bash', callId: 'c1' } },
  { kind: 'shell', text: '[Shell] npm test', meta: { command: 'npm test', callId: 'c2' } },
  { kind: 'patch', text: '[Patch] a.js', meta: { files: ['a.js'] } },
  { kind: 'web_search', text: '[Web search] xterm reflow', meta: { query: 'xterm reflow' } },
  { kind: 'compact_boundary', text: '[Conversation compacted]', meta: { trigger: 'auto' } },
  { kind: 'compact_summary', text: 'Summary of earlier work.', meta: {} },
];

function fixtureMessage(f) {
  return { role: 'system', text: f.text, timestamp: TS, metadata: { v: 1, kind: f.kind, ...f.meta } };
}

test('every structured kind renders a non-empty shared card via renderMetaCardHtml', () => {
  for (const f of KIND_FIXTURES) {
    const card = MR.renderMetaCardHtml(fixtureMessage(f), 0);
    assert.ok(typeof card === 'string' && card.trim().length > 0, `kind ${f.kind} produced a card`);
  }
});

test('the Review path embeds the SAME shared card markup (no fork)', () => {
  // renderReviewMsg builds its card from renderMetaCardHtml — so the exact shared
  // card string must appear in the Review output. If a future change forks the
  // Review renderer off the shared primitive, this fails.
  for (const f of KIND_FIXTURES) {
    const m = fixtureMessage(f);
    const card = MR.renderMetaCardHtml(m, 0);
    const review = MR.renderReviewMsg(m, 0);
    assert.ok(review.includes(card), `Review embeds the shared card for kind ${f.kind}`);
  }
});

test('MR.formatMsgText is a safe shared markdown primitive for the Memda chat fold', () => {
  // memda-session.js renderMarkdown now delegates to MR.formatMsgText so the chat
  // body and the Conversation tab render markdown identically. Lock the contract
  // the fold relies on: plain text survives, and a [Tool: X] marker becomes a
  // tool-badge (the observable superset feature over Memda's old renderMarkdown).
  const plain = MR.formatMsgText('hello **world**');
  assert.ok(/hello/.test(plain), 'plain text preserved');
  const badge = MR.formatMsgText('ran [Tool: Bash] just now');
  assert.ok(/tool-badge/.test(badge), '[Tool: X] renders as a tool-badge span');
  assert.ok(/Bash/.test(badge), 'tool name preserved in the badge');
  assert.equal(MR.formatMsgText(''), '', 'empty in → empty out');
});

test('both surfaces classify each structured kind identically (single classifier)', () => {
  // classifyMessage is the one classifier both renderReviewMsg and
  // renderConversationEvent consult, so a kind cannot be a card on one surface and
  // legacy text on the other.
  const expected = {
    reasoning: 'thinking', tool_call: 'tool-card', tool_result: 'tool-card-result',
    shell: 'tool-card', patch: 'tool-card', web_search: 'tool-card',
    compact_boundary: 'compact-boundary', compact_summary: 'compact-summary',
  };
  for (const f of KIND_FIXTURES) {
    const m = fixtureMessage(f);
    assert.equal(MR.classifyMessage(m, m.text, false), expected[f.kind], `classify ${f.kind}`);
  }
});
