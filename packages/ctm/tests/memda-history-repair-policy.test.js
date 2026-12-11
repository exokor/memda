'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  HistoryRepairPolicy,
  HistoryRepairCooldown,
  HistoryRepairBudget,
  HistoryRepairDeferralLogger,
} = require('../lib/memda-history-repair-policy');

test('standing repair re-arms after a clean drain and ages repeated pressure deferrals', () => {
  const policy = new HistoryRepairPolicy({
    standingIntervalMs: 60_000,
    busyIntervalMs: 250,
    random: () => 0.5,
  });

  assert.equal(policy.requestClass(), 'background');
  assert.equal(policy.recordSuccess({ complete: true }), 60_000);
  assert.equal(policy.recordSuccess({ complete: false }), 250);

  const deferred = { code: 'CTM_LOAD_PRESSURE_DEFERRED' };
  assert.equal(policy.recordError(deferred, 1_000).count, 1);
  // Pass `now` matching the synthetic recordError clock — requestClass() with no args
  // defaults to the REAL Date.now(), which would read the age against these
  // millisecond-scale fake timestamps as hours old and escalate prematurely.
  assert.equal(policy.requestClass(1_000), 'background');
  assert.equal(policy.recordError(new Error('unrelated failure'), 1_500).count, 2);
  assert.equal(policy.requestClass(1_500), 'background');
  assert.equal(policy.recordError(deferred, 1_750).count, 3);
  policy.recordSuccess({ complete: false });
  assert.equal(policy.recordError(deferred, 2_000).count, 1);
  policy.recordError(deferred, 2_000);
  const third = policy.recordError(deferred, 4_000);
  assert.equal(third.count, 3);
  assert.equal(third.ageMs, 2_000);
  assert.equal(third.nextDelayMs, 20_000);
  // 3 consecutive deferrals escalate the next dispatch out of 'background' —
  // the fix for the starved sweep described above (n=7 deferrals,
  // ~4.5min, never escalated, only logged-and-discarded).
  assert.equal(policy.requestClass(4_000), 'bulk');

  policy.recordSuccess({ complete: true });
  assert.equal(policy.requestClass(), 'background');
});

test('requestClass escalates background -> bulk -> interactive with deferral count', () => {
  const policy = new HistoryRepairPolicy({ random: () => 0.5 });
  const deferred = { code: 'CTM_LOAD_PRESSURE_DEFERRED' };
  const previousFlag = process.env.CTM_REPAIR_AGING;
  delete process.env.CTM_REPAIR_AGING;
  try {
    assert.equal(policy.requestClass(), 'background');
    policy.recordError(deferred, 1_000);
    policy.recordError(deferred, 1_001);
    // All requestClass() calls below pass `now` close to the recordError timestamps
    // (real elapsed ms, well under the 5min age threshold) so only deferredCount drives
    // the ladder here — see the dedicated age-based test for the age path.
    assert.equal(policy.requestClass(1_001), 'background');
    policy.recordError(deferred, 1_002);
    assert.equal(policy.deferredCount, 3);
    assert.equal(policy.requestClass(1_002), 'bulk');
    policy.recordError(deferred, 1_003);
    policy.recordError(deferred, 1_004);
    assert.equal(policy.requestClass(1_004), 'bulk');
    policy.recordError(deferred, 1_005);
    assert.equal(policy.deferredCount, 6);
    assert.equal(policy.requestClass(1_005), 'interactive');

    // recordSuccess resets deferredCount, so the escalation drops back to background.
    policy.recordSuccess({ complete: true });
    assert.equal(policy.deferredCount, 0);
    assert.equal(policy.requestClass(), 'background');
  } finally {
    if (previousFlag === undefined) delete process.env.CTM_REPAIR_AGING;
    else process.env.CTM_REPAIR_AGING = previousFlag;
  }
});

test('age-based escalation to interactive after 5 minutes of deferral (count-based clock only — the policy has no injected clock, so this drives requestClass(now) directly rather than wall time)', () => {
  const policy = new HistoryRepairPolicy({ random: () => 0.5 });
  const deferred = { code: 'CTM_LOAD_PRESSURE_DEFERRED' };
  const previousFlag = process.env.CTM_REPAIR_AGING;
  delete process.env.CTM_REPAIR_AGING;
  try {
    // recordError's `Number(now) || Date.now()` fallback treats 0 as falsy, so a
    // literal 0 timestamp here would silently substitute the real wall clock — use a
    // non-zero base instead (same convention every other case in this suite follows).
    policy.recordError(deferred, 1_000);
    // Only 1 deferral (below the count-3 threshold), but requestClass is asked with a
    // `now` more than 5 minutes after firstDeferredAt: age alone must escalate to
    // 'interactive' per the ladder ("deferredCount >= 6 OR deferral age > 5 min").
    assert.equal(policy.requestClass(1_000 + 5 * 60 * 1000 + 1), 'interactive');
    assert.equal(policy.requestClass(1_000 + 4 * 60 * 1000), 'background');
  } finally {
    if (previousFlag === undefined) delete process.env.CTM_REPAIR_AGING;
    else process.env.CTM_REPAIR_AGING = previousFlag;
  }
});

test('CTM_REPAIR_AGING=0 pins requestClass to the old constant regardless of deferral state', () => {
  const policy = new HistoryRepairPolicy({ random: () => 0.5 });
  const deferred = { code: 'CTM_LOAD_PRESSURE_DEFERRED' };
  const previousFlag = process.env.CTM_REPAIR_AGING;
  process.env.CTM_REPAIR_AGING = '0';
  try {
    for (let i = 0; i < 8; i += 1) policy.recordError(deferred, i * 1000);
    assert.equal(policy.deferredCount, 8);
    assert.equal(policy.requestClass(10 * 60 * 1000), 'background');
  } finally {
    if (previousFlag === undefined) delete process.env.CTM_REPAIR_AGING;
    else process.env.CTM_REPAIR_AGING = previousFlag;
  }
});

test('repair budget caps attempts per session and expires them by window', () => {
  const budget = new HistoryRepairBudget({ maxAttempts: 2, windowMs: 1_000 });
  assert.equal(budget.consume('session-a', 1_000), true);
  assert.equal(budget.consume('session-a', 1_100), true);
  assert.equal(budget.consume('session-a', 1_200), false);
  assert.equal(budget.consume('session-b', 1_200), true);
  assert.equal(budget.remaining('session-a', 2_101), 2);
});

test('cooldown is not consumed until dispatch success is recorded', () => {
  const cooldown = new HistoryRepairCooldown({ cooldownMs: 60_000 });
  assert.equal(cooldown.eligible('session-a', 1_000), true);
  assert.equal(cooldown.eligible('session-a', 2_000), true);
  assert.equal(cooldown.recordDispatchSuccess('session-a', 2_000), true);
  assert.equal(cooldown.eligible('session-a', 3_000), false);
});

test('read-trigger cooldown admits one repair per session per minute', () => {
  const cooldown = new HistoryRepairCooldown({ cooldownMs: 60_000 });
  assert.equal(cooldown.claim('session-a', 1_000), true);
  assert.equal(cooldown.claim('session-a', 59_999), false);
  assert.equal(cooldown.claim('session-b', 59_999), true);
  assert.equal(cooldown.claim('session-a', 61_000), true);
});

test('read-trigger cooldown remains bounded during a burst of distinct sessions', () => {
  const cooldown = new HistoryRepairCooldown({ cooldownMs: 60_000, maxEntries: 16 });
  for (let index = 0; index < 40; index += 1) {
    assert.equal(cooldown.claim(`session-${index}`, 1_000 + index), true);
  }
  assert.equal(cooldown.claimedAt.size, 16);
  assert.equal(cooldown.claim('session-39', 2_000), false);
  assert.equal(cooldown.claim('session-0', 2_000), true);
});

test('HistoryRepairDeferralLogger rate-limits per key, budget-exhausted-style keys always fire on a fresh key', () => {
  const logger = new HistoryRepairDeferralLogger({ intervalMs: 5 * 60 * 1000 });
  assert.equal(logger.shouldLog('repair_cooldown\0sess-a', 1_000), true, 'first occurrence always logs');
  assert.equal(logger.shouldLog('repair_cooldown\0sess-a', 1_500), false, 'same key inside the window is suppressed');
  assert.equal(logger.shouldLog('repair_cooldown\0sess-a', 1_000 + 5 * 60 * 1000 + 1), true, 'window elapsed re-arms');
  // A distinct reason or a distinct session is a distinct key — not rate-limited against
  // an unrelated key's timer.
  assert.equal(logger.shouldLog('repair_already_scheduled\0sess-a', 1_500), true);
  assert.equal(logger.shouldLog('repair_cooldown\0sess-b', 1_500), true);
});

test('server.js wires cooldown/already-scheduled through the rate-limited logger and always warns on budget exhaustion', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // repair_cooldown and repair_already_scheduled route through the shared rate-limiter —
  // these must never be a bare unconditional console.warn (that reintroduces the noise
  // the rate limiter exists to avoid).
  assert.match(server, /_logMemdaProjectionRepairDeferralRateLimited\(id, 'repair_already_scheduled'\)/);
  assert.match(server, /_logMemdaProjectionRepairDeferralRateLimited\(id, 'repair_cooldown'\)/);
  assert.match(server, /new HistoryRepairDeferralLogger\(/);
  // repair_budget_exhausted is rare and terminal for the session for the rest of the
  // budget window — requires it warns every time, not rate-limited.
  const budgetBlock = server.slice(
    server.indexOf("report({ status: 'deferred', error: 'repair_budget_exhausted' });") - 400,
    server.indexOf("report({ status: 'deferred', error: 'repair_budget_exhausted' });"),
  );
  assert.match(budgetBlock, /console\.warn\(`\[memda-history\] repair budget exhausted/);
  assert.doesNotMatch(budgetBlock, /_logMemdaProjectionRepairDeferralRateLimited/);
});

test('the DB-owner repair operation preserves an explicit forced reproject', () => {
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  const operation = worker.slice(
    worker.indexOf("case 'repairMemdaHistoryProjectionManifests':"),
    worker.indexOf("case 'getCtmPromptPurgeReadiness':"),
  );
  assert.match(operation, /force:\s*payload\.force === true/);
});

test('client reprojection has an acknowledged, budgeted background dispatch contract', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // 'memda-history-reproject' moved out of server.js's switch
  // into lib/ws/memda-control.js (handleMemdaHistoryReproject) -- the result payload's
  // `type` now lives there; the scheduler it calls into (_scheduleMemdaProjectionRepair)
  // stays in server.js.
  const wsMemdaControl = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'memda-control.js'), 'utf8');
  assert.match(wsMemdaControl, /type:\s*'memda-history-reproject-result'/);
  assert.match(server, /requestClass:\s*'background'/);
  assert.match(server, /_memdaProjectionRepairBudget\.consume\(id\)/);
  assert.match(server, /_memdaProjectionRepairCooldown\.recordDispatchSuccess\(id\)/);
  assert.match(server, /recordProjectionRepair\(status\)/);
});

test('full-array history reads use an off-thread projection probe before serving rows', () => {
  // shard S16: the full-array projection probe lives in _memdaRowHistoryForCtmId, moved to
  // lib/memda-row-history.js; read server.js plus that module (deps prefix stripped).
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-row-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/") /* shard S16: moved Memda row-history cluster */;
  assert.match(server, /telemetryReason:\s*'memda-history-full-array-projection-probe'/);
  assert.match(server, /if \(!projectionProbe\?\.__miss\) await _handleMemdaProjectionReadResult\(id, projectionProbe\)/);
});

test('live submit reports v2 change identity without row-generation repair state', () => {
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  const start = worker.indexOf("case 'appendMemdaUserRow':");
  const end = worker.indexOf("case 'catchUpTranscriptFiles':", start);
  const block = worker.slice(start, end);
  assert.match(block, /changedStableKeys/);
  assert.match(block, /stableKey/);
  assert.doesNotMatch(block, /rowGeneration|priorProjection|extendProjectionManifest/);
});

// The Memda `model-change` handler answers
// the requesting socket with an explicit per-request verdict, so the picker never keeps a model
// the server did not accept. Drives the real handler through lib/ws-router's dispatchWs.
test('Memda model-change replies model-change-result ok:true after the preference persisted, echoing client_request_id', async () => {
  const wsControl = require('../lib/ws/memda-control');
  const { dispatchWs } = require('../lib/ws-router');
  const persisted = [];
  let failWith = null;
  wsControl.configure({
    _persistMemdaSessionModelPreference: async (session, msg) => {
      if (failWith) throw new Error(failWith);
      persisted.push([session.id, msg.model_id, msg.source, msg.pinned]);
    },
  });
  wsControl.register();
  const sent = [];
  const ctx = {
    ws: { readyState: 1 },
    send: (payload) => sent.push(JSON.parse(payload)),
    getSession: (id) => (id === 'w1' ? { id, type: 'memda' } : null),
  };

  await dispatchWs(ctx, { type: 'model-change', id: 'w1', model_id: 'kimi-k2.6', client_request_id: 'req-1' });
  assert.deepEqual(persisted, [['w1', 'kimi-k2.6', 'user', true]]);
  assert.deepEqual(sent, [{ type: 'model-change-result', id: 'w1', client_request_id: 'req-1', ok: true }]);

  // An old client sends no client_request_id: the verdict still goes out, with null.
  sent.length = 0;
  await dispatchWs(ctx, { type: 'model-change', id: 'w1', model_id: '' });
  assert.deepEqual(sent, [{ type: 'model-change-result', id: 'w1', client_request_id: null, ok: true }]);

  // Persist failure: the legacy toast stays for old clients, followed by the failing verdict.
  sent.length = 0;
  failWith = 'disk full';
  await dispatchWs(ctx, { type: 'model-change', id: 'w1', model_id: 'kimi-k2.6', client_request_id: 'req-2' });
  assert.deepEqual(sent, [
    { type: 'toast', level: 'error', message: 'Could not save Memda model preference: disk full' },
    { type: 'model-change-result', id: 'w1', client_request_id: 'req-2', ok: false, error: 'disk full' },
  ]);

  // A closed socket gets nothing and the handler does not throw.
  sent.length = 0;
  ctx.ws.readyState = 3;
  await dispatchWs(ctx, { type: 'model-change', id: 'w1', model_id: 'x', client_request_id: 'req-3' });
  assert.deepEqual(sent, []);
});
