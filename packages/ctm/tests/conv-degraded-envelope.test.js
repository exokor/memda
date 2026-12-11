'use strict';

// The law now
// enforced — a degraded/pending envelope must NEVER render or latch as an authoritative empty
// conversation.
//
// The bug this closes: `apiSessionMessages` (server.js) returns HTTP 200 with
// `pendingConversationEnvelope({reason:'canonical_reader_unavailable'})` (a degraded, non-
// authoritative envelope) whenever a read-pool op fails. Previously the client treated that
// 200 as a normal page: `_normalizeConversationPage` (public/js/conversation-page-contract.js)
// carried `coverage.authoritative:false` through but exposed no marker the RENDERER could key
// off, and stream-view.js's "No transcript messages found for this session." render site
// (`_applyConversationPage`) fired on `events.length === 0` alone, with no gate on
// `coverage.authoritative`. A session wedged serving degraded envelopes latched on a permanent
// false "no messages" empty state instead of a loading/retry state.
//
// Fixed this: normalizeConversationPage now exposes `page.transient`, and
// `_applyConversationPage` gates the empty-state copy on `coverage.authoritative === true`
// (any zero-message page that is not authoritative gets a retry state instead).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Protocol = require('../lib/conversation-read-protocol');
const PageContract = require('../public/js/conversation-page-contract.js');

const STREAM_VIEW_PATH = path.join(__dirname, '..', 'public', 'js', 'stream-view.js');

// --- Contract layer: a degraded/pending page must be distinguishable from an authoritative
// --- empty page after normalization, not just at the raw envelope level. ------------------

test('normalized degraded page exposes a transient/degraded marker', () => {
  const envelope = Protocol.pendingConversationEnvelope({
    reason: 'canonical_reader_unavailable',
  });
  const normalized = PageContract.normalizeConversationPage(envelope);

  // Sanity: the raw contract layer already carries the non-authoritative signal correctly —
  // this is not what's broken.
  assert.equal(normalized.coverage.authoritative, false,
    'sanity: the envelope must still be non-authoritative post-normalization');
  assert.equal(normalized.messages.length, 0, 'sanity: the envelope carries zero messages');

  // The law: the renderer must be able to tell "degraded/pending, zero messages" apart from
  // "authoritative, genuinely zero messages" without re-deriving it ad hoc at every render site.
  assert.equal(
    normalized.transient, true,
    'a degraded/pending page must be marked transient so the renderer can distinguish it from ' +
    'an authoritative empty page',
  );
});

// --- Wiring layer: the empty-state render site must consult coverage.authoritative. --------

test('stream-view empty-state render site is gated on coverage.authoritative', () => {
  const src = fs.readFileSync(STREAM_VIEW_PATH, 'utf8');
  const fnMatch = src.match(
    /async function _applyConversationPage\(sessionId, convView, page, token, options = \{\}\)\s*\{[\s\S]*?\n}\n/,
  );
  assert.ok(fnMatch, 'expected to find _applyConversationPage() in stream-view.js');
  const body = fnMatch[0];
  assert.match(
    body,
    /if \((?:events|windowTurnCount)(?:\.length)? === 0[^)]*&&[^)]*coverage(?:\??)\.authoritative/,
    'the "No transcript messages found" branch must gate on page.coverage.authoritative (or ' +
    'an equivalent transient marker), not on an empty window alone',
  );
});
