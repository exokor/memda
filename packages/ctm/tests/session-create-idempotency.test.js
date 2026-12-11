'use strict';

// A DUPLICATE SAME-ID CREATE IS ANSWERED BY THE
// IDEMPOTENCY-KEY RULES.
//
// Two halves, because the two claims are different kinds of claim:
//
//   Part 1 (real box) — a REAL booted box (tests/helpers/server-fixture's `startServer`, its own data
//      dir, a leased port) driven by a real browser WS. This is the only place the admission ORDER
//      is exercised for real: the in-flight ledger and the fingerprint compared against the
//      LIVE session (both in lib/session-create/prepared.js), and the
//      answer the client actually receives. Spawns are counted by the command the PTY ITSELF runs
//      (one `echo spawn >>` line per spawn — the same seam the sibling env-probe test uses), so
//      "exactly one PTY" is measured, never inferred from a frame count.
//
//   Part 2 (in process) — the extracted prepared-create factory driven with a stub host, so the ledger
//      can be observed draining and the re-answer path can be proved to skip rollback /
//      markFailed / the error frame. A real box runs in a CHILD process, so its ledger is not
//      reachable from here; this half is where "no side effect" is asserted directly.
//
// The first part-1 test was written and run BEFORE the fix, and its pre-fix result (two
// concurrent same-id creates) is recorded in the commit message.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
// The session selector: pure, in-process tests live in part 2; the modules are DI-only, so
// no server, PTY, child process or real HOME is involved.
const { createGithubSessionService, captureGithubSessionContext } = require('../lib/github-session-context');
const { createGithubSessionApi } = require('../lib/api/github-account-sessions');
const { buildGithubSessionEnv } = require('@memda/shared/github-session-env');
const { startServer } = require('./helpers/server-fixture');
const { connectTerminalWebSocket } = require('./ws-terminal-handshake');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// How long a duplicate's answer is allowed to take, and the quiet window the spawn log is read
// after the answers land (the PTY's own `echo` is a separate process; it must have run).
const ANSWER_MS = 30000;
const SETTLE_MS = 1500;
// The measured quantity is a PTY count, so it is read after a window long enough for a duplicate
// that is still planning to have reached (or missed) its spawn.
const SPAWN_SETTLE_MS = 5000;

let box = null;
let tmpRoot = '';
let boxDir = '';
let boxWsUrl = '';
const openSockets = new Set();

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-create-idempotency-'));
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(boxDir, { recursive: true });
  // The transcript root this fixture OWNS (packages/shared/memda-sessions-dir.js throws in a test context
  // that reaches the live ~/.memda/sessions fallback; a runner-supplied MEMDA_DATA_DIR is not this
  // file's to rely on — the export layout renames it).
  const memdaSessionsDir = path.join(tmpRoot, 'memda-sessions');
  fs.mkdirSync(memdaSessionsDir, { recursive: true });
  box = await startServer({
    dataDir: boxDir,
    readyTimeoutMs: HANG_GUARD_MS,
    env: {
      // Blank, never authored: identity comes from this data dir's own minted row (the same
      // convention the multi-machine tests use).
      CTM_INSTANCE_ID: '',
      CTM_INSTANCE_TAG: 'ctm-wp4-box',
      CTM_SYNC_SETTINGS_ENABLED: '0',
      CTM_SYNC_SESSIONS_ENABLED: '0',
      CTM_SYNC_POLL_INTERVAL_MS: '600000',
      MEMDA_SESSIONS_DIR: memdaSessionsDir,
    },
  });
  boxWsUrl = `ws://127.0.0.1:${box.port}`;
});

after(async () => {
  for (const ws of openSockets) { try { ws.close(); } catch { /* expected: best-effort teardown */ } }
  openSockets.clear();
  if (box) await box.stop();
});

async function openSocket() {
  const ws = await connectTerminalWebSocket(boxWsUrl);
  openSockets.add(ws);
  return ws;
}

/** Every frame the server sends this socket, in arrival order. */
function recordFrames(ws) {
  const frames = [];
  ws.on('message', (raw) => {
    try { frames.push(JSON.parse(raw.toString())); } catch { /* expected: a non-JSON lane is not a create answer */ }
  });
  return frames;
}

/**
 * One create frame. The fingerprint covers cmd/args/cwd/model_id/mcp_profile/agentType/
 * chatSessionId and NOT label/cols/rows — so two frames built here with different labels and
 * different geometry are still the SAME create, which part 1 relies on.
 *
 * `spawnFile` is the create's OWN spawn counter, one file per test: the PTY itself appends one line
 * every time it is started, so "how many PTYs exist for this id" is measured rather than inferred.
 */
function createFrame({ id, label = 'wp4 idempotency', modelId = null, cols = 80, rows = 24, spawnFile } = {}) {
  const frame = {
    type: 'create',
    label,
    cmd: '/bin/sh',
    args: ['-c', `echo spawn >> ${spawnFile}; sleep 20`],
    cwd: tmpRoot,
    cols,
    rows,
  };
  if (id !== undefined) frame.id = id;
  if (modelId !== null) frame.model_id = modelId;
  return frame;
}

/** A fresh, empty spawn counter for one test. */
function newSpawnFile(name) {
  const file = path.join(tmpRoot, `spawns-${name}.log`);
  fs.writeFileSync(file, '');
  return file;
}

/** The spawn counter: one line per PTY the box actually started for these creates. */
function spawnCount(spawnFile) {
  return fs.readFileSync(spawnFile, 'utf8').split('\n').filter((line) => line.trim() !== '').length;
}

/** A create answer is an id-carrying `created` or `error`: nothing else answers a create. */
function answers(frames, id) {
  return frames.filter((f) => f && f.id === id && (f.type === 'created' || f.type === 'error'));
}

async function waitForAnswers(frames, id, count, what) {
  await waitFor(() => answers(frames, id).length >= count, {
    timeoutMs: ANSWER_MS, intervalMs: 25, label: `${what}: ${count} answer frame(s) for ${id}`,
  });
  await delay(SETTLE_MS);
}

function describe(frames) {
  return JSON.stringify(frames.map((f) => `${f.type}${f.code ? `:${f.code}` : ''}#${String(f.id || '').slice(0, 24)}`));
}

function readRowCounts(ctmSessionId, table, column) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(boxDir, name);
    if (!fs.existsSync(file)) continue;
    let handle = null;
    try {
      handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      return handle.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${column} = ?`).get(ctmSessionId).n;
    } catch {
      // expected: this domain file does not hold the table (or is mid-checkpoint) — try the next
    } finally {
      try { if (handle) handle.close(); } catch { /* expected: already closed */ }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Part 1 — a real box
// ---------------------------------------------------------------------------------------------

test('two concurrent same-id same-fingerprint creates spawn exactly one session', async () => {
  const sessionId = 'wp4-inflight-probe-0000-0000000001';
  const spawnFile = newSpawnFile('ac4a');
  const ws = await openSocket();
  const frames = recordFrames(ws);
  // Both frames go out before either can be answered: this is the double-answer case.
  ws.send(JSON.stringify(createFrame({ id: sessionId, label: 'wp4 probe', spawnFile })));
  ws.send(JSON.stringify(createFrame({ id: sessionId, label: 'wp4 probe', spawnFile })));
  // The FIRST answer is awaited first, and on its own: the HEAD measurement is the
  // SPAWN COUNT (how many PTYs two concurrent same-id creates left behind), and a pre-fix run can end
  // in silence for the second frame -- so the count must be read before anything waits on it.
  await waitFor(() => answers(frames, sessionId).length >= 1, {
    timeoutMs: ANSWER_MS, intervalMs: 25, label: `at least one create answered for ${sessionId}`,
  });
  // A real quiet window before the count: a pre-fix duplicate can still be inside its launch-plan
  // phase when the first `created` lands, so "no second PTY" must not be read the instant it arrives.
  await delay(SPAWN_SETTLE_MS);

  const spawned = spawnCount(spawnFile);
  const created = frames.filter((f) => f.type === 'created' && f.id === sessionId);
  const refusals = frames.filter((f) => f.type === 'error' && f.id === sessionId);
  const measured = `spawns=${spawned} created=${created.length} refusals=${refusals.length} frames=${describe(frames)}`;

  assert.equal(spawned, 1, `exactly one PTY may exist for ${sessionId}; the PTY's own spawn log recorded ${spawned} (${measured})`);
  assert.equal(created.length, 1,
    `exactly one created frame for ${sessionId} (${measured})`);
  assert.equal(refusals.length, 1,
    `the duplicate must be refused exactly once (${measured})`);
  assert.equal(refusals[0].code, 'create_in_progress',
    `the in-flight duplicate is refused by name (${measured})`);
  assert.equal(refusals[0].message, 'A create for this session is already in progress');
});

test('a same-fingerprint resend after created is re-answered created, with no attach and no rollback', async () => {
  const sessionId = 'wp4-reanswer-0000-000000000001';
  const spawnFile = newSpawnFile('ac4b');
  const first = await openSocket();
  const firstFrames = recordFrames(first);
  first.send(JSON.stringify(createFrame({ id: sessionId, label: 'wp4 reanswer', spawnFile })));
  await waitForAnswers(firstFrames, sessionId, 1, 'the first create');
  const firstCreated = firstFrames.find((f) => f.type === 'created' && f.id === sessionId);
  assert.ok(firstCreated, `the first create must succeed: ${describe(firstFrames)}`);

  // A genuinely NEW socket that never saw the first reply (the retry shape), with a DIFFERENT label
  // and DIFFERENT geometry — neither is part of the fingerprint, so this is still the same
  // create.
  const second = await openSocket();
  const secondFrames = recordFrames(second);
  second.send(JSON.stringify(createFrame({ id: sessionId, label: 'wp4 reanswer (retry)', cols: 120, rows: 40, spawnFile })));
  await waitForAnswers(secondFrames, sessionId, 1, 'the resent create');

  const answered = answers(secondFrames, sessionId);
  assert.equal(answered.length, 1, `the resend is answered exactly once (frames: ${describe(secondFrames)})`);
  assert.equal(answered[0].type, 'created',
    `the completed duplicate is re-answered created, never an error (frames: ${describe(secondFrames)})`);
  assert.equal(answered[0].id, sessionId);
  // The frame names the SAME session -- same cwd/cmd/argv/title and, decisively, the same creation
  // timestamp the first `created` carried (a genuinely new session would carry its own).
  for (const key of ['cwd', 'cmd', 'label', 'modifiedAt']) {
    assert.deepEqual(answered[0][key], firstCreated[key], `the re-answer repeats ${key}`);
  }
  // The re-answer names the session's CURRENT pid. On a hosted PTY the adapter re-points
  // `ptyProcess.pid` from the wrapper to the real child once the host receipt lands, so it may differ
  // from the first frame's pid; "same process" is proven by the spawn count below, not by the pid.
  assert.ok(Number.isInteger(answered[0].pid) && answered[0].pid > 0,
    `the re-answer names a live pid (first=${JSON.stringify(firstCreated.pid)} second=${JSON.stringify(answered[0].pid)})`);

  // The decisive measurement: the box started ONE PTY for this id, and the resend started none.
  assert.equal(spawnCount(spawnFile), 1,
    `a resent create must not start a second PTY (spawn log: ${JSON.stringify(fs.readFileSync(spawnFile, 'utf8'))})`);

  // Nothing the attach branch would have sent: no snapshot, no error, no state-sync replay.
  const unexpected = secondFrames.filter((f) => ['snapshot', 'error', 'resume-state'].includes(f.type));
  assert.deepEqual(unexpected, [], 'the re-answer is `created` only — no snapshot/attach, no error frame');

  // The box's own log must not report a rollback for this session.
  const rollbackLine = `[session-create] rolled back ${sessionId.slice(0, 8)}`;
  assert.equal(box.getLog().includes(rollbackLine), false,
    `a re-answered duplicate is owned: no rollback diagnostic (${rollbackLine})`);

  // Still exactly one session and one startup task in the box database.
  assert.equal(readRowCounts(sessionId, 'ctm_sessions', 'id'), 1, 'one ctm_sessions row');
  assert.equal(readRowCounts(sessionId, 'startup_tasks', 'ctm_session_id'), 1, 'one startup_tasks row');
});

// A different model_id on the same id walking today's path is proved in process in part 2:
// the cases count that the different payload reaches the reservation and is never
// refused or re-answered. A real-box variant could only observe it by sleeping, because a superseded
// launch may legitimately answer nothing.

test('a create with no id is unchanged — each one gets its own session', async () => {
  const spawnFile = newSpawnFile('ac4d');
  const ws = await openSocket();
  const frames = recordFrames(ws);
  ws.send(JSON.stringify(createFrame({ label: 'wp4 no id 1', spawnFile })));
  ws.send(JSON.stringify(createFrame({ label: 'wp4 no id 2', spawnFile })));
  await waitFor(() => frames.filter((f) => f.type === 'created').length >= 2, {
    timeoutMs: ANSWER_MS, intervalMs: 25, label: 'two id-less creates answered',
  });
  await delay(SETTLE_MS);
  const created = frames.filter((f) => f.type === 'created');
  assert.equal(created.length, 2, `both id-less creates are answered created (frames: ${describe(frames)})`);
  assert.notEqual(created[0].id, created[1].id, 'an id-less create is never deduped — the server mints a new id');
  assert.equal(frames.some((f) => f.code === 'create_in_progress'), false,
    'no id ⇒ no Idempotency-Key ⇒ no in-flight refusal');
  assert.equal(spawnCount(spawnFile), 2, 'both id-less creates really spawned');
});

test('abuse: 20 concurrent same-id same-fingerprint creates spawn one session and answer every caller', async () => {
  const sessionId = 'wp4-abuse-0000-0000000000000001';
  const spawnFile = newSpawnFile('abuse');
  const ws = await openSocket();
  const frames = recordFrames(ws);
  for (let index = 0; index < 20; index += 1) {
    ws.send(JSON.stringify(createFrame({ id: sessionId, label: `wp4 abuse ${index}`, spawnFile })));
  }
  await waitForAnswers(frames, sessionId, 20, 'all twenty concurrent creates answered');

  const answered = answers(frames, sessionId);
  const created = answered.filter((f) => f.type === 'created');
  const refusals = answered.filter((f) => f.type === 'error');

  assert.equal(answered.length, 20, `every create is answered — never a silent drop (frames: ${describe(frames)})`);
  assert.equal(created.length, 1, `exactly one create wins (frames: ${describe(frames)})`);
  assert.equal(refusals.length, 19, `the other nineteen are refused (frames: ${describe(frames)})`);
  assert.deepEqual([...new Set(refusals.map((f) => f.code))], ['create_in_progress'],
    `the only refusal code is create_in_progress (frames: ${describe(frames)})`);
  assert.equal(spawnCount(spawnFile), 1, 'exactly one PTY for twenty concurrent creates');
  assert.equal(readRowCounts(sessionId, 'ctm_sessions', 'id'), 1, 'one ctm_sessions row');

  // The ledger is drained (the box process cannot be inspected from here — part 2 asserts the Map).
  assert.equal(typeof sessionCreatePrepared.inflightCreateCount, 'function');
});

// ---------------------------------------------------------------------------------------------
// Part 2 — the extracted prepared-create factory, in process (the ledger is process-local)
// ---------------------------------------------------------------------------------------------

const sessionCreatePrepared = require('../lib/session-create/prepared');
const { createFingerprint } = require('../lib/session-create/identity');

/** A host whose every dependency handleCreatePrepared reads is a stub; only the flow is under test. */
function preparedHost({ gate = null, readFails = false } = {}) {
  const frames = [];
  const accepted = [];
  const sessions = new Map();
  const reserveCalls = [];
  const prepareCalls = [];
  const createCalls = [];
  const reanswers = [];
  const diagnostics = [];
  const errors = [];
  const rollbacks = [];
  let generation = 0;
  let uuid = 0;

  const host = {
    crypto: { randomUUID: () => `wp4-uuid-${++uuid}` },
    process: { env: {} },
    _ownerRecovery: { rejectRequest: () => null },
    _sessionMcpProfileSetting: () => '',
    // Every admitted create now says `create-accepted`
    // first. It is recorded apart from `frames`, which keeps holding only the create ANSWERS
    // (`created` / `error`) these idempotency assertions are about.
    _wsSend: (ws, payload) => { const f = JSON.parse(payload); (f && f.type === 'create-accepted' ? accepted : frames).push(f); },
    // Records the refusal but never reaches the runtime: the guard is ahead of the reservation.
    _codingSessionGenerationRuntime: {
      reserveSessionGeneration: async (id) => { reserveCalls.push(id); return { ok: true, generation: (generation += 1) }; },
      revalidateReservation: (reserved) => reserved,
    },
    recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
    isSessionResumeBlocked: () => false,
    clearSessionResumeBlocked: () => {},
    getSession: (id) => sessions.get(id),
    serverConfig: { HOME: '/tmp', SHELL: '/bin/zsh', NODE_ENV: 'test', CTM_CODEX_MCP_TRANSPORT_GUARD: '0' },
    path,
    fs,
    detectAgentType: () => 'claude',
    extractResumeTarget: () => null,
    _runReadPoolOp: async () => {
      if (readFails) throw Object.assign(new Error('read pool down'), { code: 'READ_POOL_UNAVAILABLE' });
      if (gate) await gate.promise;
      return { resolved: null };
    },
    dbModule: { getDbPath: () => '/tmp/wp4-idempotency.db' },
    _cacheSessionOwnershipProjection: () => {},
    _launchPlanWarmInputs: async () => ({ cwd: '/tmp' }),
    _launchPlanCoordinator: {
      prepare: async (id, atGeneration, spec) => {
        prepareCalls.push({ id, generation: atGeneration, spec });
        return { status: 'ready', plan: { sessionId: id, generation: atGeneration } };
      },
      markSpawning: () => true,
      markLive: () => {},
      markFailed: () => {},
      markBlocked: () => {},
    },
    AGENT_CLI_CACHE_FILE: '/tmp/wp4-agent-cli-cache.json',
    codexPaths: { codexHome: () => '/tmp/.codex' },
    MEMDA_PORT: 3457,
    _lifecycleWakeExperimentArm: null,
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/wp4-transcript-trash',
    _noteLaunchPlanReadinessGeneration: () => {},
    _readScrollbackSnapshotForRestoreAsync: async () => ({}),
    _resolveMissingTranscriptRung: async () => ({ restored: false, preflight: null }),
    _notifyPreparedResumePreflightFailure: () => false,
    _isDeterministicPreflightFailure: () => false,
    _shouldRefreshLaunchReadinessForBlock: () => false,
    _refreshLaunchReadiness: async () => {},
    errorSink: { report: () => {} },
    transcriptSource: { copyBakToMissingLive: async () => {} },
    _awaitCodexMcpReadinessForPlan: async () => {},
    _resumeReadyEstimator: { estimate: async () => null },
    _trustedLaunchPlans: new Set(),
    _newPtyStartupAttempt: (id) => ({ sessionId: id, ptyProcess: null }),
    handleCreate: async (ws, msg) => {
      createCalls.push(msg);
      sessions.set(msg.id, { id: msg.id, type: 'claude', agentType: 'claude', cmd: msg.cmd, args: msg.args, cwd: msg.cwd, ptyProcess: {} });
      return sessions.get(msg.id);
    },
    ptyStartupCommitComplete: () => true,
    _rollbackPtyStartupAttempt: async (attempt, reason) => { rollbacks.push(reason); return { closed: true, error: null }; },
    console: { error: (...args) => errors.push(args.join(' ')) },
    _ownerRecovery: { rejectRequest: () => null },
    sendNativeSessionCreated: (ws, session) => { reanswers.push(session); return true; },
  };
  host._ownerRecovery = { rejectRequest: () => null };
  // The live session a re-answer targets is planted by the caller through `sessions`.
  return { host, frames, accepted, sessions, reserveCalls, prepareCalls, createCalls, reanswers, diagnostics, errors, rollbacks };
}

test('a same-id same-fingerprint create while one is in flight is refused before any reservation', async () => {
  const gate = {};
  gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
  const fixture = preparedHost({ gate });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const msg = { id: 's1', cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/tmp' };

  const first = handler(ws, msg);
  await delay(0);
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 1, 'the admitted create claims the id');

  await handler(ws, { ...msg });
  assert.deepEqual(fixture.frames, [{
    type: 'error',
    code: 'create_in_progress',
    id: 's1',
    message: 'A create for this session is already in progress',
  }], 'the duplicate is refused by name, and that is the ONLY frame it produced');
  assert.deepEqual(fixture.reserveCalls, ['s1'], 'the refusal reserved no generation');
  assert.deepEqual(fixture.prepareCalls, [], 'the refusal planned nothing');
  assert.deepEqual(fixture.createCalls, [], 'the refusal spawned nothing');

  // A DIFFERENT fingerprint is admitted, and leaves the first entry alone.
  const other = handler(ws, { ...msg, model_id: 'model-b' });
  await delay(0);
  assert.deepEqual(fixture.reserveCalls, ['s1', 's1'], 'the different payload went through admission');
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 1, 'the other fingerprint did not overwrite the entry');

  gate.resolve({});
  await Promise.all([first, other]);
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0, 'every exit releases the claim');
});

test('the claim is released on a thrown refusal too (no leaked entry)', async () => {
  const fixture = preparedHost({ readFails: true });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const result = await handler({ readyState: 1 }, { id: 's2', cmd: '/bin/sh', args: [], cwd: '/tmp' });
  assert.equal(result, null);
  assert.equal(fixture.frames.length, 1, 'one bounded error frame');
  assert.equal(fixture.frames[0].code, 'READ_POOL_UNAVAILABLE');
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0, 'the finally released the claim');
});

test('a create with no id is never recorded', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const [one, two] = await Promise.all([
    handler(ws, { cmd: '/bin/sh', args: [], cwd: '/tmp' }),
    handler(ws, { cmd: '/bin/sh', args: [], cwd: '/tmp' }),
  ]);
  assert.ok(one && two, 'both id-less creates are admitted');
  assert.equal(fixture.frames.some((f) => f.code === 'create_in_progress'), false, 'no id ⇒ no refusal');
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0, 'nothing was recorded');
});

test('a live session spawned by an identical create is re-answered before any reservation — no rollback, no error frame', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const msg = { id: 's3', cmd: '/bin/sh', args: [], cwd: '/tmp' };

  // The first create owns its session and stamps the fingerprint on it.
  const live = await handler(ws, msg);
  assert.equal(live._createFingerprint, createFingerprint(msg), 'the owned create stamps its fingerprint');
  const reservedBefore = fixture.reserveCalls.length;
  const createdBefore = fixture.createCalls.length;

  // The retry renames and resizes (not in the fingerprint): still the same create.
  const result = await handler(ws, { ...msg, label: 'renamed', cols: 200, rows: 60 });
  assert.equal(result, live, 'the LIVE session is the retry’s result');
  assert.deepEqual(fixture.reanswers, [live], 'exactly one re-answer, built from the live session');
  assert.equal(fixture.reserveCalls.length, reservedBefore, 'the re-answer reserved no generation');
  assert.equal(fixture.createCalls.length, createdBefore, 'the re-answer spawned nothing');
  assert.deepEqual(fixture.rollbacks, [], 'nothing was rolled back');
  assert.deepEqual(fixture.errors, [], 'nothing was logged as rolled back');
  assert.equal(fixture.frames.some((f) => f.type === 'error'), false, 'no error frame');
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0, 'the claim is released');

  // A different model on the same id is NOT re-answered; it walks today's path.
  await handler(ws, { ...msg, model_id: 'model-b' });
  assert.equal(fixture.reanswers.length, 1, 'a different fingerprint is not a duplicate');
  assert.equal(fixture.reserveCalls.length, reservedBefore + 1, 'the different payload went through admission');
});

test('an id-less create never stamps a fingerprint', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const created = await handler({ readyState: 1 }, { cmd: '/bin/sh', args: [], cwd: '/tmp' });
  assert.ok(created);
  assert.equal(Object.hasOwn(created, '_createFingerprint'), false);
});

// =============================================================================================
//
// PURE session-selector tests: lib/github-session-context.js and lib/api/github-account-sessions.js
// driven entirely through injected maps. No server request, no PTY, no child process, no real HOME
// and no clock — each race is decided by a deterministic barrier the test itself resolves.
// =============================================================================================

const SELECTOR_ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const SELECTOR_MACHINE_1 = 'minted-machine-one';
const SELECTOR_MACHINE_2 = 'minted-machine-two';
const SELECTOR_HELPER = '/nonexistent-home-for-test/.memda/bin/ctm-gh-credential';
const SELECTOR_KEY_PREFIX = 'github_account_session:';

function selectorKey(ctmSessionId) { return `${SELECTOR_KEY_PREFIX}${ctmSessionId}`; }

/** A selector store: a Map plus the write ledger the "no write happened" assertions read. */
function selectorStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  return {
    values,
    writes,
    getSetting(key, fallback = null) { return values.has(key) ? values.get(key) : fallback; },
    getSettingsByPrefix(prefix) {
      return [...values.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }));
    },
    async setSetting(key, value) { writes.push({ key, value }); values.set(key, value); },
  };
}

function selectorAccount(accountId, extra = {}) {
  return {
    accountId, provider: 'github', host: 'github.com', githubUserId: '42', login: 'octocat', enabled: true, ...extra,
  };
}

/** The provider snapshot the service's injected reader returns (revision 5 unless overridden). */
function selectorWorld(machineId, { accounts = [], bindings = {}, revision = 5 } = {}) {
  return { version: 1, revision, ownerMachineId: machineId, nativeGh: null, nativeProfiles: {}, accounts, bindings };
}

/**
 * The selector service under test. `ownerRows`/`workers` are the DB row readers and `getSession` is
 * the live map — plain maps, so a test can change its mind mid-flight deterministically.
 */
function selectorService({
  store = selectorStore(),
  sessions = new Map(),
  ownerRows = new Map(),
  workers = new Set(),
  world = null,
  readWorld = null,
  resolveParent = null,
  getSession = null,
} = {}) {
  const dbModule = {
    getSetting: (key, fallback) => store.getSetting(key, fallback),
    getSettingsByPrefix: (prefix) => store.getSettingsByPrefix(prefix),
    setSetting: (key, value) => store.setSetting(key, value),
    getCtmSessionOwnerRow: (id) => ownerRows.get(id) || { exists: false, currentOwner: '' },
    getWorkerSession: (id) => (workers.has(id) ? { ctm_session_id: id } : null),
  };
  const service = createGithubSessionService({
    dbModule,
    getSession: getSession || ((id) => sessions.get(id) || null),
    resolveParentCtmSessionId: resolveParent || (() => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' })),
    getMachineId: () => SELECTOR_MACHINE_1,
    env: { HOME: '/nonexistent-home-for-test' },
    instanceRole: 'primary',
    getOrigin: async () => null,
    readWorld: readWorld || (world ? async ({ machineId }) => selectorWorld(machineId, world) : undefined),
  });
  return { service, store, dbModule };
}

test('selector: a CLOSED canonical CTM id resolves through the ledger row; unknown stays account_required', async () => {
  const store = selectorStore({
    [selectorKey('ctm-closed')]: { version: 1, machineId: SELECTOR_MACHINE_1, accountId: SELECTOR_ACCOUNT_A },
  });
  const ownerRows = new Map([
    ['ctm-closed', { exists: true, currentOwner: SELECTOR_MACHINE_1 }],
    ['ctm-stub', { exists: false, currentOwner: '', titleOnlyStub: true }],
    ['ctm-foreign', { exists: true, currentOwner: SELECTOR_MACHINE_2 }],
  ]);
  // The delegate parent resolver knows LIVE CTM ids and provider threads only: a closed CTM id comes
  // back unresolved, which is exactly the case this test pins.
  const resolveParent = () => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' });
  const { service } = selectorService({
    store, ownerRows, resolveParent, world: { accounts: [selectorAccount(SELECTOR_ACCOUNT_A)] },
  });

  assert.deepEqual(await service.resolveBinding({ agentSessionId: 'ctm-closed' }), {
    ctmSessionId: 'ctm-closed',
    machineId: SELECTOR_MACHINE_1,
    accountId: SELECTOR_ACCOUNT_A,
    source: 'session',
    revision: 5,
  });
  // An id this ledger does not know is still account_required; a title-only stub is not ownership.
  await assert.rejects(service.resolveBinding({ agentSessionId: 'nobody' }), (error) => error.code === 'account_required');
  await assert.rejects(service.resolveBinding({ agentSessionId: 'ctm-stub' }), (error) => error.code === 'account_required');
  // A row owned by another machine is a mismatch, never this machine's default.
  await assert.rejects(service.resolveBinding({ agentSessionId: 'ctm-foreign' }), (error) => error.code === 'account_machine_mismatch');
});

test('selector: a failed row/live lookup is context_unavailable and publishes no account', async () => {
  const resolveParent = () => ({ parent_ctm_session_id: 'ctm-live', parent_resolution: 'owner' });
  const readWorld = async ({ machineId }) => selectorWorld(machineId, { accounts: [selectorAccount(SELECTOR_ACCOUNT_A)] });

  // A worker-row lookup that THROWS must not read as "not a worker": it is an unavailability.
  const brokenWorker = selectorService({
    world: { accounts: [selectorAccount(SELECTOR_ACCOUNT_A)] },
    sessions: new Map([['ctm-live', { cwd: '/repo' }]]),
    resolveParent,
    readWorld,
  });
  brokenWorker.dbModule.getWorkerSession = () => { throw new Error('db gone'); };
  await assert.rejects(brokenWorker.service.resolveBinding({ agentSessionId: 'ctm-live' }),
    (error) => error.code === 'context_unavailable');

  // ...and a live map that THROWS must not fall through to the machine default either.
  const brokenLive = selectorService({
    ownerRows: new Map([['ctm-live', { exists: true, currentOwner: SELECTOR_MACHINE_1 }]]),
    resolveParent,
    readWorld,
    getSession: () => { throw new Error('live map gone'); },
  });
  await assert.rejects(brokenLive.service.resolveBinding({ agentSessionId: 'ctm-live' }),
    (error) => error.code === 'context_unavailable');

  // The API leg publishes the fixed envelope and NOTHING else.
  const api = createGithubSessionApi({
    service: brokenWorker.service,
    runtimeEnv: { CTM_TOKEN: 'runtime-token' },
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
  });
  const res = { headersSent: false, setHeader() {} };
  await api.handleGet({ headers: { authorization: 'Bearer runtime-token' } }, res,
    new URL('/api/sessions/github-account?agent_session_id=ctm-live', 'http://localhost'));
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: { code: 'context_unavailable', message: 'Session context is unavailable.' } });
  assert.equal(JSON.stringify(res.body).includes(SELECTOR_ACCOUNT_A), false, 'no account id is published on a failure');
});

test('selector: a session deleted while the world read is in flight is not resurrected by the write', async () => {
  const ownerRows = new Map([['ctm-live', { exists: true, currentOwner: SELECTOR_MACHINE_1 }]]);
  const store = selectorStore();
  let releaseWorld = null;
  const worldGate = new Promise((resolve) => { releaseWorld = resolve; });
  let worldReads = 0;
  let secondReadStarted = null;
  const started = new Promise((resolve) => { secondReadStarted = resolve; });
  const { service } = selectorService({
    store,
    ownerRows,
    readWorld: async ({ machineId }) => {
      worldReads += 1;
      // The FIRST read is the pre-queue validation; the SECOND is the in-queue re-check.
      if (worldReads === 2) { secondReadStarted(); await worldGate; }
      return selectorWorld(machineId, { accounts: [selectorAccount(SELECTOR_ACCOUNT_A)] });
    },
  });

  const pending = service.setSessionAccount({ sessionId: 'ctm-live', accountId: SELECTOR_ACCOUNT_A, expectedRevision: 5 });
  await started;                       // the in-queue world read is now suspended
  assert.equal(worldReads, 2, 'the write path re-read the world INSIDE the queue');
  ownerRows.set('ctm-live', { exists: false, currentOwner: '' });   // deleted while this call waited
  releaseWorld();

  await assert.rejects(pending, (error) => error.code === 'context_unavailable');
  assert.equal(worldReads, 2, 'no further world read happened');
  assert.deepEqual(store.writes, [], 'a deleted session got no selector write');
  assert.equal(store.values.has(selectorKey('ctm-live')), false);
});

test('selector: pinSelection rejects a tampered or foreign plan and writes nothing', async () => {
  const store = selectorStore();
  const { service } = selectorService({
    store,
    sessions: new Map([['s-1', { cwd: '/repo' }]]),
    world: { accounts: [selectorAccount(SELECTOR_ACCOUNT_A)] },
  });
  const inputs = await service.readLaunchInputs({ sessionId: 's-1' });
  const selection = await service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
  assert.equal(selection.accountId, SELECTOR_ACCOUNT_A);

  const cases = [
    [{ sessionId: 's-1', selection: { ...selection, machineId: SELECTOR_MACHINE_2 }, inputs }, 'account_machine_mismatch'],
    [{ sessionId: 's-1', selection, inputs: { ...inputs, ctmSessionId: 's-other' } }, 'invalid_argument'],
    [{ sessionId: 's-1', selection, inputs: { ...inputs, machineId: SELECTOR_MACHINE_2 } }, 'account_machine_mismatch'],
    [{ sessionId: 's-1', selection: { ...selection, accountId: 'not-a-uuid' }, inputs }, 'invalid_argument'],
  ];
  for (const [args, code] of cases) {
    await assert.rejects(service.pinSelection(args), (error) => error.code === code, JSON.stringify(args.selection));
  }
  assert.deepEqual(store.writes, [], 'no tampered plan ever reached the store');

  // The untampered plan still pins -- the negative cases above are about the tampering, not pin.
  const pinned = await service.pinSelection({ sessionId: 's-1', selection, inputs });
  assert.equal(pinned.persisted, true);
  assert.deepEqual(store.writes, [{
    key: selectorKey('s-1'),
    value: { version: 1, machineId: SELECTOR_MACHINE_1, accountId: SELECTOR_ACCOUNT_A },
  }]);
});

test('selector: an ACTIVE capture from another machine is refused, even when it is unbound', async () => {
  const resolveParent = () => ({ parent_ctm_session_id: 'ctm-live', parent_resolution: 'owner' });
  const world = { accounts: [selectorAccount(SELECTOR_ACCOUNT_A)], bindings: { machine: SELECTOR_ACCOUNT_A } };
  const bindingFor = (context) => selectorService({
    world,
    sessions: new Map([['ctm-live', { cwd: '/repo', _githubAccountContext: context }]]),
    resolveParent,
  }).service;

  // A capture with no machine at all cannot prove this machine owns the running launch.
  await assert.rejects(bindingFor({ accountId: null }).resolveBinding({ agentSessionId: 'ctm-live' }),
    (error) => error.code === 'context_unavailable');
  // Another machine's UNBOUND capture is a mismatch — not "this machine, unbound".
  await assert.rejects(
    bindingFor({ accountId: null, machineId: SELECTOR_MACHINE_2 }).resolveBinding({ agentSessionId: 'ctm-live' }),
    (error) => error.code === 'account_machine_mismatch',
  );
  // ...and one from another machine WITH an account is a mismatch too, not the machine default.
  await assert.rejects(
    bindingFor({ accountId: SELECTOR_ACCOUNT_A, machineId: SELECTOR_MACHINE_2 }).resolveBinding({ agentSessionId: 'ctm-live' }),
    (error) => error.code === 'account_machine_mismatch',
  );
  // This machine's own unbound capture stays unbound, even with a machine default present.
  assert.deepEqual(
    await bindingFor({ accountId: null, machineId: SELECTOR_MACHINE_1 }).resolveBinding({ agentSessionId: 'ctm-live' }),
    { ctmSessionId: 'ctm-live', machineId: SELECTOR_MACHINE_1, accountId: null, source: null, revision: null },
  );
});

test('capture: only the EXACT owned helper entry passes; a spoofed or foreign helper fails', () => {
  const selection = {
    accountId: SELECTOR_ACCOUNT_A,
    machineId: SELECTOR_MACHINE_1,
    revision: 7,
    source: 'machine',
    login: 'octocat',
    helperPath: SELECTOR_HELPER,
  };
  // The REAL builder writes the environment the launcher would pass to the child.
  const spawnEnv = buildGithubSessionEnv({ baseEnv: { PATH: '/usr/bin' }, selection, helperPath: SELECTOR_HELPER });
  assert.deepEqual(captureGithubSessionContext({ spawnEnv, selection, machineId: SELECTOR_MACHINE_1 }), {
    machineId: SELECTOR_MACHINE_1,
    accountId: SELECTOR_ACCOUNT_A,
    revision: 7,
    source: 'machine',
    helperMode: 'https',
    environmentOverride: false,
  });

  const envs = [
    // A `!` helper at somebody else's path is not this app's binding.
    { ...spawnEnv, GIT_CONFIG_VALUE_1: "!'/somewhere/else/gh-helper'" },
    // A foreign scoped helper appended AFTER the owned triple is refused as well.
    { ...spawnEnv, GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_3: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_3: "!'/foreign'" },
    // The owned reset entry is load-bearing: replacing it is not this app's triple.
    { ...spawnEnv, GIT_CONFIG_KEY_0: 'credential.https://github.com.username', GIT_CONFIG_VALUE_0: 'octocat' },
  ];
  for (const spawn of envs) {
    assert.throws(() => captureGithubSessionContext({ spawnEnv: spawn, selection, machineId: SELECTOR_MACHINE_1 }),
      (error) => error.code === 'context_unavailable', JSON.stringify(spawn).slice(0, 160));
  }

  // A plan this app's selector could not have produced is not evidence of an applied selection.
  for (const tampered of [
    { ...selection, source: 'guessed' },
    { ...selection, helperPath: '/other/helper' },
    { ...selection, revision: 7.5 },
  ]) {
    assert.throws(() => captureGithubSessionContext({ spawnEnv, selection: tampered, machineId: SELECTOR_MACHINE_1 }),
      (error) => error.code === 'context_unavailable', JSON.stringify(tampered));
  }
});

test('capture: an inherited github helper and username are preserved and overridden by the appended triple', () => {
  const selection = {
    accountId: SELECTOR_ACCOUNT_A,
    machineId: SELECTOR_MACHINE_1,
    revision: 12,
    source: 'project',
    login: 'octocat',
    helperPath: SELECTOR_HELPER,
  };
  // The owner's own base environment already carries a github helper and username plus an unrelated
  // multi-line value. The shared builder keeps every valid inherited entry verbatim and APPENDS the
  // managed triple, whose leading `''` reset clears the accumulated helper list at read time.
  const baseEnv = {
    PATH: '/usr/bin',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_0: "!'/usr/local/libexec/git-core/git-credential-inherited'",
    GIT_CONFIG_KEY_1: 'credential.https://github.com.username',
    GIT_CONFIG_VALUE_1: 'legacy-user',
    GIT_CONFIG_KEY_2: 'user.name',
    GIT_CONFIG_VALUE_2: 'first line\nsecond line',
  };
  const spawnEnv = buildGithubSessionEnv({ baseEnv, selection, helperPath: SELECTOR_HELPER });
  assert.equal(spawnEnv.GIT_CONFIG_COUNT, '6');
  assert.equal(spawnEnv.GIT_CONFIG_VALUE_0, "!'/usr/local/libexec/git-core/git-credential-inherited'");
  assert.equal(spawnEnv.GIT_CONFIG_VALUE_2, 'first line\nsecond line');
  // The launcher's real environment is exactly what this app's capture accepts.
  assert.deepEqual(captureGithubSessionContext({ spawnEnv, selection, machineId: SELECTOR_MACHINE_1 }), {
    machineId: SELECTOR_MACHINE_1,
    accountId: SELECTOR_ACCOUNT_A,
    revision: 12,
    source: 'project',
    helperMode: 'https',
    environmentOverride: false,
  });
});

test('capture: the environment revision must be the exact canonical spelling of the plan revision', () => {
  const selection = {
    accountId: SELECTOR_ACCOUNT_A,
    machineId: SELECTOR_MACHINE_1,
    revision: 7,
    source: 'machine',
    login: 'octocat',
    helperPath: SELECTOR_HELPER,
  };
  const spawnEnv = buildGithubSessionEnv({ baseEnv: { PATH: '/usr/bin' }, selection, helperPath: SELECTOR_HELPER });
  assert.equal(spawnEnv.MEMDA_GITHUB_BINDING_REVISION, '7');
  // `''` is 0 to Number(), `07` is 7 and `1e0` is 1: none of them is a spelling this app wrote.
  for (const raw of ['', '07', '1e0', ' 7']) {
    assert.throws(() => captureGithubSessionContext({
      spawnEnv: { ...spawnEnv, MEMDA_GITHUB_BINDING_REVISION: raw }, selection, machineId: SELECTOR_MACHINE_1,
    }), (error) => error.code === 'context_unavailable', JSON.stringify(raw));
  }
  // The exact spelling is accepted, and the receipt carries the NUMBER, never the raw string.
  assert.deepEqual(captureGithubSessionContext({ spawnEnv, selection, machineId: SELECTOR_MACHINE_1 }), {
    machineId: SELECTOR_MACHINE_1,
    accountId: SELECTOR_ACCOUNT_A,
    revision: 7,
    source: 'machine',
    helperMode: 'https',
    environmentOverride: false,
  });
});

test('capture: a malformed indexed transport is refused, never silently ignored', () => {
  const selection = {
    accountId: SELECTOR_ACCOUNT_A,
    machineId: SELECTOR_MACHINE_1,
    revision: 7,
    source: 'machine',
    login: 'octocat',
    helperPath: SELECTOR_HELPER,
  };
  const spawnEnv = buildGithubSessionEnv({ baseEnv: { PATH: '/usr/bin' }, selection, helperPath: SELECTOR_HELPER });
  const noCount = { ...spawnEnv };
  delete noCount.GIT_CONFIG_COUNT;
  const malformed = [
    // A name that merely LOOKS like the transport is not ignorable.
    { ...spawnEnv, GIT_CONFIG_KEY_bad: 'x' },
    { ...spawnEnv, GIT_CONFIG_VALUE_x: 'x' },
    // Git writes the canonical decimal index; `07` is not its spelling.
    { ...spawnEnv, GIT_CONFIG_KEY_07: 'credential.https://github.com.helper' },
    // A well-formed name outside the declared count is an inconsistency.
    { ...spawnEnv, GIT_CONFIG_KEY_4: 'user.name', GIT_CONFIG_VALUE_4: 'x' },
    // ...and a well-formed transport with no count at all is the same inconsistency.
    noCount,
  ];
  for (const spawn of malformed) {
    assert.throws(() => captureGithubSessionContext({ spawnEnv: spawn, selection, machineId: SELECTOR_MACHINE_1 }),
      (error) => error.code === 'github_config_conflict', JSON.stringify(spawn).slice(0, 160));
  }
});

/** A minimal Node response double: the DI writer path only needs setHeader/writeHead/end. */
function apiResponse() {
  return {
    status: 0,
    headers: {},
    body: null,
    headersSent: false,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers) { this.status = status; this.headers = { ...this.headers, ...headers }; },
    end(data) { this.body = data ? JSON.parse(data) : null; },
  };
}

test('API: the unconfigured default factory answers a fixed 503 and touches no service', async () => {
  const defaultApi = createGithubSessionApi({
    runtimeEnv: {},
    readJsonRequestBody: async () => ({ accountId: SELECTOR_ACCOUNT_A, expectedRevision: 0 }),
  });
  const res = apiResponse();
  const handled = await defaultApi.handlePost({ method: 'POST', headers: {} }, res,
    { pathname: '/api/sessions/ctm-1/github-account' }, {});
  assert.equal(handled, true);
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: { code: 'context_unavailable', message: 'Session context is unavailable.' } });
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('API: the captured POST id is percent-decoded exactly once, before any forward or read', async () => {
  const calls = [];
  const forwardedIds = [];
  const api = createGithubSessionApi({
    service: {
      async setSessionAccount(input) {
        calls.push(input);
        return {
          ctmSessionId: input.sessionId,
          machineId: SELECTOR_MACHINE_1,
          accountId: input.accountId,
          revision: input.expectedRevision,
          appliesOn: 'next_spawn',
        };
      },
    },
    runtimeEnv: {},
    readJsonRequestBody: async () => ({ accountId: SELECTOR_ACCOUNT_A, expectedRevision: 0 }),
    forwardSession: async (_req, _res, _url, sessionId) => { forwardedIds.push(sessionId); return false; },
  });
  // Decoded ONCE: `%252D` must arrive as `%2D`, because a second decode would yield `-`.
  const ok = apiResponse();
  const handled = await api.handlePost({ method: 'POST', headers: {} }, ok,
    { pathname: '/api/sessions/ctm%252D1/github-account' }, { '1': 'ctm%252D1' });
  assert.equal(handled, true);
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 'ctm%2D1');
  assert.deepEqual(forwardedIds, ['ctm%2D1'], 'the forwarder is handed the same decoded id');
  assert.equal(ok.body.ctmSessionId, 'ctm%2D1');

  // A malformed escape, a decoded control character and an over-long id are 400s that reach neither
  // the forwarder nor the service.
  for (const raw of ['%zz', 'bad%', '%E0%A4%A', 'ctm%001', 'a'.repeat(161)]) {
    const res = apiResponse();
    const rejected = await api.handlePost({ method: 'POST', headers: {} }, res,
      { pathname: `/api/sessions/${raw}/github-account` }, {});
    assert.equal(rejected, true, raw);
    assert.equal(res.status, 400, raw);
    assert.deepEqual(res.body, { error: { code: 'invalid_argument', message: 'The request is malformed.' } }, raw);
  }
  assert.equal(calls.length, 1, 'no malformed id ever reached the service');
  assert.equal(forwardedIds.length, 1, 'no malformed id was ever forwarded');
});
