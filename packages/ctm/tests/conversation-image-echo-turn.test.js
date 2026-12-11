'use strict';

// Regression: a genuinely-answered prompt rendered as "no response yet" with its
// assistant reply orphaned under a BLANK turn header.
//
// Root cause: CTM's structured row store used to flatten a user message's image
// content block to a bare "[Image: source: /path]" text row and persist it as
// its OWN user row, directly after the human's text prompt. Both turn-boundary
// predicates (the Conversation tab's MR.isConversationPromptEvent and the
// Review tab's groupMessagesIntoTurns / _isPromptItem) treated that echo row as
// a fresh prompt, opening a SECOND turn. The assistant reply then attached to
// the echo turn — which renders to nothing in the header (blank) — while the
// real human prompt above was left with an empty response group ("no response
// yet").
//
// The fix moved upstream:
// image-echo rows are now dropped at ingest
// (packages/shared/conversation-admission.js) — they never reach the client at all — so
// the client-side "is this text an image-metadata-only echo" guard
// (_isImageMetadataOnlyUserText, the image-echo guard) was
// deleted from message-renderer.js/stream-view.js along with it. A record that
// carries a wire `kind` (durable, post-ingest) is routed by
// kind==='user_prompt' && provenance==='human' alone — never by
// sniffing its text — so an echo row literally cannot reach this predicate
// once it is typed. The only residual window is a KIND-LESS live-tail event
// (the one remaining text-tier fallback); this suite documents that the
// echo row is no longer specially excluded there either, since ingest is now
// the single source of truth for "is this a prompt".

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

// The image-echo row shape: a human prompt carrying [Image #N] tokens, the raw
// image-source echo row, and the assistant reply grouped under the prompt.
const HUMAN_TEXT = '[Image #3] [Image #4] use these two, thanks';
const IMAGE_ECHO = '[Image: source: /Users/example/.memda/data/images/a1b2c3d4.jpg]\n'
  + '[Image: source: /Users/example/.memda/data/images/e5f6a7b8.jpg]';
const ASSISTANT_TEXT = "Got the details from the screenshots — let me update the layout "
  + "and run it through now.";

function userEvent(text) { return { type: 'user', data: { type: 'user', text } }; }

// ── Conversation tab: MR.isConversationPromptEvent (kind-less fallback) ─────
test('isConversationPromptEvent: human text is a prompt boundary', () => {
  assert.equal(MR.isConversationPromptEvent(userEvent(HUMAN_TEXT)), true, 'human text is a prompt');
});

test('isConversationPromptEvent: a genuine image prompt still starts a turn', () => {
  assert.equal(MR.isConversationPromptEvent(userEvent('[Image #1: /Users/example-x/a.png]')), true);
  assert.equal(MR.isConversationPromptEvent(userEvent('look at this ' + IMAGE_ECHO)), true, 'human text mixed with an image-source token still reads as a prompt');
});

test('isConversationPromptEvent: a kind-carrying context_note echo can never look like a prompt, regardless of text', () => {
  // Kind/provenance decided once, at ingest — the client never
  // re-derives "is this a prompt" from text for a kind-carrying record. An
  // image-echo row that somehow still reached the client with kind stamped
  // (any kind other than user_prompt/human) is excluded by the field check
  // alone, never by sniffing IMAGE_ECHO's text.
  const echoAsContextNote = { type: 'stream-event', data: { kind: 'context_note', provenance: 'harness_context', type: 'user', text: IMAGE_ECHO } };
  assert.equal(MR.isConversationPromptEvent(echoAsContextNote), false);
});

// ── Review tab: MR.buildTurns (kind-carrying — the durable/normal case) ─────
test('buildTurns: a kind-carrying image-echo row cannot occur (dropped at ingest); a plain human prompt still groups its response correctly', () => {
  const records = [
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: HUMAN_TEXT, turnId: 't1', timestamp: '2026-06-21T20:07:00.000Z' },
    { kind: 'assistant_final', role: 'assistant', text: ASSISTANT_TEXT, turnId: 't1', timestamp: '2026-06-21T20:08:24.000Z' },
  ];
  const turns = MR.buildTurns(records, { runtimeLive: false, latestTurnId: 't1', importState: 'in_sync', sessionId: 'sess-echo' });
  assert.equal(turns.length, 1, 'exactly one human prompt turn');
  assert.equal(turns[0].prompt.text, HUMAN_TEXT);
  assert.equal(turns[0].responses.length, 1);
  assert.equal(turns[0].responses[0].text, ASSISTANT_TEXT, 'the assistant reply is grouped under the human prompt, not orphaned');
});

test('buildTurns: kind-less fallback — the echo row is no longer specially excluded (ingest owns that now)', () => {
  // Documents the deliberate behavior change: with the client-side guard
  // retired, a kind-less echo row (the narrow live-tail race window before a
  // row becomes durable) DOES open a second turn, same as any other kind-less
  // user-role text. This is accepted because durable/kind-carrying rows never
  // hit this path at all (ingest drops the echo before it is ever typed).
  const messages = [
    { role: 'user', text: HUMAN_TEXT, timestamp: '2026-06-21T20:07:00.000Z' },
    { role: 'user', text: IMAGE_ECHO, timestamp: '2026-06-21T20:07:01.000Z' },
    { role: 'assistant', text: ASSISTANT_TEXT, timestamp: '2026-06-21T20:08:24.000Z' },
  ];
  const turns = MR.buildTurns(messages, {});
  const realTurns = turns.filter(t => t.type === 'turn');
  assert.equal(realTurns.length, 2, 'kind-less: the echo row now opens its own (short-lived, pre-durable) turn');
  assert.equal(realTurns[0].prompt.text, HUMAN_TEXT);
});
