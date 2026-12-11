'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createApprovalEpisode,
  reduceApprovalEpisode,
} = require('../lib/approval-episode-v2');
const {
  APPROVAL_EPISODE_EVENTS,
  EPISODE_STATUS,
  recordApprovalEpisodeEvent,
  sweepStalePtyEpisodes,
} = require('../lib/runtime-approval-recorder');

function advance(state, type, patch = {}) {
  const result = reduceApprovalEpisode(state, {
    type,
    sequence: state.sequence + 1,
    atMs: 100 + state.sequence + 1,
    ...patch,
  });
  assert.equal(result.ok, true, result.violation);
  return result.state;
}

function episode() {
  return createApprovalEpisode({
    approvalId: 'approval-v2-1',
    episodeKey: 'codex:request-v2-1',
    ctmSessionId: 'session-v2-1',
    provider: 'codex',
    providerRequestIds: ['request-v2-1'],
    actionHash: 'b'.repeat(32),
    requestedAtMs: 100,
    processGeneration: 4,
  });
}

function fakeDb() {
  const calls = [];
  return {
    calls,
    appendRuntimeEvent: async payload => {
      calls.push(['appendRuntimeEvent', payload]);
      return { ...payload, eventId: payload.eventId || 'episode-event' };
    },
    upsertRuntimeApproval: async payload => {
      calls.push(['upsertRuntimeApproval', payload]);
      return payload;
    },
  };
}

test('approval episode telemetry has one closed causal vocabulary', () => {
  assert.deepEqual(APPROVAL_EPISODE_EVENTS, [
    'approval_episode_opened',
    'approval_policy_decided',
    'approval_preflight_sampled',
    'approval_delivery_attempted',
    'approval_provider_resolved',
    'approval_manual_review_started',
    'approval_episode_terminal',
    'approval_compatibility_observation',
  ]);
});

test('policy allow persists pending episode truth and never projects approved', async () => {
  let state = advance(episode(), 'admit');
  state = advance(state, 'policy_decided', { decision: 'allow', trace: ['rule_allow'] });
  const db = fakeDb();
  const result = await recordApprovalEpisodeEvent(db, 'approval_policy_decided', state, {
    reasonCode: 'rule_allow',
    latencyMs: 18,
  });

  const [eventCall, approvalCall] = db.calls;
  assert.equal(eventCall[0], 'appendRuntimeEvent');
  assert.equal(eventCall[1].type, 'approval_episode');
  assert.equal(eventCall[1].payload.event, 'approval_policy_decided');
  assert.equal(eventCall[1].payload.policyDecision, 'allow');
  assert.equal(approvalCall[0], 'upsertRuntimeApproval');
  assert.equal(approvalCall[1].status, 'pending');
  assert.equal(approvalCall[1].phase, 'policy_decided');
  assert.equal(approvalCall[1].outcome, 'none');
  assert.equal(approvalCall[1].deliveryState, 'not_attempted');
  assert.equal(result.record.status, 'pending');
});

test('provider accepted resolution persists approved only with acknowledged delivery', async () => {
  let state = advance(episode(), 'admit');
  state = advance(state, 'policy_decided', { decision: 'allow' });
  state = advance(state, 'delivery_started', { attemptId: 'attempt-v2-1' });
  state = advance(state, 'delivery_result', { deliveryState: 'sent', reasonCode: 'rpc_written' });
  state = advance(state, 'provider_resolved', { resolution: 'accepted', reasonCode: 'server_request_resolved' });
  const db = fakeDb();
  await recordApprovalEpisodeEvent(db, 'approval_episode_terminal', state, {
    reasonCode: 'server_request_resolved',
  });
  const approval = db.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(approval.status, 'approved');
  assert.equal(approval.phase, 'terminal');
  assert.equal(approval.outcome, 'approved');
  assert.equal(approval.deliveryState, 'acknowledged');
  assert.equal(approval.deliveryAttemptId, 'attempt-v2-1');
  assert.ok(approval.terminalAtMs > 0);
});

test('episode recorder redacts free text and persists request identity only as a digest', async () => {
  const state = episode();
  const db = fakeDb();
  await recordApprovalEpisodeEvent(db, 'approval_episode_opened', state, {
    reasonCode: 'Bearer secret-value',
    evidenceCode: 'https://private.example/path',
    providerRequestId: 'provider-request-secret',
  });
  const event = db.calls[0][1].payload;
  assert.doesNotMatch(JSON.stringify(event), /secret-value|private\.example|provider-request-secret/);
  assert.match(event.providerRequestIdDigest, /^[a-f0-9]{16}$/);
  assert.equal(event.reasonCode, '[REDACTED]');
  assert.equal(event.evidenceCode, '[REDACTED]');
});

test('unknown episode event names fail closed before owner writes', async () => {
  const db = fakeDb();
  await assert.rejects(
    recordApprovalEpisodeEvent(db, 'approval_magic_success', episode()),
    { code: 'CTM_APPROVAL_EPISODE_EVENT_INVALID' },
  );
  assert.deepEqual(db.calls, []);
});

test('runtime approval schema and monotonic writes carry every V2 truth field', () => {
  const source = [
    require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js'))),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'runtime-approval-store-v2.js'), 'utf8'),
  ].join('\n');
  for (const column of [
    'episode_key', 'provider_request_ids_digest', 'action_hash', 'phase', 'outcome',
    'policy_decision', 'delivery_state', 'delivery_attempt_id', 'delivery_reason_code',
    'preflight_attempts', 'max_attempts', 'next_retry_at_ms', 'action_surface',
    'process_generation', 'sequence', 'terminal_at_ms',
  ]) {
    assert.match(source, new RegExp(`\\b${column}\\b`), column);
  }
  assert.match(source, /idx_ctm_runtime_approvals_episode_active/);
  assert.match(source, /ctm_runtime_approvals\.phase = 'terminal'/);
  assert.match(source, /excluded\.sequence > ctm_runtime_approvals\.sequence/);
});

// ---------------------------------------------------------------------------
// Ledger honesty — unavailable/interrupted/provider_failed must never collapse
// into 'cancelled'.
// ---------------------------------------------------------------------------

test('EPISODE_STATUS never collapses undelivered/interrupted/failed into cancelled', () => {
  assert.deepEqual(EPISODE_STATUS, {
    approved: 'approved',
    denied: 'denied',
    expired: 'expired',
    superseded: 'superseded',
    cancelled: 'cancelled',
    unavailable: 'undelivered',
    interrupted: 'interrupted',
    provider_failed: 'failed',
  });
});

test('an unavailable episode is stored status=undelivered', async () => {
  let state = advance(episode(), 'admit');
  state = advance(state, 'policy_decided', { decision: 'allow' });
  state = advance(state, 'unavailable', { reasonCode: 'headless_writes_pending' });
  const db = fakeDb();
  await recordApprovalEpisodeEvent(db, 'approval_episode_terminal', state, {
    reasonCode: 'headless_writes_pending',
  });
  const approval = db.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(approval.outcome, 'unavailable');
  assert.equal(approval.status, 'undelivered');
  assert.notEqual(approval.status, 'cancelled');
});

test('interrupted and provider_failed episodes get their own distinct status', async () => {
  let interrupted = advance(episode(), 'admit');
  interrupted = advance(interrupted, 'policy_decided', { decision: 'allow' });
  interrupted = advance(interrupted, 'interrupt', { reasonCode: 'session_closed' });
  const interruptedDb = fakeDb();
  await recordApprovalEpisodeEvent(interruptedDb, 'approval_episode_terminal', interrupted, {
    reasonCode: 'session_closed',
  });
  const interruptedApproval = interruptedDb.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(interruptedApproval.outcome, 'interrupted');
  assert.equal(interruptedApproval.status, 'interrupted');

  let failed = advance(episode(), 'admit');
  failed = advance(failed, 'policy_decided', { decision: 'allow' });
  failed = advance(failed, 'provider_failed', { reasonCode: 'provider_error' });
  const failedDb = fakeDb();
  await recordApprovalEpisodeEvent(failedDb, 'approval_episode_terminal', failed, {
    reasonCode: 'provider_error',
  });
  const failedApproval = failedDb.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(failedApproval.outcome, 'provider_failed');
  assert.equal(failedApproval.status, 'failed');
});

test('a still-cancelled episode is unaffected: status stays cancelled', async () => {
  let state = advance(episode(), 'admit');
  state = advance(state, 'policy_decided', { decision: 'allow' });
  state = advance(state, 'cancel', { reasonCode: 'human_dismissed' });
  const db = fakeDb();
  await recordApprovalEpisodeEvent(db, 'approval_episode_terminal', state, { reasonCode: 'human_dismissed' });
  const approval = db.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(approval.status, 'cancelled');
});

test('existing readers of status=\'pending\' are unaffected by the remap', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(
    source,
    /listPendingApprovals: sessionId => dbModule\.listRuntimeApprovals\(sessionId, \{ status: 'pending', limit: 100 \}\)/,
  );
});

// ---------------------------------------------------------------------------
// sweepStalePtyEpisodes — terminalize pty: episodes orphaned by a
// gone session or a superseded process generation, via the normal recorder
// seam (never a raw UPDATE).
// ---------------------------------------------------------------------------

function ptyRow(overrides = {}) {
  return {
    approvalId: 'pty:session-a:prompt-1:2',
    ctmSessionId: 'session-a',
    episodeKey: 'pty:session-a:prompt-1',
    actionHash: 'a'.repeat(16),
    processGeneration: 2,
    phase: 'awaiting_evidence',
    policyDecision: 'allow',
    deliveryState: 'not_sent',
    deliveryAttemptId: '',
    deliveryReasonCode: 'headless_writes_pending',
    actionSurface: 'none',
    requestedAtMs: 1000,
    updatedAtMs: 1000,
    preflightAttempts: 2,
    maxAttempts: 3,
    nextRetryAtMs: 0,
    sequence: 3,
    ...overrides,
  };
}

// Mimics the real db-owner-client seam: the list read moved off-thread
// (see lib/memda-permission-reconcile-read.js), so sweepStalePtyEpisodes now
// takes pre-read `rows` instead of calling dbModule.listNonTerminalPtyRuntimeApprovals
// itself. nonTerminalRows(db) reproduces exactly what that read used to return —
// terminalizing a row through upsertRuntimeApproval makes it invisible on the
// next nonTerminalRows() call, the same mechanism that makes the real sweeper
// (worker read -> main-thread rows -> sweep) idempotent across ticks.
function fakeSweepDb(rows) {
  const store = new Map(rows.map(row => [row.approvalId, { ...row }]));
  const calls = [];
  return {
    calls,
    store,
    appendRuntimeEvent: async (payload) => {
      calls.push(['appendRuntimeEvent', payload]);
      return { ...payload, eventId: payload.eventId || 'sweep-event' };
    },
    upsertRuntimeApproval: async (payload) => {
      calls.push(['upsertRuntimeApproval', payload]);
      const existing = store.get(payload.approvalId) || {};
      const merged = { ...existing, ...payload };
      store.set(payload.approvalId, merged);
      return merged;
    },
  };
}

function nonTerminalRows(db) {
  return [...db.store.values()].filter(row => row.phase !== 'terminal');
}

test('sweeper terminalizes a pty row whose session is gone, reasonCode process_gone', async () => {
  const db = fakeSweepDb([ptyRow({ approvalId: 'pty:gone-1:p1:2', ctmSessionId: 'gone-1' })]);
  const result = await sweepStalePtyEpisodes(db, {
    rows: nonTerminalRows(db),
    liveSessionIds: new Set(),
    processGeneration: new Map(),
    now: 5000,
  });
  assert.equal(result.terminalized, 1);
  assert.deepEqual(result.errors, []);

  const approvalCall = db.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(approvalCall.phase, 'terminal');
  assert.equal(approvalCall.outcome, 'cancelled');
  assert.equal(approvalCall.status, 'cancelled');

  const eventCall = db.calls.find(([name]) => name === 'appendRuntimeEvent')[1];
  assert.equal(eventCall.payload.reasonCode, 'process_gone');
  assert.equal(eventCall.payload.event, 'approval_episode_terminal');
});

test('sweeper is idempotent: a rerun terminalizes zero rows', async () => {
  const db = fakeSweepDb([ptyRow({ approvalId: 'pty:gone-2:p1:2', ctmSessionId: 'gone-2' })]);
  const opts = { liveSessionIds: new Set(), processGeneration: new Map(), now: 5000 };
  const first = await sweepStalePtyEpisodes(db, { ...opts, rows: nonTerminalRows(db) });
  assert.equal(first.terminalized, 1);
  const second = await sweepStalePtyEpisodes(db, { ...opts, now: 6000, rows: nonTerminalRows(db) });
  assert.equal(second.examined, 0);
  assert.equal(second.terminalized, 0);
});

test('sweeper terminalizes a pty row whose process generation is stale', async () => {
  const db = fakeSweepDb([ptyRow({ approvalId: 'pty:live-1:p1:1', ctmSessionId: 'live-1', processGeneration: 1 })]);
  const result = await sweepStalePtyEpisodes(db, {
    rows: nonTerminalRows(db),
    liveSessionIds: new Set(['live-1']),
    processGeneration: new Map([['live-1', 2]]),
    now: 5000,
  });
  assert.equal(result.terminalized, 1);
  const approvalCall = db.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(approvalCall.outcome, 'cancelled');
});

test('sweeper leaves a live session at its current process generation alone', async () => {
  const db = fakeSweepDb([ptyRow({ approvalId: 'pty:live-2:p1:3', ctmSessionId: 'live-2', processGeneration: 3 })]);
  const result = await sweepStalePtyEpisodes(db, {
    rows: nonTerminalRows(db),
    liveSessionIds: new Set(['live-2']),
    processGeneration: new Map([['live-2', 3]]),
    now: 5000,
  });
  assert.equal(result.terminalized, 0);
  assert.equal(db.calls.length, 0);
});

test('sweeper never touches shadow:/memda: rows even if returned by a misbehaving reader', async () => {
  const db = fakeSweepDb([ptyRow({ approvalId: 'shadow:not-pty:1', ctmSessionId: 'gone-3' })]);
  const result = await sweepStalePtyEpisodes(db, {
    rows: nonTerminalRows(db),
    liveSessionIds: new Set(),
    processGeneration: new Map(),
    now: 5000,
  });
  assert.equal(result.terminalized, 0);
  assert.equal(db.calls.length, 0);
});

// Fix round (code review): a row that fails validation must be reported (bounded
// fields only) and must not stop the sweep of the remaining rows.
test('sweeper reports exactly once for a row that fails validation and keeps sweeping the rest', async () => {
  const invalidRow = ptyRow({
    approvalId: 'pty:gone-invalid:p1:2',
    ctmSessionId: 'gone-invalid',
    episodeKey: '', // fails validateApprovalEpisode's episode_key_invalid check
  });
  const validRow = ptyRow({ approvalId: 'pty:gone-valid:p2:2', ctmSessionId: 'gone-valid' });
  const db = fakeSweepDb([invalidRow, validRow]);
  const reports = [];
  const result = await sweepStalePtyEpisodes(db, {
    rows: nonTerminalRows(db),
    liveSessionIds: new Set(),
    processGeneration: new Map(),
    now: 5000,
    report: (entry) => reports.push(entry),
  });

  // the invalid row failed, but the valid row still got terminalized
  assert.equal(result.examined, 2);
  assert.equal(result.terminalized, 1);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].error, /episode_reconstruction_invalid:episode_key_invalid/);

  // report() was called exactly once, with a bounded entry: an 8-char session
  // prefix (never the full session id) and a closed reasonCode — no error
  // message, no prompt text.
  assert.equal(reports.length, 1);
  assert.deepEqual(Object.keys(reports[0]).sort(), ['reasonCode', 'sessionPrefix']);
  assert.equal(reports[0].sessionPrefix, 'gone-inv');
  assert.equal(reports[0].sessionPrefix.length, 8);
  assert.equal(reports[0].reasonCode, 'episode_reconstruction_invalid:episode_key_invalid');

  const approvalCall = db.calls.find(([name]) => name === 'upsertRuntimeApproval')[1];
  assert.equal(approvalCall.approvalId, 'pty:gone-valid:p2:2');
});

test('sweeper works with no report callback supplied (report is optional)', async () => {
  const invalidRow = ptyRow({ approvalId: 'pty:gone-noreport:p1:2', ctmSessionId: 'gone-noreport', episodeKey: '' });
  const db = fakeSweepDb([invalidRow]);
  const result = await sweepStalePtyEpisodes(db, {
    rows: nonTerminalRows(db),
    liveSessionIds: new Set(),
    processGeneration: new Map(),
    now: 5000,
  });
  assert.equal(result.terminalized, 0);
  assert.equal(result.errors.length, 1);
});
