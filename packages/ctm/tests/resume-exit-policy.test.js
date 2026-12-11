'use strict';
// @test-inputs: ../server.js ../lib/park-exit-claim.js ../lib/resume-admission.js ../lib/session-create/native-lead-lifetime.js ../lib/live-defer-announce.js ../lib/session-create/response.js ../server/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { claimParkExit } = require('../lib/park-exit-claim');
const { sessionPolicy } = require('../lib/session-class');
const {
  clearResumeFailureExit,
  markResumeFailureExit,
  resumeExitContext,
  sessionExitPersistenceDecision,
} = require('../lib/resume-admission');

test('a watchdog failure remains a failed resume after the loading flag is cleared', () => {
  const session = { _resumeLoading: true, _resumeAttemptFailed: false };

  markResumeFailureExit(session, { code: 'resume_no_frame', source: 'first-frame-watchdog' });
  session._resumeLoading = false;

  assert.deepStrictEqual(resumeExitContext(session), {
    failedBeforeReady: true,
    preserveStartupTask: true,
    code: 'resume_no_frame',
    source: 'first-frame-watchdog',
  });
});

test('readiness clears a stale resume-failure disposition', () => {
  const session = { _resumeLoading: true, _resumeAttemptFailed: true };
  markResumeFailureExit(session, { code: 'resume_no_frame', source: 'watchdog' });

  session._resumeLoading = false;
  clearResumeFailureExit(session);

  assert.deepStrictEqual(resumeExitContext(session), {
    failedBeforeReady: false,
    preserveStartupTask: false,
    code: '',
    source: '',
  });
});

test('resume failures and exhausted resumable crashes defer instead of retiring startup identity', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    intentionalKill: false,
    exitCode: 0,
    isResumable: true,
    resumeContext: { failedBeforeReady: true, preserveStartupTask: true },
  }), { action: 'defer', reason: 'resume-failure' });

  assert.deepStrictEqual(sessionExitPersistenceDecision({
    intentionalKill: false,
    exitCode: 137,
    isResumable: true,
    resumeContext: { failedBeforeReady: false, preserveStartupTask: false },
  }), { action: 'defer', reason: 'resumable-crash' });

  assert.deepStrictEqual(sessionExitPersistenceDecision({
    intentionalKill: false,
    exitCode: 0,
    signal: 15,
    isResumable: true,
    resumeContext: { failedBeforeReady: false, preserveStartupTask: false },
  }), { action: 'defer', reason: 'resumable-crash' });
});

test('explicit close and clean provider completion still retire startup identity', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    intentionalKill: true,
    exitCode: 137,
    isResumable: true,
    resumeContext: { failedBeforeReady: true, preserveStartupTask: true },
  }), { action: 'retire', reason: 'intentional-close' });

  assert.deepStrictEqual(sessionExitPersistenceDecision({
    intentionalKill: false,
    exitCode: 0,
    isResumable: true,
    resumeContext: { failedBeforeReady: false, preserveStartupTask: false },
  }), { action: 'retire', reason: 'clean-exit' });
});

test('a class that does not defer on abnormal exit retires (worker-exit); omitting the option changes nothing', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    exitCode: 143, signal: 15, isResumable: true, deferOnAbnormalExit: false,
  }), { action: 'retire', reason: 'worker-exit' });
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    resumeContext: { failedBeforeReady: true }, deferOnAbnormalExit: false,
  }), { action: 'retire', reason: 'worker-exit' });
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    intentionalKill: true, deferOnAbnormalExit: false,
  }), { action: 'retire', reason: 'intentional-close' });
  assert.deepStrictEqual(sessionExitPersistenceDecision({ exitCode: 143, isResumable: true }), { action: 'defer', reason: 'resumable-crash' });
  assert.deepStrictEqual(sessionExitPersistenceDecision({ resumeContext: { failedBeforeReady: true } }), { action: 'defer', reason: 'resume-failure' });
});

test('a handed-off eof exit with an unknown code is deferred, not retired as clean', () => {
  const resumeContext = { failedBeforeReady: false, preserveStartupTask: false };
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    exitCode: null, signal: null, exitSource: 'eof', isResumable: true, resumeContext,
  }), { action: 'defer', reason: 'unknown-exit' });

  assert.deepStrictEqual(sessionExitPersistenceDecision({
    intentionalKill: true, exitCode: null, signal: null, exitSource: 'eof', isResumable: true, resumeContext,
  }), { action: 'retire', reason: 'intentional-close' });

  assert.deepStrictEqual(sessionExitPersistenceDecision({
    exitCode: null, signal: null, exitSource: 'eof', isResumable: false, resumeContext,
  }), { action: 'retire', reason: 'clean-exit' });

  // A real exit code with an eof source is still a real exit.
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    exitCode: 0, signal: null, exitSource: 'eof', isResumable: true, resumeContext,
  }), { action: 'retire', reason: 'clean-exit' });
});

// An idle lifecycle park of an adopted / handed-off session must own its exit: the adopted
// onPtyExit must settle the park's exit-waiter and stop, instead of running the clean-exit
// path that retires (deletes) the startup_tasks row. A handed-off PTY reports every exit as
// { exitCode: null, signal: null, exitSource: 'eof' }, which is an unknown exit, not a clean one.

test('claimParkExit: waiter set and parking resolves once with the exit and returns true', () => {
  const calls = [];
  const session = { _parking: true, _parkExitResolve: (exit) => calls.push(exit) };
  assert.equal(claimParkExit(session, { exitCode: null, signal: null }), true);
  assert.deepEqual(calls, [{ exitCode: null, signal: null }]);
  assert.equal(typeof session._parkExitedAt, 'number');
  assert.ok(session._parkExitedAt > 0);
});

test('claimParkExit: waiter set but not parking still resolves and returns false', () => {
  const calls = [];
  const session = { _parking: false, _parkExitResolve: (exit) => calls.push(exit) };
  assert.equal(claimParkExit(session, { exitCode: 1, signal: 9 }), false);
  assert.deepEqual(calls, [{ exitCode: 1, signal: 9 }]);
});

test('claimParkExit: no waiter and not parking returns false without throwing', () => {
  assert.equal(claimParkExit({}, { exitCode: 0, signal: null }), false);
  assert.equal(claimParkExit({ _parking: false }), false);
});

test('claimParkExit: null session returns false', () => {
  assert.equal(claimParkExit(null, { exitCode: 0 }), false);
  assert.equal(claimParkExit(undefined), false);
});

// Builds the REAL adopted onPtyExit from server.js (never a copy): slices from its declaration
// up to and including the sessionExitPersistenceDecision({ ... }) call, closes the function, and
// runs it with stubbed collaborators.
function buildAdoptedOnPtyExit() {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSrc.indexOf('const onPtyExit = async (');
  assert.ok(start > 0, 'adopted onPtyExit not found in server.js -- source drifted, update the markers');
  const callIdx = serverSrc.indexOf('sessionExitPersistenceDecision({', start);
  assert.ok(callIdx > start, 'sessionExitPersistenceDecision call not found after onPtyExit');
  const endMarker = '});';
  const endIdx = serverSrc.indexOf(endMarker, callIdx);
  assert.ok(endIdx > callIdx, 'end of sessionExitPersistenceDecision call not found');
  const slice = serverSrc.slice(start, endIdx + endMarker.length);
  // The function is cut right after the decision call; close it and surface the decision.
  const body = `${slice}\n      return { reachedDecision: true, exitPersistence };\n    };\n    return onPtyExit;`;
  return new Function(
    'id', 'session', 'agentType', 'sessionInputAuthority', 'outputFlushTimer', 'flushOutput', 'sbTimer',
    'exitLeadOwner', 'exitLeadTokenOwner', 'leadRouteCleanup',
    'flushScrollback', 'ptyDataHandler', 'oauthProxySupervisor', 'delegateWorker', 'getShuttingDown',
    'claimParkExit', 'sessionExitPersistenceDecision', 'canResumeAgent', 'resumeExitContext', 'sessionPolicy',
    'require',
    // _isShuttingDown is read as a free identifier in the source; expose it through a getter-backed with-less shim.
    `let _isShuttingDown = getShuttingDown(); ${body}`,
  );
}

function makeHarness({ parking, shuttingDown = false, agentRole = 'lead', workerToken = null, id = 'sess-1' } = {}) {
  const log = [];
  const resolved = [];
  const session = {
    id,
    agentRole,
    _workerToken: workerToken,
    _parking: parking,
    _intentionalKill: false,
    _parkExitResolve: (exit) => { resolved.push(exit); log.push('park-resolve'); },
  };
  const decisions = [];
  const exitLeadOwner = Object.freeze({ processGeneration: 9, harness: 'claude-code', providerThreadId: `thread-${id}` });
  const exitLeadTokenOwner = Object.freeze({ token: `ctml-${id}`, processGeneration: 9, purpose: 'routed-primary' });
  session._leadRouteTokenOwnership = exitLeadTokenOwner;
  const capturedOwners = { pickTable: [] };
  // Production computes this in the adoption scope BEFORE `onPtyExit` is declared --
  // `null` for a worker, and for a non-worker the cleanup FACTORY the exit handler hands to
  // runLeadRouteLifetimeCleanup. The factory is a collaborator here, so the harness fakes it and records
  // every call; the real lifetime module drives the call.
  const lifetimeCleanupCalls = [];
  const leadRouteCleanup = agentRole === 'worker'
    ? null
    : { cleanup: async (event, options) => {
      lifetimeCleanupCalls.push({ event, options });
      log.push('lead-cleanup:' + id);
      return { ok: true };
    } };
  const stubs = {
    sessionInputAuthority: { observeProvider: () => log.push('observe') },
    // releaseWorkerCredential and recordSessionExit are the REAL implementations, so the worker branch is exercised through the same
    // release/stamp path production runs -- the exit writer is a collaborator of the slice, never inlined here.
    delegateWorker: { recordSessionExit: require('../lib/session-create/worker-observability').recordSessionExit, retireWorkerOnExit: () => log.push('retireWorkerOnExit'), releaseWorkerCredential: require('../lib/session-create/worker-boot-retire').createBootRetire({}).releaseWorkerCredential },
    oauthProxySupervisor: { revokeWorkerToken: () => { log.push('revoke'); return Promise.resolve(); } },
    decide: (args) => { log.push('decision'); decisions.push(args); return sessionExitPersistenceDecision(args); },
  };
  // The adopted onPtyExit non-worker branch requires exactly TWO modules --
  // './lib/session-create/native-lead-lifetime' (the REAL module, so its runLeadRouteLifetimeCleanup really
  // drives the captured cleanup factory) and './lib/session-create/subagent-pick-table' (stubbed). Throw on
  // any other specifier, so a newly added, unlisted require in the sliced source fails loudly instead of
  // silently returning junk.
  const requireStub = (spec) => {
    if (String(spec).endsWith('native-lead-lifetime')) {
      return require('../lib/session-create/native-lead-lifetime');
    }
    if (String(spec).endsWith('subagent-pick-table')) {
      return { forget: (sessionId, capturedOwner) => {
        capturedOwners.pickTable.push({ sessionId, capturedOwner });
        log.push('pick-forget:' + sessionId);
        return Promise.resolve();
      } };
    }
    throw new Error(`unexpected require('${spec}') in the adopted onPtyExit slice -- add a stub here`);
  };
  const factory = buildAdoptedOnPtyExit();
  const onPtyExit = factory(
    id, session, 'claude', stubs.sessionInputAuthority, null, () => {}, null, exitLeadOwner, exitLeadTokenOwner,
    leadRouteCleanup,
    () => {}, () => {}, stubs.oauthProxySupervisor, stubs.delegateWorker, () => shuttingDown,
    claimParkExit, stubs.decide, () => true, () => ({ failedBeforeReady: false, preserveStartupTask: false }), sessionPolicy,
    requireStub,
  );
  return { onPtyExit, session, log, resolved, decisions, exitLeadOwner, exitLeadTokenOwner, capturedOwners, lifetimeCleanupCalls };
}

test('adopted onPtyExit: an in-flight park claims the exit and returns before any retire path', async () => {
  const h = makeHarness({ parking: true });
  const result = await h.onPtyExit({ exitCode: null, signal: null, exitSource: 'eof' });
  assert.equal(result, undefined, 'handler returned early (no decision result)');
  assert.deepEqual(h.resolved, [{ exitCode: null, signal: null }], 'park waiter settled with the exit');
  assert.equal(h.decisions.length, 0, 'sessionExitPersistenceDecision never called');
  assert.ok(!h.log.includes('retireWorkerOnExit'), 'worker retirement never reached');
  assert.ok(!h.log.includes('decision'));
  assert.equal(h.session._exitCode, undefined, '_exitCode not stamped by an owned park exit');
});

test('adopted onPtyExit: not parking, an eof exit reaches the decision with exitSource eof and defers', async () => {
  const h = makeHarness({ parking: false });
  const exitEvent = { exitCode: null, signal: null, exitSource: 'eof' };
  const result = await h.onPtyExit(exitEvent);
  assert.equal(h.decisions.length, 1);
  assert.equal(h.decisions[0].exitSource, 'eof');
  assert.equal(h.decisions[0].exitCode, null);
  assert.deepEqual(result.exitPersistence, { action: 'defer', reason: 'unknown-exit' });
  assert.deepEqual(h.resolved, [{ exitCode: null, signal: null }], 'a lazily created waiter is still settled');
  // This non-worker adopted session's exit runs the lead-route LIFETIME cleanup exactly once,
  // driven by the real runLeadRouteLifetimeCleanup, with the exact exit event and the adopted reason.
  assert.equal(h.lifetimeCleanupCalls.length, 1, 'the lead-route lifetime cleanup ran exactly once');
  assert.equal(h.lifetimeCleanupCalls[0].event, exitEvent, 'the cleanup received the exact exit event object');
  assert.equal(h.lifetimeCleanupCalls[0].options.reason, 'adopted-pty-exit');
  assert.deepEqual(h.capturedOwners.pickTable, [{ sessionId: 'sess-1', capturedOwner: h.exitLeadOwner }]);
  // The pick-table forget runs immediately after the lifetime cleanup on the same non-worker branch.
  assert.equal(
    h.log[h.log.indexOf('lead-cleanup:sess-1') + 1],
    'pick-forget:sess-1',
    'the pick-table forget runs immediately after the lead-route lifetime cleanup',
  );
  assert.ok(!h.log.includes('revoke'), 'no worker-token revoke for a non-worker session');
});

test('adopted onPtyExit: a worker exit revokes its worker token and never the lead route', async () => {
  const h = makeHarness({ parking: false, agentRole: 'worker', workerToken: 'ctmw-worker-1', id: 'sess-w' });
  await h.onPtyExit({ exitCode: 0, signal: null, exitSource: 'eof' });
  assert.ok(h.log.includes('revoke'), 'a worker exit revokes its worker token');
  // A worker's captured cleanup is null (production computes it that way), so the lifetime
  // cleanup never runs on the worker branch.
  assert.equal(h.lifetimeCleanupCalls.length, 0, 'a worker exit never runs the lead-route lifetime cleanup');
  assert.ok(!h.log.some((entry) => String(entry).startsWith('lead-cleanup:')), 'a worker exit never runs a lead-route cleanup');
});

test('adopted onPtyExit: shutting down with no park still returns before the decision', async () => {
  const h = makeHarness({ parking: false, shuttingDown: true });
  await h.onPtyExit({ exitCode: null, signal: null, exitSource: 'eof' });
  assert.equal(h.decisions.length, 0);
});

// ---------------------------------------------------------------------------------------------
// EXIT TRUTH.
// The create path (lib/session-create/response.js) omitted `exitSource`, so a handed-off PTY's
// { exitCode: null, exitSource: 'eof' } read as `Number(null) === 0` -> clean-exit, and its defer
// branch stamped `session_crash_loop` ("automatic recovery was exhausted") even when no automatic
// restart ever ran. One test pins the create caller; another pins the pure block chooser it now uses.
// ---------------------------------------------------------------------------------------------

const { deferBlockForExit } = require('../lib/resume-blocked-wire');

// Slice the create path's real exit handler out of response.js -- never a copy -- from its
// declaration through the end of its `exitPersistence.action === 'defer'` branch.
function createPathOnPtyExitSlice() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8');
  const start = src.indexOf('const onPtyExit = async (exitEvent) => {');
  assert.ok(start > 0, 'create-path onPtyExit not found in response.js -- source drifted, update the marker');
  const deferIdx = src.indexOf("if (exitPersistence.action === 'defer') {", start);
  assert.ok(deferIdx > start, 'the create-path defer branch was not found after onPtyExit');
  // The branch ends where the next statement of the same closure begins.
  const afterDefer = src.indexOf('\n      const completeNormalExit', deferIdx);
  assert.ok(afterDefer > deferIdx, 'the end of the create-path defer branch was not found');
  return { src, slice: src.slice(start, afterDefer) };
}

test('the create-path onPtyExit passes exitSource and defers through deferBlockForExit', () => {
  const { slice } = createPathOnPtyExitSlice();

  // 1. the handler destructures exitSource from its exit event
  assert.match(slice, /const \{ exitCode, signal, exitSource \} = exitEvent \|\| \{\};/,
    'the create-path onPtyExit must destructure exitSource from exitEvent');

  // 2. the same exitSource reaches the decision
  const callIdx = slice.indexOf('sessionExitPersistenceDecision({');
  assert.ok(callIdx > 0, 'the create path must still call sessionExitPersistenceDecision');
  const callEnd = slice.indexOf('});', callIdx);
  assert.ok(callEnd > callIdx, 'the sessionExitPersistenceDecision call was not terminated');
  assert.match(slice.slice(callIdx, callEnd), /\bexitSource\b/,
    'the create path must pass exitSource into sessionExitPersistenceDecision');

  // 3. the defer branch asks the pure helper for its block instead of inlining a verdict
  assert.match(slice, /deferBlockForExit\(/, 'the create-path defer branch must call deferBlockForExit');

  // 4. no inline crash-loop verdict survives
  assert.ok(!slice.includes('session_crash_loop'),
    "the create-path defer branch must not inline 'session_crash_loop' -- the block comes from deferBlockForExit");

  // 5. an unknown exit must not stamp an unconditional block flag
  assert.doesNotMatch(slice, /_resumeBlocked = true/,
    'the create-path defer branch must not set _resumeBlocked = true unconditionally');
});

test('an unknown (eof, null-code) exit is a defer with no block, so it presents as exited', () => {
  const decision = sessionExitPersistenceDecision({ exitCode: null, exitSource: 'eof', isResumable: true });
  assert.deepStrictEqual(decision, { action: 'defer', reason: 'unknown-exit' });
  assert.equal(deferBlockForExit({
    exitPersistence: decision,
    latestResumeExit: { failedBeforeReady: false, code: '', preserveStartupTask: false },
    exitCode: null,
    signal: null,
    autoRestartCount: 0,
    label: 'Claude Code',
  }), null, 'an unknown exit defers with no resume block');
});

test('deferBlockForExit picks the block from the exit evidence (all four outcomes)', () => {
  const defer = (reason) => ({ action: 'defer', reason });
  const opts = (over = {}) => ({
    exitPersistence: defer('resumable-crash'),
    latestResumeExit: { failedBeforeReady: false, code: '', preserveStartupTask: false },
    exitCode: 1, signal: null, autoRestartCount: 1, label: 'Claude Code',
    ...over,
  });

  // 1. a resume that never became ready keeps its own resume code
  assert.deepStrictEqual(
    deferBlockForExit(opts({ latestResumeExit: { failedBeforeReady: true, code: 'resume_no_frame' } })),
    { code: 'resume_no_frame', message: 'Claude Code did not become ready while resuming.' },
  );
  assert.deepStrictEqual(
    deferBlockForExit(opts({ latestResumeExit: { failedBeforeReady: true, code: '' } })),
    { code: 'resume_failed', message: 'Claude Code did not become ready while resuming.' },
  );

  // 2. an unknown exit carries NO block
  assert.equal(deferBlockForExit(opts({ exitPersistence: defer('unknown-exit'), exitCode: null, signal: null, autoRestartCount: 0 })), null);

  // 3. a known abnormal exit after auto-restarts actually ran
  assert.deepStrictEqual(
    deferBlockForExit(opts({ exitCode: 137, autoRestartCount: 2 })),
    { code: 'session_crash_loop', message: 'Claude Code exited unexpectedly and automatic recovery was exhausted.' },
  );
  assert.deepStrictEqual(
    deferBlockForExit(opts({ exitCode: 0, signal: 15, autoRestartCount: 1 })),
    { code: 'session_crash_loop', message: 'Claude Code exited unexpectedly and automatic recovery was exhausted.' },
  );

  // 4. a known abnormal exit with no restart behind it is a plain crash, never "recovery exhausted"
  assert.deepStrictEqual(
    deferBlockForExit(opts({ exitCode: 137, autoRestartCount: 0 })),
    { code: 'session_crashed', message: 'Claude Code exited unexpectedly.' },
  );
  // The last-line fall-through to
  // `session_crashed` is GONE -- an exit with no abnormal evidence and no host loss carries no block.
  // CHANGED EXPECTATION (was { code: 'session_crashed', ... }); non-shell row.
  assert.equal(
    deferBlockForExit(opts({ exitCode: 0, signal: null, exitPersistence: defer('resume-failure'), autoRestartCount: 0 })),
    null,
  );

  // Rule 1 beats rule 2: a resume that never became ready is still a resume failure, even when the
  // exit code is unknown. Otherwise the honest resume code would be swallowed by the unknown-exit defer.
  assert.deepStrictEqual(
    deferBlockForExit(opts({
      exitPersistence: defer('unknown-exit'),
      latestResumeExit: { failedBeforeReady: true, code: 'resume_exit_loop' },
      exitCode: null, signal: null, autoRestartCount: 0,
    })),
    { code: 'resume_exit_loop', message: 'Claude Code did not become ready while resuming.' },
  );
});

// ---------------------------------------------------------------------------------------------
// A live defer (a process that died under an open tab) used to announce nothing to the attached
// clients, so the tab kept its "current route proof" and never sent a terminal-bootstrap -- the
// deferred wake never ran. These pin the pure announce helpers and the two server-side
// wiring sites plus the dead-host retire collaborator, on the REAL sources.
// ---------------------------------------------------------------------------------------------

const { liveDeferSource, announceLiveDefer, hostDeathEvidence } = require('../lib/live-defer-announce');
const { maskStringsAndComments } = require('./helpers/source-slice');

test('liveDeferSource reads the host-death stamp and never guesses', () => {
  assert.equal(liveDeferSource({ hostClosed: true }), 'host-death');
  assert.equal(liveDeferSource({ hostClosed: false }), 'crash-defer');
  assert.equal(liveDeferSource({}), 'crash-defer');
  assert.equal(liveDeferSource(null), 'crash-defer');
  assert.equal(liveDeferSource(undefined), 'crash-defer');
  assert.equal(liveDeferSource({ hostClosed: 'yes' }), 'crash-defer',
    'strict === true -- a truthy non-boolean must not read as a dead host');
});

test('announceLiveDefer sends to every open client and skips the rest', () => {
  const sentTo = [];
  const count = announceLiveDefer({
    clients: [
      { readyState: 1, id: 'a' },
      { readyState: 3, id: 'b' },
      { readyState: 1, id: 'c' },
      null,
      undefined,
    ],
    send: (ws) => { sentTo.push(ws.id); },
  });
  assert.equal(count, 2, 'only readyState 1 clients are announced to');
  assert.deepEqual(sentTo, ['a', 'c']);
});

test('a throwing send is caught per client and never stops the loop', () => {
  const sentTo = [];
  const count = announceLiveDefer({
    clients: [{ readyState: 1, id: 'boom' }, { readyState: 1, id: 'after' }],
    send: (ws) => { if (ws.id === 'boom') throw new Error('client disconnected'); sentTo.push(ws.id); },
  });
  assert.equal(count, 1, 'the throwing client is not counted, but the loop survives it');
  assert.deepEqual(sentTo, ['after'], 'a throw on one client must not skip the clients after it');
});

test('announceLiveDefer accepts any iterable and tolerates missing arguments', () => {
  const sent = [];
  const count = announceLiveDefer({
    clients: new Set([{ readyState: 1 }, { readyState: 1 }]),
    send: (ws) => sent.push(ws),
  });
  assert.equal(count, 2);
  assert.equal(sent.length, 2);
  assert.equal(announceLiveDefer({}), 0);
  assert.equal(announceLiveDefer(), 0);
});

test('hostDeathEvidence normalizes the evidence carried on the exit event', () => {
  assert.deepStrictEqual(
    hostDeathEvidence({ reason: 'adopted-redial-exhausted', hostRetired: true, hostPidAliveAtDeclare: false }),
    { reason: 'adopted-redial-exhausted', hostRetired: true, hostPidAliveAtDeclare: false });
  assert.deepStrictEqual(hostDeathEvidence({}),
    { reason: '', hostRetired: false, hostPidAliveAtDeclare: false });
  assert.deepStrictEqual(hostDeathEvidence(null),
    { reason: '', hostRetired: false, hostPidAliveAtDeclare: false });
  assert.deepStrictEqual(hostDeathEvidence({ reason: 42 }),
    { reason: '42', hostRetired: false, hostPidAliveAtDeclare: false });
  assert.deepStrictEqual(hostDeathEvidence({ hostRetired: 'true' }),
    { reason: '', hostRetired: false, hostPidAliveAtDeclare: false },
    'booleans are strict -- a truthy string is not a retirement');
});

// The announcement is wired into BOTH exit handlers. Sliced + masked so a comment can never
// satisfy the wiring, and the RAW slice is used for the diagnostic name (masking blanks strings).
const SERVER_SRC = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const RESPONSE_SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8');

function adoptedOnPtyExitSlices() {
  const start = SERVER_SRC.indexOf('const onPtyExit = async (exitEvent) => {');
  assert.ok(start > 0, 'adopted onPtyExit not found in server.js -- source drifted, update the marker');
  const tooBig = SERVER_SRC.indexOf('const onPtyExit = async (exitEvent) => {', start + 1);
  assert.equal(tooBig, -1, 'more than one adopted onPtyExit -- the marker is ambiguous');
  const end = SERVER_SRC.indexOf('\n    const adoptionFinalized = await routeLaunch.finalizeHostedAdoption(', start);
  assert.ok(end > start, 'the end of the adopted onPtyExit was not found');
  const deferStart = SERVER_SRC.indexOf("if (exitPersistence.action === 'defer') {", start);
  assert.ok(deferStart > start && deferStart < end, 'the adopted defer branch was not found');
  const normalStart = SERVER_SRC.indexOf('// Normal/clean exit', deferStart);
  assert.ok(normalStart > deferStart && normalStart < end, 'the adopted normal-exit branch was not found');
  return {
    defer: SERVER_SRC.slice(deferStart, normalStart),
    normal: SERVER_SRC.slice(normalStart, end),
  };
}

test('the adopted defer branch announces before it broadcasts, and records the host death', () => {
  const { defer, normal } = adoptedOnPtyExitSlices();

  const callIdx = defer.indexOf('_announceLiveDefer(session, id, deferSource);');
  assert.ok(callIdx > 0, 'the adopted defer branch must announce the live defer');
  const broadcastIdx = defer.indexOf('broadcastSessionList(true, {');
  assert.ok(broadcastIdx > callIdx, 'the announcement must precede broadcastSessionList(true)');

  assert.match(defer, /const deferSource = liveDeferSource\(exitEvent\);/,
    'the branch must classify the defer from its exitEvent');
  assert.ok(defer.includes("recordSessionDiagnostic(id, 'host-death-deferred'"),
    'a host-death defer must record the host-death-deferred evidence row');
  assert.ok(defer.includes('hostDeathEvidence(exitEvent)'),
    'the evidence must come from the exit event, not a re-probe');

  // masked: the call is real code, never only a comment mention
  assert.match(maskStringsAndComments(defer), /_announceLiveDefer\(session, id, deferSource\);/);

  // The normal/clean-exit branch never announces a live defer
  assert.ok(!maskStringsAndComments(normal).includes('_announceLiveDefer('),
    'the adopted normal-exit branch must not announce a live defer');
});

test("the create path's defer branch announces exactly once, before its broadcast", () => {
  const start = RESPONSE_SRC.indexOf('const onPtyExit = async (exitEvent) => {');
  assert.ok(start > 0, 'create-path onPtyExit not found in response.js -- source drifted');
  const end = RESPONSE_SRC.indexOf('\n  const startupCommit = ptyStartupAttempt.reservation.attach(', start);
  assert.ok(end > start, 'the end of the create-path onPtyExit was not found');
  const handler = RESPONSE_SRC.slice(start, end);
  const deferStart = handler.indexOf("if (exitPersistence.action === 'defer') {");
  assert.ok(deferStart > 0, 'the create-path defer branch was not found');
  const normalStart = handler.indexOf('const completeNormalExit = () => {', deferStart);
  assert.ok(normalStart > deferStart, 'the create-path normal-exit branch was not found');
  const defer = handler.slice(deferStart, normalStart);
  const normal = handler.slice(normalStart);

  // exactly one real call (masked, so a comment mention cannot count), with its source argument
  assert.equal((maskStringsAndComments(defer).match(/runtime\._announceLiveDefer\(/g) || []).length, 1,
    'the create-path defer branch announces exactly once');
  assert.match(defer, /runtime\._announceLiveDefer\(runtime\.session, runtime\.id, 'crash-defer'\);/);
  const callIdx = defer.indexOf('runtime._announceLiveDefer(');
  const broadcastIdx = defer.indexOf('runtime.broadcastSessionList(true, {');
  assert.ok(broadcastIdx > callIdx, 'the announcement must precede runtime.broadcastSessionList(true)');

  // the create-path normal/clean-exit branch never announces a live defer
  assert.ok(!maskStringsAndComments(normal).includes('_announceLiveDefer('),
    'the create-path normal-exit branch must not announce a live defer');
});

test('the host manager is given the dead-host retire collaborator', () => {
  const start = SERVER_SRC.indexOf('const sessionHostManager = createSessionHostManager({');
  assert.ok(start > 0, 'createSessionHostManager({ ... }) options not found in server.js');
  const end = SERVER_SRC.indexOf('\n_ownerRecovery = require(', start);
  assert.ok(end > start, 'the end of the createSessionHostManager options was not found');
  const options = SERVER_SRC.slice(start, end);
  const masked = maskStringsAndComments(options);

  assert.match(masked, /retireDeadHost:\s*\(record\)\s*=>/, 'the manager needs retireDeadHost');
  assert.match(masked, /_shutdownOrphanHost\(record\)/,
    'a retired host is stopped through _shutdownOrphanHost (which verifies the command line first)');
  assert.match(masked, /Promise\.resolve\(false\)/,
    'a null record (nothing registered) must resolve false, never throw');
});

// ---------------------------------------------------------------------------------------------
// A LOST HOST
// RELAUNCHES A SHELL. A box's pool host was shut down from outside while it held the
// pinned plain-shell session. Shells are not resumable (`canResumeAgent('shell') === false`), so the
// decision retired the session and its startup_tasks row was deleted with no line. `hostClosed` is
// stamped by the manager's own host-loss exit (lib/session-host-manager.js:448-453 / the pool's
// `host-closed` frame); an ordinary shell exit carries neither intent nor a dead host and still
// retires. Every other input keeps its exact previous result.
// ---------------------------------------------------------------------------------------------

test('a shell whose host was closed defers instead of retiring', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    hostClosed: true, agentType: 'shell', isResumable: false,
  }), { action: 'defer', reason: 'shell-host-lost' });
});

test('an ordinary shell exit (host alive, code 0) still retires', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    hostClosed: false, agentType: 'shell', exitCode: 0,
  }), { action: 'retire', reason: 'clean-exit' });
});

test('a user close outranks the host-loss defer', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    hostClosed: true, agentType: 'shell', intentionalKill: true,
  }), { action: 'retire', reason: 'intentional-close' });
});

test('a resumable agent crash is unaffected by hostClosed', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    hostClosed: true, agentType: 'claude', isResumable: true, exitCode: 1,
  }), { action: 'defer', reason: 'resumable-crash' });
});

test('a worker class still retires on its own exit even with hostClosed', () => {
  assert.deepStrictEqual(sessionExitPersistenceDecision({
    hostClosed: true, agentType: 'claude', deferOnAbnormalExit: false,
  }), { action: 'retire', reason: 'worker-exit' });
});

test('both callers pass hostClosed and agentType to the decision', () => {
  const adopted = SERVER_SRC.slice(SERVER_SRC.indexOf('const exitPersistence = sessionExitPersistenceDecision({'));
  const adoptedCall = adopted.slice(0, adopted.indexOf('});'));
  assert.match(adoptedCall, /hostClosed: exitEvent\?\.hostClosed === true, agentType,/,
    'the adopted exit handler must pass the exit event both facts');

  const create = RESPONSE_SRC.slice(RESPONSE_SRC.indexOf('const exitPersistence = sessionExitPersistenceDecision({'));
  const createCall = create.slice(0, create.indexOf('});'));
  assert.match(createCall, /hostClosed: exitEvent\?\.hostClosed === true,/,
    'the create-path exit handler must pass the exit event both facts');
  assert.match(createCall, /\bagentType\b/, 'the create path must pass its agent type');
});

// ---------------------------------------------------------------------------------------------
// THE VERDICT: no crash claim without crash evidence. A session host CTM itself took down
// is not a crash, and a shell's own exit (no signal) is not one either. Truth table over
// (host loss, exit evidence, agent type) -> (block code, persistence action).
// ---------------------------------------------------------------------------------------------

const exitBlockOpts = (over = {}) => ({
  exitPersistence: { action: 'defer', reason: 'resumable-crash' },
  latestResumeExit: { failedBeforeReady: false, code: '', preserveStartupTask: false },
  exitCode: 1, signal: null, autoRestartCount: 0, label: 'Claude Code',
  ...over,
});

test('a shell whose session host was lost carries no block at all', () => {
  assert.equal(deferBlockForExit({
    exitPersistence: { reason: 'shell-host-lost' },
    latestResumeExit: {},
    exitCode: 1, signal: null, autoRestartCount: 0, label: 'Shell',
  }), null, 'shell-host-lost defers with NO block, so activation relaunches a fresh shell');
});

test('a non-shell host loss is session_host_lost, and a failed resume still outranks it', () => {
  const hostLost = exitBlockOpts({ hostClosed: true, exitCode: 129 });
  assert.deepStrictEqual(deferBlockForExit(hostLost), {
    code: 'session_host_lost', message: 'Claude Code stopped because its session host stopped.',
  });
  assert.deepStrictEqual(
    deferBlockForExit({ ...hostLost, latestResumeExit: { failedBeforeReady: true, code: 'resume_failed' } }),
    { code: 'resume_failed', message: 'Claude Code did not become ready while resuming.' },
    'rule 1 beats the host-loss rule: a resume that never became ready is still a resume failure',
  );
});

test('without a host loss a known abnormal exit still names the crash', () => {
  assert.deepStrictEqual(deferBlockForExit(exitBlockOpts({ hostClosed: false, exitCode: 1, autoRestartCount: 0 })), {
    code: 'session_crashed', message: 'Claude Code exited unexpectedly.',
  });
  assert.deepStrictEqual(deferBlockForExit(exitBlockOpts({ hostClosed: false, exitCode: 1, autoRestartCount: 1 })), {
    code: 'session_crash_loop', message: 'Claude Code exited unexpectedly and automatic recovery was exhausted.',
  });
});

test('no abnormal evidence and no host loss carries no block', () => {
  assert.equal(
    deferBlockForExit(exitBlockOpts({ exitCode: 0, signal: null, exitPersistence: { reason: 'resumable-crash' } })),
    null,
    'the removed fall-through must not claim a crash for a clean, host-alive exit',
  );
});

test('a shell\'s own non-zero exit defers with no block; exit 0 retires; a signal keeps the crash defer', () => {
  // Measured: `false; exit` and a hangup in zsh both report { exitCode: 1, signal: 0 },
  // so a non-zero shell exit is neither a crash nor safe to retire (a host loss that missed its flag would drop the tab).
  assert.deepStrictEqual(
    sessionExitPersistenceDecision({ agentType: 'shell', exitCode: 1, signal: 0, isResumable: true }),
    { action: 'defer', reason: 'shell-exit' },
  );
  assert.equal(
    deferBlockForExit({ exitPersistence: { action: 'defer', reason: 'shell-exit' }, latestResumeExit: {}, exitCode: 1, signal: null, autoRestartCount: 0, label: 'Shell' }),
    null,
    'a shell-exit defer carries no block, so activation relaunches a fresh shell',
  );
  assert.deepStrictEqual(
    sessionExitPersistenceDecision({ agentType: 'shell', exitCode: 0, signal: 0, isResumable: true }),
    { action: 'retire', reason: 'clean-exit' },
    '`exit 0` still closes the tab',
  );
  assert.deepStrictEqual(
    sessionExitPersistenceDecision({ agentType: 'shell', exitCode: 1, signal: 9, isResumable: true }),
    { action: 'defer', reason: 'resumable-crash' },
    'a signal is real crash evidence for a shell too (signal != 0)',
  );
  assert.deepStrictEqual(
    sessionExitPersistenceDecision({ agentType: 'shell', exitCode: 1, signal: 0, isResumable: true, hostClosed: true }),
    { action: 'defer', reason: 'shell-host-lost' },
    'the host-loss defer is checked first, so a lost host never reads as a shell exit',
  );
  // The handed-off-PTY rule stays ahead of that: eof + a null code is unknown, never a clean exit.
  assert.deepStrictEqual(
    sessionExitPersistenceDecision({ agentType: 'shell', exitSource: 'eof', exitCode: null, signal: null, isResumable: true }),
    { action: 'defer', reason: 'unknown-exit' },
  );
  assert.deepStrictEqual(
    sessionExitPersistenceDecision({ agentType: 'claude', exitCode: 1, signal: null, isResumable: true }),
    { action: 'defer', reason: 'resumable-crash' },
    'The crash rule is shell-only; an agent row is unchanged',
  );
});

test('the adopted host-death line names the agent that was deferred', () => {
  const marker = SERVER_SRC.indexOf('[lifecycle] host-death id=');
  assert.ok(marker > 0, 'the one adopted host-death line is gone');
  const lineStart = SERVER_SRC.lastIndexOf('\n', marker) + 1;
  const line = SERVER_SRC.slice(lineStart, SERVER_SRC.indexOf('\n', marker));
  assert.match(line, /agent=\$\{agentType\}/, 'the host-death line must name the agent it deferred');
  assert.match(line, /reason=\$\{ev\.reason\}/, 'the line keeps the normalized host-death evidence');
});
