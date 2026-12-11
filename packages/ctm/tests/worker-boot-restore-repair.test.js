'use strict';
// @test-inputs: ../lib/model-proxy/request-budget-store.js ../lib/session-create/delegate-worker/parts/02-retire-worker.js ../lib/session-create/worker-continuation.js
// After a CTM restart a delegated worker whose process survived in its session host is not in
// the session map until boot adoption reaches it. In that window a lead's status read called
// repairExitedWorkerRow, which saw "no session" and stamped the row terminal -- while the worker kept
// running and appending admit/complete records to its request-budget journal. request-budget-store's
// read() then refused every record after that terminal, so a later resume failed with
// worker_budget_storage_error. These cases pin both halves: the store tolerates the too-early
// terminal, and the repair gate refuses to call a not-yet-adopted worker lost.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequestBudgetStore, buildTerminalRecord, readTaskLedger } = require('../lib/model-proxy/request-budget-store');

// The admit record's limits object. Spell it out rather than require request-budget.js so this file's
// declared inputs stay the three files above (the store validates these fields itself).
const LIMITS = Object.freeze({
  revision: 'exec-profile-v1', maxProviderRequests: 128, maxOutputTokensTotal: 256000,
  maxOutputTokensPerRequest: 16384, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000,
});

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp19-boot-repair-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const admit = (requestId, at) => ({ type: 'admit', requestId, generation: 1, reservation: 4096, deadlineAt: at + 60000, limits: LIMITS, at });
const complete = (requestId, at) => ({
  type: 'complete', requestId, generation: 1, at, status: 200, stop: 'end_turn', outputTokens: 10,
  completedToolCalls: 0, visibleTextBytes: 5, streamIntegrity: 'complete', durationMs: 10, outputCapSource: null,
});
const stop = (at) => ({ type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 2, used: 2, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at });

test('WB-1 (incident shape): a premature terminal is dropped and the generation reads on', async (t) => {
  const dataDir = tempDir(t);
  const ctmSessionId = crypto.randomUUID();
  const identity = { ctmSessionId, generation: 1 };
  const store = createRequestBudgetStore({ identity, dataDir });

  await store.append(admit('1-1', 1000));
  await store.append(complete('1-1', 1001));
  // The boot-time repair stamped this generation terminal while its process was still alive.
  await store.append(buildTerminalRecord({
    generation: 1, at: 1002, unit: 'request', turns: 3, providerRequests: 1, outputTokens: -1, durationMs: 5,
    status: 'report_ready', limits: { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 0, deadlineMs: 1800000 },
  }));
  await store.append(admit('1-2', 1003));
  await store.append(complete('1-2', 1004));
  await store.append(stop(1005));

  const records = await store.read();
  assert.equal(records.filter((record) => record.type === 'terminal').length, 0, 'the too-early terminal is dropped');
  assert.deepEqual(records.filter((record) => record.type === 'admit').map((record) => record.requestId), ['1-1', '1-2']);
  assert.equal(records.filter((record) => record.type === 'stop').length, 1, 'the stop that followed is kept');

  const ledger = await readTaskLedger({ ctmSessionId, dataDir });
  assert.equal(ledger.priorRequests, 2, 'both admits are counted');
  assert.equal(ledger.generations[0].terminalStatus, null, 'the generation reads as never finalized');
});

test('WB-2: a completion of a never-admitted request after a terminal still fails read()', async (t) => {
  const dataDir = tempDir(t);
  const store = createRequestBudgetStore({ identity: { ctmSessionId: crypto.randomUUID(), generation: 1 }, dataDir });

  await store.append(admit('1-1', 1000));
  await store.append(buildTerminalRecord({ generation: 1, at: 1001, unit: 'request', status: 'failed' }));
  await store.append(complete('1-9', 1002));

  await assert.rejects(() => store.read(), /invalid record/);
});

// --- The repair gate in 02-retire-worker.js. The helpers come from the worker-retention
// split (withTempDataDir/makeFakeDb/writeReport/makeDeps) and the delegate-worker entry is bound on
// that split's state, exactly as tests/worker-retention.test/init/01.js binds it. ---
const retentionState = require('./worker-retention.test/state');
retentionState.delegateWorker = require('../lib/session-create/delegate-worker');
const bindCold = require('./worker-retention.test/parts/01-bind-cold');

test('WB-3 (repair gate): while boot restore is unsettled, a missing session repairs nothing', async (t) => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    bindCold.writeReport(dataDir, id);
    retentionState.delegateWorker.configure({
      ...bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] }),
      bootRestoreSettled: () => false,
    });

    assert.equal(retentionState.delegateWorker.repairExitedWorkerRow(id), null, 'not adopted yet is not lost');
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_status, '', 'the row is not stamped terminal before adoption ends');
    assert.equal(row.terminal_at, '');
  });
});

test('WB-3 (repair gate): once boot restore has settled, the same read repairs the row lost', async (t) => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    bindCold.writeReport(dataDir, id);
    retentionState.delegateWorker.configure({
      ...bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] }),
      bootRestoreSettled: () => true,
    });

    assert.equal(retentionState.delegateWorker.repairExitedWorkerRow(id), 'lost');
    await retentionState.delegateWorker._terminalJournalSettled();
    assert.equal(db.getWorkerSession(id).terminal_status, 'report_ready');
  });
});

// --- The refusal names the store's own reason. Reuses the delegate-worker-status-truth
// continuation fixture (its proxiedContinuationFixture drives the real resume path to the ledger
// read); the test binds the three state fields that fixture's split expects, exactly as
// tests/delegate-worker-status-truth.test/init/01.js does. ---
const statusState = require('./delegate-worker-status-truth.test/state');
statusState.createWorkerContinuation = require('../lib/session-create/worker-continuation').createWorkerContinuation;
statusState.createRequestBudgetStore = require('../lib/model-proxy/request-budget-store').createRequestBudgetStore;
statusState.WorkerStreamObserver = require('../lib/worker-turn-counter').WorkerStreamObserver;
const statusFixture = require('./delegate-worker-status-truth.test/parts/01-continuation-fixture');

test('WB-4 (error surfaced): a corrupt journal names the store reason in the refusal', async (t) => {
  const fixture = await statusFixture.proxiedContinuationFixture(t, {
    journals: [{ generation: 1, requests: 5, outputTokens: 10, endLease: 1, leaseCeiling: 4 }],
  });
  // A malformed JSON line is the corrupt-journal shape the store's read() rejects.
  fs.writeFileSync(path.join(fixture.dir, 'worker-request-budgets', `${fixture.id}.1.jsonl`), 'not-json\n', { mode: 0o600 });

  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'wp19-corrupt-journal', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_budget_storage_error');
  assert.equal(result.http_status, 409);
  assert.match(result.message, /malformed record/, 'the refusal carries the store\'s own reason');
});
