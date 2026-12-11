'use strict';
// Lifecycle: WorkerStreamObserver replaces WorkerTurnCounter (Claude-only) with a
// provider-aware two-grammar parser. It still buffers
// partial lines across chunk boundaries and caps a runaway pending buffer, but `feed()` now
// returns a boolean (true iff a new turn was counted this call) and the
// class also tracks activity, a throttle signal, and a terminal outcome. The old name
// (`WorkerTurnCounter`) is kept as an alias so the three PTY feed sites compile unchanged.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { WorkerStreamObserver, WorkerTurnCounter } = require('../lib/worker-turn-counter');
function jsonl(obj) { return JSON.stringify(obj) + '\n'; }
function assistantLine(id) { return jsonl({ type: 'assistant', message: { id } }); }
describe('worker progress observations', () => {
  const { createWorkerObservability } = require('../lib/session-create/worker-observability');

  function progressFixture({ fingerprint = 'baseline', partial, error, generation = 1, turns = 40 } = {}) {
    let row = {
      generation,
      launch_json: JSON.stringify({ cwd: '/workspace', workerProfile: 'implementation' }),
      runtime_json: JSON.stringify({ progress: { generations: [{ generation, baseline: { fingerprint: 'baseline', atMs: 1 }, current: null, advisories: [] }] } }),
    };
    const killed = [];
    const session = { _workerGeneration: generation, _workerTurnCounter: { count: turns, writerActions: 0, bashCalls: 4, pendingShellCalls: 0 }, ptyProcess: { kill: () => killed.push(true) } };
    const observability = createWorkerObservability({
      getDeps: () => ({
        dbModule: {
          getWorkerSession: () => row,
          updateWorkerSession: (_id, update) => { row = { ...row, ...update }; return true; },
        },
        getSession: () => session,
        captureWorkerProgress: async () => ({ scope: 'workspace', atMs: 2, fingerprint, partial, error, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0 }),
      }),
      readWorkerRuntime: (value) => JSON.parse(value?.runtime_json || '{}'),
      getBaseStatus: () => ({ status: 'running', generation, turns: session._workerTurnCounter?.count ?? turns }),
    });
    return { observability, session, killed, readRow: () => row };
  }

  it('a status read of a 40-turn no-write worker only reports: it neither decides the stop nor kills', async () => {
    const fixture = progressFixture();
    const status = await fixture.observability.getWorkerStatusWithProgress('worker');
    assert.equal(status.status, 'running');
    assert.deepEqual(fixture.killed, []);
  });

  it('a status read reports a persisted guard stop for this generation; a repetition stop is terminal, not resumable', async () => {
    const fixture = progressFixture();
    const row = fixture.readRow();
    row.runtime_json = JSON.stringify({ ...JSON.parse(row.runtime_json), progressStop: { generation: 1, terminalCode: 'worker_repeated_action', limit: 4, used: 4, at_ms: 1 } });
    const status = await fixture.observability.getWorkerStatusWithProgress('worker');
    assert.equal(status.status, 'failed');
    assert.equal(status.failure.class, 'terminal');
    assert.equal(status.failure.resumable, false);
    assert.equal(status.failure.code, 'worker_repeated_action');
    assert.deepEqual(fixture.killed, []);
  });

  it('does not stop after Bash changed the workspace', async () => {
    const fixture = progressFixture({ fingerprint: 'changed' });
    const status = await fixture.observability.getWorkerStatusWithProgress('worker');
    assert.equal(status.status, 'running');
    assert.deepEqual(fixture.killed, []);
  });

  it('does not stop when workspace fingerprints are partial or unknown', async () => {
    for (const options of [{ partial: true }, { error: 'git_measurement_failed', fingerprint: null }]) {
      const fixture = progressFixture(options);
      const status = await fixture.observability.getWorkerStatusWithProgress('worker');
      assert.equal(status.status, 'running');
      assert.deepEqual(fixture.killed, []);
    }
  });

  it('never kills from a status read while Bash is pending or after its result', async () => {
    const fixture = progressFixture();
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    for (let turn = 1; turn < 40; turn += 1) observer.feed(assistantLine(`pending-${turn}`));
    observer.feed(jsonl({ type: 'assistant', message: { id: 'pending-40', content: [
      { type: 'tool_use', id: 'pending-bash', name: 'Bash' },
    ] } }));
    fixture.session._workerTurnCounter = observer;
    let snapshotAt = 2;
    fixture.observability = createWorkerObservability({
      getDeps: () => ({
        dbModule: {
          getWorkerSession: fixture.readRow,
          updateWorkerSession: (_id, update) => { Object.assign(fixture.readRow(), update); return true; },
        },
        getSession: () => fixture.session,
        captureWorkerProgress: async () => ({ scope: 'workspace', atMs: snapshotAt++, fingerprint: 'baseline', filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0 }),
      }),
      readWorkerRuntime: (row) => JSON.parse(row?.runtime_json || '{}'),
      getBaseStatus: () => ({ status: 'running', generation: 1, turns: observer.count }),
    });
    assert.equal(fixture.observability.scheduleWorkerObservation('worker', fixture.session), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(observer.pendingShellCalls, 1);
    assert.deepEqual(fixture.killed, []);

    observer.feed(jsonl({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'pending-bash', is_error: false },
    ] } }));
    assert.equal(fixture.observability.scheduleWorkerObservation('worker', fixture.session), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(observer.pendingShellCalls, 0);
    assert.deepEqual(fixture.killed, []);
  });

  it('does not interpret unknown pending shell state as proof the workspace is unchanged', async () => {
    const fixture = progressFixture();
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    for (let turn = 1; turn < 40; turn += 1) observer.feed(assistantLine(`unknown-${turn}`));
    observer.feed(jsonl({ type: 'assistant', message: { id: 'unknown-40', content: [
      { type: 'tool_use', name: 'Bash' },
    ] } }));
    fixture.session._workerTurnCounter = observer;
    const status = await fixture.observability.getWorkerStatusWithProgress('worker');
    assert.equal(observer.pendingShellCalls, null);
    assert.equal(status.status, 'running');
    assert.deepEqual(fixture.killed, []);
  });

  it('does not stop when a Bash action starts and completes during the workspace capture', async () => {
    let resolveCapture;
    const fixture = progressFixture();
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    for (let turn = 1; turn < 40; turn += 1) observer.feed(assistantLine(`capture-race-${turn}`));
    observer.feed(assistantLine('capture-race-40'));
    fixture.session._workerTurnCounter = observer;
    fixture.observability = createWorkerObservability({
      getDeps: () => ({
        dbModule: {
          getWorkerSession: fixture.readRow,
          updateWorkerSession: (_id, update) => { Object.assign(fixture.readRow(), update); return true; },
        },
        getSession: () => fixture.session,
        captureWorkerProgress: () => new Promise((resolve) => { resolveCapture = resolve; }),
      }),
      readWorkerRuntime: (row) => JSON.parse(row?.runtime_json || '{}'),
      getBaseStatus: () => ({ status: 'running', generation: 1, turns: 40 }),
    });
    const statusPromise = fixture.observability.getWorkerStatusWithProgress('worker');
    await Promise.resolve();
    observer.feed(jsonl({ type: 'assistant', message: { id: 'race-shell', content: [
      { type: 'tool_use', id: 'race-bash', name: 'Bash' },
    ] } }));
    observer.feed(jsonl({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'race-bash', is_error: false },
    ] } }));
    resolveCapture({ scope: 'workspace', atMs: 2, fingerprint: 'baseline', filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0 });
    const status = await statusPromise;
    assert.equal(status.status, 'running');
    assert.equal(observer.pendingShellCalls, 0);
    assert.equal(observer.bashCalls, 1);
    assert.deepEqual(fixture.killed, []);
  });

  it('keeps reporting running after a historic writer action and a later 40-turn no-write streak (the guard owns the stop)', async () => {
    const fixture = progressFixture({ turns: 0 });
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(jsonl({ type: 'assistant', message: { id: 'writer-turn', content: [
      { type: 'tool_use', id: 'edit-once', name: 'Edit' },
    ] } }));
    observer.feed(jsonl({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'edit-once' }] } }));
    for (let turn = 1; turn <= 80; turn += 1) observer.feed(assistantLine(`after-write-${turn}`));
    fixture.session._workerTurnCounter = observer;
    const status = await fixture.observability.getWorkerStatusWithProgress('worker');
    assert.equal(status.status, 'running');
    assert.equal(status.write_tool_calls, 1);
    assert.deepEqual(fixture.killed, []);
  });

  it('does not let a completed old-generation measurement stop a newer generation', async () => {
    let resolveCapture;
    const fixture = progressFixture();
    const deps = () => ({
      dbModule: {
        getWorkerSession: fixture.readRow,
        updateWorkerSession: (_id, update) => { Object.assign(fixture.readRow(), update); return true; },
      },
      getSession: () => fixture.session,
      captureWorkerProgress: () => new Promise((resolve) => { resolveCapture = resolve; }),
    });
    const observability = createWorkerObservability({ getDeps: deps, readWorkerRuntime: (row) => JSON.parse(row?.runtime_json || '{}'), getBaseStatus: () => ({ status: 'running', generation: 1, turns: 40 }) });
    const statusPromise = observability.getWorkerStatusWithProgress('worker');
    await Promise.resolve();
    fixture.readRow().generation = 2;
    fixture.session._workerGeneration = 2;
    resolveCapture({ scope: 'workspace', atMs: 2, fingerprint: 'baseline', filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0 });
    await statusPromise;
    assert.deepEqual(fixture.killed, []);
    assert.equal(JSON.parse(fixture.readRow().runtime_json).noVerifiedWriteAction, undefined);
  });

  it('reports scheduled observation errors without an unhandled rejection', async () => {
    const fixture = progressFixture({ turns: 20 });
    const reported = [];
    const observability = createWorkerObservability({
      getDeps: () => ({
        dbModule: { getWorkerSession: fixture.readRow },
        getSession: () => fixture.session,
        reportWorkerObservationError: (id, error) => reported.push([id, error.message]),
      }),
      readWorkerRuntime: (row) => JSON.parse(row?.runtime_json || '{}'),
      getBaseStatus: () => { throw new Error('status unavailable'); },
    });
    assert.equal(observability.scheduleWorkerObservation('worker', fixture.session), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reported, [['worker', 'status unavailable']]);
  });

  it('schedules observations at turn boundaries and coalesces while a measurement is busy', async () => {
    const resolveCaptures = [];
    let captures = 0;
    let databaseReads = 0;
    const fixture = progressFixture({ turns: 0 });
    fixture.readRow().launch_json = JSON.stringify({ cwd: '/workspace', workerProfile: 'legacy' });
    const deps = () => ({
      dbModule: {
        getWorkerSession: () => { databaseReads += 1; return fixture.readRow(); },
        updateWorkerSession: (_id, update) => { Object.assign(fixture.readRow(), update); return true; },
      },
      getSession: () => fixture.session,
      captureWorkerProgress: () => { captures += 1; return new Promise((resolve) => { resolveCaptures.push(resolve); }); },
    });
    const scheduled = createWorkerObservability({ getDeps: deps, readWorkerRuntime: (row) => JSON.parse(row?.runtime_json || '{}'), getBaseStatus: (_id) => ({ status: 'running', generation: 1, turns: fixture.session._workerTurnCounter.count }) });
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    fixture.session._workerTurnCounter = observer;
    for (let turn = 1; turn <= 19; turn += 1) {
      observer.feed(assistantLine(`event-${turn}`));
      assert.equal(scheduled.scheduleWorkerObservation('worker', fixture.session), false);
    }
    assert.equal(databaseReads, 0, 'subthreshold stream chunks avoid database reads');
    observer.feed(assistantLine('event-20'));
    assert.equal(scheduled.scheduleWorkerObservation('worker', fixture.session), true);
    await Promise.resolve();
    observer.feed(assistantLine('event-21'));
    for (let turn = 22; turn <= 40; turn += 1) observer.feed(assistantLine(`event-${turn}`));
    assert.equal(scheduled.scheduleWorkerObservation('worker', fixture.session), true);
    assert.equal(captures, 1, 'busy checkpoint has one capture in flight');
    resolveCaptures[0]({ scope: 'workspace', atMs: 2, fingerprint: 'baseline', filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(captures, 2, 'the latest required checkpoint is coalesced into one follow-up');
    resolveCaptures[1]({ scope: 'workspace', atMs: 3, fingerprint: 'baseline', filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0 });
    await Promise.resolve();
  });
});
describe('observer events', () => {
  const sha1 = (value) => require('node:crypto').createHash('sha1').update(value).digest('hex');
  const toolLine = (id, name, input) => jsonl({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, ...(input === undefined ? {} : { input }) }] } });

  it('emits turn, tool (with key-order-independent canonicalInput) and terminal events', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const events = [];
    const off = observer.onEvent((event) => events.push(event));
    observer.feed(toolLine('t1', 'Bash', { b: 2, a: { y: 1, x: 2 } }));
    observer.feed(toolLine('t2', 'Edit', { a: { x: 2, y: 1 }, b: 2 }));
    observer.feed(toolLine('t3', 'Bash'));
    observer.feed(jsonl({ type: 'result', subtype: 'success', result: 'done' }));
    const canonical = sha1(JSON.stringify({ a: { x: 2, y: 1 }, b: 2 }));
    assert.deepEqual(events.filter((e) => e.type === 'turn').map((e) => e.turns), [1, 2, 3]);
    const tools = events.filter((e) => e.type === 'tool');
    assert.deepEqual(tools.map((e) => [e.name, e.canonicalInput, e.isWrite]), [['Bash', canonical, false], ['Edit', canonical, true], ['Bash', null, false]]);
    assert.equal(events.filter((e) => e.type === 'terminal').length, 1);
    assert.deepEqual(observer.lastTool, { name: 'Bash', canonicalInput: null });
    off();
    observer.feed(assistantLine('after-unsubscribe'));
    assert.equal(events.filter((e) => e.type === 'turn').length, 3);
  });

  it('a throwing listener does not break parsing and is reported once', () => {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const warnings = [];
    const original = console.warn;
    console.warn = (message) => warnings.push(message);
    try {
      observer.onEvent(() => { throw Object.assign(new Error('boom'), { code: 'LISTENER_BOOM' }); });
      assert.equal(observer.feed(assistantLine('a')), true);
      assert.equal(observer.feed(assistantLine('b')), true);
    } finally { console.warn = original; }
    assert.equal(observer.count, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /LISTENER_BOOM/);
  });
});
