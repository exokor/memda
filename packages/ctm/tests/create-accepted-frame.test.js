'use strict';

// The create-accepted frame:
// THE BOX SAYS `create-accepted` ONCE, THE MOMENT ADMISSION IS OVER AND BEFORE ANY SLOW PHASE.
//
// Why this is its own claim: the hub's phase-A wait is 15 s from dial, and today the box's only answer
// is the final `created` — so a loaded box turns into a lost tab
// ("Machine error / timeout") while the box finishes anyway. The acceptance is what the hub's first
// wait ends on, so it must be sent AFTER admission (a duplicate already has its own answer) and BEFORE
// the reservation / planning / spawn / `created` waits, exactly once, carrying the machine's own load.
//
// The harness is the extracted factory driven with a stub host — the same stub shape
// tests/create-phase-line.test.js and tests/session-create-idempotency.test.js use — with
// three additions this file needs: every frame's arrival time, the readyState each send happened under,
// and a manually released reservation (a held-open promise, i.e. injected timing, never a real sleep).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const sessionCreatePrepared = require('../lib/session-create/prepared');

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * A host whose every dependency handleCreatePrepared reads is a stub; only the flow is under test.
 * `gate` holds the first read so a second create can be observed in flight, `reservationGate` holds
 * the generation reservation open (the create-accepted must already have been sent by then), and
 * `createDelayMs` makes the stubbed `handleCreate` resolve slowly.
 */
function preparedHost({ gate = null, reservationGate = null, createDelayMs = 0 } = {}) {
  const frames = [];
  const frameTimes = [];
  const sentReadyStates = [];
  const reservationResolvedAt = [];
  const sessions = new Map();
  const createCalls = [];
  const reanswers = [];
  let generation = 0;
  let uuid = 0;

  const host = {
    crypto: { randomUUID: () => `wp2-uuid-${++uuid}` },
    process: { env: {} },
    _ownerRecovery: { rejectRequest: () => null },
    _sessionMcpProfileSetting: () => '',
    // Records EVERY send, gate and all: a frame pushed with a non-open socket is a bug this file must
    // be able to see, so the stub never applies the readyState gate itself.
    _wsSend: (ws, payload) => {
      frames.push(JSON.parse(payload));
      frameTimes.push(performance.now());
      sentReadyStates.push(ws?.readyState);
    },
    _codingSessionGenerationRuntime: {
      reserveSessionGeneration: async (id) => {
        void id;
        if (reservationGate) await reservationGate.promise;
        reservationResolvedAt.push(performance.now());
        return { ok: true, generation: (generation += 1) };
      },
      revalidateReservation: (reserved) => reserved,
    },
    recordSessionDiagnostic: () => {},
    isSessionResumeBlocked: () => false,
    clearSessionResumeBlocked: () => {},
    getSession: (id) => sessions.get(id),
    serverConfig: { HOME: '/tmp', SHELL: '/bin/zsh', NODE_ENV: 'test', CTM_CODEX_MCP_TRANSPORT_GUARD: '0' },
    path,
    fs,
    detectAgentType: () => 'claude',
    extractResumeTarget: () => null,
    _runReadPoolOp: async () => {
      if (gate) await gate.promise;
      return { resolved: null };
    },
    dbModule: { getDbPath: () => '/tmp/wp2-create-accepted.db' },
    _cacheSessionOwnershipProjection: () => {},
    _launchPlanWarmInputs: async () => ({ cwd: '/tmp' }),
    _launchPlanCoordinator: {
      prepare: async (id, atGeneration) => ({ status: 'ready', plan: { sessionId: id, generation: atGeneration } }),
      markSpawning: () => true,
      markLive: () => {},
      markFailed: () => {},
      markBlocked: () => {},
    },
    AGENT_CLI_CACHE_FILE: '/tmp/wp2-agent-cli-cache.json',
    codexPaths: { codexHome: () => '/tmp/.codex' },
    MEMDA_PORT: 3457,
    _lifecycleWakeExperimentArm: null,
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/wp2-transcript-trash',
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
    // Stands in for the real `handleCreate` (provider prepare + PTY spawn + the `created` send), which
    // is the LAST and slowest thing a create does — its frame is what `create-accepted` must precede.
    handleCreate: async (ws, preparedMsg) => {
      createCalls.push(preparedMsg);
      if (createDelayMs) await delay(createDelayMs);
      sessions.set(preparedMsg.id, {
        id: preparedMsg.id, type: 'claude', agentType: 'claude',
        cmd: preparedMsg.cmd, args: preparedMsg.args, cwd: preparedMsg.cwd, ptyProcess: {},
      });
      // The real `created` send sits behind its own readyState gate in the spawn tail; the stub keeps
      // that shape, so the only send this file can catch unguarded is the one under test.
      if (ws && ws.readyState === 1) host._wsSend(ws, JSON.stringify({ type: 'created', id: preparedMsg.id }));
      return sessions.get(preparedMsg.id);
    },
    ptyStartupCommitComplete: () => true,
    _rollbackPtyStartupAttempt: async () => ({ closed: true, error: null }),
    console: { log: () => {}, error: () => {} },
    sendNativeSessionCreated: (ws, session) => { reanswers.push(session); return true; },
  };
  return { host, frames, frameTimes, sentReadyStates, reservationResolvedAt, sessions, createCalls, reanswers };
}

const baseMsg = (id, extra = {}) => ({ id, cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/tmp', ...extra });

/** The one acceptance frame of a run, or undefined. */
const acceptedOf = (frames) => frames.find((f) => f?.type === 'create-accepted');

test('a fresh create sends EXACTLY ONE create-accepted, before any other frame, with the request id and numeric load1/cores/at', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const created = await handler(ws, baseMsg('wp2-fresh'));

  assert.ok(created, 'the create still succeeds — the acceptance changed nothing downstream');

  const accepts = fixture.frames.filter((f) => f?.type === 'create-accepted');
  assert.equal(accepts.length, 1, `exactly one create-accepted: ${JSON.stringify(fixture.frames)}`);
  assert.equal(fixture.frames[0].type, 'create-accepted',
    `the acceptance is the FIRST frame of this create: ${JSON.stringify(fixture.frames)}`);
  assert.equal(fixture.frames.at(-1).type, 'created', 'the create still ends with its `created` frame');

  const accepted = accepts[0];
  assert.equal(accepted.id, 'wp2-fresh', "the frame names the request's id");
  assert.equal(typeof accepted.load1, 'number', 'load1 is numeric');
  assert.equal(accepted.load1, Math.round(os.loadavg()[0] * 10) / 10, "load1 is the box's own 1-minute load, rounded to 0.1");
  assert.equal(typeof accepted.cores, 'number', 'cores is numeric');
  assert.equal(accepted.cores, os.cpus().length, "cores is the box's own core count");
  assert.equal(typeof accepted.at, 'number', 'at is numeric');
  assert.ok(Number.isFinite(accepted.at) && accepted.at > 0, 'at is a real timestamp');
  assert.deepEqual(Object.keys(accepted).sort(), ['at', 'cores', 'id', 'load1', 'type'],
    'the frame carries exactly the documented fields — nothing else');
  assert.deepEqual(fixture.sentReadyStates, [1, 1], 'both frames were sent to an OPEN socket');
});

test('the acceptance precedes every later phase of the same create (toast, created)', async () => {
  // `createCwd` makes the orchestration send a `toast` frame mid-flight (after the acceptance), so the
  // ordering claim is proved against a real second frame rather than against a single-frame run.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-accepted-order-'));
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  await handler({ readyState: 1 }, baseMsg('wp2-order', { createCwd: true, cwd: dir }));

  const types = fixture.frames.map((f) => f.type);
  assert.equal(types[0], 'create-accepted', `accepted first: ${JSON.stringify(types)}`);
  assert.deepEqual(types.slice(1), ['toast', 'created'], `every later frame follows the acceptance: ${JSON.stringify(types)}`);
});

test('a live-duplicate create sends no create-accepted (it re-answers `created` instead)', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const msg = baseMsg('wp2-live-dup');
  const live = await handler(ws, msg);
  assert.equal(acceptedOf(fixture.frames)?.id, 'wp2-live-dup', 'the FIRST create is accepted');

  fixture.frames.length = 0;
  const again = await handler(ws, { ...msg, label: 'renamed', cols: 200 });

  assert.equal(again, live, 'the live session is re-answered');
  assert.deepEqual(fixture.reanswers, [live]);
  assert.equal(acceptedOf(fixture.frames), undefined,
    `the live duplicate is never accepted — it already answers for itself: ${JSON.stringify(fixture.frames)}`);
  assert.deepEqual(fixture.createCalls.length, 1, 'the duplicate spawned nothing');
});

test('an in-flight-duplicate create sends no create-accepted (one create_in_progress refusal only)', async () => {
  const gate = {};
  gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
  const fixture = preparedHost({ gate });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const msg = baseMsg('wp2-inflight');

  const first = handler(ws, msg);
  await delay(0);
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 1, 'the first create claims the id');
  assert.equal(acceptedOf(fixture.frames)?.id, 'wp2-inflight', 'the in-flight create WAS accepted when it was admitted');
  assert.equal(fixture.frames.length, 1, 'and the acceptance is all it has said so far');

  fixture.frames.length = 0;
  await handler(ws, { ...msg });

  assert.equal(acceptedOf(fixture.frames), undefined,
    `the in-flight duplicate is never accepted: ${JSON.stringify(fixture.frames)}`);
  assert.deepEqual(fixture.frames.map((f) => `${f.type}:${f.code}`), ['error:create_in_progress'],
    'the in-flight duplicate produces its one refusal and nothing else');
  assert.equal(fixture.sentReadyStates.every((s) => s === 1), true, 'no send happened on a closed socket');

  gate.resolve({});
  await first;
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0, 'every exit releases the claim');
});

test('an unrecognized mcp_profile is REFUSED and sends no create-accepted', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const result = await handler({ readyState: 1 }, baseMsg('wp2-bad-profile', { mcp_profile: 'not-a-profile' }));

  assert.equal(result, null);
  assert.equal(fixture.frames[0]?.code, 'mcp_profile_invalid', 'the refusal frame is unchanged');
  assert.equal(acceptedOf(fixture.frames), undefined,
    `a refusal is not an acceptance: ${JSON.stringify(fixture.frames)}`);
  assert.equal(fixture.frames.filter((f) => f.code === 'mcp_profile_invalid').length, 1, 'exactly the one refusal frame');
  assert.deepEqual(fixture.createCalls, [], 'a refused create never spawns');
});

test('create-accepted arrives while the generation reservation is still UNRESOLVED (held open, no real sleep)', async () => {
  // The reservation is held by a promise the test releases by hand: the injected-timing form of
  // "reserveSessionGeneration resolves after 5 s". Nothing about the acceptance may depend on it.
  const reservationGate = {};
  reservationGate.promise = new Promise((resolve) => { reservationGate.resolve = resolve; });
  const fixture = preparedHost({ reservationGate });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };

  const started = performance.now();
  const first = handler(ws, baseMsg('wp2-before-reserve'));
  await delay(0);

  const accepted = acceptedOf(fixture.frames);
  assert.ok(accepted, `the acceptance does not wait on the reservation: ${JSON.stringify(fixture.frames)}`);
  assert.equal(accepted.id, 'wp2-before-reserve');
  assert.equal(fixture.frames.length, 1, 'nothing else has been sent yet');
  assert.deepEqual(fixture.reservationResolvedAt, [], 'the reservation has NOT resolved; the acceptance already has been sent');
  assert.ok(fixture.frameTimes[0] < started + 200,
    `the acceptance arrives well inside the 200 ms budget (${Math.round(fixture.frameTimes[0] - started)} ms)`);
  assert.equal(fixture.createCalls.length, 0, 'the spawn is still far away, as on a loaded box');

  reservationGate.resolve();
  const created = await first;
  assert.ok(created, 'the create completes normally once the reservation resolves');
  assert.equal(fixture.reservationResolvedAt.length, 1, 'the reservation did resolve');
  assert.ok(fixture.frameTimes[0] < fixture.reservationResolvedAt[0],
    'the acceptance frame was sent BEFORE the reservation resolved');
  assert.deepEqual(fixture.frames.map((f) => f.type), ['create-accepted', 'created']);
});

test('a socket that is not open is never written to, and the create still runs to completion', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 3 }; // CLOSED
  const created = await handler(ws, baseMsg('wp2-closed-socket'));

  assert.ok(created, 'no acceptance gate changes the create itself');
  assert.deepEqual(fixture.frames, [], 'nothing is written to a socket that is not open');
});
