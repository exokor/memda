'use strict';
// Server-side restore fixes:
//
//   * Ceiling (critical): lib/restore-wire-contract.js keyed "the auto-attempt ceiling is exhausted"
//        on `shouldAttempt().reason === 'auto-ceiling'` alone. The real backoff checks its
//        COOLDOWN first, so a failure that lands inside its own cooldown window at
//        attempt >= maxAutoAttempts reports reason:'cooldown' -- and the payload said
//        retryable:true forever, which made the exhausted card unreachable on exactly the
//        route that produces it. Exhaustion is now ALSO true by attempt count.
//   * Attach bail (important): handleAttach's memda site emitted the generic classified payload for every
//        `started === false` bail, several of which are followed by NO server retry at all
//        (rollout-compaction bail, backoff skip). Wake-capacity used to own its own UI notice
//        (session-wake-blocked) -> emit NOTHING; anything else -> retryable:false. The
//        wake-capacity notice is GONE (the live-session count limit was removed), so every bail
//        now takes the retryable:false branch; this file pins the removal as well as the emit.
//   * Starting status (important): sendDeferredRestoreStatus trusted only the caller's `starting`, which is
//        false for an unfocused/prewarm client even while `session._restoreStarting` is true --
//        so the client dismissed the cover and wrote the xterm "Terminal restore deferred"
//        notice mid-retry (two surfaces, the exact pathology the single loading surface removed).
//   * Backoff key (minor): the backoff recorded the attempt under `session.id` while every read used
//        `task.session_id`; one identifier now keys both sides.
//
// Unit-level: the wire-contract module is required directly (small standalone lib, injected
// deps); the server functions are vm-sliced out of the real server.js text, same pattern as
// tests/deferred-restore-starting-push.test.js and
// tests/terminal-bootstrap-deferred-serves-snapshot.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { restoreFailureWirePayload } = require('../lib/restore-wire-contract');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;

function makeDeps({ blocked = null, shouldAttempt, peekState = null, maxAutoAttempts = 4 } = {}) {
  return {
    getSessionResumeBlocked: () => blocked,
    restoreBackoff: {
      shouldAttempt: () => (shouldAttempt ? shouldAttempt() : { allow: true, reason: 'first', retryAfterMs: 0 }),
      peek: () => (peekState ? { ...peekState } : null),
    },
    maxAutoAttempts,
  };
}

// ---------------------------------------------------------------- the attempt ceiling

test('a failure inside its own cooldown at the attempt ceiling is NOT retryable', () => {
  const payload = restoreFailureWirePayload('sess-ceiling', { code: 'restore_prepare_failed', message: 'boom' }, makeDeps({
    shouldAttempt: () => ({ allow: false, reason: 'cooldown', retryAfterMs: 30000 }),
    peekState: { count: 4 },
    maxAutoAttempts: 4,
  }));
  assert.equal(payload.retryable, false, 'attempt 4 of max 4 is exhausted whatever the cooldown says');
  assert.equal(payload.attempt, 4);
  assert.equal(payload.maxAttempts, 4);
  assert.equal(payload.retryAfterMs, undefined, 'retryAfterMs must be omitted when not retryable');
});

test('over the ceiling (attempt > maxAutoAttempts) is not retryable either', () => {
  const payload = restoreFailureWirePayload('sess-over', { code: 'restore_prepare_failed' }, makeDeps({
    shouldAttempt: () => ({ allow: true, reason: 'retry', retryAfterMs: 100 }),
    peekState: { count: 7 },
    maxAutoAttempts: 4,
  }));
  assert.equal(payload.retryable, false);
});

test('below the ceiling in a cooldown stays retryable (no regression on the retry path)', () => {
  const payload = restoreFailureWirePayload('sess-mid', { code: 'restore_prepare_failed' }, makeDeps({
    shouldAttempt: () => ({ allow: true, reason: 'retry', retryAfterMs: 1500 }),
    peekState: { count: 2 },
    maxAutoAttempts: 4,
  }));
  assert.equal(payload.retryable, true);
  assert.equal(payload.retryAfterMs, 1500);
});

test('an explicit retryable:false override wins over a healthy backoff', () => {
  const payload = restoreFailureWirePayload('sess-override', {
    code: 'memda_restore_not_started',
    message: 'Memda session failed to resume.',
    retryable: false,
  }, makeDeps({}));
  assert.equal(payload.retryable, false);
  assert.equal(payload.retryAfterMs, undefined);
});

test('the override cannot manufacture retryable:true over a real block', () => {
  const payload = restoreFailureWirePayload('sess-blocked', {
    code: 'x',
    retryable: true,
  }, makeDeps({ blocked: { code: 'missing_codex_rollout', message: 'gone' } }));
  assert.equal(payload.retryable, false);
});

// ---------------------------------------------------------------- the attach-site bail

test('the wake-capacity notice surface is gone from the lifecycle split part', () => {
  // The marker helper, the notice emitter and the stored detail are all deleted with the removed
  // live-session count limit; nothing may consult them any more (a later follow-up removed them).
  const recordLifecycle = require('../server/parts/26-record-lifecycle');
  for (const name of ['_wakeBlockedNoticeOwnsUi', '_notifyLifecycleWakeBlocked', '_wakeBlockedDetail']) {
    assert.equal(name in recordLifecycle, false, `${name} must not be exported any more`);
  }
});

test('the attach site is source-wired to the classification (no bare generic emit)', () => {
  const attachIdx = server.indexOf("session._restoreDeferred && (session._restoreTask?.type === 'memda' || session._restoreTask?.type === 'dsh')");
  assert.ok(attachIdx > 0, 'finds handleAttach memda site A');
  const region = server.slice(attachIdx, attachIdx + 2600);
  assert.match(region, /_restoreFailureWirePayload\(msg\.id/, 'site A emits the classified payload');
  assert.match(region, /retryable:\s*false/,
    'every started===false bail has no server retry behind it -- it must say so on the wire');
});

// ---------------------------------------------------------------- the starting status

test('sendDeferredRestoreStatus reports starting when the session is already starting', () => {
  const ctx = {
    console,
    JSON,
    String,
    Number,
    _ensureScrollbackTailCache() {},
    sendCachedSnapshot: () => false,
    recordSessionDiagnostic() {},
    normalizeSnapshotScrollbackRows: () => 0,
    _wsSend: (client, text) => client.sent.push(JSON.parse(text)),
  };
  vm.runInNewContext(
    `${extractFunctionSource(server, 'sendDeferredRestoreStatus', { kind: 'function' }).text}\nthis._fn = sendDeferredRestoreStatus;`,
    ctx,
  );
  const send = ctx._fn;

  // The pathology: an unfocused/prewarm client's _maybeAutoStartDeferredRestore returns false,
  // but the restore IS already in flight -- the old code told the client "deferred", which
  // dismissed the cover and wrote the xterm notice mid-retry.
  const midRetry = { sent: [], readyState: 1 };
  send(midRetry, { id: 'sid', _restoreStarting: true }, 'sid', 120, 30, 'attach', { starting: false });
  assert.equal(midRetry.sent.length, 1);
  assert.equal(midRetry.sent[0].starting, true, 'session._restoreStarting is the truth about "is a restore running"');
  assert.match(midRetry.sent[0].message, /Starting terminal process/);

  // A genuinely deferred (not started) session is unchanged.
  const parked = { sent: [], readyState: 1 };
  send(parked, { id: 'sid', _restoreStarting: false }, 'sid', 120, 30, 'attach', { starting: false });
  assert.equal(parked.sent[0].starting, false);
  assert.match(parked.sent[0].message, /deferred until this tab is activated/);
});

// ---------------------------------------------------------------- the live verifier

// The verifier is a live-only script (it needs a dev instance + puppeteer), so this is a
// structural gate on the ONE property review found broken: both xterm-buffer checks read the
// buffer once at the end, AFTER the successful activation's full reset -- i.e. they could not
// fail. They must now also be sampled inside the retry-window poll loop.
test('the live verifier samples the xterm buffer inside the retry poll loop', () => {
  const verifier = fs.readFileSync(path.join(__dirname, '..', 'bin', 'verify-restart-resume-ux.js'), 'utf8');
  const loopStart = verifier.indexOf('const seenLabels = new Set();');
  const loopEnd = verifier.indexOf("label: 'two deferred-restore-prepare-failed rows", loopStart);
  assert.ok(loopStart > 0 && loopEnd > loopStart, 'finds the retry-window poll loop');
  const loop = verifier.slice(loopStart, loopEnd);
  assert.match(loop, /xtermBufferText\(page, sessionId\)/,
    'the retry-window poll loop must sample the xterm buffer, not only the end-of-run read');
  assert.match(loop, /sawFailedBannerDuringRetries = true/);
  assert.match(loop, /sawRestoringPlaceholderDuringRetries = true/);
  assert.match(verifier, /const neverShowedFailedBanner = !sawFailedBannerDuringRetries/,
    'the gate must AND the sampled result into the verdict');
  assert.match(verifier, /const neverShowedRestoringPlaceholder = !sawRestoringPlaceholderDuringRetries/);
});

// ---------------------------------------------------------------- the backoff key

test('the backoff attempt is recorded under the SAME identifier every read uses', () => {
  const startIdx = server.indexOf('async function _startDeferredRestoreSessionAttempt(');
  assert.ok(startIdx > 0);
  const endIdx = server.indexOf('\nfunction _setDeferredRestoreStarting(', startIdx);
  assert.ok(endIdx > startIdx);
  const region = server.slice(startIdx, endIdx);
  const recordMatch = region.match(/_restoreBackoff\.recordAttempt\(([^,]+),/);
  assert.ok(recordMatch, 'finds the recordAttempt call');
  assert.equal(recordMatch[1].trim(), '_restoreBackoffKey',
    'recordAttempt must key on the same identifier shouldAttempt/peek/recordSuccess read (task.session_id)');
  assert.match(region, /const _restoreBackoffKey = String\(session\._restoreTask\?\.session_id \|\| session\.id \|\| ''\)/);
});

// ---------------------------------------------------------------- the server-side MCP-readiness wait

test('both real-launch call sites invoke the server-side MCP-readiness wait', () => {
  const restoreFnIdx = server.indexOf('async function _startDeferredRestoreSessionNow(session, opts = {}) {');
  assert.ok(restoreFnIdx > 0);
  const restoreWaitIdx = server.indexOf('_awaitCodexMcpReadinessForPlan(', restoreFnIdx);
  assert.ok(restoreWaitIdx > restoreFnIdx, 'expected the mcp-readiness wait inside _startDeferredRestoreSessionNow');

  // The interactive prepared-create body moved verbatim to lib/session-create/prepared.js. Read the ACTUAL moved
  // implementation and bound the search to its own function -- an unbounded server.js indexOf would
  // reach a later, unrelated site and pass for the wrong reason now that server.js keeps only the
  // thin wrapper.
  const prepared = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'prepared.js'), 'utf8');
  const createFnIdx = prepared.indexOf('async function handleCreatePrepared(ws, msg) {');
  const createFnEndIdx = prepared.indexOf('\n  return handleCreatePrepared;', createFnIdx);
  assert.ok(createFnIdx > 0 && createFnEndIdx > createFnIdx,
    'expected the extracted prepared-create handler in lib/session-create/prepared.js');
  const createWaitIdx = prepared.indexOf('_awaitCodexMcpReadinessForPlan(', createFnIdx);
  assert.ok(createWaitIdx > createFnIdx && createWaitIdx < createFnEndIdx,
    'expected the mcp-readiness wait inside the extracted prepared-create handler');
});

test('in _startDeferredRestoreSessionNow the wait runs after transcript restore, before resume-storm admission', () => {
  const restoreFnIdx = server.indexOf('async function _startDeferredRestoreSessionNow(session, opts = {}) {');
  assert.ok(restoreFnIdx > 0);
  const waitIdx = server.indexOf('_awaitCodexMcpReadinessForPlan(', restoreFnIdx);
  assert.ok(waitIdx > restoreFnIdx);
  const transcriptFailedIdx = server.lastIndexOf("'TranscriptRestoreFailed'", waitIdx);
  assert.ok(transcriptFailedIdx > restoreFnIdx && transcriptFailedIdx < waitIdx,
    'the wait must come AFTER the transcript-restore-failed handling');
  const stormAdmissionIdx = server.indexOf('if (RESUME_STORM_BUDGET_ENABLED) {', waitIdx);
  assert.ok(stormAdmissionIdx > waitIdx,
    'the wait must come BEFORE the resume-storm admission block, so it never holds a storm ticket');
});
