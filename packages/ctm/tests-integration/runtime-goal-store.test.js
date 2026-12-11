'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');
const { createRuntimeGoalApi } = require('../lib/runtime-goal-api');
const { CtmGoalStoreClient } = require('@memda/agent/coding/goal/ctm-goal-store-client');
const { createObjectiveContractForRequest, parseObjectiveContract } = require('@memda/agent/coding/goal/objective-contract');

const {
  RuntimeGoalStore,
  GoalStoreConflictError,
  GoalStoreLeaseError,
  GoalStoreTerminalError,
  GoalStoreOpenGoalError,
  GoalStoreIdempotencyError,
  GoalStoreCorruptionError,
} = require('../lib/runtime-goal-store');
const { closeTerminalGoalRuntimeTurns } = require('../lib/runtime-turn-completion');
const { testFetch } = require('../../../tools/test-http');

let tmpDir;
let dbPath;
let db;
let ctmDb;
let store;
let now;

function contract(version = 1, objectiveText = 'Update app.js and run npm test.') {
  return {
    contractVersion: version,
    objectiveText,
    objectiveHash: `hash-${version}-${objectiveText}`,
    mode: 'mutation',
    requirements: [
      {
        requirementId: `req-artifact-v${version}`,
        text: 'Update app.js',
        source: version === 1 ? 'user' : 'user_steering',
        kind: 'deliverable',
        proofPolicy: 'artifact',
        status: 'current',
      },
      {
        requirementId: `req-test-v${version}`,
        text: 'run npm test',
        source: version === 1 ? 'user' : 'user_steering',
        kind: 'verification',
        proofPolicy: 'runtime_check',
        status: 'current',
      },
    ],
    residualText: [],
    explicitVerificationCommands: [{
      command: 'npm test',
      cwdHint: 'example-app',
      requirementId: `req-test-v${version}`,
    }],
    createdFrom: { sessionId: 'session-1', runtimeTurnId: `turn-${version}`, inputId: `input-${version}` },
  };
}

function admission(overrides = {}) {
  return {
    goalId: 'goal-1',
    ctmSessionId: 'session-1',
    sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1',
    contract: contract(),
    expectedVersion: 0,
    idempotencyKey: 'admit-1',
    ...overrides,
  };
}

function passedVerificationResult(workspaceRevision = 7, planId = 'plan-tests') {
  return {
    required: true,
    status: 'passed',
    reason: 'passed',
    planId,
    workspaceRevision,
    checks: [{
      checkId: 'tests',
      requirementIds: ['req-test-v1'],
      projectRoot: '/workspace/example',
      command: 'npm test',
      exitCode: 0,
      resultRef: 'verification-result:tests',
      status: 'passed',
      outputDigest: 'a'.repeat(64),
      timestamp: '2026-08-14T00:00:00.000Z',
      signal: null,
      timedOut: false,
      truncated: false,
    }],
  };
}

function acquire(goalVersion, overrides = {}) {
  return store.acquireLease('goal-1', {
    expectedVersion: goalVersion,
    idempotencyKey: `lease-${goalVersion}`,
    owner: 'worker-a',
    ttlMs: 1_000,
    ...overrides,
  });
}

function startAttempt(goalVersion, overrides = {}) {
  return store.startAttempt('goal-1', {
    expectedVersion: goalVersion,
    idempotencyKey: `attempt-${goalVersion}`,
    leaseOwner: 'worker-a',
    leaseToken: store.getGoal('goal-1').leaseToken,
    activationTurnId: 'activation-1',
    providerRunId: 'provider-1',
    startRevision: 7,
    ...overrides,
  });
}

test('startup recovery scan returns only active goals without a live lease', () => {
  const admitted = store.createOrResume(admission());
  // An admission with no attempt is never auto-driven.
  assert.deepEqual(store.listRecoverableGoals(now).map((goal) => goal.goalId), []);
  const leased = acquire(admitted.version);
  assert.deepEqual(store.listRecoverableGoals(now).map((goal) => goal.goalId), []);
  assert.equal(leased.goalId, 'goal-1');
  const started = startAttempt(leased.version);
  assert.equal(started.attemptCount, 1);
  assert.deepEqual(store.listRecoverableGoals(now).map((goal) => goal.goalId), []);
  now += 1_001;
  assert.deepEqual(store.listRecoverableGoals(now).map((goal) => goal.goalId), ['goal-1']);
});

test('durable store rejects compact legacy verification before any write', () => {
  store.createOrResume(admission());
  acquire(1);
  const goal = startAttempt(2);
  assert.throws(() => store.recordVerification('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'reject-compact-verification',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    verification: {
      verificationId: 'legacy-compact', attemptNo: 1, workspaceRevision: 7,
      status: 'failed', reason: 'command_failed', plan: {}, result: { exitCode: 1 },
    },
  }), /verification\.required/);
  assert.equal(store.getGoal('goal-1').version, goal.version);
  assert.deepEqual(store.listVerificationFacts('goal-1'), []);
});

function normalizedAttemptResult(attemptNo = 1) {
  return {
    goalId: 'goal-1',
    attemptNo,
    providerRunId: `provider-${attemptNo}`,
    stopKind: 'no_tool_answer',
    candidateAnswer: { text: 'candidate', transcriptRef: `transcript:${attemptNo}` },
    emittedEvents: [],
    providerStopReason: 'end_turn',
    waitState: null,
    error: null,
    toolEvents: [],
    changedFiles: ['app.js'],
    usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.25 },
    modelTodos: [],
    modelTransitionProposal: null,
    modelBlockerText: null,
  };
}

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-goal-')));
  dbPath = path.join(tmpDir, 'task-manager.db');
  const saved = {
    CTM_SKIP_DOTENV: process.env.CTM_SKIP_DOTENV,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
  };
  Object.defineProperty(global, '__runtimeGoalSavedEnv', { value: saved, configurable: true });
  process.env.CTM_SKIP_DOTENV = '1';
  process.env.CTM_DATA_DIR = tmpDir;
  process.env.MEMDA_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db')];
  ctmDb = require('../db');
  // cloneDb() still calls initDb() on the copy, but skips the
  // createTables() DDL because the cloned template already has the current
  // schema -- only the (already fast) no-op migration walk runs.
  tempDb.cloneDb(tmpDir, { name: 'task-manager.db', dbModule: ctmDb });
  db = ctmDb.getDomainDb('core');
  now = 10_000;
  store = new RuntimeGoalStore(db, { clock: () => now });
});

afterEach(() => {
  try { ctmDb?.closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db')];
  const saved = global.__runtimeGoalSavedEnv || {};
  for (const key of ['CTM_SKIP_DOTENV', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR']) {
    if (saved[key] == null) delete process.env[key];
    else process.env[key] = saved[key];
  }
  delete global.__runtimeGoalSavedEnv;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('canonical provenance survives real client/API admission and immutable SQLite objective replacement', async (t) => {
  const token = 'runtime-goal-provenance-fixture-token';
  const api = createRuntimeGoalApi({ store, token, now: () => now });
  const server = http.createServer(async (req, res) => {
    try {
      if (!await api.handle(req, res, new URL(req.url, 'http://localhost'))) {
        res.writeHead(404); res.end();
      }
    } catch (error) { res.writeHead(500); res.end(error.message); }
  });
  let closing;
  const close = () => closing ||= new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
  });
  t.after(close); // Registered before listen; finally settles before DB afterEach.
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const client = new CtmGoalStoreClient({ baseUrl, token, sessionId: 'session-1', maxReadRetries: 0 });
    const objectiveText = 'Update the selected artifact.';
    const make = (contractVersion, request) => createObjectiveContractForRequest({
      objectiveText, contractVersion, sessionId: 'session-1', runtimeTurnId: `turn-${contractVersion}`, request,
    });
    const explicit = make(1, { codingIntent: { expectsChange: true } });
    const legacy = make(2, {});
    const historicalRaw = JSON.parse(JSON.stringify(make(3, {})));
    delete historicalRaw.requirements[0].proofPolicyOrigin;
    const historical = parseObjectiveContract(historicalRaw);
    assert.equal(explicit.requirements[0].proofPolicyOrigin, 'explicit_request');
    assert.equal(legacy.requirements[0].proofPolicyOrigin, 'legacy_default');
    assert.equal(Object.hasOwn(historical.requirements[0], 'proofPolicyOrigin'), false);
    assert.equal(explicit.requirements[0].requirementId, legacy.requirements[0].requirementId);
    assert.equal(explicit.objectiveHash, historical.objectiveHash);
    const firstInput = admission({ contract: explicit });
    let current = await client.createOrResume(firstInput);
    assert.deepEqual((await client.createOrResume(firstInput)).contract, explicit);
    const frozenRows = [];
    for (const selected of [explicit, legacy, historical]) {
      if (selected.contractVersion > 1) {
        const input = { contract: selected, expectedVersion: current.version,
          idempotencyKey: `provenance-v${selected.contractVersion}` };
        current = await client.addObjectiveVersion('goal-1', input);
        assert.equal((await client.addObjectiveVersion('goal-1', input)).version, current.version);
      }
      assert.deepEqual((await client.getGoal('goal-1')).contract, selected);
      assert.deepEqual((await client.getOpenGoalForSession()).contract, selected);
      const snapshot = await client.getSnapshot('goal-1');
      assert.equal(snapshot.goal.version, current.version);
      assert.deepEqual(snapshot.goal.contract, selected);
      assert.deepEqual(store.getObjectiveVersion('goal-1', selected.contractVersion).contract, selected);
      assert.deepEqual(store.listRequirements('goal-1', selected.contractVersion)[0].requirement, selected.requirements[0]);
      assert.deepEqual(JSON.parse(db.prepare('SELECT contract_json FROM ctm_runtime_goals WHERE goal_id=?').get('goal-1').contract_json), selected);
      const row = db.prepare('SELECT contract_json FROM ctm_runtime_goal_objective_versions WHERE goal_id=? AND contract_version=?').get('goal-1', selected.contractVersion);
      frozenRows.push(row.contract_json);
      assert.deepEqual(JSON.parse(db.prepare('SELECT requirement_json FROM ctm_runtime_goal_requirements WHERE goal_id=? AND contract_version=?').get('goal-1', selected.contractVersion).requirement_json), selected.requirements[0]);
      assert.equal(current.version, selected.contractVersion);
    }
    for (const [index, json] of frozenRows.entries()) {
      assert.equal(db.prepare('SELECT contract_json FROM ctm_runtime_goal_objective_versions WHERE goal_id=? AND contract_version=?').get('goal-1', index + 1).contract_json, json);
    }
    assert.equal((await client.getSnapshot('goal-1')).objectiveVersions.length, 3);
    await assert.rejects(client.addObjectiveVersion('goal-1', {
      contract: make(4, {}), expectedVersion: 1, idempotencyKey: 'stale-provenance',
    }), (error) => error.status === 409);
    await assert.rejects(client.addObjectiveVersion('goal-1', {
      contract: historical, expectedVersion: current.version, idempotencyKey: 'duplicate-provenance-version',
    }), (error) => error.status === 409);
    for (const [badToken, sessionId, status] of [[token, 'other-session', 403], ['wrong-token', 'session-1', 401]]) {
      const unauthorized = new CtmGoalStoreClient({ baseUrl, token: badToken, sessionId, maxReadRetries: 0 });
      await assert.rejects(unauthorized.getGoal('goal-1'), (error) => error.status === status);
    }
    assert.equal((await client.getGoal('goal-1')).version, 3);
    assert.deepEqual((await client.getGoal('goal-1')).contract, historical);
  } finally { await close(); }
});

test('create-or-resume is idempotent and the partial unique index permits one open goal per session', () => {
  const first = store.createOrResume(admission());
  const replay = store.createOrResume(admission());
  const resumed = store.createOrResume(admission({ goalId: 'another-proposed-id', idempotencyKey: 'admit-resume' }));

  assert.equal(first.goalId, 'goal-1');
  assert.equal(first.version, 1);
  assert.equal(replay.goalId, first.goalId);
  assert.equal(resumed.goalId, first.goalId);
  assert.equal(store.listEvents('goal-1').length, 2, 'same-contract resume durably claims its command key');
  assert.throws(() => store.createOrResume(admission({
    goalId: 'another-proposed-id',
    idempotencyKey: 'admit-resume',
    contract: contract(1, 'Changed replay must conflict before open-goal handling.'),
  })), GoalStoreIdempotencyError);
  assert.throws(() => store.createOrResume(admission({
    goalId: 'goal-2',
    idempotencyKey: 'admit-2',
    contract: contract(1, 'A conflicting objective.'),
  })), GoalStoreOpenGoalError);
});

test('objective versions and requirement rows are immutable and retained across steering', () => {
  store.createOrResume(admission());
  const v1 = store.getObjectiveVersion('goal-1', 1);
  const updated = store.addObjectiveVersion('goal-1', {
    expectedVersion: 1,
    idempotencyKey: 'steer-1',
    contract: contract(2, 'Update app.js, run npm test, and document the API.'),
  });

  assert.equal(updated.contractVersion, 2);
  assert.equal(updated.version, 2);
  assert.deepEqual(store.getObjectiveVersion('goal-1', 1), v1);
  assert.equal(store.getObjectiveVersion('goal-1', 2).objectiveText, 'Update app.js, run npm test, and document the API.');
  assert.deepEqual(store.listRequirements('goal-1', 1).map((row) => row.requirementId), [
    'req-artifact-v1', 'req-test-v1',
  ]);
  assert.deepEqual(store.listRequirements('goal-1', 2).map((row) => row.requirementId), [
    'req-artifact-v2', 'req-test-v2',
  ]);
  assert.throws(() => store.addObjectiveVersion('goal-1', {
    expectedVersion: 2,
    idempotencyKey: 'steer-rewrite',
    contract: contract(2, 'Rewrite immutable version two.'),
  }), /contract.*version|immutable/i);
});

test('the durable contract preserves exact objective bytes and ledger rows reject in-place updates', () => {
  const exactText = '  Keep  exact spacing.\nRun npm test.  ';
  store.createOrResume(admission({ contract: contract(1, exactText) }));
  assert.equal(store.getGoal('goal-1').objectiveText, exactText);
  assert.equal(store.getObjectiveVersion('goal-1', 1).objectiveText, exactText);
  assert.throws(() => db.prepare(`UPDATE ctm_runtime_goal_objective_versions
    SET objective_text='weakened' WHERE goal_id='goal-1' AND contract_version=1`).run(), /immutable/i);
  assert.throws(() => db.prepare(`UPDATE ctm_runtime_goal_requirements
    SET requirement_json='{}' WHERE goal_id='goal-1'`).run(), /immutable/i);
  assert.throws(() => db.prepare(`UPDATE ctm_runtime_goal_events
    SET event_type='rewritten' WHERE goal_id='goal-1' AND seq=1`).run(), /append.only/i);
});

test('every mutation uses optimistic version CAS and appends its event atomically', () => {
  store.createOrResume(admission());
  assert.throws(() => acquire(0), (error) => (
    error instanceof GoalStoreConflictError
      && error.code === 'GOAL_VERSION_CONFLICT'
      && error.expectedVersion === 0
      && error.actualVersion === 1
  ));

  const crashing = new RuntimeGoalStore(db, {
    clock: () => now,
    faultInjector(stage) {
      if (stage === 'lease.after_write') throw new Error('simulated-crash');
    },
  });
  assert.throws(() => crashing.acquireLease('goal-1', {
    expectedVersion: 1,
    idempotencyKey: 'lease-crash',
    owner: 'worker-a',
    ttlMs: 1_000,
  }), /simulated-crash/);
  assert.equal(store.getGoal('goal-1').version, 1);
  assert.equal(store.getGoal('goal-1').leaseOwner, '');
  assert.deepEqual(store.listEvents('goal-1').map((event) => event.seq), [1]);

  const leased = acquire(1, { idempotencyKey: 'lease-crash' });
  assert.equal(leased.version, 2);
  assert.deepEqual(store.listEvents('goal-1').map((event) => event.seq), [1, 2]);
});

test('controller checkpoints durably store attempt facts, usage, fingerprint, streak, and atomic decision event', () => {
  const admitted = store.createOrResume(admission({ attemptBudget: 4, deadlineAtMs: 50_000 }));
  assert.equal(admitted.attemptBudget, 4);
  assert.equal(admitted.deadlineAtMs, 50_000);
  const leased = acquire(admitted.version);
  const running = startAttempt(leased.version);
  const result = normalizedAttemptResult();
  const finished = store.finishAttempt('goal-1', {
    expectedVersion: running.version,
    idempotencyKey: 'finish-controller-1',
    leaseOwner: 'worker-a',
    leaseToken: running.leaseToken,
    attemptNo: 1,
    status: 'finished',
    endRevision: 8,
    candidateAnswerRef: 'transcript:1',
    stopKind: 'no_tool_answer',
    progressFingerprint: '',
    result,
  });
  assert.equal(finished.tokensUsed, 15);
  assert.equal(finished.costUsd, 0.25);
  assert.deepEqual(store.listAttempts('goal-1')[0].result, result);

  const decided = store.applyControllerDecision('goal-1', {
    expectedVersion: finished.version,
    idempotencyKey: 'decision-controller-1',
    leaseOwner: 'worker-a',
    leaseToken: finished.leaseToken,
    attemptNo: 1,
    status: 'active',
    phase: 'continuing',
    statusReason: 'requirements_unsatisfied',
    noProgressStreak: 1,
    progressFingerprint: 'fingerprint-1',
    releaseLease: true,
    eventType: 'goal.continuation_scheduled',
    payload: { nextAction: 'continue req-artifact-v1' },
  });
  assert.equal(decided.noProgressStreak, 1);
  assert.equal(decided.progressFingerprint, 'fingerprint-1');
  assert.equal(decided.leaseOwner, '');
  assert.equal(store.listAttempts('goal-1')[0].progressFingerprint, 'fingerprint-1');
  assert.equal(store.listEvents('goal-1').at(-1).eventType, 'goal.continuation_scheduled');
  assert.equal(store.applyControllerDecision('goal-1', {
    expectedVersion: finished.version,
    idempotencyKey: 'decision-controller-1',
    leaseOwner: 'worker-a',
    leaseToken: finished.leaseToken,
    attemptNo: 1,
    status: 'active',
    phase: 'continuing',
    statusReason: 'requirements_unsatisfied',
    noProgressStreak: 1,
    progressFingerprint: 'fingerprint-1',
    releaseLease: true,
    eventType: 'goal.continuation_scheduled',
    payload: { nextAction: 'continue req-artifact-v1' },
  }).version, decided.version, 'same command replay is harmless');
});

test('expired running attempt recovery is atomic, idempotent, and releases the lease', () => {
  const admitted = store.createOrResume(admission());
  const leased = acquire(admitted.version);
  const running = startAttempt(leased.version);
  now = 11_001;
  const recovered = store.recoverExpiredAttempt('goal-1', {
    expectedVersion: running.version,
    leaseOwner: running.leaseOwner,
    leaseToken: running.leaseToken,
    attemptNo: 1,
    idempotencyKey: 'recover-attempt-1',
  });
  assert.equal(recovered.phase, 'continuing');
  assert.equal(recovered.leaseOwner, '');
  assert.equal(store.listAttempts('goal-1')[0].status, 'interrupted');
  assert.equal(store.listEvents('goal-1').at(-1).eventType, 'goal.attempt_recovered');
  assert.equal(store.recoverExpiredAttempt('goal-1', {
    expectedVersion: running.version,
    leaseOwner: running.leaseOwner,
    leaseToken: running.leaseToken,
    attemptNo: 1,
    idempotencyKey: 'recover-attempt-1',
  }).version, recovered.version);
});

test('resumeGoal durably starts a fresh audit on the same goal and preserves contract, attempts, and evidence', () => {
  let goal = store.createOrResume(admission());
  goal = store.applyControllerDecision('goal-1', {
    expectedVersion: goal.version, idempotencyKey: 'block-goal', attemptNo: 0,
    status: 'blocked', phase: 'idle', statusReason: 'no_progress', noProgressStreak: 3,
    progressFingerprint: 'stale-fingerprint', eventType: 'goal.blocked', payload: {}, releaseLease: true,
  });
  const before = store.getSnapshot('goal-1');
  const resumed = store.resumeGoal('goal-1', {
    expectedVersion: goal.version, activationTurnId: 'turn-resume', idempotencyKey: 'resume-1',
  });
  assert.equal(resumed.goalId, 'goal-1');
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.phase, 'idle');
  assert.equal(resumed.noProgressStreak, 0);
  assert.equal(resumed.progressFingerprint, '');
  assert.equal(resumed.currentActivationTurnId, 'turn-resume');
  assert.equal(resumed.contractVersion, before.goal.contractVersion);
  assert.equal(store.listAttempts('goal-1').length, before.attempts.length);
  assert.equal(store.listEvidence('goal-1').length, before.evidence.length);
  assert.equal(store.listEvents('goal-1').at(-1).eventType, 'goal.resumed');
  assert.equal(store.resumeGoal('goal-1', {
    expectedVersion: goal.version, activationTurnId: 'turn-resume', idempotencyKey: 'resume-1',
  }).version, resumed.version);
});

test('cancelGoal atomically interrupts a running attempt and releases its lease', () => {
  const admitted = store.createOrResume(admission());
  const leased = acquire(admitted.version);
  const running = startAttempt(leased.version);
  const cancelled = store.cancelGoal('goal-1', {
    expectedVersion: running.version, idempotencyKey: 'cancel-running', reason: 'user_cancelled',
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.leaseOwner, '');
  assert.equal(store.listAttempts('goal-1')[0].status, 'interrupted');
  assert.equal(store.listAttempts('goal-1')[0].stopKind, 'user_interrupt');
  assert.equal(store.listEvents('goal-1').at(-1).eventType, 'goal.cancelled');
});

test('resume refuses an active goal and preserves its live lease generation', () => {
  store.createOrResume(admission());
  const leased = acquire(1);
  assert.throws(() => store.resumeGoal('goal-1', {
    expectedVersion: leased.version,
    activationTurnId: 'turn-not-resumed',
    idempotencyKey: 'resume-active-refused',
  }), GoalStoreTerminalError);
  assert.deepEqual(
    {
      owner: store.getGoal('goal-1').leaseOwner,
      token: store.getGoal('goal-1').leaseToken,
      expiresAtMs: store.getGoal('goal-1').leaseExpiresAtMs,
    },
    { owner: leased.leaseOwner, token: leased.leaseToken, expiresAtMs: leased.leaseExpiresAtMs },
  );
});

test('idempotency keys are operation-scoped and a changed replay is rejected', () => {
  store.createOrResume(admission());
  const leased = store.acquireLease('goal-1', {
    expectedVersion: 1,
    idempotencyKey: 'same-client-key',
    owner: 'worker-a',
    ttlMs: 1_000,
  });
  const renewed = store.renewLease('goal-1', {
    expectedVersion: leased.version,
    idempotencyKey: 'same-client-key',
    owner: 'worker-a',
    leaseToken: leased.leaseToken,
    ttlMs: 2_000,
  });
  assert.equal(renewed.version, 3, 'the same client key in a distinct operation is not a false replay');
  assert.throws(() => store.renewLease('goal-1', {
    expectedVersion: 2,
    idempotencyKey: 'same-client-key',
    owner: 'worker-a',
    leaseToken: leased.leaseToken,
    ttlMs: 3_000,
  }), GoalStoreIdempotencyError, 'the same scoped request cannot be replayed with different input');
});

test('leases are exclusive, renewable only by the live owner, and recoverable after expiry', () => {
  store.createOrResume(admission());
  let goal = acquire(1);
  assert.equal(goal.leaseOwner, 'worker-a');
  assert.match(goal.leaseToken, /^[a-f0-9]{32,}$/);
  assert.equal(goal.leaseExpiresAtMs, 11_000);
  const firstToken = goal.leaseToken;

  assert.throws(() => store.acquireLease('goal-1', {
    expectedVersion: 2,
    idempotencyKey: 'lease-worker-b-too-soon',
    owner: 'worker-b',
    ttlMs: 1_000,
  }), GoalStoreLeaseError);
  assert.throws(() => store.renewLease('goal-1', {
    expectedVersion: 2,
    idempotencyKey: 'renew-wrong-owner',
    owner: 'worker-b',
    leaseToken: firstToken,
    ttlMs: 1_000,
  }), GoalStoreLeaseError);

  now = 10_500;
  goal = store.renewLease('goal-1', {
    expectedVersion: 2,
    idempotencyKey: 'renew-a',
    owner: 'worker-a',
    leaseToken: firstToken,
    ttlMs: 2_000,
  });
  assert.equal(goal.leaseExpiresAtMs, 12_500);

  now = 12_501;
  goal = store.acquireLease('goal-1', {
    expectedVersion: 3,
    idempotencyKey: 'lease-worker-b-after-expiry',
    owner: 'worker-b',
    ttlMs: 500,
  });
  assert.equal(goal.leaseOwner, 'worker-b');
  assert.notEqual(goal.leaseToken, firstToken);
  assert.equal(goal.leaseExpiresAtMs, 13_001);
  assert.throws(() => store.renewLease('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'renew-stale-generation',
    owner: 'worker-a',
    leaseToken: firstToken,
    ttlMs: 500,
  }), GoalStoreLeaseError);
});

test('attempts are monotonic, evidence is source-deduplicated, and verification/evaluation facts persist', () => {
  store.createOrResume(admission());
  let goal = acquire(1);
  goal = startAttempt(goal.version);
  assert.equal(goal.attemptCount, 1);

  goal = store.appendEvidence('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'evidence-command-1',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    evidence: {
      evidenceId: 'evidence-1',
      attemptNo: 1,
      sourceEventId: 'tool-event-1',
      kind: 'artifact',
      authority: 'authoritative',
      requirementIds: ['req-artifact-v1'],
      workspaceRevision: 7,
      subject: { path: 'app.js' },
      result: 'observed',
      digest: 'digest-1',
      transcriptRef: 'transcript:1',
    },
  });
  const afterEvidenceVersion = goal.version;
  const deduped = store.appendEvidence('goal-1', {
    expectedVersion: afterEvidenceVersion,
    idempotencyKey: 'evidence-command-duplicate-source',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    evidence: {
      evidenceId: 'evidence-another-id',
      attemptNo: 1,
      sourceEventId: 'tool-event-1',
      kind: 'artifact',
      authority: 'authoritative',
      requirementIds: ['req-artifact-v1'],
      workspaceRevision: 7,
      subject: { path: 'app.js' },
      result: 'observed',
      digest: 'digest-1',
      transcriptRef: 'transcript:1',
    },
  });
  assert.equal(deduped.version, afterEvidenceVersion);
  assert.equal(store.listEvidence('goal-1').length, 1);
  assert.throws(() => store.appendEvidence('goal-1', {
    expectedVersion: afterEvidenceVersion,
    idempotencyKey: 'evidence-command-duplicate-source',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    evidence: {
      evidenceId: 'evidence-new-command',
      attemptNo: 1,
      sourceEventId: 'tool-event-new-command',
      kind: 'artifact',
      authority: 'authoritative',
      requirementIds: ['req-artifact-v1'],
      workspaceRevision: 7,
      subject: { path: 'another.js' },
      result: 'observed',
      digest: 'digest-new-command',
      transcriptRef: 'transcript:new-command',
    },
  }), GoalStoreIdempotencyError, 'duplicate-source no-op must persist the accepted command hash');
  assert.throws(() => store.appendEvidence('goal-1', {
    expectedVersion: afterEvidenceVersion,
    idempotencyKey: 'evidence-command-conflicting-source',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    evidence: {
      evidenceId: 'evidence-conflict',
      attemptNo: 1,
      sourceEventId: 'tool-event-1',
      kind: 'artifact',
      authority: 'authoritative',
      requirementIds: ['req-artifact-v1'],
      workspaceRevision: 7,
      subject: { path: 'app.js' },
      result: 'failed',
      digest: 'different-digest',
      transcriptRef: 'transcript:1',
    },
  }), GoalStoreIdempotencyError);

  goal = store.finishAttempt('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'finish-attempt-1',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    attemptNo: 1,
    status: 'finished',
    endRevision: 7,
    candidateAnswerRef: 'transcript:answer-1',
    stopKind: 'no_tool_answer',
    progressFingerprint: 'fingerprint-1',
  });
  goal = store.recordVerification('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'verify-1',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    verification: {
      verificationId: 'verification-1',
      attemptNo: 1,
      workspaceRevision: 7,
      status: 'passed',
      plan: { planId: 'plan-tests', command: 'npm test', cwd: 'example-app' },
      result: passedVerificationResult(),
      reason: 'passed',
    },
  });
  goal = store.recordEvaluation('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'evaluate-1',
    leaseOwner: 'worker-a',
    leaseToken: goal.leaseToken,
    attemptNo: 1,
    evaluation: { action: 'continue', unsatisfiedRequirementIds: ['req-test-v1'] },
  });

  assert.deepEqual(store.listAttempts('goal-1').map((row) => row.attemptNo), [1]);
  assert.equal(store.listAttempts('goal-1')[0].status, 'finished');
  assert.equal(store.listVerificationFacts('goal-1')[0].verificationId, 'verification-1');
  assert.deepEqual(store.listAttempts('goal-1')[0].evaluation, {
    action: 'continue', unsatisfiedRequirementIds: ['req-test-v1'],
  });
  const events = store.listEvents('goal-1');
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
  assert.deepEqual(events.map((event) => event.eventType), [
    'goal.created', 'goal.lease_acquired', 'goal.attempt_started', 'goal.evidence_recorded',
    'goal.evidence_duplicate_ignored', 'goal.attempt_finished', 'goal.verification_recorded', 'goal.evaluated',
  ]);
});

test('attempt revision identities round-trip exactly and attempt numbers remain ordered', () => {
  store.createOrResume(admission());
  let goal = acquire(1);
  const firstToken = goal.leaseToken;
  const startIdentity = { sequence: 7, revisionId: 'revision_start', snapshotDigest: 'a'.repeat(64) };
  goal = startAttempt(goal.version, { startRevisionIdentity: startIdentity });
  const endIdentity = { sequence: 8, revisionId: 'revision_end', snapshotDigest: 'b'.repeat(64) };
  goal = store.finishAttempt('goal-1', {
    expectedVersion: goal.version, idempotencyKey: 'finish-revision-1',
    leaseOwner: 'worker-a', leaseToken: firstToken, attemptNo: 1, status: 'finished',
    endRevision: 8, endRevisionIdentity: endIdentity, candidateAnswerRef: '',
    stopKind: 'no_tool_answer', progressFingerprint: '',
  });
  goal = store.applyControllerDecision('goal-1', {
    expectedVersion: goal.version, idempotencyKey: 'continue-revision-1',
    leaseOwner: 'worker-a', leaseToken: firstToken, attemptNo: 1,
    status: 'active', phase: 'continuing', statusReason: 'continue', noProgressStreak: 0,
    progressFingerprint: '', releaseLease: true, eventType: 'goal.continuation_scheduled', payload: {},
  });
  goal = acquire(goal.version, { idempotencyKey: 'lease-revision-2' });
  startAttempt(goal.version, {
    idempotencyKey: 'attempt-revision-2', activationTurnId: 'activation-2',
    providerRunId: 'provider-2', startRevision: 8, startRevisionIdentity: endIdentity,
  });
  const attempts = store.listAttempts('goal-1');
  assert.deepEqual(attempts.map((row) => row.attemptNo), [1, 2]);
  assert.deepEqual(attempts[0].startRevisionIdentity, startIdentity);
  assert.deepEqual(attempts[0].endRevisionIdentity, endIdentity);
});

test('public helper surface supports event paging and fails closed on persisted JSON corruption', () => {
  for (const method of [
    'getGoal', 'getOpenGoalForSession', 'createOrResume', 'getObjectiveVersion',
    'listObjectiveVersions', 'listRequirements', 'addObjectiveVersion', 'resumeGoal',
    'cancelGoal', 'acquireLease', 'renewLease', 'startAttempt', 'finishAttempt',
    'appendEvidence', 'recordVerification', 'recordEvaluation', 'applyControllerDecision',
    'recoverExpiredAttempt', 'transitionGoal', 'resolveWait', 'listAttempts', 'listEvidence',
    'listVerificationFacts', 'listEvents', 'getSnapshot',
  ]) assert.equal(typeof store[method], 'function', `${method} must be public`);
  store.createOrResume(admission());
  acquire(1);
  assert.deepEqual(store.listEvents('goal-1', { limit: 1 }).map((event) => event.seq), [1]);
  assert.deepEqual(store.listEvents('goal-1', { afterSeq: 1, limit: 1 }).map((event) => event.seq), [2]);
  db.prepare("UPDATE ctm_runtime_goals SET contract_json = '{bad' WHERE goal_id = 'goal-1'").run();
  assert.throws(() => store.getGoal('goal-1'), GoalStoreCorruptionError);
});

test('the same provider source event is allowed across goals but conflicting within one goal', () => {
  const prepare = (goalId, sessionId, owner) => {
    let goal = store.createOrResume(admission({
      goalId, ctmSessionId: sessionId, sourceRuntimeTurnId: `turn-${goalId}`,
      currentActivationTurnId: `turn-${goalId}`, idempotencyKey: `admit-${goalId}`,
    }));
    goal = store.acquireLease(goalId, {
      expectedVersion: goal.version, idempotencyKey: `lease-${goalId}`, owner, ttlMs: 1_000,
    });
    return store.startAttempt(goalId, {
      expectedVersion: goal.version, idempotencyKey: `attempt-${goalId}`,
      leaseOwner: owner, leaseToken: goal.leaseToken, activationTurnId: `activation-${goalId}`,
      providerRunId: 'provider-shared', startRevision: 7,
    });
  };
  const append = (goal, owner, evidenceId, result = 'observed') => store.appendEvidence(goal.goalId, {
    expectedVersion: goal.version, idempotencyKey: `append-${evidenceId}`,
    leaseOwner: owner, leaseToken: goal.leaseToken,
    evidence: {
      evidenceId, attemptNo: 1, sourceEventId: 'provider-shared:call:0', kind: 'artifact',
      authority: 'authoritative', requirementIds: ['req-artifact-v1'], workspaceRevision: 7,
      subject: { path: 'app.js' }, result, digest: `${goal.goalId}-${result}`, transcriptRef: 't',
    },
  });
  let goalA = prepare('goal-source-a', 'session-source-a', 'worker-a');
  let goalB = prepare('goal-source-b', 'session-source-b', 'worker-b');
  goalA = append(goalA, 'worker-a', 'evidence-a');
  goalB = append(goalB, 'worker-b', 'evidence-b');
  assert.equal(store.listEvidence(goalA.goalId).length, 1);
  assert.equal(store.listEvidence(goalB.goalId).length, 1);
  assert.throws(() => append(goalA, 'worker-a', 'evidence-conflict', 'failed'), GoalStoreIdempotencyError);
});

test('transitionGoal always releases leases for required status and active wait/continue transitions', () => {
  const transitions = [
    { status: 'completed', phase: 'idle' },
    { status: 'cancelled', phase: 'idle' },
    { status: 'paused', phase: 'running' },
    { status: 'blocked', phase: 'running' },
    { status: 'active', phase: 'waiting_approval' },
    { status: 'active', phase: 'waiting_input' },
    { status: 'active', phase: 'continuing' },
  ];

  for (const [index, transition] of transitions.entries()) {
    const goalId = `goal-transition-${index}`;
    const ctmSessionId = `session-transition-${index}`;
    store.createOrResume(admission({
      goalId,
      ctmSessionId,
      idempotencyKey: `admit-transition-${index}`,
    }));
    const leased = store.acquireLease(goalId, {
      expectedVersion: 1,
      idempotencyKey: `lease-transition-${index}`,
      owner: 'worker-a',
      ttlMs: 1_000,
    });
    const transitioned = store.transitionGoal(goalId, {
      expectedVersion: 2,
      idempotencyKey: `transition-${index}`,
      leaseOwner: 'worker-a',
      leaseToken: leased.leaseToken,
      ...transition,
      statusReason: 'contract-test',
      eventType: `goal.${transition.status}.${transition.phase}`,
      payload: {},
      releaseLease: false,
    });
    assert.equal(transitioned.leaseOwner, '', `${transition.status}/${transition.phase} releases owner`);
    assert.equal(transitioned.leaseExpiresAtMs, 0, `${transition.status}/${transition.phase} releases expiry`);
  }
});

test('terminal goals are immutable while replaying the terminal command remains harmless', () => {
  store.createOrResume(admission());
  let goal = acquire(1);
  const terminalLeaseToken = goal.leaseToken;
  goal = store.transitionGoal('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'complete-1',
    leaseOwner: 'worker-a',
    leaseToken: terminalLeaseToken,
    status: 'completed',
    phase: 'idle',
    statusReason: 'objective_proven_complete',
    eventType: 'goal.completed',
    payload: { verdict: 'complete' },
    releaseLease: true,
  });
  assert.equal(goal.status, 'completed');
  assert.equal(goal.terminalAtMs, now);
  assert.equal(goal.leaseOwner, '');

  const replay = store.transitionGoal('goal-1', {
    expectedVersion: 2,
    idempotencyKey: 'complete-1',
    leaseOwner: 'worker-a',
    leaseToken: terminalLeaseToken,
    status: 'completed',
    phase: 'idle',
    statusReason: 'objective_proven_complete',
    eventType: 'goal.completed',
    payload: { verdict: 'complete' },
    releaseLease: true,
  });
  assert.equal(replay.version, goal.version);
  assert.equal(store.listEvents('goal-1').filter((event) => event.eventType === 'goal.completed').length, 1);

  assert.throws(() => store.addObjectiveVersion('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'steer-after-terminal',
    contract: contract(2),
  }), GoalStoreTerminalError);
  assert.throws(() => store.acquireLease('goal-1', {
    expectedVersion: goal.version,
    idempotencyKey: 'lease-after-terminal',
    owner: 'worker-b',
    ttlMs: 1_000,
  }), GoalStoreTerminalError);

  const terminalVersion = goal.version;
  const token = terminalLeaseToken;
  const mutations = [
    () => store.createOrResume(admission({ idempotencyKey: 'resume-terminal-new' })),
    () => store.resumeGoal('goal-1', { expectedVersion: terminalVersion, activationTurnId: 'x', idempotencyKey: 'resume-terminal' }),
    () => store.cancelGoal('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'cancel-terminal', reason: 'x' }),
    () => store.renewLease('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'renew-terminal', owner: 'worker-a', leaseToken: token, ttlMs: 1_000 }),
    () => store.startAttempt('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'start-terminal', leaseOwner: 'worker-a', leaseToken: token, activationTurnId: 'x', providerRunId: 'x', startRevision: 1 }),
    () => store.finishAttempt('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'finish-terminal', leaseOwner: 'worker-a', leaseToken: token, attemptNo: 1, status: 'finished', endRevision: 1, stopKind: 'no_tool_answer' }),
    () => store.appendEvidence('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'evidence-terminal', leaseOwner: 'worker-a', leaseToken: token, evidence: { evidenceId: 'e-terminal', attemptNo: 1, sourceEventId: 's-terminal', kind: 'artifact', authority: 'authoritative', requirementIds: [], workspaceRevision: 1, subject: {}, result: 'observed', digest: 'd', transcriptRef: 't' } }),
    () => store.recordVerification('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'verify-terminal', leaseOwner: 'worker-a', leaseToken: token, verification: { verificationId: 'v-terminal', attemptNo: 1, workspaceRevision: 1, status: 'not_run', plan: {}, result: { required: false, status: 'not_run', reason: 'not_required', planId: null, workspaceRevision: 1, checks: [] }, reason: 'not_required' } }),
    () => store.recordEvaluation('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'evaluate-terminal', leaseOwner: 'worker-a', leaseToken: token, attemptNo: 1, evaluation: { action: 'continue' } }),
    () => store.applyControllerDecision('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'decision-terminal', leaseOwner: 'worker-a', leaseToken: token, attemptNo: 1, status: 'active', phase: 'continuing', statusReason: 'x', noProgressStreak: 0, progressFingerprint: '', releaseLease: true, eventType: 'goal.continuation_scheduled', payload: {} }),
    () => store.recoverExpiredAttempt('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'recover-terminal', leaseOwner: 'worker-a', leaseToken: token, attemptNo: 1 }),
    () => store.transitionGoal('goal-1', { expectedVersion: terminalVersion, idempotencyKey: 'transition-terminal-new', status: 'blocked', phase: 'idle', statusReason: 'x', eventType: 'goal.blocked' }),
  ];
  for (const mutate of mutations) assert.throws(mutate, GoalStoreTerminalError);
});

test('fault checkpoints roll admission, attempt, evidence, evaluation, and terminal CAS back with their event', () => {
  const cases = [
    {
      stage: 'admission.after_write',
      arrange() {},
      act(faulty) { return faulty.createOrResume(admission({ idempotencyKey: 'admit-crash' })); },
      assertRolledBack() { assert.equal(store.getGoal('goal-1'), null); },
    },
    {
      stage: 'objective.after_write',
      arrange() { store.createOrResume(admission()); },
      act(faulty) { return faulty.addObjectiveVersion('goal-1', {
        expectedVersion: 1, idempotencyKey: 'objective-crash', contract: contract(2),
      }); },
      assertRolledBack() { assert.equal(store.getGoal('goal-1').contractVersion, 1); },
    },
    {
      stage: 'resume.after_write',
      arrange() { const goal = store.createOrResume(admission()); store.applyControllerDecision('goal-1', {
        expectedVersion: goal.version, idempotencyKey: 'block-before-resume-crash', attemptNo: 0,
        status: 'blocked', phase: 'idle', statusReason: 'blocked', noProgressStreak: 1,
        progressFingerprint: 'x', releaseLease: true, eventType: 'goal.blocked', payload: {},
      }); },
      act(faulty) { return faulty.resumeGoal('goal-1', {
        expectedVersion: 2, idempotencyKey: 'resume-crash', activationTurnId: 'resume-turn',
      }); },
      assertRolledBack() { assert.equal(store.getGoal('goal-1').status, 'blocked'); },
    },
    {
      stage: 'cancel.after_write',
      arrange() { store.createOrResume(admission()); },
      act(faulty) { return faulty.cancelGoal('goal-1', {
        expectedVersion: 1, idempotencyKey: 'cancel-crash', reason: 'cancel',
      }); },
      assertRolledBack() { assert.equal(store.getGoal('goal-1').status, 'active'); },
    },
    {
      stage: 'lease_renewal.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); },
      act(faulty) { const goal = store.getGoal('goal-1'); return faulty.renewLease('goal-1', {
        expectedVersion: 2, idempotencyKey: 'renew-crash', owner: 'worker-a',
        leaseToken: goal.leaseToken, ttlMs: 2_000,
      }); },
      assertRolledBack() { assert.equal(store.getGoal('goal-1').version, 2); },
    },
    {
      stage: 'attempt.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); },
      act(faulty) { return faulty.startAttempt('goal-1', {
        expectedVersion: 2, idempotencyKey: 'attempt-crash', leaseOwner: 'worker-a',
        leaseToken: store.getGoal('goal-1').leaseToken,
        activationTurnId: 'activation-1', providerRunId: 'provider-1', startRevision: 7,
      }); },
      assertRolledBack() { assert.deepEqual(store.listAttempts('goal-1'), []); assert.equal(store.getGoal('goal-1').version, 2); },
    },
    {
      stage: 'evidence.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); startAttempt(2); },
      act(faulty) { return faulty.appendEvidence('goal-1', {
        expectedVersion: 3, idempotencyKey: 'evidence-crash', leaseOwner: 'worker-a',
        leaseToken: store.getGoal('goal-1').leaseToken,
        evidence: { evidenceId: 'e-crash', attemptNo: 1, sourceEventId: 'src-crash', kind: 'artifact',
          authority: 'authoritative', requirementIds: ['req-artifact-v1'], workspaceRevision: 7,
          subject: {}, result: 'observed', digest: 'd', transcriptRef: 't' },
      }); },
      assertRolledBack() { assert.deepEqual(store.listEvidence('goal-1'), []); assert.equal(store.getGoal('goal-1').version, 3); },
    },
    {
      stage: 'attempt_finish.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); startAttempt(2); },
      act(faulty) { const goal = store.getGoal('goal-1'); return faulty.finishAttempt('goal-1', {
        expectedVersion: 3, idempotencyKey: 'finish-crash', leaseOwner: 'worker-a',
        leaseToken: goal.leaseToken, attemptNo: 1, status: 'finished', endRevision: 8,
        stopKind: 'no_tool_answer',
      }); },
      assertRolledBack() { assert.equal(store.listAttempts('goal-1')[0].status, 'running'); },
    },
    {
      stage: 'verification.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); startAttempt(2); },
      act(faulty) { const goal = store.getGoal('goal-1'); return faulty.recordVerification('goal-1', {
        expectedVersion: 3, idempotencyKey: 'verification-crash', leaseOwner: 'worker-a',
        leaseToken: goal.leaseToken, verification: { verificationId: 'v-crash', attemptNo: 1,
          workspaceRevision: 7, status: 'passed', plan: { planId: 'plan-crash' },
          result: passedVerificationResult(7, 'plan-crash'), reason: 'passed' },
      }); },
      assertRolledBack() { assert.deepEqual(store.listVerificationFacts('goal-1'), []); },
    },
    {
      stage: 'evaluation.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); startAttempt(2); },
      act(faulty) { return faulty.recordEvaluation('goal-1', {
        expectedVersion: 3, idempotencyKey: 'evaluation-crash', leaseOwner: 'worker-a',
        leaseToken: store.getGoal('goal-1').leaseToken,
        attemptNo: 1, evaluation: { action: 'continue' },
      }); },
      assertRolledBack() { assert.deepEqual(store.listAttempts('goal-1')[0].evaluation, {}); assert.equal(store.getGoal('goal-1').version, 3); },
    },
    {
      stage: 'transition.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); },
      act(faulty) { return faulty.transitionGoal('goal-1', {
        expectedVersion: 2, idempotencyKey: 'terminal-crash', leaseOwner: 'worker-a',
        leaseToken: store.getGoal('goal-1').leaseToken,
        status: 'completed', phase: 'idle', statusReason: 'done', eventType: 'goal.completed',
        payload: {}, releaseLease: true,
      }); },
      assertRolledBack() { assert.equal(store.getGoal('goal-1').status, 'active'); assert.equal(store.getGoal('goal-1').version, 2); },
    },
    {
      stage: 'controller_decision.after_write',
      arrange() { store.createOrResume(admission()); },
      act(faulty) { return faulty.applyControllerDecision('goal-1', {
        expectedVersion: 1, idempotencyKey: 'decision-crash', attemptNo: 0,
        status: 'blocked', phase: 'idle', statusReason: 'blocked', noProgressStreak: 1,
        progressFingerprint: 'x', releaseLease: true, eventType: 'goal.blocked', payload: {},
      }); },
      assertRolledBack() { assert.equal(store.getGoal('goal-1').status, 'active'); },
    },
    {
      stage: 'attempt_recovery.after_write',
      arrange() { store.createOrResume(admission()); acquire(1); startAttempt(2); now += 1_001; },
      act(faulty) { const goal = store.getGoal('goal-1'); return faulty.recoverExpiredAttempt('goal-1', {
        expectedVersion: 3, idempotencyKey: 'recovery-crash', leaseOwner: goal.leaseOwner,
        leaseToken: goal.leaseToken, attemptNo: 1,
      }); },
      assertRolledBack() { assert.equal(store.listAttempts('goal-1')[0].status, 'running'); },
    },
  ];

  for (const scenario of cases) {
    ctmDb.closeDb({ checkpointMode: 'NONE' });
    const caseDir = path.join(tmpDir, scenario.stage.replaceAll('.', '-'));
    fs.mkdirSync(caseDir, { recursive: true });
    process.env.CTM_DATA_DIR = caseDir;
    process.env.MEMDA_DATA_DIR = caseDir;
    delete require.cache[require.resolve('../db')];
    ctmDb = require('../db');
    tempDb.cloneDb(caseDir, { name: "task-manager.db", dbModule: ctmDb });
    db = ctmDb.getDomainDb('core');
    store = new RuntimeGoalStore(db, { clock: () => now });
    scenario.arrange();
    const eventsBefore = store.getGoal('goal-1') ? store.listEvents('goal-1').length : 0;
    const faulty = new RuntimeGoalStore(db, {
      clock: () => now,
      faultInjector(stage) {
        if (stage === scenario.stage) throw new Error(`crash:${stage}`);
      },
    });
    assert.throws(() => scenario.act(faulty), new RegExp(`crash:${scenario.stage.replace('.', '\\.')}`));
    scenario.assertRolledBack();
    const eventsAfter = store.getGoal('goal-1') ? store.listEvents('goal-1').length : 0;
    assert.equal(eventsAfter, eventsBefore, `${scenario.stage} must not leave an event`);
  }
});

test('verification status CHECK accepts only Task1 statuses; stale/not-required are reasons', () => {
  store.createOrResume(admission());
  acquire(1);
  startAttempt(2);
  const insert = db.prepare(`
    INSERT INTO ctm_runtime_goal_verifications (
      verification_id, goal_id, attempt_no, workspace_revision, status,
      plan_json, result_json, reason, created_at_ms
    ) VALUES (?, 'goal-1', 1, 7, ?, '{}', '{}', ?, 10000)
  `);
  assert.throws(() => insert.run('verification-stale-status', 'stale', 'stale_after_change'), /CHECK constraint/i);
  assert.throws(() => insert.run('verification-not-applicable-status', 'not_applicable', 'not_required'), /CHECK constraint/i);
  assert.doesNotThrow(() => insert.run('verification-not-run', 'not_run', 'stale_after_change'));
});

test('schema lifecycle census names every goal table and graph-discovered consumer', () => {
  const expectedTables = [
    'ctm_runtime_goals',
    'ctm_runtime_goal_objective_versions',
    'ctm_runtime_goal_requirements',
    'ctm_runtime_goal_attempts',
    'ctm_runtime_goal_evidence',
    'ctm_runtime_goal_verifications',
    'ctm_runtime_goal_events',
  ];
  const liveTables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
  for (const table of expectedTables) assert.ok(liveTables.has(table), `${table} must exist in CTM core schema`);

  const { TABLE_DOMAINS, SCHEMA_SOURCE_FILES } = require('../lib/db-domains');
  for (const table of expectedTables) assert.equal(TABLE_DOMAINS[table], 'core', `${table} must route to core`);
  assert.ok(SCHEMA_SOURCE_FILES.includes('db.js'));

  const { introspect, ddlForTable } = require('@memda/shared/storage/dev/schema-port');
  const portedTables = new Map(introspect(db.name).tables.map((table) => [table.name, table]));
  for (const table of expectedTables) {
    assert.ok(portedTables.has(table), `${table} must enter the runtime-kernel SQLite/Postgres schema port`);
    assert.match(ddlForTable('ctm', portedTables.get(table)), new RegExp(`"ctm"\\."${table}"`));
  }

  // Exact graph-discovered lifecycle consumers for runtime-kernel core tables:
  // db.js schema + stale-replica sync discard; db-domains split/census;
  // schema-indexes generated index census; prompt-purge-store purge/absence;
  // whole-file SQLite backup (no allowlist); packages/shared/storage schema-port and
  // explicit contract/PgBackend/parity-fixture for any exposed runtime ops.
  const indexNames = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
    .all().map((row) => row.name));
  for (const name of [
    'idx_runtime_goals_one_open_per_session',
    'idx_runtime_goal_attempts_one_running',
    'idx_runtime_goal_events_event_id',
    'idx_runtime_goal_evidence_source_event',
    'idx_runtime_goal_verifications_goal_attempt',
  ]) assert.ok(indexNames.has(name), `${name} must be present for generated index coverage`);
  assert.deepEqual(
    db.prepare('PRAGMA index_info(idx_runtime_goal_evidence_source_event)').all()
      .sort((a, b) => a.seqno - b.seqno)
      .map((row) => row.name),
    ['goal_id', 'source_event_id'],
    'evidence source identity must be goal-scoped',
  );
});

test('second boot safely migrates the legacy global source-event index to goal scope', () => {
  db.exec(`
    DROP INDEX idx_runtime_goal_evidence_source_event;
    CREATE UNIQUE INDEX idx_runtime_goal_evidence_source_event
      ON ctm_runtime_goal_evidence(source_event_id);
  `);
  ctmDb.closeDb({ checkpointMode: 'NONE' });
  ctmDb.initDb(dbPath);
  db = ctmDb.getDomainDb('core');
  store = new RuntimeGoalStore(db, { clock: () => now });
  assert.deepEqual(
    db.prepare('PRAGMA index_info(idx_runtime_goal_evidence_source_event)').all()
      .sort((a, b) => a.seqno - b.seqno)
      .map((row) => row.name),
    ['goal_id', 'source_event_id'],
  );
});

// Cancelling a durable goal through the real
// CTM HTTP path (POST /api/internal/runtime-goals/:id/cancel) never used to
// close the ctm_runtime_turns row the goal was holding open -- see
// lib/runtime-turn-completion.js's closeTerminalGoalRuntimeTurns. This exercises
// the ACTUAL API path (createRuntimeGoalApi
// -> RuntimeGoalStore.cancelGoal -> publishGoalChange -> onGoalChanged),
// with onGoalChanged wired exactly the way server.js wires it, against the
// same real temp SQLite DB this file's beforeEach already sets up.

function terminalTurnAdmission(overrides = {}) {
  return {
    goalId: 'goal-1',
    ctmSessionId: 'session-1',
    sourceRuntimeTurnId: 'turn-source-1',
    currentActivationTurnId: 'turn-source-1',
    contract: {
      contractVersion: 1,
      objectiveText: 'Update app.js.',
      objectiveHash: 'hash-1',
      mode: 'mutation',
      requirements: [],
      residualText: [],
      explicitVerificationCommands: [],
      createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-source-1', inputId: 'input-1' },
    },
    expectedVersion: 0,
    idempotencyKey: 'admit-1',
    ...overrides,
  };
}

async function terminalTurnListen(api) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!await api.handle(req, res, url)) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('cancelling a goal through the real HTTP cancel route closes the runtime turn a different request left open', async (t) => {
  const admitted = store.createOrResume(terminalTurnAdmission());
  // The turn was left 'open' by the ORIGINAL request (runtimeTurnDbStatusForCompletion
  // keeps it open while the goal is active) -- this is the exact row the bug leaves stranded.
  ctmDb.upsertRuntimeTurn({
    ctmSessionId: 'session-1',
    turnId: 'turn-source-1',
    agentSessionId: 'agent-1',
    status: 'open',
    openedAtMs: 1_000,
    closedAtMs: 0,
  });
  assert.equal(ctmDb.getRuntimeTurn('session-1', 'turn-source-1').status, 'open');

  const api = createRuntimeGoalApi({
    store,
    token: 'secret',
    onGoalChanged: async ({ sessionId, goal }) => {
      closeTerminalGoalRuntimeTurns(ctmDb, sessionId, goal, { logger: console });
    },
  });
  const server = await terminalTurnListen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 'session-1', 'content-type': 'application/json' };

  const response = await testFetch(`${server.url}/api/internal/runtime-goals/goal-1/cancel`, {
    method: 'POST', headers,
    body: JSON.stringify({ expectedVersion: admitted.version, idempotencyKey: 'cancel-1' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).goal.status, 'cancelled');

  const closedTurn = ctmDb.getRuntimeTurn('session-1', 'turn-source-1');
  assert.notEqual(closedTurn.status, 'open', 'the turn must no longer be stuck open after the goal that owned it is cancelled');
  assert.ok(closedTurn.closedAtMs > 0, 'closedAtMs must be set, not left at 0 forever');
});

test('idempotency: cancelling twice (replay) does not reopen or re-touch the already-closed turn', async (t) => {
  const admitted = store.createOrResume(terminalTurnAdmission());
  ctmDb.upsertRuntimeTurn({
    ctmSessionId: 'session-1', turnId: 'turn-source-1', agentSessionId: 'agent-1',
    status: 'open', openedAtMs: 1_000, closedAtMs: 0,
  });
  let closeCalls = 0;
  const api = createRuntimeGoalApi({
    store, token: 'secret',
    onGoalChanged: async ({ sessionId, goal }) => {
      closeCalls += 1;
      closeTerminalGoalRuntimeTurns(ctmDb, sessionId, goal, { logger: console });
    },
  });
  const server = await terminalTurnListen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 'session-1', 'content-type': 'application/json' };

  await testFetch(`${server.url}/api/internal/runtime-goals/goal-1/cancel`, {
    method: 'POST', headers, body: JSON.stringify({ expectedVersion: admitted.version, idempotencyKey: 'cancel-once' }),
  });
  const afterFirst = ctmDb.getRuntimeTurn('session-1', 'turn-source-1');
  assert.ok(afterFirst.closedAtMs > 0);

  // Exact idempotency-key replay: the store returns the same committed goal without a new version.
  const replay = await testFetch(`${server.url}/api/internal/runtime-goals/goal-1/cancel`, {
    method: 'POST', headers, body: JSON.stringify({ expectedVersion: admitted.version, idempotencyKey: 'cancel-once' }),
  });
  assert.equal(replay.status, 200);
  assert.equal(closeCalls, 2, 'onGoalChanged runs again on the replay (publishGoalChange has no idempotency of its own)');

  const afterReplay = ctmDb.getRuntimeTurn('session-1', 'turn-source-1');
  assert.equal(afterReplay.closedAtMs, afterFirst.closedAtMs, 'the already-closed row must not be re-touched');
  assert.equal(afterReplay.status, afterFirst.status);
});

test('a goal still active is not closed (only a terminal goal closes its turn)', async (t) => {
  store.createOrResume(terminalTurnAdmission());
  ctmDb.upsertRuntimeTurn({
    ctmSessionId: 'session-1', turnId: 'turn-source-1', agentSessionId: 'agent-1',
    status: 'open', openedAtMs: 1_000, closedAtMs: 0,
  });
  const api = createRuntimeGoalApi({
    store, token: 'secret',
    onGoalChanged: async ({ sessionId, goal }) => {
      closeTerminalGoalRuntimeTurns(ctmDb, sessionId, goal, { logger: console });
    },
  });
  const server = await terminalTurnListen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 'session-1', 'content-type': 'application/json' };

  // pause is a non-terminal transition (goal can still resume).
  await testFetch(`${server.url}/api/internal/runtime-goals/goal-1/pause`, { method: 'POST', headers, body: '{}' });

  const turn = ctmDb.getRuntimeTurn('session-1', 'turn-source-1');
  assert.equal(turn.status, 'open');
  assert.equal(turn.closedAtMs, 0);
});
