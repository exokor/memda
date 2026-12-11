'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { describe, before, after } = require('node:test');

const fs = require('node:fs');
const os = require('node:os');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');

const {
  createHeadlessTerminalRouter,
  createSessionHostManager,
  HostedPtyAdapter,
  SessionHostManager,
} = require('../lib/session-host-manager');
const { MIRROR_FOREGROUND_ROWS } = require('../lib/terminal-snapshot-options');
const {
  readHostCrashes,
  listHostRecords,
  probeHostAlive,
  probeHostAliveDetailed,
  writeHostRecord,
} = require('../lib/host-registry');
const { writeHandoffManifest, readHandoffManifest } = require('../lib/host-handoff');

// Observe the REAL selected route. Endpoint doubles never send/start a host.
for (const pooled of [false, true]) {
  for (const scenario of ['socket-error', 'socket-backpressure', 'ipc-error',
    'ipc-backpressure', 'preflight-refusal', 'socket-inner-refusal']) {
    test('dispatch observation ' + (pooled ? 'pool ' : 'dedicated ') + scenario, t => {
      let writes = 0, errors = 0, destroyedReads = 0;
      const failure = Object.assign(new Error('controlled dispatch failure'), { code: 'EPIPE' });
      const expected = { type: 'input', sessionId: 'observed-session', data: 'synthetic-input', inputSeq: 73 };
      const child = { connected: true, send(message) {
        assert.equal(this, child, 'IPC receiver is preserved');
        assert.deepEqual(message, { ...expected, inputEpoch: require('../lib/host-input-ack').createOwnedInputFrame(adapter, '', expected.inputSeq).inputEpoch }); writes++;
        if (scenario === 'ipc-error') throw failure;
        return false; // backlog is not rejection
      } };
      const socket = {
        get destroyed() { return scenario === 'socket-inner-refusal' && ++destroyedReads >= 2; },
        write(frame) {
          assert.equal(this, socket);
          assert.equal(frame.readUInt32LE(0), frame.length - 4);
          assert.deepEqual(JSON.parse(frame.subarray(4).toString('utf8')), { ...expected, inputEpoch: require('../lib/host-input-ack').createOwnedInputFrame(adapter, '', expected.inputSeq).inputEpoch });
          writes++;
          if (scenario === 'socket-error') throw failure;
          return false;
        },
      };
      const manager = new SessionHostManager({ usePool: pooled, logger: { log() {}, warn() {}, error() {} } });
      assert.equal(manager.dataDir, '', 'registry I/O remains disabled');
      manager._ensurePool = () => scenario === 'preflight-refusal' ? null : child;
      manager._poolClosed = false;
      manager._poolTransport = scenario.startsWith('socket-') ? 'socket' : 'ipc';
      manager._poolSocketConn = socket;
      manager.on('host-error', () => { errors++; });
      const adapter = new HostedPtyAdapter({ sessionId: expected.sessionId, autoStart: false, pooled, manager });
      adapter._transport = manager._poolTransport; adapter._socketConn = socket;
      adapter._child = scenario === 'preflight-refusal' ? null : child;
      adapter._events.on('host-error', () => { errors++; });
      t.after(() => { adapter._events.removeAllListeners(); manager.removeAllListeners(); });
      const legacyPosted = !['preflight-refusal', 'ipc-error'].includes(scenario);
      assert.equal(adapter.write(expected.data, { inputSeq: expected.inputSeq }), legacyPosted);
      assert.equal(writes, ['preflight-refusal', 'socket-inner-refusal'].includes(scenario) ? 0 : 1);
      assert.equal(errors, scenario === 'ipc-error' ? 1 : 0);
      writes = 0; errors = 0; destroyedReads = 0;
      assert.equal(typeof adapter.writeObserved, 'function', 'the real adapter exposes the observed write API');
      const observation = adapter.writeObserved(expected.data, { inputSeq: expected.inputSeq });
      const disposition = scenario.endsWith('error') ? 'dispatch-uncertain'
        : ['preflight-refusal', 'socket-inner-refusal'].includes(scenario) ? 'preflight-refused' : 'dispatch-asserted';
      assert.deepEqual(observation, { posted: legacyPosted, disposition });
      assert.equal(Object.isFrozen(observation), true);
      assert.equal(writes, ['preflight-refusal', 'socket-inner-refusal'].includes(scenario) ? 0 : 1);
      assert.equal(errors, scenario === 'ipc-error' ? 1 : 0);
    });
  }
}

for (const pooled of [false, true]) {
  for (const scenario of ['socket-error', 'socket-backpressure', 'preflight-refusal']) {
    test('actual adopted ' + (pooled ? 'pool ' : 'dedicated ') + scenario, async t => {
      let writes = 0, redials = 0, errors = 0;
      const manager = new SessionHostManager({ usePool: pooled, logger: { log() {}, warn() {}, error() {} } });
      assert.equal(manager.dataDir, '', 'registry I/O remains disabled');
      manager._ensurePool = () => assert.fail('adopted observation must not acquire a manager pool');
      manager._redialAdoptedHost = () => { redials++; };
      const conn = new EventEmitter();
      conn.destroyed = false;
      conn.write = frame => {
        const message = JSON.parse(frame.subarray(4).toString('utf8'));
        assert.deepEqual(message, { type: 'input', sessionId: 'observed-adopted', data: 'synthetic-adopted', inputSeq: 74, inputEpoch: require('../lib/host-input-ack').createOwnedInputFrame(adapter, '', 74).inputEpoch });
        writes++;
        if (scenario === 'socket-error') throw Object.assign(new Error('controlled adopted failure'), { code: 'EPIPE' });
        return false;
      };
      conn.destroy = () => { conn.destroyed = true; };
      const adopted = await manager.adoptHost({
        record: { hostId: 'synthetic-observed-host', socketPath: 'never-dialed-fixture',
          kind: pooled ? 'pool' : 'dedicated', pid: 0 },
        preDialed: { conn, decision: {}, state: { sessions: [
          { sessionId: 'observed-adopted', phase: 'running', headlessReady: true, pid: 0 },
        ] } },
      });
      const adapter = adopted.adapters.get('observed-adopted').adapter;
      adapter._child.kill = () => assert.fail('observation must not signal a process');
      adapter._events.on('host-error', () => { errors++; });
      t.after(() => { manager.hosts.clear(); manager._poolLineage.clear();
        conn.removeAllListeners(); adapter._events.removeAllListeners(); manager.removeAllListeners(); });
      if (scenario === 'preflight-refusal') conn.destroyed = true;
      const posted = scenario !== 'preflight-refusal';
      assert.equal(adapter.write('synthetic-adopted', { inputSeq: 74 }), posted);
      assert.equal(writes, posted ? 1 : 0); assert.equal(redials, posted ? 0 : 1); assert.equal(errors, 0);
      writes = 0; redials = 0; errors = 0;
      assert.equal(typeof adapter.writeObserved, 'function', 'actual adoption retains the observed API');
      const observation = adapter.writeObserved('synthetic-adopted', { inputSeq: 74 });
      assert.deepEqual(observation, { posted, disposition: scenario === 'socket-error'
        ? 'dispatch-uncertain' : posted ? 'dispatch-asserted' : 'preflight-refused' });
      assert.equal(Object.isFrozen(observation), true);
      assert.equal(writes, posted ? 1 : 0); assert.equal(redials, posted ? 0 : 1); assert.equal(errors, 0);
    });
  }
}

for (const connected of [undefined, false]) {
  test('IPC leaf refuses ' + String(connected) + ' transport without a positive legacy result', () => {
    const { postIpcFrameObserved } = require('../lib/hosted-input-dispatch');
    const child = connected === undefined ? null : { connected, send() { assert.fail('refused IPC must not send'); } };
    assert.deepEqual(postIpcFrameObserved(child, { type: 'input' }, () => assert.fail('preflight must not emit')),
      { posted: false, disposition: 'preflight-refused' });
  });
}

for (const mode of ['dedicated', 'pool', 'adopted-dedicated', 'adopted-pool']) {
  test(mode + ' retains the original outer socket failure boundary', async t => {
    let reads = 0, errors = 0, redials = 0, writes = 0;
    const failure = new Error('controlled second socket preflight failure');
    const pooled = mode.endsWith('pool');
    const manager = new SessionHostManager({ usePool: pooled, logger: { log() {}, warn() {}, error() {} } });
    manager._redialAdoptedHost = () => { redials++; };
    manager.on('host-error', () => { errors++; });
    const conn = new EventEmitter();
    conn.destroyed = false; conn.write = () => { writes++; return true; };
    conn.destroy = () => {};
    let adapter;
    if (mode.startsWith('adopted-')) {
      manager._ensurePool = () => assert.fail('adopted socket must not acquire a pool');
      const adopted = await manager.adoptHost({
        record: { hostId: 'guarded-host', socketPath: 'never-dialed', kind: pooled ? 'pool' : 'dedicated', pid: 0 },
        preDialed: { conn, decision: {}, state: { sessions: [
          { sessionId: 'guarded-adapter', phase: 'running', headlessReady: true, pid: 0 },
        ] } },
      });
      adapter = adopted.adapters.get('guarded-adapter').adapter;
      adapter._child.kill = () => assert.fail('the controlled fixture must not signal a process');
    } else {
      const child = { connected: true, send() { assert.fail('selected socket must not fall through to IPC'); } };
      manager._ensurePool = () => child; manager._poolClosed = false;
      manager._poolTransport = 'socket'; manager._poolSocketConn = conn;
      adapter = new HostedPtyAdapter({ sessionId: 'guarded-adapter', pooled, manager, autoStart: false });
      adapter._transport = 'socket'; adapter._socketConn = conn; adapter._child = child;
    }
    adapter._events.on('host-error', () => { errors++; });
    t.after(() => { manager.hosts.clear(); manager._poolLineage.clear();
      conn.removeAllListeners(); adapter._events.removeAllListeners(); manager.removeAllListeners(); });
    Object.defineProperty(conn, 'destroyed', { configurable: true, get() {
      if (++reads === 2) throw failure;
      return false;
    } });
    let legacy;
    assert.doesNotThrow(() => { legacy = adapter.write('guarded', { inputSeq: 8 }); },
      'the original outer catch handles the inner preflight error');
    assert.equal(legacy, false); assert.equal(errors, 1); assert.equal(writes, 0);
    assert.equal(redials, mode.startsWith('adopted-') ? 1 : 0);
    reads = 0; errors = 0; redials = 0;
    assert.deepEqual(adapter.writeObserved('guarded', { inputSeq: 8 }),
      { posted: false, disposition: 'dispatch-uncertain' });
    assert.equal(errors, 1); assert.equal(writes, 0);
    assert.equal(redials, mode.startsWith('adopted-') ? 1 : 0);
  });
}

for (const manager of [false, 0, '']) {
  test('a non-null invalid pooled manager preserves the original TypeError: ' + String(manager), () => {
    const adapter = new HostedPtyAdapter({ sessionId: 'invalid-observed-manager', pooled: true, manager, autoStart: false });
    assert.throws(() => adapter.write('synthetic', { inputSeq: 1 }), TypeError);
    assert.throws(() => adapter.writeObserved('synthetic', { inputSeq: 1 }), TypeError);
  });
}

for (const manager of [undefined, null]) {
  test('a truly absent pooled manager is an explicit preflight refusal: ' + String(manager), () => {
    const adapter = new HostedPtyAdapter({ sessionId: 'absent-observed-manager', pooled: true, manager, autoStart: false });
    adapter._child = { get connected() { assert.fail('a pooled writer must not fall through to dedicated IPC'); } };
    assert.equal(adapter.write('synthetic', { inputSeq: 1 }), false);
    assert.deepEqual(adapter.writeObserved('synthetic', { inputSeq: 1 }),
      { posted: false, disposition: 'preflight-refused' });
  });
}

test('observations preserve selected write, post and pool overrides without inventing endpoint proof', () => {
  const manager = new SessionHostManager({ usePool: true, logger: { log() {}, warn() {}, error() {} } });
  manager._ensurePool = () => assert.fail('an observed call must not bypass the selected pool hook');
  const adapter = new HostedPtyAdapter({ sessionId: 'override-session', autoStart: false, pooled: true, manager });
  assert.equal(typeof adapter.writeObserved, 'function');
  let calls = 0;
  manager._postToPool = () => { calls++; return true; };
  assert.deepEqual(adapter.writeObserved('pool-override', { inputSeq: 2 }),
    { posted: true, disposition: 'dispatch-uncertain' });
  assert.equal(calls, 1);
  adapter._post = () => { calls++; return false; };
  assert.deepEqual(adapter.writeObserved('post-override', { inputSeq: 3 }),
    { posted: false, disposition: 'dispatch-uncertain' });
  assert.equal(calls, 2);
  adapter.write = () => { calls++; };
  assert.deepEqual(adapter.writeObserved('write-override', { inputSeq: 4 }),
    { posted: true, disposition: 'dispatch-uncertain' });
  assert.equal(calls, 3, 'the actually selected writer runs exactly once');
});

test('later preflight cannot erase an entered endpoint and later success cannot erase uncertainty', () => {
  const adapter = new HostedPtyAdapter({ sessionId: 'joined-observation', autoStart: false });
  adapter._transport = 'ipc';
  let calls = 0, failFirst = false;
  adapter._child = { connected: true, send() {
    calls++;
    if (failFirst) { failFirst = false; throw new Error('controlled first dispatch uncertainty'); }
    return true;
  } };
  adapter._events.on('host-error', () => {});
  assert.equal(typeof adapter.writeObserved, 'function');
  const post = adapter._post;
  adapter._post = function(message) {
    const first = post.call(this, message);
    this._child.connected = false;
    post.call(this, message);
    return first;
  };
  assert.deepEqual(adapter.writeObserved('entered-then-refused', { inputSeq: 1 }),
    { posted: true, disposition: 'dispatch-asserted' });
  assert.equal(calls, 1);
  adapter._child.connected = true; failFirst = true;
  adapter._post = function(message) { post.call(this, message); return post.call(this, message); };
  assert.deepEqual(adapter.writeObserved('uncertain-then-asserted', { inputSeq: 2 }),
    { posted: true, disposition: 'dispatch-uncertain' });
  assert.equal(calls, 3);
  adapter._events.removeAllListeners();
});

test('nested forwarded message binding is restored after a selected inner hook throws', () => {
  const outer = new HostedPtyAdapter({ sessionId: 'outer-forwarded', autoStart: false });
  const inner = new HostedPtyAdapter({ sessionId: 'inner-forwarded', autoStart: false });
  assert.equal(typeof outer.writeObserved, 'function');
  const { forwardPostObservation, postIpcFrameObserved } = require('../lib/hosted-input-dispatch');
  const forwarded = { type: 'input', sessionId: 'forwarded-scope', data: 'synthetic', inputSeq: 3 };
  const failure = new Error('controlled inner forwarded hook failure');
  let writes = 0;
  inner._post = message => forwardPostObservation(message, forwarded, () => { throw failure; });
  outer._post = message => forwardPostObservation(message, forwarded, () => {
    assert.throws(() => inner.writeObserved('inner', { inputSeq: 3 }), error => error === failure);
    return postIpcFrameObserved({ connected: true, send(received) {
      assert.equal(received, forwarded); writes++; return true;
    } }, forwarded, () => assert.fail('the healthy outer endpoint must not emit an error')).posted;
  });
  assert.deepEqual(outer.writeObserved('outer', { inputSeq: 3 }),
    { posted: true, disposition: 'dispatch-asserted' });
  assert.equal(writes, 1);
});

test('nested observed writes restore their adapter scope after an inner uncertain dispatch', () => {
  const adapter = new HostedPtyAdapter({ sessionId: 'nested-observed', autoStart: false });
  adapter._transport = 'ipc';
  adapter._child = { connected: true, send(message) {
    if (message.data === 'inner') throw Object.assign(new Error('controlled inner IPC failure'), { code: 'EPIPE' });
    return true;
  } };
  adapter._events.on('host-error', () => {});
  assert.equal(typeof adapter.writeObserved, 'function');
  const original = adapter.write;
  adapter.write = function(data, meta) {
    if (data === 'outer') assert.deepEqual(this.writeObserved('inner', meta),
      { posted: false, disposition: 'dispatch-uncertain' });
    return original.call(this, data, meta);
  };
  assert.deepEqual(adapter.writeObserved('outer', { inputSeq: 5 }),
    { posted: true, disposition: 'dispatch-asserted' });
  const failure = new Error('controlled selected hook failure');
  const post = adapter._post;
  adapter._post = () => { throw failure; };
  assert.throws(() => adapter.writeObserved('throws', { inputSeq: 6 }), error => error === failure);
  adapter._post = post; adapter._child.connected = false;
  assert.deepEqual(adapter.writeObserved('after-throw', { inputSeq: 7 }),
    { posted: false, disposition: 'preflight-refused' });
  adapter._events.removeAllListeners();
});

// Hang guard for events/conditions that a pooled or dedicated host produces over IPC (`started`,
// PTY `data`, `exit`, mirror replies). Each wait resolves the moment its event arrives; the budget is
// only how long a genuinely dead host is tolerated, so it is the file's hang guard (see
// tools/wait-for.js hangGuardMsFor), never a shorter literal: fixed 5 s / 30 s deadlines timed out
// ("waiting for started", "waiting for headless-message") whenever the commit gate loaded the machine.
const HANG_GUARD_MS = hangGuardMsFor(__filename);
const EVENT_BUDGET_MS = HANG_GUARD_MS;
// Hermetic session env: a runner shell that exports CTM_WORKER_AGENT (e.g. a CTM worker tab) would
// otherwise turn every plain PTY here into a worker-display session (same fix as host-socket-protocol's plainShellEnv).
const { CTM_WORKER_AGENT: _omitWorkerAgent, ...sessionEnv } = process.env;

test('recovery protection retains predecessor registry hints during adoption pruning', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-protected-prune-'));
  const manager = createSessionHostManager({ dataDir, logger: { log() {}, warn() {} } });
  manager.isRecoveryProtectedHost = (hostId) => hostId === 'protected-predecessor';
  const makeRecord = (hostId) => ({ hostId, kind: 'pool', pid: 123, socketPath: '/tmp/fixture.sock', sessionIds: ['target', 'sibling'], serverBootId: 'prior-boot' });
  try {
    await writeHostRecord(dataDir, makeRecord('protected-predecessor'));
    await writeHostRecord(dataDir, makeRecord('ordinary-stale-host'));
    await manager._pruneStaleSessionListingsAsync(['target'], 'adopted-successor');
    const records = await listHostRecords(dataDir);
    assert.deepEqual(records.find((record) => record.hostId === 'protected-predecessor').sessionIds, ['target', 'sibling']);
    assert.deepEqual(records.find((record) => record.hostId === 'ordinary-stale-host').sessionIds, ['sibling']);
  } finally { await fs.promises.rm(dataDir, { recursive: true, force: true }); }
});

test('handoff manifest drops structurally valid receipts bound to a different session or generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recipe-manifest-'));
  const recipe = (ctmSessionId, processGeneration) => ({
    version: 1, ctmSessionId, processGeneration, harness: 'codex-cli', providerThreadId: null,
    routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null, transitionId: null,
  });
  const base = (sessionId, modelExecutionRecipe) => ({
    sessionId, fdIndex: 3, pid: 4242, cols: 80, rows: 24, mirrorSeed: { data: '' },
    modelProcessGeneration: 3, modelExecutionRecipe,
  });
  try {
    const file = path.join(dir, 'mismatch.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, oldHostId: 'old', entries: [
      base('session-a', recipe('session-b', 3)),
      { ...base('session-c', recipe('session-c', 4)), fdIndex: 4 },
    ] }), { mode: 0o600 });
    const entries = readHandoffManifest(file).entries;
    assert.equal('modelExecutionRecipe' in entries[0], false);
    assert.equal('modelExecutionRecipe' in entries[1], false);
    assert.equal(fs.existsSync(file), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function waitForEvent(emitter, eventName, predicate = () => true, timeoutMs = EVENT_BUDGET_MS) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${eventName} after ${Date.now() - startedAt}ms`));
    }, timeoutMs);
    const onEvent = (...args) => {
      if (!predicate(...args)) return;
      cleanup();
      resolve(args.length > 1 ? args : args[0]);
    };
    const cleanup = () => {
      clearTimeout(timer);
      emitter.off(eventName, onEvent);
    };
    emitter.on(eventName, onEvent);
  });
}

function waitForCondition(predicate, timeoutMs = EVENT_BUDGET_MS, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        if (predicate()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start >= timeoutMs) return reject(new Error(`Timed out waiting for condition after ${Date.now() - start}ms`));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function workerDisplayFixture() {
  const assistantText = { type: 'assistant', message: { id: 'display-msg-1', content: [
    { type: 'text', text: 'Visible worker answer' },
    { type: 'tool_use', id: 'display-tool-1', name: 'Bash', input: { command: 'printf display' } },
  ] } };
  const toolResult = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'display-tool-1', content: 'PRIVATE TOOL OUTPUT' }] } };
  const finalResult = { type: 'result', subtype: 'success', result: 'Visible worker answer' };
  return {
    stream: [assistantText, toolResult, finalResult].map((record) => JSON.stringify(record)).join('\n'),
    finalRecord: JSON.stringify(finalResult),
  };
}

async function serializeHostedSession(manager, host, sessionId, requestId) {
  const serializedPromise = waitForEvent(
    manager,
    'headless-message',
    (message) => message.type === 'serialized' && message.requestId === requestId,
  );
  // queueWaitTimeoutMs 0 = no deadline: the serialize waits for the write queue to drain, however long the host takes.
  host.postHeadlessMessage({ type: 'serialize', sessionId, requestId, scrollback: 20, queueWaitTimeoutMs: 0 });
  return serializedPromise;
}

for (const pooled of [false, true]) test(`${pooled ? 'pooled' : 'dedicated'} host projects worker JSONL only into its embedded terminal`, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-display-host-'));
  const manager = createSessionHostManager({
    usePool: pooled,
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    dataDir,
    logger: { log() {}, warn() {} },
  });
  const fixture = workerDisplayFixture();
  const sessionIds = pooled ? ['pool-display-one', 'pool-display-two'] : ['dedicated-display-one'];
  const ids = sessionIds.map((sessionId, index) => `${sessionId}-${Date.now()}-${index}`);
  const hosts = ids.map((sessionId) => manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(fixture.stream)}, () => process.exit(0));`],
    cwd: '/tmp', env: { ...sessionEnv, CTM_WORKER_AGENT: 'claude' }, cols: 100, rows: 12,
  }));
  const rawOutputs = hosts.map(() => '');
  hosts.forEach((host, index) => host.onData((data) => { rawOutputs[index] += String(data || ''); }));
  try {
    await Promise.all(hosts.map((host) => Promise.all([
      waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(host._events, 'exit', () => true, EVENT_BUDGET_MS),
    ])));
    for (let index = 0; index < hosts.length; index += 1) {
      // `exit` and the PTY's `data` chunks can reach the manager on different pool transports (IPC
      // vs control socket), so under host load the exit may be observed before the last data chunk
      // (a past flake: raw prefix empty at the first assertion). Wait for the
      // stream's final record -- the deterministic end-of-output signal -- before asserting on it.
      await waitForCondition(() => rawOutputs[index].replace(/\r\n/g, '\n').endsWith(fixture.finalRecord));
      const raw = rawOutputs[index].replace(/\r\n/g, '\n');
      assert.ok(raw.startsWith('{"type":"assistant"'), `host data channel begins with raw provider JSONL (got ${JSON.stringify(raw.slice(0, 80))})`);
      assert.ok(raw.endsWith(fixture.finalRecord), 'the raw control-plane stream retains the final unterminated JSON record');
      const serialized = await serializeHostedSession(manager, hosts[index], ids[index], `display-${index}-${pooled}`);
      assert.match(serialized.data, /Visible worker answer/);
      assert.equal((serialized.data.match(/Visible worker answer/g) || []).length, 1, 'result text already shown by assistant is not repeated');
      const shown = serialized.data.replace(/\x1b\[(?:0|1|2|31|32|33|36)m/g, '');
      assert.match(shown, /• Ran printf display/);
      assert.match(shown, /└ PRIVATE TOOL OUTPUT/, 'tool output is shown under its Ran cell');
      assert.match(shown, /─ Worked/);
      assert.doesNotMatch(shown, /"type":"assistant"|"type":"result"/);
    }
    if (pooled) assert.equal(hosts[0].hostPid, hosts[1].hostPid, 'pooled contexts share the process, not formatter state');
  } finally {
    manager.terminateAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

for (const pooled of [false, true]) test(`${pooled ? 'pooled' : 'dedicated'} host preserves ordinary ANSI output without a worker marker`, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ordinary-ansi-host-'));
  const manager = createSessionHostManager({
    usePool: pooled,
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    dataDir,
    logger: { log() {}, warn() {} },
  });
  const sessionId = `ordinary-ansi-${pooled}-${Date.now()}`;
  const ansi = '\x1b[31mORDINARY_ANSI\x1b[0m\n';
  const executionRecipe = {
    version: 1, ctmSessionId: sessionId, processGeneration: 7, harness: 'codex-cli',
    providerThreadId: '5e55a944-5e55-485d-873d-bc49d5ee4bda', routeId: null,
    wireModelId: null, profileFingerprint: null, factsRevision: null, transitionId: null,
    sourceEnvironmentReference: 'captured-empty',
  };
  const env = { ...sessionEnv, CTM_MODEL_PROCESS_GENERATION: '7', CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(executionRecipe) };
  const host = manager.createPty({
    sessionId, cmd: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(ansi)}, () => process.exit(0));`],
    cwd: '/tmp', env, cols: 80, rows: 8,
  });
  let rawOutput = '';
  host.onData((data) => { rawOutput += String(data || ''); });
  try {
    await Promise.all([
      waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(host._events, 'exit', () => true, EVENT_BUDGET_MS),
    ]);
    assert.deepEqual(host.modelExecutionRecipe, executionRecipe);
    const serialized = await serializeHostedSession(manager, host, sessionId, `ordinary-ansi-${pooled}`);
    assert.equal(rawOutput.replace(/\r\n/g, '\n'), ansi);
    assert.match(serialized.data, /ORDINARY_ANSI/);
  } finally {
    manager.terminateAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('host-closed synthesizes one exit when the pooled PTY exit message was lost', () => {
  const unregistered = [];
  const host = new HostedPtyAdapter({
    sessionId: 'lost-exit',
    autoStart: false,
    pooled: true,
    manager: { _unregister: (id) => unregistered.push(id) },
    logger: { log() {}, warn() {} },
  });
  const exits = [];
  host.onExit((event) => exits.push(event));

  host._handleChildMessage({ type: 'host-closed', sessionId: 'lost-exit', reason: 'post-exit-ttl' });
  host._handleChildMessage({ type: 'host-closed', sessionId: 'lost-exit', reason: 'duplicate' });

  assert.equal(exits.length, 1, 'the lifecycle owner receives exactly one backstop exit');
  assert.equal(exits[0].hostClosed, true);
  assert.equal(exits[0].exitCode, 1, 'unknown/lost exit fails closed rather than fabricating success');
  assert.deepEqual(unregistered, ['lost-exit']);
});

test('an EOF exit from a handed-off PTY (exitCode null, exitSource eof) reaches the exit event without throwing', () => {
  const host = new HostedPtyAdapter({
    sessionId: 'eof-exit',
    autoStart: false,
    pooled: true,
    manager: { _unregister() {} },
    logger: { log() {}, warn() {} },
  });
  const exits = [];
  host.onExit((event) => exits.push(event));
  host._handleChildMessage({ type: 'exit', sessionId: 'eof-exit', exitCode: null, signal: null, exitSource: 'eof' });
  host._handleChildMessage({ type: 'exit', sessionId: 'eof-exit', exitCode: null, signal: null, exitSource: 'eof' });
  assert.equal(exits.length, 1);
  assert.equal(exits[0].exitCode, null);
  assert.equal(exits[0].exitSource, 'eof');
});

test('started host receipt replaces an earlier execution recipe before emitting started', () => {
  const host = new HostedPtyAdapter({ sessionId: 'receipt-target', autoStart: false, pooled: true,
    manager: { _unregister() {} }, logger: { log() {}, warn() {} } });
  const staleRecipe = { version: 1, ctmSessionId: 'old-session', processGeneration: 3,
    harness: 'codex-cli', providerThreadId: null, routeId: null, wireModelId: null,
    profileFingerprint: null, factsRevision: null, transitionId: null };
  host._modelExecutionRecipe = staleRecipe;
  host.modelExecutionRecipe = staleRecipe;
  const observedAtEvent = [];
  host._events.once('started', () => observedAtEvent.push({
    started: host.started,
    pid: host.pid,
    cols: host.cols,
    rows: host.rows,
    generation: host.modelProcessGeneration,
    roots: host.modelStorageRoots,
    recipe: host._modelExecutionRecipe,
    legacyRecipe: host.modelExecutionRecipe,
  }));

  host._handleChildMessage({ type: 'started', sessionId: 'receipt-target', pid: 92, cols: 91, rows: 31,
    modelProcessGeneration: 8,
    modelStorageRoots: { HOME: '/receipt/home', CODEX_HOME: '/receipt/home/.codex', API_KEY: 'must-not-forward' },
    modelExecutionRecipe: { ...staleRecipe, processGeneration: 8 } });

  assert.deepEqual(observedAtEvent, [{ started: true, pid: 92, cols: 91, rows: 31, generation: 8,
    roots: { HOME: '/receipt/home', CODEX_HOME: '/receipt/home/.codex' },
    recipe: undefined, legacyRecipe: undefined }],
  'started listeners see the sanitized receipt and cannot observe a prior session recipe');
});

test('host-closed never duplicates a PTY exit that was already delivered', () => {
  const host = new HostedPtyAdapter({
    sessionId: 'delivered-exit',
    autoStart: false,
    pooled: true,
    manager: { _unregister() {} },
    logger: { log() {}, warn() {} },
  });
  const exits = [];
  host.onExit((event) => exits.push(event));

  host._handleChildMessage({ type: 'exit', sessionId: 'delivered-exit', exitCode: 0, signal: null });
  host._handleChildMessage({ type: 'host-closed', sessionId: 'delivered-exit', reason: 'post-exit-ttl' });

  assert.equal(exits.length, 1);
  assert.equal(exits[0].exitCode, 0);
  assert.equal(exits[0].hostClosed, undefined);
});

test('a PTY exit that wins the listener-registration race is replayed exactly once', async () => {
  const host = new HostedPtyAdapter({
    sessionId: 'early-provider-exit',
    autoStart: false,
    pooled: true,
    manager: { _unregister() {} },
    logger: { log() {}, warn() {} },
  });

  host._handleChildMessage({
    type: 'exit',
    sessionId: 'early-provider-exit',
    exitCode: 1,
    signal: null,
  });

  const exits = [];
  const subscription = host.onExit((event) => exits.push(event));
  await new Promise((resolve) => setImmediate(resolve));
  host._handleChildMessage({
    type: 'host-closed',
    sessionId: 'early-provider-exit',
    reason: 'post-exit-ttl',
  });

  assert.deepEqual(exits, [{ exitCode: 1, signal: null, spawnFailed: false }],
    'node-pty-style onExit subscriptions must observe a terminal exit even when it arrived first');
  subscription.dispose();
});

test('pooled kill has a bounded parent-side exit backstop when child IPC never replies', async (t) => {
  // The backstop is a global setTimeout in HostedPtyAdapter.kill() (lib/session-host-manager.js),
  // driven by a mock clock at the production DEFAULT_KILL_TIMEOUT_MS.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const posted = [];
  const host = new HostedPtyAdapter({
    sessionId: 'kill-timeout-exit',
    autoStart: false,
    pooled: true,
    manager: { _postToPool: (message) => { posted.push(message); return true; } },
    logger: { log() {}, warn() {} },
  });
  let exit = null;
  host._events.on('exit', (event) => { exit = event; });

  host.kill();
  t.mock.timers.tick(host._killTimeoutMs - 1);
  assert.equal(exit, null, 'the backstop must not fire before the kill timeout');
  t.mock.timers.tick(1);
  assert.ok(exit, 'the backstop must emit exit once the kill timeout elapses');

  assert.equal(posted[0].type, 'kill');
  assert.equal(exit.killTimedOut, true);
  assert.equal(exit.exitCode, 1);
  assert.equal(host.ptyClosed, true);
});

test('host lifecycle diagnostics expose bounded route and retained-exit facts', () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  const current = new HostedPtyAdapter({
    sessionId: 'diagnostic-host',
    autoStart: false,
    pooled: true,
    manager,
    logger: { log() {}, warn() {} },
  });
  const stale = new HostedPtyAdapter({
    sessionId: 'diagnostic-host',
    autoStart: false,
    pooled: true,
    manager,
    logger: { log() {}, warn() {} },
  });
  manager.hosts.set(current.sessionId, current);
  current.onExit(() => {});
  current.started = true;
  current._emitExitOnce({ exitCode: 1, signal: null });

  assert.deepEqual(manager.lifecycleStatus(current.sessionId, current), {
    routeOwned: true,
    adapterMatches: true,
    pooled: true,
    started: true,
    closed: false,
    ptyClosed: true,
    exitSeen: true,
    exitRetained: true,
    dataListenerCount: 0,
    exitListenerCount: 1,
    killBackstopPending: false,
    headlessReady: true,
  });
  assert.deepEqual(manager.lifecycleStatus(stale.sessionId, stale), {
    routeOwned: true,
    adapterMatches: false,
    pooled: true,
    started: false,
    closed: false,
    ptyClosed: false,
    exitSeen: false,
    exitRetained: false,
    dataListenerCount: 0,
    exitListenerCount: 0,
    killBackstopPending: false,
    headlessReady: true,
  });
  assert.deepEqual(manager.lifecycleStatus('missing-host', null), {
    routeOwned: false,
    adapterMatches: false,
    pooled: null,
    started: null,
    closed: null,
    ptyClosed: null,
    exitSeen: null,
    exitRetained: null,
    dataListenerCount: null,
    exitListenerCount: null,
    killBackstopPending: null,
    headlessReady: null,
  });
  manager.terminateAll();
});

test('hosted destroy transport failure keeps route ownership and rejects replacement', async () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  const host = new HostedPtyAdapter({
    sessionId: 'destroy-unavailable',
    autoStart: false,
    pooled: true,
    manager,
    logger: { log() {}, warn() {} },
  });
  manager.hosts.set(host.sessionId, host);
  manager._postToPool = () => false;

  await assert.rejects(
    manager.destroySession(host.sessionId),
    (error) => error?.code === 'SESSION_HOST_CLOSE_UNAVAILABLE',
  );
  assert.equal(manager.get(host.sessionId), host,
    'failed close must retain the old route so a replacement cannot race it');
  manager.terminateAll();
});

test('a missing pooled lineage returns typed absence instead of creating a legacy ghost mirror', () => {
  const legacyWorker = new EventEmitter();
  const legacyPosts = [];
  legacyWorker.postMessage = (message) => legacyPosts.push(message);
  legacyWorker.terminate = () => {};
  const sessionHostManager = new EventEmitter();
  sessionHostManager.postHeadlessMessage = () => false;
  sessionHostManager.ownsLineage = (id) => id === 'retired-host';
  sessionHostManager.terminateAll = () => {};
  const router = createHeadlessTerminalRouter({
    legacyWorker,
    sessionHostManager,
    statusRefreshMs: 60_000,
  });
  const replies = [];
  router.on('message', (message) => replies.push(message));

  try {
    const routed = router.postMessage({
      type: 'serialize',
      sessionId: 'retired-host',
      requestId: 'missing-serialize',
      scrollback: 20,
    });
    assert.equal(routed, false);
    assert.equal(legacyPosts.length, 0, 'hosted lineage must never fall through to legacy');
    assert.deepEqual(replies, [{
      type: 'serialized',
      sessionId: 'retired-host',
      requestId: 'missing-serialize',
      data: '',
      cols: 0,
      rows: 0,
      fp: '',
      missing: true,
    }]);
  } finally {
    router.terminate();
  }
});

test('session host owns PTY IO and embedded headless terminal state', async () => {
  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `host-${Date.now()}`;
  const outputEpoch = `epoch-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', [
      'process.stdout.write("READY\\n");',
      'process.stdin.on("data", d => process.stdout.write("ECHO:" + d));',
      'setInterval(() => {}, 1000);',
    ].join('')],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 40,
    rows: 8,
    outputEpoch,
  });

  let output = '';
  host.onData((data) => { output += data; });
  try {
    // Arm both before awaiting either: under load the host's `started` and the next
    // event arrive in one batch, and a listener armed after `started` misses it.
    await Promise.all([
      waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(host._events, 'data', (data) => String(data).includes('READY'), EVENT_BUDGET_MS),
    ]);
    assert.match(output, /READY/);

    const framePromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'frame' && msg.sessionId === sessionId,
    );
    // The emitter mints frames only for an
    // attached per-viewer delivery -- a session with no viewer emits nothing. Attach one, then
    // request the keyframe as that viewer.
    host.postHeadlessMessage({ type: 'client-attached', sessionId, clientId: 'viewer-1', socketGeneration: 1 });
    host.postHeadlessMessage({ type: 'keyframe-req', sessionId, clientId: 'viewer-1', socketGeneration: 1 });
    const frame = await framePromise;
    assert.equal(frame.outputEpoch, outputEpoch);
    assert.ok(frame.liveOutputSeq > 0, 'hosted provider output must advance frame provenance');

    host.write('hello from host\n');
    await waitForEvent(host._events, 'data', () => output.includes('ECHO:hello from host'), EVENT_BUDGET_MS);
    assert.match(output, /ECHO:hello from host/);

    const serializedPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'serialize-host',
    );
    host.postHeadlessMessage({ type: 'serialize', sessionId, requestId: 'serialize-host', scrollback: 20 });
    const serialized = await serializedPromise;
    assert.match(serialized.data, /READY/);
    assert.match(serialized.data, /ECHO:hello from host/);
  } finally {
    host.kill();
    manager.terminateAll();
  }
});

test('session host can serialize terminal state after PTY exit', async () => {
  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `host-exit-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', 'process.stdout.write("FINAL SUMMARY AFTER EXIT\\n");'],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 80,
    rows: 8,
  });
  try {
    // Arm both before awaiting either: under load the host's `started` and the next
    // event arrive in one batch, and a listener armed after `started` misses it.
    await Promise.all([
      waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(host._events, 'exit', () => true, EVENT_BUDGET_MS),
    ]);

    const serializedPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'serialize-after-exit',
    );
    host.postHeadlessMessage({
      type: 'serialize',
      sessionId,
      requestId: 'serialize-after-exit',
      scrollback: 20,
      queueWaitTimeoutMs: 0,
    });
    const serialized = await serializedPromise;
    assert.match(serialized.data, /FINAL SUMMARY AFTER EXIT/);
  } finally {
    host.kill();
    manager.terminateAll();
  }
});

// The pooled variant of this scenario is a read-only assertion against a
// shared pooled host (it only checks the frame/serialize survives the PTY's own
// exit) -- it moved into the shared-pool describe below so it reuses one pool
// fork instead of forking its own. The dedicated variant always forks its own
// worker regardless of grouping, so it stays here.
async function runSyncExitAcrossPtyExitScenario(manager, pooled, { ownsManager } = { ownsManager: true }) {
  {
    const sessionId = `${pooled ? 'pool' : 'host'}-sync-exit-${Date.now()}`;
    const marker = `${pooled ? 'POOL' : 'HOST'}_FINAL_SYNC_MARKER`;
    const outputEpoch = `epoch-${sessionId}`;
    const host = manager.createPty({
      sessionId,
      cmd: process.execPath,
      args: ['-e', [
        'process.stdout.write("\\x1b[?2026hOLD APPROVAL PROMPT\\r\\n\\x1b[?2026l");',
        'setTimeout(() => {',
        `  process.stdout.write("\\x1b[?2026h\\x1b[2J\\x1b[H${marker}\\r\\n\\x1b[?2026l", () => process.exit(0));`,
        '}, 25);',
      ].join('\n')],
      cwd: '/tmp',
      env: sessionEnv,
      cols: 80,
      rows: 8,
      outputEpoch,
    });

    try {
      // Arm both before awaiting either: under load the host's `started` and the next
      // event arrive in one batch, and a listener armed after `started` misses it.
      await Promise.all([
        waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
        waitForEvent(host._events, 'exit', () => true, EVENT_BUDGET_MS),
      ]);

      const serializedPromise = waitForEvent(
        manager,
        'headless-message',
        (msg) => msg.type === 'serialized' && msg.requestId === `serialize-${sessionId}`,
      );
      host.postHeadlessMessage({
        type: 'serialize',
        sessionId,
        requestId: `serialize-${sessionId}`,
        scrollback: 20,
        queueWaitTimeoutMs: 0,
      });
      const serialized = await serializedPromise;
      assert.match(serialized.data, new RegExp(marker));
      assert.doesNotMatch(serialized.data, /OLD APPROVAL PROMPT/);

      const framePromise = waitForEvent(
        manager,
        'headless-message',
        (msg) => msg.type === 'frame' && msg.sessionId === sessionId,
      );
      // Frames are minted per attached viewer only -- attach, then request as that viewer.
      host.postHeadlessMessage({ type: 'client-attached', sessionId, clientId: 'viewer-1', socketGeneration: 1 });
      host.postHeadlessMessage({ type: 'keyframe-req', sessionId, clientId: 'viewer-1', socketGeneration: 1 });
      const frame = await framePromise;
      assert.equal(frame.outputEpoch, outputEpoch);
      assert.ok(frame.liveOutputSeq > 0, 'hosted provider output must advance frame provenance');
    } finally {
      host.kill();
      if (ownsManager) manager.terminateAll();
    }
  }
}

test('dedicated session host preserves the final synchronized frame across PTY exit', async () => {
  const manager = createSessionHostManager({
    usePool: false,
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
  });
  await runSyncExitAcrossPtyExitScenario(manager, false);
});

// The pooled read-only tests below (mirror serialize/report/resize checks
// that never fork/kill/crash the pool process itself) share ONE pool fork via
// `sharedPool` instead of each forking its own -- see the describe() block
// further down (grep 'shared pool'). Tests that ARE about pool lifecycle
// (fork/crash/re-fork/expected-exit) keep their own dedicated pool per test,
// since sharing would make them interfere with each other or invalidate the
// very thing being tested.
async function runPooledOwnsMultiplePtysScenario(manager) {
  const firstId = `pool-one-${Date.now()}`;
  const secondId = `pool-two-${Date.now()}`;
  const first = manager.createPty({
    sessionId: firstId,
    cmd: process.execPath,
    args: ['-e', 'process.stdout.write("POOL-ONE\\n"); setInterval(() => {}, 1000);'],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 40,
    rows: 8,
  });
  const second = manager.createPty({
    sessionId: secondId,
    cmd: process.execPath,
    args: ['-e', 'process.stdout.write("POOL-TWO\\n"); setInterval(() => {}, 1000);'],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 40,
    rows: 8,
  });

  let firstOutput = '';
  let secondOutput = '';
  first.onData((data) => { firstOutput += data; });
  second.onData((data) => { secondOutput += data; });
  try {
    // Both listeners attach before either await: `started` is emitted once per adapter, and under
    // load the pool's two replies arrive in one batch, so awaiting first's before subscribing to
    // second's missed second's event entirely ("Timed out waiting for started" under gate load).
    await Promise.all([
      waitForEvent(first._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(second._events, 'started', () => true, EVENT_BUDGET_MS),
    ]);
    await waitForCondition(() => firstOutput.includes('POOL-ONE'), EVENT_BUDGET_MS);
    await waitForCondition(() => secondOutput.includes('POOL-TWO'), EVENT_BUDGET_MS);

    assert.ok(manager.isPooled(), 'manager should report pooled mode');
    assert.ok(manager._poolChild?.pid > 0, 'one pooled host process should own both sessions');
    assert.equal(first.hostPid, second.hostPid, 'both adapters should share the same pool host pid');
    assert.notEqual(first.pid, second.pid, 'each hosted PTY should still have its own child pid');

    const serializedPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'pool-serialize-two',
    );
    second.postHeadlessMessage({ type: 'serialize', sessionId: secondId, requestId: 'pool-serialize-two', scrollback: 20 });
    const serialized = await serializedPromise;
    assert.match(serialized.data, /POOL-TWO/);
  } finally {
    first.kill();
    second.kill();
  }
}

async function runLivenessProbeCannotStealControlChannelScenario(manager) {
  const sessionId = `pool-probe-control-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', 'process.stdout.write("PROBE-CONTROL\n"); setInterval(() => {}, 1000);'],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 40,
    rows: 8,
  });

  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => manager._poolTransport === 'socket'
      && manager._poolSocketConn && !manager._poolSocketConn.destroyed).catch((err) => {
      const warnings = Array.isArray(manager.logger?.lines) ? manager.logger.lines : [];
      err.message += ` -- pool transport never reached 'socket': transport=${manager._poolTransport}`
        + ` poolChild=${manager._poolChild ? manager._poolChild.pid : 'none'}`
        + ` socketConn=${manager._poolSocketConn ? (manager._poolSocketConn.destroyed ? 'destroyed' : 'open') : 'none'}`
        + ` socketPath=${manager._poolSocketPath || 'none'} warnings=${JSON.stringify(warnings.slice(-5))}`;
      throw err;
    });

    const alive = await probeHostAlive({
      pid: manager._poolPid(),
      socketPath: manager._poolSocketPath,
    }, { dialTimeoutMs: 0 });
    assert.equal(alive, true, 'the competing socket must complete a real hello/state probe');
    await new Promise((resolve) => setImmediate(resolve));

    const requestId = `serialize-after-probe-${Date.now()}`;
    const serializedPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === requestId,
    );
    assert.equal(host.postHeadlessMessage({
      type: 'serialize', sessionId, requestId, scrollback: 20,
    }), true);
    const serialized = await serializedPromise;
    assert.equal(serialized.requestId, requestId,
      'the original manager must still receive hosted replies after the probe disconnects');
  } finally {
    host.kill();
  }
}

test('a surviving pool probes compatible against its own loaded-code closure hash and records it', async () => {
  const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-pool-runtime-compat-'));
  const manager = createSessionHostManager({
    usePool: true,
    dataDir,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `pool-runtime-compat-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', 'process.stdout.write("RUNTIME-COMPAT\\n"); setInterval(() => {}, 1000);'],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 40,
    rows: 8,
  });

  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => manager._poolTransport === 'socket'
      && manager._poolSocketConn && !manager._poolSocketConn.destroyed);
    const record = { pid: manager._poolPid(), socketPath: manager._poolSocketPath };

    assert.deepEqual(await probeHostAliveDetailed(record, { dialTimeoutMs: 0 }), { alive: true, reason: 'compatible' },
      'the host hashed the same files the primary hashes from disk');
    const recorded = await waitFor(async () => {
      const found = (await listHostRecords(dataDir)).filter((r) => /^[0-9a-f]{64}$/.test(r.closureHash || ''));
      return found.length ? found : null;
    }, { intervalMs: 50, label: 'registry record with closureHash' });
    assert.ok(recorded.length, 'the registry record carries the host closureHash');
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, {
      recursive: true, force: true, maxRetries: 10, retryDelay: 50,
    });
  }
});

for (const pooled of [false, true]) test(`${pooled ? 'pooled' : 'dedicated'} host falls back to IPC when its controller socket closes`, async () => {
  const dataDir = fs.mkdtempSync(path.join('/tmp', `ctm-${pooled ? 'pool' : 'host'}-fallback-`));
  const manager = createSessionHostManager({
    usePool: pooled,
    dataDir,
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `${pooled ? 'pool' : 'host'}-ipc-fallback-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', 'process.stdout.write("IPC-FALLBACK\\n"); setInterval(() => {}, 1000);'],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 40,
    rows: 8,
  });
  const initialOutput = waitForEvent(host._events, 'data', (data) => String(data).includes('IPC-FALLBACK'), EVENT_BUDGET_MS);

  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    await initialOutput;
    await waitForCondition(() => pooled
      ? manager._poolTransport === 'socket' && manager._poolSocketConn && !manager._poolSocketConn.destroyed
      : host._transport === 'socket' && host._socketConn && !host._socketConn.destroyed);

    const controller = pooled ? manager._poolSocketConn : host._socketConn;
    controller.destroy();
    await waitForCondition(() => pooled
      ? manager._poolSocketConn === null
      : host._socketConn === null);
    assert.equal(pooled ? manager._poolTransport : host._transport, 'ipc',
      'a closed controller must re-enable inbound IPC replies');

    const requestId = `serialize-after-controller-close-${Date.now()}`;
    const serializedPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === requestId,
    );
    assert.equal(host.postHeadlessMessage({
      type: 'serialize', sessionId, requestId, scrollback: 20,
    }), true);
    const serialized = await serializedPromise;
    assert.match(serialized.data, /IPC-FALLBACK/);
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, {
      recursive: true, force: true, maxRetries: 10, retryDelay: 50,
    });
  }
});

for (const pooled of [false, true]) test(`${pooled ? 'pooled' : 'dedicated'} same-id replacement waits for the prior hosted route to close`, async () => {
  const manager = createSessionHostManager({
    usePool: pooled,
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `${pooled ? 'pool' : 'host'}-replace-${Date.now()}`;
  const spawn = (marker) => manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', `process.stdout.write("${marker}\\n"); setInterval(() => {}, 1000);`],
    cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8,
  });
  const first = spawn('FIRST_PROVIDER');
  let firstOutput = '';
  first.onData((data) => { firstOutput += data; });
  try {
    await waitForEvent(first._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => firstOutput.includes('FIRST_PROVIDER'), EVENT_BUDGET_MS);

    const closed = await manager.destroySession(sessionId);
    assert.equal(closed.status, 'closed');
    assert.equal(manager.has(sessionId), false, 'old route must be absent before replacement create');

    const second = spawn('SECOND_PROVIDER');
    let secondOutput = '';
    second.onData((data) => { secondOutput += data; });
    await waitForEvent(second._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => secondOutput.includes('SECOND_PROVIDER'), EVENT_BUDGET_MS);
    assert.equal(manager.get(sessionId), second);
    assert.match(secondOutput, /SECOND_PROVIDER/);
  } finally {
    manager.terminateAll();
  }
});

// The pooled variant is a read-only-against-the-host-process scenario
// (suppressHostKill: true means only the PTY dies, never the host/pool process),
// so it moved into the shared-pool describe below to reuse one pool fork. The
// dedicated variant always forks its own worker, so it stays here.
async function runForwardsSigtermScenario(manager, pooled, { ownsManager } = { ownsManager: true }) {
  const sessionId = `signal-${pooled ? 'pool' : 'host'}-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', [
      'process.on("SIGTERM", () => { process.stdout.write("SAW_SIGTERM\\n", () => process.exit(0)); });',
      'process.stdout.write("READY\\n");',
      'setInterval(() => {}, 1000);',
    ].join('\n')],
    cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8,
  });
  let output = '';
  host.onData(data => { output += data; });
  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => output.includes('READY'), EVENT_BUDGET_MS);
    host.kill('SIGTERM', { suppressHostKill: true });
    await waitForCondition(() => output.includes('SAW_SIGTERM'), EVENT_BUDGET_MS);
    assert.match(output, /SAW_SIGTERM/);
  } finally {
    if (ownsManager) manager.terminateAll();
  }
}

test('dedicated session host forwards an explicit SIGTERM to the PTY', async () => {
  const manager = createSessionHostManager({
    usePool: false,
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
  });
  await runForwardsSigtermScenario(manager, false);
});

test('session host seeds embedded headless terminal before spawning PTY', async () => {
  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `host-seed-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', [
      'process.stdout.write("LIVE_AFTER_SEED\\n");',
      'setInterval(() => {}, 1000);',
    ].join('')],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 80,
    rows: 8,
    initialHeadlessData: '\x1b[31mSEEDED_RED\x1b[0m\r\n',
  });

  try {
    // Arm both before awaiting either: under load the host's `started` and the next
    // event arrive in one batch, and a listener armed after `started` misses it.
    await Promise.all([
      waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(host._events, 'data', (data) => String(data).includes('LIVE_AFTER_SEED'), EVENT_BUDGET_MS),
    ]);

    const serializedPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'serialize-seeded',
    );
    host.postHeadlessMessage({
      type: 'serialize',
      sessionId,
      requestId: 'serialize-seeded',
      scrollback: 20,
      queueWaitTimeoutMs: 0,
    });
    const serialized = await serializedPromise;
    const seededAt = serialized.data.indexOf('SEEDED_RED');
    const liveAt = serialized.data.indexOf('LIVE_AFTER_SEED');
    assert.notEqual(seededAt, -1, 'seeded scrollback should be present');
    assert.notEqual(liveAt, -1, 'live PTY output should be present');
    assert.ok(seededAt < liveAt, 'seeded scrollback should precede PTY output');
    assert.match(serialized.data, /\x1b\[31mSEEDED_RED/);
  } finally {
    host.kill();
    manager.terminateAll();
  }
});

test('session host can suppress restore replay until first input', async () => {
  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `host-suppress-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', [
      'process.stdout.write("LOW_FIDELITY_REPLAY\\n");',
      'process.stdin.on("data", d => process.stdout.write("AFTER_INPUT:" + d));',
      'setInterval(() => {}, 1000);',
    ].join('')],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 80,
    rows: 8,
    initialHeadlessData: '\x1b[32mSEEDED_GREEN\x1b[0m\r\n',
    suppressPtyHeadlessUntilInput: true,
  });

  try {
    // Arm both before awaiting either: under load the host's `started` and the next
    // event arrive in one batch, and a listener armed after `started` misses it.
    await Promise.all([
      waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(host._events, 'data', (data) => String(data).includes('LOW_FIDELITY_REPLAY'), EVENT_BUDGET_MS),
    ]);

    const beforeInputPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'serialize-suppressed-before-input',
    );
    host.postHeadlessMessage({
      type: 'serialize',
      sessionId,
      requestId: 'serialize-suppressed-before-input',
      scrollback: 20,
      queueWaitTimeoutMs: 0,
    });
    const beforeInput = await beforeInputPromise;
    assert.match(beforeInput.data, /SEEDED_GREEN/);
    assert.doesNotMatch(beforeInput.data, /LOW_FIDELITY_REPLAY/);

    host.write('hello\n');
    await waitForEvent(host._events, 'data', (data) => String(data).includes('AFTER_INPUT:hello'), EVENT_BUDGET_MS);

    const afterInputPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'serialize-suppressed-after-input',
    );
    host.postHeadlessMessage({
      type: 'serialize',
      sessionId,
      requestId: 'serialize-suppressed-after-input',
      scrollback: 20,
      queueWaitTimeoutMs: 0,
    });
    const afterInput = await afterInputPromise;
    assert.match(afterInput.data, /SEEDED_GREEN/);
    assert.match(afterInput.data, /AFTER_INPUT:hello/);
  } finally {
    host.kill();
    manager.terminateAll();
  }
});

async function runPooledSeedSuppressionParityScenario(manager) {
  const sessionId = `pool-suppress-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: ['-e', [
      'process.stdout.write("POOL_LOW_FIDELITY_REPLAY\\n");',
      'process.stdin.on("data", d => process.stdout.write("POOL_AFTER_INPUT:" + d));',
      'setInterval(() => {}, 1000);',
    ].join('')],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 80,
    rows: 8,
    initialHeadlessData: '\x1b[35mPOOL_SEEDED_MAGENTA\x1b[0m\r\n',
    suppressPtyHeadlessUntilInput: true,
  });

  try {
    // Arm both before awaiting either: under load the host's `started` and the next
    // event arrive in one batch, and a listener armed after `started` misses it.
    await Promise.all([
      waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS),
      waitForEvent(host._events, 'data', (data) => String(data).includes('POOL_LOW_FIDELITY_REPLAY'), EVENT_BUDGET_MS),
    ]);

    const beforeInputPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'pool-serialize-suppressed-before-input',
    );
    host.postHeadlessMessage({
      type: 'serialize',
      sessionId,
      requestId: 'pool-serialize-suppressed-before-input',
      scrollback: 20,
      queueWaitTimeoutMs: 0,
    });
    const beforeInput = await beforeInputPromise;
    assert.match(beforeInput.data, /POOL_SEEDED_MAGENTA/);
    assert.doesNotMatch(beforeInput.data, /POOL_LOW_FIDELITY_REPLAY/);

    host.write('hello\n');
    await waitForEvent(host._events, 'data', (data) => String(data).includes('POOL_AFTER_INPUT:hello'), EVENT_BUDGET_MS);

    const afterInputPromise = waitForEvent(
      manager,
      'headless-message',
      (msg) => msg.type === 'serialized' && msg.requestId === 'pool-serialize-suppressed-after-input',
    );
    host.postHeadlessMessage({
      type: 'serialize',
      sessionId,
      requestId: 'pool-serialize-suppressed-after-input',
      scrollback: 20,
      queueWaitTimeoutMs: 0,
    });
    const afterInput = await afterInputPromise;
    assert.match(afterInput.data, /POOL_SEEDED_MAGENTA/);
    assert.match(afterInput.data, /POOL_AFTER_INPUT:hello/);
  } finally {
    host.kill();
  }
}

test('flow control forwards session-tagged pause and resume commands over each host transport', () => {
  // The old fixture benchmarked bytes from a 100KB/s child in real windows.
  // Throughput and node-pty read-stream scheduling are fixture/host properties,
  // not the product contract. The adapter's deterministic contract is forwarding
  // the exact command to the host, where node-pty owns pause/resume semantics.
  for (const pooled of [false, true]) {
    const sent = [];
    const sessionId = `host-flow-${pooled ? 'pooled' : 'dedicated'}`;
    const manager = pooled ? {
      _postToPool(message) { sent.push(message); return true; },
    } : {};
    const host = new HostedPtyAdapter({
      sessionId,
      autoStart: false,
      pooled,
      manager,
      logger: { log() {}, warn() {} },
    });
    if (!pooled) host._child = {
      connected: true,
      send(message) { sent.push(message); },
    };

    host.pause();
    host.resume();
    assert.deepEqual(sent, [
      { type: 'pause', sessionId },
      { type: 'resume', sessionId },
    ], `${pooled ? 'pooled' : 'dedicated'} transport forwards each command once in order`);

    host.closed = true;
    host.pause();
    host.resume();
    assert.equal(sent.length, 2, 'closed adapters do not emit further flow-control commands');
  }
});

async function runMirrorsReportRoundTripScenario(manager) {
  const sessionId = `pool-mirrors-report-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 120,
    rows: 30,
  });
  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);

    // requestPoolMirrorsReport() RESOLVES [] (never rejects) when its own 1 s RPC budget lapses, so a
    // single call under host load reads as "session missing" (a past flake: "mirrors
    // report includes the live pooled session" + "late mirrors-report-result after timeout"). Poll
    // until the report actually carries this session instead of treating one empty reply as truth.
    const beforeRow = await waitFor(async () => {
      const report = await manager.requestPoolMirrorsReport();
      return report.find(m => m.sessionId === sessionId) || null;
    }, { timeoutMs: EVENT_BUDGET_MS, intervalMs: 50, label: 'mirrors report includes the live pooled session' });
    assert.equal(beforeRow.cols, 120);
    assert.equal(beforeRow.rows, 30);
    assert.equal(
      beforeRow.scrollbackRows,
      MIRROR_FOREGROUND_ROWS,
      'scrollbackRows equals what new Terminal() was constructed with (MIRROR_FOREGROUND_ROWS)',
    );

    // Writing 12,000 lines must raise this session's mirror estBytes by a
    // margin consistent with the post-flip mirror cap (MIRROR_FOREGROUND_ROWS = 2000).
    // bufferLength climbs from 30 to the
    // MIRROR_FOREGROUND_ROWS-scrollback + 30-viewport cap; estBytes ≈
    // (MIRROR_FOREGROUND_ROWS + 30) * 120 * 12 bytes. We assert against 70% of that
    // model (not a hardcoded MB figure) so the test tracks the constant, not a
    // point-in-time measurement.
    const lines = Array.from({ length: 12_000 }, (_, i) => `line-${i}`).join('\r\n');
    host.postHeadlessMessage({ type: 'feed', sessionId, data: `${lines}\r\n` });
    const expectedMinBytes = (MIRROR_FOREGROUND_ROWS + 30) * 120 * 12 * 0.7;
    // Polls on the EVENT (estBytes convergence through real requestPoolMirrorsReport round trips);
    // the file's hang guard bounds it, never a local verdict deadline.
    const afterRow = await waitFor(async () => {
      const after = await manager.requestPoolMirrorsReport();
      const candidate = after.find(m => m.sessionId === sessionId);
      return candidate && candidate.estBytes - beforeRow.estBytes >= expectedMinBytes ? candidate : null;
    }, { intervalMs: 50, label: 'mirror estBytes converged after the 12,000-line feed' });
    assert.ok(afterRow,
      'mirrors report must retain the session and converge after the feed is processed');
    const deltaBytes = afterRow.estBytes - beforeRow.estBytes;
    assert.ok(
      deltaBytes >= expectedMinBytes,
      `expected mirror estBytes to grow by >=${(expectedMinBytes / 1024 / 1024).toFixed(2)}MB after 12,000 lines, grew by ${(deltaBytes / 1024 / 1024).toFixed(2)}MB (before=${beforeRow.estBytes} after=${afterRow.estBytes})`,
    );
  } finally {
    host.kill();
  }
}

// The mirror-stats RPC round trip must stay fast even
// once every session's answer carries the new attribution fields (revisionStoreBytes,
// recentFramesBytes, liveEvidenceBytes) alongside estBytes -- against the REAL pooled host
// process (workers/session-host-pool-process.js), same convention as the mirrors-report round-trip test above.
// The wall-clock RPC-latency assertion (over 10 real pooled PTYs) moved to
// session-host-manager-rpc-timing.test.js: it needs to run
// without this file's ~50 other PTY-spawn tests contending for host CPU in
// the same worker, or its <=50ms budget is measuring scheduler noise, not
// the RPC path.

test('requestPoolMirrorsReport resolves to [] (never rejects) when not pooled or the pool is down', async () => {
  const manager = createSessionHostManager({
    usePool: false,
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
  });
  assert.deepEqual(await manager.requestPoolMirrorsReport(), []);
  manager.terminateAll();
});

test('headless router sends hosted session traffic to host and unhosted traffic to legacy worker', async () => {
  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
  });
  const legacyWorker = new EventEmitter();
  const legacyMessages = [];
  const statusProbes = [];
  const legacyStats = { terminalCount: 0, controlledProbe: true };
  legacyWorker.postMessage = (msg) => {
    if (msg.type === 'get-status') {
      assert.equal(Object.hasOwn(msg, 'sessionId'), false, 'status control probes must not carry session routing');
      assert.equal(typeof msg.requestId, 'string');
      assert.notEqual(msg.requestId, '', 'status probe replies correlate to the actual waiter');
      statusProbes.push(msg);
      legacyWorker.emit('message', { type: 'headless-status', requestId: msg.requestId, stats: legacyStats });
      return;
    }
    legacyMessages.push(msg);
  };
  legacyWorker.terminate = () => Promise.resolve();

  const router = createHeadlessTerminalRouter({ legacyWorker, sessionHostManager: manager });
  const sessionId = `route-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 20,
    rows: 5,
  });

  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    const status = await router.refreshStatus();
    assert.deepEqual(status.legacy, legacyStats);
    assert.deepEqual(router.getStatus().legacy, legacyStats);
    assert.ok(statusProbes.length >= 1, 'the actual public refresh sends and receives a control probe');
    const hostedReply = waitForEvent(
      router,
      'message',
      (msg) => msg.type === 'text' && msg.requestId === 'hosted-text',
    );
    router.postMessage({ type: 'getText', sessionId, requestId: 'hosted-text' });
    const reply = await hostedReply;
    assert.equal(reply.error, undefined, 'the real hosted getText reply succeeds');
    assert.equal(legacyMessages.length, 0);

    router.postMessage({ type: 'getText', sessionId: 'legacy-session', requestId: 'legacy-text' });
    assert.deepEqual(legacyMessages, [{ type: 'getText', sessionId: 'legacy-session', requestId: 'legacy-text' }]);
  } finally {
    host.kill();
    manager.terminateAll();
    await router.terminate();
  }
});

test('resize forwards to the embedded headless mirror (not just the PTY): content wraps at the new width', async () => {
  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionId = `host-resize-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: '/bin/cat',
    args: [], // idle PTY so resize() has a live process, no output
    cwd: '/tmp',
    env: sessionEnv,
    cols: 80,
    rows: 10,
  });
  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);

    // Shrink the mirror to 3 ROWS, then feed 6 numbered lines DIRECTLY into it. A 3-row viewport can only
    // show the last few lines — the earliest ('LINE1') must have scrolled out. If only the PTY was resized
    // (the bug), the mirror stays 10 rows and ALL six lines remain in the viewport.
    host.resize(80, 3);
    host.postHeadlessMessage({ type: 'feed', sessionId, requestId: 'feed-lines', data: 'LINE1\r\nLINE2\r\nLINE3\r\nLINE4\r\nLINE5\r\nLINE6\r\n' });
    const serialized = await (() => {
      const p = waitForEvent(manager, 'headless-message', (m) => m.type === 'serialized' && m.requestId === 'serialize-resized', EVENT_BUDGET_MS);
      host.postHeadlessMessage({ type: 'serialize', sessionId, requestId: 'serialize-resized', scrollback: 0, queueWaitTimeoutMs: 0 });
      return p;
    })();
    const viewport = serialized.data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.ok(viewport.includes('LINE6'), 'latest line is visible in the viewport');
    assert.ok(!viewport.includes('LINE1'), 'oldest line scrolled out of the 3-row viewport — the mirror was resized to 3 rows');
  } finally {
    host.kill();
    manager.terminateAll();
  }
});

async function runPooledResizeScenario(manager) {
  const sessionId = `pool-resize-${Date.now()}`;
  const host = manager.createPty({
    sessionId,
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    env: sessionEnv,
    cols: 80,
    rows: 10,
  });
  try {
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);

    host.resize(80, 3);
    host.postHeadlessMessage({ type: 'feed', sessionId, data: 'POOL_LINE1\r\nPOOL_LINE2\r\nPOOL_LINE3\r\nPOOL_LINE4\r\nPOOL_LINE5\r\nPOOL_LINE6\r\n' });
    const serializedPromise = waitForEvent(
      manager,
      'headless-message',
      (m) => m.type === 'serialized' && m.requestId === 'pool-serialize-resized',
    );
    host.postHeadlessMessage({ type: 'serialize', sessionId, requestId: 'pool-serialize-resized', scrollback: 0, queueWaitTimeoutMs: 0 });
    const serialized = await serializedPromise;
    const viewport = serialized.data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.ok(viewport.includes('POOL_LINE6'), 'latest line is visible in the viewport');
    assert.ok(!viewport.includes('POOL_LINE1'), 'oldest line scrolled out of the 3-row pooled viewport');
  } finally {
    host.kill();
  }
}

// Journal visibility: sessionsRefused must survive the pooled
// 'trim-mirrors' round trip, or a refused sweep is silent to everything above
// session-host-manager.js. Unit-level and cheap on purpose -- no real pool process is
// spawned; _handlePoolMessage is exercised directly with a synthetic pool reply, the same
// message shape workers/session-host-pool-process.js relays for a real 'trim-mirrors-result'.
test('sessionsRefused survives the pooled trim-mirrors round trip', async () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  manager._poolChild = {};
  manager._poolClosed = false;
  let captured = null;
  manager._postToPool = (message) => { captured = message; return true; };

  const resultPromise = manager.requestPoolTrimMirrors({ targetRows: 300 });
  assert.ok(captured, 'a trim-mirrors request was posted to the pool');
  const requestId = captured.message.requestId;

  const sessionsRefused = { rightsizeOff: 0, archiveOff: 2, archiveRefused: 1 };
  manager._handlePoolMessage({
    type: 'headless-message',
    message: {
      type: 'trim-mirrors-result',
      requestId,
      mirrorRowsTrimmed: 0,
      sessionsTrimmed: 0,
      sessionsSkippedVisible: 0,
      sessionsRefused,
      mirrors: [],
    },
  });

  const result = await resultPromise;
  assert.deepEqual(result.sessionsRefused, sessionsRefused,
    `VIOLATED: sessionsRefused did not survive the pool round trip, got ${JSON.stringify(result.sessionsRefused)}`);
});

test('EMPTY_TRIM_MIRRORS_RESULT (no pool / timeout) carries sessionsRefused: null, not undefined', async () => {
  const manager = createSessionHostManager({ usePool: false, logger: { log() {}, warn() {} } });
  const result = await manager.requestPoolTrimMirrors({ targetRows: 300 });
  assert.equal(result.sessionsRefused, null,
    `VIOLATED: EMPTY_TRIM_MIRRORS_RESULT.sessionsRefused should be null, got ${JSON.stringify(result.sessionsRefused)}`);
});

test('a stale pool generation cannot dispatch a ready frame into the current manager', () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  const currentChild = { pid: 2026 };
  const staleChild = { pid: 2025 };
  let refreshes = 0;
  manager._poolChild = currentChild;
  manager._poolClosed = false;
  manager._refreshPoolHostRecordAsync = () => { refreshes += 1; };

  manager._handlePoolMessage({ type: 'ready' }, staleChild);

  assert.equal(refreshes, 0,
    'a frame from a retired pool generation must not mutate current-pool readiness');

  manager._handlePoolMessage({ type: 'ready' }, currentChild);
  assert.equal(refreshes, 1,
    'the current pool generation must retain normal readiness dispatch');
  manager.terminateAll();
});

test('a retired pool child IPC callback cannot refresh the current pool', async (t) => {
  const childProcess = require('node:child_process');
  const managerModulePath = require.resolve('../lib/session-host-manager');
  const originalModule = require.cache[managerModulePath];
  let fakeChild = null;
  const forkMock = t.mock.method(childProcess, 'fork', () => {
    fakeChild = new EventEmitter();
    fakeChild.pid = 4242;
    fakeChild.connected = true;
    fakeChild.unref = () => {};
    fakeChild.channel = { unref() {} };
    fakeChild.send = () => true;
    fakeChild.kill = () => true;
    return fakeChild;
  });
  delete require.cache[managerModulePath];
  const { createSessionHostManager: createFreshSessionHostManager } = require('../lib/session-host-manager');
  let manager = null;
  try {
    manager = createFreshSessionHostManager({
      usePool: true,
      dataDir: '',
      logger: { log() {}, warn() {} },
    });
    let refreshes = 0;
    t.mock.method(manager, '_refreshPoolHostRecordAsync', () => { refreshes += 1; });
    const currentChild = manager._ensurePool();
    assert.equal(currentChild, fakeChild, 'the real _ensurePool registers the fake child callback');

    currentChild.emit('message', { type: 'ready' });
    assert.equal(refreshes, 1, 'the current child IPC callback dispatches ready normally');

    const replacementChild = new EventEmitter();
    replacementChild.pid = 4243;
    manager._poolChild = replacementChild;
    manager._poolClosed = false;
    currentChild.emit('message', { type: 'ready' });
    assert.equal(refreshes, 1,
      'the actual registered IPC callback fences a retired pool generation');
  } finally {
    if (manager) {
      // No real host exists in this fixture; prevent terminateAll from sending
      // shutdown to a replacement transport that was only used as an identity.
      manager._poolChild = null;
      manager._poolClosed = true;
      await manager.terminateAll();
    }
    forkMock.mock.restore();
    if (originalModule) require.cache[managerModulePath] = originalModule;
    else delete require.cache[managerModulePath];
  }
});

// The two pool RPCs (mirrors-report, trim-mirrors) share one `_poolRequest` helper.
// The first four exercise the trim-mirrors path (the one with the confirmed defects); the last pins the
// mirrors-report contract unchanged. All use the same stub pattern: fake `_poolChild`,
// capture `_postToPool`, feed `_handlePoolMessage` synthetic replies -- no real pool process.
test('trim-mirrors result pass-through carries sessionsDeferred/targetRows/sweepRowBudget', async () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  manager._poolChild = {};
  manager._poolClosed = false;
  let captured = null;
  manager._postToPool = (message) => { captured = message; return true; };

  const resultPromise = manager.requestPoolTrimMirrors({ targetRows: 300 });
  assert.ok(captured, 'a trim-mirrors request was posted to the pool');
  const requestId = captured.message.requestId;

  manager._handlePoolMessage({
    type: 'headless-message',
    message: {
      type: 'trim-mirrors-result',
      requestId,
      mirrorRowsTrimmed: 900,
      sessionsTrimmed: 3,
      sessionsSkippedVisible: 1,
      sessionsDeferred: 3,
      targetRows: 300,
      sweepRowBudget: 8000,
      sessionsRefused: null,
      mirrors: [],
    },
  });

  const result = await resultPromise;
  assert.equal(result.sessionsDeferred, 3, 'VIOLATED: sessionsDeferred dropped');
  assert.equal(result.targetRows, 300, 'VIOLATED: targetRows dropped');
  assert.equal(result.sweepRowBudget, 8000, 'VIOLATED: sweepRowBudget dropped');
});

test('trim-mirrors timeout resolves with timedOut: true, not a fabricated empty result', async (t) => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  manager._poolChild = {};
  manager._poolClosed = false;
  manager._postToPool = () => true; // never replies
  // _poolRequest's timeout is a global setTimeout: drive the production default (1000 ms) on a mock clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const pending = manager.requestPoolTrimMirrors({ targetRows: 300 });
  t.mock.timers.tick(1000);
  const result = await pending;
  t.mock.timers.reset();
  assert.equal(result.timedOut, true, 'VIOLATED: timeout did not mark timedOut: true');
  assert.equal(result.mirrorRowsTrimmed, 0);
  assert.equal(result.sessionsTrimmed, 0);
  manager.terminateAll();
});

test('concurrent trim-mirrors calls single-flight to one pool message, both resolve the same result', async () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  manager._poolChild = {};
  manager._poolClosed = false;
  const posted = [];
  manager._postToPool = (message) => { posted.push(message); return true; };

  const p1 = manager.requestPoolTrimMirrors({ targetRows: 300 });
  const p2 = manager.requestPoolTrimMirrors({ targetRows: 999 }); // coalesced caller's targetRows is ignored
  assert.equal(posted.length, 1, `VIOLATED: expected exactly 1 pool message for 2 concurrent trim requests, got ${posted.length}`);

  const requestId = posted[0].message.requestId;
  manager._handlePoolMessage({
    type: 'headless-message',
    message: {
      type: 'trim-mirrors-result',
      requestId,
      mirrorRowsTrimmed: 300,
      sessionsTrimmed: 1,
      sessionsSkippedVisible: 0,
      sessionsDeferred: 0,
      targetRows: 300,
      sweepRowBudget: 8000,
      sessionsRefused: null,
      mirrors: [],
    },
  });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, r2, 'VIOLATED: coalesced callers resolved with different results');
  assert.equal(r1, r2, 'both callers should resolve with the SAME (identical) result object');
});

test("a trim-mirrors reply arriving AFTER its own timeout is counted, not silently dropped", async (t) => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  manager._poolChild = {};
  manager._poolClosed = false;
  let captured = null;
  manager._postToPool = (message) => { captured = message; return true; };
  // _poolRequest's timeout is a global setTimeout: drive the production default (1000 ms) on a mock clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const pending = manager.requestPoolTrimMirrors({ targetRows: 300 });
  t.mock.timers.tick(1000);
  const result = await pending;
  t.mock.timers.reset();
  assert.equal(result.timedOut, true);

  const requestId = captured.message.requestId;
  assert.doesNotThrow(() => {
    manager._handlePoolMessage({
      type: 'headless-message',
      message: {
        type: 'trim-mirrors-result',
        requestId,
        mirrorRowsTrimmed: 300,
        sessionsTrimmed: 1,
        sessionsSkippedVisible: 0,
        sessionsDeferred: 0,
        targetRows: 300,
        sweepRowBudget: 8000,
        sessionsRefused: null,
        mirrors: [],
      },
    });
  }, 'VIOLATED: late result handling threw');

  assert.equal(manager.poolRpcLateResults?.['trim-mirrors'], 1,
    `VIOLATED: poolRpcLateResults['trim-mirrors'] should be 1, got ${manager.poolRpcLateResults?.['trim-mirrors']}`);
  manager.terminateAll();
});

test('requestPoolMirrorsReport still resolves a plain array through the shared helper', async () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  manager._poolChild = {};
  manager._poolClosed = false;
  let captured = null;
  manager._postToPool = (message) => { captured = message; return true; };

  const resultPromise = manager.requestPoolMirrorsReport();
  assert.ok(captured, 'a mirrors-report request was posted to the pool');
  const requestId = captured.message.requestId;

  manager._handlePoolMessage({
    type: 'headless-message',
    message: {
      type: 'mirrors-report-result',
      requestId,
      mirrors: [{ sessionId: 'x', cols: 80, rows: 24 }],
    },
  });

  const result = await resultPromise;
  assert.deepEqual(result, [{ sessionId: 'x', cols: 80, rows: 24 }],
    'VIOLATED: requestPoolMirrorsReport must still resolve a plain array');

  // timeout still resolves []
  manager._postToPool = () => true;
  const timedOutResult = await manager.requestPoolMirrorsReport(10);
  assert.deepEqual(timedOutResult, [], 'VIOLATED: mirrors-report timeout must still resolve []');
  manager.terminateAll();
});

// This proves an
// 'input-ack' frame arriving on the POOL control transport reaches the real chain --
// _handlePoolMessage -> hosts.get(sessionId) -> HostedPtyAdapter._handleChildMessage's
// 'input-ack' case -> manager._handleInputAckFrame -> the onInputAck hook -- not just that
// _handleInputAckFrame alone forwards correctly. Same stub pattern as above: fake
// _postToPool, no real pool process, real HostedPtyAdapter via manager.createPty().
test('a pool-transport input-ack frame reaches onInputAck via the real dispatch chain', () => {
  const calls = [];
  const manager = createSessionHostManager({
    usePool: true,
    onInputAck: (sessionId, ack) => calls.push([sessionId, ack]),
    logger: { log() {}, warn() {} },
  });
  manager._postToPool = () => true; // no real pool process
  manager.createPty({ sessionId: 'X', cmd: 'cat' });

  manager._handlePoolMessage({ type: 'input-ack', sessionId: 'X', inputSeq: 7, bytes: 3, outcome: 'written', ms: 1, inputEpoch: require('../lib/host-input-ack').createOwnedInputFrame(manager.hosts.get('X'), '', 7).inputEpoch });
  assert.equal(calls.length, 1, 'VIOLATED: onInputAck was not called for a known sessionId');
  assert.deepEqual(calls[0], ['X', { inputSeq: 7, bytes: 3, outcome: 'written', code: undefined, ms: 1 }]);

  // Unknown sessionId: hosts.get() misses, so the frame must not throw and must not
  // reach the hook (there is no adapter to route it through).
  assert.doesNotThrow(() => {
    manager._handlePoolMessage({ type: 'input-ack', sessionId: 'unknown-session', inputSeq: 1, bytes: 1, outcome: 'written' });
  }, 'VIOLATED: an input-ack for an unknown sessionId must not throw');
  assert.equal(calls.length, 1, 'VIOLATED: an input-ack for an unknown sessionId must not call onInputAck');

  // outcome 'failed' passes its code through _handleInputAckFrame.
  manager._handleInputAckFrame('X', { inputSeq: 9, bytes: 2, outcome: 'failed', code: 'EAGAIN_TIMEOUT', ms: 5, inputEpoch: require('../lib/host-input-ack').createOwnedInputFrame(manager.hosts.get('X'), '', 9).inputEpoch }, manager.hosts.get('X'));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['X', { inputSeq: 9, bytes: 2, outcome: 'failed', code: 'EAGAIN_TIMEOUT', ms: 5 }]);

  manager.terminateAll();
});

// The pooled host process exits cleanly once it has held
// zero sessions for CTM_HOST_POOL_EMPTY_EXIT_MS, and the manager re-forks a
// fresh pool on the next session create instead of treating the exit as a
// crash. Clock-free: the exit is triggered causally with the pool's
// `check-empty-exit` control message (`emptySince` override) instead of
// waiting out the 10 s floor; the default/floor values are pinned below.
function withEmptyExitEnv(value) {
  const saved = {
    exitMs: process.env.CTM_HOST_POOL_EMPTY_EXIT_MS,
    checkMs: process.env.CTM_HOST_POOL_EMPTY_EXIT_CHECK_MS,
  };
  if (value === undefined) delete process.env.CTM_HOST_POOL_EMPTY_EXIT_MS;
  else process.env.CTM_HOST_POOL_EMPTY_EXIT_MS = value;
  delete process.env.CTM_HOST_POOL_EMPTY_EXIT_CHECK_MS; // the 60 s cadence never fires within a test
  return () => {
    if (saved.exitMs === undefined) delete process.env.CTM_HOST_POOL_EMPTY_EXIT_MS;
    else process.env.CTM_HOST_POOL_EMPTY_EXIT_MS = saved.exitMs;
    if (saved.checkMs === undefined) delete process.env.CTM_HOST_POOL_EMPTY_EXIT_CHECK_MS;
    else process.env.CTM_HOST_POOL_EMPTY_EXIT_CHECK_MS = saved.checkMs;
  };
}

// Causal barrier: the pool handles control messages in order and sends its
// `empty-exit` announcement synchronously from the check, so once a later
// mirrors-report round trip answers, a check that was going to exit has
// already announced it (manager._poolEmptyExit).
async function poolControlBarrier(manager) {
  const result = await manager._poolRequest({ type: 'mirrors-report', emptyResult: [], timeoutMs: HANG_GUARD_MS });
  assert.notEqual(result.timedOut, true, 'pool control barrier must be answered, not timed out');
}

async function assertNoEmptyExitFor(manager, emptySince, message) {
  const pid = manager._poolPid();
  assert.equal(manager._postToPool({ type: 'check-empty-exit', emptySince }), true);
  await poolControlBarrier(manager);
  assert.equal(manager._poolEmptyExit, false, message);
  assert.equal(manager._poolPid(), pid, message);
}

async function triggerEmptyExit(manager, emptySince, label) {
  assert.equal(manager._postToPool({ type: 'check-empty-exit', emptySince }), true);
  await waitFor(() => manager._poolChild === null, { label });
}

test('pool process empty-exits and the manager re-forks on next create', async () => {
  // Rule: never set process.env at module top level -- scoped to this test,
  // restored in the finally block below. Unset = the production 5 min default.
  const restoreEnv = withEmptyExitEnv(undefined);
  const logs = [];
  const warnings = [];
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log: (...args) => logs.push(args.join(' ')), warn: (...args) => warnings.push(args.join(' ')) },
  });
  const adoptedSessionId = `adopted-foreign-${Date.now()}`;
  const adopted = new HostedPtyAdapter({
    sessionId: adoptedSessionId,
    autoStart: false,
    pooled: true,
    manager,
    logger: { log() {}, warn() {} },
  });
  adopted._adopted = true;
  adopted._hostId = 'foreign-surviving-pool';
  adopted.started = true;
  manager.hosts.set(adoptedSessionId, adopted);
  manager._poolLineage.add(adoptedSessionId);
  try {
    const sessionId = `pool-empty-exit-${Date.now()}`;
    const host = manager.createPty({
      sessionId,
      cmd: process.execPath,
      args: ['-e', 'process.stdout.write("EMPTY-EXIT-PROBE\\n"); setInterval(() => {}, 1000);'],
      cwd: '/tmp',
      env: sessionEnv,
      cols: 40,
      rows: 8,
    });
    let output = '';
    host.onData((data) => { output += data; });
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => output.includes('EMPTY-EXIT-PROBE'), EVENT_BUDGET_MS);
    const firstPid = manager._poolPid();
    assert.ok(firstPid > 0, 'pool should have forked for the first session');

    // Immediate cleanup (not kill(), which leaves a 60s post-exit TTL before
    // the pool's own `sessions` map drops the entry) -- this is what actually
    // brings the pool's session count to zero.
    await host.terminate();
    // The pool sends host-closed only after cleanupSession removed its last
    // entry, so the pool is empty from here on.
    await waitFor(() => host.closed, { label: 'pool session host-closed after explicit shutdown' });
    // The 5 min default is unchanged -- 20 s empty (past the 10 s floor) does not exit.
    await assertNoEmptyExitFor(manager, Date.now() - 20_000,
      'an empty pool must not exit before the 5 min default empty-exit window');
    await assertNoEmptyExitFor(manager, Date.now() + 60_000,
      'a future emptySince is not yet past the window');
    // ...and past the 5 min default it exits.
    await triggerEmptyExit(manager, Date.now() - 301_000,
      'manager-owned pool exited idle after confirmed session cleanup');
    assert.ok(logs.some((line) => line.includes('exited idle')), 'a deliberate empty-exit must log quietly, not as an error');
    assert.equal(warnings.some((line) => line.includes('unexpectedly')), false,
      'a deliberate empty-exit must not be logged as an unexpected crash');
    assert.equal(manager.get(adoptedSessionId), adopted,
      'the manager\'s own empty pool exit must not unregister a foreign adopted pool route');
    assert.equal(adopted.closed, false,
      'the foreign adopted adapter remains live when only the manager-owned pool exits');

    // Re-fork on next create.
    const secondId = `pool-empty-exit-2-${Date.now()}`;
    const second = manager.createPty({
      sessionId: secondId,
      cmd: process.execPath,
      args: ['-e', 'process.stdout.write("EMPTY-EXIT-PROBE-2\\n"); setInterval(() => {}, 1000);'],
      cwd: '/tmp',
      env: sessionEnv,
      cols: 40,
      rows: 8,
    });
    let secondOutput = '';
    second.onData((data) => { secondOutput += data; });
    await waitForEvent(second._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => secondOutput.includes('EMPTY-EXIT-PROBE-2'), EVENT_BUDGET_MS);
    const secondPid = manager._poolPid();
    assert.ok(secondPid > 0, 'manager must re-fork the pool on the next session create');
    assert.notEqual(secondPid, firstPid, 'the re-forked pool must be a fresh process');
  } finally {
    manager.hosts.delete(adoptedSessionId);
    manager._poolLineage.delete(adoptedSessionId);
    manager.terminateAll();
    restoreEnv();
  }
});

test('CTM_HOST_POOL_EMPTY_EXIT_MS below the floor clamps to 10 s; check-empty-exit with emptySince 0 exits now', async () => {
  const restoreEnv = withEmptyExitEnv('1');
  const logs = [];
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log: (...args) => logs.push(args.join(' ')), warn() {} },
  });
  try {
    assert.equal(manager.prewarmPool(), true);
    await poolControlBarrier(manager);
    // A 1 ms window would exit on any check; the 10 s floor keeps a 1 s-empty pool alive.
    await assertNoEmptyExitFor(manager, Date.now() - 1_000,
      'the empty-exit window must be floored at 10 s, not the configured 1 ms');
    await triggerEmptyExit(manager, 0, 'pool exits idle on check-empty-exit with emptySince 0');
    assert.equal(manager._poolEmptyExit, false, 'the exit handler consumes the deliberate empty-exit flag');
    assert.ok(logs.some((line) => line.includes('exited idle')), 'a deliberate empty-exit must log quietly');
  } finally {
    manager.terminateAll();
    restoreEnv();
  }
});


// Clock-free tests: the adopt dial budget is a constructor option; the timer IS the
// subject here and the verdict is the timeout reason (dial-timeout / "timed out"). Reaching the
// silent socket is NOT asserted: in _dialControlSocketWithRetry the 50 ms deadline
// may fire before the async fs.access/connect under load, so whether a dial connects depends on
// wall time.
test('adoptDialTimeoutMs bounds dialHostState/adoptHost against a silent socket; default stays 3000', async () => {
  const { _internals } = require('../lib/session-host-manager');
  assert.equal(_internals.ADOPT_DIAL_TIMEOUT_MS, 3000, 'production adopt dial budget unchanged');
  assert.equal(createSessionHostManager({})._adoptDialTimeoutMs, 3000, 'the default manager uses the constant');
  const dir = fs.mkdtempSync(path.join('/tmp', 'ctm-b4-'));
  const socketPath = path.join(dir, 'silent.sock');
  const accepted = [];
  const server = require('node:net').createServer((conn) => { accepted.push(conn); }); // never replies to hello
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const manager = createSessionHostManager({ adoptDialTimeoutMs: 50 /* timing-keep: one-sided; the silent server never replies to hello */, logger: { log() {}, warn() {} } });
  try {
    assert.equal(manager._adoptDialTimeoutMs, 50);
    const record = { hostId: 'b4-silent-host', kind: 'pool', pid: process.pid, socketPath, sessionIds: [] };
    assert.deepEqual(await manager.dialHostState(record), { ok: false, reason: 'dial-timeout' });
    assert.equal(manager._preDialed.size, 0, 'a timed-out dial parks nothing');
    await assert.rejects(manager.adoptHost({ record }), /timed out/i, 'adoptHost uses the same seam');
  } finally {
    for (const conn of accepted) conn.destroy();
    await new Promise((resolve) => server.close(resolve));
    await manager.terminateAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// An UNEXPECTED pool exit (kill -9, not the deliberate empty/linger
// exit codes) must (a) log at the warn level as today, (b) append to the
// on-disk crash-death log the boot reconcile pass consults, and (c) fire the
// onDiagnostic hook -- this is the exact "kill the host" half of the kill flow.
test('an unexpected pool exit records a crash-log entry and fires onDiagnostic', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-crash-cap-test-'));
  const warnings = [];
  const diagnostics = [];
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log: () => {}, warn: (...args) => warnings.push(args.join(' ')) },
    dataDir,
    onDiagnostic: (event, details) => diagnostics.push({ event, details }),
  });
  try {
    const sessionId = `pool-crash-cap-${Date.now()}`;
    const host = manager.createPty({
      sessionId,
      cmd: process.execPath,
      args: ['-e', 'process.stdout.write("CRASH-CAP-PROBE\\n"); setInterval(() => {}, 1000);'],
      cwd: '/tmp',
      env: sessionEnv,
      cols: 40,
      rows: 8,
    });
    let output = '';
    host.onData((data) => { output += data; });
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    await waitForCondition(() => output.includes('CRASH-CAP-PROBE'), EVENT_BUDGET_MS);
    const poolPid = manager._poolPid();
    assert.ok(poolPid > 0, 'pool should have forked');

    sigkillSessionHost(poolPid);
    await waitForCondition(() => manager._poolChild === null);

    assert.ok(
      warnings.some((line) => line.includes('unexpectedly')),
      'a real kill must be logged as an unexpected exit',
    );
    assert.ok(
      diagnostics.some((d) => d.event === 'host-crash'),
      'onDiagnostic must be told about the crash',
    );
    // The crash-log append is fire-and-forget from the exit handler: poll for it, bounded by the hang guard.
    const crashes = await waitFor(async () => {
      const found = await readHostCrashes(dataDir);
      return found.length >= 1 ? found : null;
    }, { intervalMs: 50, label: 'crash-log entry recorded' });
    assert.equal(crashes.length, 1, 'exactly one crash-log entry must be recorded');
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

// A hostId this manager itself currently owns (its own live pool, or any dedicated
// host it forked itself) must never be reported as "ownable by nobody" -- this is
// the predicate server.js's boot-reconcile orphan sweep consults BEFORE treating an
// empty-sessionIds registry record as a sweepable orphan. Caught live: a freshly
// prewarmed pool writes its 'ready' record with sessionIds:[] (nothing routed to it
// yet), which the OLD sweep read as "no intersection with startup tasks" and shut
// down the current boot's own just-forked pool.
test('ownsHostId() recognizes the manager\'s own live pool and dedicated hosts, never an adopted or foreign one', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owns-hostid-test-'));
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
    dataDir,
  });
  try {
    assert.equal(manager.ownsHostId(''), false, 'an empty hostId is never owned');
    assert.equal(manager.ownsHostId('some-foreign-hostid'), false, 'an unrelated hostId is never owned');

    // Prewarm-shaped case: the pool exists (has a hostId) with ZERO sessions routed
    // yet -- exactly the state a fresh boot's prewarm leaves before any task is
    // classified. ownsHostId() must say yes regardless of session count.
    manager.prewarmPool();
    await waitForCondition(() => !!manager._poolHostId, EVENT_BUDGET_MS);
    assert.equal(manager.ownsHostId(manager._poolHostId), true, 'the manager\'s own (even session-less) live pool must be owned');

    // A REAL session on that same pool changes nothing about ownership.
    const sessionId = `owns-hostid-${Date.now()}`;
    const host = manager.createPty({
      sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8,
    });
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    assert.equal(manager.ownsHostId(manager._poolHostId), true);

    // An ADOPTED adapter's hostId (a foreign process this manager never forked)
    // must NOT be reported as owned, even though it sits in `this.hosts` too --
    // this is the exact distinction the orphan sweep needs: adopted hosts are
    // legitimately foreign and stay eligible for the sweep's other rules.
    const fakeAdoptedAdapter = { _adopted: true, _hostId: 'adopted-foreign-hostid' };
    manager.hosts.set('fake-adopted-session', fakeAdoptedAdapter);
    assert.equal(manager.ownsHostId('adopted-foreign-hostid'), false, 'an ADOPTED adapter\'s hostId must never be reported as owned');
    manager.hosts.delete('fake-adopted-session');
  } finally {
    // Awaited: an un-awaited terminateAll() let rm race the pool child's shutdown writes into
    // dataDir (ENOTEMPTY under gate load).
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// An exit this manager itself EXPECTED (registered via
// expectHostExit() before deliberately shutting the host down -- the shape
// server.js's boot-reconcile orphan sweep uses) must record ZERO crash-log
// entries, even at a "clean" exit code (0) that would otherwise be
// indistinguishable from the wasEmptyExit/wasLingerExpiry-less crash branch.
test('an expected (sweep-initiated) pool exit records zero crashes, not a host-crash', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-expected-exit-test-'));
  const warnings = [];
  const diagnostics = [];
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log: () => {}, warn: (...args) => warnings.push(args.join(' ')) },
    dataDir,
    onDiagnostic: (event, details) => diagnostics.push({ event, details }),
  });
  try {
    const sessionId = `expected-exit-${Date.now()}`;
    const host = manager.createPty({
      sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8,
    });
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    const poolHostId = manager._poolHostId;
    assert.ok(poolHostId, 'pool should have a registered hostId');

    // Same call shape server.js's _shutdownOrphanHost uses: mark the exit expected
    // BEFORE sending a real graceful shutdown-all. The pool worker's own
    // shutdownAll() exits with code 0 -- a "clean" code the old exit handler could
    // not tell apart from an actual crash.
    manager.expectHostExit(poolHostId);
    manager._postToPool({ type: 'shutdown-all', intent: 'user' });
    await waitForCondition(() => manager._poolChild === null);

    assert.ok(
      !warnings.some((line) => line.includes('unexpectedly')),
      'an expected sweep-initiated exit must never be logged as unexpected',
    );
    assert.ok(
      !diagnostics.some((d) => d.event === 'host-crash'),
      'onDiagnostic must never be told about an expected exit',
    );
    const crashes = await readHostCrashes(dataDir);
    assert.equal(crashes.length, 0, 'zero crash-log entries for an expected/intentional exit');
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

// `_refreshPoolHostRecordAsync`
// derived its own-pool record's sessionIds from `this.hosts` filtered only by
// `host._pooled` -- but an ADOPTED pooled adapter (a foreign host this manager
// merely reattached to) is ALSO `_pooled === true` (adoptHost constructs it with
// the same `pooled` option). Without excluding `_adopted`, the manager's own pool
// registry record wrongly listed a session whose PTY actually lives in a foreign
// process, so the NEXT boot's adoption dial for that session hit this manager's
// (stale, wrong) record, got 'session-not-in-host-state', and fell back to an
// unnecessary revive -- exactly the mis-listing a dev instance showed live (a session
// created on one pool ended up wrongly listed on a LATER boot's own
// different pool record too).
test('own-pool registry record excludes adopted sessions, even though they are also _pooled', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-record-adopted-test-'));
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
    dataDir,
  });
  try {
    const sessionId = `own-pool-${Date.now()}`;
    const host = manager.createPty({
      sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8,
    });
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    const poolHostId = manager._poolHostId;
    assert.ok(poolHostId, 'pool should have a registered hostId');

    // Simulate an ADOPTED pooled adapter sharing this.hosts with the genuinely-own
    // session -- same shape adoptHost() produces: `_pooled: true` AND `_adopted: true`.
    const adoptedSessionId = `adopted-foreign-${Date.now()}`;
    manager.hosts.set(adoptedSessionId, { _pooled: true, _adopted: true, terminate() {} });

    // Callers never block on the registry write (fire-and-forget for PTY
    // lifecycle paths), but the refresh returns its never-rejecting write
    // promise, so the test awaits the write itself and then reads once.
    await manager._refreshPoolHostRecordAsync();
    const records = await listHostRecords(dataDir);

    const own = records.find((r) => r.hostId === poolHostId);
    assert.ok(own, 'the manager\'s own pool record must exist');
    assert.ok(
      own.sessionIds.includes(sessionId),
      'the genuinely-own session must still be listed',
    );
    assert.ok(
      !own.sessionIds.includes(adoptedSessionId),
      'an ADOPTED (foreign-PTY) session must never be listed in the manager\'s own pool record',
    );
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, {
      recursive: true, force: true, maxRetries: 10, retryDelay: 50,
    });
  }
});

// Reverse hygiene: after adopting sessions onto a hostId, ANY other
// on-disk registry record that still lists one of those sessionIds must have them
// pruned -- a sessionId should appear in AT MOST ONE record. This exercises the
// pure prune helper directly (no forked process needed): a stale foreign record
// gets its overlapping ids stripped, a record with no overlap is left untouched.
test('_pruneStaleSessionListingsAsync removes an adopted sessionId from every OTHER on-disk record', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prune-stale-listing-test-'));
  const manager = createSessionHostManager({
    usePool: false,
    logger: { log() {}, warn() {} },
    dataDir,
  });
  try {
    const keepHostId = 'adopting-host';
    const staleHostId = 'stale-foreign-host';
    const untouchedHostId = 'unrelated-host';
    const sharedSessionId = 'session-that-moved';
    const otherSessionId = 'session-still-there';
    const unrelatedSessionId = 'session-elsewhere';

    await writeHostRecord(dataDir, {
      hostId: staleHostId, kind: 'pool', pid: 1, socketPath: '/tmp/x',
      sessionIds: [sharedSessionId, otherSessionId],
    });
    await writeHostRecord(dataDir, {
      hostId: untouchedHostId, kind: 'dedicated', pid: 2, socketPath: '/tmp/y',
      sessionIds: [unrelatedSessionId],
    });

    await manager._pruneStaleSessionListingsAsync([sharedSessionId], keepHostId);

    const records = await listHostRecords(dataDir);
    const stale = records.find((r) => r.hostId === staleHostId);
    const untouched = records.find((r) => r.hostId === untouchedHostId);
    assert.ok(stale, 'the stale record must still exist (only its sessionIds are pruned)');
    assert.ok(
      !stale.sessionIds.includes(sharedSessionId),
      'the adopted sessionId must be pruned from the OLD record that still listed it',
    );
    assert.ok(
      stale.sessionIds.includes(otherSessionId),
      'an unrelated sessionId in the same stale record must be left alone',
    );
    assert.ok(untouched, 'a record with no overlap must be untouched');
    assert.deepEqual(
      untouched.sessionIds,
      [unrelatedSessionId],
      'a record with no overlapping sessionIds must not be rewritten at all',
    );
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

// Every registry write this manager starts is fire-and-forget
// (`_writeHostRecordAsync` etc.) -- `terminateAll()` must nevertheless not resolve
// while one is still in flight. The failing shape is real and was observed as the
// host-adoption-gate fixture's ENOTEMPTY: terminateAll() resolved, the fixture
// `rm -rf`'d dataDir, and the still-pending write then created
// `<dataDir>/session-hosts/<id>.json.<pid>.<uuid>.tmp` inside the directory being
// removed (and, in production, let an in-flight ownership write land AFTER a
// removal, resurrecting a record after a clean stop).
//
// Here the rename step of the write is held open on a deferred we control: with
// the registry-op drain in place, terminateAll() cannot resolve until we release
// it, and no `.tmp` file survives the awaited teardown.
test('terminateAll() does not resolve while a registry write is still in flight', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-terminate-drain-'));
  const manager = createSessionHostManager({ usePool: false, logger: { log() {}, warn() {} }, dataDir });
  const originalRename = fs.promises.rename;
  let releaseRename;
  const renameGate = new Promise((resolve) => { releaseRename = resolve; });
  let renameHeld = false;
  fs.promises.rename = async (...args) => {
    renameHeld = true;
    await renameGate;
    return originalRename(...args);
  };
  let writePromise;
  try {
    // No hosts on this manager: terminateAll() has nothing else to wait for, so
    // "resolved" can only mean it ran ahead of its own registry I/O.
    writePromise = manager._writeHostRecordAsync({
      hostId: 'h-test', kind: 'pool', pid: process.pid, socketPath: '/tmp/x.sock', sessionIds: [],
    });
    await waitForCondition(() => renameHeld, EVENT_BUDGET_MS);

    const done = manager.terminateAll();
    const settled = [];
    done.then(() => settled.push('resolved'), (err) => settled.push(`rejected:${err?.message || err}`));
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      settled, [],
      'terminateAll() must not resolve while its own registry write is still pending',
    );

    releaseRename();
    await done;
    const hostDir = path.join(dataDir, 'session-hosts');
    const entries = fs.existsSync(hostDir) ? await fs.promises.readdir(hostDir) : [];
    assert.deepEqual(
      entries.filter((name) => name.endsWith('.tmp')), [],
      'no half-written .tmp registry file may outlive an awaited terminateAll()',
    );
  } finally {
    releaseRename();
    fs.promises.rename = originalRename;
    await writePromise?.catch(() => { /* expected: teardown races the held write */ });
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// The drain in terminateAll() must be the FIRST thing it
// does. An earlier draft put it after `hostTerminations` had been built (i.e. after
// every `host.terminate()` had been called) and before `this.hosts.clear()` -- that
// re-opens, for the duration of an await, the window the block below relies on
// being synchronous: an adopted host's async close path only acts while
// `this.hosts.get(sessionId) === adapter` still holds, so anything that yields to the
// event loop before the clear can let a close be processed (and, on the recovery
// ladder's terminal path -- lib/adopted-host-redial.js's `_declareHostDead` -- the
// host's registry record deleted) even under `intent: 'restart'`, where the record
// must survive for the next boot to adopt. A real adopted host here would mean a
// forked pool whose close timing is not deterministic, so the adapter below models
// exactly the two things that matter: the guard and the guarded removal.
test('restart teardown cannot delete an adopted host record while a registry write is held', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-drain-'));
  const manager = createSessionHostManager({ usePool: false, logger: { log() {}, warn() {} }, dataDir });
  const hostId = 'adopted-restart-host';
  const sessionId = 'adopted-restart-session';
  await writeHostRecord(dataDir, {
    hostId, kind: 'dedicated', pid: process.pid, socketPath: '/tmp/adopted.sock', sessionIds: [sessionId],
  });
  const originalRename = fs.promises.rename;
  let releaseRename;
  const renameGate = new Promise((resolve) => { releaseRename = resolve; });
  let renameHeld = false;
  fs.promises.rename = async (...args) => {
    renameHeld = true;
    await renameGate;
    return originalRename(...args);
  };
  let guardSawAdapter;
  const adapter = {
    _adopted: true, _pooled: false, _hostId: hostId, closed: false,
    terminate() {
      // An adopted host's control-socket close lands on a later turn than the
      // terminate() that caused it -- never synchronously inside it.
      setImmediate(() => {
        guardSawAdapter = manager.hosts.get(sessionId) === adapter;
        if (guardSawAdapter) manager._removeHostRecordAsync(hostId);
      });
    },
  };
  manager.hosts.set(sessionId, adapter);
  let writePromise;
  try {
    writePromise = manager._writeHostRecordAsync({
      hostId: 'held-write', kind: 'pool', pid: process.pid, socketPath: '/tmp/x.sock', sessionIds: [],
    });
    await waitForCondition(() => renameHeld, EVENT_BUDGET_MS);

    const done = manager.terminateAll({ intent: 'restart' });
    // Enough turns for a close dispatched by terminate() to be processed.
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    releaseRename();
    await done;
    await writePromise.catch(() => { /* expected: teardown races the held write */ });
    // Flush the immediate queue: terminate()'s close callback must have RUN by now
    // (asserting before it runs would read `undefined`, not the guard's verdict).
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      guardSawAdapter, false,
      'by the time any async close is processed, this.hosts.clear() must already have run (no await between the top-of-function drain and the clear)',
    );
    const records = await listHostRecords(dataDir);
    assert.ok(
      records.some((rec) => rec.hostId === hostId),
      'an intent:restart teardown must leave the adopted host record on disk for the next boot to adopt',
    );
  } finally {
    releaseRename();
    fs.promises.rename = originalRename;
    await writePromise?.catch(() => { /* expected: teardown races the held write */ });
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// hostIdForSession /
// hostRecordForId are the ledger's one lookup from a sessionId to a hostId, and
// server.js's own reconstruction of an orphan-shutdown-shaped record from this
// manager's live routing state (no async registry read on the revive path).
// These exercise the manager's own bookkeeping directly against synthetic
// entries -- adoptHost's real dial/adopt path is covered by the tests above;
// this only pins the two new accessors' lookup logic.
test('hostIdForSession returns null for an unknown/non-hosted session', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  assert.equal(manager.hostIdForSession('no-such-session'), null);
});

test('hostIdForSession resolves a dedicated host to its own sessionId-as-hostId', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  manager.hosts.set('sess-dedicated', { _hostId: 'sess-dedicated', _pooled: false });
  assert.equal(manager.hostIdForSession('sess-dedicated'), 'sess-dedicated');
});

test('hostIdForSession resolves an adopted session to the foreign pool hostId', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  manager.hosts.set('sess-adopted', { _hostId: 'pool-43375', _pooled: true, _adopted: true });
  assert.equal(manager.hostIdForSession('sess-adopted'), 'pool-43375');
});

test('live fix: hostIdForSession resolves a session in this manager\'s OWN pool host to _poolHostId', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  manager._poolHostId = 'pool-23439';
  manager.hosts.set('sess-own-pool', { _pooled: true }); // no _hostId: the own-pool shape
  assert.equal(manager.hostIdForSession('sess-own-pool'), 'pool-23439');
});

test('live fix: hostIdForSession stays null for an own-pool-shaped session when no pool host is up', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  manager.hosts.set('sess-own-pool', { _pooled: true });
  assert.equal(manager.hostIdForSession('sess-own-pool'), null);
});

test('live fix: hostRecordForId for the own pool lists own-pool sessions and excludes adopted foreign ones', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  manager._poolHostId = 'pool-23439';
  manager.hosts.set('sess-own-a', { _pooled: true });
  manager.hosts.set('sess-own-b', { _pooled: true });
  manager.hosts.set('sess-adopted', { _hostId: 'pool-99999', _pooled: true, _adopted: true });
  const rec = manager.hostRecordForId('pool-23439');
  assert.equal(rec.kind, 'pool');
  assert.deepEqual(rec.sessionIds.sort(), ['sess-own-a', 'sess-own-b']);
});

test('hostRecordForId returns null when this manager has no host answering to that id', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  assert.equal(manager.hostRecordForId('never-seen'), null);
});

test('hostRecordForId reconstructs {hostId,kind,pid,socketPath,sessionIds} for a dedicated host', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  manager.hosts.set('sess-dedicated', {
    _hostId: 'sess-dedicated', _pooled: false, hostPid: 4242, _socketPath: '/tmp/sess-dedicated.sock',
  });
  assert.deepEqual(manager.hostRecordForId('sess-dedicated'), {
    hostId: 'sess-dedicated', kind: 'dedicated', pid: 4242, socketPath: '/tmp/sess-dedicated.sock', sessionIds: ['sess-dedicated'],
  });
});

test('hostRecordForId resolves this manager\'s OWN live pool hostId, listing every session routed to it', () => {
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  manager._poolHostId = 'pool-99';
  manager._poolSocketPath = '/tmp/pool-99.sock';
  manager._poolChild = { pid: 99 };
  manager.hosts.set('sess-a', { _hostId: 'pool-99', _pooled: true });
  manager.hosts.set('sess-b', { _hostId: 'pool-99', _pooled: true });
  assert.deepEqual(manager.hostRecordForId('pool-99'), {
    hostId: 'pool-99', kind: 'pool', pid: 99, socketPath: '/tmp/pool-99.sock', sessionIds: ['sess-a', 'sess-b'],
  });
});

test('hostRecordForId reconstructs a record for an ADOPTED (foreign) host from its adapter', () => {
  const manager = createSessionHostManager({ logger: { log() {}, warn() {} } });
  manager.hosts.set('sess-adopted', {
    _hostId: 'pool-43375', _pooled: true, _adopted: true, hostPid: 43375, _socketPath: '/tmp/adopted.sock',
  });
  assert.deepEqual(manager.hostRecordForId('pool-43375'), {
    hostId: 'pool-43375', kind: 'pool', pid: 43375, socketPath: '/tmp/adopted.sock', sessionIds: ['sess-adopted'],
  });
});

// Final-review fix: nothing told the primary's readiness ledger that a host
// had exited. Its per-hostId miss entries therefore outlived the process (the
// Map only grew), and because a hostId is `pool-<pid>`, a LATER host that
// reused that pid inherited the dead one's miss count -- one real deadline miss
// then killed a perfectly healthy host. The manager now announces every host
// death; server.js's listener calls hostHealth.forgetHost.
test('a normal pool-host exit emits a manager-level host-exit event carrying the hostId', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-exit-event-'));
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log: () => {}, warn: () => {} },
    dataDir,
  });
  const hostExits = [];
  manager.on('host-exit', (e) => hostExits.push(e));
  try {
    const sessionId = `host-exit-${Date.now()}`;
    const host = manager.createPty({
      sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8,
    });
    await waitForEvent(host._events, 'started', () => true, EVENT_BUDGET_MS);
    const poolHostId = manager._poolHostId;
    assert.ok(poolHostId, 'pool should have a registered hostId');

    manager.expectHostExit(poolHostId);
    manager._postToPool({ type: 'shutdown-all', intent: 'user' });
    await waitForCondition(() => manager._poolChild === null);

    assert.deepEqual(
      hostExits.map((e) => e.hostId),
      [poolHostId],
      'exactly one host-exit must be emitted, naming the host that died',
    );
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

// Shared pool: every test in this describe only makes read-only-against-
// the-pool-process assertions (serialize/resize/mirrors-report/multi-session
// routing, or a signal that only kills the PTY via suppressHostKill) -- none of
// them fork, crash, or re-fork the pool itself, so they all reuse ONE forked
// pool process instead of each forking its own. Tests about the pool's own
// lifecycle (empty-exit/re-fork, crash-log capture, expected-exit, host-exit
// event, runtime-compatibility-at-spawn, controller-socket-close fallback,
// same-id replacement) keep a dedicated pool per test above, since sharing
// would make them interfere with each other or invalidate the very thing
// being tested.
describe('shared pool: read-only pooled host scenarios reuse one pool fork', () => {
  let sharedPool;
  let sharedPoolDataDir;
  const sharedPoolWarnings = [];

  before(async () => {
    sharedPoolDataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-pool-shared-'));
    sharedPool = createSessionHostManager({
      usePool: true,
      dataDir: sharedPoolDataDir,
      poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
      // Kept (not discarded) so a scenario that times out can name WHY -- e.g. a control-socket
      // hello timeout that killed the pool -- instead of a bare "Timed out waiting for condition".
      logger: { lines: sharedPoolWarnings, log() {}, warn(line) { sharedPoolWarnings.push(String(line)); } },
    });
    // Fork the shared pool cold HERE and wait for its `ready`, so no scenario's 5 s budget also
    // pays the pool's module load of the whole headless service under gate load. Same ruling as
    // the pool test in composer-probe-contract.test.js.
    const poolChild = sharedPool._ensurePool();
    assert.ok(poolChild, 'shared pool child must fork');
    await waitForEvent(poolChild, 'message', (message) => message && message.type === 'ready');
  });

  after(async () => {
    await sharedPool.terminateAll();
    await fs.promises.rm(sharedPoolDataDir, {
      recursive: true, force: true, maxRetries: 10, retryDelay: 50,
    });
  });

  test('pooled session host owns multiple PTYs without per-session fork on the primary', async () => {
    await runPooledOwnsMultiplePtysScenario(sharedPool);
  });

  test('a liveness probe cannot steal the pooled manager control reply channel', async () => {
    await runLivenessProbeCannotStealControlChannelScenario(sharedPool);
  });

  test('pooled session host preserves the final synchronized frame across PTY exit', async () => {
    await runSyncExitAcrossPtyExitScenario(sharedPool, true, { ownsManager: false });
  });

  test('pooled session host forwards an explicit SIGTERM to the PTY', async () => {
    await runForwardsSigtermScenario(sharedPool, true, { ownsManager: false });
  });

  test('pooled session host preserves seed and suppression parity with dedicated host', async () => {
    await runPooledSeedSuppressionParityScenario(sharedPool);
  });

  test('requestPoolMirrorsReport round-trips the pooled host mirrors report over IPC', async () => {
    await runMirrorsReportRoundTripScenario(sharedPool);
  });

  test('pooled resize forwards to the embedded headless mirror', async () => {
    await runPooledResizeScenario(sharedPool);
  });
});

// Restart/resume: one stall-credited dial per host, and per-session
// retirement of an unadoptable session without touching the pool or its other sessions.
describe('adoption cannot be poisoned', () => {
  const pidIsAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const poolPath = path.join(__dirname, '..', 'workers', 'session-host-pool-process.js');
  const quiet = { log() {}, warn() {} };

  // Boot A starts a pool with N cat sessions, then exits with restart intent: the pool lingers.
  async function lingeringPool(dataDir, sessionIds, envForSession = () => sessionEnv) {
    const managerA = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'boot-a' });
    const hosts = sessionIds.map((sessionId) => managerA.createPty({
      sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: envForSession(sessionId), cols: 40, rows: 8,
    }));
    await Promise.all(hosts.map((host) => waitForEvent(host._events, 'started', () => true)));
    await waitForCondition(() => managerA._poolTransport === 'socket' && !managerA._poolSocketConn?.destroyed);
    const pid = managerA._poolPid();
    const child = managerA._poolChild;
    const record = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.pid === pid) || null,
      { intervalMs: 50, label: 'pool registry record' });
    await managerA.terminateAll({ intent: 'restart' });
    assert.ok(pidIsAlive(pid), 'the pool must survive a restart-intent terminateAll');
    return { record, pid, child, hosts };
  }

  test('model process generation survives exact host hello/adoption; invalid and legacy values do not block other sessions', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-model-generation-adopt-'));
    const validId = `generation-valid-${Date.now()}`;
    const invalidSessionId = `${validId}-invalid-session`;
    const invalidGenerationId = `${validId}-invalid-generation`;
    const legacyId = `${validId}-legacy`;
    const ids = [validId, invalidSessionId, invalidGenerationId, legacyId];
    let managerB = null;
    let pid = 0;
    let phase = 'lingeringPool';
    let diagnosticSocketPath = null;
    const net = require('node:net');
    const { createFrameDecoder } = require('../lib/host-control-protocol');
    const realCreateConnection = net.createConnection;
    const dialObservations = {
      lingeringPool: {
        dials: 0, connects: 0, chunks: 0, bytes: 0, closes: 0, decoderErrors: 0,
        frames: { state: 0, snapshot: 0, 'headless-message': 0, 'host-error': 0, other: 0 },
        lastNetworkErrorCode: null, lastHostErrorCode: null,
      },
      adoption: {
        dials: 0, connects: 0, chunks: 0, bytes: 0, closes: 0, decoderErrors: 0,
        frames: { state: 0, snapshot: 0, 'headless-message': 0, 'host-error': 0, other: 0 },
        lastNetworkErrorCode: null, lastHostErrorCode: null,
      },
    };
    const boundaryDiagnostics = () => ({
      dials: dialObservations,
      hostPidAlive: pid ? pidIsAlive(pid) : null,
      socketExists: diagnosticSocketPath ? fs.existsSync(diagnosticSocketPath) : null,
    });
    const envForSession = (id) => {
      const env = { ...sessionEnv };
      delete env.CTM_MODEL_PROCESS_GENERATION;
      if (id === validId) {
        env.CODEX_HOME = '/routed/codex-home';
        env.OPENCODE_DATA_DIR = '/routed/opencode-data';
        env.API_KEY = 'never-forward-this-secret';
      }
      if (id === validId) env.CTM_MODEL_PROCESS_GENERATION = '12345';
      if (id === validId) env.CTM_MODEL_EXECUTION_RECIPE = JSON.stringify({
        version: 1, ctmSessionId: validId, processGeneration: 12345, harness: 'codex-cli',
        providerThreadId: null, routeId: null, wireModelId: null, profileFingerprint: null,
        factsRevision: null, transitionId: null, sourceEnvironmentReference: 'captured-empty',
      });
      if (id === invalidSessionId) {
        env.CTM_MODEL_PROCESS_GENERATION = '23';
        env.CTM_MODEL_EXECUTION_RECIPE = JSON.stringify({
          version: 1, ctmSessionId: 'spoofed-session', processGeneration: 23, harness: 'codex-cli',
          providerThreadId: null, routeId: null, wireModelId: null, profileFingerprint: null,
          factsRevision: null, transitionId: null,
        });
      }
      if (id === invalidGenerationId) {
        env.CTM_MODEL_PROCESS_GENERATION = '24';
        env.CTM_MODEL_EXECUTION_RECIPE = JSON.stringify({
          version: 1, ctmSessionId: id, processGeneration: 25, harness: 'codex-cli',
          providerThreadId: null, routeId: null, wireModelId: null, profileFingerprint: null,
          factsRevision: null, transitionId: null,
        });
      }
      return env;
    };
    const observeCreateConnection = function (...args) {
      const observation = dialObservations[phase];
      observation.dials += 1;
      const conn = realCreateConnection.apply(net, args);
      const socketPath = typeof args[0] === 'string' ? args[0] : args[0]?.path;
      if (typeof socketPath !== 'string') return conn;
      diagnosticSocketPath = socketPath;
      const decoder = createFrameDecoder({
        onFrame: (frame) => {
          const type = String(frame && frame.type || 'unknown');
          const bucket = Object.hasOwn(observation.frames, type) ? type : 'other';
          observation.frames[bucket] += 1;
          if (type === 'host-error' && frame.code != null) observation.lastHostErrorCode = String(frame.code).slice(0, 80);
        },
        onError: () => { observation.decoderErrors += 1; },
      });
      conn.on('connect', () => { observation.connects += 1; });
      conn.on('data', (chunk) => {
        observation.chunks += 1;
        observation.bytes += chunk.length;
        decoder.push(chunk);
      });
      conn.on('error', (error) => {
        observation.lastNetworkErrorCode = error && error.code ? String(error.code).slice(0, 80) : null;
      });
      conn.on('close', () => { observation.closes += 1; });
      return conn;
    };
    try {
      net.createConnection = observeCreateConnection;
      const lingering = await lingeringPool(dataDir, ids, envForSession);
      pid = lingering.pid;
      diagnosticSocketPath = lingering.record.socketPath;
      phase = 'adoption';
      assert.equal(lingering.hosts.find((host) => host.sessionId === validId).modelProcessGeneration, 12345);
      assert.equal(lingering.hosts.find((host) => host.sessionId === validId).modelExecutionRecipe.sourceEnvironmentReference, 'captured-empty');
      assert.deepEqual(lingering.hosts.find((host) => host.sessionId === validId).modelStorageRoots, {
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}), CODEX_HOME: '/routed/codex-home', OPENCODE_DATA_DIR: '/routed/opencode-data',
        ...(process.env.XDG_DATA_HOME ? { XDG_DATA_HOME: process.env.XDG_DATA_HOME } : {}),
      });
      assert.equal(JSON.stringify(lingering.hosts.find((host) => host.sessionId === validId).modelStorageRoots).includes('never-forward-this-secret'), false);
      assert.equal('modelProcessGeneration' in lingering.hosts.find((host) => host.sessionId === invalidSessionId), true);
      assert.equal('modelExecutionRecipe' in lingering.hosts.find((host) => host.sessionId === invalidSessionId), false);
      assert.equal('modelExecutionRecipe' in lingering.hosts.find((host) => host.sessionId === invalidGenerationId), false);
      assert.equal('modelProcessGeneration' in lingering.hosts.find((host) => host.sessionId === legacyId), false);
      assert.equal('modelExecutionRecipe' in lingering.hosts.find((host) => host.sessionId === legacyId), false);
      managerB = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'generation-boot-b', adoptDialTimeoutMs: HANG_GUARD_MS });
      const dialed = await managerB.dialHostState(lingering.record);
      assert.equal(dialed.ok, true,
        `host hello failed: ${dialed.reason || 'missing failure reason'}; boundary=${JSON.stringify(boundaryDiagnostics())}`);
      const stateById = new Map(dialed.state.sessions.map((entry) => [entry.sessionId, entry]));
      assert.equal(stateById.get(validId).modelProcessGeneration, 12345);
      assert.equal(stateById.get(validId).modelExecutionRecipe.sourceEnvironmentReference, 'captured-empty');
      assert.deepEqual(stateById.get(validId).modelStorageRoots, lingering.hosts.find((host) => host.sessionId === validId).modelStorageRoots);
      assert.equal('modelExecutionRecipe' in stateById.get(invalidSessionId), false);
      assert.equal('modelExecutionRecipe' in stateById.get(invalidGenerationId), false);
      assert.equal('modelProcessGeneration' in stateById.get(legacyId), false);
      assert.equal('modelExecutionRecipe' in stateById.get(legacyId), false);
      const reusedValid = new HostedPtyAdapter({ sessionId: validId, autoStart: false, pooled: true,
        manager: managerB, logger: quiet });
      const staleValidRecipe = { version: 1, ctmSessionId: validId, processGeneration: 5,
        harness: 'codex-cli', providerThreadId: null, routeId: null, wireModelId: null,
        profileFingerprint: null, factsRevision: null, transitionId: null };
      reusedValid._modelExecutionRecipe = staleValidRecipe;
      reusedValid.modelExecutionRecipe = staleValidRecipe;
      const reusedInvalid = new HostedPtyAdapter({ sessionId: invalidSessionId, autoStart: false, pooled: true,
        manager: managerB, logger: quiet });
      reusedInvalid._modelExecutionRecipe = { ...staleValidRecipe, ctmSessionId: invalidSessionId, processGeneration: 5 };
      reusedInvalid.modelExecutionRecipe = reusedInvalid._modelExecutionRecipe;
      const adopted = await managerB.adoptHost({ record: lingering.record, preDialed: dialed,
        reuse: new Map([[validId, reusedValid], [invalidSessionId, reusedInvalid]]) });
      assert.equal(adopted.adapters.size, ids.length, 'invalid and legacy generations do not block other sessions');
      const adapter = adopted.adapters.get(validId).adapter;
      assert.strictEqual(adapter, reusedValid, 'adoption reuses the existing adapter identity');
      assert.equal(adapter.modelProcessGeneration, 12345);
      assert.equal(adapter.modelExecutionRecipe.sourceEnvironmentReference, 'captured-empty');
      assert.equal(adapter.modelExecutionRecipe.processGeneration, 12345,
        'the exact adopted receipt replaces the stale recipe on a reused adapter');
      assert.equal(adapter.modelExecutionRecipe.ctmSessionId, validId);
      assert.equal('_modelExecutionRecipe' in adapter, false, 'the stale private alias is removed');
      assert.deepEqual(adapter.modelStorageRoots, stateById.get(validId).modelStorageRoots);
      assert.equal('modelExecutionRecipe' in adopted.adapters.get(invalidSessionId).adapter, false);
      assert.equal('_modelExecutionRecipe' in reusedInvalid, false,
        'an invalid receipt clears a stale recipe instead of inheriting prior host identity');
      assert.equal('modelExecutionRecipe' in adopted.adapters.get(invalidGenerationId).adapter, false);
      const echoed = waitForEvent(adapter._events, 'data', (chunk) => chunk.includes('generation-adoption-stays-live'));
      adapter.write('generation-adoption-stays-live\n');
      assert.ok((await echoed).includes('generation-adoption-stays-live'));
    } catch (err) {
      const originalMessage = String(err && err.message || err).split('; boundary=')[0].slice(0, 300);
      throw new Error(`${originalMessage}; boundary=${JSON.stringify(boundaryDiagnostics())}`, { cause: err });
    } finally {
      net.createConnection = realCreateConnection;
      if (managerB) await managerB.terminateAll().catch(() => {});
      if (pid) { try { sigkillSessionHost(pid); } catch { /* expected: already gone */ } }
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('a host stalled for 2 s is dialed exactly once and adopted; a host stalled past the budget fails dial-timeout without being killed or unrecorded', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-wp2-dial-'));
    const sessionId = `wp2-dial-${Date.now()}`;
    let pid = 0;
    let managerB = null;
    const realCreateConnection = require('node:net').createConnection;
    try {
      const lingering = await lingeringPool(dataDir, [sessionId]);
      pid = lingering.pid;
      const record = lingering.record;
      managerB = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'boot-b', adoptDialTimeoutMs: HANG_GUARD_MS });

      // Leg 1: SIGSTOP, dial, SIGCONT after 2 s => ONE connection, adopted from the parked dial.
      let dials = 0;
      require('node:net').createConnection = (...args) => {
        if (args[0] === record.socketPath) dials += 1;
        return realCreateConnection(...args);
      };
      process.kill(pid, 'SIGSTOP');
      const dialing = managerB.dialHostState(record, { timeoutMs: HANG_GUARD_MS });
      const stalledAt = Date.now();
      await waitFor(() => (Date.now() - stalledAt >= 2000 ? true : null), { intervalMs: 50, label: '2 s host stall' });
      process.kill(pid, 'SIGCONT');
      const dialed = await dialing;
      assert.equal(dialed.ok, true, `dial must succeed after the stall (${dialed.reason})`);
      assert.equal(dialed.decision.reason, 'compatible');
      const { adapters } = await managerB.adoptHost({ record });
      assert.equal(adapters.size, 1, 'adoptHost adopts from the parked connection');
      assert.equal(dials, 1, 'exactly one hello/connection for dial + adopt');
      await managerB.terminateAll({ intent: 'restart' });

      // Leg 2: SIGSTOP for the whole budget => dial-timeout; the host and its record stay.
      managerB = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'boot-c' });
      process.kill(pid, 'SIGSTOP');
      // One-sided race: the host stays SIGSTOPped for the whole production adopt dial budget.
      const timedOut = await managerB.dialHostState(record);
      assert.deepEqual(timedOut, { ok: false, reason: 'dial-timeout' });
      assert.ok(pidIsAlive(pid), 'a timed-out dial must not kill the host');
      assert.ok((await listHostRecords(dataDir)).some((r) => r.pid === pid), 'a timed-out dial must not remove the record');
      assert.equal(managerB._preDialed.size, 0);
    } finally {
      require('node:net').createConnection = realCreateConnection;
      if (pid) { try { process.kill(pid, 'SIGCONT'); sigkillSessionHost(pid); } catch { /* expected: already gone */ } }
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('an unadoptable session is retired alone -- one adapter adopted, shutdown-session-ack received, pool pid unchanged, the other PTY still echoes', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-wp2-partial-'));
    const stamp = Date.now();
    const okId = `wp2-ok-${stamp}`;
    const badId = `wp2-bad-${stamp}`;
    let pid = 0;
    let managerB = null;
    try {
      const lingering = await lingeringPool(dataDir, [okId, badId]);
      pid = lingering.pid;
      managerB = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'boot-b', adoptDialTimeoutMs: HANG_GUARD_MS });
      const dialed = await managerB.dialHostState(lingering.record);
      assert.equal(dialed.ok, true);
      assert.equal(dialed.state.sessions.filter((s) => s.phase === 'running').length, 2);
      // Drive the missing-mirror path: the host's state reply reports no current-format mirror for badId.
      dialed.state.sessions.find((s) => s.sessionId === badId).headlessReady = false;
      const adopted = await managerB.adoptHost({ record: lingering.record, preDialed: dialed });
      assert.deepEqual([...adopted.adapters.keys()], [okId]);
      assert.deepEqual(adopted.adoptedSessionIds, [okId]);
      assert.deepEqual(adopted.unadoptableSessionIds, [badId]);

      assert.equal(await managerB.shutdownSession(lingering.record.hostId, badId), true, 'the host must reply shutdown-session-ack');
      assert.equal(pid, managerB.hosts.get(okId).hostPid, 'the adopted session still belongs to the SAME pool pid');
      assert.ok(pidIsAlive(pid), 'retiring one session must not kill the pool');
      const state = await new Promise((resolve) => {
        const probe = require('node:net').createConnection(lingering.record.socketPath);
        probe.on('error', () => resolve(null));
        const { createFrameDecoder, encodeFrame, CONTROL_CONNECTION_ROLE, PROTOCOL_VERSION, FLOOR_VERSION } = require('../lib/host-control-protocol');
        const decoder = createFrameDecoder({ onFrame: (m) => { if (m.type === 'state') { probe.destroy(); resolve(m); } }, onError: () => resolve(null) });
        probe.on('data', (c) => decoder.push(c));
        probe.on('connect', () => probe.write(encodeFrame({ type: 'hello', serverBootId: 'probe', connectionRole: CONTROL_CONNECTION_ROLE.PROBE, lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION })));
      });
      assert.deepEqual(state.sessions.map((s) => s.sessionId), [okId], 'only the retired session left the host');

      const { adapter } = adopted.adapters.get(okId);
      const echoed = waitForEvent(adapter._events, 'data', (chunk) => chunk.includes('wp2-still-echoes'));
      adapter.write('wp2-still-echoes\n');
      assert.ok((await echoed).includes('wp2-still-echoes'));
    } finally {
      if (managerB) await managerB.terminateAll().catch(() => {});
      if (pid) { try { sigkillSessionHost(pid); } catch { /* expected: already gone */ } }
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

// Restart/resume: the primary replaces an adopted upgrade-pending host with a successor.
describe('host handoff orchestration', () => {
  const pidIsAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const poolPath = path.join(__dirname, '..', 'workers', 'session-host-pool-process.js');
  const quiet = { log() {}, warn() {} };
  const orchestrator = require('../lib/host-handoff-orchestrator');

  // Boot A leaves a lingering pool of cat sessions; boot B adopts it and is told the host runs old code. `echo: false`: `stty -echo` runs and its printed marker is awaited before any write (a write racing stty still echoes), so cat is each line's ONE producer.
  async function adoptUpgradePending(dataDir, sessionIds, envForSession = () => sessionEnv, { echo = true } = {}) {
    const managerA = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'boot-a' });
    const outA = new Map();
    const hostsA = sessionIds.map((sessionId) => { const host = managerA.createPty({ sessionId, ...(echo ? { cmd: '/bin/cat', args: [] } : { cmd: '/bin/sh', args: ['-c', "stty -echo; printf 'ECHO-OFF\\n'; exec cat"] }), cwd: '/tmp', env: envForSession(sessionId), cols: 40, rows: 8 }); host.onData((d) => outA.set(sessionId, (outA.get(sessionId) || '') + d)); return host; });
    await Promise.all(hostsA.map((host, i) => waitForEvent(host._events, 'started', () => true).then(() => echo || waitForCondition(() => (outA.get(sessionIds[i]) || '').includes('ECHO-OFF')))));
    await waitForCondition(() => managerA._poolTransport === 'socket' && !managerA._poolSocketConn?.destroyed);
    const oldPid = managerA._poolPid();
    const oldChild = managerA._poolChild;
    const exitCode = new Promise((resolve) => oldChild.once('exit', (code) => resolve(code)));
    const record = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.pid === oldPid) || null,
      { intervalMs: 50, label: 'pool registry record' });
    await managerA.terminateAll({ intent: 'restart' });
    const manager = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'boot-b', adoptDialTimeoutMs: HANG_GUARD_MS });
    const dialed = await manager.dialHostState(record);
    assert.equal(dialed.ok, true, `dial must succeed (${dialed.reason})`);
    const adopted = await manager.adoptHost({ record, preDialed: dialed });
    manager.hostCompatibility.set(record.hostId, { ...adopted.compatibility, reason: 'upgrade-pending', upgrade: 'closure' });
    const adapters = new Map([...adopted.adapters].map(([id, { adapter }]) => [id, adapter]));
    const catPids = new Map([...adapters].map(([id, adapter]) => [id, adapter.pid]));
    const extraPids = [];
    const cleanup = async () => {
      await manager.terminateAll().catch(() => {});
      for (const pid of [oldPid, ...extraPids]) { try { sigkillSessionHost(pid); } catch { /* expected: already gone */ } }
      for (const pid of catPids.values()) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } } // host-kill: catPids are the sessions' /bin/cat PTY pids, not forked session hosts
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    };
    return { manager, record, oldPid, exitCode, adapters, catPids, extraPids, cleanup };
  }

  const echoes = (adapter, token) => waitForEvent(adapter._events, 'data', (chunk) => chunk.includes(token));

  test('handoff keeps cat pids and adapter identity, old pool exits 90, successor is recorded; 5 sessions', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-wp4-a-'));
    const stamp = Date.now();
    const ids = [1, 2, 3, 4, 5].map((n) => `wp4-a-${stamp}-${n}`);
    const recipes = new Map(ids.map((id, index) => [id, {
      version: 1, ctmSessionId: id, processGeneration: index + 11, harness: 'claude-code',
      providerThreadId: null, routeId: `route-${index + 1}`, wireModelId: `canonical-${index + 1}`,
      profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64), transitionId: `transition-${index + 1}`,
      sourceEnvironmentReference: index % 2 === 0 ? 'captured-empty' : 'private-owner-required',
    }]));
    const fx = await adoptUpgradePending(dataDir, ids, (id) => ({
      ...sessionEnv,
      CTM_MODEL_PROCESS_GENERATION: String(recipes.get(id).processGeneration),
      CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(recipes.get(id)),
    }));
    try {
      for (const [id, recipe] of recipes) assert.deepEqual(fx.adapters.get(id).modelExecutionRecipe, recipe);
      const events = [];
      const sameAdapters = new Map(fx.adapters);
      const result = await fx.manager.handoffHost(fx.record.hostId, { recordSessionDiagnostic: (sid, ev, d) => events.push([sid, ev, d]) });
      assert.equal(result.ok, true, `handoff must succeed (${result.reason} ${result.detail || ''})`);
      console.log(`handoffMs=${result.handoffMs} sessions=${ids.length}`);
      fx.extraPids.push(result.successorPid);
      assert.deepEqual(events.map((e) => e[1]), ids.map(() => 'host-handoff-complete'));
      assert.equal(await fx.exitCode, 90, 'the old pool exits 90 after release');
      assert.ok(pidIsAlive(result.successorPid), 'the successor is alive');
      for (const [id, adapter] of sameAdapters) {
        assert.equal(fx.manager.hosts.get(id), adapter, 'same adapter object stays routed');
        assert.equal(adapter.pid, fx.catPids.get(id), 'the CLI keeps its pid');
        assert.ok(pidIsAlive(fx.catPids.get(id)), 'cat survived');
        assert.equal(adapter._hostId, result.successorHostId);
        assert.deepEqual(adapter.modelExecutionRecipe, recipes.get(id), 'the successor keeps the exact host receipt');
      }
      const record = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.hostId === result.successorHostId && r.predecessorHostId) || null,
        { intervalMs: 50, label: 'successor record' });
      assert.equal(record.predecessorHostId, fx.record.hostId);
      assert.equal(record.pid, result.successorPid);
      assert.ok(record.closureHash);
      assert.ok(!(await listHostRecords(dataDir)).some((r) => r.hostId === fx.record.hostId), 'old record deleted');
      assert.equal(fx.manager.hostCompatibility.has(fx.record.hostId), false);
      for (const [id, adapter] of sameAdapters) {
        const token = `wp4-after-${id.slice(-1)}`;
        const echoed = echoes(adapter, token);
        adapter.write(`${token}\n`);
        assert.ok((await echoed).includes(token), 'a write after the handoff echoes through the SAME adapter');
      }
    } finally { await fx.cleanup(); }
  });

  // The record the
  // spawn computes rides the host `start` message, both host replies and the handoff manifest, next
  // to `modelStorageRoots`, so a restarted CTM can read it back.
  test('the launch-environment record survives start, the state reply/adoption and a host handoff', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-launch-env-carried-'));
    const stamp = Date.now();
    const capturedId = `wp1-le-captured-${stamp}`;
    const emptyId = `wp1-le-empty-${stamp}`;
    const noneId = `wp1-le-none-${stamp}`;
    const captured = { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null };
    const capturedEmpty = { rule: 2, state: 'captured-empty', values: {}, reason: null };
    const {
      createFrameDecoder, encodeFrame, CONTROL_CONNECTION_ROLE, PROTOCOL_VERSION, FLOOR_VERSION,
    } = require('../lib/host-control-protocol');
    // Read-only probe: the PROBE role never resumes a successor's restored PTY reads.
    const probeState = (socketPath) => new Promise((resolve) => {
      const probe = require('node:net').createConnection(socketPath);
      probe.on('error', () => resolve(null));
      const decoder = createFrameDecoder({
        onFrame: (m) => { if (m.type === 'state') { probe.destroy(); resolve(m); } },
        onError: () => resolve(null),
      });
      probe.on('data', (chunk) => decoder.push(chunk));
      probe.on('connect', () => probe.write(encodeFrame({
        type: 'hello', serverBootId: 'wp1-le-probe', connectionRole: CONTROL_CONNECTION_ROLE.PROBE,
        lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION,
      })));
    });
    const extraPids = [];
    let managerB = null;
    let pid = 0;
    try {
      const managerA = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'wp1-le-boot-a' });
      const hosts = [
        managerA.createPty({ sessionId: capturedId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8, launchEnvironment: captured }),
        managerA.createPty({ sessionId: emptyId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8, launchEnvironment: capturedEmpty }),
        managerA.createPty({ sessionId: noneId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8 }),
      ];
      await Promise.all(hosts.map((host) => waitForEvent(host._events, 'started', () => true)));
      assert.deepEqual(hosts[0].launchEnvironment, captured, 'the started receipt carries the record the start message sent');
      assert.deepEqual(hosts[1].launchEnvironment, capturedEmpty, 'a captured-empty record round-trips as captured-empty');
      assert.equal(hosts[2].launchEnvironment, undefined, 'a start with no record reports none');
      await waitForCondition(() => managerA._poolTransport === 'socket' && !managerA._poolSocketConn?.destroyed);
      pid = managerA._poolPid();
      const record = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.pid === pid) || null,
        { intervalMs: 50, label: 'wp1 pool registry record' });
      await managerA.terminateAll({ intent: 'restart' });

      managerB = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'wp1-le-boot-b', adoptDialTimeoutMs: HANG_GUARD_MS });
      const dialed = await managerB.dialHostState(record);
      assert.equal(dialed.ok, true, `dial must succeed (${dialed.reason})`);
      const stateById = new Map(dialed.state.sessions.map((entry) => [entry.sessionId, entry]));
      assert.deepEqual(stateById.get(capturedId).launchEnvironment, captured, 'the state reply carries the record');
      assert.deepEqual(stateById.get(emptyId).launchEnvironment, capturedEmpty);
      assert.equal('launchEnvironment' in stateById.get(noneId), false, 'a session started without a record reports none in state');
      const adopted = await managerB.adoptHost({ record, preDialed: dialed });
      const adoptedRecord = adopted.adapters.get(capturedId).adapter.launchEnvironment;
      assert.deepEqual(adoptedRecord, captured, 'applyModelHostReceipt copies the record onto the adopted adapter');
      assert.deepEqual(adopted.adapters.get(emptyId).adapter.launchEnvironment, capturedEmpty);
      assert.equal(adopted.adapters.get(noneId).adapter.launchEnvironment, undefined);

      managerB.hostCompatibility.set(record.hostId, { ...adopted.compatibility, reason: 'upgrade-pending', upgrade: 'closure' });
      const result = await managerB.handoffHost(record.hostId, {});
      assert.equal(result.ok, true, `handoff must succeed (${result.reason} ${result.detail || ''})`);
      extraPids.push(result.successorPid);
      const successor = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.hostId === result.successorHostId) || null,
        { intervalMs: 50, label: 'wp1 successor record' });
      const successorState = await probeState(successor.socketPath);
      assert.ok(successorState, 'the successor answers a state probe');
      const successorById = new Map(successorState.sessions.map((entry) => [entry.sessionId, entry]));
      assert.deepEqual(successorById.get(capturedId).launchEnvironment, captured, 'the successor carries the same record');
      assert.deepEqual(successorById.get(emptyId).launchEnvironment, capturedEmpty);
      assert.equal('launchEnvironment' in successorById.get(noneId), false);
    } finally {
      if (managerB) await managerB.terminateAll().catch(() => {});
      for (const p of [pid, ...extraPids]) { if (p) { try { sigkillSessionHost(p); } catch { /* expected: already gone */ } } }
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  // The manifest is the one 0600 file the record reaches, so a credential-shaped key
  // is rewritten as `unavailable/credential_keys` and never written; a legacy entry (no field) still reads.
  test('the handoff manifest writes no credential bytes and reads a legacy entry back without a record', async () => {
    const dir = fs.mkdtempSync(path.join('/tmp', 'ctm-launch-env-manifest-'));
    const entry = (sessionId, extra = {}) => ({ sessionId, fdIndex: 3, pid: process.pid, cols: 40, rows: 8, mirrorSeed: { data: '' }, ...extra });
    try {
      const secret = 'tok-secret-123';
      const credPath = writeHandoffManifest(dir, 'wp1-manifest-host', [entry('wp1-le-cred', {
        launchEnvironment: { rule: 2, state: 'captured', values: { ANTHROPIC_AUTH_TOKEN: secret, FOO: 'x' }, reason: null },
      })]);
      const credRaw = fs.readFileSync(credPath, 'utf8');
      assert.equal(credRaw.includes(secret), false, 'the credential value never reaches the manifest file');
      assert.equal(credRaw.includes('ANTHROPIC_AUTH_TOKEN'), false, 'the credential key never reaches the manifest file');
      assert.equal(fs.statSync(credPath).mode & 0o777, 0o600);
      const credRead = readHandoffManifest(credPath);
      assert.deepEqual(credRead.entries[0].launchEnvironment,
        { rule: 2, state: 'unavailable', values: null, reason: 'credential_keys' },
        'the credential record reads back as unavailable/credential_keys');

      const plainPath = writeHandoffManifest(dir, 'wp1-manifest-host', [entry('wp1-le-plain', {
        launchEnvironment: { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null },
      })]);
      assert.deepEqual(readHandoffManifest(plainPath).entries[0].launchEnvironment,
        { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null }, 'a non-credential record keeps its values');

      const legacyPath = writeHandoffManifest(dir, 'wp1-manifest-host', [entry('wp1-le-legacy')]);
      assert.equal(fs.readFileSync(legacyPath, 'utf8').includes('launchEnvironment'), false,
        'a start with no record writes no manifest field at all');
      assert.equal('launchEnvironment' in readHandoffManifest(legacyPath).entries[0], false,
        'a manifest written by an older host still reads fine, with no record');
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  // The whole carrier chain -- capture -> the host-shaped record -> the 0600
  // handoff manifest -> the host reply receipt -> the adopted-session derivation -- is lossless for 200
  // seeded private environments, abuse rows included (65+ entries, a 9 KiB value, a NUL, a credential
  // key, a malformed key). The LCG seed is a fixed literal, so any failure reproduces
  // from its printed seed + iteration. Pure modules plus one reused manifest path: no network, no host.
  test('200 seeded private environments round-trip capture -> host record -> manifest -> receipt -> derivation', async () => {
    const { captureLaunchEnvironment, launchEnvironmentMetadata, LAUNCH_ENV_STATES,
      CREDENTIAL_KEY_RE } = require('../lib/launch-environment');
    const { applyModelHostReceipt } = require('../lib/model-host-receipt');
    const { deriveAdoptedLaunchEnvironment, ADOPTION_SOURCES } = require('../lib/adopted-launch-environment');

    const SEED = 0x1a0e0026;
    const where = (iteration) => `launch-env round trip seed=0x${SEED.toString(16)} iteration=${iteration}`;
    // A tiny LCG: one stream, so 200 iterations are a fixed sequence rather than a fresh sample.
    let entropy = SEED >>> 0;
    const next = () => { entropy = (Math.imul(entropy, 1664525) + 1013904223) >>> 0; return entropy / 0x100000000; };
    const int = (maxExclusive) => Math.floor(next() * maxExclusive);
    // One long benign string; every drawn value is a slice of it, so a 9 KiB value costs no
    // per-character entropy draw and the stream stays cheap.
    const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./=:';
    let pool = '';
    while (pool.length < 9100) pool += ALPHABET[int(ALPHABET.length)];
    const drawValue = (maxBytes) => { const start = int(pool.length - maxBytes); return pool.slice(start, start + int(maxBytes + 1)); };
    // Both are valid ENV_KEY_RE keys; the second class also matches CREDENTIAL_KEY_RE.
    const CREDENTIAL_KEYS = ['ANTHROPIC_API_KEY', 'MY_SECRET', 'GITHUB_TOKEN', 'DB_PASSWORD'];
    const BAD_KEY = '1bogus key'; // leading digit AND a space: never ENV_KEY_RE

    const counts = { drawnKeysOver64: 0, drawnValueOver8k: 0, drawnNul: 0, drawnCredential: 0, drawnBadKey: 0 };
    const reasonCounts = {};
    const dir = fs.mkdtempSync(path.join('/tmp', 'ctm-wp4-launch-env-rt-'));
    const manifestPath = path.join(dir, 'handoff-round-trip.json');
    try {
      for (let iteration = 0; iteration < 200; iteration += 1) {
        const at = where(iteration);
        const keyCount = int(71); // 0..70 keys
        // One draw per abuse class, always in this order, so the stream never shifts with the outcome.
        const drawsNul = next() < 0.05;
        const wantsCredential = next() < 0.05;
        const drawsBadKey = next() < 0.05;
        // A credential row is only OBSERVABLE through the manifest hop, so it is kept inside every bound:
        // the credential value must survive capture for the manifest rewrite to be what stops it.
        const wantsNul = drawsNul && !wantsCredential;
        const wantsBadKey = drawsBadKey && !wantsCredential;
        let entries = keyCount;
        if (wantsCredential) entries = Math.min(entries, 8);
        if (wantsNul) entries = Math.max(entries, 1);
        const env = {};
        // The malformed key is inserted FIRST so it is the entry the primitive actually reaches -- a bad
        // key appended after a 9 KiB value would never be the reason the capture refused.
        if (wantsBadKey) env[BAD_KEY] = 'v';
        let maxValueBytes = 0;
        for (let i = 0; i < entries; i += 1) {
          env[`K${i}`] = drawValue(wantsCredential ? 64 : 9000);
          maxValueBytes = Math.max(maxValueBytes, Buffer.byteLength(env[`K${i}`], 'utf8'));
        }
        let credentialKey = null;
        let credentialValue = null;
        if (wantsCredential) {
          credentialKey = CREDENTIAL_KEYS[int(CREDENTIAL_KEYS.length)];
          credentialValue = `cred-${iteration}-${'z'.repeat(int(8))}`;
          env[credentialKey] = credentialValue;
        }
        const nulApplied = wantsNul;
        if (nulApplied) env.K0 = `${env.K0}\0tail`;

        if (keyCount > 64) counts.drawnKeysOver64 += 1;
        if (maxValueBytes > 8192) counts.drawnValueOver8k += 1;
        if (nulApplied) counts.drawnNul += 1;
        if (wantsCredential) counts.drawnCredential += 1;
        if (wantsBadKey) counts.drawnBadKey += 1;

        // (1) the primitive: one frozen record, never a throw, state always in the vocabulary.
        const record = captureLaunchEnvironment(env);
        assert.equal(LAUNCH_ENV_STATES.includes(record.state), true, `${at}: capture state ${record.state}`);
        assert.equal(Object.isFrozen(record), true, `${at}: the record is frozen`);
        reasonCounts[record.reason || 'none'] = (reasonCounts[record.reason || 'none'] || 0) + 1;
        assert.equal(record.reason === null, record.state !== 'unavailable', `${at}: reason is non-null iff unavailable`);
        if (nulApplied) {
          assert.equal(record.state, 'unavailable', `${at}: a NUL value must not be captured`);
          assert.equal(['bad_value', 'bad_key', 'too_many_entries'].includes(record.reason), true,
            `${at}: a NUL must never reach the record (${record.reason})`);
        }
        if (wantsCredential) {
          assert.equal(['captured', 'captured-empty'].includes(record.state), true,
            `${at}: the credential row is held inside the capture bounds (${record.reason})`);
        }

        // (2) the host-state projection (what a host `start`/`state` reply carries).
        const hostState = launchEnvironmentMetadata(record);
        assert.deepEqual(hostState.launchEnvironment, record, `${at}: the host state carries the record unchanged`);

        // (3) the 0600 handoff-manifest hop -- the one step that may rewrite a credential record.
        writeHandoffManifest(dir, `wp4-rt-${iteration}`, [{
          sessionId: `wp4-rt-${iteration}`, fdIndex: 3, pid: process.pid, cols: 40, rows: 8,
          mirrorSeed: { data: '' }, launchEnvironment: hostState.launchEnvironment,
        }], { manifestPath });
        assert.equal(fs.statSync(manifestPath).mode & 0o777, 0o600, `${at}: the manifest is 0600`);
        const raw = fs.readFileSync(manifestPath, 'utf8');
        assert.equal(raw.includes('\u0000'), false, `${at}: no NUL byte ever reaches the manifest file`);
        const readEntries = readHandoffManifest(manifestPath).entries;
        assert.equal(readEntries.length, 1, `${at}: one entry reads back`);
        const entry = readEntries[0];
        const captured = record.state === 'captured' || record.state === 'captured-empty';
        if (wantsCredential) {
          assert.deepEqual(entry.launchEnvironment,
            { rule: 2, state: 'unavailable', values: null, reason: 'credential_keys' },
            `${at}: a credential key is rewritten on the manifest hop`);
          assert.equal(raw.includes(credentialKey), false, `${at}: the credential KEY never reaches the file`);
        } else if (captured) {
          assert.deepEqual(entry.launchEnvironment,
            { rule: 2, state: record.state, values: { ...record.values }, reason: null },
            `${at}: a clean record survives the manifest unchanged`);
        } else {
          assert.equal(entry.launchEnvironment.reason, record.reason, `${at}: an unavailable record keeps its reason`);
        }
        if (credentialValue) {
          assert.equal(raw.includes(credentialValue), false, `${at}: no credential value in any manifest`);
        }

        // (4) the host reply receipt onto a plain object, then (5) the adopted-session derivation.
        const adopted = {};
        applyModelHostReceipt(adopted, entry);
        const derived = deriveAdoptedLaunchEnvironment({
          launchEnvironment: adopted.launchEnvironment,
          modelStorageRoots: { HOME: '/h' },
          recipe: adopted.modelExecutionRecipe || null,
          agentRole: 'lead',
          agentType: 'claude',
        });
        assert.equal(LAUNCH_ENV_STATES.includes(derived.state), true, `${at}: derived state ${derived.state}`);
        assert.notEqual(derived.state, 'unknown', `${at}: adoption never assigns unknown`);
        assert.equal(ADOPTION_SOURCES.includes(derived.source), true, `${at}: derived source ${derived.source}`);
        assert.equal(Object.isFrozen(derived.overrides), true, `${at}: the derived overrides are frozen`);
        if (captured && !wantsCredential) {
          assert.equal(derived.state, record.state, `${at}: the record's state survives the whole chain`);
          assert.equal(derived.source, 'host-record', `${at}: the record is the source`);
          assert.deepEqual(derived.overrides, { HOME: '/h', ...record.values },
            `${at}: the captured values survive EXACTLY (roots + record values)`);
        } else if (wantsCredential) {
          assert.equal(derived.state, 'unavailable', `${at}: a credential record derives unavailable`);
          assert.equal(derived.reason, 'credential_keys', `${at}: ...for the credential reason`);
          assert.deepEqual(derived.overrides, { HOME: '/h' }, `${at}: ...carrying no private value`);
        } else {
          assert.equal(derived.state, 'unavailable', `${at}: a capture failure stays unavailable`);
          assert.equal(derived.reason, record.reason, `${at}: ...with the capture's own reason`);
        }
      }
      // Report the abuse classes actually exercised, then pin the two the fixed seed must reach.
      console.log(`seed=0x${SEED.toString(16)} iterations=200 draws=${JSON.stringify(counts)}`
        + ` captureReasons=${JSON.stringify(reasonCounts)}`);
      assert.ok(counts.drawnCredential >= 1, `the credential abuse row must be exercised (${counts.drawnCredential})`);
      assert.ok(counts.drawnNul >= 1, `the NUL abuse row must be exercised (${counts.drawnNul})`);
      assert.ok(Object.keys(reasonCounts).length >= 4, `several capture outcomes must be exercised: ${JSON.stringify(reasonCounts)}`);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('exit-90 guard: a pool exit does not close a pooled adapter already re-pointed at another host', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-wp4-guard-'));
    const manager = createSessionHostManager({ usePool: true, poolPath, dataDir, logger: quiet, serverBootId: 'boot-guard' });
    try {
      const own = manager.createPty({ sessionId: `wp4-guard-${Date.now()}`, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8 });
      await waitForEvent(own._events, 'started', () => true);
      const repointed = new HostedPtyAdapter({ sessionId: 'wp4-repointed', autoStart: false, pooled: true, manager, logger: quiet });
      repointed._hostId = 'pool-successor';
      manager.hosts.set('wp4-repointed', repointed);
      const exited = new Promise((resolve) => own.onExit(resolve));
      sigkillSessionHost(manager._poolPid());
      await exited;
      assert.equal(own.closed, true, 'an own-pool adapter closes with its pool');
      assert.equal(repointed.closed, false, 'a re-pointed adapter is not delivered the old pool exit');
    } finally {
      await manager.terminateAll().catch(() => {});
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('writes issued during the handoff window are queued and appear exactly once, in order', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-wp4-b-'));
    const stamp = Date.now();
    const ids = [`wp4-b-${stamp}-1`, `wp4-b-${stamp}-2`];
    const fx = await adoptUpgradePending(dataDir, ids, undefined, { echo: false });
    try {
      const seen = new Map(ids.map((id) => [id, '']));
      for (const [id, adapter] of fx.adapters) adapter.onData((chunk) => { seen.set(id, seen.get(id) + chunk); });
      const tokens = (id) => [1, 2, 3].map((n) => `Q${n}-${id.slice(-1)}-${stamp}`);
      let queuedReturns = [];
      const result = await fx.manager.handoffHost(fx.record.hostId, {
        onSpawned: () => {
          // The window is open: the old host would answer handoff-in-progress. Nothing may be refused.
          for (const [id, adapter] of fx.adapters) for (const t of tokens(id)) queuedReturns.push(adapter.write(`${t}\n`));
        },
      });
      assert.equal(result.ok, true, `handoff must succeed (${result.reason})`);
      fx.extraPids.push(result.successorPid);
      assert.ok(queuedReturns.length === 6 && queuedReturns.every((r) => r === true), 'no keystroke is refused');
      // Echo is off: cat is each line's ONE producer. PTY output is ordered, so once the later sentinel is seen every earlier byte has arrived.
      const count = (text, needle) => text.split(needle).length - 1;
      for (const id of ids) {
        const sentinel = `END-${id.slice(-1)}-${stamp}`;
        fx.adapters.get(id).write(`${sentinel}\n`);
        await waitFor(() => (count(seen.get(id), sentinel) >= 1 ? true : null), { intervalMs: 50, label: `sentinel for ${id}` });
        const out = seen.get(id);
        const positions = tokens(id).map((t) => out.indexOf(t));
        assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'queued writes keep their order');
        assert.ok(positions[0] >= 0, 'queued writes reached the successor');
        for (const t of tokens(id)) assert.equal(count(out, t), 1, `${t} is delivered exactly once (cat output; echo off)`);
        assert.equal(count(out, sentinel), 1);
      }
    } finally { await fx.cleanup(); }
  });

  test('an un-dialable successor aborts twice, the old host keeps serving and is flagged stale; a later success clears it', async () => {
    const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-wp4-c-'));
    const stamp = Date.now();
    const ids = [`wp4-c-${stamp}-1`, `wp4-c-${stamp}-2`];
    const fx = await adoptUpgradePending(dataDir, ids);
    try {
      const events = [];
      const rollup = require('../lib/host-adoption-metrics').createHostAdoptionRollup();
      const killSuccessor = (spawned) => { fx.extraPids.push(spawned.successorPid); sigkillSessionHost(spawned.successorPid); };
      const opts = { onSpawned: killSuccessor, rollup, staleRetryMs: 3_600_000, recordSessionDiagnostic: (sid, ev, d) => events.push([ev, d.reason]) };
      const failed = await orchestrator.handoffHostWithRetry(fx.manager, fx.record.hostId, opts);
      assert.equal(failed.ok, false);
      const reasons = events.filter(([ev]) => ev === 'host-handoff-failed').map(([, reason]) => reason);
      assert.equal(reasons.length, 2 * ids.length, 'one failed row per session per attempt');
      for (const reason of reasons) assert.match(reason, /^successor-dial-(timeout|error)$/);
      assert.equal(fx.manager.hostCompatibility.get(fx.record.hostId).staleHost, true);
      const stale = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.hostId === fx.record.hostId && r.staleHost === true) || null,
        { intervalMs: 50, label: 'staleHost record' });
      assert.equal(stale.pid, fx.oldPid);
      assert.deepEqual(rollup.summary().handoffs, { attempted: 1, completed: 0, failed: 1, skipped: 0, stale: 1 });
      assert.ok(pidIsAlive(fx.oldPid), 'the old host is still alive');
      for (const adapter of fx.adapters.values()) {
        const token = `wp4-still-${stamp}`;
        const echoed = echoes(adapter, token);
        adapter.write(`${token}\n`);
        assert.ok((await echoed).includes(token), 'the old host still serves through the same adapter');
      }
      const third = await fx.manager.handoffHost(fx.record.hostId, {});
      assert.equal(third.ok, true, `a later attempt succeeds (${third.reason})`);
      fx.extraPids.push(third.successorPid);
      assert.equal(fx.manager.hostCompatibility.get(third.successorHostId)?.staleHost, undefined, 'the stale flag is gone with the old host');
      const rec = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.hostId === third.successorHostId) || null,
        { intervalMs: 50, label: 'successor record' });
      assert.notEqual(rec.staleHost, true);
    } finally { await fx.cleanup(); }
  });
});


test('input ACK dispatch preserves the actual adapter and rejects replaced or closed origins', () => {
  const calls = [];
  const manager = createSessionHostManager({ usePool: false,
    onInputAck: (id, ack, origin) => calls.push({ id, ack, origin }), logger: { log() {}, warn() {} } });
  const original = new HostedPtyAdapter({ sessionId: 'same-ack-id', manager, autoStart: false });
  const current = new HostedPtyAdapter({ sessionId: 'same-ack-id', manager, autoStart: false });
  const frame = { type: 'input-ack', sessionId: 'same-ack-id', inputSeq: 1, bytes: 64, outcome: 'written', inputEpoch: require('../lib/host-input-ack').createOwnedInputFrame(current, '', 1).inputEpoch };
  manager.hosts.set('same-ack-id', current);
  original._handleChildMessage(frame);
  assert.equal(calls.length, 0, 'a replaced adapter cannot attest a newly reused frame sequence');
  current._handleChildMessage(frame);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].origin, current);
  current.closed = true;
  current._handleChildMessage(frame);
  assert.equal(calls.length, 1, 'closed origins never report delivery');
  manager.hosts.clear();
});

test('an old adopted socket cannot relabel its ACK as the current same-host adapter', () => {
  const calls = [];
  const manager = createSessionHostManager({ usePool: false,
    onInputAck: (...args) => calls.push(args), logger: { log() {}, warn() {} } });
  const current = new HostedPtyAdapter({ sessionId: 'adopted-ack-id', manager, autoStart: false });
  current._hostId = 'reused-dedicated-host';
  const currentConnection = {};
  const oldConnection = {};
  current._socketConn = currentConnection;
  manager.hosts.set(current.sessionId, current);
  const frame = { type: 'input-ack', sessionId: current.sessionId, inputSeq: 1, bytes: 64, outcome: 'written', inputEpoch: require('../lib/host-input-ack').createOwnedInputFrame(current, '', 1).inputEpoch };
  manager._routeAdoptedFrame(current._hostId, frame, oldConnection);
  assert.equal(calls.length, 0);
  manager._routeAdoptedFrame(current._hostId, frame, currentConnection);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], current);
  manager.hosts.clear();
});

// queueWaitTimeoutMs 0 arms no timer; the default (undefined) is still the 2000 ms bound.
describe('headless write-queue wait: 0 = no deadline', () => {
  const svc = require('../lib/headless-term-service');
  const bigWrite = 'x'.repeat(70 * 1024); // > 64 KiB so enqueueWrite takes the async term.write path we can hold open

  async function holdWrite(sessionId) {
    svc.bindHeadlessTerminalService({ postMessage: (m) => held.messages.push(m) });
    await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    const entry = svc.getOrCreate(sessionId);
    const realWrite = entry.term.write.bind(entry.term);
    let release;
    const started = new Promise((resolveStarted) => {
      entry.term.write = (data, cb) => { release = () => realWrite(data, cb); resolveStarted(); };
    });
    const feeding = svc.handleMessage({ type: 'feed', sessionId, data: bigWrite });
    await started;
    return { release: () => release(), feeding };
  }
  const held = { messages: [] };

  test('0 is still pending after 10x the default, then serializes once the write drains', async (t) => {
    const sessionId = `queue-wait-zero-${process.pid}`;
    const { release, feeding } = await holdWrite(sessionId);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const serializing = svc.handleMessage({ type: 'serialize', sessionId, requestId: 'q0', scrollback: 0, queueWaitTimeoutMs: 0 });
    t.mock.timers.tick(10 * 2000);
    await new Promise(setImmediate);
    assert.equal(held.messages.some((m) => m.type === 'serialized' && m.requestId === 'q0'), false, 'no timer was armed, so the held write is the only thing the serialize waits on');
    t.mock.timers.reset();
    release();
    await Promise.all([feeding, serializing]);
    assert.ok(held.messages.some((m) => m.type === 'serialized' && m.requestId === 'q0'));
    await svc.handleMessage({ type: 'destroy', sessionId });
  });

  test('default stays 2000 ms: undefined serializes with the write still pending once the timer fires', async (t) => {
    const sessionId = `queue-wait-default-${process.pid}`;
    const { release, feeding } = await holdWrite(sessionId);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const serializing = svc.handleMessage({ type: 'serialize', sessionId, requestId: 'qd', scrollback: 0 });
    t.mock.timers.tick(2000);
    await serializing;
    assert.ok(held.messages.some((m) => m.type === 'serialized' && m.requestId === 'qd'), 'the 2000 ms bound fired');
    t.mock.timers.reset();
    release();
    await feeding;
    await svc.handleMessage({ type: 'destroy', sessionId });
  });
});
