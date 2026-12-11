'use strict';
// · LATEST REPLY is the tail's last REAL answer (`final:true` / kind `assistant_final`);
// · a compaction summary is machine context — it folds into the strip and renders in place as the
// "Compacted context" divider, never as LATEST REPLY and never as the generic hidden "System" card;
// · the projection keeps the structured `metadata.kind:'compact_summary'` identity the divider needs.

const { test } = require('node:test');
const assert = require('node:assert/strict');

// The renderer's own globals, exactly as tests/turn-activity-fold.test.js sets them up.
if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const { installDocument } = require('./helpers/mr-dom-shim');
installDocument();

// The predicate is the fold's ONLY classifier, and both are browser globals at runtime
// (public/index.html loads message-origin.js immediately before turn-activity-fold.js).
const MessageOrigin = require('../public/js/core/message-origin.js');
Object.assign(globalThis, MessageOrigin);
const TurnActivityFold = require('../public/js/core/turn-activity-fold.js');
globalThis.TurnActivityFold = TurnActivityFold;

delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');
const { projectSessionMessagesPage } = require('../lib/session-messages-projection');

const { foldTurnActivity } = TurnActivityFold;

const at = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-01-15T00:00:00.000Z');
// The agent's final-reply stamp and the later compaction-summary stamp it folds into.
const T_FINAL = Date.parse('2026-01-15T00:05:00.000Z');
const T_SUMMARY = Date.parse('2026-01-15T00:20:00.000Z');

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────────

function ctxEntry(record) { return { type: 'context', record }; }
function respEntry(record) { return { type: 'responses', record }; }

/** The agent's real answer, as the projection/read path emits it (`final:true`, kind assistant_final). */
function finalRecord(extra) {
  return Object.assign({
    role: 'assistant', kind: 'assistant_final', final: true, msgIdx: 2,
    text: 'The two failed landing notices are explained by the retry that never ran.',
    createdAtMs: T_FINAL, timestamp: at(T_FINAL),
  }, extra);
}

/** The compaction summary: kind assistant_context_summary + the structured capture the divider reads. */
function summaryRecord(extra) {
  return Object.assign({
    role: 'assistant', kind: 'assistant_context_summary', msgIdx: 3,
    text: 'This session is being continued from a previous conversation that ran out of context.',
    createdAtMs: T_SUMMARY, timestamp: at(T_SUMMARY),
    metadata: { v: 1, kind: 'compact_summary', provider: 'claude' },
  }, extra);
}

function peerNote(text, extra) {
  return Object.assign({
    role: 'user', kind: 'context_note', provenance: 'peer', text,
    createdAtMs: T0, timestamp: at(T0),
  }, extra);
}

const CROSS_SESSION = (name) => `<cross-session-message from="uds:/tmp/x.sock" from-name="${name}">hello</cross-session-message>`;

// ── ──────────────────────────────────────────────────────────────────────────────────────────

test('a summary after the final is never LATEST REPLY — the final keeps the label', () => {
  const note = ctxEntry(peerNote(CROSS_SESSION('peer-manager-db'), { stableKey: 'n1', msgIdx: 1 }));
  const final = respEntry(finalRecord());
  const summary = ctxEntry(summaryRecord());
  const entries = [note, final, summary];

  const out = foldTurnActivity(entries, { enabled: true });

  assert.equal(out.length, 2, 'one strip + the latest reply');
  assert.equal(out[0].type, 'activity');
  assert.deepEqual(out[0].members, [note, summary], 'the summary is a strip member, in place');
  assert.equal(out[1].latestReply, true);
  assert.equal(out[1].record, final.record, 'LATEST REPLY is the assistant_final');
  assert.equal(out[1].record.kind, 'assistant_final');
  assert.equal(entries[2].record.latestReply, undefined, 'the summary record is never mutated');
});

test('a tail whose only response is a summary yields NO latest reply', () => {
  // Defensive: even handed a summary as a `responses` entry (the pre-change bucketing), the fold must
  // not label it LATEST REPLY — it stays inside the strip.
  const note = ctxEntry(peerNote(CROSS_SESSION('peer-manager-db'), { stableKey: 'n2', msgIdx: 1 }));
  const summary = respEntry(summaryRecord());
  const entries = [note, summary];

  const out = foldTurnActivity(entries, { enabled: true });

  assert.equal(out.length, 1, 'no latest reply at all');
  assert.equal(out.some((entry) => entry.latestReply === true), false);
  assert.deepEqual(out[0].members, [note, summary], 'the summary is shown in the strip');
});

test('progress-summary kinds are never the latest reply either', () => {
  const note = ctxEntry(peerNote(CROSS_SESSION('peer-manager-db'), { stableKey: 'n3', msgIdx: 1 }));
  const progress = respEntry({
    role: 'assistant', kind: 'assistant_progress_summary', msgIdx: 2,
    text: 'Still working through the failing suite.', createdAtMs: T_SUMMARY, timestamp: at(T_SUMMARY),
  });

  const out = foldTurnActivity([note, progress], { enabled: true });

  assert.equal(out.length, 1);
  assert.deepEqual(out[0].members, [note, progress]);
});

test('a summary-only turn opens no tail (the classifier reads it as context, not a machine row)', () => {
  // Boundary, pinned deliberately: messageOrigin() is its ONE classifier and does not rate an
  // assistant_context_summary row as a machine row, so with no other non-owner entry there is no
  // tail to fold and the summary renders in place. Changing that is a message-origin.js call.
  const entries = [respEntry(finalRecord()), ctxEntry(summaryRecord())];
  assert.equal(foldTurnActivity(entries, { enabled: true }), entries, 'the input array comes back by reference');
});

// ── ──────────────────────────────────────────────────────────────────────────────────────────

test('assistant_context_summary (and compact_summary) bucket as context', () => {
  assert.equal(MR.turnBucketFor({ kind: 'assistant_context_summary' }), 'context');
  assert.equal(MR.turnBucketFor({ kind: 'compact_summary' }), 'context');
  assert.equal(MR.turnBucketFor({ kind: 'context_note' }), 'context');
  assert.equal(MR.turnBucketFor({ kind: 'assistant_final' }), 'responses');
  assert.equal(MR.turnBucketFor({ kind: 'assistant_reasoning' }), 'reasoning');
});

test('the summary renders as the "Compacted context" divider, not the "System" card', () => {
  const records = [
    { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'auto mode', turnId: 't1', msgIdx: 0, timestamp: at(T0) },
    finalRecord({ turnId: 't1' }),
    summaryRecord({ turnId: 't1' }),
  ];

  const turns = MR.buildTurns(records, { sessionId: 's1' });
  assert.equal(turns.length, 1);
  const html = MR.renderReviewTurn(turns[0]);

  assert.match(html, /compact-summary/, 'the structured summary card class');
  assert.match(html, /Compacted context/, 'the divider label');
  assert.doesNotMatch(html, /review-msg [a-z]+ summary/, 'never the generic summary card');
  assert.doesNotMatch(html, /thought-chevron">▶<\/span>System /, 'never a "▶ System" header');
  assert.match(html, /The two failed landing notices/, 'the real answer still renders');
});

test('inside a folded strip the summary still renders as "Compacted context"', () => {
  const records = [
    { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'auto mode', turnId: 't2', msgIdx: 0, timestamp: at(T0) },
    { role: 'user', kind: 'context_note', provenance: 'task_notification', text: '<task-notification/>', turnId: 't2', msgIdx: 1, stableKey: 'n9', timestamp: at(T0 + 1000) },
    finalRecord({ turnId: 't2', msgIdx: 2 }),
    summaryRecord({ turnId: 't2', msgIdx: 3 }),
  ];

  const turn = MR.buildTurns(records, { sessionId: 's1' })[0];
  const html = MR.renderReviewTurn(turn);

  assert.match(html, /class="turn-activity"/, 'one folded strip');
  assert.match(html, /turn-activity-members/, 'the members are in the markup');
  assert.match(html, /Compacted context/, 'the summary renders as the divider inside the strip');
  assert.match(html, /turn-activity-latest-label">Latest reply</, 'the final stays LATEST REPLY');
  assert.doesNotMatch(html, /thought-chevron">▶<\/span>System /);
  assert.doesNotMatch(html, /review-msg [a-z]+ summary/);
});

// ── ──────────────────────────────────────────────────────────────────────────────────────────

test('the projection keeps the compact_summary identity the client divider reads', () => {
  const page = projectSessionMessagesPage({
    baseMessages: [
      { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'auto mode' },
      {
        role: 'system',
        text: 'This session is being continued from a previous conversation that ran out of context.',
        timestamp: at(T_SUMMARY),
        metadata: { v: 1, kind: 'compact_summary', provider: 'claude' },
      },
    ],
    streamEvents: [],
    skipStreamTail: true,
    exclusionRows: [],
  });

  const summary = page.messages.find((m) => m.kind === 'assistant_context_summary');
  assert.ok(summary, 'the summary survives the projection');
  assert.equal(summary.role, 'assistant');
  assert.equal(summary.text, 'This session is being continued from a previous conversation that ran out of context.');
  assert.equal(summary.metadata.kind, 'compact_summary', 'the identity is kept, not dropped');
  assert.equal(summary.metadata.v, 1, 'messageMeta() requires v >= 1');
  assert.equal(summary.metadata.provider, 'claude', 'the rest of the capture rides along');

  // The client reads exactly this: meta-first classification, then the "Compacted context" card.
  assert.equal(MR.messageMeta(summary) && MR.messageMeta(summary).kind, 'compact_summary');
  assert.equal(MR.classifyMessage(summary, summary.text, false), 'compact-summary');
  assert.match(MR.renderReviewMsg(summary, 0), /Compacted context/);
});

test('other kinds keep their identity (nothing else is relabelled)', () => {
  const page = projectSessionMessagesPage({
    baseMessages: [
      { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'go' },
      { role: 'assistant', kind: 'assistant_final', text: 'Done.' },
      { role: 'assistant', kind: 'assistant_reasoning', text: 'thinking out loud' },
    ],
    streamEvents: [],
    skipStreamTail: true,
    exclusionRows: [],
  });

  const kinds = page.messages.map((m) => m.kind);
  assert.deepEqual(kinds, ['user_prompt', 'assistant_final', 'assistant_reasoning']);
  assert.equal(page.messages[1].metadata, undefined, 'a plain assistant row is untouched');
});
