'use strict';
// CTM's own `[CTM] …` machine notices (the worker-stop batch, lib/session-create/
// worker-terminal-backstop.js:244) are folded OUT of the Owner view and are visible inline in
// "Everything" — the SAME fold behaviour every other non-owner note gets. This lives beside
// tests/turn-activity-fold.test.js (its own suite) so the fold contract is pinned next to its
// module, and it is deliberately a separate file: turn-activity-fold.test.js sat at its 1500-line cap.
//
// The classifier under it is the ONE predicate, public/js/core/message-origin.js `messageOrigin`,
// loaded by both pages immediately BEFORE public/js/core/turn-activity-fold.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');

// The browser load order, exactly as tests/turn-activity-fold.test.js sets it up: both modules become
// globals (the fold resolves the classifier through the global it saw at call time).
const MessageOrigin = require('../public/js/core/message-origin.js');
Object.assign(globalThis, MessageOrigin);
const TurnActivityFold = require('../public/js/core/turn-activity-fold.js');
globalThis.TurnActivityFold = TurnActivityFold;

const { foldTurnActivity, activityHeaderText } = TurnActivityFold;
const { messageOrigin } = MessageOrigin;

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────────

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (ms) => new Date(ms).toISOString();

/** Claude Code's wrapper: one paste block, so the rules read its SOLE BODY. */
const wrapped = (body) => `\n\n<pasted_content id="9c73">\n${body}\n</pasted_content id="9c73">\n`;

/** The stored row: a `user_prompt`/`human` paste of the worker-stop batch. */
const CTM_NOTICE_BODY = [
  '[CTM] Delegated worker 0000aaaa-1111-4222-8333-444455556666 stopped: exited. Read memda_worker_status or memda_worker_wait for details.',
  'Delegated worker 0000bbbb-1111-4222-8333-444455556677 stopped: report_ready. Read memda_worker_status or memda_worker_wait for details.',
  'Delegated worker 0000cccc-1111-4222-8333-444455556688 stopped: report_ready. Read memda_worker_status or memda_worker_wait for details.',
].join('\n');

const ctxEntry = (record) => ({ type: 'context', record });
const respEntry = (record) => ({ type: 'responses', record });

function responseRecord(text, extra) {
  return Object.assign({
    role: 'assistant', kind: 'assistant_final', text, msgIdx: 1,
    createdAtMs: T0, timestamp: at(T0),
  }, extra);
}

/**
 * A context entry carrying the CTM notice exactly as the renderer buckets a stored user row:
 * `{type:'context', record:{kind:'user_prompt', provenance:'human', text}}`.
 */
function ctmNoticeEntry(extra) {
  return ctxEntry(Object.assign({
    role: 'user', kind: 'user_prompt', provenance: 'human', text: wrapped(CTM_NOTICE_BODY),
    msgIdx: 9, stableKey: 'prompt:9', createdAtMs: T0, timestamp: at(T0),
  }, extra));
}

// ── the CTM notice fold ─────────────────────────────────────────────────────────────────────────────────────

test('the stored CTM notice is folded out of the Owner view and present inline in Everything', () => {
  const notice = ctmNoticeEntry();
  // The classifier's verdict is what the fold keys on — pinned here so a regression in either module
  // fails in one place.
  assert.equal(messageOrigin(notice.record).origin, 'session');
  assert.equal(messageOrigin(notice.record).kind, 'ctm_update');

  const answer = respEntry(responseRecord('the agent answer'));
  const entries = [answer, notice];

  // Owner view (the default): the notice is a strip MEMBER, not an inline row.
  const ownerView = foldTurnActivity(entries, { enabled: true });
  assert.equal(ownerView.length, 2, 'the answer plus one activity strip');
  assert.equal(ownerView[0], answer, 'the agent answer stays in view');
  assert.equal(ownerView[1].type, 'activity', 'the CTM notice folds into the strip');
  assert.deepEqual(ownerView[1].members, [notice], 'the notice is a strip member');
  const header = activityHeaderText(ownerView[1]);
  assert.ok(header.startsWith('Session activity · 1 message · 0 replies · '), header);
  // The row is folded OUT of the owner's own words: it is never rendered as a prompt block in view.
  assert.equal(ownerView.some((entry) => entry === notice), false);

  // Everything (the toggle): the SAME array comes back, so the notice is inline again.
  const everything = foldTurnActivity(entries, { enabled: false });
  assert.equal(everything, entries, 'Everything returns the input array untouched');
  assert.equal(everything.includes(notice), true);
});

test('control: an ordinary owner prompt in the same position is NOT folded (the fold keys on origin)', () => {
  // Before the fix the notice row behaved like this — the failure the origin rule removes.
  const ownerPrompt = ctxEntry({
    role: 'user', kind: 'user_prompt', provenance: 'human', text: 'please fix the failing test',
    msgIdx: 9, createdAtMs: T0, timestamp: at(T0),
  });
  assert.equal(messageOrigin(ownerPrompt.record).origin, 'owner');
  const entries = [respEntry(responseRecord('ok')), ownerPrompt];
  assert.equal(foldTurnActivity(entries, { enabled: true }), entries, 'an owner row is left in place');
});

// ── the fold at the RENDER level (its second signal: the ingest classifier) ──────────────────────────

// The renderer needs its DOM shim and the page's escape global, exactly as
// tests/turn-activity-fold.test.js sets them up; the turn builders are the renderer's own seam.
if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
require('./helpers/mr-dom-shim').installDocument();
require('../public/js/message-renderer.js');
const RENDERER_CORE = require('../public/js/message-renderer/core.js');
const { _buildTurnsFromRecords, _turnOrderEntries, _isTurnStartRecord } = RENDERER_CORE.parts.browserPart2;
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');

test('render: the ingest-stamped [CTM] row is not a turn prompt and folds out of Owner view', () => {
  const text = wrapped(CTM_NOTICE_BODY);

  // 1. Ingest (the second signal): the terminal row carries origin.kind === 'human' — CTM typed it —
  //    yet the classifier rates it `peer`/`ctm_notice`, so it is stored as machine text, not the owner's.
  const hit = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text });
  assert.equal(hit.provenance, 'peer', `provenance ${hit.provenance}/${hit.reason}`);
  assert.equal(hit.reason, 'ctm_notice');
  assert.equal(messageOrigin({ role: 'user', kind: 'user_prompt', provenance: hit.provenance, text }).origin, 'session');

  // 2. The renderer's own turn-start predicate: `human` was the pre-change reading (a turn PROMPT, which
  //    the fold never sees); the ingest-stamped `peer` is not one.
  assert.equal(_isTurnStartRecord({ kind: 'user_prompt', provenance: 'human', text }), true, 'the pre-change reading');
  assert.equal(_isTurnStartRecord({ kind: 'user_prompt', provenance: hit.provenance, text }), false);

  // 3. A v4 turn whose entry is the shape lib/conversation-page-v4.js:233 emits for such a row
  //    (`kind:'context_note'`, provenance from the store) is folded out of the Owner view.
  const records = [{
    turnId: 't1', kind: 'human', startedAtMs: T0, endedAtMs: T0 + 1000,
    entries: [{ kind: 'context_note', provenance: hit.provenance, text, stableKey: 'ctm-1', createdAtMs: T0 }],
  }];
  const turns = _buildTurnsFromRecords(records, {});
  assert.equal(turns.length, 1);
  const entries = _turnOrderEntries(turns[0]);
  const notice = entries.find((entry) => entry.type === 'context');
  assert.ok(notice, 'the stored row reaches the fold as a context entry');
  assert.equal(messageOrigin(notice.record).kind, 'ctm_update');

  const folded = foldTurnActivity(entries, { enabled: true });
  assert.equal(folded.length, 1, 'one activity strip, no inline notice');
  assert.equal(folded[0].type, 'activity');
  assert.deepEqual(folded[0].members.map((entry) => entry.record.stableKey), ['ctm-1']);
  assert.equal(foldTurnActivity(entries, { enabled: false }), entries, 'Everything keeps it inline');
});

