'use strict';

const assert = require('node:assert/strict');
const { readLogicalSource } = require('./helpers/source-slice');
const path = require('node:path');
const test = require('node:test');

const {
  CLIENT_INCIDENT_ACTIONS,
  CLIENT_INCIDENT_KINDS,
} = require('../lib/client-health-ingest');

function source(file) {
  return readLogicalSource(path.join(__dirname, '..', file));
}

test('every client incident kind has an executable recovery disposition', () => {
  const allowed = new Set(['rescue', 'reload', 'banner', 'none-by-design']);
  assert.deepEqual(new Set(Object.keys(CLIENT_INCIDENT_ACTIONS)), CLIENT_INCIDENT_KINDS);
  for (const [kind, action] of Object.entries(CLIENT_INCIDENT_ACTIONS)) {
    assert.ok(allowed.has(action), `${kind} has unsupported action ${action}`);
    assert.notEqual(action, 'record-only');
  }
});

// (The ack-stall exhaustion/zombie-unsubscribe test that lived here was deleted by the
// delivery-path reset, along with the entire ack-stall heal ladder it exercised.)

test('persistent row staleness reports oracle truth, repairs, and observes before memo reuse', () => {
  // This observer/memo seam lives in _composeCodexRolloutResp, which moved to
  // lib/codex-rollout-history.js; _deps. is stripped so the block reads exactly as it did
  // when the function lived in server.js.
  const server = source('server.js')
    + '\n' + source('lib/codex-rollout-history.js').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '');
  const observer = server.indexOf('const staleAlarm = _observeCodexHistoryStaleRows');
  const memo = server.indexOf('if (_decideCodexComposedMemoReuse', observer);
  assert.ok(observer > 0 && memo > observer, 'stale observer must run before composed memo return');
  const block = server.slice(observer, memo);
  assert.match(block, /cursorLagBytes: rowBase\.cursorLagBytes/);
  assert.match(block, /pendingEvents: rowBase\.pendingEvents/);
  assert.match(block, /parserVersion: rowBase\.parserVersion/);
  assert.match(block, /requestRowCursorRepublish\(sessionId, lookupId\)/);
  assert.doesNotMatch(block, /expected|lagRows/);
});

test('stale seam copy has one source owner', () => {
  const snapshot = source('lib/codex-rollout-snapshot.js');
  const phrase = '⟳ history catching up — older rows may be missing · full transcript in Conversation';
  assert.equal(snapshot.split(phrase).length - 1, 1);
});

// 'frame timeout cannot
// acknowledge an unpainted frame' pinned _writeFrameChunk's write-deadline ladder and the
// ack-failed retry-keyframe path. Both are deleted -- the current design is one term.write() per frame, acked
// from that write's own callback; there is no separate timeout ladder or ack-retry to pin.
