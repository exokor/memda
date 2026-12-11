'use strict';

// grep-anchored source-contract
// lint over the boot ADOPT path (pattern: tests/host-kill-intent-lint.test.js /
// tests/terminal-input-firewall.test.js). NOT a behavioral test --
// tests/host-adoption.test.js and tests/restore-policy.test.js already exercise
// the real behavior. This file exists so a future refactor that removes the
// 'adopt' branch, re-adds a snapshot repaint on the adopt path, or sets
// `_resumeLoading` there fails LOUDLY here instead of silently reopening
// (never repaint a stored snapshot over an adopted live mirror) or resurrecting
// a resume state machine on a session that was never resumed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function readServerSource() {
  return require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
}

test('the restore loop has an "adopt" branch that calls _adoptStartupTaskSession', () => {
  const source = readServerSource();
  const classifyCallStart = source.indexOf('classifyStartupTaskRestore(restoreTask, idx, RESTORE_FAST_SESSION_COUNT, _restoreAliveHostIndex, { primary: _isPrimaryInstance })');
  assert.notEqual(classifyCallStart, -1, 'restore loop must classify with the boot-reconcile aliveHostIndex');
  const branchEnd = source.indexOf("if (_restoreClassification === 'defer')", classifyCallStart);
  assert.notEqual(branchEnd, -1, 'defer branch must follow the adopt branch');
  const adoptBranch = source.slice(classifyCallStart, branchEnd);
  assert.match(adoptBranch, /_restoreClassification === 'adopt'/, 'restore loop must check for the adopt outcome');
  assert.match(adoptBranch, /_adoptStartupTaskSession\(/, 'adopt branch must call _adoptStartupTaskSession');
});

test('_adoptStartupTaskSession never calls _queueRestoredScrollbackForSession (host mirror is authoritative)', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  assert.notEqual(fnStart, -1, '_adoptStartupTaskSession definition not found');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  assert.notEqual(fnEnd, -1, '_adoptStartupTaskSession end anchor not found');
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /_queueRestoredScrollbackForSession/, 'adopt path must never repaint a stored snapshot over an adopted live mirror');
});

test('_adoptStartupTaskSession never sets _resumeLoading or --resume args -- adoption is not a resume', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /_resumeLoading\s*=/, 'adopt path must never set _resumeLoading');
  assert.doesNotMatch(fnBody, /'--resume'/, 'adopt path must never construct --resume args');
  assert.match(fnBody, /_restoredFromStartup:\s*true/, 'adopted session must still be tagged _restoredFromStartup for UI/lifecycle purposes');
});

test('adoption failure falls through to eager/defer classification, never leaves the task with no outcome', () => {
  const source = readServerSource();
  const classifyCallStart = source.indexOf('classifyStartupTaskRestore(restoreTask, idx, RESTORE_FAST_SESSION_COUNT, _restoreAliveHostIndex, { primary: _isPrimaryInstance })');
  const branchEnd = source.indexOf("if (_restoreClassification === 'defer')", classifyCallStart);
  const adoptBranch = source.slice(classifyCallStart, branchEnd);
  assert.match(
    adoptBranch,
    /classifyStartupTaskRestore\(restoreTask, idx, RESTORE_FAST_SESSION_COUNT, null, \{ primary: _isPrimaryInstance \}\)/,
    'a failed adoption must re-classify with no aliveHostIndex, falling through to eager/defer for the SAME task',
  );
});

test('the manager exposes adoptHost on SessionHostManager', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-host-manager.js')));
  assert.match(source, /async adoptHost\(/, 'SessionHostManager must expose adoptHost()');
});

test('the boot reconcile pass sweeps orphan hosts before the restore loop starts', () => {
  const source = readServerSource();
  assert.match(source, /_reconcileSurvivingHostsForRestore/, 'boot reconcile function must exist');
  const reconcileCallSite = source.indexOf('await _reconcileSurvivingHostsForRestore(_startupTasks)');
  assert.notEqual(reconcileCallSite, -1, 'boot reconcile must be called from _restoreSessionsAsync');
  const idxDeclSite = source.indexOf('let idx = 0;\n  function scheduleRestoreNext');
  assert.ok(idxDeclSite > reconcileCallSite, 'boot reconcile must run BEFORE the restore loop starts (before "let idx = 0;")');
});

// adoption is the FIRST thing _restoreSessionsAsync does after listing the tasks.
test('_restoreSessionsAsync order is list -> reconcile -> adopt (announces inside) -> preamble -> loop', () => {
  const source = readServerSource();
  const start = source.indexOf('async function _restoreSessionsAsync(');
  const end = source.indexOf('\nasync function ', start + 10);
  const body = source.slice(start, end === -1 ? undefined : end);
  const at = (needle) => { const i = body.indexOf(needle); assert.notEqual(i, -1, `missing in _restoreSessionsAsync: ${needle}`); return i; };
  const order = [
    at('dbModule.listStartupTasks()'),
    at('await _reconcileSurvivingHostsForRestore(_startupTasks)'),
    at('_adoptStartupTaskSession(t, _restoreAliveHostIndex.get(t.session_id).record'),
    at('before the restore preamble'),
    at('_refreshLaunchReadiness()'),
    at('await _auditRelinkOffThread()'),
    at('await _hydrateCanonicalAgentEventCaches('),
    at('await _prebuildRestoreProjectsIndex()'),
    at('await prebuildCodexRolloutIndex()'),
    at('let idx = 0;'),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'call sites must appear in adoption-first order');
  const adoptFn = source.slice(source.indexOf('async function _adoptStartupTaskSession('));
  assert.match(adoptFn.slice(0, adoptFn.indexOf("sessionInputAuthority.observeProvider({ sessionId: id, status: 'ready' })")), /_announceRestoredSessionLive\(session, 'adopted'\)/, 'the adopt path announces the session live itself');
});

// the adopted session's exit
// handler must make the SAME persistence decision handleCreate's exit path makes
// (crash -> resumable deferred placeholder, never an unconditional destroy+retire).
test('both handleCreate\'s exit path and the adopted session\'s exit path call sessionExitPersistenceDecision', () => {
  const source = readServerSource();
  const responseSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8');
  const handleCreateStart = source.indexOf('function handleCreate(ws, msg) {');
  assert.notEqual(handleCreateStart, -1, 'handleCreate definition not found');
  const handleCreateEnd = source.indexOf('\nfunction apiResumeCwd(', handleCreateStart);
  assert.notEqual(handleCreateEnd, -1, 'handleCreate end anchor not found');
  const handleCreateBody = `${source.slice(handleCreateStart, handleCreateEnd)}\n${responseSource}`;
  assert.match(handleCreateBody, /sessionExitPersistenceDecision\(/, 'handleCreate must call sessionExitPersistenceDecision on exit');

  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.match(fnBody, /sessionExitPersistenceDecision\(/, 'the adopted session exit path must call sessionExitPersistenceDecision');
  assert.match(fnBody, /exitPersistence\.action === 'defer'/, 'a defer decision must be handled, not just a clean-exit path');
  assert.match(fnBody, /_restoreDeferred\s*=\s*true/, 'a deferred adopted session must become a resumable placeholder, not be destroyed');
  assert.match(fnBody, /sessionEvents\.emit\('session:exited'/, 'a clean adopted-session exit must still emit session:exited');
  // the tail. A host death is never an intentional close, so the
  // non-intentional branch is the ONE that runs -- it must still retire the
  // startup task, or the killed host's sessions stay 'running' forever (the
  // zombie state the live proof found).
  assert.match(fnBody, /_restoreTask\s*=\s*\{/, 'a deferred adopted session must carry a restore recipe');
  assert.match(
    fnBody,
    /_retireStartupTaskOnDbOwner\(id, 'adopted-session-exit'(?:, [^)]*)?\)/,
    'a non-intentional adopted-session exit must retire the startup task, never leave it running',
  );
});

// The manager announces every host death ('host-exit');
// server.js must actually consume it, or the readiness ledger keeps the dead
// host's miss history forever and a later host reusing the same `pool-<pid>`
// hostId inherits it. The manager-side emission is behaviorally tested
// (tests-integration/session-host-manager.test.js, host-adopt-conn-close-exit.test.js);
// this pins the one server-side line that closes the loop.
test('server.js forgets a dead host in the readiness ledger on the manager\'s host-exit event', () => {
  const source = readServerSource();
  assert.match(
    source,
    /sessionHostManager\.on\('host-exit',[\s\S]{0,200}?hostHealth\.forgetHost\(hostId\)/,
    'server.js must call hostHealth.forgetHost from the manager\'s host-exit listener',
  );
});

// adoptHost must never write the manager's own pool-connection
// slot -- an adopted host (pooled or dedicated) gets its own routing entry.
test('adoptHost never writes this._poolChild/_poolSocketConn/_poolTransport', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-host-manager.js')));
  const fnStart = source.indexOf('async adoptHost(');
  assert.notEqual(fnStart, -1, 'adoptHost definition not found');
  const fnEnd = source.indexOf('\n  // Dispatch for frames arriving on an ADOPTED', fnStart);
  assert.notEqual(fnEnd, -1, 'adoptHost end anchor not found');
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /this\._poolChild\s*=/, 'adoptHost must never assign this._poolChild');
  assert.doesNotMatch(fnBody, /this\._poolSocketConn\s*=/, 'adoptHost must never assign this._poolSocketConn');
  assert.doesNotMatch(fnBody, /this\._poolTransport\s*=/, 'adoptHost must never assign this._poolTransport');
  assert.match(fnBody, /_routeAdoptedFrame\(hostId, msg, conn\)/, 'adoptHost must dispatch every frame with the actual per-host connection identity');
});

// a host-level dial rejection must stay cached (fail-fast for
// sibling tasks) and must purge the alive-host index for that hostId.
test('dial rejection is cached (not deleted) and purges the alive-host index for that hostId', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /dial\.catch\(\(\) => \{ _adoptedHostDials\.delete/, 'a rejected dial must not be deleted from the cache');
  assert.match(fnBody, /aliveHostIndex\.delete\(sid\)/, 'a host-level dial failure must purge that hostId\'s entries from the aliveHostIndex');
});

// session-object/status-authority parity with
// every other restore path (_createDeferredRestoreSession's field set).
test('the adopted session registers with statusHooks (real providerId) and unregisters on exit', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.match(fnBody, /statusHooks\.registerSession\(id, \{/, 'adoption must register with the status authority using the real providerId');
  assert.match(fnBody, /statusHooks\.unregisterSession\(id\)/, 'the exit path must unregister from the status authority');
});

test('adopted PTY output uses the same provider-aware runtime-activity gate as normal PTYs', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  const handlerStart = fnBody.indexOf('const ptyDataHandler = (data) => {');
  const handlerEnd = fnBody.indexOf('\n    const onPtyExit =', handlerStart);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'adopted PTY handler anchors must exist');
  const handler = fnBody.slice(handlerStart, handlerEnd);

  assert.match(handler, /ptyRuntimeActivityDecision\(\{/,
    'adoption must share the canonical PTY runtime-activity classifier');
  const runtimeGate = handler.indexOf('if (runtimeActivityChunk) {');
  assert.notEqual(runtimeGate, -1, 'adoption must gate runtime activity side effects');
  assert.ok(handler.indexOf('session.lastActivity = nowMs;') > runtimeGate,
    'idle/status redraw bytes must not refresh lastActivity');
  assert.ok(handler.indexOf('session.lastPtyActivity = nowMs;') > runtimeGate,
    'idle/status redraw bytes must not refresh lastPtyActivity');
  // Status-truth PTY bytes no longer feed the bus at all (the bus is driven by ledger transitions).
  assert.doesNotMatch(handler, /statusHooks\.onOutput|_ptyActivityMayDriveRunningForSession/,
    'adopted PTY bytes must not drive the status bus; ledger transitions do');
});

test('adoption resizes only when a resolved stored grid differs from the host\'s own current grid -- never forces a fixed default', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /adapter\.resize\(120, 30\)/, 'adoption must never force a 120x30 resize onto a live PTY');
  assert.match(fnBody, /_readScrollbackSnapshotForRestore\(/, 'adoption must resolve the stored grid the same way the deferred-restore path does');
  assert.match(fnBody, /restoreSnapshotGrid && \(adapter\.cols !== restoreSnapshotGrid\.cols/, 'a resize must only fire when the stored grid resolves AND differs from the host\'s current grid');
});

test('adoption seeds task-derived activity clocks and no running-hold field (deleted), like every other restore path', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /_startupRunningUntil/, 'the startup running-hold field is deleted; the ledger owns the verdict');
  assert.match(fnBody, /lastActivity:\s*createdAtMs,/, 'lastActivity must be seeded from the task, not from "now"');
  assert.match(fnBody, /lastPtyActivity:\s*0,/, 'lastPtyActivity must start at 0, matching the deferred-restore path');
});

test('the adopted session carries the same durable task fields the deferred-restore path carries', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  for (const field of [
    'model_registry_id', 'model_provider_id', '_attentionDismissedAt', '_attentionDismissedInputAt',
    '_lastUserPromptInputAt', 'lastMeaningfulActivityAt', '_lifecyclePinned', 'branch', 'worktree_path',
    '_providerId', '_launchPlanGeneration',
  ]) {
    assert.match(fnBody, new RegExp(`\\b${field}\\b`), `adopted session must carry ${field}, matching _createDeferredRestoreSession's field set`);
  }
  assert.match(fnBody, /_setSessionAttentionFields\(session, \{\}\)/, 'adoption must normalize attention fields exactly like every other create/restore path');
  assert.match(fnBody, /_lifecycleState:\s*'live'/, 'an adopted session is live right now, not parked/deferred');
  assert.match(fnBody, /_launchPlanGeneration:\s*adoptedRecipe\?\.processGeneration\s*\|\|\s*resolveResumeGeneration\(/,
    'an adopted live PTY carries its exact host-receipt generation, falling back only for legacy non-transition adoption');
});

// (live-verification finding): the boot-reconcile orphan sweep must
// never treat the current boot's own host (its own freshly-prewarmed pool, or any
// dedicated host it forked itself) as an orphan, even with an empty sessionIds list.
// tests/host-adoption.test.js and tests/session-host-manager.test.js exercise the
// real ownsHostId()/serverBootId behavior end to end; this pin is the "the guard
// actually runs in the sweep, in the right order" half.
test(': the boot-reconcile worker skips the current boot\'s own host BEFORE the orphan-sweep check', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _reconcileSurvivingHostsForRestore(');
  assert.notEqual(fnStart, -1, '_reconcileSurvivingHostsForRestore definition not found');
  const fnEnd = source.indexOf('\nasync function _restoreSessionsAsync(', fnStart);
  assert.notEqual(fnEnd, -1, '_reconcileSurvivingHostsForRestore end anchor not found');
  const fnBody = source.slice(fnStart, fnEnd);

  const ownershipGuardMatch = fnBody.match(/record\.serverBootId === _serverBootId \|\| sessionHostManager\.ownsHostId\(record\.hostId\)/);
  assert.ok(ownershipGuardMatch, 'the worker must skip a record whose serverBootId matches this boot, or whose hostId the manager itself owns');

  const orphanCheckIndex = fnBody.indexOf("if (!matching.length)");
  assert.notEqual(orphanCheckIndex, -1, 'orphan-sweep "no matching startup tasks" check not found');
  assert.ok(
    ownershipGuardMatch.index < orphanCheckIndex,
    'the ownership guard must run BEFORE the orphan-sweep check -- an own-boot record with empty sessionIds must never even reach it',
  );
});

// a sweep-initiated shutdown must register as an expected exit
// with the manager, before the shutdown is sent -- the same belt-and-suspenders
// exclusion tests/session-host-manager.test.js's "expected (sweep-initiated) pool
// exit" case proves records zero crashes.
test(': _shutdownOrphanHost registers the hostId as an expected exit before sending the shutdown', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _shutdownOrphanHost(record) {');
  assert.notEqual(fnStart, -1, '_shutdownOrphanHost definition not found');
  const fnEnd = source.indexOf('\n// Reconcile previous-boot hosts', fnStart);
  assert.notEqual(fnEnd, -1, '_shutdownOrphanHost end anchor not found');
  const fnBody = source.slice(fnStart, fnEnd);
  const expectIndex = fnBody.indexOf('sessionHostManager.expectHostExit(record.hostId)');
  assert.notEqual(expectIndex, -1, '_shutdownOrphanHost must call expectHostExit(record.hostId)');
  const dialIndex = fnBody.search(/net\.createConnection/);
  assert.ok(dialIndex === -1 || expectIndex < dialIndex, 'expectHostExit must be registered BEFORE the shutdown is dialed/sent');
});

// ---------------------------------------------------------------------------
// Follow-up fixes
// ---------------------------------------------------------------------------

// adoptHost must resolve at the host's 'state' reply -- no fixed bounded
// wait for 'snapshot' frames the production consumer never reads.
test('adoptHost no longer waits for snapshot frames (ADOPT_SNAPSHOT_WAIT_MS removed)', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-host-manager.js')));
  // A mention in an explanatory comment (documenting the removal itself) is fine --
  // only the CONST DECLARATION must be gone.
  assert.doesNotMatch(source, /const ADOPT_SNAPSHOT_WAIT_MS\s*=/, 'the fixed 1.5s snapshot wait bound must be gone');
  const fnStart = source.indexOf('async adoptHost(');
  assert.notEqual(fnStart, -1, 'adoptHost definition not found');
  const fnEnd = source.indexOf('\n  // Dispatch for frames arriving on an ADOPTED', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /_sleep\(/, 'adoptHost must not sleep before resolving');
  assert.doesNotMatch(fnBody, /snapshot:\s*snapshots\.get/, 'the resolved adapters Map must not carry a snapshot field');
});

// an abandon-a-live-host site must shut the survivor down (socket
// shutdown -> ps-verified SIGTERM fallback via _shutdownOrphanHost) BEFORE
// removing its registry record and reviving -- never leave two live provider
// CLIs on one transcript.
test('boot-reconcile stale-host branch shuts down a still-alive pid before removing its record', () => {
  const source = readServerSource();
  const workerStart = source.indexOf('async function worker() {');
  assert.notEqual(workerStart, -1, 'reconcile worker() not found');
  const workerEnd = source.indexOf('\n  await Promise.all(Array.from(', workerStart);
  assert.notEqual(workerEnd, -1, 'reconcile worker() end anchor not found');
  const workerBody = source.slice(workerStart, workerEnd);
  const isAliveIdx = workerBody.indexOf('_isProcessAlive(record.pid)');
  const shutdownIdx = workerBody.indexOf('await _shutdownOrphanHost(record);');
  const removeIdx = workerBody.lastIndexOf('await _removeHostRecordFile(dataDir, record.hostId)');
  assert.ok(isAliveIdx > -1, 'the !alive branch must check whether the pid is actually still alive (probe failure != dead pid)');
  assert.ok(shutdownIdx > -1 && shutdownIdx < removeIdx,
    '_shutdownOrphanHost must run BEFORE the record is removed when the pid is still alive');
});

test('_adoptStartupTaskSession shuts down a live-but-unreachable host on the FIRST dial failure, before removing its record', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(task, record, aliveHostIndex, tried) {');
  assert.notEqual(fnStart, -1, '_adoptStartupTaskSession definition not found');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  assert.notEqual(fnEnd, -1, '_adoptStartupTaskSession end anchor not found');
  const fnBody = source.slice(fnStart, fnEnd);
  const catchIdx = fnBody.indexOf('} catch (dialError) {');
  assert.notEqual(catchIdx, -1, 'dial-failure catch not found');
  const shutdownIdx = fnBody.indexOf('if (pidAlive && isFirstDialAttempt) await _shutdownOrphanHost(record);', catchIdx);
  const removeIdx = fnBody.indexOf("await _removeHostRecordFile(require('./lib/data-dir').getDataDir(), record.hostId)", catchIdx);
  assert.ok(shutdownIdx > catchIdx && shutdownIdx < removeIdx,
    'the dial-failure catch must shut down the host BEFORE removing its record');
});

// record.socketPath is exactly as untrusted as record.pid -- the
// boot-reconcile stale-record cleanup must confine its unlink to the registry
// dir, mirroring tools/ctm-dev-cleanup.js's unlinkSocketIfWithinRegistry, instead
// of unlinking an arbitrary path straight out of the on-disk record.
test('boot-reconcile stale-record cleanup confines the socket unlink to the registry dir', () => {
  const source = readServerSource();
  assert.match(source, /unlinkSocketIfWithinRegistry:\s*_unlinkSocketIfWithinRegistry/, 'server.js must import the confined unlink helper');
  const workerStart = source.indexOf('async function worker() {');
  const workerEnd = source.indexOf('\n  await Promise.all(Array.from(', workerStart);
  const workerBody = source.slice(workerStart, workerEnd);
  assert.doesNotMatch(workerBody, /fs\.promises\.unlink\(record\.socketPath\)/, 'must never unlink record.socketPath raw/unconfined');
  assert.match(workerBody, /_unlinkSocketIfWithinRegistry\(dataDir, record\.socketPath\)/, 'must unlink through the registry-confined helper');
});

test('unlinkSocketIfWithinRegistry (lib/host-registry.js) refuses a path outside the registry dir', () => {
  const { unlinkSocketIfWithinRegistry, hostRegistryDir } = require('../lib/host-registry');
  const os = require('node:os');
  const fsSync = require('node:fs');
  const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ctm-unlink-confine-test-'));
  return (async () => {
    // A path outside the registry dir must never be unlinked, even if it exists.
    const outside = path.join(dataDir, 'outside.sock');
    fsSync.writeFileSync(outside, '');
    const refused = await unlinkSocketIfWithinRegistry(dataDir, outside);
    assert.equal(refused, false, 'a socketPath outside the registry dir must be refused');
    assert.ok(fsSync.existsSync(outside), 'the outside file must survive the refused unlink');
    // A path inside the registry dir (even one that never existed) is allowed.
    const dir = hostRegistryDir(dataDir);
    fsSync.mkdirSync(dir, { recursive: true });
    const inside = path.join(dir, 'inside.sock');
    fsSync.writeFileSync(inside, '');
    const removed = await unlinkSocketIfWithinRegistry(dataDir, inside);
    assert.equal(removed, true, 'a socketPath inside the registry dir must be unlinked');
    assert.ok(!fsSync.existsSync(inside));
  })();
});

// an adopt-failure fallback that lands on 'defer' (a placeholder, no
// process spawned) must not be counted as an actual revive-tier spawn.
test('the restore loop records "deferred" (not "revived") when the adopt-failure fallback classification is defer', () => {
  const source = readServerSource();
  const fallbackIdx = source.indexOf('_restoreClassification = classifyStartupTaskRestore(restoreTask, idx, RESTORE_FAST_SESSION_COUNT, null, { primary: _isPrimaryInstance });');
  assert.notEqual(fallbackIdx, -1, 'adopt-failure fallback classification call not found');
  const nearby = source.slice(fallbackIdx, fallbackIdx + 600);
  assert.match(
    nearby,
    /_restartOutcomeTruth\.recordAdoptFallback\(\{[^}]*classification: _restoreClassification[^}]*\}\)/,
    'the fallback outcome recording must go through recordAdoptFallback with the fallback classification',
  );
  const truthSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'restart-outcome-truth.js'), 'utf8');
  const fbStart = truthSource.indexOf('function recordAdoptFallback(');
  assert.notEqual(fbStart, -1, 'recordAdoptFallback not found');
  assert.match(
    truthSource.slice(fbStart, fbStart + 600),
    /classification === 'defer'\) recordOutcome\('deferred'\)/,
    'the fallback records only the defer (placeholder) outcome; an eager revive is counted at the revive site',
  );
  // the eager revive is counted exactly once, at the restore loop, never inside adopt.
  assert.equal(source.split('recordEagerRevive(').length - 1, 1, 'recordEagerRevive( must appear exactly once in server.js');
  // The 3 internal failure branches inside _adoptStartupTaskSession must no longer
  // record an outcome themselves -- only the call site (above) does, once it knows
  // which way the fallback classification actually landed.
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(task, record, aliveHostIndex, tried) {');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  const fnBody = source.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnBody, /_recordHostAdoptionOutcome\('revived'\)/, '_adoptStartupTaskSession must not self-record "revived" on failure');
  assert.ok(!fnBody.includes('recordEagerRevive('), '_adoptStartupTaskSession must not call recordEagerRevive');
});

test('a mirrorless session is retired per-session (never a pool kill) and a dial failure kills the host only after the one retry, before any revive', () => {
  const manager = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-host-manager.js')));
  const fnStart = manager.indexOf('async adoptHost(');
  const fnEnd = manager.indexOf('\n  // Scan every OTHER on-disk host record', fnStart);
  const fnBody = manager.slice(fnStart, fnEnd);
  assert.match(fnBody, /isHostedSessionStateAdoptable\(entry\)/);
  assert.match(fnBody, /unadoptableSessionIds/);
  assert.doesNotMatch(fnBody, /ADOPT_HEADLESS_UNAVAILABLE/, 'one mirrorless session must no longer reject the whole host');
  const source = readServerSource();
  const adoptStart = source.indexOf('async function _adoptStartupTaskSession(task, record, aliveHostIndex, tried) {');
  const adoptEnd = source.indexOf('\n// Yield between the major phases', adoptStart);
  const adoptBody = source.slice(adoptStart, adoptEnd);
  assert.match(adoptBody, /sessionHostManager\.shutdownSession\(record\.hostId, id\)/, 'only the unadoptable session is shut down');
  assert.match(adoptBody, /'host-session-retired', \{ reason: 'headless-unavailable'/);
  assert.match(adoptBody, /if \(pidAlive && isFirstDialAttempt\) await _shutdownOrphanHost\(record\);/,
    'a live host is quiesced on any dial failure so no revive CLI shares its transcript');
  assert.match(adoptBody, /_hostAdoptDial\.adoptHostWithRetry\(sessionHostManager, record\)/, 'the dial must be the retrying adopt');
  assert.doesNotMatch(adoptBody, /legacy-sidecar|useLegacyMirror|sidecarHeadlessFeed/,
    'migration must not retain a second compatibility renderer');
});

test('incompatible-host restore preserves provider identity and uses the ordinary resume lookup', () => {
  const source = readServerSource();
  const reconcileStart = source.indexOf('async function _reconcileSurvivingHostsForRestore(startupTasks) {');
  const reconcileEnd = source.indexOf('\nasync function _restoreSessionsAsync()', reconcileStart);
  const reconcile = source.slice(reconcileStart, reconcileEnd);
  assert.match(reconcile, /await _shutdownOrphanHost\(record\)/,
    'the stale provider host must exit before replacement');
  assert.doesNotMatch(reconcile, /migrateFreshSessionIds/,
    'runtime incompatibility must not opt matching sessions into a fresh provider launch');

  const restoreStart = source.indexOf('const restoreNext = _perfWrap');
  const restoreEnd = source.indexOf('\n  restoreNext();', restoreStart);
  const restore = source.slice(restoreStart, restoreEnd);
  assert.match(restore, /await _mainTranscriptReads\.prepareRestoreSelection\(t, restoreAgentType\)/,
    'provider identity must be prepared off-main through the ordinary agent_sessions selector');
  assert.doesNotMatch(restore, /resolveRestoreArgsFromAgentSessions\(/,
    'restore must not move the selector and its source observations back onto main');
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const preparation = createMainTranscriptReads({}).prepareRestoreSelection.toString();
  assert.match(preparation, /await runReadPoolOp\('resolveSessionFiles'/);
  assert.match(preparation, /restoreTask: \{ \.\.\.task, ctm_session_id: task\.session_id \}, restoreAgentType: agentType/,
    'the existing task identity and provider are forwarded, never replaced with a fresh id');
  const resolver = require('../lib/session-file-resolver').resolveSessionFiles.toString();
  assert.match(resolver, /const restoreSelection = prepareRestoreSelection\(\{/);
  assert.match(resolver, /db, task: options\.restoreTask, agentType: options\.restoreAgentType/);
  const selection = require('../lib/session-restore').prepareRestoreSelection.toString();
  assert.match(selection, /const choice = resolveRestoreArgsFromAgentSessions\(\{ db, task, agentType,/,
    'the worker preparation must retain the canonical identity-preserving agent_sessions selector');
  const worker = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));
  const dispatchStart = worker.indexOf("case 'resolveSessionFiles':");
  const dispatchEnd = worker.indexOf("case 'resolveHeartbeatTokenPaths':", dispatchStart);
  assert.ok(dispatchStart >= 0 && dispatchEnd > dispatchStart);
  const dispatch = worker.slice(dispatchStart, dispatchEnd);
  assert.match(dispatch, /await resolveSessionFiles\(\{/);
  assert.match(dispatch, /restoreTask: payload\.restoreTask/);
  assert.match(dispatch, /restoreAgentType: payload\.restoreAgentType/);
  assert.match(restore, /_persistStartupTaskAgentResume\(t\.session_id,/,
    'the selected provider resume identity remains the durable startup recipe');
  assert.doesNotMatch(restore, /migrateStartupTaskToFreshSession|host-format-migration|resolveLaunchFallback/,
    'host replacement must never clear provider identity or choose a fresh launch preset');
});

test('old-host shutdown proves process exit before replacement and force-terminates only a verified host pid', () => {
  const source = readServerSource();
  const start = source.indexOf('async function _shutdownOrphanHost(record) {');
  const end = source.indexOf('\n// Reconcile previous-boot hosts', start);
  const body = source.slice(start, end);
  const firstWait = body.indexOf('waitForProcessExit(record.pid');
  const verify = body.indexOf('await _pidCommandLooksLikeSessionHost(record.pid)');
  const term = body.indexOf("process.kill(record.pid, 'SIGTERM')");
  const kill = body.indexOf("process.kill(record.pid, 'SIGKILL')");
  assert.ok(firstWait > -1 && verify > firstWait && term > verify && kill > term,
    'shutdown must wait, verify, TERM, then KILL before restore may launch a replacement');
});

// Codex model chip (host-handoff restore): the newest-thread fallback is DELETED — a Codex
// session whose thread id is unknown resolves to a null model (model-sync treats null as
// "no change"), never the model of whatever Codex thread was created LAST on the machine.
// And the restore loop's agent_sessions block must link
// the id it resolved onto the already-adopted live session, or model-sync never has a
// thread to read and the fallback deletion leaves the chip frozen on a stale stamp.
test('getCodexLatestModel is gone everywhere and the agent_sessions restore block links the resolved thread id onto the adopted session', () => {
  for (const file of ['lib/coding-agent-models.js', 'workers/read-pool-worker.js', 'server.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(
      source,
      /getCodexLatestModel/,
      `${file} must not reference getCodexLatestModel (the newest-thread fallback is deleted)`,
    );
  }

  const source = readServerSource();
  const logIndex = source.indexOf('restoring from agent_sessions');
  assert.notEqual(logIndex, -1, 'the restore loop must still log the agent_sessions restore');
  const branchIndex = source.lastIndexOf('choice.source === \'agent_sessions\'', logIndex);
  assert.notEqual(branchIndex, -1, 'the agent_sessions branch must precede its restore log line');
  const block = source.slice(branchIndex, logIndex);
  assert.match(
    block,
    /_earlyAdopted\.has\(t\.session_id\)/,
    'the agent_sessions block must look up the early-adopted live session',
  );
  assert.match(
    block,
    /_seedCodexBindingFromRestoreChoice\(sessions\.get\(t\.session_id\), choice,/,
    'the agent_sessions block must link the resolved thread id onto the adopted live session',
  );
});

// (per-model execution profiles): the no-write stop decision and the kill
// live in the progress guard, never in a status read. The only PTY kill primitive is
// killSessionProcess(session, reason) in lib/session-class.js (the single kill authority);
// neither file may touch ptyProcess.kill directly.
test('only worker-progress-guard.js kills a worker for lack of progress; the status read does not', () => {
  const lib = path.join(__dirname, '..', 'lib', 'session-create');
  const observability = fs.readFileSync(path.join(lib, 'worker-observability.js'), 'utf8');
  const guard = fs.readFileSync(path.join(lib, 'worker-progress-guard.js'), 'utf8');
  const guardReasons = [...guard.matchAll(/killSessionProcess\([^,]+,\s*([^)]+)\)/g)].map((m) => m[1]);
  // the proxy-budget site also carries the lead's
  // journaled stop (kind worker_lead_stop → SIGTERM); still the only two decision points.
  assert.deepEqual(guardReasons.slice().sort(), ["'worker_budget_stop'", "'worker_lead_stop', { signal: 'SIGTERM' }", 'code'], 'worker-progress-guard.js kills in exactly three literals: the repetition stop, the proxy-budget stop and the lead stop riding the same budget poll');
  assert.equal(/ptyProcess\??\.kill/.test(guard), false, 'worker-progress-guard.js must go through lib/session-class.js killSessionProcess, not ptyProcess.kill');
  assert.equal(/ptyProcess\??\.kill/.test(observability), false, 'worker-observability.js must not kill the worker pty directly');
  assert.equal(/killSessionProcess\(/.test(observability), false, 'worker-observability.js never kills: the budget kill site is the progress guard');
});

test('no 16384 output-cap fallback remains in the proxy; the policy constant is defined in exactly one line', () => {
  const root = path.join(__dirname, '..');
  const files = [path.join(root, 'oauth-proxy.js')];
  const dir = path.join(root, 'lib', 'model-proxy');
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.js')) files.push(path.join(dir, f));
  const hits = [];
  for (const f of files) fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (l.includes('POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST = ')) hits.push(`${path.basename(f)}:${i + 1}`); });
  assert.equal(hits.length, 1, hits.join(', '));
  assert.match(hits[0], /^output-cap\.js:/);
});

test('worker-profile-calibrate opens the DB read-only and never imports db.js', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bin', 'worker-profile-calibrate.js'), 'utf8');
  assert.match(source, /readonly: true/);
  assert.doesNotMatch(source, /require\(['"]\.\.\/db['"]\)|initDb/);
});

// Codex thread binding is a creation invariant.
test('codex thread binding: one seed helper, a live restore-codex gate, and a [codex-link] success log', () => {
  const source = readServerSource();
  assert.match(source, /function _seedCodexBindingFromRestoreChoice\(/);
  const calls = source.match(/_seedCodexBindingFromRestoreChoice\(/g) || [];
  assert.ok(calls.length >= 4, 'helper is defined and called for early, in-loop and deferred sessions');
  assert.ok(!source.includes('restoreArgs === t.args'), 'the dead reference-equality gate must stay gone');
  const start = source.indexOf('function _linkCodexThreadToSession(');
  const end = source.indexOf('\nfunction ', start + 10);
  assert.match(source.slice(start, end), /\[codex-link\] \$\{ctmSessionId\.slice\(0, 8\)\} → /, '_linkCodexThreadToSession logs each successful binding');
});

// an ADOPTED
// same-build host keeps its mirrors alive, so a full-screen Claude's stale normal-buffer residue survives
// every CTM restart. The host-adopted site asks that session's mirror to drop it, fire-and-forget.
test('the host-adopted branch scrubs a Claude mirror\'s normal residue, never awaiting it', () => {
  const source = readServerSource();
  const fnStart = source.indexOf('async function _adoptStartupTaskSession(');
  assert.notEqual(fnStart, -1, '_adoptStartupTaskSession definition not found');
  const fnEnd = source.indexOf('\n// Yield between the major phases', fnStart);
  assert.notEqual(fnEnd, -1, '_adoptStartupTaskSession end anchor not found');
  const fnBody = source.slice(fnStart, fnEnd);
  // The call sits in the same `onCurrent` owner boundary as the 'host-adopted' diagnostic.
  const adoptedIdx = fnBody.indexOf("recordSessionDiagnostic(id, 'host-adopted'");
  assert.notEqual(adoptedIdx, -1, 'the host-adopted diagnostic site not found');
  const site = fnBody.slice(adoptedIdx, adoptedIdx + 400);
  assert.match(site, /scrubMirrorNormalResidue\(session, id\)/,
    'the host-adopted site must ask the session mirror to scrub its normal residue');
  assert.match(site, /This mirror survived the restart untouched/, 'the site carries its source comment');
  assert.doesNotMatch(fnBody, /await\s+scrubMirrorNormalResidue/,
    'adoption must never block on the scrub');
});

test('scrubMirrorNormalResidue posts only for Claude, through the headless channel, with a 10s timeout', () => {
  const source = readServerSource();
  const start = source.indexOf('function scrubMirrorNormalResidue(');
  assert.notEqual(start, -1, 'scrubMirrorNormalResidue definition not found');
  const end = source.indexOf('\n// @@part ', start); // the bundle's part boundary right after this file
  assert.notEqual(end, -1, 'scrubMirrorNormalResidue end anchor not found');
  const body = source.slice(start, end);
  assert.match(body, /agentType !== 'claude'/, 'only a Claude session is scrubbed');
  assert.match(body, /session\.agentType \|\| detectAgentType\(session\.cmd \|\| ''\)/,
    'the agent type comes from session.agentType or the pure detector');
  assert.match(body, /headlessWorker/, 'the scrub goes over the same channel serialize uses');
  assert.match(body, /type: 'scrub-normal-under-alt'/, 'the op name is scrub-normal-under-alt');
  assert.match(body, /reason: 'timeout'/, 'a 10 s timeout records reason:timeout');
  assert.match(body, /10000/, 'the timeout is 10 s');
  assert.match(body, /'mirror-normal-residue-scrubbed'/, 'the outcome is recorded as a session diagnostic');
  assert.match(body, /session\._cachedSnapshotDirty = true/, 'a real scrub dirties the cached snapshot');
  assert.doesNotMatch(body, /await\s+headlessWorker/, 'the post is fire-and-forget');
});
