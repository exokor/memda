'use strict';

// A cold click on a deferred placeholder
// after a restart must serve the persisted last screen.
//
// Before this fix, every restored session is a deferred placeholder (`_restoreDeferred
// === true`, no PTY). Clicking one runs the terminal-bootstrap deferred branch, which
// calls `sendDeferredRestoreStatus` -> `_ensureScrollbackTailCache(session)` to build
// `session._cachedSnapshot`. That builder only ever read the in-memory
// `session._textTail`, which is always empty right after a boot (no PTY has produced any
// output yet) -- so the last screen was NEVER served after a restart, even though the
// persisted record exists on disk and `_readScrollbackSnapshotForRestore` (the same
// reader the boot path already calls for cols/rows) can read it.
//
// The fix adds a disk-fallback branch to `_ensureScrollbackTailCache`: when the live tail
// is empty AND the session is a non-memda deferred placeholder, read the persisted
// snapshot and apply it via `_applyPersistedSnapshotToPlaceholder` -- the exact
// field-copy block `parkSession` has always used for its OWN `finalSnapshot`, lifted into
// a standalone helper so both call sites share one field set (parkSession's
// behavior must stay byte-for-byte identical after the lift).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function buildHarness(overrides = {}, prepareReturn = {}) {
  const calls = { readScrollbackSnapshotForRestore: 0, admitTerminalSnapshot: [], prepareScrollbackForSession: 0 };
  const context = Object.assign({
    module: { exports: null },
    console,
    _prepareScrollbackForSession: () => {
      calls.prepareScrollbackForSession += 1;
      return prepareReturn;
    },
    _loadScrollbackTail: () => '',
    _coalesceSnapshotSynchronizedFrames: (data) => data,
    neuterQueries: (data) => data,
    _snapshotContainsUnsafeCursorRedraw: () => false,
    _isCodexTranscriptPagerSnapshot: () => false,
    recordSessionDiagnostic() {},
    detectAgentType: () => 'codex',
    extractResumeTarget: () => ({ sessionId: 'agent-1' }),
    _readScrollbackSnapshotForRestore: (sessionId, expectedAgentSessionId, source) => {
      calls.readScrollbackSnapshotForRestore += 1;
      return { data: 'X', cols: 100, rows: 30, fp: 'abc' };
    },
    _admitTerminalSnapshot: (session, data, opts) => {
      calls.admitTerminalSnapshot.push({ session, data, opts });
      return true;
    },
  }, overrides);
  vm.createContext(context);

  const source = [
    extractFunctionSource(server, '_applyPersistedSnapshotToPlaceholder', { kind: 'function' }).text,
    extractFunctionSource(server, '_ensureScrollbackTailCache', { kind: 'function' }).text,
    'module.exports = { _applyPersistedSnapshotToPlaceholder, _ensureScrollbackTailCache };',
  ].join('\n\n');
  vm.runInContext(source, context);

  return { ...context.module.exports, calls, context };
}

// ---------------------------------------------------------------------------------------
// _ensureScrollbackTailCache's disk-fallback branch.
// ---------------------------------------------------------------------------------------

test('empty tail + deferred placeholder + a real persisted record -- reads it, admits it, and stamps the full field set', () => {
  const harness = buildHarness();
  const session = { id: 's1', _restoreDeferred: true, type: 'pty', _restoreTask: { cmd: 'codex', args: [] } };

  const ok = harness._ensureScrollbackTailCache(session);

  assert.equal(ok, true);
  assert.equal(harness.calls.readScrollbackSnapshotForRestore, 1);
  assert.equal(session._cachedSnapshot, 'X');
  assert.equal(session._cachedSnapshotCols, 100);
  assert.equal(session._cachedSnapshotRows, 30);
  assert.equal(session._cachedSnapshotScrollbackRows, null);
  assert.equal(session._cachedSnapshotDirty, false);
  assert.equal(session._cachedSnapshotInterim, false);
  assert.equal(session._cachedSnapshotComposed, false);
  assert.equal(session._cachedSnapshotFrameOwnedViewport, false);
  assert.equal(session._cachedSnapshotDisplayMode, '');
  assert.equal(session._cachedSnapshotFp, 'abc');
});

test('the persisted reader refuses (identity mismatch, returns null) -- returns false, no _cachedSnapshot', () => {
  const harness = buildHarness({
    _readScrollbackSnapshotForRestore: () => null,
  });
  const session = { id: 's2', _restoreDeferred: true, type: 'pty', _restoreTask: { cmd: 'codex', args: [] } };

  const ok = harness._ensureScrollbackTailCache(session);

  assert.equal(ok, false);
  assert.equal(session._cachedSnapshot, undefined);
});

test('a type:"memda" deferred placeholder never consults the persisted reader', () => {
  const harness = buildHarness();
  const session = { id: 's3', _restoreDeferred: true, type: 'memda', _restoreTask: { cmd: 'codex', args: [] } };

  const ok = harness._ensureScrollbackTailCache(session);

  assert.equal(ok, false);
  assert.equal(harness.calls.readScrollbackSnapshotForRestore, 0);
});

test('admission refused -- returns false, _cachedSnapshot unset, but Cols/Rows are still set', () => {
  const harness = buildHarness({
    _admitTerminalSnapshot: () => false,
  });
  const session = { id: 's4', _restoreDeferred: true, type: 'pty', _restoreTask: { cmd: 'codex', args: [] } };

  const ok = harness._ensureScrollbackTailCache(session);

  assert.equal(ok, false);
  assert.equal(session._cachedSnapshot, undefined);
  assert.equal(session._cachedSnapshotCols, 100);
  assert.equal(session._cachedSnapshotRows, 30);
});

// ---------------------------------------------------------------------------------------
// A live (non-deferred) session with an empty tail must NOT hit the disk fallback.
// ---------------------------------------------------------------------------------------

test('a live session (no _restoreDeferred) with an empty tail returns false without consulting the persisted reader', () => {
  const harness = buildHarness();
  const session = { id: 's5', type: 'pty' };

  const ok = harness._ensureScrollbackTailCache(session);

  assert.equal(ok, false);
  assert.equal(harness.calls.readScrollbackSnapshotForRestore, 0);
  // Raw tails are no longer snapshot candidates, so a live session does not do
  // pointless prepare work after the validated deferred-disk branch.
  assert.equal(harness.calls.prepareScrollbackForSession, 0);
});

// ---------------------------------------------------------------------------------------
// Render-lane finding: on the FIRST cold click after a boot,
// _prepareScrollbackForSession returns {restoreAllowed:true, cleared:false,
// deferred:true} and session._scrollbackPrepareResult is not yet set -- the OLD code's
// `if (prep.deferred && !session._scrollbackPrepareResult) return false;` guard fired
// before the disk fallback was ever reached, so the fallback was unreachable on the very
// click it exists for. The fallback must now run BEFORE the prepare gate for a deferred
// placeholder, so it never depends on that async DB-chunk inspection having completed.
// ---------------------------------------------------------------------------------------

test('a deferred placeholder is served from disk on the FIRST cold click, before the async prepare gate resolves', () => {
  const harness = buildHarness({}, { restoreAllowed: true, cleared: false, deferred: true });
  const session = {
    id: 's6',
    _restoreDeferred: true,
    type: 'pty',
    _restoreTask: { cmd: 'codex', args: [] },
    // Deliberately absent: _scrollbackPrepareResult -- this is exactly the shape of the
    // FIRST click after a boot, before _prepareScrollbackForSession's async inspection
    // has ever resolved for this session.
  };

  const ok = harness._ensureScrollbackTailCache(session);

  assert.equal(ok, true, 'the disk fallback must serve the persisted snapshot despite prep.deferred:true');
  assert.equal(session._cachedSnapshot, 'X');
  assert.equal(harness.calls.prepareScrollbackForSession, 0, '_prepareScrollbackForSession must not be consulted on the deferred-placeholder disk-fallback path');
  assert.equal(harness.calls.readScrollbackSnapshotForRestore, 1);
});

// ---------------------------------------------------------------------------------------
// parkSession delegates to the lifted helper -- behavior must stay byte-for-byte
// identical, so parkSession no longer inlines the field-copy block itself.
// ---------------------------------------------------------------------------------------

test('_applyPersistedSnapshotToPlaceholder stamps the exact field set parkSession relied on', () => {
  const harness = buildHarness();
  const placeholder = {};
  const rec = { data: 'SCREEN', cols: 80, rows: 24, fp: 'deadbeef' };

  const admitted = harness._applyPersistedSnapshotToPlaceholder(placeholder, rec);

  assert.equal(admitted, true);
  assert.deepEqual(placeholder, {
    _cachedSnapshot: 'SCREEN',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotScrollbackRows: null,
    _cachedSnapshotDirty: false,
    _cachedSnapshotInterim: false,
    _cachedSnapshotComposed: false,
    // The persisted
    // record is the bytes that seed the mirror on wake -- served as `scrollbackFileSeed`.
    _cachedSnapshotDurableSeed: true,
    _cachedSnapshotFrameOwnedViewport: false,
    _cachedSnapshotDisplayMode: '',
    _cachedSnapshotFp: 'deadbeef',
  });
});

test('_applyPersistedSnapshotToPlaceholder refuses a missing placeholder/rec/rec.data', () => {
  const harness = buildHarness();
  assert.equal(harness._applyPersistedSnapshotToPlaceholder(null, { data: 'X' }), false);
  assert.equal(harness._applyPersistedSnapshotToPlaceholder({}, null), false);
  assert.equal(harness._applyPersistedSnapshotToPlaceholder({}, { data: '' }), false);
});
