'use strict';

// Sibling to
// tests/conversation-read-contract.test.js (does not modify its assertions) covering the new
// `pendingByReason` tally added to lib/conversation-read-protocol.js. Every time a degraded
// (`pendingConversationEnvelope`) or stale-cursor (`staleCursorEnvelope`) response is served
// in place of an authoritative page, it must be counted under a low-cardinality
// `${source}:${reason}` key so /api/diagnostics/conversation-freshness (already embedding
// `conversationProtocolDiagnostics()` at server.js ~21803) can show whether a session is
// wedged serving degraded envelopes.

const assert = require('node:assert/strict');
const test = require('node:test');

const Protocol = require('../lib/conversation-read-protocol');
const PageContract = require('../public/js/conversation-page-contract.js');

test('pendingConversationEnvelope tallies pendingByReason under source:reason', () => {
  Protocol.resetConversationProtocolDiagnostics();
  Protocol.pendingConversationEnvelope({
    source: 'row_import_pending', reason: 'canonical_rows_not_ready',
  });
  Protocol.pendingConversationEnvelope({
    source: 'row_import_pending', reason: 'canonical_rows_not_ready',
  });
  Protocol.pendingConversationEnvelope({
    source: 'row_import_pending', reason: 'canonical_source_unavailable',
  });
  const diagnostics = Protocol.conversationProtocolDiagnostics();
  assert.equal(diagnostics.pendingByReason['row_import_pending:canonical_rows_not_ready'], 2);
  assert.equal(diagnostics.pendingByReason['row_import_pending:canonical_source_unavailable'], 1);
});

test('staleCursorEnvelope tallies pendingByReason under session_message_rows:<reason>', () => {
  Protocol.resetConversationProtocolDiagnostics();
  Protocol.staleCursorEnvelope({ reason: 'generation' });
  const diagnostics = Protocol.conversationProtocolDiagnostics();
  assert.equal(diagnostics.pendingByReason['session_message_rows:generation'], 1);
});

test('resetConversationProtocolDiagnostics clears pendingByReason', () => {
  Protocol.pendingConversationEnvelope({
    source: 'row_import_pending', reason: 'canonical_rows_not_ready',
  });
  Protocol.resetConversationProtocolDiagnostics();
  const diagnostics = Protocol.conversationProtocolDiagnostics();
  assert.deepEqual(diagnostics.pendingByReason, {});
});

test('pendingByReason keys fall back to "unknown" for missing source/reason', () => {
  Protocol.resetConversationProtocolDiagnostics();
  Protocol.recordPendingConversationServe('', '');
  const diagnostics = Protocol.conversationProtocolDiagnostics();
  assert.equal(diagnostics.pendingByReason['unknown:unknown'], 1);
});

// Both pending-envelope builders must mark their result as transient, and normalizeConversationPage
// must surface that as a top-level `page.transient` the renderer can key off directly.

test('pendingConversationEnvelope().result.transient is true', () => {
  const envelope = Protocol.pendingConversationEnvelope({
    source: 'row_import_pending', reason: 'canonical_rows_not_ready',
  });
  assert.equal(envelope.result.transient, true);
});

test('staleCursorEnvelope().result.transient is true', () => {
  const envelope = Protocol.staleCursorEnvelope({ reason: 'generation' });
  assert.equal(envelope.result.transient, true);
});

test('normalizeConversationPage exposes page.transient for a degraded zero-message page', () => {
  const envelope = Protocol.pendingConversationEnvelope({
    source: 'row_import_pending', reason: 'canonical_rows_not_ready',
  });
  const page = PageContract.normalizeConversationPage(envelope);
  assert.equal(page.transient, true);
  assert.equal(page.result.transient, true);
});

test('normalizeConversationPage does not mark an authoritative page transient', () => {
  const page = PageContract.normalizeConversationPage({
    contractVersion: 4, status: 'ready', generation: '2', turns: [], hasOlder: false, hasNewer: false, turnCount: 0,
  });
  assert.equal(page.coverage.authoritative, true);
  assert.equal(page.turns.length, 0);
  assert.equal(page.transient, false, 'a genuinely empty, authoritative page must not be marked transient');
});
