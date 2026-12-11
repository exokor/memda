'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {
  durableSnapshotFreshnessDecision,
} = require('../lib/durable-snapshot-freshness');

const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
const { ownsParkedSession } = require('../lib/lead-model-switch/parts/03-pivot');

const root = path.join(__dirname, '..');

function source(relativePath) {
  // These entries are loaders; assertions read their authenticated maintained source.
  return ['server.js', 'workers/read-pool-worker.js'].includes(relativePath)
    ? readLogicalSource(path.join(root, relativePath))
    : fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('state-sync and seed feature gates are default-on kill switches', () => {
  // lib/state-sync/ack-stall-autoheal.js (and its CTM_ACK_STALL_TARGET_V2 flag) were deleted by
  // the delivery-path reset along with the ack-stall heal ladder.
  const files = [
    source('server.js'),
    source('lib/state-sync/frame-emitter.js'),
  ].join('\n');
  const flags = [
    'CTM_RECONCILE_DAMPING',
    'CTM_SNAPSHOT_PTY_GRID',
    'CTM_FLOW_SEED_EXEMPT',
  ];

  for (const flag of flags) {
    const strictOptIn = new RegExp(
      `process\\.env\\.${flag}[^\\n;]*===\\s*['"]1['"]`,
    );
    assert.doesNotMatch(files, strictOptIn, `${flag} must not be an opt-in gate`);
    assert.match(
      files,
      new RegExp(`process\\.env\\.${flag}[^\\n;]*!==\\s*['"]0['"]`),
      `${flag} must default on and retain an explicit zero kill switch`,
    );
  }
});

test('server boot diagnostics expose every effective state-sync and seed flag', () => {
  const server = source('server.js');
  const lineStart = server.indexOf('[state-sync-flags]');
  assert.ok(lineStart >= 0, 'server must emit the state-sync flag boot summary');
  const lineEnd = server.indexOf('\n', lineStart);
  const bootLog = server.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);

  for (const name of [
    // ackStallTargetV2 was deleted by the delivery-path reset along with the ack-stall
    // heal ladder it gated.
    'receipts',
    'reconcileDamping',
    'snapshotPtyGrid',
    'flowSeedExempt',
    'baselineV2',
  ]) {
    assert.match(bootLog, new RegExp(`${name}=`), `${name} missing from boot summary`);
  }
});

test('durable snapshot freshness matrix serves, labels, and recomposes conservatively', () => {
  const now = Date.UTC(2026, 6, 27, 12);
  const current = durableSnapshotFreshnessDecision({
    rendererVersion: 3,
    currentRendererVersion: 3,
    composedAt: now - 60_000,
    now,
    maxAgeMs: 24 * 60 * 60 * 1000,
    hasRowStore: true,
    focused: true,
  });
  assert.deepEqual(current, {
    serve: true,
    stale: false,
    recompose: false,
    label: '',
    ageMs: 60_000,
    reason: 'current',
    requestClass: 'interactive',
  });

  const oldVersion = durableSnapshotFreshnessDecision({
    rendererVersion: 2,
    currentRendererVersion: 3,
    composedAt: now - 5 * 60_000,
    now,
    hasRowStore: true,
    focused: false,
  });
  assert.equal(oldVersion.serve, true);
  assert.equal(oldVersion.stale, true);
  assert.equal(oldVersion.recompose, true);
  assert.equal(oldVersion.reason, 'renderer-version');
  assert.equal(oldVersion.requestClass, 'service');
  assert.match(oldVersion.label, /^cached view from 5 minutes ago$/);

  const expired = durableSnapshotFreshnessDecision({
    rendererVersion: 3,
    currentRendererVersion: 3,
    composedAt: now - 25 * 60 * 60_000,
    now,
    maxAgeMs: 24 * 60 * 60_000,
    hasRowStore: true,
  });
  assert.equal(expired.stale, true);
  assert.equal(expired.recompose, true);
  assert.equal(expired.reason, 'age');
  assert.match(expired.label, /^cached view from 1 day ago$/);

  const noRows = durableSnapshotFreshnessDecision({
    rendererVersion: 1,
    currentRendererVersion: 3,
    composedAt: now - 3 * 24 * 60 * 60_000,
    now,
    hasRowStore: false,
  });
  assert.equal(noRows.serve, true);
  assert.equal(noRows.stale, true);
  assert.equal(noRows.recompose, false);
  assert.equal(noRows.reason, 'renderer-version');
  assert.match(noRows.label, /^cached view from 3 days ago$/);
});

test('V6 admission, drain, content, geometry, and paint contracts are wired end to end', () => {
  const server = source('server.js');
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  // The v4 page ops moved out of the worker entry into workers/read-pool-worker/conversation-page-ops.js
  // (a split residual); the contract below is that module's.
  const worker = source('workers/read-pool-worker/conversation-page-ops.js');
  const store = source('lib/scrollback-snapshot-store.js');

  assert.match(server, /session\._activationStartPromise/);
  assert.match(server, /_resumeStormPromotionRequestedSource/);
  assert.match(server, /activationOriginForSource\(_restoreSource\)/);
  assert.match(server, /_resumeStormBudget\.release\(_resumeStormAdmission\.ticket\)/);
  assert.match(server, /resume-drain-skipped/);
  assert.match(server, /file_size:\s*Math\.max\(0,\s*Number\(choice\.row\.file_size\)\)/);

  assert.match(worker, /historyRenderFidelity:\s*payload\.historyRenderFidelity !== false/);
  assert.match(server, /rendererVersion:\s*CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION/);
  assert.match(server, /viewportData:\s*typeof resp\._durableViewportData/);
  assert.match(store, /viewportData:/);
  assert.match(html, /codex-transient-restore-sanitize\.js/);
  assert.match(html, /stripSlashCommandPopupRows/);

  assert.match(server, /function _claimGeometryFocus/);
  assert.match(server, /requestClass:\s*CTM_READPOOL_INTERACTIVE_LANE_ENABLED/);
  assert.match(html, /window\.CTM_WEBGL_STEWARD !== false/);
  assert.match(html, /Wake queued[^]*position/);
  assert.match(html, /cachedAgeLabel/);
});

// ---------------------------------------------------------------- lead-model switch owns its parked placeholder
//
// A lead-model switch parks a session and restores it on the new model. From the moment it claims
// the request (`relaunching`) until its own restore starts, no OTHER wake may start the placeholder:
// a `queued-input` wake that started here runs on the OLD model, and the switch's own restore then
// dedupes onto that in-flight `_activationStartPromise` and fails `relaunch_failed` (a retried
// worker-terminal backstop message raced the switch inside its park window and stole
// the wake; a worker idle with nothing queued switched fine). The gate is the ONE chokepoint every wake
// passes through (`server/parts/54-start-deferred.js#_startDeferredRestoreSession`), driven here
// through the REAL composed source (the extractFunctionSource technique the sibling restore suites
// use), wired to the REAL ownership predicate (`lib/lead-model-switch/parts/03-pivot.js`).

function loadStartDeferredSession(entries) {
  const server = source('server.js');
  const src = [
    extractFunctionSource(server, '_leadModelSwitchBlocksWake', { sourcePath: 'server.js' }).text,
    extractFunctionSource(server, '_startDeferredRestoreSession', { sourcePath: 'server.js' }).text,
  ].join('\n');
  const diagnostics = [];
  const attempts = [];
  const sandbox = {
    _ownerRecovery: { admissionResult: () => null },
    sessionPolicy: () => ({ relaunchFromRestore: true }),
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail: { ...detail } }),
    normalizeActivationSource: (value) => String(value || 'attach'),
    _startDeferredRestoreSessionAttempt: (session, opts) => { attempts.push([session.id, opts]); return Promise.resolve(true); },
    _promotePendingResumeStormAdmission: () => {},
    _claimLifecyclePrewarm: () => {},
    // The REAL predicate over the fixture's own entries map (the switch service exposes exactly this).
    leadModelSwitch: { ownsParkedSession: (id) => ownsParkedSession(entries, id) },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: '54-start-deferred.gate.slice.js' });
  return { start: sandbox._startDeferredRestoreSession, diagnostics, attempts };
}

test('switch window: a foreign queued-input wake is refused with the diagnostic and starts nothing', () => {
  const entries = new Map([['s1', { req: { state: 'relaunching' } }]]);
  const { start, diagnostics, attempts } = loadStartDeferredSession(entries);
  const session = { id: 's1', _restoreDeferred: true };
  assert.equal(start(session, { source: 'queued-input', clientKind: 'api' }), false, 'the foreign wake is refused');
  assert.equal(attempts.length, 0, 'it never reached the restore attempt');
  assert.equal(session._activationStartPromise, undefined, 'no in-flight promise was installed for the switch to dedupe onto');
  assert.deepEqual(diagnostics, [{ id: 's1', event: 'deferred-restore-skip', detail: { reason: 'lead_model_relaunching', source: 'queued-input' } }]);
});

test('switch window: the switch\'s own restore (source lead-model + the transition claim) is let through', async () => {
  const entries = new Map([['s1', { req: { state: 'relaunching' } }]]);
  const { start, diagnostics, attempts } = loadStartDeferredSession(entries);
  const session = { id: 's1', _restoreDeferred: true };
  const opts = { source: 'lead-model' };
  Object.defineProperty(opts, 'leadModelTransition', { value: { transitionId: 't1' }, enumerable: false });
  const pending = start(session, opts);
  assert.ok(pending && typeof pending.then === 'function', 'the switch restore starts');
  assert.equal(attempts.length, 1);
  assert.deepEqual(diagnostics, [], 'the switch own restore records no skip');
  await pending;
});

test('switch window: the switch\'s own source recovery (relaunching + recoveryRunning/awaitingIdle) is let through', async () => {
  for (const marker of [{ recoveryRunning: true }, { recoveryAwaitingIdle: true }]) {
    const entries = new Map([['s1', { req: { state: 'relaunching' }, ...marker }]]);
    const { start, diagnostics } = loadStartDeferredSession(entries);
    const session = { id: 's1', _restoreDeferred: true };
    const pending = start(session, { source: 'remote-activate', clientKind: 'api' });
    assert.ok(pending && typeof pending.then === 'function', `the recovery restore starts for ${JSON.stringify(marker)}`);
    assert.deepEqual(diagnostics, [], 'the switch recovery records no skip');
    await pending;
  }
});

test('no switch: a queued-input wake behaves exactly as today', async () => {
  const { start, diagnostics, attempts } = loadStartDeferredSession(new Map());
  const session = { id: 's1', _restoreDeferred: true };
  const pending = start(session, { source: 'queued-input', clientKind: 'api' });
  assert.ok(pending && typeof pending.then === 'function', 'an ordinary wake starts');
  assert.equal(attempts.length, 1);
  assert.deepEqual(diagnostics, [], 'an ordinary wake records no skip');
  await pending;
});

test('ownsParkedSession is true only in the relaunching window, and never during recovery', () => {
  const entry = (over = {}) => new Map([['s1', { req: { state: 'relaunching' }, ...over }]]);
  assert.equal(ownsParkedSession(entry(), 's1'), true, 'relaunching is the owned window');
  assert.equal(ownsParkedSession(entry({ recoveryRunning: true }), 's1'), false, 'a running recovery is not blocked');
  assert.equal(ownsParkedSession(entry({ recoveryAwaitingIdle: true }), 's1'), false, 'a recovery waiting for idle is not blocked');
  assert.equal(ownsParkedSession(new Map(), 's1'), false, 'no entry means no ownership');
  for (const state of ['preparing', 'queued', 'awaiting_turn', 'applied', 'failed', 'cancelled']) {
    assert.equal(ownsParkedSession(new Map([['s1', { req: { state } }]]), 's1'), false,
      `${state} is not the switch owning the parked placeholder`);
  }
});
