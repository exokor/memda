'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadSnapshotArbitrationHelpers() {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const start = html.indexOf('function _snapshotRestoreRequestRecord');
  const end = html.indexOf('function _snapshotClientRestoreSeq', start);
  assert.ok(start > 0, 'expected snapshot arbitration helper block');
  assert.ok(end > start, 'expected helper block end');
  const context = {
    window: { CTM_STATE_SYNC: true },
    _terminalBufferHasMeaningfulContent: () => true,
    _snapshotSourceIsFinalExit: (source) => String(source || '').includes('final-exit'),
    _snapshotSourceIsReconcile: (source, msg) => source === 'reconcile' || (msg && msg.restoreReason === 'reconcile'),
  };
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context, { filename: 'index.html#state-sync-snapshot-arbitration' });
  return context;
}

test('state-sync frame accepted after a restore request supersedes non-authoritative snapshots', () => {
  const context = loadSnapshotArbitrationHelpers();
  const session = {
    _terminalRestoreRequestsBySeq: {
      7: { source: 'attach', at: Date.now(), stateSyncSeq: 10 },
    },
    _stateSyncBaseline: { seq: 11 },
  };

  assert.equal(context._stateSyncFrameAppliedAfterSnapshotRequest(session, { clientRestoreSeq: 7 }, 'attach'), true);
});

test('state-sync snapshot arbitration does not skip authoritative repair snapshots', () => {
  const context = loadSnapshotArbitrationHelpers();
  const session = {
    _terminalRestoreRequestsBySeq: {
      7: { source: 'attach', at: Date.now(), stateSyncSeq: 10 },
    },
    _stateSyncBaseline: { seq: 11 },
  };

  assert.equal(context._stateSyncFrameAppliedAfterSnapshotRequest(session, { clientRestoreSeq: 7 }, 'clean-snapshot'), false);
  assert.equal(context._stateSyncFrameAppliedAfterSnapshotRequest(session, { clientRestoreSeq: 7 }, 'codex-final-exit'), false);
  assert.equal(context._stateSyncFrameAppliedAfterSnapshotRequest(session, { clientRestoreSeq: 7 }, 'reflow'), false);
  assert.equal(context._stateSyncFrameAppliedAfterSnapshotRequest(session, { clientRestoreSeq: 7, restoreReason: 'reflow' }, 'snapshot'), false);
});

test('state-sync snapshot arbitration bounds fallback request correlation by freshness', () => {
  const context = loadSnapshotArbitrationHelpers();
  const freshSession = {
    _snapshotRequestedAt: Date.now(),
    _snapshotRequestSource: 'snapshot',
    _snapshotRequestStateSyncSeq: 10,
    _stateSyncBaseline: { seq: 11 },
  };
  const staleSession = {
    _snapshotRequestedAt: Date.now() - 31000,
    _snapshotRequestSource: 'snapshot',
    _snapshotRequestStateSyncSeq: 10,
    _stateSyncBaseline: { seq: 11 },
  };

  assert.equal(context._stateSyncFrameAppliedAfterSnapshotRequest(freshSession, {}, 'snapshot'), true);
  assert.equal(context._stateSyncFrameAppliedAfterSnapshotRequest(staleSession, {}, 'snapshot'), false);
});
