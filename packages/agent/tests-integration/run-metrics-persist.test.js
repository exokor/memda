'use strict';

// Per-run redrive
// spend attribution. Today nothing records redrive spend —
// this module persists { run_id, session_id, provider_calls, audit_redrives,
// no_progress_redrives, redrive_total, created_at } write-behind (never on
// the hot loop) into brain KV via coding/run-metrics-persist.js, reusing the
// SAME getKv/setKv mechanism coding/session-workspaces.js already uses.

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const { runAgentLoop } = require('../coding-orchestrator');
const { readRunMetrics, buildRunMetricsRecord, persistRunMetricsWriteBehind, isRunMetricsPersistEnabled } = require('../coding/run-metrics-persist');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

useTempMemdaSessionsDir();

// A minimal brain double exposing only the getKv/setKv surface
// coding/session-workspaces.js (and now run-metrics-persist.js) require —
// no real brain.js/SQLite involved, so this never risks a bare initDb().
function makeFakeBrain({ throwOnSetKv = false } = {}) {
  const store = new Map();
  return {
    setKv(key, value) {
      if (throwOnSetKv) throw new Error('simulated brain write failure');
      store.set(key, value);
    },
    getKv(key) {
      return store.has(key) ? store.get(key) : null;
    },
    _store: store,
  };
}

function initGitProject(dir) {
  fs.writeFileSync(path.join(dir, 'server.js'), 'module.exports = {};\n');
  execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['add', '.'], { env: sanitizedGitEnv(), cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { env: sanitizedGitEnv(), cwd: dir });
}

// Lets the write-behind setImmediate() callback drain before we assert.
function flushWriteBehind() {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeOneTurnProvider() {
  return {
    type: 'fake-provider',
    async chat() {
      return {
        content: 'done',
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };
}

test('a real runAgentLoop run lands one run_metrics row with correct counters', async (t) => {
  const original = process.env.MEMDA_RUN_METRICS_PERSIST;
  t.after(() => {
    if (original === undefined) delete process.env.MEMDA_RUN_METRICS_PERSIST;
    else process.env.MEMDA_RUN_METRICS_PERSIST = original;
  });
  delete process.env.MEMDA_RUN_METRICS_PERSIST; // default ON

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-metrics-persist-'));
  initGitProject(cwd);
  const brain = makeFakeBrain();
  const runId = 'test-run-basic';

  try {
    const result = await runAgentLoop('do the task', {
      cwd,
      provider: makeOneTurnProvider(),
      model: 'fake-model',
      maxTurns: 1,
      brain,
      runSessionId: runId,
      chatSessionId: 'test-session-basic',
    });
    assert.equal(result.success, true);
    assert.equal(result.sessionId, runId);

    await flushWriteBehind();

    const record = readRunMetrics(brain, runId);
    assert.ok(record, 'a run_metrics row must be persisted for this run');
    assert.equal(record.run_id, runId);
    assert.equal(record.session_id, 'test-session-basic');
    assert.equal(record.provider_calls, 1, 'one chat() call must count as one provider call');
    assert.equal(record.audit_redrives, 0, 'a clean one-turn run has no audit redrives');
    assert.equal(record.no_progress_redrives, 0, 'a clean one-turn run has no no-progress redrives');
    assert.equal(record.redrive_total, 0, 'a clean one-turn run has no redrives at all');
    assert.ok(record.created_at && !Number.isNaN(Date.parse(record.created_at)), 'created_at must be a parseable timestamp');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('a forced brain write failure leaves the run result completely untouched', async (t) => {
  const original = process.env.MEMDA_RUN_METRICS_PERSIST;
  t.after(() => {
    if (original === undefined) delete process.env.MEMDA_RUN_METRICS_PERSIST;
    else process.env.MEMDA_RUN_METRICS_PERSIST = original;
  });
  delete process.env.MEMDA_RUN_METRICS_PERSIST;

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-metrics-persist-fail-'));
  initGitProject(cwd);
  const brain = makeFakeBrain({ throwOnSetKv: true });
  const runId = 'test-run-write-failure';

  const originalConsoleError = console.error;
  const errorLines = [];
  console.error = (...args) => { errorLines.push(args.join(' ')); };
  try {
    const result = await runAgentLoop('do the task', {
      cwd,
      provider: makeOneTurnProvider(),
      model: 'fake-model',
      maxTurns: 1,
      brain,
      runSessionId: runId,
      chatSessionId: 'test-session-write-failure',
    });
    // The run result must be fully successful and unaffected by the brain
    // write failure — the write happens strictly after the result exists.
    assert.equal(result.success, true);
    assert.equal(result.sessionId, runId);
    assert.ok(result.output);

    await flushWriteBehind();
    // The write failure must have surfaced only as a logged line, never as
    // a thrown/unhandled rejection that could have crashed the process.
    assert.ok(errorLines.some((line) => /run_metrics persist failed/.test(line)), 'the failure must be reported via console.error');
  } finally {
    console.error = originalConsoleError;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('MEMDA_RUN_METRICS_PERSIST=0 writes nothing', async (t) => {
  const original = process.env.MEMDA_RUN_METRICS_PERSIST;
  t.after(() => {
    if (original === undefined) delete process.env.MEMDA_RUN_METRICS_PERSIST;
    else process.env.MEMDA_RUN_METRICS_PERSIST = original;
  });
  process.env.MEMDA_RUN_METRICS_PERSIST = '0';
  assert.equal(isRunMetricsPersistEnabled(), false);

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-metrics-persist-flagoff-'));
  initGitProject(cwd);
  const brain = makeFakeBrain();
  const runId = 'test-run-flag-off';

  try {
    const result = await runAgentLoop('do the task', {
      cwd,
      provider: makeOneTurnProvider(),
      model: 'fake-model',
      maxTurns: 1,
      brain,
      runSessionId: runId,
      chatSessionId: 'test-session-flag-off',
    });
    assert.equal(result.success, true);

    await flushWriteBehind();
    // Other session-workspaces.js KV writes (workspace/anchor/user-turn/
    // changed-files bookkeeping) legitimately share this same brain double —
    // the flag must gate ONLY the run_metrics key, not brain.setKv globally.
    const runMetricsKeys = [...brain._store.keys()].filter((key) => key.startsWith('coding_run_metrics:'));
    assert.deepEqual(runMetricsKeys, [], 'no run_metrics key may be written when the flag is off');
    assert.equal(readRunMetrics(brain, runId), null);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── Unit coverage of the module itself (no orchestrator involved) ────────

test('unit: persistRunMetricsWriteBehind is a true write-behind (returns before the write lands)', async () => {
  const brain = makeFakeBrain();
  let writeRan = false;
  const scheduled = persistRunMetricsWriteBehind({
    brain,
    runId: 'unit-run-1',
    sessionId: 'unit-session-1',
    providerCalls: 3,
    auditRedrives: 1,
    noProgressRedrives: 2,
    redriveTotal: 3,
    scheduleWrite: (fn) => { setImmediate(() => { writeRan = true; fn(); }); },
  });
  assert.equal(scheduled, true);
  assert.equal(writeRan, false, 'the write must not have run synchronously');
  await flushWriteBehind();
  assert.equal(writeRan, true);
  const record = readRunMetrics(brain, 'unit-run-1');
  assert.deepEqual(
    { run_id: record.run_id, session_id: record.session_id, provider_calls: record.provider_calls, audit_redrives: record.audit_redrives, no_progress_redrives: record.no_progress_redrives, redrive_total: record.redrive_total },
    { run_id: 'unit-run-1', session_id: 'unit-session-1', provider_calls: 3, audit_redrives: 1, no_progress_redrives: 2, redrive_total: 3 },
  );
});

test('unit: buildRunMetricsRecord coerces missing/non-numeric counters to 0', () => {
  const record = buildRunMetricsRecord({ runId: 'r1', now: () => '2026-08-08T00:00:00.000Z' });
  assert.deepEqual(record, {
    run_id: 'r1',
    session_id: '',
    provider_calls: 0,
    audit_redrives: 0,
    no_progress_redrives: 0,
    redrive_total: 0,
    created_at: '2026-08-08T00:00:00.000Z',
  });
});

test('unit: persistRunMetricsWriteBehind is a no-op with no brain, no runId, or the flag off', () => {
  const brain = makeFakeBrain();
  assert.equal(persistRunMetricsWriteBehind({ brain: null, runId: 'x' }), false);
  assert.equal(persistRunMetricsWriteBehind({ brain, runId: '' }), false);

  const original = process.env.MEMDA_RUN_METRICS_PERSIST;
  process.env.MEMDA_RUN_METRICS_PERSIST = '0';
  try {
    assert.equal(persistRunMetricsWriteBehind({ brain, runId: 'x' }), false);
  } finally {
    if (original === undefined) delete process.env.MEMDA_RUN_METRICS_PERSIST;
    else process.env.MEMDA_RUN_METRICS_PERSIST = original;
  }
});
