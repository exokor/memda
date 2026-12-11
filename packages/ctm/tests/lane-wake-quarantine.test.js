'use strict';
// @test-inputs: ../server.js ../server/parts/26-record-lifecycle.js ../server/parts/55-set-deferred.js ../lib/program/lane-wake.js ../lib/program/program-ops.js ../lib/program/events-wiring.js ../lib/api/programs/parts/03-register.js ../lib/api/programs/parts/02-handle-post.js

// The lane-wake quarantine behaviour.
//
// The incident: a restored session stopped on Claude 2.1.326's add-dir trust dialog, was quarantined
// `resume_no_frame` with `deterministic:false`, and every later wake — including the EM's own
// `program_lane_resume` — replayed the block instead of re-attempting the restore, answering a fixed
// "try again in a moment" that named nothing. This file pins the three repairs:
//
//   The source CLASSIFICATION (explicit vs automatic) and the re-attempt: an explicit wake
//              clears a `deterministic:false` block and continues into the normal restore; automatic
//              sources and deterministic blocks keep today's replay, for every source;
//   `_wakeLifecycleSessionDetailed` — the typed reason (never a bare false) — and the
//              `laneResume` refusal it feeds (`resume_blocked` with the block's code/message, and a
//              throw's own code on `resume_failed`);
//   The drain settles a quarantined lane's rows `target_gone` with
//              `resume_blocked:<code>` and names the code in the one `lane.unreachable` notice.
//
// Tier: unit. `server.js` cannot be require()'d here (heavy module-load side effects), so the
// function is sliced into a fresh Function sandbox with stubbed collaborators — the same pattern
// tests/resume-blocked-revalidate.test.js uses — and the source-classification predicate is lifted from
// server/parts/26-record-lifecycle.js rather than re-typed, so the test can never drift from it.
// The later sections drive the REAL modules (lib/program/lane-wake.js is a plain lib require).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { createLaneWake } = require('../lib/program/lane-wake');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = readLogicalSource(`${projectDirs().ctm}/server.js`);
const LIFECYCLE_PART = path.join(__dirname, '..', 'server', 'parts', '26-record-lifecycle.js');
const lifecycleText = fs.readFileSync(LIFECYCLE_PART, 'utf8');

// The run stops here, deterministically, the moment it walks past the quarantine short-circuit — so
// "reached the sentinel" is unambiguous evidence that the block was CLEARED, not replayed.
const STOP_AFTER_BLOCK = 'STOP_AFTER_QUARANTINE_BLOCK';

// --- the production classification, lifted (never re-typed) ----------------------------------------

/** The real `EXPLICIT_WAKE_SOURCES` set, evaluated from its own source line. */
function explicitWakeSources() {
  const line = server.match(/const EXPLICIT_WAKE_SOURCES = new Set\(\[[^\]]*\]\);/);
  assert.ok(line, 'the EXPLICIT_WAKE_SOURCES set is declared in server/parts/26-record-lifecycle.js');
  const members = line[0].slice(line[0].indexOf('[') + 1, line[0].lastIndexOf(']'));
  return new Function(`return new Set([${members}]);`)();
}

/** The real `_isExplicitWake` body, evaluated against the real set. */
function explicitWakePredicate() {
  const source = `${sliceLifecycle('_isExplicitWake')}\nreturn _isExplicitWake;`;
  return new Function('EXPLICIT_WAKE_SOURCES', source)(explicitWakeSources());
}

/**
 * The real `NONDETERMINISTIC_BLOCK_TTL_MS`, evaluated from its own source
 * line — the sliced `_retryNonDeterministicBlock` reads it as a module-scope binding, so it is a
 * sandbox parameter here rather than a re-typed number.
 */
function blockTtlMs() {
  const line = server.match(/const NONDETERMINISTIC_BLOCK_TTL_MS = ([^;]+);/);
  assert.ok(line, 'the TTL is declared in server/parts/55-set-deferred.js');
  const value = new Function(`return (${line[1]});`)();
  assert.equal(value, 6 * 60 * 60 * 1000, 'pins the window at six hours');
  return value;
}

// The reassembled server source (readLogicalSource) is what the splitter collapse reads: a part
// file's `S.` / `wsOutbound.` / `recordLifecycle.` prefixes are the module-scope aliases there.
const sliceLifecycle = (name) => extractFunctionSource(server, name, { kind: 'function', sourcePath: LIFECYCLE_PART }).text;

// The source matrix. Explicit = a person or the EM asked for THIS session now. Automatic = a
// drain/prewarm/snapshot/reflow echo, or a bare attach that a reconnect alone produced.
const EXPLICIT_SOURCES = ['program-lane-resume', 'remote-activate', 'input', 'queued-input'];
const AUTOMATIC_SOURCES = ['attach', 'auto-resume', 'prewarm', 'snapshot', 'reflow', 'program-event', 'terminal-bootstrap', ''];

test('the production set classifies every explicit source and no automatic one', () => {
  const set = explicitWakeSources();
  assert.deepEqual([...set].sort(), [...EXPLICIT_SOURCES].sort());
  for (const source of AUTOMATIC_SOURCES) {
    assert.equal(set.has(source), false, `${source || '(empty)'} must never count as an explicit wake`);
  }
});

test('the predicate trusts the forwarded marker (the EM source normalizes to "attach" upstream)', () => {
  const isExplicitWake = explicitWakePredicate();
  assert.equal(isExplicitWake({ source: 'program-lane-resume' }), true, 'the raw EM source is explicit');
  assert.equal(isExplicitWake({ source: 'attach', explicitWake: true }), true, 'the forwarded marker survives normalization');
  assert.equal(isExplicitWake({ source: 'attach' }), false, 'a bare attach is not an explicit request');
  assert.equal(isExplicitWake({ source: 'auto-resume' }), false);
  assert.equal(isExplicitWake(undefined), false);
});

// --- The quarantine short-circuit (sliced) ----------------------------------------------------

function loadBlockGate({ blocked, cliPresent = false }) {
  const calls = { diagnostics: [], cleared: [], sent: [] };
  const deps = {
    // The module-scope TTL the sliced `_retryNonDeterministicBlock` reads.
    NONDETERMINISTIC_BLOCK_TTL_MS: blockTtlMs(),
    _ownerRecovery: { admissionResult: () => null },
    detectAgentType: () => 'claude',
    sessions: new Map(),
    sendResumeBlockedToClients: (...args) => calls.sent.push(args),
    resumeBlockSetDetails: (site, info) => ({ site, info }),
    resumeBlockedWire: (id, info, opts) => ({ type: 'resume-blocked', id, code: info.code, ...opts }),
    resumeBlockedRungWire: () => '',
    recordSessionDiagnostic: (id, event, details) => calls.diagnostics.push([id, event, details]),
    _wsSend: () => {},
    getSessionResumeBlocked: (id) => (blocked && id === blocked.sessionId ? blocked.info : null),
    clearSessionResumeBlocked: (id) => calls.cleared.push(id),
    _promotePendingResumeStormAdmission() {},
    _noteWakeSkip() {},
    // The Codex branch is the first statement after the quarantine block; the sentinel there is what
    // makes "continued past the block" observable without dragging in the launch pipeline.
    _ensureCodexThreadLinkOffThread: async () => { throw new Error(STOP_AFTER_BLOCK); },
    // The revalidation seam, stubbed at its contract: it either clears via the injected callback (the
    // CLI is back) or refuses, leaving the block for the branches below.
    agentCliUpdateWait: {
      revalidateAgentCliBlock: async ({ sessionId, clear }) => {
        if (!cliPresent) return false;
        clear(sessionId);
        return true;
      },
    },
    // The ONE spelling of "explicit", lifted from the production part file (see above).
    recordLifecycle: { _isExplicitWake: explicitWakePredicate(), _noteWakeSkip() {} },
  };
  const slice = (name) => extractFunctionSource(server, name, { kind: 'function', sourcePath: SERVER_PATH }).text;
  // The two module-scope siblings the sliced body calls (`_replayDeferredResumeBlock` and
  // `_retryNonDeterministicBlock`) are evaluated BESIDE it — the real bodies, never re-typed here.
  const source = `${slice('_replayDeferredResumeBlock')}\n${slice('_retryNonDeterministicBlock')}\n${slice('_startDeferredRestoreSessionNow')}\nreturn _startDeferredRestoreSessionNow;`;
  return { fn: new Function(...Object.keys(deps), source)(...Object.values(deps)), calls };
}

function blockedSession() {
  const task = { session_id: 'sess-quarantined', cmd: 'claude', args: ['--resume', 'x'], _codexLinkDeferred: true };
  return {
    session: { id: 'sess-quarantined', agentType: 'claude', _restoreDeferred: true, _restoreTask: task, clients: [], _resumeBlocked: true },
    task,
  };
}

async function runWake(fn, session, opts) {
  try {
    return { stopped: false, value: await fn(session, opts) };
  } catch (error) {
    return { stopped: true, message: error.message };
  }
}

test('a deterministic:false block with an EXPLICIT source is cleared and the restore proceeds', async () => {
  for (const source of EXPLICIT_SOURCES) {
    const { session } = blockedSession();
    const info = { code: 'resume_no_frame', message: 'The session did not reach its composer.', deterministic: false };
    const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info } });

    // `program-lane-resume` arrives pre-normalized as `attach`; the detailed wake forwards the marker.
    const opts = source === 'program-lane-resume' ? { source: 'attach', explicitWake: true } : { source };
    const outcome = await runWake(fn, session, opts);

    assert.deepEqual(outcome, { stopped: true, message: STOP_AFTER_BLOCK }, `${source}: execution continued into the normal restore`);
    assert.deepEqual(calls.cleared, ['sess-quarantined'], `${source}: the quarantine is cleared`);
    assert.equal(session._resumeBlocked, false, `${source}: the session no longer reads as resume-blocked`);
    assert.deepEqual(calls.diagnostics, [
      ['sess-quarantined', 'resume-blocked-retried', { code: 'resume_no_frame', source: opts.source, reason: 'explicit' }],
    ], `${source}: the retry is attributed to the code, the normalized source and the reason`);
    assert.equal(calls.sent.length, 0, `${source}: no resume-blocked frame is re-sent`);
  }
});

test('a deterministic:false block is REPLAYED for every automatic source', async () => {
  for (const source of AUTOMATIC_SOURCES) {
    const { session } = blockedSession();
    const info = { code: 'resume_no_frame', message: 'The session did not reach its composer.', deterministic: false };
    const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info } });

    const outcome = await runWake(fn, session, { source });

    assert.deepEqual(outcome, { stopped: false, value: false }, `${source || '(empty)'}: the wake is still refused`);
    assert.deepEqual(calls.cleared, [], `${source || '(empty)'}: the block is kept`);
    assert.equal(session._resumeBlocked, true, `${source || '(empty)'}: the session still reads resume-blocked`);
    assert.strictEqual(calls.diagnostics[0][1], 'resume-blocked-set');
    assert.strictEqual(calls.diagnostics[0][2].site, 'deferred-restore-replay');
    assert.strictEqual(calls.sent.length, 1, `${source || '(empty)'}: exactly one resume-blocked frame, as today`);
  }
});

test('a DETERMINISTIC block is replayed for every source, explicit ones included', async () => {
  const sources = [...EXPLICIT_SOURCES, ...AUTOMATIC_SOURCES];
  for (const source of sources) {
    const { session } = blockedSession();
    const info = { code: 'missing_claude_transcript', message: 'The transcript is gone.', deterministic: true };
    const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info } });

    const opts = source === 'program-lane-resume' ? { source: 'attach', explicitWake: true } : { source };
    const outcome = await runWake(fn, session, opts);

    assert.deepEqual(outcome, { stopped: false, value: false }, `${source}: a deterministic block is never re-attempted`);
    assert.deepEqual(calls.cleared, [], `${source}: the block is kept`);
    assert.strictEqual(calls.sent.length, 1, `${source}: the card is re-sent`);
  }
});

// --- The 6 h expiry ------------------------------------------------------------------

test('an EXPIRED deterministic:false block is retried for an automatic source, reason "expired"', async () => {
  const { session } = blockedSession();
  const info = {
    code: 'resume_no_frame',
    message: 'The session did not reach its composer.',
    deterministic: false,
    blockedAt: Date.now() - (blockTtlMs() + 1),
  };
  const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info } });

  const outcome = await runWake(fn, session, { source: 'auto-resume' });

  assert.deepEqual(outcome, { stopped: true, message: STOP_AFTER_BLOCK }, 'an expired block no longer blocks the auto-resume drain');
  assert.deepEqual(calls.cleared, ['sess-quarantined'], 'the block is cleared');
  assert.equal(session._resumeBlocked, false);
  assert.deepEqual(calls.diagnostics, [
    ['sess-quarantined', 'resume-blocked-retried', { code: 'resume_no_frame', source: 'auto-resume', reason: 'expired' }],
  ], 'the diagnostic names the expiry');
  assert.equal(calls.sent.length, 0, 'no resume-blocked frame is re-sent');
});

test('a block INSIDE the window is still replayed for an automatic source', async () => {
  const { session } = blockedSession();
  const info = {
    code: 'resume_no_frame',
    message: 'The session did not reach its composer.',
    deterministic: false,
    // 5 h 59 min: one minute short of the window.
    blockedAt: Date.now() - (blockTtlMs() - 60 * 1000),
  };
  const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info } });

  const outcome = await runWake(fn, session, { source: 'auto-resume' });

  assert.deepEqual(outcome, { stopped: false, value: false }, 'inside the window the wake is still refused');
  assert.deepEqual(calls.cleared, []);
  assert.equal(session._resumeBlocked, true);
  assert.strictEqual(calls.diagnostics[0][1], 'resume-blocked-set');
  assert.strictEqual(calls.sent.length, 1);
});

test('a DETERMINISTIC block is never retried on expiry, whatever its age', async () => {
  const { session } = blockedSession();
  const info = {
    code: 'missing_claude_transcript',
    message: 'The transcript is gone.',
    deterministic: true,
    blockedAt: Date.now() - 7 * 60 * 60 * 1000,
  };
  const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info } });

  const outcome = await runWake(fn, session, { source: 'auto-resume' });

  assert.deepEqual(outcome, { stopped: false, value: false }, 'a deterministic block is never cleared by age');
  assert.deepEqual(calls.cleared, []);
  assert.strictEqual(calls.sent.length, 1);
});

test('a record with no `blockedAt` stamp is not "expired" by a NaN comparison', async () => {
  const { session } = blockedSession();
  const info = { code: 'resume_no_frame', message: 'no frame', deterministic: false };
  const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info } });

  const outcome = await runWake(fn, session, { source: 'prewarm' });

  assert.deepEqual(outcome, { stopped: false, value: false }, 'an unstamped record keeps today\'s replay');
  assert.deepEqual(calls.cleared, []);
});

test('the agent_cli_not_found revalidation still wins over the new branch', async () => {
  const { session } = blockedSession();
  const info = { code: 'agent_cli_not_found', message: 'The claude CLI was not found on this host.', deterministic: false };
  const { fn, calls } = loadBlockGate({ blocked: { sessionId: 'sess-quarantined', info }, cliPresent: true });

  const outcome = await runWake(fn, session, { source: 'attach', explicitWake: true });

  assert.deepEqual(outcome, { stopped: true, message: STOP_AFTER_BLOCK });
  assert.deepEqual(calls.cleared, ['sess-quarantined']);
  assert.deepEqual(calls.diagnostics, [], 'the revalidation seam records its own diagnostic, not this one');
});

// --- The detailed wake primitive (sliced) -----------------------------------------------------

function loadVerboseWake({ session, block = null, restore }) {
  const calls = { restores: [], requires: [] };
  const deps = {
    sessions: new Map(session ? [[session.id, session]] : []),
    _isExplicitWake: explicitWakePredicate(),
    _resumeBlockForWake: (id) => (block && block.sessionId === id ? block.info : null),
    _startDeferredRestoreSession: async (s, opts) => { calls.restores.push({ session: s, opts }); return restore(s, opts); },
  };
  const source = `${sliceLifecycle('_wakeLifecycleSessionDetailed')}\nreturn _wakeLifecycleSessionDetailed;`;
  return { fn: new Function(...Object.keys(deps), source)(...Object.values(deps)), calls };
}

const deferredWakeSession = () => ({ id: 'sess-tl', _restoreDeferred: true, _restoreTask: { session_id: 'sess-tl' } });

test('the detailed wake names the three "never owned an attempt" reasons', async () => {
  const missing = loadVerboseWake({ session: null, restore: () => true });
  assert.deepEqual(await missing.fn('sess-tl', {}), { ok: false, reason: 'not_in_map' });

  const live = loadVerboseWake({ session: { id: 'sess-tl', ptyProcess: { pid: 1 } }, restore: () => true });
  assert.deepEqual(await live.fn('sess-tl', {}), { ok: true, state: 'live' });

  const dead = loadVerboseWake({ session: { id: 'sess-tl', ptyProcess: null }, restore: () => true });
  assert.deepEqual(await dead.fn('sess-tl', {}), { ok: false, reason: 'no_pty' });
});

test('a started restore answers ok/started; a refused one with no block answers restore_refused', async () => {
  const started = loadVerboseWake({ session: deferredWakeSession(), restore: () => true });
  assert.deepEqual(await started.fn('sess-tl', { source: 'attach' }), { ok: true, state: 'started' });

  const refused = loadVerboseWake({ session: deferredWakeSession(), restore: () => false });
  assert.deepEqual(await refused.fn('sess-tl', { source: 'attach' }), { ok: false, reason: 'restore_refused' });
});

test('a quarantined session reports resume_blocked WITH its block (code, message, deterministic)', async () => {
  const block = { sessionId: 'sess-tl', info: { code: 'resume_no_frame', message: 'The session did not reach its composer.', deterministic: false } };
  const { fn } = loadVerboseWake({ session: deferredWakeSession(), block, restore: () => false });

  assert.deepEqual(await fn('sess-tl', { source: 'attach' }), {
    ok: false,
    reason: 'resume_blocked',
    block: { code: 'resume_no_frame', message: 'The session did not reach its composer.', deterministic: false },
  });
});

test('a wake that THROWS reports its own code, never a bare false', async () => {
  const thrown = Object.assign(new Error('admission refused'), { code: 'wake_capacity_rejected' });
  const { fn } = loadVerboseWake({ session: deferredWakeSession(), restore: () => { throw thrown; } });
  const verdict = await fn('sess-tl', { source: 'attach' });
  assert.deepEqual(verdict, { ok: false, reason: 'threw', error: 'wake_capacity_rejected' });

  const plain = loadVerboseWake({ session: deferredWakeSession(), restore: () => { throw new Error('boom'); } });
  assert.deepEqual(await plain.fn('sess-tl', { source: 'attach' }), { ok: false, reason: 'threw', error: 'boom' });
});

test('the detailed wake forwards `explicitWake` for an explicit source and nothing for an automatic one', async () => {
  const explicit = loadVerboseWake({ session: deferredWakeSession(), restore: () => true });
  await explicit.fn('sess-tl', { source: 'program-lane-resume' });
  assert.deepEqual(explicit.calls.restores[0].opts, { source: 'program-lane-resume', explicitWake: true });

  const automatic = loadVerboseWake({ session: deferredWakeSession(), restore: () => true });
  await automatic.fn('sess-tl', { source: 'auto-resume' });
  assert.deepEqual(automatic.calls.restores[0].opts, { source: 'auto-resume' });
});

test('the boolean form is exactly `.ok` of the detailed one', () => {
  const text = extractFunctionSource(lifecycleText, '_wakeLifecycleSession', { kind: 'function', sourcePath: LIFECYCLE_PART }).text;
  assert.match(text, /return \(await _wakeLifecycleSessionDetailed\(sessionId, options\)\)\.ok;/);
});

// --- The drain settles a quarantined lane ------------------------------------------------------

function loadDrain({ wakeSessionDetailed, wakeSession }) {
  const calls = { settled: [], pending: [], gone: [], asks: [], enqueued: [], wakes: [] };
  const ctx = {
    deps: {
      laneWakeEnabled: true,
      env: { CTM_WAKE_BUDGET: '0' },
      laneOf: () => ({ ticketId: 'lane_1a', programId: 'prog-1', slug: 'lane-one', emSessionId: 'sess-em' }),
      laneLiveness: () => ({ state: 'deferred' }),
      sessionStatus: () => null,
      wakeSession: wakeSession
        ? async (id, opts) => { calls.wakes.push(id); return wakeSession(id, opts); }
        : undefined,
      wakeSessionDetailed: wakeSessionDetailed
        ? async (id, opts) => { calls.wakes.push(id); return wakeSessionDetailed(id, opts); }
        : undefined,
    },
    nowMs: () => 1_762_000_000_000,
    handle: () => { throw new Error('no store read in these cases'); },
    enqueue: async (row) => { calls.enqueued.push(row); return { id: calls.enqueued.length }; },
  };
  const impl = createLaneWake(ctx);
  const args = (events) => ({
    target: 'sess-tl',
    lane: { ticketId: 'lane_1a', programId: 'prog-1', slug: 'lane-one', emSessionId: 'sess-em' },
    events,
    settleTerminal: async (rows, code, reason) => { calls.settled.push({ ids: rows.map((r) => r.id), code, reason }); },
    settlePending: async (rows, code) => { calls.pending.push({ ids: rows.map((r) => r.id), code }); },
    noteLaneGone: (lane, reason, rows) => { calls.gone.push({ reason, ids: rows.map((r) => r.id) }); },
    noteAskUnreachable: async (rows, reason) => { calls.asks.push({ reason, ids: rows.map((r) => r.id) }); },
  });
  return { impl, calls, args };
}

const PENDING_ROWS = [{ id: 11, kind: 'lane.message', payload: {} }, { id: 12, kind: 'lane.message', payload: {} }];

test('a quarantined target settles target_gone with resume_blocked:<code> and holds after ONE wake', async () => {
  const { impl, calls, args } = loadDrain({
    wakeSessionDetailed: async () => ({ ok: false, reason: 'resume_blocked', block: { code: 'resume_no_frame', message: 'blocked', deterministic: false } }),
    wakeSession: async () => true,
  });

  assert.equal(await impl.wakeIfParked(args(PENDING_ROWS)), 'gone');

  assert.strictEqual(calls.wakes.length, 1, 'exactly ONE wake is spent — the probe that produced the verdict');
  assert.deepEqual(calls.settled, [{ ids: [11, 12], code: 'target_gone', reason: 'resume_blocked:resume_no_frame' }]);
  assert.deepEqual(calls.gone, [{ reason: 'resume_blocked:resume_no_frame', ids: [11, 12] }]);
  assert.deepEqual(calls.pending, [], 'nothing is left pending on a quarantined lane');
});

test('the lane.unreachable notice names the block code', async () => {
  const { impl, calls, args } = loadDrain({
    wakeSessionDetailed: async () => ({ ok: false, reason: 'resume_blocked', block: { code: 'resume_no_frame', message: 'blocked', deterministic: false } }),
    wakeSession: async () => true,
  });
  const notices = impl.beginGoneNotices();

  await impl.wakeIfParked({ ...args(PENDING_ROWS), settleTerminal: async () => {}, settlePending: async () => {}, noteLaneGone: (lane, reason, rows) => notices.noteLaneGone(lane, reason, rows) });
  await notices.flushLaneGone();

  assert.strictEqual(calls.enqueued.length, 1, 'ONE notice per lane per episode');
  assert.strictEqual(calls.enqueued[0].kind, 'lane.unreachable');
  assert.strictEqual(calls.enqueued[0].payload.reason, 'resume_blocked:resume_no_frame');
  assert.deepEqual(calls.enqueued[0].payload.event_ids, [11, 12]);
});

test('a healthy wake still holds the rows; the boolean fallback keeps today\'s behaviour', async () => {
  const healthy = loadDrain({ wakeSessionDetailed: async () => ({ ok: true, state: 'started' }), wakeSession: async () => true });
  assert.equal(await healthy.impl.wakeIfParked(healthy.args(PENDING_ROWS)), 'held');
  assert.deepEqual(healthy.calls.pending, [{ ids: [11, 12], code: 'waking' }]);

  // No detailed primitive wired: the boolean path is unchanged — a false wake is `wake_failed`, never a
  // quarantine verdict (the drain cannot know why).
  const fallback = loadDrain({ wakeSession: async () => false });
  assert.equal(await fallback.impl.wakeIfParked(fallback.args(PENDING_ROWS)), 'held');
  assert.deepEqual(fallback.calls.pending, [{ ids: [11, 12], code: 'wake_failed' }]);
  assert.deepEqual(fallback.calls.settled, []);
});

test('a third wake is never spent on a quarantined lane (the bound is not the thing that stops it)', async () => {
  const { impl, calls, args } = loadDrain({
    wakeSessionDetailed: async () => ({ ok: false, reason: 'resume_blocked', block: { code: 'resume_no_frame', message: 'blocked', deterministic: false } }),
    wakeSession: async () => true,
  });

  await impl.wakeIfParked(args(PENDING_ROWS));
  await impl.wakeIfParked(args([{ id: 13, kind: 'lane.message', payload: {} }]));

  assert.strictEqual(calls.wakes.length, 2, 'one wake per drain call, never a burst');
  assert.equal(impl.laneWakesLeft('lane_1a', 1_762_000_000_000), 1, 'two wakes spent — the remaining budget is untouched by the quarantine');
});

// --- the HTTP status the refusal maps to ------------------------------------------------------

test('resume_blocked is a 409 beside the resume door\'s other world-state conflicts', () => {
  const { opsRefusalStatus } = require('../lib/api/programs/parts/02-handle-post');
  assert.equal(opsRefusalStatus('resume_blocked'), 409, 'a quarantined session is a state the caller must change');
  assert.equal(opsRefusalStatus('resume_failed'), 503, 'a failed wake stays a transient 503');
  assert.equal(opsRefusalStatus('resume_unavailable'), 409);

  // The map line grew, the file did not (net-zero edits — this file is at its line budget).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'programs', 'parts', '02-handle-post.js'), 'utf8');
  const lines = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
  assert.ok(lines <= 1500, `02-handle-post.js is ${lines} lines (max 1500)`);
});
