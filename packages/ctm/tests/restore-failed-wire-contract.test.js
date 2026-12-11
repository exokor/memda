'use strict';
// Every `session-restore-failed` emit site must send the SAME classified payload
// {type, id, code, message, retryable, attempt, maxAttempts, retryAfterMs?} produced by
// lib/restore-wire-contract.js's restoreFailureWirePayload -- never a hand-rolled literal.
// Unit-level assertions exercise the real module directly (require, no vm
// sandbox needed -- the logic lives in a small standalone lib file with injected deps).
// Structural assertions source-scan the real server.js text, same pattern as
// tests-integration/read-pool-admission-not-blamed.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { restoreFailureWirePayload } = require('../lib/restore-wire-contract');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;

function makeDeps({ blocked = null, shouldAttempt, peekState = null, maxAutoAttempts = 4 } = {}) {
  return {
    getSessionResumeBlocked: () => blocked,
    restoreBackoff: {
      shouldAttempt: (id, now) => (shouldAttempt ? shouldAttempt(id, now) : { allow: true, reason: 'first', retryAfterMs: 0 }),
      peek: () => (peekState ? { ...peekState } : null),
    },
    maxAutoAttempts,
  };
}

// The ONLY `type: 'session-restore-failed'` literal anywhere in server.js must live
// inside lib/restore-wire-contract.js -- every emit site must call the helper.
test('session-restore-failed literal appears nowhere in server.js', () => {
  assert.doesNotMatch(
    server,
    /type:\s*['"]session-restore-failed['"]/,
    'found a session-restore-failed literal in server.js -- route it through _restoreFailureWirePayload / lib/restore-wire-contract.js',
  );
});

test('first attempt (no backoff state) -> retryable true, attempt 0', () => {
  const payload = restoreFailureWirePayload('sess-1', { code: 'restore_prepare_failed', message: 'boom' }, makeDeps({}));
  assert.equal(payload.type, 'session-restore-failed');
  assert.equal(payload.id, 'sess-1');
  assert.equal(payload.code, 'restore_prepare_failed');
  assert.equal(payload.message, 'boom');
  assert.equal(payload.retryable, true);
  assert.equal(payload.attempt, 0);
  assert.equal(payload.maxAttempts, 4);
  assert.equal(payload.retryAfterMs, 0);
});

test('deterministic resume-blocked session -> retryable false, code = block code', () => {
  const deps = makeDeps({ blocked: { code: 'missing_codex_rollout', message: 'gone' }, peekState: { count: 1 } });
  const payload = restoreFailureWirePayload('sess-2', { code: 'restore_prepare_failed', message: 'boom' }, deps);
  assert.equal(payload.retryable, false);
  assert.equal(payload.code, 'missing_codex_rollout');
  assert.equal(payload.retryAfterMs, undefined, 'retryAfterMs must be omitted when not retryable');
});

test('auto-ceiling exhausted -> retryable false even though not deterministically blocked', () => {
  const deps = makeDeps({
    shouldAttempt: () => ({ allow: false, reason: 'auto-ceiling', retryAfterMs: 30000 }),
    peekState: { count: 4 },
  });
  const payload = restoreFailureWirePayload('sess-3', { code: 'restore_prepare_failed', message: 'boom' }, deps);
  assert.equal(payload.retryable, false);
  assert.equal(payload.attempt, 4);
  assert.equal(payload.retryAfterMs, undefined);
});

test('cooldown-but-allowed-later -> retryable true with retryAfterMs surfaced', () => {
  const deps = makeDeps({
    shouldAttempt: () => ({ allow: true, reason: 'retry', retryAfterMs: 1500 }),
    peekState: { count: 1 },
  });
  const payload = restoreFailureWirePayload('sess-4', { code: 'restore_prepare_failed', message: 'boom' }, deps);
  assert.equal(payload.retryable, true);
  assert.equal(payload.attempt, 1);
  assert.equal(payload.retryAfterMs, 1500);
});

// The helper is READ-ONLY against the backoff ledger -- calling it (even twice) must
// never mutate what restoreBackoff.peek(id) reports, i.e. it never calls recordAttempt.
test('calling the helper twice leaves the backoff peek() state deep-equal (read-only)', () => {
  const state = { count: 2, lastAt: 111, nextAllowedAt: 222 };
  let peekCalls = 0;
  const deps = {
    getSessionResumeBlocked: () => null,
    restoreBackoff: {
      shouldAttempt: () => ({ allow: true, reason: 'retry', retryAfterMs: 0 }),
      peek: () => { peekCalls += 1; return { ...state }; },
      recordAttempt: () => { throw new Error('restoreFailureWirePayload must never call recordAttempt'); },
    },
    maxAutoAttempts: 4,
  };
  const before = { ...state };
  restoreFailureWirePayload('sess-5', { code: 'x', message: 'y' }, deps);
  restoreFailureWirePayload('sess-5', { code: 'x', message: 'y' }, deps);
  assert.deepEqual(state, before, 'helper must not mutate backoff state');
  assert.equal(peekCalls, 2);
});

// The wire payload carries `detail.lastStep`/`detail.phase` when the underlying
// error (or an explicit override) has them, and omits the `detail` key entirely otherwise --
// existing exact-key assertions above must keep passing unmodified with no `detail` key
// appearing when none of these three tests' inputs are present.
test('error.detail.lastStep surfaces as payload.detail.lastStep', () => {
  const payload = restoreFailureWirePayload(
    'sess-6',
    { code: 'restore_prepare_failed', message: 'boom', error: { detail: { lastStep: 'mcpProbe' } } },
    makeDeps({}),
  );
  assert.deepEqual(payload.detail, { lastStep: 'mcpProbe' });
});

test('an explicit detail.phase (no lastStep) surfaces as payload.detail.phase', () => {
  const payload = restoreFailureWirePayload(
    'sess-7',
    { code: 'restore_prepare_failed', message: 'boom', detail: { phase: 'mcp-wait' } },
    makeDeps({}),
  );
  assert.deepEqual(payload.detail, { phase: 'mcp-wait' });
});

test('neither error.detail nor an explicit detail -> no detail key on the payload at all', () => {
  const payload = restoreFailureWirePayload('sess-8', { code: 'restore_prepare_failed', message: 'boom' }, makeDeps({}));
  assert.equal('detail' in payload, false, 'payload must not carry a detail key when there is nothing to report');
});

// Verify all three real call sites route through the helper (structural check against
// the actual source, not a reimplementation).
test('all three session-restore-failed emit sites call _restoreFailureWirePayload', () => {
  const attachSite = server.indexOf('_wsSend(ws, JSON.stringify(_restoreFailureWirePayload(msg.id');
  assert.ok(attachSite >= 0, 'expected attach/memda site (server.js ~41786) to call the helper');

  const prepareDiagIdx = server.indexOf("recordSessionDiagnostic(task.session_id, 'deferred-restore-prepare-failed'");
  assert.ok(prepareDiagIdx >= 0);
  const preparePayloadSite = server.indexOf('const _preparePayload = _restoreFailureWirePayload(task.session_id', prepareDiagIdx);
  assert.ok(preparePayloadSite > prepareDiagIdx, 'expected prepare-catch site (server.js ~57313) to call the helper');
  const prepareSendSite = server.indexOf('_wsSend(client, JSON.stringify(_preparePayload))', preparePayloadSite);
  assert.ok(prepareSendSite > preparePayloadSite, 'expected the prepare-catch send to use the computed payload');

  const rollbackSite = server.indexOf('_wsSend(client, JSON.stringify(_restoreFailureWirePayload(task.session_id, {');
  assert.ok(rollbackSite >= 0, 'expected create-rollback non-blocked branch (server.js ~57626) to call the helper');
});

// The prepare-failure diagnostic row must carry retryable + detail.
//
// The fields retryable/attempt moved from an inline
// `_restoreFailureWirePayload(...)` call inside the `recordSessionDiagnostic({...})` literal to
// a PRECEDING destructured statement (so `attempt` -- needed for the live verifier's
// attemptCountersWalk1Then2 hard gate -- can be read off the same payload without a second
// call). This assertion now anchors on that preceding statement, then confirms the
// `recordSessionDiagnostic` call actually consumes its two destructured locals.
test('deferred-restore-prepare-failed diagnostic call includes retryable and detail', () => {
  const idx = server.indexOf("recordSessionDiagnostic(task.session_id, 'deferred-restore-prepare-failed', {");
  assert.ok(idx >= 0);
  const closeIdx = server.indexOf('});', idx);
  const region = server.slice(idx, closeIdx);
  assert.match(region, /retryable:\s*_prepareFailureRetryable/);
  assert.match(region, /attempt:\s*_prepareFailureAttempt/);
  assert.match(region, /detail:\s*error\?\.detail\s*\|\|\s*null/);

  const precedingStart = server.lastIndexOf('const {', idx);
  assert.ok(precedingStart >= 0 && precedingStart < idx, 'expected a preceding destructuring statement before the recordSessionDiagnostic call');
  const precedingRegion = server.slice(precedingStart, idx);
  assert.match(precedingRegion, /retryable:\s*_prepareFailureRetryable/);
  assert.match(precedingRegion, /attempt:\s*_prepareFailureAttempt/);
  assert.match(precedingRegion, /}\s*=\s*_restoreFailureWirePayload\(task\.session_id/);
});

// The resume-blocked builder carries one complete fact set for both
// missing-transcript codes, and `deterministic` follows the record instead of being hard-coded.
const { resumeBlockedWire } = require('../lib/resume-blocked-wire');
for (const code of ['missing_claude_transcript', 'missing_codex_rollout']) {
  test(`resumeBlockedWire for ${code} always carries origin, storeTurns, checkedAt and a non-empty localHistory`, () => {
    const bare = resumeBlockedWire('s', { code, message: 'gone' });
    assert.ok(['this_instance', 'other_instance', 'unknown'].includes(bare.origin));
    assert.deepEqual(bare.storeTurns, { human: 0, total: 0, known: false });
    assert.equal(bare.checkedAt, '');
    assert.equal(bare.localHistory, 'unknown');
    const full = resumeBlockedWire('s', { code, deterministic: true, origin: 'this_instance', storeTurns: { human: '4', total: 9, known: true }, checkedAt: '2026-10-07T00:00:00.000Z', localHistory: 'removed' });
    assert.deepEqual(full.storeTurns, { human: 4, total: 9, known: true });
    assert.equal(typeof full.storeTurns.known, 'boolean');
    assert.equal(full.origin, 'this_instance');
    assert.equal(full.localHistory, 'removed');
    assert.equal(full.deterministic, true);
  });
}

test('a non-deterministic record is sent as non-deterministic, and other codes keep an empty localHistory', () => {
  assert.equal(resumeBlockedWire('s', { code: 'launch_watchdog', deterministic: false }).deterministic, false);
  assert.equal(resumeBlockedWire('s', { code: 'launch_watchdog' }).deterministic, false);
  assert.equal(resumeBlockedWire('s', { code: 'agent_cli_not_found', deterministic: true }).localHistory, '');
});

// The transcript-state word the resume-blocked card keys on. The card
// must never re-derive "deleted here" versus "lives on machine X" from origin+localHistory alone -- one
// pure function answers, in one documented precedence order.
const { deriveTranscriptState } = require('../lib/resume-blocked-wire');

test('deriveTranscriptState maps every fact combination to exactly one of the six states', () => {
  assert.equal(deriveTranscriptState({ origin: 'this_instance', localHistory: 'removed' }), 'deleted_here');
  assert.equal(deriveTranscriptState({ origin: 'other_instance', replicaRowForThisInstance: true, fileExists: false }), 'deleted_after_copy');
  assert.equal(deriveTranscriptState({ origin: 'other_instance', inboxPartExists: true }), 'copy_pending');
  assert.equal(deriveTranscriptState({ origin: 'other_instance' }), 'on_other_machine');
  assert.equal(deriveTranscriptState({ origin: 'this_instance', localHistory: 'never_seen' }), 'never_seen');
  assert.equal(deriveTranscriptState({}), 'unknown');
  // The shapes callers really pass: an unknown origin is never upgraded to a claim, and a this_instance
  // row with no local history is unknown -- never "deleted here".
  assert.equal(deriveTranscriptState({ origin: 'unknown', localHistory: 'removed' }), 'unknown');
  assert.equal(deriveTranscriptState({ origin: 'this_instance', localHistory: 'unknown' }), 'unknown');
  assert.equal(deriveTranscriptState({ origin: 'this_instance' }), 'unknown');
  assert.equal(deriveTranscriptState(null), 'unknown');
});

test('precedence -- a copy that is gone beats one still arriving, which beats "all of it is over there"', () => {
  const all = { origin: 'other_instance', replicaRowForThisInstance: true, fileExists: false, inboxPartExists: true, localHistory: 'removed' };
  assert.equal(deriveTranscriptState(all), 'deleted_after_copy');
  assert.equal(deriveTranscriptState({ ...all, fileExists: true }), 'copy_pending');
  assert.equal(deriveTranscriptState({ ...all, fileExists: true, inboxPartExists: false }), 'on_other_machine');
  // A replica row alone (file still present) is not "deleted after copy".
  assert.equal(deriveTranscriptState({ origin: 'other_instance', replicaRowForThisInstance: true, fileExists: true }), 'on_other_machine');
  // The sync-table facts only ever classify an other_instance row.
  assert.equal(deriveTranscriptState({ origin: 'this_instance', replicaRowForThisInstance: true, fileExists: false, inboxPartExists: true }), 'unknown');
});

test('resumeBlockedWire emits exactly three additive keys, with every legacy field and value unchanged', () => {
  const info = {
    code: 'missing_claude_transcript', message: 'gone', detail: 'd', attempts: 2, agentType: 'claude',
    deterministic: true, origin: 'other_instance', storeTurns: { human: 3, total: 8, known: true },
    checkedAt: '2026-10-18T00:00:00.000Z', localHistory: 'removed', lastSeenBytes: 2048,
    lastSeenAt: '2026-10-17T00:00:00.000Z', trashPath: '/t', originalPath: '/o',
  };
  const rungWire = { resumeRung: 'store', coverage: null, offerStoreFirst: false, restoreError: '' };
  const wire = resumeBlockedWire('s1', info, { agentType: '', rungWire });
  // The legacy payload shape (the object the earlier version produced for this input).
  const legacy = {
    type: 'resume-blocked', id: 's1', code: 'missing_claude_transcript', message: 'gone', detail: 'd', attempts: 2,
    agentType: 'claude', deterministic: true, origin: 'other_instance', storeTurns: { human: 3, total: 8, known: true },
    checkedAt: '2026-10-18T00:00:00.000Z', localHistory: 'removed', lastSeenBytes: 2048,
    lastSeenAt: '2026-10-17T00:00:00.000Z', trashPath: '/t', originalPath: '/o',
    // Trash reason/date ride right after the trash location.
    trashReason: '', trashedAt: '',
    resumeRung: 'store', coverage: null, offerStoreFirst: false, restoreError: '',
  };
  // origin 'other_instance' with no sync facts derives 'on_other_machine' -- a localHistory of
  // 'removed' describes THIS machine's copy and never overrides the origin of the session itself.
  assert.deepEqual(wire, {
    ...legacy, transcriptState: 'on_other_machine', originHostname: '', originIsPeer: false,
  });
  // Key ORDER too: the three additive keys sit after originalPath and before the ladder spread.
  assert.deepEqual(Object.keys(wire), [
    'type', 'id', 'code', 'message', 'detail', 'attempts', 'agentType', 'deterministic', 'origin',
    'storeTurns', 'checkedAt', 'localHistory', 'lastSeenBytes', 'lastSeenAt', 'trashPath', 'originalPath',
    'trashReason', 'trashedAt', 'transcriptState', 'originHostname', 'originIsPeer', 'resumeRung', 'coverage', 'offerStoreFirst', 'restoreError',
  ]);
  assert.equal(Object.keys(legacy).filter((key) => !(key in wire)).length, 0, 'no legacy key may disappear');
});

test('transcriptState comes from info when the server already knows it, else it is derived here', () => {
  assert.equal(resumeBlockedWire('s', { code: 'missing_codex_rollout', origin: 'other_instance', transcriptState: 'copy_pending' }).transcriptState, 'copy_pending');
  assert.equal(resumeBlockedWire('s', { code: 'missing_codex_rollout', origin: 'other_instance' }).transcriptState, 'on_other_machine');
  assert.equal(resumeBlockedWire('s', { code: 'missing_codex_rollout', origin: 'this_instance', localHistory: 'removed' }).transcriptState, 'deleted_here');
  // A code that is not a missing-transcript code defaults to '' local history -> unknown, never a claim.
  assert.equal(resumeBlockedWire('s', { code: 'launch_watchdog', origin: 'this_instance' }).transcriptState, 'unknown');
});

test('originHostname is always a string and originIsPeer is a strict boolean', () => {
  const bare = resumeBlockedWire('s', { code: 'missing_codex_rollout' });
  assert.equal(bare.originHostname, '');
  assert.equal(bare.originIsPeer, false);
  const full = resumeBlockedWire('s', { code: 'missing_codex_rollout', originHostname: 'box-a', originIsPeer: true });
  assert.equal(full.originHostname, 'box-a');
  assert.equal(full.originIsPeer, true);
  assert.equal(resumeBlockedWire('s', { code: 'missing_codex_rollout', originHostname: null, originIsPeer: 'yes' }).originIsPeer, false, 'only a real true counts');
  assert.equal(resumeBlockedWire('s', { code: 'missing_codex_rollout', originHostname: 42 }).originHostname, '42');
});
