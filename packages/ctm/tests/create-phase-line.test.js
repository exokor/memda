'use strict';

// The create phase line:
// EXACTLY ONE `[create]` line per create, on EVERY exit of handleCreatePrepared, carrying the eleven
// CREATE_PHASE_KEYS in order. `providerMs` is the awaited `handleCreate` call itself, so a line whose
// last phase is marked is a create whose whole provider prepare + spawn + `created` send completed.
//
// Why "every exit": the line is the only durable record that a create happened. A create whose
// refusal / failure exits (a duplicate, a bad mcp_profile, a plan failure) wrote nothing at all was
// never attributed. A new early `return` placed above the log's
// `finally` would silently reopen that hole, which is what the six exit cases below pin.
//
// The harness is the extracted factory driven with a stub host (the one tests/session-create-idempotency
// .test.js uses), extended with a captured console and three extra failure seams.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const sessionCreatePrepared = require('../lib/session-create/prepared');
const { CREATE_PHASE_KEYS } = require('../lib/session-create/create-phases');
const { createFingerprint } = require('../lib/session-create/identity');

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** `key=value` tokens of one `[create]` line, split on whitespace. */
function tokensOf(line) {
  return line.split(' ');
}

/** The line's fields as a plain object (`[create]` dropped). */
function parseLine(line) {
  const fields = {};
  for (const token of tokensOf(line).slice(1)) {
    const at = token.indexOf('=');
    fields[token.slice(0, at)] = token.slice(at + 1);
  }
  return fields;
}

/**
 * A host whose every dependency handleCreatePrepared reads is a stub; only the flow is under test.
 * `planError` makes the launch-plan prepare throw, `readinessThrows` makes the codex-MCP readiness
 * await throw (an exit that no `sendPreparedError` covers), `gate` holds the first read so a second
 * create can be observed in flight, and `createDelayMs` makes the stubbed `handleCreate` resolve
 * slowly (the provider prepare + spawn + `created` send it stands in for).
 */
function preparedHost({ gate = null, planError = false, readinessThrows = false, createDelayMs = 0 } = {}) {
  const frames = [];
  const lines = [];
  const consoleErrors = [];
  const sessions = new Map();
  const createCalls = [];
  const reanswers = [];
  let generation = 0;
  let uuid = 0;

  const host = {
    crypto: { randomUUID: () => `wp0a-uuid-${++uuid}` },
    process: { env: {} },
    _sessionMcpProfileSetting: () => '',
    _wsSend: (ws, payload) => frames.push(JSON.parse(payload)),
    _codingSessionGenerationRuntime: {
      reserveSessionGeneration: async (id) => { void id; return { ok: true, generation: (generation += 1) }; },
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
    dbModule: { getDbPath: () => '/tmp/wp0a-create-phases.db' },
    _cacheSessionOwnershipProjection: () => {},
    _launchPlanWarmInputs: async () => ({ cwd: '/tmp' }),
    _launchPlanCoordinator: {
      prepare: async (id, atGeneration) => {
        if (planError) throw new Error('plan boom');
        return { status: 'ready', plan: { sessionId: id, generation: atGeneration } };
      },
      markSpawning: () => true,
      markLive: () => {},
      markFailed: () => {},
      markBlocked: () => {},
    },
    AGENT_CLI_CACHE_FILE: '/tmp/wp0a-agent-cli-cache.json',
    codexPaths: { codexHome: () => '/tmp/.codex' },
    MEMDA_PORT: 3457,
    _lifecycleWakeExperimentArm: null,
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/wp0a-transcript-trash',
    _noteLaunchPlanReadinessGeneration: () => {},
    _readScrollbackSnapshotForRestoreAsync: async () => ({}),
    _resolveMissingTranscriptRung: async () => ({ restored: false, preflight: null }),
    _notifyPreparedResumePreflightFailure: () => false,
    _isDeterministicPreflightFailure: () => false,
    _shouldRefreshLaunchReadinessForBlock: () => false,
    _refreshLaunchReadiness: async () => {},
    errorSink: { report: () => {} },
    transcriptSource: { copyBakToMissingLive: async () => {} },
    _awaitCodexMcpReadinessForPlan: async () => { if (readinessThrows) throw new Error('readiness boom'); },
    _resumeReadyEstimator: { estimate: async () => null },
    _trustedLaunchPlans: new Set(),
    _newPtyStartupAttempt: (id) => ({ sessionId: id, ptyProcess: null }),
    handleCreate: async (ws, preparedMsg) => {
      createCalls.push(preparedMsg);
      if (createDelayMs) await delay(createDelayMs);
      sessions.set(preparedMsg.id, {
        id: preparedMsg.id, type: 'claude', agentType: 'claude',
        cmd: preparedMsg.cmd, args: preparedMsg.args, cwd: preparedMsg.cwd, ptyProcess: {},
      });
      return sessions.get(preparedMsg.id);
    },
    ptyStartupCommitComplete: () => true,
    _rollbackPtyStartupAttempt: async () => ({ closed: true, error: null }),
    console: { log: (line) => lines.push(line), error: (...args) => consoleErrors.push(args.join(' ')) },
    sendNativeSessionCreated: (ws, session) => { reanswers.push(session); return true; },
    _ownerRecovery: { rejectRequest: () => null },
  };
  return { host, frames, lines, consoleErrors, sessions, createCalls, reanswers };
}

const baseMsg = (id, extra = {}) => ({ id, cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/tmp', ...extra });

/** Every assertion the shape of ONE line must satisfy, whatever the exit. */
function assertOneCreateLine(lines, { outcome, code }) {
  assert.equal(lines.length, 1, `exactly one [create] line per create, got ${JSON.stringify(lines)}`);
  const line = lines[0];
  assert.ok(line.startsWith('[create] '), `the line is the [create] line: ${line}`);
  assert.equal(line.includes('\n'), false, 'one LINE, never several');

  const tokens = tokensOf(line);
  const keys = CREATE_PHASE_KEYS;
  // prefix, then the eleven phases IN ORDER, then load1/cores: 1 + 6 + 11 + 2 tokens.
  assert.equal(tokens.length, 20, `token count for: ${line}`);
  assert.deepEqual(tokens.slice(1, 7).map((t) => t.slice(0, t.indexOf('='))),
    ['id', 'agent', 'forwardedBy', 'outcome', 'code', 'totalMs']);
  assert.deepEqual(tokens.slice(7, 18).map((t) => t.slice(0, t.indexOf('='))), [...keys],
    'the eleven phases print in CREATE_PHASE_KEYS order');
  assert.deepEqual(tokens.slice(18).map((t) => t.slice(0, t.indexOf('='))), ['load1', 'cores']);

  const fields = parseLine(line);
  for (const key of [...keys, 'totalMs']) {
    assert.match(fields[key], /^-?\d+$/, `${key} is an integer (line: ${line})`);
  }
  assert.match(fields.load1, /^-?\d+(\.\d+)?$/);
  assert.match(fields.cores, /^\d+$/);
  assert.equal(fields.outcome, outcome, `outcome for: ${line}`);
  assert.equal(fields.code, code, `code for: ${line}`);
  return { line, fields };
}

test('exit 1: a fresh create logs ONE line, outcome=created, all eleven phases in order', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const created = await handler(ws, baseMsg('wp0a-fresh'));

  assert.ok(created, 'the create succeeded');
  const { line, fields } = assertOneCreateLine(fixture.lines, { outcome: 'created', code: '-' });
  assert.equal(fields.id, 'wp0a-fre', 'the id is the create id, truncated to 8');
  assert.equal(fields.agent, 'claude', 'the agent word comes from the launch detection');
  assert.equal(fields.forwardedBy, '', 'a local create names no hop');

  // The phases the orchestration really ran are numbers; the two the harness never reaches are -1.
  for (const key of ['admitMs', 'reserveMs', 'metaMs', 'warmMs', 'planMs', 'rungMs', 'restoreMs', 'codexMcpMs']) {
    assert.ok(Number(fields[key]) >= 0, `${key} was marked on this exit (${line})`);
  }
  assert.equal(Number(fields.mkdirMs), -1, 'no folder was requested');
  assert.equal(Number(fields.estimateMs), -1, 'a fresh create has no resume estimate');
  // providerMs is the awaited handleCreate itself: this create reached it and it returned a session.
  assert.ok(Number(fields.providerMs) >= 0, `the awaited handleCreate returned (${line})`);

  // load1/cores are the machine's own facts.
  assert.equal(Number(fields.cores), os.cpus().length);
  assert.equal(Number(fields.load1), Math.round(os.loadavg()[0] * 10) / 10);
});

test('the clock rides the prepared message into handleCreate, and the line prints THAT clock', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  await handler({ readyState: 1 }, baseMsg('wp0a-carriage'));
  assert.equal(fixture.createCalls.length, 1);

  const handed = fixture.createCalls[0]._createPhaseClock;
  assert.equal(typeof handed?.mark, 'function', 'the clock rides preparedMsg._createPhaseClock');
  assert.deepEqual(Object.keys(handed.fields()), [...CREATE_PHASE_KEYS]);
  const onTheMessage = handed.fields();
  const printed = parseLine(fixture.lines[0]);
  for (const key of CREATE_PHASE_KEYS) {
    assert.equal(Number(printed[key]), onTheMessage[key], `${key} on the line is the clock's own ${key}`);
  }
});

test('the create id is not part of the fingerprint, and the clock never reaches it', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const msg = baseMsg('wp0a-fingerprint');
  await handler({ readyState: 1 }, msg);
  assert.equal(createFingerprint(msg), createFingerprint({ ...msg, _createPhaseClock: null }),
    'the clock is carriage, not create identity');
});

test('exit 2: a completed duplicate logs ONE line, outcome=duplicate, and spawns nothing', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const msg = baseMsg('wp0a-live-dup');
  const live = await handler(ws, msg);
  assert.equal(fixture.lines.length, 1);
  fixture.lines.length = 0;

  const again = await handler(ws, { ...msg, label: 'renamed', cols: 200 });
  assert.equal(again, live, 'the live session is re-answered');
  assert.deepEqual(fixture.reanswers, [live]);
  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'duplicate', code: '-' });
  assert.equal(fields.id, 'wp0a-liv');
  assert.equal(fixture.createCalls.length, 1, 'the duplicate spawned nothing');
});

test('exit 3: an in-flight duplicate logs ONE line, outcome=duplicate, code=create_in_progress', async () => {
  const gate = {};
  gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
  const fixture = preparedHost({ gate });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1 };
  const msg = baseMsg('wp0a-inflight');

  const first = handler(ws, msg);
  await delay(0);
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 1, 'the first create claims the id');
  assert.equal(fixture.lines.length, 0, 'nothing is logged while the create is still running');

  await handler(ws, { ...msg });
  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'duplicate', code: 'create_in_progress' });
  assert.equal(fields.id, 'wp0a-inf');
  assert.deepEqual(fixture.createCalls, [], 'the in-flight duplicate spawned nothing');

  gate.resolve({});
  await first;
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0, 'every exit releases the claim');
  assert.equal(fixture.lines.length, 2, 'one line per create, and no more');
  assert.equal(parseLine(fixture.lines[1]).outcome, 'created');
});

test('exit 4: an unrecognized mcp_profile logs ONE line, outcome=refused, code=mcp_profile_invalid', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const result = await handler({ readyState: 1 }, baseMsg('wp0a-bad-profile', { mcp_profile: 'not-a-profile' }));

  assert.equal(result, null);
  assert.equal(fixture.frames[0]?.code, 'mcp_profile_invalid', 'the refusal frame is unchanged');
  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'refused', code: 'mcp_profile_invalid' });
  assert.equal(fields.id, 'wp0a-bad');
  assert.deepEqual(fixture.createCalls, [], 'a refused create never spawns');
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0);
});

test('exit 5: a launch-plan failure logs ONE line, outcome=failed, code=launch_plan_failed', async () => {
  const fixture = preparedHost({ planError: true });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const result = await handler({ readyState: 1 }, baseMsg('wp0a-plan-fail'));

  assert.equal(result, null);
  assert.equal(fixture.frames.at(-1)?.code, 'launch_plan_failed', 'the error frame is unchanged');
  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'failed', code: 'launch_plan_failed' });
  assert.equal(fields.id, 'wp0a-pla');
  assert.ok(Number(fields.metaMs) >= 0 && Number(fields.warmMs) >= 0, 'the phases before the throw were marked');
  assert.equal(Number(fields.providerMs), -1, 'the plan threw, so handleCreate was never awaited');
  // The phase that THREW is not marked: a mark is written after its await resolves, so a
  // failed phase reads -1 and its own duration is not on this line.
  assert.equal(Number(fields.planMs), -1);
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0);
});

test('exit 6: a thrown error still logs ONE line, outcome=failed, and releases the claim', async () => {
  const fixture = preparedHost({ readinessThrows: true });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  await assert.rejects(() => handler({ readyState: 1 }, baseMsg('wp0a-throws')), /readiness boom/);

  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'failed', code: '-' });
  assert.equal(fields.id, 'wp0a-thr');
  assert.equal(sessionCreatePrepared.inflightCreateCount(), 0, 'a throw releases the claim');
  assert.equal(fixture.consoleErrors.length, 0, 'a throw is not a rollback');
});

test('a create with no id is never refused and still logs exactly one line', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const created = await handler({ readyState: 1 }, { cmd: '/bin/sh', args: [], cwd: '/tmp' });
  assert.ok(created);
  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'created', code: '-' });
  assert.equal(fields.id, 'wp0a-uui', 'the line names the minted id');
});

test('forwardedBy is the hop that forwarded the create, read from the socket the create arrived on', async () => {
  const fixture = preparedHost();
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const ws = { readyState: 1, _ctmRequest: { headers: { 'x-ctm-forwarded-by': 'ctm-hubhost-3456-1a2c9c' } } };
  await handler(ws, baseMsg('wp0a-forwarded'));
  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'created', code: '-' });
  assert.equal(fields.forwardedBy, 'ctm-hubhost-3456-1a2c9c');
});

test('providerMs measures the awaited handleCreate — a slow one is visible on the line', async () => {
  const fixture = preparedHost({ createDelayMs: 60 });
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  await handler({ readyState: 1 }, baseMsg('wp0a-provider-ms'));

  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'created', code: '-' });
  // The clock is performance.now-based and prepared.js owns it (no injection seam is added by this file),
  // so the assertion is the honest lower bound of the 60 ms the stub really waited — never an exact
  // value, which would be a flake. The upper bound only catches "the phase was never measured".
  assert.ok(Number(fields.providerMs) >= 50, `providerMs covers the awaited call: ${fixture.lines[0]}`);
  assert.ok(Number(fields.providerMs) < 5000, `providerMs is not totalMs: ${fixture.lines[0]}`);
  assert.ok(Number(fields.totalMs) >= Number(fields.providerMs), 'the phases tile the whole create');
  assert.ok(Number(fields.admitMs) < Number(fields.providerMs), 'admitMs is the admission, not the provider');
});

test('a create whose provider call RETURNS null still logs ONE line, providerMs marked', async () => {
  // `handleCreate` itself resolving null is the rollback path: the call was awaited and returned, so
  // the phase IS measured; the line names the failure code the rollback reported.
  const fixture = preparedHost();
  fixture.host.handleCreate = async (ws, preparedMsg) => {
    fixture.createCalls.push(preparedMsg);
    return null;
  };
  const handler = sessionCreatePrepared.createPreparedSessionCreate(fixture.host);
  const result = await handler({ readyState: 1 }, baseMsg('wp0a-null-create'));

  assert.equal(result, null);
  const { fields } = assertOneCreateLine(fixture.lines, { outcome: 'failed', code: 'session_setup_incomplete' });
  assert.ok(Number(fields.providerMs) >= 0, 'handleCreate RETURNED null: the call itself was measured');
});
