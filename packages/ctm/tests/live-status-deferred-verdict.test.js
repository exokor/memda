'use strict';
// The non-Memda verdict is the ledger's. A restored session that is
// a deferred placeholder (session._restoreDeferred === true, no ptyProcess) must read an explicit idle
// (restore:deferred) rather than the empty verdict, an active restore-start still takes priority, and an
// interrupted approval on a placeholder still reads waiting_input. That server-side decision now lives in
// the status runtime's liveStatus() (lib/session-status-runtime.js); the Memda branch that stays in
// server.js is sliced out of _standupLiveStatusWithReasonForSession below.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const rt = require('../lib/session-status-runtime');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function load(name, sandbox) {
  const ctx = Object.assign({ console, process: { env: {} } }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

const NOW = 1_000_000;

function bindings({ restoring = false } = {}) {
  return rt.createBindings({
    providerIdForSession: () => 'claude-code', recordDiagnostic: () => {}, markHeartbeatDirty: () => {},
    wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
    broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
    restoreStarting: () => restoring, isLiveTerminal: (s) => !!s.ptyProcess, hasPendingWake: () => false, fsp: null,
  });
}
const verdict = (status, reason) => ({ status, reason });

test('a deferred placeholder with no other evidence reads idle/restore:deferred', () => {
  const s = { id: 'sid', type: 'pty', _restoreDeferred: true, ptyProcess: null };
  const r = bindings().liveStatus(s, verdict('unknown', 'unknown:no-close-evidence'), NOW);
  assert.strictEqual(r.status, 'idle');
  assert.strictEqual(r.reason, 'restore:deferred');
});

test('restore:starting still takes priority over a deferred placeholder', () => {
  const s = { id: 'sid', type: 'pty', _restoreDeferred: true, ptyProcess: null };
  const r = bindings({ restoring: true }).liveStatus(s, verdict('idle', 'idle:hook-stop'), NOW);
  assert.strictEqual(r.status, 'resuming');
  assert.strictEqual(r.reason, 'restore:starting');
});

test('an interrupted approval on a deferred placeholder still reads waiting_input, not idle', () => {
  const s = { id: 'sid', type: 'pty', _restoreDeferred: true, ptyProcess: null };
  const r = bindings().liveStatus(s, verdict('needs_you', 'waiting:approval'), NOW);
  assert.strictEqual(r.status, 'waiting_input');
  assert.strictEqual(r.reason, 'waiting:approval');
});

test('a live session (ptyProcess present, no _restoreDeferred) reads the ledger verdict unchanged', () => {
  const s = { id: 'sid', type: 'pty', ptyProcess: {} };
  const r = bindings().liveStatus(s, verdict('idle', 'idle:hook-stop'), NOW);
  assert.strictEqual(r.status, 'idle');
  assert.strictEqual(r.reason, 'idle:hook-stop');
});

test('the idle/restore:deferred verdict maps to phase idle via _mapLiveStatusToPhase', () => {
  const mapLiveStatusToPhase = load('_mapLiveStatusToPhase', {});
  assert.strictEqual(mapLiveStatusToPhase('idle'), 'idle');
});

// ---- the Memda branch that stays in the spine, and the delegation for everything else ----

function loadSpine(over = {}) {
  return load('_standupLiveStatusWithReasonForSession', Object.assign({
    _memdaPendingPermissionProjection: () => null,
    _isServerWaitingForInput: () => false,
    _statusLedgerVerdict: () => ({ status: 'idle', reason: 'idle:hook-stop' }),
    _ledgerLiveStatus: (s, v) => ({ status: v.status, reason: v.reason, viaLedger: true }),
  }, over));
}

test('spine: a Memda chat tab is generating while its stream runs, idle otherwise, and never reads the ledger', () => {
  const spine = loadSpine({ _statusLedgerVerdict: () => { throw new Error('memda must not read a ledger'); } });
  assert.strictEqual(spine({ id: 'w', type: 'memda', abortController: {} }, NOW).reason, 'memda:generating');
  assert.strictEqual(spine({ id: 'w', type: 'memda' }, NOW).reason, 'memda:idle');
  assert.strictEqual(spine({ id: 'w', type: 'memda' }, NOW).status, 'idle');
});

test('spine: Memda pending permission / waiting input read waiting_input', () => {
  assert.strictEqual(loadSpine({ _memdaPendingPermissionProjection: () => ({}) })({ id: 'w', type: 'memda' }, NOW).reason, 'memda:pending-permission');
  assert.strictEqual(loadSpine({ _isServerWaitingForInput: () => true })({ id: 'w', type: 'memda' }, NOW).reason, 'memda:waiting-input');
});

test('spine: every other session is the ledger verdict', () => {
  const r = loadSpine()({ id: 's', type: 'pty' }, NOW);
  assert.strictEqual(r.viaLedger, true);
  assert.strictEqual(r.reason, 'idle:hook-stop');
  const empty = loadSpine()(null, NOW);
  assert.strictEqual(empty.status, '');
});

test('the legacy spine and its bus/hold inputs are gone from server.js', () => {
  for (const gone of ['_legacyStandupLiveStatusWithReasonForSession', '_turnStallProjection', '_serverSessionHasOpenTurn',
    '_standupStartupRunningUntilForSession', '_ptyActivityMayDriveRunningForSession', '_statusBusSnapshotForSession',
    '_startupRunningUntil', 'CTM_STATUS_LEDGER_ENABLED']) {
    assert.ok(!server.includes(gone), `${gone} must be deleted`);
  }
});
