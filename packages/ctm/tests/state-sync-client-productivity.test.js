'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const StateSyncClient = require('../public/js/state-sync-client');
const indexHtml = readDashboardClientSource(path.join(__dirname, '..'));

test('visible-active non-empty frames are not productive while applied sequence is frozen', () => {
  for (let i = 0; i < 20; i += 1) {
    assert.equal(StateSyncClient.frameRenderedProductive({
      visibleActive: true,
      appliedSeqAdvancedSinceLastFrame: false,
      data: 'non-empty frame',
    }), false);
  }
});

// watchdogEscalationDecision is deleted -- its only production caller
// (the liveness watchdog) was deleted with it.
test('watchdogEscalationDecision no longer exists on the module', () => {
  assert.equal(StateSyncClient.watchdogEscalationDecision, undefined);
});

test('visible-active productivity follows applied sequence advancement, not frame bytes', () => {
  assert.equal(StateSyncClient.frameRenderedProductive({
    visibleActive: true,
    appliedSeqAdvancedSinceLastFrame: true,
    data: '',
  }), true);
});

test('hidden sessions retain legacy non-empty-frame productivity', () => {
  assert.equal(StateSyncClient.frameRenderedProductive({
    visibleActive: false,
    data: 'frame',
  }), true);
  assert.equal(StateSyncClient.frameRenderedProductive({
    visibleActive: false,
    data: '',
  }), false);
});

test('painted receipt coalescer emits at most once per two seconds', () => {
  const coalescer = StateSyncClient.createPaintedReceiptCoalescer({ intervalMs: 2000 });
  assert.equal(coalescer.note({ id: 's1', seq: 1 }, 1000)?.seq, 1);
  assert.equal(coalescer.note({ id: 's1', seq: 2 }, 1500), null);
  assert.equal(coalescer.note({ id: 's1', seq: 3 }, 3000)?.seq, 3);
});

test('foreign-grid secondary snapshots satisfy an in-flight keyframe repair', () => {
  assert.match(indexHtml, /function _snapshotSatisfiesStateSyncKeyframeRequest\(s, msg, restoreSource\)/);
  assert.match(indexHtml, /String\(restoreSource \|\| ''\) === 'secondary-push'/);
  const applications = indexHtml.match(
    /if \(!s\._stateSyncAuthoritativeRecovery\s*&& _snapshotSatisfiesStateSyncKeyframeRequest\(s, msg, restoreSource\)\) \{\s*_clearStateSyncKeyframeRequest\(s\);\s*\}/g,
  ) || [];
  assert.equal(applications.length, 2, 'both fingerprint-match and written snapshot success paths clear the repair latch');
});

test('generic snapshot cleanup cannot clear an unresolved secondary recovery debt', () => {
  assert.match(indexHtml,
    /function _settleSnapshotRecoveryDebt[\s\S]*correlatedSecondaryRecovery && !secondarySettled[\s\S]*return false;/);
  assert.match(indexHtml,
    /const secondarySettled = _completeSecondarySnapshotRecovery\(s, msg, restoreSource\);[\s\S]*_settleSnapshotRecoveryDebt\(s, \{ correlatedSecondaryRecovery, secondarySettled \}\)/);
  assert.doesNotMatch(indexHtml, /restoreSource === 'secondary-push' && s\._secondarySnapshotRecovery/);
});

test('a generation-matched secondary recovery snapshot bypasses the routine live-frame skip', () => {
  assert.match(
    indexHtml,
    /const correlatedSecondaryRecovery = secondaryProjectionSnapshot[\s\S]*_secondarySnapshotMatchesRecovery\(s, msg, activationGateRestoreSource\)/,
  );
  assert.match(indexHtml,
    /function _secondarySnapshotMatchesRecovery[\s\S]*dirtyGeneration[\s\S]*pending\.dirtyGeneration/);
  assert.match(
    indexHtml,
    /if \(!correlatedSecondaryRecovery[\s\S]*StateSyncClient\.snapshotRestoreMode/,
    'the secondary authority must reach snapshot apply/completion instead of being treated as a routine in-place refresh',
  );
  assert.match(
    indexHtml,
    /_terminalSnapshotGridMismatchDecision\([\s\S]*secondaryProjectionSnapshot:\s*correlatedSecondaryRecovery/,
    'the server-selected projection grid is authoritative for the correlated secondary repair',
  );
});

test('active draft defers correlated secondary repair without creating a primary keyframe owner', () => {
  const activeInputBranch = indexHtml.match(
    /if \(_snapshotWouldClobberActiveTerminal\(s, msg\)\) \{[\s\S]*?\n  \}/,
  )?.[0] || '';
  assert.match(activeInputBranch, /if \(correlatedSecondaryRecovery\)/);
  assert.match(activeInputBranch, /_deferSecondarySnapshotForActiveInput\(s, msg\.id, msg\)/);
  // The generic authoritative-recovery retry loop is deleted -- a
  // non-secondary snapshot now records one terminal-render-divergence row per episode instead.
  assert.match(
    activeInputBranch,
    /else \{[\s\S]*_reportTerminalRenderDivergence\(s, msg\.id, 'snapshot-skipped-active-input', 'snapshot-retry'\)/,
    'only non-secondary snapshots report the generic divergence row',
  );
});

// A server-tagged cache serve (`cachedSnapshot: true`) that lands at
// a foreign grid is the deferred-restore best-effort path -- authoritative recovery content, never a
// "client resized after requesting" race. It must be resized-and-applied like a final-exit frame; the
// generic "reconcile" branch silently dropped the only copy of the persisted screen once the server
// stopped tagging it interim.
test('grid-mismatch decision: a cached-snapshot serve is applied authoritatively, never reconciled away', () => {
  const vm = require('node:vm');
  const runtime04 = fs.readFileSync(path.join(__dirname, '..', 'public/js/terminal/runtime-04.js'), 'utf8');
  const source = runtime04.match(/function _terminalSnapshotGridMismatchDecision\(input\) \{[\s\S]*?\n\}\n/)?.[0];
  assert.ok(source, '_terminalSnapshotGridMismatchDecision must stay extractable from runtime-04.js');
  const ctx = {};
  vm.runInNewContext(`${source}\nthis.decide = _terminalSnapshotGridMismatchDecision;`, ctx);
  // objects come from another realm -- compare by value, not by prototype
  const decide = (input) => JSON.parse(JSON.stringify(ctx.decide(input)));
  const foreign = { localCols: 80, localRows: 24, ptyCols: 120, ptyRows: 30 };
  assert.deepEqual(decide({ ...foreign, cachedSnapshot: true }), { mismatch: true, action: 'apply-authoritative' });
  assert.deepEqual(decide({ ...foreign }), { mismatch: true, action: 'reconcile' });
  assert.deepEqual(decide({ ...foreign, interim: true }), { mismatch: true, action: 'apply-interim' });
  assert.deepEqual(decide({ ...foreign, ptyCols: 80, ptyRows: 24, cachedSnapshot: true }), { mismatch: false, action: 'apply' });
  assert.match(indexHtml, /_terminalSnapshotGridMismatchDecision\([\s\S]*?cachedSnapshot:\s*msg\.cachedSnapshot === true/,
    'onSnapshot must hand the server cachedSnapshot flag to the decision');
});
