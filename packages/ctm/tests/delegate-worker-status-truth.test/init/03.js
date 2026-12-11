'use strict';
const S = require('../state');
const pcontinuationFixture = require('../parts/01-continuation-fixture');
// The module's own "this payload is final" test, so the pin is the wait-facing verdict
// rather than a copy of the terminal-status set.
const obs = require('../../../lib/session-create/worker-observability');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');



test('unknown workspace baseline suppresses a no-change advisory and keeps diff measurements unknown', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-progress-unknown-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const unknown = { scope: 'workspace', atMs: 1000, filesChanged: null, linesAdded: null, linesRemoved: null, untrackedFiles: null, fingerprint: null, error: 'git_measurement_failed' };
  const runtime = { generation: 1, progress: { generations: [{ generation: 1, baseline: unknown, current: unknown, advisories: [] }], event_receipts: [] } };
  let workerRow = {
    ctm_session_id: id, generation: 1, agent: 'claude', route_alias: 'route-x', model: 'm1',
    parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'claude', route: 'route-x', model: 'm1' }), runtime_json: JSON.stringify(runtime),
  };
  const session = { _exitCode: null, _workerTurnCounter: { count: 50, lastActivityAt: 10, terminal: null, throttledAt: 0, contextTokens: null, peakContextTokens: null, compactions: [], finalText: '', providerThreadId: '', toolCounts: {}, readToolCalls: 0, bashCalls: 0 } };
  const events = [];
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }),
    captureWorkerProgress: async () => unknown,
    publishWorkerEvent: (event) => events.push(event),
  });
  const result = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 1000 });
  assert.equal(result.progress.baseline_changed, null);
  assert.equal(result.progress.lines_added, null);
  assert.deepEqual(result.advisories, []);
  assert.equal(events.some((event) => event.kind === 'advisory'), false);
});

test('late progress cannot undo a terminal receipt, and status receipts are scoped to the active generation', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-progress-terminal-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const before = { scope: 'workspace', atMs: 10, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'before' };
  const terminal = { receipt_id: `${id}:2:terminal:terminal`, kind: 'terminal', generation: 2, at_ms: 20 };
  const priorGeneration = { receipt_id: `${id}:1:terminal:terminal`, kind: 'terminal', generation: 1, at_ms: 5 };
  let workerRow = {
    ctm_session_id: id, generation: 2, agent: 'claude', route_alias: 'route-x', model: 'm1',
    parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'claude', route: 'route-x', model: 'm1' }),
    runtime_json: JSON.stringify({ generation: 2, exitCode: 0, event_receipts: [priorGeneration, terminal], progress: { generations: [{ generation: 2, baseline: before, current: before, advisories: [] }] } }),
  };
  const session = { _exitCode: 0, _workerGeneration: 2, _workerTurnCounter: { count: 2, lastActivityAt: 2, terminal: { ok: true }, throttledAt: 0, contextTokens: null, peakContextTokens: null, compactions: [], finalText: '', providerThreadId: '', toolCounts: {}, readToolCalls: 0, bashCalls: 0 } };
  const db = {
    getAgentSessionByCtmId: () => ({ agent_role: 'worker' }), getWorkerSession: () => workerRow,
    updateWorkerSession: (_id, patch) => { workerRow = { ...workerRow, ...patch }; },
  };
  let captureFingerprint = 'after';
  S.delegateWorker.configure({ ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }), dbModule: db,
    captureWorkerProgress: async (_cwd, { now }) => ({ ...before, atMs: now(), fingerprint: captureFingerprint }) });
  const status = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 30 });
  assert.equal(status.receipt_state, 'terminal');
  assert.deepEqual(status.event_receipts.map((item) => item.generation), [2, 2]);
  assert.ok(JSON.parse(workerRow.runtime_json).event_receipts.some((item) => item.generation === 1), 'durable receipt history retains prior generations');

  captureFingerprint = 'before';
  session._workerProgressCache = null;
  await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 6000 });
  const progressEvents = JSON.parse(workerRow.runtime_json).event_receipts.filter((item) => item.generation === 2 && item.kind === 'progress');
  assert.equal(progressEvents.length, 2, 'A→B→A is two distinct observations even though the fingerprint repeats');

  const gen3Started = { receipt_id: `${id}:3:started:started`, kind: 'started', generation: 3, at_ms: 40 };
  workerRow = { ...workerRow, generation: 3, runtime_json: JSON.stringify({ generation: 3, event_receipts: [priorGeneration, terminal, gen3Started], progress: { generations: [{ generation: 3, baseline: before, current: before, advisories: [] }] } }) };
  session._exitCode = null;
  session._workerGeneration = 3;
  session._workerProgressCache = null;
  captureFingerprint = 'before';
  const next = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 50 });
  assert.equal(next.receipt_state, 'started');
  assert.deepEqual(next.event_receipts.map((item) => item.generation), [3]);
});

test('status skips progress persistence when the post-capture generation reread fails', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-progress-reread-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const progress = { generations: [{ generation: 1, baseline: null, current: null, advisories: [] }] };
  const nextProgress = { generations: [{ generation: 1, baseline: null, current: null, advisories: [] }, { generation: 2, baseline: null, current: null, advisories: [] }] };
  let workerRow = {
    ctm_session_id: id, generation: 1, agent: 'claude', route_alias: 'route-x', model: 'm1',
    report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'claude', route: 'route-x', model: 'm1' }),
    runtime_json: JSON.stringify({ generation: 1, progress, event_receipts: [] }),
  };
  let reads = 0;
  let writes = 0;
  const db = {
    getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
    getWorkerSession: () => {
      reads++;
      if (reads === 3) {
        workerRow = { ...workerRow, generation: 2, runtime_json: JSON.stringify({ generation: 2, progress: nextProgress, event_receipts: [{ kind: 'started', generation: 2 }] }) };
        throw new Error('injected reread failure');
      }
      return workerRow;
    },
    updateWorkerSession: () => { writes++; },
  };
  const session = { _exitCode: null, _workerGeneration: 1, _workerTurnCounter: { count: 1, lastActivityAt: 1, terminal: null, throttledAt: 0, contextTokens: null, peakContextTokens: null, compactions: [], finalText: '', providerThreadId: '', toolCounts: {}, readToolCalls: 0, bashCalls: 0 } };
  S.delegateWorker.configure({ ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }), dbModule: db,
    captureWorkerProgress: async () => ({ scope: 'workspace', atMs: 10, filesChanged: 1, linesAdded: 1, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'stale' }) });
  const result = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 10 });
  assert.equal(result.generation, 2);
  assert.equal(writes, 0, 'the stale generation did not overwrite the continuation receipt');
  assert.equal(JSON.parse(workerRow.runtime_json).generation, 2);
});

test('status exposes resolved harness/profile and safe receipt metadata from the durable recipe', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-worker-receipt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const receipt = {
    kind: 'started', at_ms: 5, worker_id: id, parent_ctm_session_id: '', parent_resolution: 'unresolved',
    generation: 1, model: 'glm-model', route: 'route-x', harness: 'codex-cli', worker_profile: 'implementation',
    evidence: { scope: 'workspace', fingerprint: 'evidence-hash' },
  };
  const workerRow = {
    ctm_session_id: id, generation: 1, agent: 'codex', route_alias: 'route-x', model: 'glm-model',
    parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd: dataDir, agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation', route: 'route-x', model: 'glm-model' }),
    runtime_json: JSON.stringify({ generation: 1, workerEvents: [receipt], event_receipts: [receipt], progress: { generations: [] } }),
  };
  const session = { _exitCode: null, _workerTurnCounter: new S.WorkerStreamObserver({ agent: 'codex' }) };
  S.delegateWorker.configure({ ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }) });
  const result = S.delegateWorker.getWorkerStatus(id);
  assert.equal(result.harness, 'codex-cli');
  assert.equal(result.worker_profile, 'implementation');
  assert.equal(result.receipt_state, 'started');
  assert.deepEqual(result.event_receipts, [receipt]);
});

test('markWorkerTerminal stamps session._workerTerminalAt, keeping an already-persisted terminal_at', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-terminal-at-'));
  try {
    const id = crypto.randomUUID();
    const session = { id, agentRole: 'worker' };
    let workerRow = { ctm_session_id: id, generation: 1, agent: 'claude', created_at: '2026-10-10T00:00:00.000Z', terminal_at: '', terminal_status: '', failure_json: '', launch_json: '', runtime_json: '' };
    S.delegateWorker.configure({
      ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }),
      dbModule: { getAgentSessionByCtmId: () => ({ agent_role: 'worker' }), getWorkerSession: () => workerRow, updateWorkerSession: (_i, patch) => { workerRow = { ...workerRow, ...patch }; return true; } },
    });
    assert.equal(session._workerTerminalAt, undefined);
    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'exited', now: () => 1790000000000 });
    const first = new Date(1790000000000).toISOString();
    assert.equal(session._workerTerminalAt, first);
    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'exited', now: () => 1790000099999 });
    assert.equal(session._workerTerminalAt, first, 'a second call keeps the persisted value');
  } finally {
    // Join markWorkerTerminal's fire-and-forget sentinel/journal writes before tearing the world down.
    await S.delegateWorker._terminalJournalSettled();
    S.delegateWorker._resetRetentionTimersForTest();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('markWorkerTerminal journals exactly one terminal record per generation and the receipt carries terminal_code/extension', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-terminal-journal-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const published = [];
  const nowMs = 1790000000000;
  let workerRow = {
    ctm_session_id: id, generation: 1, agent: 'claude', created_at: new Date(nowMs - 60000).toISOString(),
    terminal_at: '', terminal_status: '', failure_json: '',
    launch_json: JSON.stringify({ executionProfile: { values: { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 } } }),
    runtime_json: JSON.stringify({ generation: 1, turns: 12, requestBudget: { requestCount: 5, knownOutputTokens: 777 }, lease: { generation: 1, lease: 3, ceiling: 4, renewals: [] } }),
  };
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
    dbModule: {
      getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
      getWorkerSession: () => workerRow,
      updateWorkerSession: (_id, patch) => { workerRow = { ...workerRow, ...patch }; return true; },
    },
    publishWorkerEvent: (receipt) => published.push(receipt),
  });
  const failure = { source: 'stream', class: 'budget', code: 'worker_request_limit', message: 'limit', budget: { kind: 'worker_request_limit', limit: 128, used: 128, unit: 'request', lease: 4, lease_ceiling: 4, reason: 'ceiling' } };
  S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs });
  S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs + 5 });
  await S.delegateWorker._terminalJournalSettled();

  const records = await S.createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1 }, dataDir }).read();
  assert.equal(records.length, 1, 'second markWorkerTerminal appends nothing');
  const last = records[records.length - 1];
  assert.equal(last.type, 'terminal');
  assert.equal(last.unit, 'turn');
  assert.equal(last.status, 'failed');
  assert.equal(last.failureClass, 'budget');
  assert.equal(last.terminalCode, 'worker_request_limit');
  assert.equal(last.extension, 4, "the journal's extension field is the generation's final lease");
  assert.equal(last.turns, 12);
  assert.equal(last.providerRequests, 5);
  assert.equal(last.outputTokens, 777);
  assert.equal(last.durationMs, 60000);
  assert.deepEqual(last.limits, { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 });
  const terminalReceipts = published.filter((r) => r && r.kind === 'terminal');
  assert.ok(terminalReceipts.length >= 1);
  assert.equal(terminalReceipts[0].evidence.terminal_code, 'worker_request_limit');
  assert.equal(terminalReceipts[0].evidence.lease, 4);
  assert.equal(terminalReceipts[0].evidence.lease_ceiling, 4);
  assert.equal(terminalReceipts[0].evidence.budget_reason, 'ceiling');
  assert.equal('next_extension' in terminalReceipts[0].evidence, false);
});

// A terminal stamp belongs to the generation its retry chain began in.
// The historical defect re-read a successor row after SQLITE_BUSY/LOCKED without carrying
// the original generation, then labelled its terminal receipt/sentinel/journal as that successor.
// These cases drive the actual retry and real temp I/O with a deterministic row transition.
//
// The world below is an in-memory injected row world -- it is NOT a SQL, actual-resume or
// crash proof, and it does not touch the deferred stop-record read, a generation CAS, or the
// writer close/revoke policy.
test('a delayed terminal-stamp retry cannot stamp a successor generation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Record every armed delay: the production first retry is the 100 ms hop (retry 0), and a
  // landed stamp's retirement timer is 4 h -- told apart by delay, never guessed.
  const armedDelays = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => { armedDelays.push(delay); return realSetTimeout(fn, delay, ...rest); });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-terminal-retry-generation-'));
  try {
    const id = crypto.randomUUID();
    const published = [];
    const nowMs = 1790000000000;
    const failure = { source: 'stream', class: 'budget', code: 'worker_request_limit', message: 'limit', budget: { kind: 'worker_request_limit', limit: 128, used: 128, unit: 'request', lease: 4, lease_ceiling: 4, reason: 'ceiling' } };
    const generation1Runtime = JSON.stringify({ generation: 1, turns: 12, requestBudget: { requestCount: 5, knownOutputTokens: 777 }, lease: { generation: 1, lease: 3, ceiling: 4, renewals: [] } });
    const generation2Runtime = JSON.stringify({ generation: 2, turns: 1, requestBudget: { requestCount: 0, knownOutputTokens: 0 }, lease: { generation: 2, lease: 1, ceiling: 4, renewals: [] } });
    let workerRow = {
      ctm_session_id: id, generation: 1, agent: 'claude', created_at: new Date(nowMs - 60000).toISOString(),
      terminal_at: '', terminal_status: '', failure_json: '',
      launch_json: JSON.stringify({ executionProfile: { values: { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 } } }),
      runtime_json: generation1Runtime,
    };
    const terminalWrites = [];        // every TERMINAL patch attempt (busy or applied)
    const appliedTerminalPatches = []; // only the attempts whose write landed
    S.delegateWorker.configure({
      ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
      dbModule: {
        getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
        // A copy per read: the stamp's own `row = { ...row, ...patch }` must never alias this world's row.
        getWorkerSession: () => ({ ...workerRow }),
        updateWorkerSession: (_workerId, patch) => {
          if (patch && 'terminal_at' in patch) {
            terminalWrites.push(patch);
            if (terminalWrites.length === 1) throw Object.assign(new Error('fixture busy'), { code: 'SQLITE_BUSY' });
            appliedTerminalPatches.push(patch);
          }
          workerRow = { ...workerRow, ...patch };
          return true;
        },
      },
      publishWorkerEvent: (receipt) => published.push(receipt),
    });

    // The exit path begins the terminal stamp while generation 1 is current; its one write is busy.
    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs });
    assert.equal(terminalWrites.length, 1, 'the exit path made exactly one terminal write attempt');
    assert.equal(appliedTerminalPatches.length, 0, 'the busy write applied nothing');
    assert.equal(workerRow.terminal_at, '', 'nothing is stamped while the write lock is busy');
    assert.equal(workerRow.terminal_status, '');
    assert.equal(workerRow.failure_json, '');
    assert.deepEqual(armedDelays, [100], 'the retry is parked on the production 100 ms first-retry delay');
    assert.equal(published.filter((r) => r && r.kind === 'terminal').length, 0, 'a busy stamp publishes no terminal receipt');

    // A resume replaces the row before the parked retry fires: generation 2, empty terminal
    // fields, and its own generation-2 runtime.
    workerRow = { ...workerRow, generation: 2, terminal_at: '', terminal_status: '', failure_json: '', runtime_json: generation2Runtime };
    const successorSnapshot = { ...workerRow };

    // Tick the production first-retry delay after the row advances.
    t.mock.timers.tick(100);
    await S.delegateWorker._terminalJournalSettled();

    // Collect the real generation-1/2 journal records, the real sentinel (if any), the
    // current row and the published receipts into ONE test-owned observation before the first
    // assertion, so the failure names the whole picture instead of only its first symptom.
    // This world is an in-memory injected row plus real temp-dir I/O -- NOT a SQL, actual-resume
    // or crash proof.
    const sentinelPath = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
    const successorRecords = await S.createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 2 }, dataDir }).read();
    const generation1Records = await S.createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1 }, dataDir }).read();
    const observation = {
      terminalWriteAttempts: terminalWrites.length,
      appliedTerminalPatches: appliedTerminalPatches.length,
      successorRow: {
        generation: workerRow.generation, terminal_at: workerRow.terminal_at,
        terminal_status: workerRow.terminal_status, failure_json: workerRow.failure_json,
        runtime_json: workerRow.runtime_json,
      },
      successorRowUnchanged: JSON.stringify(workerRow) === JSON.stringify(successorSnapshot),
      terminalReceipts: published.filter((r) => r && r.kind === 'terminal')
        .map((r) => ({ kind: r.kind, generation: r.generation, status: r.status })),
      terminalSentinel: fs.existsSync(sentinelPath) ? JSON.parse(fs.readFileSync(sentinelPath, 'utf8')) : null,
      generation1JournalRecords: generation1Records.length,
      generation2JournalRecords: successorRecords.length,
    };
    assert.deepEqual(observation, {
      terminalWriteAttempts: 1,
      appliedTerminalPatches: 0,
      successorRow: { generation: 2, terminal_at: '', terminal_status: '', failure_json: '', runtime_json: generation2Runtime },
      successorRowUnchanged: true,
      terminalReceipts: [],
      terminalSentinel: null,
      generation1JournalRecords: 0,
      generation2JournalRecords: 0,
    }, 'in-memory row world + real temp-dir I/O: a parked retry leaves the successor generation with no write attempt, no receipt, no sentinel and no journal record');

    assert.equal(terminalWrites.length, 1, 'no terminal write is attempted for a successor generation');
    assert.equal(appliedTerminalPatches.length, 0, 'no successful terminal patch lands after the row advanced');
    assert.equal(workerRow.terminal_at, '', 'the successor row is never stamped');
    assert.equal(workerRow.terminal_status, '');
    assert.equal(workerRow.failure_json, '');
    assert.equal(workerRow.runtime_json, generation2Runtime, "the successor generation's runtime_json is untouched");
    assert.deepEqual({ ...workerRow }, successorSnapshot, 'the successor row is exactly the snapshot taken before the tick');
    assert.equal(published.filter((r) => r && r.kind === 'terminal').length, 0, 'the successor generation gets no terminal receipt');
    assert.equal(fs.existsSync(sentinelPath), false, 'no terminal sentinel for the successor generation');
    assert.equal(successorRecords.length, 0, 'the successor generation journal carries no terminal record');
    assert.equal(generation1Records.length, 0, 'the generation the stamp began in has no terminal record either -- nothing landed');
  } finally {
    // One cleanup hook: drain the parked fake retry if the body stopped before ticking it, join
    // the tracked journal/sentinel writes, drop the retention timers, then remove only this
    // world's temp dir. Never runAll() -- a landed stamp's 4 h retirement timer is re-armed off
    // the fixed injected now, so only a bounded 100 ms tick is ever safe.
    t.mock.timers.tick(100);
    await S.delegateWorker._terminalJournalSettled();
    S.delegateWorker._resetRetentionTimersForTest();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Control: the identical busy-first world WITHOUT the generation advance. The same real
// 100 ms retry must still land exactly once -- proving the RED above is the stale-generation
// claim and not the retry path itself going missing.
test('Control: a same-generation busy retry still lands exactly once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const armedDelays = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => { armedDelays.push(delay); return realSetTimeout(fn, delay, ...rest); });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-terminal-retry-same-generation-'));
  try {
    const id = crypto.randomUUID();
    const published = [];
    const nowMs = 1790000000000;
    const failure = { source: 'stream', class: 'budget', code: 'worker_request_limit', message: 'limit', budget: { kind: 'worker_request_limit', limit: 128, used: 128, unit: 'request', lease: 4, lease_ceiling: 4, reason: 'ceiling' } };
    const generation1Runtime = JSON.stringify({ generation: 1, turns: 12, requestBudget: { requestCount: 5, knownOutputTokens: 777 }, lease: { generation: 1, lease: 3, ceiling: 4, renewals: [] } });
    let workerRow = {
      ctm_session_id: id, generation: 1, agent: 'claude', created_at: new Date(nowMs - 60000).toISOString(),
      terminal_at: '', terminal_status: '', failure_json: '',
      launch_json: JSON.stringify({ executionProfile: { values: { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 } } }),
      runtime_json: generation1Runtime,
    };
    const terminalWrites = [];
    const appliedTerminalPatches = [];
    const terminalGuards = [];
    S.delegateWorker.configure({
      ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
      dbModule: {
        getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
        getWorkerSession: () => ({ ...workerRow }),
        updateWorkerSession: (_workerId, patch, guard) => {
          if (patch && 'terminal_at' in patch) {
            terminalGuards.push(guard);
            terminalWrites.push(patch);
            if (terminalWrites.length === 1) throw Object.assign(new Error('fixture busy'), { code: 'SQLITE_BUSY' });
            appliedTerminalPatches.push(patch);
          }
          workerRow = { ...workerRow, ...patch };
          return true;
        },
      },
      publishWorkerEvent: (receipt) => published.push(receipt),
    });

    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs });
    assert.equal(terminalWrites.length, 1, 'the exit path made exactly one terminal write attempt');
    assert.equal(appliedTerminalPatches.length, 0, 'the busy write applied nothing');
    assert.equal(workerRow.terminal_at, '', 'nothing is stamped while the write lock is busy');
    assert.deepEqual(armedDelays, [100], 'the retry is parked on the production 100 ms first-retry delay');
    assert.deepEqual(terminalGuards, [{ expectedGeneration: 1 }],
      'the caller wires the original generation into the actual storage mutation');

    t.mock.timers.tick(100);
    await S.delegateWorker._terminalJournalSettled();

    assert.equal(terminalWrites.length, 2, 'the busy retry re-ran the stamp exactly once');
    assert.equal(appliedTerminalPatches.length, 1, 'exactly one terminal patch landed');
    assert.deepEqual(terminalGuards, [{ expectedGeneration: 1 }, { expectedGeneration: 1 }],
      'every retry keeps the same out-of-band storage predicate');
    const [patch] = appliedTerminalPatches;
    assert.equal(patch.terminal_at, new Date(nowMs).toISOString(), 'the retry stamps the terminal_at it was asked with');
    assert.equal(patch.terminal_status, 'failed');
    assert.equal(patch.failure_json, JSON.stringify(failure));
    assert.equal(workerRow.terminal_at, new Date(nowMs).toISOString());
    assert.equal(workerRow.terminal_status, 'failed');
    assert.equal(workerRow.failure_json, JSON.stringify(failure));
    assert.equal(workerRow.generation, 1, 'the stamp never changes the generation it landed in');

    const records = await S.createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1 }, dataDir }).read();
    assert.equal(records.length, 1, 'exactly one real generation-1 terminal journal record');
    const [record] = records;
    assert.equal(record.type, 'terminal');
    assert.equal(record.generation, 1);
    assert.equal(record.status, 'failed');
    assert.equal(record.failureClass, 'budget');
    assert.equal(record.terminalCode, 'worker_request_limit');
    assert.equal(record.extension, 4, "the journal's extension field is the generation's final lease");
    assert.equal(record.turns, 12);
    assert.equal(record.providerRequests, 5);
    assert.equal(record.outputTokens, 777);
    assert.equal(record.durationMs, 60000);
    assert.deepEqual(record.limits, { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 });
    const sentinel = JSON.parse(fs.readFileSync(path.join(dataDir, 'worker-reports', `${id}.terminal.json`), 'utf8'));
    assert.equal(sentinel.generation, 1, 'the sentinel is labelled with the generation the stamp landed in');
    assert.equal(sentinel.status, 'failed');
    assert.equal(sentinel.at_ms, nowMs);
    const terminalReceipts = published.filter((r) => r && r.kind === 'terminal');
    assert.ok(terminalReceipts.length >= 1, 'the landed stamp publishes a terminal receipt');
    assert.equal(terminalReceipts[0].generation, 1);
    assert.equal(terminalReceipts[0].evidence.terminal_code, 'worker_request_limit');

    // A duplicate same-generation mark (a racing exit path) appends nothing: count successful
    // terminal patches and journal records, not duplicate publishes.
    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs + 5 });
    await S.delegateWorker._terminalJournalSettled();
    assert.equal(terminalWrites.length, 2, 'the duplicate same-generation mark writes no terminal patch');
    assert.equal(appliedTerminalPatches.length, 1, 'still exactly one successful terminal patch');
    const afterDuplicate = await S.createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1 }, dataDir }).read();
    assert.equal(afterDuplicate.length, 1, 'the duplicate same-generation mark appends no second terminal record');
  } finally {
    t.mock.timers.tick(100);
    await S.delegateWorker._terminalJournalSettled();
    S.delegateWorker._resetRetentionTimersForTest();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The write helper's boolean is a refusal, not a hint. A row advancing between
// the read and storage must suppress every terminal side effect when the UPDATE refuses.
// Same in-memory injected row world and real temp-dir I/O as the two cases above -- NOT a SQL,
// actual-resume or crash proof.
test('a refused (false) terminal update suppresses every terminal side effect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const armedDelays = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => { armedDelays.push(delay); return realSetTimeout(fn, delay, ...rest); });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-terminal-refused-'));
  try {
    const id = crypto.randomUUID();
    const published = [];
    const nowMs = 1790000000000;
    const failure = { source: 'stream', class: 'budget', code: 'worker_request_limit', message: 'limit', budget: { kind: 'worker_request_limit', limit: 128, used: 128, unit: 'request', lease: 4, lease_ceiling: 4, reason: 'ceiling' } };
    const generation1Runtime = JSON.stringify({ generation: 1, turns: 12, requestBudget: { requestCount: 5, knownOutputTokens: 777 }, lease: { generation: 1, lease: 3, ceiling: 4, renewals: [] } });
    const generation2Runtime = JSON.stringify({ generation: 2, turns: 1, requestBudget: { requestCount: 0, knownOutputTokens: 0 }, lease: { generation: 2, lease: 1, ceiling: 4, renewals: [] } });
    let workerRow = {
      ctm_session_id: id, generation: 1, agent: 'claude', created_at: new Date(nowMs - 60000).toISOString(),
      terminal_at: '', terminal_status: '', failure_json: '',
      launch_json: JSON.stringify({ executionProfile: { values: { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 } } }),
      runtime_json: generation1Runtime,
    };
    const updates = [];         // EVERY write call: the patch's keys plus the boolean it returned
    let refusedSnapshot = null; // the successor row exactly as the refusal found it
    S.delegateWorker.configure({
      ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
      dbModule: {
        getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
        getWorkerSession: () => ({ ...workerRow }),
        updateWorkerSession: (_workerId, patch) => {
          const patchKeys = Object.keys(patch || {}).sort();
          if (patch && 'terminal_at' in patch) {
            // A resume lands between markWorkerTerminal's read above and this storage call: the
            // row is already generation 2, so the terminal patch no longer matches its row and
            // the write is refused WITHOUT applying anything.
            workerRow = { ...workerRow, generation: 2, terminal_at: '', terminal_status: '', failure_json: '', runtime_json: generation2Runtime };
            updates.push({ patchKeys, returned: false });
            refusedSnapshot = { ...workerRow };
            return false;
          }
          updates.push({ patchKeys, returned: true });
          workerRow = { ...workerRow, ...patch };
          return true;
        },
      },
      publishWorkerEvent: (receipt) => published.push(receipt),
    });

    S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs });
    // A false result is not a busy exception: nothing is parked, so this join only proves the
    // terminal writes the refused path may still have started have settled.
    await S.delegateWorker._terminalJournalSettled();

    // One test-owned observation of everything a refused stamp must not touch.
    const sentinelPath = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
    const generation1Records = await S.createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1 }, dataDir }).read();
    const generation2Records = await S.createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 2 }, dataDir }).read();
    const observation = {
      updates,
      terminalWriteAttempts: updates.filter((u) => u.patchKeys.includes('terminal_at')).length,
      laterMutations: updates.filter((u) => !u.patchKeys.includes('terminal_at')),
      successorRowUnchanged: refusedSnapshot != null && JSON.stringify(workerRow) === JSON.stringify(refusedSnapshot),
      terminalReceipts: published.filter((r) => r && r.kind === 'terminal')
        .map((r) => ({ kind: r.kind, generation: r.generation, status: r.status })),
      terminalSentinel: fs.existsSync(sentinelPath) ? JSON.parse(fs.readFileSync(sentinelPath, 'utf8')) : null,
      generation1JournalRecords: generation1Records.length,
      generation2JournalRecords: generation2Records.length,
      armedDelays,
    };
    assert.deepEqual(observation, {
      updates: [{ patchKeys: ['failure_json', 'terminal_at', 'terminal_status'], returned: false }],
      terminalWriteAttempts: 1,
      laterMutations: [],
      successorRowUnchanged: true,
      terminalReceipts: [],
      terminalSentinel: null,
      generation1JournalRecords: 0,
      generation2JournalRecords: 0,
      armedDelays: [],
    }, 'in-memory row world + real temp-dir I/O: a refused storage result exits before the row merge, publication, sentinel/journal and retention');

    assert.deepEqual({ ...workerRow }, refusedSnapshot, 'no later DB mutation reaches the successor row');
    assert.equal(published.filter((r) => r && r.kind === 'terminal').length, 0, 'a refused stamp publishes no terminal receipt');
    assert.equal(fs.existsSync(sentinelPath), false, 'a refused stamp writes no terminal sentinel');
    assert.equal(generation1Records.length, 0, 'a refused stamp writes no generation-1 terminal record');
    assert.equal(generation2Records.length, 0, 'a refused stamp writes no generation-2 terminal record');
  } finally {
    // Same cleanup shape as the two cases above: drain anything parked, join the tracked
    // journal/sentinel writes, drop the retention timers, remove only this world's temp dir.
    t.mock.timers.tick(100);
    await S.delegateWorker._terminalJournalSettled();
    S.delegateWorker._resetRetentionTimersForTest();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pollAfterMs: 3x p50 clamped to [10 s, 60 s]; terminal 0; no completed request 30 s', () => {
  const working = { status: 'working', exitCode: null };
  const at = (requestDurationP50Ms) => S.pollAfterMs({ status: working, requestBudget: { requestDurationP50Ms } });
  assert.equal(at(1600), 10000);
  assert.equal(at(2200), 10000);
  assert.equal(at(5000), 15000);
  assert.equal(at(25000), 60000);
  assert.equal(at(0), 30000);
  assert.equal(at(null), 30000);
  assert.equal(S.pollAfterMs({ status: working, requestBudget: null }), 30000);
  for (const s of ['report_ready', 'failed', 'exited']) {
    assert.equal(S.pollAfterMs({ status: { status: s, exitCode: null }, requestBudget: { requestDurationP50Ms: 5000 } }), 0);
  }
  assert.equal(S.pollAfterMs({ status: { status: 'working', exitCode: 0 }, requestBudget: null }), 0);
});

// The one predicate the wait
// routes and pollAfterMs share. A report written while the process is still alive is NOT final;
// an absent report_provisional keeps today's meaning (DB rows and fixtures stay final), which is
// what keeps the payload at api-sessions-delegate.test.js:2381-2401 terminal.
test('isFinalWorkerStatus — a provisional report is not final; pollAfterMs keeps the ordinary cadence', () => {
  const { isFinalWorkerStatus } = require('../../../lib/session-create/worker-observability');
  assert.equal(isFinalWorkerStatus({ status: 'report_ready', report_provisional: true }), false, 'a live report is not final');
  assert.equal(isFinalWorkerStatus({ status: 'report_ready' }), true, 'an absent field is final');
  assert.equal(isFinalWorkerStatus({ status: 'report_ready', report_provisional: false }), true);
  assert.equal(isFinalWorkerStatus({ status: 'failed' }), true);
  assert.equal(isFinalWorkerStatus({ status: 'exited' }), true);
  assert.equal(isFinalWorkerStatus({ status: 'working' }), false);
  assert.equal(isFinalWorkerStatus(null), false);
  assert.equal(isFinalWorkerStatus(undefined), false);
  assert.equal(S.pollAfterMs({ status: { status: 'report_ready', report_provisional: true, exitCode: null } }), 30000);
  assert.equal(S.pollAfterMs({ status: { status: 'report_ready', report_provisional: false, exitCode: null } }), 0);
});

test('each terminal kind writes the sentinel; escaping ids are refused; status exposes terminal_path/terminal_present', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-sentinel-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { terminalPathForSession } = require('../../../lib/session-create/worker-ledger');
  const nowMs = 1790000000000;
  const failureBudget = { source: 'stream', class: 'budget', code: 'error_max_turns', resumable: true, budget: { kind: 'error_max_turns', limit: 60, used: 60, unit: 'turn', lease: 2, lease_ceiling: 4, reason: 'no_progress' } };
  for (const [terminalStatus, failure, reportBody] of [['failed', failureBudget, null], ['report_ready', null, '# done'], ['exited', null, null]]) {
    const id = crypto.randomUUID();
    if (reportBody) pcontinuationFixture.writeReport(dataDir, id);
    let workerRow = {
      ctm_session_id: id, generation: 1, agent: 'claude', created_at: new Date(nowMs - 1000).toISOString(),
      terminal_at: '', terminal_status: '', failure_json: '',
      launch_json: JSON.stringify({ executionProfile: { values: { maxTurns: 60 } } }),
      runtime_json: JSON.stringify({ generation: 1, turns: 60 }),
    };
    S.delegateWorker.configure({
      ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
      dbModule: {
        getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
        getWorkerSession: () => workerRow,
        updateWorkerSession: (_id, patch) => { workerRow = { ...workerRow, ...patch }; return true; },
      },
    });
    S.delegateWorker.markWorkerTerminal(id, { terminalStatus, failure, now: () => nowMs });
    await S.delegateWorker._terminalJournalSettled();
    const file = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(body.v, 1);
    assert.equal(body.ctm_session_id, id);
    assert.equal(body.generation, 1);
    assert.equal(body.status, terminalStatus);
    assert.equal(body.at_ms, nowMs);
    assert.equal(body.report_present, Boolean(reportBody));
    // The sentinel carries the task-scoped counts; this worker is proxyless
    // (no requestPolicy), so both stay null, and task_turns_so_far is gone entirely.
    assert.equal('task_turns_so_far' in body, false);
    assert.equal(body.task_requests_so_far, null);
    assert.equal(body.task_output_tokens_so_far, null);
    assert.equal('next_extension' in body, false);
    // The sentinel carries the same headroom object as the status surface. This
    // fixture's launch_json has no requestPolicy and its runtime has no budget snapshot, so
    // every derived field is null -- the lease numbers themselves are unchanged.
    assert.deepEqual(body.lease, failure ? {
      current: 2, ceiling: 4, renewals: [], scope: 'task',
      base_requests: null, base_output_tokens: null,
      task_requests: null, task_output_tokens: null,
      headroom_requests: null, headroom_output_tokens: null, resume_accepted: null,
    } : null);
    // The sentinel carries failure.next_step, filled from nextStepFor for a
    // failure object that predates the field (error_max_turns has no code entry -> the
    // budget class fallback).
    assert.deepEqual(body.failure, failure ? { class: 'budget', code: 'error_max_turns', resumable: true, next_step: 'Read the diff and report.', budget: { kind: 'error_max_turns', limit: 60, used: 60, unit: 'turn', lease: 2, lease_ceiling: 4, reason: 'no_progress' }, exit: null } : null);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.equal(status.terminal_path, file);
    assert.equal(status.terminal_present, true);
  }
  assert.throws(() => terminalPathForSession({ getDataDir: () => dataDir }, '../../escape'), (err) => err.code === 'session_invalid' && err.status === 400);
});

// The terminal sentinel's lease is the SAME headroom object the status surface
// returns, for a proxied worker whose recipe base and task counts are both known. The fixture
// above is proxyless, so this is the only place the non-null sentinel headroom is exercised.
test('a proxied terminal sentinel carries the same lease headroom object as the status surface', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-sentinel-headroom-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const nowMs = 1790000000000;
  const id = crypto.randomUUID();
  const failure = {
    source: 'stream', class: 'budget', code: 'worker_request_limit', resumable: true,
    budget: { kind: 'worker_request_limit', limit: 128, used: 128, unit: 'request', lease: 2, lease_ceiling: 4, reason: 'ceiling' },
  };
  let workerRow = {
    ctm_session_id: id, generation: 2, agent: 'claude', created_at: new Date(nowMs - 1000).toISOString(),
    terminal_at: '', terminal_status: '', failure_json: '',
    launch_json: JSON.stringify({
      agent: 'claude', route: 'glm-route', executionProfile: { values: { maxTurns: 60 } },
      requestPolicy: { revision: 'exec-profile-v1', maxProviderRequests: 324, maxOutputTokensTotal: 100000 },
    }),
    runtime_json: JSON.stringify({
      generation: 2, turns: 60,
      lease: { generation: 2, lease: 2, ceiling: 4, renewals: [] },
      taskCarry: { priorRequests: 300, priorOutputTokens: 4000 },
      requestBudget: { requestCount: 24, knownOutputTokens: 500 },
    }),
  };
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
    dbModule: {
      getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
      getWorkerSession: () => workerRow,
      updateWorkerSession: (_id, patch) => { workerRow = { ...workerRow, ...patch }; return true; },
    },
  });
  S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs });
  await S.delegateWorker._terminalJournalSettled();
  const body = JSON.parse(fs.readFileSync(path.join(dataDir, 'worker-reports', `${id}.terminal.json`), 'utf8'));
  const expected = {
    current: 2, ceiling: 4, renewals: [], scope: 'task',
    base_requests: 324, base_output_tokens: 100000,
    task_requests: 324, task_output_tokens: 4500,
    headroom_requests: 972, headroom_output_tokens: 395500, resume_accepted: true,
  };
  assert.deepEqual(body.lease, expected);
  assert.equal(body.lease.task_requests, body.task_requests_so_far, 'the sentinel lease and the sentinel counts read the same task totals');
  // The sentinel and the status surface answer with the same object.
  assert.deepEqual(S.delegateWorker.getWorkerStatus(id).lease, expected);
  // The receipt evidence keeps its flat numerics.
  assert.equal(body.failure.budget.lease, 2);
  assert.equal(body.failure.budget.lease_ceiling, 4);
});

// ---- every worker death gets a name ------------------------------------

// A failure carrying the exit block produces a sentinel whose failure.exit deep-equals
// the same {code, signal, kill_reason} shape -- the lead reading the terminal file sees WHY.
test('a terminal sentinel carries the classified failure\'s exit block verbatim', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-sentinel-exit-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const nowMs = 1790000000000;
  const id = crypto.randomUUID();
  const failure = {
    source: 'exit', class: 'transient', code: 'worker_signal_sighup', resumable: true,
    exit: { code: 129, signal: null, kill_reason: null },
  };
  let workerRow = {
    ctm_session_id: id, generation: 1, agent: 'claude', created_at: new Date(nowMs - 1000).toISOString(),
    terminal_at: '', terminal_status: '', failure_json: '',
    launch_json: JSON.stringify({ executionProfile: { values: { maxTurns: 60 } } }),
    runtime_json: JSON.stringify({ generation: 1, turns: 12 }),
  };
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
    dbModule: {
      getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
      getWorkerSession: () => workerRow,
      updateWorkerSession: (_id, patch) => { workerRow = { ...workerRow, ...patch }; return true; },
    },
  });
  S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs });
  await S.delegateWorker._terminalJournalSettled();
  const file = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(body.status, 'failed');
  assert.equal(body.failure.class, 'transient');
  assert.equal(body.failure.code, 'worker_signal_sighup');
  assert.deepEqual(body.failure.exit, { code: 129, signal: null, kill_reason: null });
});

// Negative: a failure WITHOUT an exit block writes exit: null, never a mangled shape.
test('a failure with no exit block writes a null sentinel exit', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-sentinel-noexit-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const nowMs = 1790000000000;
  const id = crypto.randomUUID();
  const failure = { source: 'stream', class: 'terminal', code: 'error_during_execution', resumable: false };
  let workerRow = {
    ctm_session_id: id, generation: 1, agent: 'claude', created_at: new Date(nowMs - 1000).toISOString(),
    terminal_at: '', terminal_status: '', failure_json: '',
    launch_json: JSON.stringify({ executionProfile: { values: { maxTurns: 60 } } }),
    runtime_json: JSON.stringify({ generation: 1, turns: 12 }),
  };
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }),
    dbModule: {
      getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
      getWorkerSession: () => workerRow,
      updateWorkerSession: (_id, patch) => { workerRow = { ...workerRow, ...patch }; return true; },
    },
  });
  S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'failed', failure, now: () => nowMs });
  await S.delegateWorker._terminalJournalSettled();
  const file = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(body.failure.exit, null);
});

// computeExitFailure passes the new facts through -- a deadline kill keeps its budget
// class/code, a resume kill names itself, and both carry the exit block.
test('computeExitFailure names the killer and carries exit facts', () => {
  const { computeExitFailure } = require('../../../lib/session-create/worker-observability');
  const deadline = computeExitFailure({ terminal: null, exitCode: 129, exitSignal: null, killReason: 'worker_deadline_exceeded', maxTurns: 60, turns: 60 });
  assert.equal(deadline.class, 'budget');
  assert.equal(deadline.code, 'worker_deadline_exceeded');
  assert.equal(deadline.resumable, true);
  assert.deepEqual(deadline.exit, { code: 129, signal: null, kill_reason: 'worker_deadline_exceeded' });

  const resume = computeExitFailure({ terminal: null, exitCode: 129, exitSignal: null, killReason: 'resume_no_output' });
  assert.equal(resume.code, 'resume_no_output');
  assert.equal(resume.class, 'transient');
  assert.equal(resume.resumable, true);
  assert.deepEqual(resume.exit, { code: 129, signal: null, kill_reason: 'resume_no_output' });

  // A lead stop names itself, is resumable, and carries the (possibly empty) stop block.
  const leadStop = computeExitFailure({ terminal: null, exitCode: 143, exitSignal: 'SIGTERM', killReason: 'worker_lead_stop', leadStop: { mode: 'now', reason: 'r', at: 9, requestedBy: 'lead' } });
  assert.equal(leadStop.class, 'stopped');
  assert.equal(leadStop.code, 'worker_lead_stop');
  assert.equal(leadStop.resumable, true);
  assert.deepEqual(leadStop.exit, { code: 143, signal: 'SIGTERM', kill_reason: 'worker_lead_stop' });
  assert.deepEqual(leadStop.stop, { mode: 'now', reason: 'r', requested_at_ms: 9, requested_by: 'lead' });

  // exitCode 0 + a killReason is still a failure (the kill is the reason), code 0 alone is not.
  const killedClean = computeExitFailure({ terminal: null, exitCode: 0, exitSignal: null, killReason: 'user_close' });
  assert.equal(killedClean.code, 'user_close');
  assert.deepEqual(killedClean.exit, { code: 0, signal: null, kill_reason: 'user_close' });
  assert.equal(computeExitFailure({ terminal: null, exitCode: 0, exitSignal: null, killReason: null }), null);

  // A terminal ok stream event suppresses the exit-derived failure entirely (unchanged rule).
  assert.equal(computeExitFailure({ terminal: { ok: true }, exitCode: 129, exitSignal: 'SIGHUP', killReason: 'user_close' }), null);

  // SIGHUP with no kill reason: the signal itself names the code (129 -> worker_signal_sighup).
  const sighup = computeExitFailure({ terminal: null, exitCode: 129, exitSignal: 'SIGHUP', killReason: null });
  assert.equal(sighup.code, 'worker_signal_sighup');
  assert.equal(sighup.class, 'transient');
  assert.equal(sighup.resumable, true);
  assert.deepEqual(sighup.exit, { code: 129, signal: 'SIGHUP', kill_reason: null });
});

test('waiters resolve on terminal, generation bump, and timeout; 50 waiters resolve once and the registry empties', async () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const id = crypto.randomUUID();
  const publish = obs.createWorkerObservability({
    getDeps: () => ({ dbModule: { getWorkerSession: () => ({ generation: 1 }) }, getSession: () => null }),
    readWorkerRuntime: () => ({}),
    getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  const LONG = 600000; // never reached: the waiters are woken first (unref'd timers)
  const waiters = Array.from({ length: 50 }, () => obs.waitForWorkerChange(id, { generation: 1, waitMs: LONG }));
  assert.equal(obs.waiterCount(), 50);
  publish(id, 'terminal', { at_ms: 1 });
  assert.deepEqual([...new Set(await Promise.all(waiters))], ['terminal']);
  assert.equal(obs.waiterCount(), 0);

  const gen = obs.waitForWorkerChange(id, { generation: 1, waitMs: LONG });
  obs.notifyWorkerGeneration(id, 1);
  assert.equal(obs.waiterCount(), 1, 'the same generation does not wake a waiter');
  obs.notifyWorkerGeneration(id, 2);
  assert.equal(await gen, 'generation');

  assert.equal(await obs.waitForWorkerChange(id, { generation: 1, waitMs: 1 }), 'timeout');
  const handle = obs.waitForWorkerChangeHandle(id, { generation: 1, waitMs: LONG });
  handle.release();
  assert.equal(await handle.promise, 'timeout');
  assert.equal(obs.waiterCount(), 0, 'a released (disconnected) waiter leaves the registry');
});

// ---- lead-aware wait: one waiter shape + human input as an event ---------
S.humanInputEvents = require('../../../lib/session-create/human-input-events');

test('unit: emitHumanSubmit fires humanSubmit only for a gated raw terminal submit', async () => {
  assert.equal(typeof S.humanInputEvents.emitHumanSubmit, 'function');
  assert.equal(S.humanInputEvents.humanInputEvents.listenerCount('humanSubmit'), 0, 'the module emitter starts with no listeners');
  const seen = [];
  const onSubmit = (sessionId) => seen.push(sessionId);
  S.humanInputEvents.humanInputEvents.on('humanSubmit', onSubmit);
  try {
    S.humanInputEvents.emitHumanSubmit('lead-1');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, ['lead-1'], 'a subscriber for the lead hears the submit');
    S.humanInputEvents.emitHumanSubmit('');
    S.humanInputEvents.emitHumanSubmit(null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, ['lead-1'], 'empty/null session ids emit nothing');
  } finally {
    S.humanInputEvents.humanInputEvents.off('humanSubmit', onSubmit);
  }
  assert.equal(S.humanInputEvents.humanInputEvents.listenerCount('humanSubmit'), 0, 'the test cleans its own listener');
});

test('gate: the extracted raw-input predicate is exactly the brief\'s three-way gate', () => {
  // The exact predicate _handleInputPrepared's emit (server.js site #1) applies: a raw
  // browser WS keystroke containing Enter, not from a trusted internal caller, not from
  // an authenticated remote surface (phone/web-composer writes ride authenticatedRemote).
  const emitsHumanSubmit = (msg, options) => options.trustedInternal !== true
    && options.authenticatedRemote !== true
    && String(msg.data).includes('\r');
  assert.equal(emitsHumanSubmit({ data: 'hi\r' }, {}), true);
  assert.equal(emitsHumanSubmit({ data: 'hi\r' }, { trustedInternal: true }), false, 'trustedInternal must not emit');
  assert.equal(emitsHumanSubmit({ data: 'hi\r' }, { authenticatedRemote: true }), false, 'authenticatedRemote must not emit');
  assert.equal(emitsHumanSubmit({ data: 'plain text' }, {}), false, 'no Enter byte emits nothing');
  assert.equal(emitsHumanSubmit({ data: 42 }, {}), false, 'non-string data emits nothing');
});

test('handle: handleSubmitPrompt emits humanSubmit only after a successful submit', async () => {
  const wsInput = require('../../../lib/ws/input');
  const seen = [];
  const onSubmit = (sessionId) => seen.push(sessionId);
  S.humanInputEvents.humanInputEvents.on('humanSubmit', onSubmit);
  try {
    wsInput.configure({
      submitPromptToSession: async () => ({ ok: true, status: 'received' }),
      _sendWsJsonBounded: () => {},
    });
    wsInput.register();
    const { dispatchWs } = require('../../../lib/ws-router');
    await dispatchWs({ ws: { readyState: 1 }, send() {}, getSession() { return null; } },
      { type: 'submit-prompt', id: 'lead-ws', data: 'hello', clientMessageId: 'c-ac5c' });
    assert.deepEqual(seen, ['lead-ws'], 'a successful browser composer submit wakes the lead');

    seen.length = 0;
    wsInput.configure({
      submitPromptToSession: async () => ({ ok: false, status: 'blocked', code: 'worker_busy' }),
      _sendWsJsonBounded: () => {},
    });
    await dispatchWs({ ws: { readyState: 1 }, send() {}, getSession() { return null; } },
      { type: 'submit-prompt', id: 'lead-ws', data: 'blocked', clientMessageId: 'c-ac5c-2' });
    assert.deepEqual(seen, [], 'a blocked submit emits nothing');
  } finally {
    S.humanInputEvents.humanInputEvents.off('humanSubmit', onSubmit);
    wsInput.configure({ submitPromptToSession: async () => ({ ok: true }), _sendWsJsonBounded: () => {} });
  }
});

test('waitForWorkers wakes on any watched worker terminal or generation, names the worker, and cleans up', async () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const w1 = crypto.randomUUID();
  const w2 = crypto.randomUUID();
  const lead = crypto.randomUUID();
  const publish = obs.createWorkerObservability({
    getDeps: () => ({ dbModule: { getWorkerSession: (id) => ({ ctm_session_id: id, generation: id === w2 ? 2 : 1, parent_ctm_session_id: lead }) }, getSession: () => null }),
    readWorkerRuntime: () => ({}),
    getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  const LONG = 600000;
  const handle = obs.waitForWorkers({ workerIds: [w1, w2], leadId: lead, waitMs: LONG, generationById: { [w1]: 1, [w2]: 2 } });
  assert.equal(obs.waiterCount(), 1, 'one multi-worker waiter counts once');
  handle.setGeneration(w1, 1); // narrowing after the first read is per worker
  publish(w2, 'terminal', { at_ms: 3 });
  assert.deepEqual(await handle.promise, { why: 'terminal', workerId: w2 }, 'terminating the second worker wakes with that worker named');
  assert.equal(obs.waiterCount(), 0);
  assert.equal(S.humanInputEvents.humanInputEvents.listenerCount('humanSubmit'), 0, 'the human-input listener is removed on wake');

  // generation rule stays per worker: a same-generation notice on w1 must not wake, w2's bump must
  const genHandle = obs.waitForWorkers({ workerIds: [w1, w2], leadId: lead, waitMs: LONG, generationById: { [w1]: 1, [w2]: 2 } });
  obs.notifyWorkerGeneration(w1, 1);
  assert.equal(obs.waiterCount(), 1, 'the same generation does not wake a multi-worker waiter');
  obs.notifyWorkerGeneration(w2, 3);
  assert.deepEqual(await genHandle.promise, { why: 'generation', workerId: w2 });
  assert.equal(obs.waiterCount(), 0);

  // user input on the lead wakes with workerId null; a different lead's input does not
  const userHandle = obs.waitForWorkers({ workerIds: [w1], leadId: lead, waitMs: LONG, generationById: { [w1]: 1 } });
  S.humanInputEvents.emitHumanSubmit('some-other-lead');
  assert.equal(obs.waiterCount(), 1, "another lead's input does not wake this waiter");
  S.humanInputEvents.emitHumanSubmit(lead);
  assert.deepEqual(await userHandle.promise, { why: 'user_input', workerId: null });
  assert.equal(S.humanInputEvents.humanInputEvents.listenerCount('humanSubmit'), 0, 'the listener is removed on a user_input wake');

  // timeout and release both clean up every registration too
  const released = obs.waitForWorkers({ workerIds: [w1], leadId: lead, waitMs: LONG, generationById: {} });
  released.release();
  assert.deepEqual(await released.promise, { why: 'timeout', workerId: null });
  const timed = obs.waitForWorkers({ workerIds: [w1], leadId: lead, waitMs: 1, generationById: {} });
  assert.equal((await timed.promise).why, 'timeout');
  assert.equal(obs.waiterCount(), 0);
  assert.equal(S.humanInputEvents.humanInputEvents.listenerCount('humanSubmit'), 0, 'timeout paths remove the listener');
});

test('50 concurrent whole-set waits across 5 leads each resolve exactly once and leave no listener behind', async () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const LONG = 600000;
  const leads = Array.from({ length: 5 }, () => ({ id: crypto.randomUUID(), workers: [crypto.randomUUID(), crypto.randomUUID()] }));
  const handles = [];
  for (const lead of leads) {
    for (let i = 0; i < 10; i += 1) {
      handles.push(obs.waitForWorkers({
        workerIds: lead.workers, leadId: lead.id, waitMs: LONG,
        generationById: Object.fromEntries(lead.workers.map((w) => [w, 1])),
      }));
    }
  }
  assert.equal(obs.waiterCount(), 50);
  assert.equal(S.humanInputEvents.humanInputEvents.listenerCount('humanSubmit'), 50, 'one listener per waiter');
  const settled = handles.map((h) => h.promise.then((r) => r, () => 'rejected'));
  for (const lead of leads) S.humanInputEvents.emitHumanSubmit(lead.id);
  const results = await Promise.all(settled);
  assert.equal(results.length, 50);
  for (let li = 0; li < leads.length; li += 1) {
    for (let i = 0; i < 10; i += 1) {
      assert.deepEqual(results[li * 10 + i], { why: 'user_input', workerId: null }, `lead ${li} waiter ${i} resolves exactly once with user_input`);
    }
  }
  assert.equal(obs.waiterCount(), 0, 'every waiter left the registry');
  assert.equal(S.humanInputEvents.humanInputEvents.listenerCount('humanSubmit'), 0, 'no humanSubmit listener survives the wakes');
});

test('a terminal receipt yields exactly one notice on the parent next drain and marks the receipt delivered', async () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  f.addWorker('w-1', 'lead-1', now);
  const receipt = f.publish('w-1', 'terminal', { at_ms: now, status: 'failed', failure_class: 'budget', terminal_code: 'provider_request_budget', budget_used: 128, budget_limit: 128, budget_reason: 'no_progress' });
  assert.ok(receipt && receipt.receipt_id);
  f.publish('w-1', 'terminal', { at_ms: now, status: 'failed' }); // duplicate publish: no second notice
  const drained = f.notices.drainNotices('lead-1', { now, dbModule: f.dbModule });
  const first = drained.notices;
  drained.commit();
  assert.equal(first.length, 1);
  // The line names the worker (title-qualified when known, the
  // 8-char id here), the failure class/code WITH its used/limit figures, and ENDS with the
  // failure's next_step -- within MAX_TEXT, on ONE line.
  assert.match(first[0].text, /^Worker \(w-1\) failed: budget provider_request_budget 128\/128\. No file write since the last renewal: read the diff, then resume once with a corrective message or report\.$/);
  assert.ok(first[0].text.length <= 400 && !first[0].text.includes('\n'));
  assert.deepEqual(f.notices.drainNotices('lead-1', { now, dbModule: f.dbModule }).notices, []);
  await new Promise((resolve) => setImmediate(resolve));
  const stored = JSON.parse(f.rows.get('w-1').runtime_json).event_receipts.find((r) => r.kind === 'terminal');
  assert.equal(stored.delivered_at_ms, now);
  assert.deepEqual(f.notices.drainNotices('other-lead', { now, dbModule: f.dbModule }).notices, []);
});

// ── The status reader.
// The incident's session -- a handed-off PTY whose exit was reported as
// `{exitCode:null, exitSource:'eof'}` -- must read as NOT running, report a report as
// final rather than provisional, and keep reporting `exitCode: null` (a report field, never a
// liveness test). The contrast is the second half: the SAME null code with no exit event is
// still a live worker.
test('a null-code exited worker reads not-running (final report) with exitCode still null', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    pcontinuationFixture.feedActivity(observer, 'claude');
    pcontinuationFixture.writeReport(dataDir, id);

    const exited = { id, _exitCode: null, _processExited: true, _exitSource: 'eof', ptyProcess: {}, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: exited, row: { agent_role: 'worker' } }));
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.equal(status.status, 'report_ready');
    assert.equal(status.report_present, true);
    assert.equal(status.report_provisional, false, 'the report is final -- the process exited');
    assert.equal(status.exitCode, null, 'the exit code is still reported as null (report field)');

    // No exit event, same null code -> the worker is live, so its report is interim and the
    // status stays on the live branch (report_ready needs a recorded exit).
    const live = { id, _exitCode: null, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: live, row: { agent_role: 'worker' } }));
    const liveStatus = S.delegateWorker.getWorkerStatus(id);
    assert.equal(liveStatus.status, 'working');
    assert.equal(liveStatus.report_provisional, true, 'a live worker\'s report stays provisional');
    assert.equal(liveStatus.exitCode, null);
  });
});

// Follow-up: the status
// ladder now reads the ONE process-exit truth too. An exited worker whose exit carried a NULL code,
// wrote no report and left no stream terminal used to fall all the way through the ladder to
// 'starting' -- the same asymmetry removed from the liveness readers, one layer up, and the
// reason a lead's wait could never wake on such a worker. It now takes the SAME terminal branch a
// non-zero exit code takes ('failed'); the null code is passed through to _computeExitFailure.
test('an exited null-code worker with no report reads terminal, never starting', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const exited = { id, _exitCode: null, _processExited: true, _exitSource: 'eof', ptyProcess: {} };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: exited, row: { agent_role: 'worker' } }));
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.equal(status.exitCode, null, 'the exit code is still reported as null (a report field, never a liveness test)');
    assert.equal(status.report_present, false);
    assert.equal(status.status, 'failed', 'an exited process is terminal -- never starting');
    // A bare eof exit has no code, no signal and no kill reason to name, so the failure detail is
    // null: the STATUS is the terminal truth the wait keys off (S.WORKER_TERMINAL_STATUSES).
    assert.equal(status.failure, null);
    assert.equal(obs.isFinalWorkerStatus(status), true, 'the lead\'s wait must wake on this worker');

    // Contrast: the SAME null code with no exit record is still a live worker, and the ladder
    // still answers 'starting' for it (nothing about a live process changed).
    const live = { id, _exitCode: null, ptyProcess: {} };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: live, row: { agent_role: 'worker' } }));
    const liveStatus = S.delegateWorker.getWorkerStatus(id);
    assert.equal(liveStatus.status, 'starting', 'a live worker with no evidence yet is still starting');
    assert.equal(liveStatus.exitCode, null);
  });
});

// The kill/host branches of the same exit are unchanged, and prove the null code is not mistaken for
// "nothing happened": a lead stop names itself, and a host close names itself (the two paths that
// carry an explaining field for a null code).
test('the null-code exit branch still names a kill reason and a host loss', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const stopped = { id, _exitCode: null, _processExited: true, _exitSource: 'eof', _killReason: 'worker_lead_stop', ptyProcess: {} };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: stopped, row: { agent_role: 'worker' } }));
    const stopStatus = S.delegateWorker.getWorkerStatus(id);
    assert.equal(stopStatus.status, 'failed');
    assert.equal(stopStatus.failure && stopStatus.failure.code, 'worker_lead_stop');

    const hostLost = { id, _exitCode: null, _processExited: true, _exitHostClosed: true, _exitSource: 'eof', ptyProcess: {} };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: hostLost, row: { agent_role: 'worker' } }));
    const hostStatus = S.delegateWorker.getWorkerStatus(id);
    assert.equal(hostStatus.status, 'failed');
    assert.equal(hostStatus.failure && hostStatus.failure.code, 'worker_host_lost');
  });
});