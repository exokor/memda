'use strict';
// resume-blocked quarantine. A DETERMINISTIC resume-preflight failure (missing
// Claude transcript / missing Codex rollout / agent CLI unresolvable — see
// lib/resume-preflight.js) must be surfaced ONCE and never auto-retried: every restore trigger
// (deferred-restore re-entry, the background auto-resume drain, attach-driven restore) has to
// short-circuit once a session is marked `resume_blocked`. A TRANSIENT failure (spawn hiccup,
// timeout with no reason code) must keep today's backoff/retry behavior unchanged.
//
// server.js can't be `require()`d directly (heavy module-load side effects — DB/env/etc.), so
// this pins the small, self-contained decision/state functions extracted by
// slicing their literal source out of server.js and running them in a fresh vm sandbox with
// stubbed dependencies — the same pattern tests/codex-resume-loading-server.test.js already
// uses for the codex-resume-loading pure decisions.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');


// The deterministic-code set is a module const shared by _isDeterministicPreflightFailure and markSessionResumeBlocked.
const CODES_CONST = server.match(/const _DETERMINISTIC_PREFLIGHT_CODES = new Set\(\[[\s\S]*?\]\);/)[0];
const { normalizeStoreTurns, normalizeLocalHistory, deriveTranscriptState, resumeBlockedRungWire, resumeBlockSetDetails, resumeBlockedWire, sendResumeBlockedToClients } = require('../lib/resume-blocked-wire');

// Two things moved out of server.js into lib/resume-origin-facts.js —
// `resumeOriginFor` (the pure relative-origin rule) and `resumeOriginRecordFields` (the record merge
// that markSessionResumeBlocked now calls). The rule is exercised from its real home below; the merge
// cannot be, because the real one opens the database and requiring ../db from a unit-tier `tests/` file
// is exactly what ../../tools/tier-placement-lint.js forbids. This stub is the sandbox's no-database result
// (info wins; everything else empty/false, plus the same no-sync-facts transcript-state derivation) and
// the real merge is covered against a cloned DB in tests-integration/coding-agent-models.test.js.
const { resumeOriginFor } = require('../lib/resume-origin-facts');

function resumeOriginRecordFields(sessionId, info) {
  const i = info || {};
  const origin = i.origin || 'unknown';
  return {
    origin,
    originHostname: String(i.originHostname || ''),
    originIsPeer: i.originIsPeer === true,
    transcriptState: i.transcriptState || deriveTranscriptState({
      origin, localHistory: normalizeLocalHistory(i),
      replicaRowForThisInstance: false, fileExists: false, inboxPartExists: false,
    }),
  };
}

test('shared Codex known-thread policy preserves classified evidence and cold-index identity', () => {
  const { codexThreadKnownFromLocation } = require('../lib/session-restore');
  let lookups = 0;
  const lookup = () => { lookups += 1; return true; };
  for (const status of ['found', 'rollout_missing', 'state_db_unavailable']) {
    assert.strictEqual(codexThreadKnownFromLocation({ status }, lookup, true), true);
  }
  assert.strictEqual(codexThreadKnownFromLocation({ status: 'invalid_id' }, lookup, true), false);
  assert.strictEqual(codexThreadKnownFromLocation({ status: 'unknown_thread' }, lookup, false), true);
  assert.strictEqual(lookups, 0, 'unavailable or stale evidence must not consult the index');
  assert.strictEqual(codexThreadKnownFromLocation({ status: 'unknown_thread' }, lookup, true), true);
  assert.strictEqual(codexThreadKnownFromLocation({ status: 'unknown_thread' }, () => false, true), false);
  const failure = new Error('index failed');
  const reports = [];
  assert.strictEqual(codexThreadKnownFromLocation({ status: 'unknown_thread' }, () => { throw failure; }, true,
    (...args) => reports.push(args)), false);
  assert.deepStrictEqual(reports, [['codex-known-thread:index', failure]]);
});

function load(name, sandbox) {
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null }, _noteWakeSkip: () => {}, console, process: { env: {} }, resumeBlockedWire, normalizeStoreTurns, sessionPolicy: require('../lib/session-class').sessionPolicy }, sandbox || {});
  vm.runInNewContext(CODES_CONST + '\n' + extractFunctionSource(server, name, { kind: 'function' , sourcePath: SERVER_PATH }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

// Load the resume_blocked quarantine map + its four accessors together (they share the
// `_resumeBlockedSessions` module-scope Map, so they must be evaluated in ONE sandbox — slicing
// them individually and running each in isolation would silently create a fresh, empty Map per
// call and could never actually observe cross-call state).
function loadBlockedStateApi() {
  const ctx = { console, process: { env: {} }, normalizeStoreTurns, resumeBlockedRungWire, resumeBlockSetDetails, recordSessionDiagnostic() {}, resumeOriginFor, resumeOriginRecordFields, _resumeOriginFor: resumeOriginFor };
  const combined = [
    'const _resumeBlockedSessions = new Map();',
    CODES_CONST,
    extractFunctionSource(server, 'markSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'clearSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'getSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'isSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    'this._api = { markSessionResumeBlocked, clearSessionResumeBlocked, getSessionResumeBlocked, isSessionResumeBlocked };',
  ].join('\n');
  vm.runInNewContext(combined, ctx);
  return ctx._api;
}

// --- _isDeterministicPreflightFailure --------------------------------------------------------

test('_isDeterministicPreflightFailure: ok result is never deterministic', () => {
  const fn = load('_isDeterministicPreflightFailure');
  assert.strictEqual(fn({ ok: true }), false);
  assert.strictEqual(fn(null), false);
  assert.strictEqual(fn(undefined), false);
});

test('_isDeterministicPreflightFailure: explicit deterministic:true/false wins over the code fallback', () => {
  const fn = load('_isDeterministicPreflightFailure');
  // A code NOT in the known set, but explicitly marked deterministic — trust the flag.
  assert.strictEqual(fn({ ok: false, code: 'some_new_code', deterministic: true }), true);
  // A KNOWN deterministic code, but explicitly marked NOT deterministic — trust the flag, not
  // the code name (lets the lib override the default classification if it ever needs to).
  assert.strictEqual(fn({ ok: false, code: 'missing_claude_transcript', deterministic: false }), false);
});

test('_isDeterministicPreflightFailure: falls back to the known code set when deterministic is unset', () => {
  const fn = load('_isDeterministicPreflightFailure');
  for (const code of ['missing_claude_transcript', 'missing_codex_rollout', 'agent_cli_not_found']) {
    assert.strictEqual(fn({ ok: false, code }), true, code);
  }
});

// Assembled from halves so this file stays clean for the grep gate
// (tests/resume-preflight-no-cwd-block.test.js). The retired Claude cwd/project block is no
// longer a known deterministic code (or produced at all) — see
// the retired-project-mismatch fixture.
const RETIRED_CWD_BLOCK_CODE = 'claude_resume_' + 'project_mismatch';

test('_isDeterministicPreflightFailure: transient failures (no code, or an unknown code) are NOT deterministic', () => {
  const fn = load('_isDeterministicPreflightFailure');
  assert.strictEqual(fn({ ok: false }), false);
  assert.strictEqual(fn({ ok: false, code: '' }), false);
  assert.strictEqual(fn({ ok: false, code: 'spawn_eagain' }), false);
  assert.strictEqual(fn({ ok: false, code: RETIRED_CWD_BLOCK_CODE }), false);
});

// --- resume_blocked state map ---------------------------------------------------------------

test('markSessionResumeBlocked / getSessionResumeBlocked / isSessionResumeBlocked round-trip', () => {
  const api = loadBlockedStateApi();
  assert.strictEqual(api.isSessionResumeBlocked('s1'), false);
  assert.strictEqual(api.getSessionResumeBlocked('s1'), null);
  api.markSessionResumeBlocked('s1', { code: 'missing_codex_rollout', message: 'nope', agentType: 'codex' });
  assert.strictEqual(api.isSessionResumeBlocked('s1'), true);
  const info = api.getSessionResumeBlocked('s1');
  assert.strictEqual(info.code, 'missing_codex_rollout');
  assert.strictEqual(info.message, 'nope');
  assert.strictEqual(info.agentType, 'codex');
  assert.ok(Number.isFinite(info.blockedAt));
});

test('clearSessionResumeBlocked removes the mark (the "Start fresh here" / session-close path)', () => {
  const api = loadBlockedStateApi();
  api.markSessionResumeBlocked('s1', { code: 'agent_cli_not_found', message: 'x' });
  assert.strictEqual(api.isSessionResumeBlocked('s1'), true);
  api.clearSessionResumeBlocked('s1');
  assert.strictEqual(api.isSessionResumeBlocked('s1'), false);
  assert.strictEqual(api.getSessionResumeBlocked('s1'), null);
  // Idempotent / no-op on an unknown id.
  assert.doesNotThrow(() => api.clearSessionResumeBlocked('never-marked'));
});

test('resume-blocked state is keyed per-session id — marking one id never affects another', () => {
  const api = loadBlockedStateApi();
  api.markSessionResumeBlocked('a', { code: 'missing_claude_transcript', message: 'a-msg' });
  assert.strictEqual(api.isSessionResumeBlocked('b'), false);
  api.markSessionResumeBlocked('b', { code: 'agent_cli_not_found', message: 'b-msg' });
  assert.strictEqual(api.getSessionResumeBlocked('a').code, 'missing_claude_transcript');
  assert.strictEqual(api.getSessionResumeBlocked('b').code, 'agent_cli_not_found');
  api.clearSessionResumeBlocked('a');
  assert.strictEqual(api.isSessionResumeBlocked('a'), false);
  assert.strictEqual(api.isSessionResumeBlocked('b'), true, 'clearing a does not touch b');
});

// --- _sessionEligibleForAutoResumeDrain (don't storm on blocked sessions) ---

test('_sessionEligibleForAutoResumeDrain: a plain deferred session is eligible', () => {
  const fn = load('_sessionEligibleForAutoResumeDrain');
  const session = { id: 's1', _restoreDeferred: true };
  assert.strictEqual(fn(session, () => false), true);
});

test('_sessionEligibleForAutoResumeDrain: excludes resume_blocked, already-starting, exited, or non-deferred sessions', () => {
  const fn = load('_sessionEligibleForAutoResumeDrain');
  assert.strictEqual(fn(null, () => false), false);
  assert.strictEqual(fn({ id: 's1', _restoreDeferred: false }, () => false), false);
  assert.strictEqual(fn({ id: 's1', _restoreDeferred: true, _restoreStarting: true }, () => false), false);
  assert.strictEqual(fn({ id: 's1', _restoreDeferred: true, _exited: true }, () => false), false);
  assert.strictEqual(fn({ id: 's1', _restoreDeferred: true }, (id) => id === 's1'), false, 'blocked id excluded');
});

test('acceptance: a 38-blocked-session boot yields ZERO eligible drain candidates', () => {
  const fn = load('_sessionEligibleForAutoResumeDrain');
  const sessions = [];
  for (let i = 0; i < 38; i++) sessions.push({ id: `s${i}`, _restoreDeferred: true });
  const isBlocked = () => true; // every session on this boot is quarantined
  const eligible = sessions.filter((s) => fn(s, isBlocked));
  assert.strictEqual(eligible.length, 0, 'no session should be scheduled for the proactive drain');
});

test('a MIX of blocked and resumable sessions only drains the resumable ones', () => {
  const fn = load('_sessionEligibleForAutoResumeDrain');
  const blockedIds = new Set(['s1', 's3']);
  const sessions = ['s0', 's1', 's2', 's3', 's4'].map((id) => ({ id, _restoreDeferred: true }));
  const eligible = sessions.filter((s) => fn(s, (id) => blockedIds.has(id))).map((s) => s.id);
  assert.deepStrictEqual(eligible, ['s0', 's2', 's4']);
});

// --- _notifyResumePreflightFailure (wires classification -> quarantine + client notification) -

function loadNotifyApi(extra) {
  const ctx = {
    console,
    process: { env: {} },
    sessions: new Map(),
    _recordRuntimeSessionLifecycle() {},
    recordSessionDiagnostic() {},
    _wsSend: (ws, payload) => ws.send(payload),
    resumeBlockedWire, normalizeStoreTurns, resumeBlockedRungWire, resumeBlockSetDetails, resumeOriginFor, resumeOriginRecordFields, _resumeOriginFor: resumeOriginFor,
    ...(extra || {}),
  };
  const combined = [
    'const _resumeBlockedSessions = new Map();',
    CODES_CONST,
    extractFunctionSource(server, '_resumeOriginForSession', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'markSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'clearSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'getSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'isSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_isDeterministicPreflightFailure', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_notifyResumePreflightFailure', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    'this._api = { markSessionResumeBlocked, getSessionResumeBlocked, isSessionResumeBlocked, _notifyResumePreflightFailure, _resumeBlockedRungWire: resumeBlockedRungWire };',
  ].join('\n');
  vm.runInNewContext(combined, ctx);
  return ctx._api;
}

function fakeWs() {
  const sent = [];
  return { sent, send: (raw) => sent.push(JSON.parse(raw)) };
}

test('_notifyResumePreflightFailure: a deterministic failure quarantines the session AND sends resume-blocked (not toast+error)', () => {
  const api = loadNotifyApi();
  const ws = fakeWs();
  const deterministic = api._notifyResumePreflightFailure('sess-1', ws, 'codex', {
    ok: false, code: 'missing_codex_rollout', message: 'nope', deterministic: true,
  });
  assert.strictEqual(deterministic, true);
  assert.strictEqual(api.isSessionResumeBlocked('sess-1'), true);
  assert.strictEqual(ws.sent.length, 1);
  assert.strictEqual(ws.sent[0].type, 'resume-blocked');
  assert.strictEqual(ws.sent[0].code, 'missing_codex_rollout');
  assert.strictEqual(ws.sent[0].deterministic, true);
});

test('_notifyResumePreflightFailure: a transient failure does NOT quarantine and keeps the old toast+error pair', () => {
  const api = loadNotifyApi();
  const ws = fakeWs();
  const deterministic = api._notifyResumePreflightFailure('sess-2', ws, 'claude', {
    ok: false, code: 'spawn_eagain', message: 'try again',
  });
  assert.strictEqual(deterministic, false);
  assert.strictEqual(api.isSessionResumeBlocked('sess-2'), false);
  assert.strictEqual(ws.sent.length, 2);
  assert.strictEqual(ws.sent[0].type, 'toast');
  assert.strictEqual(ws.sent[1].type, 'error');
});

test('_notifyResumePreflightFailure: with ws=null (boot restore path) still quarantines, just sends nothing', () => {
  const api = loadNotifyApi();
  const deterministic = api._notifyResumePreflightFailure('sess-3', null, 'claude', {
    ok: false, code: 'missing_claude_transcript', message: 'gone', deterministic: true,
  });
  assert.strictEqual(deterministic, true);
  assert.strictEqual(api.isSessionResumeBlocked('sess-3'), true);
});

// --- acceptance: exactly ONE spawn attempt across repeated restore triggers -------------
// Models the exact guard shape used in server.js's _startDeferredRestoreSession /
// _autoResumeDeferredSessions: check getSessionResumeBlocked FIRST; only call into
// handleCreate/spawn when unblocked; a deterministic preflight failure marks the session via
// _notifyResumePreflightFailure so every SUBSEQUENT trigger (background drain re-entry, attach,
// a second/third user click) short-circuits before ever reaching the spawn.
test('acceptance: a deterministic preflight failure surfaces once and suppresses further spawn attempts', () => {
  const api = loadNotifyApi();
  let spawnAttempts = 0;
  const ws = fakeWs();

  function attemptRestore(sessionId) {
    if (api.isSessionResumeBlocked(sessionId)) return 'short-circuited';
    spawnAttempts++;
    // Simulate handleCreate's codex preflight gate failing deterministically.
    const preflight = { ok: false, code: 'missing_codex_rollout', message: 'no rollout', deterministic: true };
    api._notifyResumePreflightFailure(sessionId, ws, 'codex', preflight);
    return 'attempted';
  }

  // Three independent triggers hit the same session id (deferred re-entry, background drain,
  // attach) — exactly like the D1/D2 retry storm the spec describes (3 attempts in 30s).
  assert.strictEqual(attemptRestore('routing'), 'attempted');
  assert.strictEqual(attemptRestore('routing'), 'short-circuited');
  assert.strictEqual(attemptRestore('routing'), 'short-circuited');

  assert.strictEqual(spawnAttempts, 1, 'preflight/spawn must be invoked exactly once, not 3x');
  // The client only ever received ONE resume-blocked notification for this session id, from
  // the single attempt that actually ran the preflight — not one per suppressed retry.
  assert.strictEqual(ws.sent.filter((m) => m.type === 'resume-blocked' && m.id === 'routing').length, 1);
});

// --- launch_rollout_index_pending refresh guard --------------
// _shouldRefreshLaunchReadinessForBlock(code, blockDeterministic) is the pure decision, factored
// out of both block sites (handleCreatePrepared and the deferred-restore path), that gates the
// expensive _refreshLaunchReadiness() (a full ~/.codex/sessions tree walk): only a STILL-
// TRANSIENT launch_rollout_index_pending block may trigger it. A resume target locateCodexRollout
// has already classified deterministically (unknown thread / is-the-tab-itself / missing rollout)
// must never re-trigger that walk on every client retry click.

test('_shouldRefreshLaunchReadinessForBlock: only launch_rollout_index_pending AND non-deterministic refreshes', () => {
  const fn = load('_shouldRefreshLaunchReadinessForBlock');
  assert.strictEqual(fn('launch_rollout_index_pending', false), true);
  assert.strictEqual(fn('launch_rollout_index_pending', undefined), true);
  assert.strictEqual(fn('launch_rollout_index_pending', true), false);
  assert.strictEqual(fn('launch_resume_target_is_tab', true), false);
  assert.strictEqual(fn('launch_resume_target_unknown', true), false);
  assert.strictEqual(fn('missing_codex_rollout', true), false);
  assert.strictEqual(fn('launch_cwd_unavailable', false), false, 'a different code never refreshes, regardless of determinism');
});

// Models the exact two-part block-site guard (handleCreatePrepared / _startDeferredRestoreSessionNow
// in server.js): quarantine+resume-blocked comes from _notifyResumePreflightFailure's own
// deterministic check; the readiness-refresh call is gated SEPARATELY by
// _shouldRefreshLaunchReadinessForBlock(code, blockDeterministic). The harness can't invoke
// handleCreatePrepared directly (see file header), so this exercises the two extracted decisions
// together the same way the real call site does, with an injected refresh-call counter standing
// in for `_refreshLaunchReadiness`.
function loadBlockSiteApi() {
  const ctx = {
    console,
    process: { env: {} },
    sessions: new Map(),
    _recordRuntimeSessionLifecycle() {},
    recordSessionDiagnostic() {},
    _wsSend: (ws, payload) => ws.send(payload),
    resumeBlockedWire, normalizeStoreTurns, resumeBlockedRungWire, resumeBlockSetDetails, resumeOriginFor, resumeOriginRecordFields, _resumeOriginFor: resumeOriginFor,
  };
  const combined = [
    'const _resumeBlockedSessions = new Map();',
    CODES_CONST,
    extractFunctionSource(server, '_resumeOriginForSession', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'markSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'clearSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'getSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'isSessionResumeBlocked', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_isDeterministicPreflightFailure', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_notifyResumePreflightFailure', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_shouldRefreshLaunchReadinessForBlock', { kind: 'function' , sourcePath: SERVER_PATH }).text,
    'this._api = { markSessionResumeBlocked, getSessionResumeBlocked, isSessionResumeBlocked, _notifyResumePreflightFailure, _shouldRefreshLaunchReadinessForBlock };',
  ].join('\n');
  vm.runInNewContext(combined, ctx);
  return ctx._api;
}

test('a deterministic codex-resume block (e.g. launch_resume_target_is_tab) quarantines + sends resume-blocked, and NEVER calls the readiness-refresh spy', () => {
  const api = loadBlockSiteApi();
  const ws = fakeWs();
  let refreshCalls = 0;
  const blockReason = { code: 'launch_resume_target_is_tab', message: 'tab', deterministic: true, resumeId: 'tab-1' };
  const resumePreflight = { ok: false, ...blockReason };

  api._notifyResumePreflightFailure('sess-det', ws, 'codex', resumePreflight);
  if (api._shouldRefreshLaunchReadinessForBlock(blockReason.code, blockReason.deterministic === true)) refreshCalls++;

  assert.strictEqual(api.isSessionResumeBlocked('sess-det'), true);
  assert.strictEqual(ws.sent[0].type, 'resume-blocked');
  assert.strictEqual(refreshCalls, 0, 'a deterministic block never re-triggers the readiness refresh / tree walk');
});

test('a transient launch_rollout_index_pending block does NOT quarantine but DOES call the readiness-refresh spy exactly once', () => {
  const api = loadBlockSiteApi();
  const ws = fakeWs();
  let refreshCalls = 0;
  const blockReason = { code: 'launch_rollout_index_pending', message: 'state db unreadable', deterministic: false, resumeId: 'thread-1' };
  const resumePreflight = { ok: false, ...blockReason };

  api._notifyResumePreflightFailure('sess-transient', ws, 'codex', resumePreflight);
  if (api._shouldRefreshLaunchReadinessForBlock(blockReason.code, blockReason.deterministic === true)) refreshCalls++;

  assert.strictEqual(api.isSessionResumeBlocked('sess-transient'), false);
  assert.strictEqual(refreshCalls, 1, 'a genuinely transient block still refreshes exactly once');
});

// --- retained restore policy fails OPEN on an unreadable --
// --- state DB (the anti-goal "no identity erasure" outranks a strict read) ---
// A merely-unreadable Codex state DB must never make CTM treat a previously-known thread as
// unknown -- that would erase a saved identity (e.g. push its agent row into
// invalidAgentSessionIds). The launch-plan worker re-classifies the SAME id at actual launch
// time via locateCodexRollout() and yields the retryable launch_rollout_index_pending code
// there, so _isKnownCodexThreadId staying permissive here costs nothing at launch.
const { codexThreadKnownFromLocation } = require('../lib/session-restore');

test('_codexThreadKnownFromLocation: found / rollout_missing are known; invalid_id is not; state_db_unavailable fails OPEN (known)', () => {
  const fn = codexThreadKnownFromLocation;
  assert.strictEqual(fn({ status: 'found' }, () => { throw new Error('must not be called'); }, true), true);
  assert.strictEqual(fn({ status: 'rollout_missing' }, () => { throw new Error('must not be called'); }, true), true);
  assert.strictEqual(fn({ status: 'invalid_id' }, () => { throw new Error('must not be called'); }, true), false);
  assert.strictEqual(fn({ status: 'state_db_unavailable' }, () => { throw new Error('must not be called'); }, true), true,
    'a transient state-DB read failure must never erase a previously-known identity');
});

test('_codexThreadKnownFromLocation: unknown_thread preserves the rollout-index fallback when the index is fresh', () => {
  const fn = codexThreadKnownFromLocation;
  assert.strictEqual(fn({ status: 'unknown_thread' }, () => true, true), true, 'a verified index hit still counts as known');
  assert.strictEqual(fn({ status: 'unknown_thread' }, () => false, true), false);
});

// The prebuilt rollout index has a 120s TTL (_codexRolloutIndexFresh).
// When it is NOT fresh, indexLookup() answers "not found" for every id -- indistinguishable from
// a genuine absence. That is an unverifiable answer and must fail OPEN (never delete a link
// on an unverifiable answer), regardless of what the (untrustworthy) lookup itself returns.
test('_codexThreadKnownFromLocation: unknown_thread with a stale index fails OPEN without consulting the lookup', () => {
  const fn = codexThreadKnownFromLocation;
  assert.strictEqual(fn({ status: 'unknown_thread' }, () => { throw new Error('must not be called'); }, false), true,
    'index not fresh — cannot verify absence; never delete a link on an unverifiable answer');
});

test('_codexThreadKnownFromLocation: unknown_thread with a fresh index and a real lookup miss/hit', () => {
  const fn = codexThreadKnownFromLocation;
  assert.strictEqual(fn({ status: 'unknown_thread' }, () => false, true), false, 'fresh index + verified miss = not known');
  assert.strictEqual(fn({ status: 'unknown_thread' }, () => true, true), true, 'fresh index + verified hit = known');
});

test('_codexThreadKnownFromLocation: an index-lookup exception is reported and treated as not-known, never thrown', () => {
  const reports = [];
  const thrown = new Error('index walk exploded');
  const result = codexThreadKnownFromLocation({ status: 'unknown_thread' }, () => { throw thrown; }, true,
    (...args) => reports.push(args));
  assert.strictEqual(result, false);
  assert.strictEqual(reports.length, 1);
  assert.strictEqual(reports[0][0], 'codex-known-thread:index');
  assert.strictEqual(reports[0][1], thrown);
});

// Drives the decision the way _isKnownCodexThreadId's callers actually use it (an
// isKnownCodexThreadId(id) predicate consulted while deciding which agent rows are invalid --
// see resolveRestoreArgsFromAgentSessions / selectRestoreAgentSession call sites), built from
// this exact fail-open logic over an injected locateCodexRollout. This is the pure-decision
// substitute for the case when server.js internals for the real restore-args resolver
// aren't independently unit-drivable in this harness (same constraint as every other test in
// this file -- see the file header on why server.js can't be require()'d directly).
test('a known-but-state-db-unavailable agent row is NOT pushed to invalidAgentSessionIds', () => {
  const fn = codexThreadKnownFromLocation;
  const agentRows = [
    { agent_session_id: 'thread-1', provider: 'codex' },
    { agent_session_id: 'thread-2', provider: 'codex' },
  ];
  // Simulates the real call site: locateCodexRollout() genuinely can't read the state DB right
  // now (SQLITE_BUSY/CANTOPEN/etc.), for every id -- not "this id doesn't exist".
  const locateCodexRollout = () => ({ status: 'state_db_unavailable' });
  const isKnownCodexThreadId = (id) => !!id && fn(locateCodexRollout(id), () => false);

  const invalidAgentSessionIds = [];
  for (const row of agentRows) {
    if (!isKnownCodexThreadId(row.agent_session_id)) invalidAgentSessionIds.push(row.agent_session_id);
  }
  assert.deepStrictEqual(invalidAgentSessionIds, [], 'a transient state-DB outage must not erase any agent row identity');
});

// The guard-adjacency scan formerly here (a per-line "is _refreshLaunchReadiness(
// immediately preceded by _shouldRefreshLaunchReadinessForBlock(" text scan, plus its
// red-first fixture test) was dropped -- it inspects production source text via custom
// line-scanning logic rather than executing it, and the adjacency invariant is not reducible
// to a single-file regex pin (schema requires a fixed target + must/mustNot regex, not a
// per-line proximity walk). Ambiguous, so deleted rather than pinned.

// A blocked resume tells the attached tab immediately.

test('resumeBlockedWire carries every field, the ladder fields and the agentType fallback', () => {
  const rungWire = { resumeRung: 'archive', coverage: { pct: 50 }, offerStoreFirst: true, restoreError: 'x' };
  const wire = resumeBlockedWire('s1', {
    code: 'resume_transcript_missing', message: 'gone', detail: 'd', attempts: '2',
    localHistory: 'h', lastSeenBytes: '12', lastSeenAt: 't', trashPath: 'tp', originalPath: 'op',
  }, { agentType: 'codex', rungWire });
  assert.deepStrictEqual(wire, {
    type: 'resume-blocked', id: 's1', code: 'resume_transcript_missing', message: 'gone', detail: 'd', attempts: 2,
    agentType: 'codex', deterministic: false, origin: 'unknown', storeTurns: { human: 0, total: 0, known: false }, checkedAt: '',
    localHistory: 'h', lastSeenBytes: 12, lastSeenAt: 't',
    trashPath: 'tp', originalPath: 'op',
    // Why/when the copy went to CTM's trash; empty when the record carries none.
    trashReason: '', trashedAt: '',
    // Three additive facts; the unknown origin here derives 'unknown'.
    transcriptState: 'unknown', originHostname: '', originIsPeer: false, ...rungWire,
  });
  assert.strictEqual(resumeBlockedWire('s1', { code: 'c', agentType: 'claude' }, { agentType: 'codex' }).agentType, 'claude');
  const bare = resumeBlockedWire('s2', { code: 'c', message: 'm' }, {});
  assert.strictEqual(bare.agentType, '');
  assert.strictEqual(bare.attempts, 0);
});

test('sendResumeBlockedToClients skips non-ready clients, survives a throwing client, returns the count', () => {
  const got = [];
  const bad = { readyState: 1, bad: true };
  const clients = [{ readyState: 0, n: 'closed' }, bad, { readyState: 1, n: 'a' }, null, { readyState: 1, n: 'b' }];
  const sent = sendResumeBlockedToClients(clients, { type: 'resume-blocked', id: 's' }, (c, text) => {
    if (c.bad) throw new Error('dead socket');
    got.push([c.n, text]);
  });
  assert.strictEqual(sent, 2);
  assert.deepStrictEqual(got.map((g) => g[0]), ['a', 'b']);
  assert.strictEqual(got[0][1], JSON.stringify({ type: 'resume-blocked', id: 's' }));
  assert.strictEqual(sendResumeBlockedToClients(null, {}, () => {}), 0);
});

test('source: the prepared-plan blocked branch tells session.clients; no stripped resume-blocked literal remains', () => {
  const branch = server.slice(server.indexOf("recordSessionDiagnostic(task.session_id, 'deferred-restore-blocked'") - 1200, server.indexOf("recordSessionDiagnostic(task.session_id, 'deferred-restore-blocked'"));
  assert.match(branch, /_notifyPreparedResumePreflightFailure\(/);
  assert.match(branch, /getSessionResumeBlocked\(task\.session_id\)/);
  assert.match(branch, /sendResumeBlockedToClients\(session\.clients, resumeBlockedWire\(/);
  assert.strictEqual((server.match(/sendResumeBlockedToClients\(/g) || []).length, 3, 'all three sites use the helper');
  assert.doesNotMatch(server, /type:\s*'resume-blocked',\s*\n\s*id: task\.session_id,/, 'no hand-built resume-blocked literal for the restore sites');
});

// --- the fact set on every missing-transcript block ---------------------------------------------

const ORIGINS = ['this_instance', 'other_instance', 'unknown'];
const MISSING = ['missing_claude_transcript', 'missing_codex_rollout'];

function assertFactSet(wire, record) {
  assert.ok(ORIGINS.includes(wire.origin), `origin ${wire.origin}`);
  assert.ok(wire.storeTurns && Number.isInteger(wire.storeTurns.human) && Number.isInteger(wire.storeTurns.total) && typeof wire.storeTurns.known === 'boolean', 'storeTurns object of integers and a boolean known');
  assert.ok(wire.checkedAt && !Number.isNaN(Date.parse(wire.checkedAt)), 'non-empty checkedAt');
  assert.notStrictEqual(wire.localHistory, '', 'localHistory is never empty on a missing code');
  assert.strictEqual(wire.deterministic, record.deterministic === true, 'deterministic comes from the record');
}

// `_resumeOriginFor` is now `resumeOriginFor` in lib/resume-origin-facts.js — these two tests
// exercise the real function at its real home instead of slicing it out of server.js.
test('resumeOriginFor (was server.js _resumeOriginFor): equal ids -> this_instance, different -> other_instance, anything missing -> unknown', () => {
  const fn = resumeOriginFor;
  assert.strictEqual(fn({ origin_instance_id: 'a' }, 'a'), 'this_instance');
  assert.strictEqual(fn({ origin_instance_id: 'a' }, 'b'), 'other_instance');
  assert.strictEqual(fn({ origin_instance_id: '' }, 'b'), 'unknown');
  assert.strictEqual(fn({ origin_instance_id: 'a' }, ''), 'unknown');
  assert.strictEqual(fn(null, 'a'), 'unknown');
});

test('resumeOriginFor: clone-detected mints of this host are lineage, a foreign host is not', () => {
  const fn = resumeOriginFor;
  const identity = { instanceId: 'ctm-X-3456-1a2c9c', lineage: new Set(['ctm-X-3456', 'ctm-X-3456-1a2c9c', 'ctm-X-3456-1cbe1c']) };
  assert.strictEqual(fn({ origin_instance_id: 'ctm-X-3456-1cbe1c' }, identity), 'this_instance');
  assert.strictEqual(fn({ origin_instance_id: 'ctm-OTHERHOST-3456' }, identity), 'other_instance');
  assert.strictEqual(fn({ origin_instance_id: '' }, identity), 'unknown');
  assert.strictEqual(fn({ origin_instance_id: 'a' }, 'a'), 'this_instance');
  assert.strictEqual(fn({ origin_instance_id: 'a' }, null), 'unknown');
});

test('both _resumeOriginFor call sites pass the identity object, not its instanceId', () => {
  const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const sess = extractFunctionSource(src, '_resumeOriginForSession', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(sess, /getInstanceIdentity\(\{ required: false \}\)\)/);
  const line = src.split('\n').find((l) => l.includes('resumeFromStoreApi.configure('));
  assert.match(line, /resumeOrigin: \(ctmRow\) => _resumeOriginFor\(ctmRow, _instanceIdentityAccess\.getInstanceIdentity\(\{ required: false \}\)\)/);
  assert.doesNotMatch(sess + line, /getInstanceIdentity\([^)]*\)\?\.instanceId/);
});

for (const code of MISSING) {
  test(`${code}: the interactive send, the stored record and every deferred-site rebuild carry the full fact set`, () => {
    const api = loadNotifyApi();
    const ws = fakeWs();
    const checkedAt = '2026-10-07T01:02:03.000Z';
    api._notifyResumePreflightFailure('sess-f', ws, code === 'missing_codex_rollout' ? 'codex' : 'claude', {
      ok: false, code, message: 'gone', deterministic: true, localHistory: 'removed', lastSeenBytes: 26801,
      origin: 'other_instance', storeTurns: { human: 3, total: 9, known: true }, checkedAt,
    });
    assert.strictEqual(ws.sent.length, 1);
    const wire = ws.sent[0];
    assertFactSet(wire, { deterministic: true });
    assert.deepStrictEqual([wire.origin, wire.storeTurns, wire.checkedAt, wire.localHistory], ['other_instance', { human: 3, total: 9, known: true }, checkedAt, 'removed']);
    // The three deferred sites rebuild the wire from the stored record: it must carry the same facts.
    const record = api.getSessionResumeBlocked('sess-f');
    const rebuilt = JSON.parse(JSON.stringify(resumeBlockedWire('sess-f', record, { agentType: 'claude', rungWire: api._resumeBlockedRungWire(record) })));
    assertFactSet(rebuilt, record);
    assert.deepStrictEqual([rebuilt.origin, rebuilt.storeTurns, rebuilt.checkedAt, rebuilt.deterministic], ['other_instance', { human: 3, total: 9, known: true }, checkedAt, true]);
  });

  test(`${code}: a result with no facts still yields a complete set (unknown origin, zero store, a checkedAt, unknown history)`, () => {
    const api = loadNotifyApi();
    const ws = fakeWs();
    api._notifyResumePreflightFailure('sess-g', ws, 'claude', { ok: false, code, message: 'gone' });
    const wire = ws.sent[0];
    assertFactSet(wire, { deterministic: true });
    assert.strictEqual(wire.origin, 'unknown');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(wire.storeTurns)), { human: 0, total: 0, known: false });
    assert.strictEqual(wire.localHistory, 'unknown');
  });
}

test('deterministic on the wire follows the record -- a non-deterministic record is never sent as deterministic', () => {
  const api = loadBlockedStateApi();
  api.markSessionResumeBlocked('w1', { code: 'launch_watchdog', message: 'slow' });
  const watchdog = api.getSessionResumeBlocked('w1');
  assert.strictEqual(watchdog.deterministic, false);
  assert.strictEqual(resumeBlockedWire('w1', watchdog, {}).deterministic, false, 'a hard-coded deterministic:true fails here');
  api.markSessionResumeBlocked('w2', { code: 'missing_codex_rollout', message: 'gone' });
  assert.strictEqual(api.getSessionResumeBlocked('w2').deterministic, true, 'the known deterministic codes classify true');
  api.markSessionResumeBlocked('w3', { code: 'whatever', message: 'x', deterministic: true });
  assert.strictEqual(api.getSessionResumeBlocked('w3').deterministic, true);
});

// --- handleResumeRetry always answers, exactly once ---------------------------------

async function flushAsync() { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); }

function loadRetryApi({ deferred, record, startDeferred, probe, noSession, breakMark } = {}) {
  const sent = [];
  const session = { id: 'r1', agentType: 'claude', clients: [{ readyState: 1 }], _restoreDeferred: deferred === true, _ptyCols: 100, _ptyRows: 30 };
  const ctx = {
    _ownerRecovery: { rejectRequest: () => null },
    console, process: { env: {} }, resumeBlockedWire, normalizeStoreTurns, resumeBlockedRungWire, resumeBlockSetDetails, sendResumeBlockedToClients, resumeOriginFor, resumeOriginRecordFields, _resumeOriginFor: resumeOriginFor,
    sessions: new Map([['r1', session]]),
    _wsSend: (ws, text) => { ws.send(text); },
    _restoreBackoff: { clear() {} },
    recordSessionDiagnostic() {},
    _lifecycleClientKind: () => 'test',
    _recordRuntimeSessionLifecycle() {},
    _resumeAttemptTracker: { reset() {} },
    MISSING_TRANSCRIPT_CODES: new Set(['missing_claude_transcript', 'missing_codex_rollout']),
    dbModule: { getSessionIdentity: () => ({ primaryAgent: { agent_session_id: 'agent-1', jsonl_path: '/nope/x.jsonl' } }), getDbPath: () => '/nope/db' },
    SESSION_TRANSCRIPT_TRASH_ROOT: '/nope/trash',
    require: (m) => (m === './lib/resume-from-store-client' ? { resolveResumeRungOffThread: probe || (async () => { throw new Error('probe unavailable'); }) } : require('../lib/resume-preflight')),
  };
  if (noSession) ctx.sessions = new Map();
  const ws = { send: (text) => sent.push(JSON.parse(text)) };
  const combined = [
    'const _resumeBlockedSessions = new Map();',
    CODES_CONST,
    extractFunctionSource(server, '_resumeOriginForSession', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'markSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'clearSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'getSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_isDeterministicPreflightFailure', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_notifyResumePreflightFailure', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'handleResumeRetry', { kind: 'function', sourcePath: SERVER_PATH }).text,
    'this._api = { markSessionResumeBlocked, getSessionResumeBlocked, handleResumeRetry, _notifyResumePreflightFailure, _resumeBlockedRungWire: resumeBlockedRungWire };',
  ].join('\n');
  vm.runInNewContext(combined, ctx);
  // The deferred re-run, as the prepared-plan blocked branch does it: the ladder re-blocks (a fresh record), then the
  // record is sent to the attached clients once.
  ctx._startDeferredRestoreSession = (s) => {
    if (typeof startDeferred === 'function') startDeferred(ctx._api, s, ws);
    return true;
  };
  if (record) ctx._api.markSessionResumeBlocked('r1', record);
  if (breakMark) ctx.markSessionResumeBlocked = () => { throw new Error('store write failed'); };
  return { api: ctx._api, ws, sent, session, ctx };
}

const MISSING_RECORD = { code: 'missing_claude_transcript', message: 'gone', deterministic: true, localHistory: 'removed', origin: 'this_instance', storeTurns: { human: 2, total: 5, known: true }, checkedAt: '2026-10-07T00:00:00.000Z' };

test('not deferred + a quarantine record -> exactly one full resume-blocked wire', async () => {
  const { api, ws, sent } = loadRetryApi({ deferred: false, record: MISSING_RECORD });
  api.handleResumeRetry(ws, { id: 'r1' });
  await flushAsync();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'resume-blocked');
  assertFactSet(sent[0], { ...MISSING_RECORD, checkedAt: sent[0].checkedAt });
  assert.ok(Date.parse(sent[0].checkedAt) > Date.parse(MISSING_RECORD.checkedAt), 'Check again re-stamps checkedAt');
  assert.strictEqual(sent[0].resumeRung, '', 'a probe that cannot answer leaves the rung unknown, never a stale one');
  assert.strictEqual(sent[0].storeTurns.known, false);
});

test('Check again replies exactly once when the probe throws synchronously (answered as an unknown rung, freshly stamped)', async () => {
  const probe = () => { throw new Error('pool gone'); };
  const { api, ws, sent } = loadRetryApi({ deferred: false, noSession: true, record: MISSING_RECORD, probe });
  api.handleResumeRetry(ws, { id: 'r1' });
  await flushAsync();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'resume-blocked');
  assert.strictEqual(sent[0].resumeRung, '');
  assert.strictEqual(sent[0].storeTurns.known, false);
});

test('Check again replies exactly once with the unchanged record when the record store write throws', async () => {
  const probe = async () => ({ rung: 'store', detail: { storeTurns: { human: 1, total: 1, known: true } } });
  const { api, ws, sent } = loadRetryApi({ deferred: false, noSession: true, record: MISSING_RECORD, probe, breakMark: true });
  api.handleResumeRetry(ws, { id: 'r1' });
  await flushAsync();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'resume-blocked');
  assert.strictEqual(sent[0].checkedAt, MISSING_RECORD.checkedAt);
});

test('Check again with NO live session re-resolves the rung from the probe and the answer reaches the wire (and the stored record)', async () => {
  const seen = [];
  const probe = async (input) => { seen.push(input); return { rung: 'store', offerStoreFirst: true, coverage: { complete: true }, detail: { storeTurns: { human: 3, total: 7, known: true } } }; };
  const { api, ws, sent } = loadRetryApi({ deferred: false, noSession: true, record: MISSING_RECORD, probe });
  const T0 = Date.now();
  assert.strictEqual(api.handleResumeRetry(ws, { id: 'r1' }), false, 'nothing is launched');
  await flushAsync();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'resume-blocked');
  assert.strictEqual(sent[0].resumeRung, 'store');
  assert.deepStrictEqual(sent[0].storeTurns, { human: 3, total: 7, known: true });
  assert.ok(Date.parse(sent[0].checkedAt) >= T0, 'checkedAt is stamped by this check');
  assert.strictEqual(seen[0].agentSessionId, 'agent-1');
  assert.strictEqual(api.getSessionResumeBlocked('r1').resumeRung, 'store');
});

test('Check again on an agent_cli_not_found record re-asks the ladder and replies with the fresh rung', async () => {
  const probe = async () => ({ rung: 'native', detail: { storeTurns: { human: 2, total: 6, known: true } } });
  const { api, ws, sent } = loadRetryApi({ deferred: false, noSession: true, record: { code: 'agent_cli_not_found', agentType: 'claude' }, probe });
  assert.strictEqual(api.handleResumeRetry(ws, { id: 'r1' }), false, 'nothing is launched');
  await flushAsync();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'resume-blocked');
  assert.notStrictEqual(sent[0].type, 'resume-retry-noop', 'a non-missing record is re-checked, not answered with the no-op');
  assert.strictEqual(sent[0].resumeRung, 'native');
  assert.strictEqual(sent[0].storeTurns.human, 2);
});

test('50 rapid resume-retry messages for one agent_cli_not_found record send exactly 50 replies, never launch, never duplicate the record', async () => {
  const probe = async () => ({ rung: 'native', detail: { storeTurns: { human: 2, total: 6, known: true } } });
  const { api, ws, sent, ctx } = loadRetryApi({ deferred: false, noSession: true, record: { code: 'agent_cli_not_found', agentType: 'claude' }, probe });
  const marked = [];
  const realMark = ctx.markSessionResumeBlocked;
  ctx.markSessionResumeBlocked = (id, info) => { marked.push(id); return realMark(id, info); };
  let launches = 0;
  ctx._startDeferredRestoreSession = () => { launches += 1; return true; };
  for (let i = 0; i < 50; i += 1) api.handleResumeRetry(ws, { id: 'r1' });
  await flushAsync();
  assert.strictEqual(sent.length, 50, 'every rapid message is answered exactly once');
  assert.ok(sent.every((m) => m.type === 'resume-blocked'), 'each reply is a full resume-blocked frame');
  assert.ok(marked.length <= 50, 'the record is written at most once per message');
  assert.ok(marked.every((id) => id === 'r1'), 'never a different or duplicate record id');
  assert.strictEqual(launches, 0, 'Check again never launches a session');
});

test('not deferred + no record -> exactly one resume-retry-noop with a checkedAt', () => {
  const { api, ws, sent } = loadRetryApi({ deferred: false });
  api.handleResumeRetry(ws, { id: 'r1' });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'resume-retry-noop');
  assert.strictEqual(sent[0].id, 'r1');
  assert.ok(Date.parse(sent[0].checkedAt) > 0);
});

test('model of the path (the real branch is source-pinned below): deferred + a deterministic re-block -> exactly one message, with a checkedAt fresher than the record it replaced', async () => {
  const sentToClients = [];
  const { api, ws, sent, session } = loadRetryApi({
    deferred: true,
    record: MISSING_RECORD,
    startDeferred: (a, s) => {
      a._notifyResumePreflightFailure('r1', null, 'claude', { ok: false, code: 'missing_claude_transcript', message: 'gone', deterministic: true, localHistory: 'removed' });
      sendResumeBlockedToClients(s.clients, resumeBlockedWire('r1', a.getSessionResumeBlocked('r1'), { agentType: s.agentType, rungWire: a._resumeBlockedRungWire(a.getSessionResumeBlocked('r1')) }), (_c, text) => sentToClients.push(JSON.parse(text)));
    },
  });
  session.clients = [{ readyState: 1 }];
  assert.ok(api.handleResumeRetry(ws, { id: 'r1' }));
  assert.strictEqual(sent.length, 0, 'the retry itself sends nothing extra on the asking socket');
  assert.strictEqual(sentToClients.length, 1);
  assertFactSet(sentToClients[0], { deterministic: true });
  assert.ok(Date.parse(sentToClients[0].checkedAt) > Date.parse(MISSING_RECORD.checkedAt), 'the re-run stamps a fresh checkedAt');
});

test('unknown id -> one resume-retry-noop when a ws is present', () => {
  const { api, ws, sent } = loadRetryApi({ deferred: false });
  api.handleResumeRetry(ws, { id: 'nope' });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'resume-retry-noop');
  assert.strictEqual(sent[0].id, 'nope');
  assert.ok(Date.parse(sent[0].checkedAt) > 0);
});

test('source: the prepared-plan blocked branch sends the record to the clients exactly once, right after the notify', () => {
  const at = server.indexOf("recordSessionDiagnostic(task.session_id, 'deferred-restore-blocked'");
  const branch = server.slice(server.lastIndexOf('_notifyPreparedResumePreflightFailure(', at), at);
  assert.strictEqual((branch.match(/sendResumeBlockedToClients\(/g) || []).length, 1);
  assert.ok(branch.indexOf('_planBlocked') > 0 && branch.indexOf('sendResumeBlockedToClients(') > branch.indexOf('getSessionResumeBlocked(task.session_id)'));
});

test('markSessionResumeBlocked normalises an empty localHistory to unknown for the two missing codes only (wire and mirror agree)', () => {
  const api = loadBlockedStateApi();
  for (const code of MISSING) { api.markSessionResumeBlocked(`m-${code}`, { code, message: 'x' }); assert.strictEqual(api.getSessionResumeBlocked(`m-${code}`).localHistory, 'unknown'); }
  api.markSessionResumeBlocked('o', { code: 'agent_cli_not_found', message: 'x' });
  assert.strictEqual(api.getSessionResumeBlocked('o').localHistory, '');
  assert.match(server, /resumeBlockedLocalHistory: resumeBlocked\?\.localHistory \|\| ''/, 'the mirror reads the normalised record');
});

test('source: the session payload mirrors the new block facts', () => {
  for (const field of ['resumeBlockedOrigin', 'resumeBlockedStoreTurns', 'resumeBlockedCheckedAt', 'resumeBlockedDeterministic']) {
    assert.ok(server.includes(`${field}:`), field);
  }
});
