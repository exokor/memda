'use strict';

// resolveSessionStatus (the override block + re-derivation ladder) was removed in the
// session-status redesign — status is now derived by the shared SessionPhase model
// (see tests/session-phase.test.js and tests/session-phase-coverage.test.js). This file
// now only covers the status normalization / time helpers this module still exports.

const assert = require('node:assert/strict');
const test = require('node:test');

const Status = require('../public/js/session-status-precedence');

test('normalizeLiveSessionStatus maps restore aliases to resuming', () => {
  assert.equal(Status.normalizeLiveSessionStatus('restoring'), 'resuming');
  assert.equal(Status.normalizeLiveSessionStatus('restore-starting'), 'resuming');
  assert.equal(Status.normalizeLiveSessionStatus('restarting'), 'resuming');
});

test('normalizeLiveSessionStatus maps busy/active/thinking to running', () => {
  assert.equal(Status.normalizeLiveSessionStatus('busy'), 'running');
  assert.equal(Status.normalizeLiveSessionStatus('active'), 'running');
  assert.equal(Status.normalizeLiveSessionStatus('thinking'), 'running');
});

test('normalizeLiveSessionStatus maps waiting aliases and passes through known states', () => {
  assert.equal(Status.normalizeLiveSessionStatus('waiting_input'), 'waiting');
  assert.equal(Status.normalizeLiveSessionStatus('waiting-for-input'), 'waiting');
  assert.equal(Status.normalizeLiveSessionStatus('idle'), 'idle');
  assert.equal(Status.normalizeLiveSessionStatus('exited'), 'exited');
  assert.equal(Status.normalizeLiveSessionStatus('nonsense'), '');
});

test('liveStatusResult returns a {cls,text} record for known statuses, null otherwise', () => {
  assert.deepEqual(Status.liveStatusResult('busy'), { cls: 'running', text: 'Running', source: 'live-status' });
  assert.equal(Status.liveStatusResult('nonsense'), null);
});

test('isBlockingWaitingReason recognizes approval/permission prompts', () => {
  assert.equal(Status.isBlockingWaitingReason('approval'), true);
  assert.equal(Status.isBlockingWaitingReason('choice'), true);
  assert.equal(Status.isBlockingWaitingReason('Waiting for your approval'), true);
  assert.equal(Status.isBlockingWaitingReason('needs permission'), true);
  assert.equal(Status.isBlockingWaitingReason('input'), false);
});

test('normalizeObservedTimeMs clamps small future skew but ignores large future timestamps', () => {
  const now = 100000;
  assert.equal(Status.normalizeObservedTimeMs(now + 5000, 0, undefined, now), now);
  assert.equal(Status.normalizeObservedTimeMs(now + Status.OBSERVED_TIME_FUTURE_SKEW_MS + 1, 0, undefined, now), 0);
  assert.equal(Status.normalizeObservedTimeMs(now - 5000, 0, undefined, now), now - 5000);
});

// `unknown` and `stalled` are real verdicts. Both normalisers carry them
// through as themselves (never aliased to idle / waiting) so every `if (liveStatus)` side-channel
// guard (restore-narration clear, _serverLiveStatus) runs for them.
test('unknown and stalled pass through the shared normaliser as themselves', () => {
  assert.equal(Status.normalizeLiveSessionStatus('unknown'), 'unknown');
  assert.equal(Status.normalizeLiveSessionStatus('stalled'), 'stalled');
  assert.deepEqual(Status.liveStatusResult('unknown'), { cls: 'unknown', text: 'Unknown', source: 'live-status' });
  assert.deepEqual(Status.liveStatusResult('stalled'), { cls: 'stalled', text: 'Stalled', source: 'live-status' });
});

test('the selectors fallback normaliser agrees with the shared one for all seven verdicts', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '../public/js/core/session-selectors.js'), 'utf8');
  const start = src.indexOf('function normalizeLiveSessionStatus(status) {');
  const end = src.indexOf('\n}\n', start) + 3;
  assert.ok(start >= 0 && end > start, 'function found');
  // No SessionStatusPrecedence global in this context, so the fallback body runs.
  const ctx = vm.createContext({});
  vm.runInContext(src.slice(start, end), ctx);
  for (const s of ['running', 'resuming', 'waiting', 'idle', 'exited', 'unknown', 'stalled']) {
    assert.equal(ctx.normalizeLiveSessionStatus(s), s, s);
    assert.equal(ctx.normalizeLiveSessionStatus(s), Status.normalizeLiveSessionStatus(s), `parity ${s}`);
  }
  assert.equal(ctx.normalizeLiveSessionStatus('waiting_input'), 'waiting');
});
