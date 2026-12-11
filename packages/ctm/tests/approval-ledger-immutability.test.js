'use strict';

// Broker eviction must never re-open a
// terminal ledger row.
//
// lib/approval-broker.js evicts terminal episodes after episodeTtlMs (60s).
// lib/pty-approval-scheduler.js derived its recurrence suffix from
// `broker.get(baseEpisodeKey)` alone, so once the in-memory episode was gone
// the SAME approvalId `pty:<sid>:<promptId>:<gen>` was reused — and
// lib/runtime-approval-store-v2.js's ON CONFLICT … DO UPDATE would have
// flipped the terminal row back to pending. Two halves, both asserted here:
//   (a) the store refuses to downgrade a terminal row, on the insert-conflict
//       path as well as elsewhere;
//   (b) the scheduler asks the LEDGER (not the evicting in-memory broker)
//       whether the base approvalId is already terminal, and suffixes when it
//       is, so a genuine recurrence gets its own new row.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const runtimeApprovalV2 = require('../lib/runtime-approval-store-v2');
const { schedulePtyApproval } = require('../lib/pty-approval-scheduler');

function fixtureDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_runtime_approvals (
      approval_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      turn_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      ${runtimeApprovalV2.SCHEMA_COLUMNS_SQL}
      requested_at_ms INTEGER NOT NULL,
      resolved_at_ms INTEGER DEFAULT 0,
      terminal_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL
    );
  `);
  return db;
}

function value(overrides = {}) {
  return {
    approvalId: 'pty:sess-i2:prompt-i2:0',
    ctmSessionId: 'sess-i2',
    agentSessionId: '',
    turnId: '',
    status: 'approved',
    episodeKey: 'pty:sess-i2:codex:prompt-i2:0',
    providerRequestIdsDigest: 'digest',
    actionHash: 'a'.repeat(16),
    phase: 'terminal',
    outcome: 'approved',
    policyDecision: 'allow',
    deliveryState: 'sent',
    deliveryAttemptId: 'attempt-1',
    deliveryReasonCode: 'same_prompt',
    preflightAttempts: 1,
    maxAttempts: 3,
    nextRetryAtMs: 0,
    actionSurface: 'none',
    processGeneration: 0,
    sequence: 4,
    requestedAtMs: 1000,
    resolvedAtMs: 2000,
    terminalAtMs: 2000,
    ...overrides,
  };
}

test('the insert-conflict path never downgrades a terminal row back to pending', () => {
  const db = fixtureDb();
  const upsert = db.prepare(runtimeApprovalV2.UPSERT_SQL);

  upsert.run(...runtimeApprovalV2.upsertArgs(value(), 2000));
  const before = db.prepare('SELECT * FROM ctm_runtime_approvals WHERE approval_id = ?').get('pty:sess-i2:prompt-i2:0');
  assert.equal(before.phase, 'terminal');
  assert.equal(before.status, 'approved');

  // The exact write a post-eviction re-open would make: same approvalId, a
  // fresh (higher-sequence) pending episode.
  upsert.run(...runtimeApprovalV2.upsertArgs(value({
    status: 'pending',
    phase: 'received',
    outcome: 'none',
    deliveryState: 'not_attempted',
    deliveryReasonCode: '',
    sequence: 99,
    resolvedAtMs: 0,
    terminalAtMs: 0,
  }), 3000));

  const after = db.prepare('SELECT * FROM ctm_runtime_approvals WHERE approval_id = ?').get('pty:sess-i2:prompt-i2:0');
  assert.equal(after.phase, 'terminal', 'a terminal row is immutable');
  assert.equal(after.status, 'approved');
  assert.equal(after.outcome, 'approved');
  assert.equal(after.delivery_state, 'sent');
  assert.equal(after.sequence, 4, 'not even the sequence advances');
  db.close();
});

function schedulerDeps(overrides = {}) {
  const requests = [];
  return {
    requests,
    deps: {
      broker: {
        // The post-eviction world: the in-memory episode is GONE.
        get: () => null,
        processReceipt: async (request) => {
          requests.push(request);
          return {
            episode: {
              episodeKey: request.episodeKey,
              approvalId: request.approvalId,
              outcome: 'undelivered',
              delivery: { state: 'not_attempted', reasonCode: 'approval_deadline_exceeded' },
            },
            joined: false,
          };
        },
      },
      humanInputGeneration: () => 0,
      currentProviderInteraction: async () => ({ unavailable: true, evidenceCode: 'prompt_not_stable' }),
      sendApprovalKeystroke: async () => ({ sent: false, refusedBeforeWrite: true }),
      getProvider: () => null,
      validateTransitionResult: () => false,
      issueApprovalWriteLease: () => ({ id: 'lease' }),
      breaker: null,
      ...overrides,
    },
  };
}

const INPUT = {
  sessionId: 'sess-i2',
  session: { id: 'sess-i2' },
  context: { providerId: 'codex' },
  headlessWorker: null,
  broadcastFn: () => {},
  decisionPayload: { decidedBy: 'test' },
  options: { interaction: { providerId: 'codex', promptId: 'prompt-i2', approval: { options: [] } }, optionIndex: -1 },
};

test('with no in-memory episode, a LEDGER-terminal approvalId still gets a recurrence suffix', async () => {
  const probed = [];
  const { requests, deps } = schedulerDeps({
    isPersistedTerminal: (approvalId) => { probed.push(approvalId); return true; },
  });
  await schedulePtyApproval(INPUT, deps);

  assert.deepEqual(probed, ['pty:sess-i2:prompt-i2:0'],
    'the scheduler asks the ledger about the BASE approvalId, not the suffixed one');
  assert.equal(requests.length, 1);
  assert.notEqual(requests[0].approvalId, 'pty:sess-i2:prompt-i2:0',
    'the terminal row must never be reused — a recurrence gets its own approvalId');
  assert.match(requests[0].approvalId, /^pty:sess-i2:prompt-i2:0:[a-z0-9]+-[a-z0-9]+$/);
  assert.match(requests[0].episodeKey, /^pty:sess-i2:codex:prompt-i2:0:[a-z0-9]+-[a-z0-9]+$/);
  assert.equal(
    requests[0].approvalId.slice('pty:sess-i2:prompt-i2:0'.length),
    requests[0].episodeKey.slice('pty:sess-i2:codex:prompt-i2:0'.length),
    'approvalId and episodeKey carry the SAME recurrence suffix',
  );
});

test('a ledger that reports not-terminal keeps the base approvalId (no gratuitous recurrence)', async () => {
  const { requests, deps } = schedulerDeps({ isPersistedTerminal: () => false });
  await schedulePtyApproval(INPUT, deps);
  assert.equal(requests[0].approvalId, 'pty:sess-i2:prompt-i2:0');
  assert.equal(requests[0].episodeKey, 'pty:sess-i2:codex:prompt-i2:0');
});

test('a ledger probe that throws degrades to the pre-fix behaviour, never blocks the delivery', async () => {
  const { requests, deps } = schedulerDeps({
    isPersistedTerminal: () => { throw new Error('db unavailable'); },
  });
  const result = await schedulePtyApproval(INPUT, deps);
  assert.equal(requests[0].approvalId, 'pty:sess-i2:prompt-i2:0');
  assert.equal(result.verified, false);
});

test('shadow-backed delivery uses the server approval ID instead of inventing a pty row', async () => {
  const { requests, deps } = schedulerDeps({ isPersistedTerminal: () => false });
  await schedulePtyApproval({ ...INPUT, options: { ...INPUT.options, runtimeEpisodeIdentity: Object.freeze({
    approvalId: 'shadow:episode:new', sessionId: 'sess-i2', fingerprint: 'prompt-i2', providerId: 'codex',
  }) } }, deps);
  assert.deepEqual(requests.map(request => request.approvalId), ['shadow:episode:new']);
  assert.deepEqual(requests.map(request => request.episodeKey), ['shadow:episode:new']);
});

test('shadow-backed delivery rejects mismatched identities before broker/write work', async () => {
  for (const [identity, isPersistedTerminal] of [
    [{ approvalId: 'shadow:episode:mismatch', sessionId: 'sess-i2', fingerprint: 'other', providerId: 'codex' }, () => false],
    [{ approvalId: 'shadow:episode:mismatch', sessionId: 'other-session', fingerprint: 'prompt-i2', providerId: 'codex' }, () => false],
    [{ approvalId: 'shadow:episode:mismatch', sessionId: 'sess-i2', fingerprint: 'prompt-i2', providerId: 'other-provider' }, () => false],
    [{ approvalId: 'pty:wrong', sessionId: 'sess-i2', fingerprint: 'prompt-i2', providerId: 'codex' }, () => false],
    [{ approvalId: 'shadow:episode:mismatch', sessionId: 'sess-i2', fingerprint: '', providerId: 'codex' }, () => false],
    [{ approvalId: 'shadow:episode:mismatch', sessionId: 'sess-i2', fingerprint: 'prompt-i2', providerId: '' }, () => false],
  ]) {
    const { requests, deps } = schedulerDeps({ isPersistedTerminal });
    const result = await schedulePtyApproval({ ...INPUT, options: { ...INPUT.options, runtimeEpisodeIdentity: Object.freeze(identity) } }, deps);
    assert.equal(result.reasonCode, 'revalidation_mismatch');
    assert.equal(requests.length, 0);
  }
});

// A supplied identity whose ledger row is already terminal is
// a DEAD identity, not a revalidation mismatch — its own reason code, and an
// always-non-null, releasable episode the caller hands to
// shadowApprovalEpisodes.releaseTerminal() so the dead identity is evicted
// from the registry instead of being re-supplied forever.
test('shadow-backed delivery rejects a ledger-terminal identity with its own reason code and a releasable episode', async () => {
  const identity = Object.freeze({ approvalId: 'shadow:episode:old', sessionId: 'sess-i2', fingerprint: 'prompt-i2', providerId: 'codex' });
  const { requests, deps } = schedulerDeps({ isPersistedTerminal: () => true });
  const result = await schedulePtyApproval({ ...INPUT, options: { ...INPUT.options, runtimeEpisodeIdentity: identity } }, deps);
  assert.equal(result.reasonCode, 'runtime_episode_terminal');
  assert.equal(result.status, 'runtime_episode_terminal');
  assert.equal(result.transition.status, 'terminal');
  assert.equal(result.transition.evidenceCode, 'runtime_episode_terminal');
  assert.equal(requests.length, 0);
  assert.ok(result.episode, 'a releasable episode must always be returned');
  assert.equal(result.episode.phase, 'terminal');
  assert.equal(result.episode.delivery.state, 'not_attempted', 'no prior broker episode exists here');
});

test('shadow-backed delivery fails closed when its terminal probe is unavailable or throws', async () => {
  const identity = Object.freeze({ approvalId: 'shadow:episode:probe', sessionId: 'sess-i2', fingerprint: 'prompt-i2', providerId: 'codex' });
  for (const isPersistedTerminal of [null, () => { throw new Error('db unavailable'); }]) {
    const { requests, deps } = schedulerDeps({ isPersistedTerminal });
    const result = await schedulePtyApproval({ ...INPUT, options: { ...INPUT.options, runtimeEpisodeIdentity: identity } }, deps);
    assert.equal(result.reasonCode, 'runtime_episode_unverified');
    assert.equal(result.status, 'runtime_episode_unverified');
    assert.equal(result.transition.status, 'unknown');
    assert.equal(result.transition.evidenceCode, 'runtime_episode_unverified');
    assert.ok(result.episode, 'a releasable episode must always be returned');
    assert.equal(result.episode.phase, 'terminal');
    assert.equal(requests.length, 0);
  }
});

test('shadow-backed terminal broker episode does no work and a fresh server episode gets a new key', async () => {
  const old = Object.freeze({ approvalId: 'shadow:episode:old', sessionId: 'sess-i2', fingerprint: 'prompt-i2', providerId: 'codex' });
  const prior = { phase: 'terminal', approvalId: old.approvalId };
  const blocked = schedulerDeps({ isPersistedTerminal: () => false });
  blocked.deps.broker.get = () => prior;
  const oldResult = await schedulePtyApproval({ ...INPUT, options: { ...INPUT.options, runtimeEpisodeIdentity: old } }, blocked.deps);
  assert.equal(oldResult.reasonCode, 'runtime_episode_terminal');
  assert.equal(oldResult.episode, prior, 'the existing in-memory episode is returned as-is, never rewritten');
  assert.equal(blocked.requests.length, 0);

  const fresh = Object.freeze({ ...old, approvalId: 'shadow:episode:fresh' });
  const next = schedulerDeps({ isPersistedTerminal: () => false });
  await schedulePtyApproval({ ...INPUT, options: { ...INPUT.options, runtimeEpisodeIdentity: fresh } }, next.deps);
  assert.deepEqual(next.requests.map(request => [request.approvalId, request.episodeKey]), [['shadow:episode:fresh', 'shadow:episode:fresh']]);
});
