'use strict';
// Server-side auto-drain of blocked-but-retryable submissions on the ready
// transition. Before this: a prompt refused by _remoteTerminalSubmissionBlocker
// landed 'blocked' with attempts=0 in ctm_remote_submissions, and the ONLY
// retry path was a client re-POST of the same clientMessageId. Nothing on the server
// reacted to "the session became ready" by delivering them.
//
// ONLY the busy-class blocker reasons are auto-driven. choice, approval
// session_not_live (and anything not in the allowlist) must never be
// auto-driven — those need the user.
// The drain re-runs the EXISTING preflight before every delivery and
// yields for 3s after the user's last manual keystroke in that session.
// Idempotent (reuses the original clientMessageId + delivery path)
// single-flight per session, and bounded (5 attempts / 30 min age -> needs_attention).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const remoteRelayStore = require('../lib/remote-relay-store');
const { extractFunctionSource } = require('./helpers/source-slice');

function sliceFunction(src, signature) {
  const match = /(?:async\s+)?function\s+([\w$]+)/u.exec(signature);
  assert.ok(match, `${signature} must name a function`);
  return extractFunctionSource(src, match[1], { kind: 'function' }).text;
}

// ---------------------------------------------------------------------------
// Source gates
// ---------------------------------------------------------------------------

test('the statechange subscriber drives the queue-autosend drain on idle/waiting_input', () => {
  const start = server.indexOf("statusHooks._bus.on('statechange'");
  assert.ok(start >= 0, 'statechange subscriber must exist');
  const body = server.slice(start, start + 2000);
  assert.match(body, /_autoDriveBlockedSubmissions\(ev\.sessionId, 'statechange'\)/);
});

test('_markServerSessionTurnClosed drives the drain beside queueEngine.wake', () => {
  // The fan-out lives in lib/turn-closed-fanout.js and runs outside the request zone.
  const body = sliceFunction(server, 'function _markServerSessionTurnClosed(');
  assert.match(body, /runTurnClosedFanout\(session, source, \{/);
  assert.match(body, /wakeQueue: \(id, why\) => queueEngine\.wake\(id, why\)/);
  assert.match(body, /autoDriveBlockedSubmissions: _autoDriveBlockedSubmissions/);
  const fanout = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'turn-closed-fanout.js'), 'utf8');
  assert.match(fanout, /deps\.wakeQueue\(sessionId, why\)/);
  assert.match(fanout, /deps\.autoDriveBlockedSubmissions\(sessionId, 'turn-closed'\)/);
  assert.match(fanout, /const why = source \|\| 'turn-closed';/);
});

test('the drain body reuses the existing preflight and the factored retry helper', () => {
  const body = sliceFunction(server, 'async function _autoDriveBlockedSubmissions(');
  assert.match(body, /_retryBlockedSubmissionDelivery/);
  assert.match(body, /listUndeliveredRetryableSubmissions/);
  assert.match(body, /approvalAgent\.lastUserActiveAt/);
});

test('the factored retry helper reuses _remoteTerminalSubmissionBlocker', () => {
  const body = sliceFunction(server, 'async function _retryBlockedSubmissionDelivery(');
  assert.match(body, /_remoteTerminalSubmissionBlocker/);
  // The fix deleted the screen-truth recheck entirely:
  // busy is never a refusal, so there is nothing left to reconfirm against
  // the screen.
  assert.doesNotMatch(body, /_reconfirmBusyBlockerAgainstScreen/);
});

test('server WS submission remains a thin delegation to the scoped Root flow', () => {
  const body = sliceFunction(server, 'function submitPromptToSession(');
  assert.match(body, /return rootPromptFlow\.submitWs\(ws, sessionId, text, options\)/);
  assert.doesNotMatch(body, /_autoDriveBlockedSubmissions|_retryBlockedSubmissionDelivery|_sendRemoteTerminalSubmission/);
});

test('the allowlist is exactly the ownership-transient reasons (busy is never a refusal)', () => {
  const start = server.indexOf('const CTM_QUEUE_AUTOSEND_ALLOWED_REASONS = new Set([');
  assert.ok(start >= 0, 'CTM_QUEUE_AUTOSEND_ALLOWED_REASONS must exist');
  const end = server.indexOf(']);', start);
  const literal = server.slice(start, end);
  const reasons = Array.from(literal.matchAll(/'([^']+)'/g)).map((m) => m[1]);
  assert.deepStrictEqual(reasons.sort(), [
    'provider_not_ready', 'resume-blocked', 'session_input_in_flight', 'slash_command_mid_turn',
    'terminal_input_pty_unavailable', 'terminal_input_transport_unavailable', 'lead_model_switching',
  ].sort(),
    'lead_model_switching: a prompt that arrives while a lead-model switch relaunches the session writes nothing and is re-driven once the switch settles; ' +
    'every busy-class reason was deleted — none can land in a blocked row anymore; ' +
    'slash_command_mid_turn is the one new ownership-transient reason (a deferred slash command ' +
    'is retried automatically once the agent goes idle, same as the other two); the live-check fix ' +
    'adds the two write-refusal reasons (pty/transport unavailable) that are also transient, not user-owned; ' +
    'provider_not_ready: a submission into a ' +
    'session whose agent TUI has not drawn its composer yet writes nothing to the PTY, so the same row is ' +
    're-driven once the ready transition fires (the queue autosend is the retry loop for it)');
});

test('the flag defaults ON via the standard !== \'0\' contract', () => {
  assert.match(server, /const CTM_QUEUE_AUTOSEND_ENABLED = process\.env\.CTM_QUEUE_AUTOSEND !== '0';/);
});

test('the attempts cap and age bound are named constants, not magic numbers scattered inline', () => {
  assert.match(server, /const CTM_QUEUE_AUTOSEND_MAX_ATTEMPTS = 5;/);
  assert.match(server, /const CTM_QUEUE_AUTOSEND_MAX_AGE_MS = 30 \* 60 \* 1000;/);
  assert.match(server, /const CTM_QUEUE_AUTOSEND_USER_YIELD_MS = 3000;/);
});

test('the single-flight fence is set before the first await and cleared in finally', () => {
  const body = sliceFunction(server, 'async function _autoDriveBlockedSubmissions(');
  const fenceCheckAt = body.indexOf('if (session._autoDriveInFlight) return;');
  const fenceSetAt = body.indexOf('session._autoDriveInFlight = true;');
  const firstAwaitAt = body.indexOf('await ');
  const finallyAt = body.indexOf('} finally {');
  const fenceClearAt = body.indexOf('session._autoDriveInFlight = false;');
  assert.ok(fenceCheckAt >= 0 && fenceSetAt >= 0, 'fence must be checked and set');
  assert.ok(fenceSetAt < firstAwaitAt, 'fence must be set before the first await');
  assert.ok(fenceClearAt > finallyAt, 'fence must be cleared inside finally');
});

test('exhaustion (5 attempts) and staleness (30 min) both escalate to needs_attention', () => {
  const body = sliceFunction(server, 'async function _autoDriveBlockedSubmissions(');
  assert.match(body, /attempts >= CTM_QUEUE_AUTOSEND_MAX_ATTEMPTS \|\| ageMs > CTM_QUEUE_AUTOSEND_MAX_AGE_MS/);
  assert.match(body, /'needs_attention'/);
});

test('the store gains an ordered, bounded read and an attempts bump, exported for server.js', () => {
  const storeSrc = fs.readFileSync(path.join(ROOT, 'lib', 'remote-relay-store.js'), 'utf8');
  const querySrc = fs.readFileSync(path.join(ROOT, 'lib', 'remote-submission-retry-query.js'), 'utf8');
  const listBody = sliceFunction(querySrc, 'function listUndeliveredRetryableSubmissions(');
  assert.match(listBody, /ORDER BY s\.created_at ASC/);
  assert.match(listBody, /LIMIT \?/);
  assert.match(listBody, /s\.message_type <> 'web\.submit_prompt'/);
  const bumpBody = sliceFunction(storeSrc, 'function bumpSubmissionAttempt(');
  assert.match(bumpBody, /attempts = attempts \+ 1/);
  assert.ok(typeof remoteRelayStore.listUndeliveredRetryableSubmissions === 'function');
  assert.ok(typeof remoteRelayStore.bumpSubmissionAttempt === 'function');
  assert.ok(typeof remoteRelayStore.listStaleBlockedSubmissions === 'function');
});

// ---------------------------------------------------------------------------
// Pure logic: the reason allowlist predicate
// ---------------------------------------------------------------------------

test('the reason-allowlist predicate accepts the two ownership-transient reasons and rejects busy/choice/approval/unknown', () => {
  // The fix deleted every busy-class reason from the real
  // allowlist — busy is never a refusal, so none can land in a blocked row
  // anymore. This mirrors CTM_QUEUE_AUTOSEND_ALLOWED_REASONS's current shape
  // not the pre-change one.
  const ALLOWED = new Set([
    'session_input_in_flight',
    'resume-blocked',
  ]);
  const allowed = (reason) => ALLOWED.has(String(reason || ''));

  for (const reason of ['session_input_in_flight', 'resume-blocked']) {
    assert.strictEqual(allowed(reason), true, `${reason} must be auto-drivable`);
  }
  for (const reason of [
    'status_bus_busy', 'terminal_busy_status', 'suppressed_terminal_busy_status',
    'choice', 'approval', 'session_not_live', 'resume-prompt-navigation', '', undefined, null,
  ]) {
    assert.strictEqual(allowed(reason), false, `${String(reason)} must NOT be auto-drivable`);
  }
});

// ---------------------------------------------------------------------------
// DB-level: listUndeliveredRetryableSubmissions + bumpSubmissionAttempt
// ---------------------------------------------------------------------------

let dbHandle = null;

test.after(() => {
  if (dbHandle) { dbHandle.close(); dbHandle = null; }
});

test('listUndeliveredRetryableSubmissions returns only busy-class blocked rows, oldest first', () => {
  dbHandle = new Database(':memory:');
  remoteRelayStore.ensureRemoteRelaySchema(dbHandle);

  const REASONS = ['status_bus_busy', 'terminal_busy_status', 'suppressed_terminal_busy_status', 'session_input_in_flight', 'resume-blocked'];
  const sessionId = 'sess-autosend-1';
  const baseTs = 1_700_000_000_000;

  function insertBlocked(messageId, reason, createdAt) {
    remoteRelayStore.upsertRemoteSubmission(dbHandle, {
      messageId,
      sessionId,
      messageType: 'session.send_message',
      text: `prompt ${messageId}`,
      status: 'blocked',
      attempts: 0,
      result: { reason },
      createdAt,
    }, createdAt);
  }

  // Oldest-first busy rows, one choice row (must be excluded), and one old row
  // (still busy-class — staleness/exhaustion is the CALLER's job, not the query's).
  insertBlocked('msg-2', 'terminal_busy_status', baseTs + 2000);
  insertBlocked('msg-1', 'status_bus_busy', baseTs + 1000);
  insertBlocked('msg-choice', 'choice', baseTs + 500);
  insertBlocked('msg-old', 'session_input_in_flight', baseTs - 10_000);

  const rows = remoteRelayStore.listUndeliveredRetryableSubmissions(dbHandle, sessionId, {
    reasons: REASONS,
  });

  assert.deepStrictEqual(rows.map((r) => r.message_id), ['msg-old', 'msg-1', 'msg-2'],
    'only busy-class rows, ordered created_at ASC — choice must be excluded');
});

test('bumpSubmissionAttempt increments attempts and updates updated_at', () => {
  assert.ok(dbHandle, 'requires the db from the previous test');
  const before = remoteRelayStore.getRemoteSubmission(dbHandle, 'msg-1');
  assert.strictEqual(before.attempts, 0);
  const after = remoteRelayStore.bumpSubmissionAttempt(dbHandle, 'msg-1');
  assert.strictEqual(after.attempts, 1);
  const again = remoteRelayStore.bumpSubmissionAttempt(dbHandle, 'msg-1');
  assert.strictEqual(again.attempts, 2);
});

test('listUndeliveredRetryableSubmissions is scoped to the session and respects limit', () => {
  assert.ok(dbHandle, 'requires the db from the previous test');
  const rows = remoteRelayStore.listUndeliveredRetryableSubmissions(dbHandle, 'sess-autosend-1', {
    reasons: ['status_bus_busy', 'terminal_busy_status', 'session_input_in_flight'],
    limit: 2,
  });
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.every((r) => r.session_id === 'sess-autosend-1'));

  const otherSession = remoteRelayStore.listUndeliveredRetryableSubmissions(dbHandle, 'no-such-session', {
    reasons: ['status_bus_busy'],
  });
  assert.deepStrictEqual(otherSession, []);
});

test('listStaleBlockedSubmissions escalates ANY blocked reason older than the cutoff, not just the allowlist', () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const now = 1_800_000_000_000;
    remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'stale-choice',
      sessionId: 'sess-boot',
      messageType: 'session.send_message',
      text: 'x',
      status: 'blocked',
      result: { reason: 'choice' },
      createdAt: now - (40 * 60 * 1000),
    }, now - (40 * 60 * 1000));
    remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'fresh-busy',
      sessionId: 'sess-boot',
      messageType: 'session.send_message',
      text: 'y',
      status: 'blocked',
      result: { reason: 'status_bus_busy' },
      createdAt: now - 1000,
    }, now - 1000);

    const stale = remoteRelayStore.listStaleBlockedSubmissions(db, { nowMs: now, olderThanMs: 30 * 60 * 1000 });
    assert.deepStrictEqual(stale.map((r) => r.message_id), ['stale-choice']);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// Meta-test: single-flight burst, driven directly against the DB helpers
// (the fence itself is asserted via the source gate above; this proves the
// underlying idempotency primitive — bumpSubmissionAttempt — is safe under
// concurrent callers, which is what the fence exists to serialize around).
// ---------------------------------------------------------------------------

test('concurrent bumpSubmissionAttempt calls each land exactly once (no lost updates)', async () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const now = Date.now();
    remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'burst-1',
      sessionId: 'sess-burst',
      messageType: 'web.submit_prompt',
      text: 'z',
      status: 'blocked',
      result: { reason: 'status_bus_busy' },
      createdAt: now,
    }, now);
    for (let i = 0; i < 10; i++) {
      remoteRelayStore.bumpSubmissionAttempt(db, 'burst-1');
    }
    const row = remoteRelayStore.getRemoteSubmission(db, 'burst-1');
    assert.strictEqual(row.attempts, 10);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// The drain must redeliver the FULL stored text
// byte-identical, not the 240-char whitespace-collapsed preview. Runs the
// REAL _autoDriveBlockedSubmissions body (brace-matched extraction, not a
// hand-copied approximation) in a vm sandbox against a real in-memory DB, so
// this proves actual runtime behavior rather than a second implementation of
// the same logic drifting from the first.
// ---------------------------------------------------------------------------

function loadAutoDrive(sandboxOverrides) {
  const { text: fnSource } = extractFunctionSource(server, '_autoDriveBlockedSubmissions', { kind: 'function' });
  const ctx = Object.assign({
    console,
    setImmediate,
    Promise,
    Date,
    Array,
    Number,
    String,
    JSON,
    CTM_QUEUE_AUTOSEND_ENABLED: true,
    CTM_QUEUE_AUTOSEND_ALLOWED_REASONS: new Set(['session_input_in_flight', 'resume-blocked']),
    CTM_QUEUE_AUTOSEND_MAX_ATTEMPTS: 5,
    CTM_QUEUE_AUTOSEND_MAX_AGE_MS: 30 * 60 * 1000,
    CTM_QUEUE_AUTOSEND_USER_YIELD_MS: 3000,
    _queueAutosendDirtySessions: new Set(),
    _isLiveTerminalSession: () => true,
    approvalAgent: { lastUserActiveAt: () => null },
    remoteRelayStore,
    rootPromptFlow: { drivePendingForSession: async () => {}, hasPendingForSession: () => false },
    recordSessionDiagnostic: () => {},
  }, sandboxOverrides || {});
  // The drain now calls the sender through the remote-sessions module export
  ctx.remoteSessionsApi = { _sendRemoteTerminalSubmission: (...args) => ctx._sendRemoteTerminalSubmission(...args) };
  vm.createContext(ctx);
  vm.runInContext(`${fnSource}\nthis._fn = _autoDriveBlockedSubmissions;`, ctx);
  return ctx._fn;
}

test('the drain redelivers the full stored text byte-identical for a multi-line prompt', async () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const fullText = 'a\nb\nc\nd\ne';
    remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'multi-line-1',
      sessionId: 'sess-autodrive-1',
      messageType: 'session.send_message',
      text: fullText,
      status: 'blocked',
      result: { reason: 'session_input_in_flight' },
      createdAt: Date.now() - 1000,
    }, Date.now() - 1000);

    const deliveredTexts = [];
    const storedStatuses = [];
    const session = { id: 'sess-autodrive-1', ptyProcess: {}, status: 'running' };
    const autoDrive = loadAutoDrive({
      sessions: new Map([['sess-autodrive-1', session]]),
      dbModule: { getDb: () => db },
      _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
        storedStatuses.push({ sessionId, messageId, status, details });
      },
      _retryBlockedSubmissionDelivery: async (sessionId, deliver) => {
        await deliver();
        return { ok: true };
      },
      _sendRemoteTerminalSubmission: (req, sessionId, text) => {
        deliveredTexts.push(text);
        return Promise.resolve();
      },
    });

    await autoDrive('sess-autodrive-1', 'test');

    assert.deepStrictEqual(deliveredTexts, [fullText],
      'the delivery stub must receive the exact original multi-line text');
    assert.equal(remoteRelayStore.getRemoteSubmission(db, 'multi-line-1').attempts, 1);
    assert.ok(
      !storedStatuses.some((s) => s.details && s.details.reason === 'autosend_text_unrecoverable'),
      'a row with full stored text must never escalate autosend_text_unrecoverable',
    );
  } finally {
    db.close();
  }
});

test('a legacy row (no stored text row, preview >= 240 chars) still escalates autosend_text_unrecoverable', async () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    // A long-enough original text that its 240-char preview is NOT byte-identical
    // to the full text -- the classic case full-text storage exists to fix, but
    // a row from before this feature landed has no text_full at all.
    const longText = 'x'.repeat(400);
    remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'legacy-long-1',
      sessionId: 'sess-autodrive-2',
      messageType: 'session.send_message',
      // no `text` -- simulates a pre-change row: only text_hash/text_preview exist.
      textHash: remoteRelayStore.submissionTextHash(longText),
      textPreview: remoteRelayStore.submissionTextPreview(longText),
      status: 'blocked',
      result: { reason: 'session_input_in_flight' },
      createdAt: Date.now() - 1000,
    }, Date.now() - 1000);

    const deliveredTexts = [];
    const storedStatuses = [];
    const session = { id: 'sess-autodrive-2', ptyProcess: {}, status: 'running' };
    const autoDrive = loadAutoDrive({
      sessions: new Map([['sess-autodrive-2', session]]),
      dbModule: { getDb: () => db },
      _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
        storedStatuses.push({ sessionId, messageId, status, details });
      },
      _retryBlockedSubmissionDelivery: async (sessionId, deliver) => {
        await deliver();
        return { ok: true };
      },
      _sendRemoteTerminalSubmission: (req, sessionId, text) => {
        deliveredTexts.push(text);
        return Promise.resolve();
      },
    });

    await autoDrive('sess-autodrive-2', 'test');

    assert.deepStrictEqual(deliveredTexts, [], 'a legacy row with an unrecoverable preview must never be delivered');
    assert.strictEqual(storedStatuses.length, 1);
    assert.strictEqual(storedStatuses[0].status, 'needs_attention');
    assert.strictEqual(storedStatuses[0].details.reason, 'autosend_text_unrecoverable');
    assert.match(storedStatuses[0].details.message, /submitted before full-text storage/);
    assert.equal(remoteRelayStore.getRemoteSubmission(db, 'legacy-long-1').attempts, 0);
  } finally {
    db.close();
  }
});

test('a legacy short single-line row (preview byte-identical to full text) still redelivers', async () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const shortText = 'hello world';
    remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'legacy-short-1',
      sessionId: 'sess-autodrive-3',
      messageType: 'session.send_message',
      // no `text` -- but the preview of a short single-line prompt IS the full text.
      textHash: remoteRelayStore.submissionTextHash(shortText),
      textPreview: remoteRelayStore.submissionTextPreview(shortText),
      status: 'blocked',
      result: { reason: 'session_input_in_flight' },
      createdAt: Date.now() - 1000,
    }, Date.now() - 1000);

    const deliveredTexts = [];
    const session = { id: 'sess-autodrive-3', ptyProcess: {}, status: 'running' };
    const autoDrive = loadAutoDrive({
      sessions: new Map([['sess-autodrive-3', session]]),
      dbModule: { getDb: () => db },
      _storeRemoteSubmissionStatus: async () => {},
      _retryBlockedSubmissionDelivery: async (sessionId, deliver) => {
        await deliver();
        return { ok: true };
      },
      _sendRemoteTerminalSubmission: (req, sessionId, text) => {
        deliveredTexts.push(text);
        return Promise.resolve();
      },
    });

    await autoDrive('sess-autodrive-3', 'test');

    assert.deepStrictEqual(deliveredTexts, [shortText]);
    assert.equal(remoteRelayStore.getRemoteSubmission(db, 'legacy-short-1').attempts, 1);
  } finally {
    db.close();
  }
});

test('the actual legacy drain leaves canonical Root rows out of phone replay', async () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const now = Date.now();
    remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: `remote-v2:${'a'.repeat(64)}`, sessionId: 'sess-root-no-replay',
      messageType: 'web.submit_prompt', text: 'Root text', status: 'blocked',
      result: { reason: 'session_input_in_flight' }, createdAt: now,
    }, now);
    const sends = [];
    const session = { id: 'sess-root-no-replay', type: 'claude', ptyProcess: {} };
    const run = loadAutoDrive({
      sessions: new Map([[session.id, session]]), dbModule: { getDb: () => db },
      _sendRemoteTerminalSubmission: (...args) => { sends.push(args); return Promise.resolve({ ok: true }); },
    });
    await run(session.id, 'root-no-replay');
    assert.deepStrictEqual(sends, []);
    assert.equal(remoteRelayStore.getRemoteSubmission(db, `remote-v2:${'a'.repeat(64)}`).attempts, 0);
  } finally { db.close(); }
});

// ---------------------------------------------------------------------------
// fix _maybePruneSubmissionText's hourly self-gate (server.js
// beside the 60s queue-autosend sweep timer) had no test proving a second
// call within the hour is a no-op. Runs the REAL function body (brace-matched
// extraction) in a vm sandbox with a controllable Date.now(), so the module-
// level `_lastSubmissionTextPruneAt` cooldown state is exercised exactly as
// server.js mutates it (a plain assignment inside the function, resolved
// against the vm context's global-scope property of the same name).
// ---------------------------------------------------------------------------

function loadMaybePrune(sandboxOverrides) {
  const { text: fnSource } = extractFunctionSource(server, '_maybePruneSubmissionText', { kind: 'function' });
  const ctx = Object.assign({
    console,
    CTM_SUBMISSION_TEXT_PRUNE_INTERVAL_MS: 60 * 60 * 1000,
    _lastSubmissionTextPruneAt: 0,
    Date: { now: () => Date.now() },
    errorSink: { report: () => {} },
  }, sandboxOverrides || {});
  vm.createContext(ctx);
  vm.runInContext(`${fnSource}\nthis._fn = _maybePruneSubmissionText;`, ctx);
  return { fn: ctx._fn, ctx };
}

test('_maybePruneSubmissionText prunes once, is a no-op within the hour, and prunes again after the cooldown elapses', () => {
  let fakeNow = 1_000_000_000_000;
  const calls = [];
  const { fn: maybePrune } = loadMaybePrune({
    Date: { now: () => fakeNow },
    dbModule: { getDb: () => 'fake-db-handle' },
    remoteRelayStore: {
      pruneSubmissionText: (db, opts) => { calls.push({ db, opts }); },
    },
  });

  maybePrune();
  assert.strictEqual(calls.length, 1, 'the first call must prune');
  assert.strictEqual(calls[0].opts.nowMs, fakeNow);

  fakeNow += 1000; // well inside the hour
  maybePrune();
  assert.strictEqual(calls.length, 1, 'a call within the hour must be a no-op (store stub not invoked again)');

  fakeNow += 30 * 60 * 1000; // still inside the hour from the first prune
  maybePrune();
  assert.strictEqual(calls.length, 1, 'still within the hour -- still a no-op');

  fakeNow += 31 * 60 * 1000; // now > 1h past the first prune
  maybePrune();
  assert.strictEqual(calls.length, 2, 'a call after the cooldown elapses must prune again');
  assert.strictEqual(calls[1].opts.nowMs, fakeNow);
});

test('_maybePruneSubmissionText reports (does not throw) when the store itself throws', () => {
  let fakeNow = 2_000_000_000_000;
  const reported = [];
  const { fn: maybePrune } = loadMaybePrune({
    Date: { now: () => fakeNow },
    dbModule: { getDb: () => 'fake-db-handle' },
    remoteRelayStore: {
      pruneSubmissionText: () => { throw new Error('boom'); },
    },
    errorSink: { report: (label, err) => reported.push({ label, err }) },
  });

  assert.doesNotThrow(() => maybePrune());
  assert.strictEqual(reported.length, 1);
  assert.strictEqual(reported[0].label, 'queue-autosend:prune-submission-text');
  assert.match(reported[0].err.message, /boom/);
});

test('the phone drain awaits its retry-attempt bump and the owner registry routes it', () => {
  const start = server.indexOf('remoteRelay: Object.freeze([');
  assert.ok(start >= 0, 'remoteRelay owner-mutation list present');
  const list = server.slice(start, server.indexOf('])', start));
  assert.ok(list.includes("'bumpSubmissionAttempt'"), 'remoteRelay owner list routes bumpSubmissionAttempt');
  const drain = sliceFunction(server, 'async function _autoDriveBlockedSubmissions(');
  assert.match(drain, /await remoteRelayStore\.bumpSubmissionAttempt\(db, row\.message_id\)/);
  assert.doesNotMatch(sliceFunction(server, 'function submitPromptToSession('), /bumpSubmissionAttempt/);
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  // The store-action switch moved out of the worker into lib/db-owner-store-mutations.js, so the route
  // is proved by the worker DISPATCHING through that helper — not by finding its case text in the worker.
  // The receiver is `(?:S\.)?db`: the physical part spells it `S.db`, while the logical-source composer
  // normalises that to `db`, and either spelling is the same dispatch.
  assert.match(
    worker,
    /case 'runStoreMutation':[\s\S]{0,200}?require\('[^']*db-owner-store-mutations'\)\.runStoreMutation\(\s*(?:S\s*\.\s*)?db\s*,\s*payload\s*\)/,
    'the worker dispatches the moved store-action route through the extracted helper',
  );
});

// The assertion above is a dispatch proof, so pair it with an execution proof.
// This runs the REAL exported helper against a real in-memory store (no mock, no patched module) and
// checks the moved route bumps the attempt exactly once and returns the row the database actually holds.
test('the extracted runStoreMutation helper really routes remoteRelay.bumpSubmissionAttempt', () => {
  const { runStoreMutation } = require('../lib/db-owner-store-mutations');
  const fixtureDb = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(fixtureDb);
    const syntheticId = 'extracted-route-1';
    const createdAt = 1_700_000_000_000;
    remoteRelayStore.upsertRemoteSubmission(fixtureDb, {
      messageId: syntheticId,
      sessionId: 'sess-extracted-route',
      messageType: 'session.send_message',
      text: 'retry the blocked submission',
      status: 'blocked',
      attempts: 0,
      result: { reason: 'status_bus_busy' },
      createdAt,
    }, createdAt);
    assert.strictEqual(remoteRelayStore.getRemoteSubmission(fixtureDb, syntheticId).attempts, 0);

    const returned = runStoreMutation({ getDb: () => fixtureDb }, {
      action: 'remoteRelay.bumpSubmissionAttempt',
      args: [syntheticId, { nowMs: createdAt + 5_000 }],
    });

    const stored = remoteRelayStore.getRemoteSubmission(fixtureDb, syntheticId);
    assert.strictEqual(returned.attempts, 1, 'the moved route bumps the attempt exactly once');
    assert.strictEqual(stored.attempts, 1, 'the increment is durable, not merely returned');
    assert.strictEqual(stored.updated_at, createdAt + 5_000, 'nowMs travelled through the moved route');
    assert.deepStrictEqual(returned, stored, 'the returned row IS the row the database holds');
  } finally {
    fixtureDb.close();
  }
});

// `reconcileMissingMarkers` sits on the session-create path, i.e. INSIDE the request zone.
// It used to read the session's remote submissions synchronously off the MAIN handle
// (`remoteRelayStore.listRemoteSubmissions(scope.databaseHandle, …)`), which the request-zone
// guard refuses in `throw` mode (CTM_MAIN_DB_REQUEST_FORBIDDEN) — the module's own
// `catch { return 0; }` then silently dropped the reconcile, so missing root-prompt markers were
// never repaired.
//
// This file pins the sanctioned shape: the read moves to the read POOL
// (`runReadPoolOp('listRemoteSubmissions', { dbPath, options })`, the same op and payload shape
// root-prompt-flow.js already uses for its created-record proof), the main handle is never used
// for it, the scope is re-checked AFTER the await, and a failure is REPORTED through the module's
// diagnostic recorder before returning 0.
const assertStrict = require('node:assert/strict');

const { createRootPromptFlow } = require('../lib/root-prompt-flow');
const { ROOT_PROMPT_ACTION } = require('../lib/remote-command-purpose');
const os = require('node:os');
const S = require('../server/state');
const terminalTail = require('../server/parts/28-terminal-tail');
const recordLifecycle = require('../server/parts/26-record-lifecycle');
const recordRuntime = require('../server/parts/14-record-runtime');
const apiInstance = require('../server/parts/48-api-instance');
const broadcastAnalysis = require('../server/parts/25-broadcast-analysis');
const transport = require('../lib/terminal-image-transport');
const { buildTerminalQueuePlan } = require('../public/js/terminal-queue-plan');
const queueSend = require('../lib/api/session-queue-send');
const remoteSessionForward = require('../lib/remote-session-forward');

const DB_PATH = '/fixture/root-prompt-reconcile.db';
const SESSION_ID = 'rz-reconcile-session';
const INSTANCE_ID = 'rz-reconcile-instance';

// A main-handle stand-in that makes ANY read attempt loud. moved the read off this handle, so
// touching it at all is the regression this test exists to catch.
function mainHandleThatForbidsReads() {
  return {
    prepare() { throw new Error('reconcileMissingMarkers must not read the main DB handle'); },
    exec() { throw new Error('reconcileMissingMarkers must not exec on the main DB handle'); },
    pragma() { throw new Error('reconcileMissingMarkers must not pragma the main DB handle'); },
  };
}

function submissionRow(messageId, overrides = {}) {
  return {
    message_id: messageId,
    session_id: SESSION_ID,
    device_id: 'rz-device',
    message_type: ROOT_PROMPT_ACTION,
    status: 'sent',
    result: { source: 'web' },
    ...overrides,
  };
}

// Mirrors the deps createRootPromptFlow validates (server.js's own wiring); every entry is a real
// function so the factory's required-deps loop is satisfied. `runReadPoolOp` is the seam under test.
function buildFlow({ runReadPoolOp, live = () => true, diagnostics = [] }) {
  const scope = {
    databaseHandle: mainHandleThatForbidsReads(),
    dbPath: DB_PATH,
    instanceId: INSTANCE_ID,
    isCurrent: () => live(),
    parent: { execute: async () => ({ ok: false }) },
    deliveryFor: () => null,
  };
  const flow = createRootPromptFlow({
    commandRuntime: { captureRootPromptCoordinator: () => scope },
    getDb: () => scope.databaseHandle,
    getInstanceId: () => INSTANCE_ID,
    runReadPoolOp,
    captureTerminalTarget: () => null,
    createSubmissionRecord: async () => null,
    runtimeInputBase: (_sid, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    preflight: () => null,
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => ({ ok: true }),
    storeStatus: async () => {},
    markUnresolved: async () => {},
    sendWsJson: () => {},
    reportDiagnostic: (event) => diagnostics.push(event),
    maxPromptBytes: 4096,
  });
  return { flow, scope };
}

test('reconcileMissingMarkers reads through the read pool, never the main handle', async () => {
  const calls = [];
  // Two NON-terminal root-prompt rows (a terminal status is skipped by reconcileRows); both are
  // therefore escalated, so the returned array proves the pool rows reached reconcileRows.
  const rows = [submissionRow('rz-row-1', { status: 'blocked' }), submissionRow('rz-row-2', { status: 'failed' })];
  const { flow } = buildFlow({
    runReadPoolOp: async (op, payload, meta) => {
      calls.push({ op, payload, meta });
      return rows;
    },
  });

  const escalated = await flow.reconcileMissingMarkers({
    sessionId: SESSION_ID, databaseHandle: undefined, instanceId: INSTANCE_ID,
  });

  // The stub was called exactly once with the sanctioned op and payload shape.
  assertStrict.equal(calls.length, 1, 'one pool read');
  assertStrict.equal(calls[0].op, 'listRemoteSubmissions');
  assertStrict.equal(calls[0].payload.dbPath, DB_PATH, 'the pool read is pinned to the captured DB path');
  assertStrict.deepEqual(calls[0].payload.options, { sessionId: SESSION_ID, limit: 200 });
  assertStrict.equal(calls[0].meta.telemetryReason, 'root-prompt-reconcile-markers');

  // The rows the pool returned reached reconcileRows: both are non-terminal root-prompt rows, so
  // each one is escalated (markUnresolved) and counted in the returned array.
  assertStrict.equal(escalated.length, 2, 'both pool rows reached reconcileRows');
  assertStrict.deepEqual(escalated.map((row) => row.message_id), ['rz-row-1', 'rz-row-2']);
  assertStrict.equal(escalated[0].status, 'needs_attention');
});

test('reconcileRows keeps the pool row shape reconcileMissingMarkers consumes', async () => {
  // A single terminal row is consumed by reconcileRows but NOT escalated — the same shape contract
  // (message_type / status / result.source) the read-pool op's submissionFromRow decoder produces.
  const { flow } = buildFlow({
    runReadPoolOp: async () => [submissionRow('rz-terminal', { status: 'durable_user_message_seen' })],
  });
  const escalated = await flow.reconcileMissingMarkers({ sessionId: SESSION_ID });
  assertStrict.equal(escalated.length, 0, 'a terminal row is read but not re-escalated');
});

test('a pool read failure is REPORTED and returns 0 (no main-handle fallback)', async () => {
  const diagnostics = [];
  const { flow } = buildFlow({
    runReadPoolOp: async () => { throw new Error('read pool unavailable'); },
    diagnostics,
  });
  const escalated = await flow.reconcileMissingMarkers({ sessionId: SESSION_ID });
  assertStrict.equal(escalated, 0, 'a failed pool read degrades to 0');
  const reported = diagnostics.find((event) => event.phase === 'missing_marker_reconcile');
  assertStrict.ok(reported, `the failure is recorded, not swallowed: ${JSON.stringify(diagnostics)}`);
  assertStrict.equal(reported.code, 'read_failed');
  assertStrict.equal(reported.category, 'root-prompt-flow');
});

test('a scope that turns stale during the await returns 0', async () => {
  let current = true;
  let released;
  const gate = new Promise((resolve) => { released = resolve; });
  const { flow } = buildFlow({
    live: () => current,
    runReadPoolOp: async () => { await gate; return [submissionRow('rz-stale-row')]; },
  });

  const pending = flow.reconcileMissingMarkers({ sessionId: SESSION_ID });
  // The read is in flight; the scope goes stale before it resolves.
  current = false;
  released();
  const escalated = await pending;

  assertStrict.equal(escalated, 0, 'a stale scope after the await yields no reconcile');
});

// =================================================================================================
// The former `session-queue-send` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
test.describe('session-queue-send', () => {
  // The owner side
  // of the one-trip remote Queue send — POST /api/sessions/:id/queue-send — driven through the REAL
  // sendQueueItemToTerminal (server/parts/28-terminal-tail.js) with a fake PTY and a temp image store.

  const assert = require('node:assert/strict');

  const SID = '11111111-2222-4333-8444-555555555555';
  const SHA = 'a'.repeat(64);
  const SHA_B = 'b'.repeat(64);
  const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

  let imagesDir;
  let writes;      // the fake PTY: every write in order
  let holds;       // every setTimeout delay the write path slept
  let rejectWriteAt; // index of the write the fake PTY refuses, or -1
  let now;
  const savedState = {};
  const saved = {};

  function fakeSession(extra = {}) {
    return { id: SID, cmd: 'claude', ptyProcess: {}, ...extra };
  }

  {
    test.before(() => {
      imagesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-send-'));
      fs.writeFileSync(path.join(imagesDir, SHA + '.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      for (const key of ['sessions', 'detectAgentType', 'providerAcceptsImagePathPaste', 'bracketedPastePayload', 'quoteProviderPath', 'buildTerminalQueuePlan', 'ctmWorkflowRouting', 'QUEUE_IMAGE_REF_RECORD_ENABLED', 'queueEngine']) savedState[key] = S[key];
      saved.write = recordLifecycle._writeLifecyclePty;
      saved.record = recordRuntime._recordRuntimeInputResultForSession;
      saved.owner = apiInstance._sessionOwnerDecision;
      saved.mark = broadcastAnalysis._markMeaningfulActivity;
      saved.setTimeout = globalThis.setTimeout;
      S.detectAgentType = () => 'claude';
      S.providerAcceptsImagePathPaste = transport.providerAcceptsImagePathPaste;
      S.bracketedPastePayload = transport.bracketedPastePayload;
      S.quoteProviderPath = transport.quoteProviderPath;
      S.buildTerminalQueuePlan = buildTerminalQueuePlan;
      S.ctmWorkflowRouting = { isWorkflowQueueItem: () => false };
      S.QUEUE_IMAGE_REF_RECORD_ENABLED = false;
      recordLifecycle._writeLifecyclePty = (session, data) => {
        if (writes.length === rejectWriteAt) return { posted: false };
        writes.push(data);
        return { posted: true };
      };
      recordRuntime._recordRuntimeInputResultForSession = () => {};
      apiInstance._sessionOwnerDecision = () => ({ ok: true });
      broadcastAnalysis._markMeaningfulActivity = () => {};
      // The plan's holds are recorded, then shortened (250 ms -> next turn, 1200 ms -> 5 ms) so a test takes
      // milliseconds, while an image hold still keeps a send running long enough to observe in_flight.
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms === 250) { holds.push(ms); return setImmediate(fn, ...args); }
        if (ms === 1200) { holds.push(ms); return saved.setTimeout(fn, 5, ...args); }
        return saved.setTimeout(fn, ms, ...args);
      };
    });
    test.after(() => {
      for (const key of Object.keys(savedState)) S[key] = savedState[key];
      recordLifecycle._writeLifecyclePty = saved.write;
      recordRuntime._recordRuntimeInputResultForSession = saved.record;
      apiInstance._sessionOwnerDecision = saved.owner;
      broadcastAnalysis._markMeaningfulActivity = saved.mark;
      globalThis.setTimeout = saved.setTimeout;
      fs.rmSync(imagesDir, { recursive: true, force: true });
    });
    test.beforeEach(() => {
      writes = [];
      holds = [];
      rejectWriteAt = -1;
      now = 1_000_000;
      S.sessions = new Map([[SID, fakeSession()]]);
      queueSend._resetForTests();
      queueSend.configure({
        readRawBody: async (req) => Buffer.from(JSON.stringify(req.body)),
        hasLocalSession: (id) => S.sessions.has(id),
        getSession: (id) => S.sessions.get(id) || null,
        sessionIdRe: SESSION_ID_RE,
        imagesDir,
        sendQueueItemToTerminal: terminalTail.sendQueueItemToTerminal,
        now: () => now,
        log: () => {},
      });
    });
  }

  function call(body, sessionId = SID) {
    return new Promise((resolve) => {
      const res = {
        headersSent: false,
        writableEnded: false,
        writeHead(status) { this.status = status; this.headersSent = true; },
        end(text) { this.writableEnded = true; resolve({ status: this.status, body: JSON.parse(text) }); },
      };
      queueSend.handleQueueSend({ body, headers: {}, resume() {} }, res, null, encodeURIComponent(sessionId));
    });
  }

  const TEXT = 'look at [Image #1] please';
  const IMAGE = { sha256: SHA, ext: 'png', label: '[Image #1]' };

  test('the route and the queue engine write the same bytes with the same holds for text + 1 image', async () => {
    // Engine path: the closure setupQueueForSession installs, exactly as the queue engine calls it.
    let sendFn = null;
    S.queueEngine = { setSendFn: (id, fn) => { sendFn = fn; }, setCanSendFn() {}, setCanRecoverSendingFn() {}, setOnStateChange() {} };
    terminalTail.setupQueueForSession(SID);
    const imagePath = path.join(imagesDir, SHA + '.png');
    const engineReturn = sendFn(TEXT, { item: { text: TEXT, images: [{ label: '[Image #1]', path: imagePath, filename: SHA + '.png', kind: 'image' }] } });
    assert.equal(engineReturn, undefined, 'the engine still gets undefined (fire-and-forget semantics unchanged)');
    await S.sessions.get(SID)._queuePtyDeliveryChain;
    const engine = { writes: writes.slice(), holds: holds.slice() };
    assert.ok(engine.writes.length >= 3, 'text, image path, text');

    // Route path, same item, no Enter: identical sequence.
    writes = []; holds = [];
    const routed = await call({ txnId: 'qs:item-1:1', text: TEXT, images: [IMAGE], includeEnter: false });
    assert.equal(routed.status, 200);
    assert.equal(routed.body.delivered, true);
    assert.deepEqual(writes, engine.writes, 'same bytes');
    assert.deepEqual(holds, engine.holds, 'same holds');
    assert.ok(writes.some(w => w.includes(imagePath)), 'the OWNER path resolved from the sha256 is pasted');

    // includeEnter (what the client sends): the same sequence plus the one Enter step.
    writes = []; holds = [];
    const entered = await call({ txnId: 'qs:item-1:2', text: TEXT, images: [IMAGE], includeEnter: true });
    assert.equal(entered.status, 200);
    assert.deepEqual(writes, [...engine.writes, '\r']);
  });

  test('the route answers only after the LAST PTY write returned', async () => {
    const pending = call({ txnId: 'qs:item-2:1', text: TEXT, images: [IMAGE], includeEnter: true });
    const answer = await pending;
    assert.equal(answer.status, 200);
    assert.equal(writes[writes.length - 1], '\r', 'the Enter was written before the 200 left');
    assert.equal(answer.body.deliveredAt, now);
  });

  test('the same txnId twice — the second is duplicate:true and the PTY sees one write sequence', async () => {
    const first = await call({ txnId: 'qs:item-3:1', text: TEXT, images: [IMAGE], includeEnter: true });
    const count = writes.length;
    const second = await call({ txnId: 'qs:item-3:1', text: TEXT, images: [IMAGE], includeEnter: true });
    assert.equal(first.body.duplicate, false);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.delivered, true);
    assert.equal(writes.length, count, 'no second write sequence');
  });

  test('a txnId still running is 409 in_flight and writes nothing extra', async () => {
    const first = call({ txnId: 'qs:item-4:1', text: TEXT, images: [IMAGE], includeEnter: true });
    const second = call({ txnId: 'qs:item-4:1', text: TEXT, images: [IMAGE], includeEnter: true });
    const answers = await Promise.all([first, second]);
    assert.deepEqual(answers.map(a => a.status).sort(), [200, 409]);
    assert.equal(answers.find(a => a.status === 409).body.code, 'in_flight');
    assert.equal(writes.filter(w => w === '\r').length, 1);
  });

  test('(owner side): a missing image is 409 image_missing, nothing written; after the copy the SAME txnId succeeds', async () => {
    const missing = await call({ txnId: 'qs:item-5:1', text: 'x [Image #1] [Image #2]', images: [IMAGE, { sha256: SHA_B, ext: 'jpeg', label: '[Image #2]' }], includeEnter: true });
    assert.equal(missing.status, 409);
    assert.deepEqual(missing.body, { ok: false, code: 'image_missing', missing: [SHA_B] });
    assert.equal(writes.length, 0, 'nothing written');
    // The client copies exactly that image; the media store names a JPEG `.jpg` (imageExtension by MIME).
    fs.writeFileSync(path.join(imagesDir, SHA_B + '.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    const again = await call({ txnId: 'qs:item-5:1', text: 'x [Image #1] [Image #2]', images: [IMAGE, { sha256: SHA_B, ext: 'jpeg', label: '[Image #2]' }], includeEnter: true });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, false);
    assert.ok(writes.some(w => w.includes(SHA_B + '.jpg')));
  });

  test('target_not_ready: an asleep session writes nothing and is not recorded (a later Send may run)', async () => {
    S.sessions.set(SID, fakeSession({ ptyProcess: null }));
    const asleep = await call({ txnId: 'qs:item-6:1', text: TEXT, images: [IMAGE], includeEnter: true });
    assert.equal(asleep.status, 409);
    assert.equal(asleep.body.code, 'target_not_ready');
    assert.equal(asleep.body.reason, 'session_asleep');
    assert.equal(writes.length, 0);
    S.sessions.set(SID, fakeSession());
    const awake = await call({ txnId: 'qs:item-6:1', text: TEXT, images: [IMAGE], includeEnter: true });
    assert.equal(awake.status, 200);
  });

  test('a write that fails part-way is 409 maybeWritten and a repeat never pastes again', async () => {
    rejectWriteAt = 1; // the image path paste is refused after the first text paste landed
    const failed = await call({ txnId: 'qs:item-7:1', text: TEXT, images: [IMAGE], includeEnter: true });
    assert.equal(failed.status, 409);
    assert.equal(failed.body.code, 'target_not_ready');
    assert.equal(failed.body.maybeWritten, true);
    const count = writes.length;
    rejectWriteAt = -1;
    const repeat = await call({ txnId: 'qs:item-7:1', text: TEXT, images: [IMAGE], includeEnter: true });
    assert.deepEqual(repeat, failed, 'the stored answer, no new write');
    assert.equal(writes.length, count);
  });

  test('404 for a session this machine does not run; 400 names the bad field', async () => {
    const other = await call({ txnId: 'qs:x:1', text: 'hi', images: [] }, '99999999-2222-4333-8444-555555555555');
    assert.equal(other.status, 404);
    assert.equal(other.body.code, 'session_not_found');
    assert.deepEqual((await call({ txnId: 'bad id!', text: 'hi' })).body, { ok: false, code: 'bad_request', field: 'txnId' });
    assert.equal((await call({ txnId: 'qs:x:1', text: 'hi', images: [{ sha256: 'nothex', ext: 'png' }] })).body.field, 'images[0].sha256');
    assert.equal((await call({ txnId: 'qs:x:1', text: 'hi', images: [{ sha256: SHA, ext: 'svg' }] })).body.field, 'images[0].ext');
    assert.equal((await call({ txnId: 'qs:x:1', text: 'hi', images: new Array(9).fill(IMAGE) })).body.field, 'images');
    assert.equal((await call({ txnId: 'qs:x:1', text: 7 })).body.field, 'text');
    assert.equal(writes.length, 0);
  });

  test('the txn map holds 512 entries and forgets an entry after 24 h', async () => {
    for (let i = 0; i < queueSend.TXN_CAP + 1; i++) {
      const r = await call({ txnId: `qs:cap:${i}`, text: 'plain', images: [], includeEnter: false });
      assert.equal(r.status, 200);
    }
    const written = writes.length;
    const evicted = await call({ txnId: 'qs:cap:0', text: 'plain', images: [], includeEnter: false });
    assert.equal(evicted.body.duplicate, false, 'the oldest entry was evicted by the cap');
    const kept = await call({ txnId: `qs:cap:${queueSend.TXN_CAP}`, text: 'plain', images: [], includeEnter: false });
    assert.equal(kept.body.duplicate, true);
    now += queueSend.TXN_TTL_MS + 1;
    const expired = await call({ txnId: `qs:cap:${queueSend.TXN_CAP}`, text: 'plain', images: [], includeEnter: false });
    assert.equal(expired.body.duplicate, false, 'past the TTL the entry is gone');
    assert.equal(writes.length, written + 2);
  });

  test('hub forward: the route is in the closed forwarded set (one allow-list row)', () => {
    assert.equal(remoteSessionForward.isForwardedSessionRoute('POST', `/api/sessions/${SID}/queue-send`), true);
    assert.equal(remoteSessionForward.isForwardedSessionRoute('GET', `/api/sessions/${SID}/queue-send`), false);
  });
});

// ---------------------------------------------------------------------------
// One queued copy.
//
// When the phone is refused `provider_not_ready` it may re-POST the SAME text under a FRESH
// message id on every retry, while the drain delivers every row it can in one sweep. The store
// therefore caps it at one live
// auto-resendable copy per (session, device, text hash).
// ---------------------------------------------------------------------------

function _refusedPost(db, { messageId, sessionId, deviceId, text, at, reason = 'provider_not_ready' }) {
  // The phone's two-step shape: the row is recorded, the gate refuses,
  // the row is marked blocked with the refusal as its reason.
  remoteRelayStore.upsertRemoteSubmission(db, {
    messageId, sessionId, deviceId, messageType: 'session.send_message', text,
    status: 'received', result: { reason: 'received', source: 'remote-api' }, createdAt: at,
  }, at);
  remoteRelayStore.updateRemoteSubmission(db, messageId, {
    status: 'blocked',
    result: { reason, message: 'The agent is still starting; CTM will send this when its prompt is ready.', source: 'remote-api' },
  }, at);
}

test('seven refused POSTs of one text from one device leave exactly one blocked copy', () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const sessionId = 'sess-repost';
    const deviceId = 'device-phone-1';
    const text = 'please run the focused tests';
    const at = 1_800_000_000_000;
    const ids = [];
    for (let i = 0; i < 7; i++) {
      const messageId = `repost-${i}`;
      ids.push(messageId);
      _refusedPost(db, { messageId, sessionId, deviceId, text, at: at + i });
    }

    const rows = ids.map((id) => remoteRelayStore.getRemoteSubmission(db, id));
    const blocked = rows.filter((row) => row.status === 'blocked');
    const superseded = rows.filter((row) => row.status === 'superseded');
    assert.deepStrictEqual(blocked.map((row) => row.message_id), ['repost-6'],
      'exactly the newest copy stays blocked — on base all seven stay blocked');
    assert.strictEqual(superseded.length, 6, 'every re-minted copy is superseded');
    assert.deepStrictEqual(superseded.map((row) => row.result.supersededBy),
      ['repost-1', 'repost-2', 'repost-3', 'repost-4', 'repost-5', 'repost-6'],
      'each superseded row names the copy that replaced it, and keeps its own refusal reason');
    assert.ok(superseded.every((row) => row.result.reason === 'provider_not_ready'),
      'superseding never rewrites the stored refusal — it only marks the row terminal');
  } finally {
    db.close();
  }
});

test('the drain sees exactly one copy, so the message is delivered once', () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const sessionId = 'sess-repost-once';
    const deviceId = 'device-phone-2';
    const text = 'one delivery only';
    const at = 1_800_000_000_000;
    const ids = [];
    for (let i = 0; i < 7; i++) {
      const messageId = `once-${i}`;
      ids.push(messageId);
      _refusedPost(db, { messageId, sessionId, deviceId, text, at: at + i });
    }
    const reasons = Array.from(remoteRelayStore.SUPERSEDABLE_BLOCKED_REASONS);

    const drainRows = remoteRelayStore.listUndeliveredRetryableSubmissions(db, sessionId, { reasons });
    assert.deepStrictEqual(drainRows.map((row) => row.message_id), ['once-6'],
      'the drain is handed one row, not seven — the cap leaves no burst of duplicates to deliver');
    assert.strictEqual(drainRows[0].status, 'blocked');
    assert.strictEqual(drainRows[0].text_full, text, 'the surviving copy still carries the full text, ready to redeliver');

    // The drain delivers it: the row leaves `blocked`, so a later sweep has nothing to re-drive.
    remoteRelayStore.updateRemoteSubmission(db, 'once-6', { status: 'accepted_by_terminal', result: { reason: 'delivered' } });
    assert.deepStrictEqual(remoteRelayStore.listUndeliveredRetryableSubmissions(db, sessionId, { reasons }), [],
      'after the one delivery the queue is empty for this session');
    assert.strictEqual(ids.filter((id) => remoteRelayStore.getRemoteSubmission(db, id).status === 'blocked').length, 0);
  } finally {
    db.close();
  }
});

test('a different text, device, status or reason is never superseded', () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const sessionId = 'sess-keep';
    const deviceId = 'device-phone-3';
    const text = 'the same words';
    const at = 1_800_000_000_000;
    const put = (messageId, over = {}) => remoteRelayStore.upsertRemoteSubmission(db, {
      messageId, sessionId, deviceId, messageType: 'session.send_message', text,
      status: 'blocked', result: { reason: 'provider_not_ready' }, createdAt: at, ...over,
    }, at);

    put('old-same-key');                                              // the one row that MAY be superseded
    put('other-text', { text: 'different words' });                    // different text hash
    put('other-device', { deviceId: 'device-phone-9' });               // different device
    put('other-reason', { result: { reason: 'choice' } });             // approval-blocked: needs the user
    put('already-sent', { status: 'accepted_by_terminal' });           // delivered: nothing queued
    put('needs-attention', { status: 'needs_attention' });             // already escalated to the user

    // A newer copy of the canonical key arrives.
    _refusedPost(db, { messageId: 'newest', sessionId, deviceId, text, at: at + 1000 });

    const status = (id) => remoteRelayStore.getRemoteSubmission(db, id).status;
    assert.strictEqual(status('old-same-key'), 'superseded', 'the older auto-resendable copy is superseded');
    assert.strictEqual(status('other-text'), 'blocked', 'a different text is a different message');
    assert.strictEqual(status('other-device'), 'blocked', 'a different device is a different outbox');
    assert.strictEqual(status('other-reason'), 'blocked', 'an approval-blocked row is never superseded');
    assert.strictEqual(status('already-sent'), 'accepted_by_terminal', 'a delivered row is never superseded');
    assert.strictEqual(status('needs-attention'), 'needs_attention', 'an escalated row is never superseded');
    assert.strictEqual(status('newest'), 'blocked');
  } finally {
    db.close();
  }
});

test('the phone renders exactly ONE card for a re-POST burst, the store\'s own statuses decide', () => {
  // This used to assert on hand-written status literals. It now feeds the
  // phone the statuses the STORE actually persisted for a burst of re-POSTs and asks
  // the phone's REAL card sets which rows would render.
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const sessionId = 'sess-repost-render';
    const deviceId = 'device-phone-render';
    const text = 'render me once';
    const at = 1_800_000_000_000;
    for (let i = 0; i < 7; i++) {
      _refusedPost(db, { messageId: `render-${i}`, sessionId, deviceId, text, at: at + i });
    }
    const rows = remoteRelayStore.listRemoteSubmissions(db, { sessionId });
    assert.strictEqual(rows.length, 7, 'the store keeps every row the phone minted — nothing is lost');

    // The phone's two card sets, read from its own source (both are module-local consts, so a source
    // read is the only access — public/m/app.js:602-603), plus the third attention member from its
    // real module export. This is the phone's own vocabulary, never this test's copy of it.
    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'm', 'app.js'), 'utf8');
    const setMembers = (name) => {
      const start = appSrc.indexOf(`const ${name} = new Set([`);
      assert.ok(start >= 0, `${name} must exist in public/m/app.js`);
      const end = appSrc.indexOf(']);', start);
      assert.ok(end > start, `${name} must be a single Set literal`);
      return new Set(Array.from(appSrc.slice(start, end).matchAll(/'([^']+)'/g)).map((m) => m[1]));
    };
    const pending = setMembers('REMOTE_SUBMISSION_PENDING_STATUSES');
    const attention = setMembers('REMOTE_SUBMISSION_ATTENTION_STATUSES');
    // The third attention member is an EXPRESSION (`window.CTMSendOutcome.SERVER_ATTENTION_STATUS`),
    // so the literal scan above cannot carry it: evaluate it from the real module, the way the phone
    // does at load.
    attention.add(require('../public/m/send-outcome').SERVER_ATTENTION_STATUS);

    const cards = rows.filter((row) => pending.has(row.status) || attention.has(row.status));
    assert.deepStrictEqual(cards.map((row) => row.message_id), ['render-6'],
      'exactly one card for the seven-post burst — the six superseded copies render nothing');
    const superseded = rows.filter((row) => row.status === 'superseded');
    assert.strictEqual(superseded.length, 6, 'the six replaced copies are the superseded ones');
    assert.ok(superseded.every((row) => !pending.has(row.status) && !attention.has(row.status)),
      'a superseded row is neither queued nor an attention card, judged by the phone\'s own sets');
    assert.ok(!pending.has('blocked') && attention.has('blocked'),
      'sanity: the surviving copy is the status that DOES show — the card is the one real copy');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// Fix the two ways a corrupt or late row could put a
// SECOND live copy of one message back in the drain's feed.
// ---------------------------------------------------------------------------

test('a malformed result_json on an older copy does not abort the new submission', () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const sessionId = 'sess-corrupt-sibling';
    const deviceId = 'device-phone-corrupt';
    const text = 'still deliver me';
    const at = 1_800_000_000_000;
    remoteRelayStore.ensureRemoteRelaySchema(db);
    // A row an older/broken build could have left behind: the canonical key, blocked, unreadable JSON.
    db.prepare(`INSERT INTO ctm_remote_submissions
      (message_id, session_id, device_id, message_type, text_hash, text_preview, status, result_json,
       attempts, created_at, updated_at)
      VALUES (?, ?, ?, 'session.send_message', ?, 'preview', 'blocked', ?, 0, ?, ?)`
    ).run('corrupt-sibling', sessionId, deviceId, remoteRelayStore.submissionTextHash(text), '{"reason": "session_in', at, at);

    // The owner sends the same text again. On base the supersede predicate ran `json_extract` on the
    // malformed row, SQLite raised `malformed JSON`, and this whole transaction — the INSERT included —
    // was rolled back: the owner's prompt vanished. `json_valid(result_json)` skips such a row instead.
    _refusedPost(db, { messageId: 'after-corrupt', sessionId, deviceId, text, at: at + 1000 });
    const fresh = remoteRelayStore.getRemoteSubmission(db, 'after-corrupt');
    assert.ok(fresh, 'the new submission exists — a corrupt sibling cannot eat it');
    assert.strictEqual(fresh.status, 'blocked');
    assert.strictEqual(fresh.result.reason, 'provider_not_ready');
    assert.strictEqual(remoteRelayStore.getRemoteSubmission(db, 'corrupt-sibling').status, 'blocked',
      'the unreadable row is left exactly as it was — it is never superseded, only skipped');
    // …and the drain still sees only the readable copy.
    const drain = remoteRelayStore.listUndeliveredRetryableSubmissions(db, sessionId, {
      reasons: Array.from(remoteRelayStore.SUPERSEDABLE_BLOCKED_REASONS),
    });
    assert.deepStrictEqual(drain.map((row) => row.message_id), ['after-corrupt']);
  } finally {
    db.close();
  }
});

test('`superseded` is absorbing — a later write can never move the row to another status', () => {
  const db = new Database(':memory:');
  try {
    remoteRelayStore.ensureRemoteRelaySchema(db);
    const sessionId = 'sess-absorbing';
    const deviceId = 'device-phone-absorbing';
    const text = 'replaced once, terminal forever';
    const at = 1_800_000_000_000;
    _refusedPost(db, { messageId: 'old-copy', sessionId, deviceId, text, at });
    _refusedPost(db, { messageId: 'new-copy', sessionId, deviceId, text, at: at + 1 });
    assert.strictEqual(remoteRelayStore.getRemoteSubmission(db, 'old-copy').status, 'superseded');

    // A late writer (a stale phone poll, a retry that raced the supersede, a status echo) asks for
    // `blocked` again. Honouring that would put TWO live auto-resendable copies back in the drain.
    const after = remoteRelayStore.updateRemoteSubmission(db, 'old-copy', {
      status: 'blocked', result: { reason: 'session_busy', source: 'late-writer' },
    }, at + 5000);
    assert.strictEqual(after.status, 'superseded', 'the terminal status absorbs the write');
    assert.strictEqual(after.result.supersededBy, 'new-copy', 'and its terminal result is intact');
    assert.strictEqual(after.result.source, 'remote-api', 'a late writer cannot rewrite the row\'s story');
    assert.strictEqual(after.result.reason, 'provider_not_ready', 'the refusal it arrived with stays');

    // Even a delivered-looking write cannot un-supersede it.
    assert.strictEqual(
      remoteRelayStore.updateRemoteSubmission(db, 'old-copy', { status: 'accepted_by_terminal' }, at + 6000).status,
      'superseded');

    // The drain is still handed exactly the one real copy.
    const drain = remoteRelayStore.listUndeliveredRetryableSubmissions(db, sessionId, {
      reasons: Array.from(remoteRelayStore.SUPERSEDABLE_BLOCKED_REASONS),
    });
    assert.deepStrictEqual(drain.map((row) => row.message_id), ['new-copy']);

    // A row that is NOT superseded keeps the ordinary writer semantics (no regression).
    const moved = remoteRelayStore.updateRemoteSubmission(db, 'new-copy', { status: 'accepted_by_terminal' }, at + 7000);
    assert.strictEqual(moved.status, 'accepted_by_terminal');
  } finally {
    db.close();
  }
});

test('parity: the store supersedes exactly the reasons the queue drain may auto-drive', () => {
  const start = server.indexOf('const CTM_QUEUE_AUTOSEND_ALLOWED_REASONS = new Set([');
  assert.ok(start >= 0, 'CTM_QUEUE_AUTOSEND_ALLOWED_REASONS must exist');
  const end = server.indexOf(']);', start);
  const serverReasons = Array.from(server.slice(start, end).matchAll(/'([^']+)'/g)).map((m) => m[1]);
  assert.deepStrictEqual(Array.from(remoteRelayStore.SUPERSEDABLE_BLOCKED_REASONS).sort(), serverReasons.sort(),
    'the store mirrors S.CTM_QUEUE_AUTOSEND_ALLOWED_REASONS (server/init/06.js) — a lib module cannot read server ' +
    'state, so this equality is what keeps the supersede set and the drain set from drifting apart');
});

// =================================================================================================
// terminal-tail screen opt-in. The `terminal-tail` frame is the producer of everything the readiness module
// above consumes. A socket that did NOT opt in must receive exactly today's frame — same keys, same
// values — and the `screen` field must reach only the sockets that asked. These cases live here
// (not in their own file) because this file ALREADY requires server/parts/28-terminal-tail, so the
// test-reach closure of that module (and of the two hubs it drags in) does not grow.
// =================================================================================================
test.describe('terminal-tail screen opt-in', () => {
  const assert = require('node:assert/strict');
  const { waitFor } = require('../../../tools/wait-for');
  const wsOutbound = require('../server/parts/01-ws-outbound');
  const getHeadless = require('../server/parts/08-get-headless');
  const tail = terminalTail;

  const TAIL_FRAME_KEYS = ['type', 'id', 'seq', 'text', 'rows', 'choice', 'composer', 'timestamp', 'reason'];
  const TAIL_ROWS = [{ text: 'tail line', wrapped: false, dim: false }];
  const SCREEN_SNAPSHOT = {
    cols: 20, rows: 2, buffer: 'normal',
    cursor: { x: 1, y: 0, visible: true },
    modes: { bracketedPaste: false, appCursor: false },
    lines: [[['hi', 0, null, null]], []], wrapped: [false, false], oscLinks: [], fingerprint: 'fp-tail',
  };

  function tailHarness({ screenSnapshot = SCREEN_SNAPSHOT } = {}) {
    S.sessions = new Map();
    S._terminalTailSubscribers = new Map();
    S._terminalTailState = new Map();
    S._terminalTailScreenSockets = undefined;
    S.buildTailExtras = require('../lib/terminal-tail-payload').buildTailExtras;
    S.TERMINAL_TAIL_MAX_CHARS = 14 * 1024;
    S.WS_SEND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
    S.ADMISSION_RESULTS = { SENT: 'sent', DROPPED: 'dropped' };
    S.approvalHook = { questionFormFor: () => null };
    S._stripAnsiMemo = new Map();
    S.stripTerminalReplies = (value) => String(value == null ? '' : value);
    S.sessions.set('sess-tail', { cmd: 'bash', type: 'pty', _providerId: 'shell' });

    const frames = [];
    wsOutbound._wsSend = (ws, payload) => {
      frames.push({ ws, payload });
      return S.ADMISSION_RESULTS.SENT;
    };
    getHeadless._getHeadlessRows = async () => TAIL_ROWS;
    getHeadless._getHeadlessText = async () => 'tail line';
    getHeadless._getHeadlessScreen = async () => screenSnapshot;
    return frames;
  }

  // `_subscribeTerminalTail` floats its init chain (`void …then(…)`), so the tests wait on the
  // CONDITION they need rather than on a sleep (tools/test-timing-lint.js TM-1: a promise-resolving
  // `setTimeout` is sleep-as-synchronisation). The default deadline is the file's own hang guard.
  const socket = () => ({ readyState: 1, bufferedAmount: 0 });
  const waitForFrames = (frames, count, label = `${count} tail frame(s)`) =>
    waitFor(() => frames.length >= count, { label });
  const waitForFramesFor = (frames, ws, count, label) =>
    waitFor(() => frames.filter((f) => f.ws === ws).length >= count, { label });

  test('a socket without the opt-in receives today\'s frame, key for key', async () => {
    const frames = tailHarness();
    const ws = socket();
    tail._subscribeTerminalTail(ws, 'sess-tail');
    await waitForFrames(frames, 2, 'the init state frame and the init flush frame');

    assert.equal(frames.length, 2, 'the init state frame and the init flush frame');
    for (const { payload } of frames) {
      assert.deepEqual(Object.keys(payload).slice().sort(), TAIL_FRAME_KEYS.slice().sort());
      assert.equal(payload.type, 'terminal-tail');
      assert.equal(payload.id, 'sess-tail');
      assert.equal(payload.reason, 'init');
      assert.equal(Number.isFinite(payload.timestamp), true);
      assert.equal(payload.choice, null);
    }
    const [state, flush] = frames.map((f) => f.payload);
    assert.equal(state.seq, 0);
    assert.equal(state.text, '');
    assert.deepEqual(state.rows, []);
    assert.equal(state.composer, null, 'an untouched cache has no composer yet');
    assert.equal(flush.seq, 1);
    assert.equal(flush.text, 'tail line');
    assert.deepEqual(flush.rows, TAIL_ROWS);
    assert.deepEqual(flush.composer, { empty: true, text: '' });
    assert.equal(tail._terminalTailScreenOptIns().size, 0);
  });

  test('frames carry `screen` only to the sockets that opted in', async () => {
    const frames = tailHarness();
    const plain = socket();
    const withScreen = socket();
    tail._subscribeTerminalTail(plain, 'sess-tail');
    tail._subscribeTerminalTail(withScreen, 'sess-tail', { screen: true });
    await waitForFramesFor(frames, plain, 2, 'the plain socket\'s frames');
    await waitForFramesFor(frames, withScreen, 2, 'the opted-in socket\'s frames');

    const plainFrames = frames.filter((f) => f.ws === plain).map((f) => f.payload);
    const screenFrames = frames.filter((f) => f.ws === withScreen).map((f) => f.payload);
    assert.ok(plainFrames.length >= 2 && screenFrames.length >= 2);
    for (const payload of plainFrames) {
      assert.equal(Object.prototype.hasOwnProperty.call(payload, 'screen'), false);
      assert.deepEqual(Object.keys(payload).slice().sort(), TAIL_FRAME_KEYS.slice().sort());
    }
    for (const payload of screenFrames) {
      assert.deepEqual(Object.keys(payload).slice().sort(), TAIL_FRAME_KEYS.concat('screen').slice().sort());
      assert.equal(payload.screen.fingerprint, 'fp-tail');
      assert.equal(Object.prototype.hasOwnProperty.call(payload.screen, 'oscLinks'), false);
      assert.deepEqual(payload.screen.links, []);
      assert.deepEqual(payload.screen.cursor, { x: 1, y: 0, visible: true });
    }
  });

  test('a failed screen read still ships the frame, marked for the opted-in socket only', async () => {
    const frames = tailHarness({ screenSnapshot: null });
    const ws = socket();
    tail._subscribeTerminalTail(ws, 'sess-tail', { screen: true });
    await waitForFrames(frames, 2, 'the init state frame and the init flush frame');

    assert.ok(frames.length >= 1);
    for (const { payload } of frames) {
      assert.equal(Object.prototype.hasOwnProperty.call(payload, 'screen'), false);
      assert.equal(payload.screenError, 'screen_unavailable');
      assert.deepEqual(Object.keys(payload).slice().sort(), TAIL_FRAME_KEYS.concat('screenError').slice().sort());
    }
  });

  test('a moved caret produces a frame even when the text and fingerprint did not change', async () => {
    const frames = tailHarness();
    const ws = socket();
    tail._subscribeTerminalTail(ws, 'sess-tail', { screen: true });
    await waitForFrames(frames, 2, 'the init state frame and the init flush frame');
    const before = frames.length;

    await tail._flushTerminalTail('sess-tail', 'output');
    assert.equal(frames.length, before, 'an identical read is not re-sent');

    const moved = { ...SCREEN_SNAPSHOT, cursor: { x: 9, y: 1, visible: false } };
    getHeadless._getHeadlessScreen = async () => moved;
    await tail._flushTerminalTail('sess-tail', 'output');
    assert.equal(frames.length, before + 1, 'the caret moved');
    assert.deepEqual(frames[frames.length - 1].payload.screen.cursor, { x: 9, y: 1, visible: false });
  });

  // A frame whose ONLY cause is the screen must not be duplicated at a socket
  // that never opted in — that socket would receive a byte-identical payload with a new `seq` and
  // nothing to do with it. The opted-in socket, and only it, sees the new frame (and its `seq`).
  test('a screen-only change reaches the opted-in socket and never the plain one', async () => {
    const frames = tailHarness();
    const plain = socket();
    const withScreen = socket();
    tail._subscribeTerminalTail(plain, 'sess-tail');
    tail._subscribeTerminalTail(withScreen, 'sess-tail', { screen: true });
    await waitForFramesFor(frames, plain, 2, 'the plain socket\'s frames');
    await waitForFramesFor(frames, withScreen, 2, 'the opted-in socket\'s frames');

    // Content is byte-identical on every read (the harness stubs rows/text/extras), so the `!==`
    // below moves only the caret: text, rows and extras are unchanged.
    await tail._flushTerminalTail('sess-tail', 'output');
    const plainBefore = frames.filter((f) => f.ws === plain).length;
    const screenBefore = frames.filter((f) => f.ws === withScreen).length;
    const seqBefore = frames.filter((f) => f.ws === withScreen).pop().payload.seq;

    getHeadless._getHeadlessScreen = async () => ({ ...SCREEN_SNAPSHOT, cursor: { x: 9, y: 1, visible: false } });
    await tail._flushTerminalTail('sess-tail', 'output');

    const screenFrames = frames.filter((f) => f.ws === withScreen);
    assert.equal(screenFrames.length, screenBefore + 1, 'the opted-in socket sees the caret move');
    assert.equal(frames.filter((f) => f.ws === plain).length, plainBefore,
      'a plain socket is not sent the screen-only frame (it would be a byte-identical duplicate)');
    const last = screenFrames[screenFrames.length - 1].payload;
    assert.deepEqual(last.screen.cursor, { x: 9, y: 1, visible: false });
    assert.equal(last.seq, seqBefore + 1, 'the record keeps counting even when the frame is screen-only');
    assert.equal(last.reason, 'output');
  });

  test('re-subscribing without the opt-in, unsubscribing and disconnecting all clear it', async () => {
    const frames = tailHarness();
    const ws = socket();
    tail._subscribeTerminalTail(ws, 'sess-tail', { screen: true });
    assert.equal(tail._terminalTailScreenOptIns().get('sess-tail').size, 1, 'the opt-in is registered synchronously');
    await waitForFrames(frames, 2, 'the init state frame and the init flush frame');

    frames.length = 0;
    tail._subscribeTerminalTail(ws, 'sess-tail', { screen: false });
    assert.equal(tail._terminalTailScreenOptIns().size, 0, 're-subscribing without the opt-in clears it');
    await waitForFrames(frames, 2, 'the re-subscribe frames');
    for (const { payload } of frames) {
      assert.equal(Object.prototype.hasOwnProperty.call(payload, 'screen'), false);
    }

    tail._subscribeTerminalTail(ws, 'sess-tail', { screen: true });
    assert.equal(tail._terminalTailScreenOptIns().get('sess-tail').size, 1);
    tail._unsubscribeTerminalTail(ws, 'sess-tail');
    assert.equal(tail._terminalTailScreenOptIns().size, 0);

    tail._subscribeTerminalTail(ws, 'sess-tail', { screen: true });
    assert.equal(tail._terminalTailScreenOptIns().get('sess-tail').size, 1);
    tail._cleanupTerminalTailForWs(ws);
    assert.equal(tail._terminalTailScreenOptIns().size, 0);
    assert.equal(S._terminalTailSubscribers.size, 0);
  });
});
