'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentWebStreamIngress } = require('../lib/agent-web-stream-ingress');
const inputPhases = require('../lib/runtime-input-phase-cache');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { _findRuntimeInputEnvelopeProjectionForTests } = require('../workers/read-pool-worker');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const tempDb = require('../tests/helpers/temp-db');

test('one source event is canonicalized once across three viewer projections', () => {
  let recordCalls = 0;
  const ingress = createAgentWebStreamIngress({
    recordCanonicalEvent: (_sessionId, event) => {
      recordCalls += 1;
      return { id: event.id, seq: 7, type: 'message.completed', role: 'assistant', data: { text: event.text } };
    },
  });
  const source = { id: 'assistant-1', sessionId: 'agent-1', text: 'done' };
  const first = ingress.canonicalize('ctm-1', source, { adapter: 'codex' });
  const payloads = Array.from({ length: 3 }, () => {
    const canonical = ingress.canonicalize('ctm-1', source, { adapter: 'codex' });
    return ingress.projectWsPayload('ctm-1', source, canonical);
  });
  assert.equal(recordCalls, 1);
  assert.ok(payloads.every((payload) => payload.seq === first.seq && payload.eventType === first.type));
  assert.deepEqual(ingress.getCounters(), {
    sourceEvents: 1, canonicalizations: 1, cacheHits: 3, projections: 3,
  });
});

test('durable input cache is bounded, preserves text across phases, and prefers the latest delivery', () => {
  const session = {};
  inputPhases.rememberDurableInputPhase(session, 'web:old', 'accepted', { text: 'repeat' });
  inputPhases.rememberDurableInputPhase(session, 'web:old', 'delivered');
  inputPhases.rememberDurableInputPhase(session, 'web:new', 'delivered', { text: 'repeat' });
  assert.equal(session._durableInputPhases.get('web:new').text, undefined, 'raw composer text is not retained');
  assert.equal(session._durableInputPhases.get('web:new').textFingerprint.length, 64);
  assert.equal(inputPhases.findDeliveredInputByText(session, 'repeat').inputId, 'web:new');
  inputPhases.rememberDurableInputPhase(session, 'web:new', 'confirmed');
  assert.equal(inputPhases.findDeliveredInputByText(session, 'repeat').inputId, 'web:old');
  for (let index = 0; index < inputPhases.MAX_PHASES + 20; index += 1) {
    inputPhases.rememberDurableInputPhase(session, `web:${index}`, 'delivered', { text: String(index) });
  }
  assert.equal(session._durableInputPhases.size, inputPhases.MAX_PHASES);
});

test('repeated and concurrent clientMessageId dispatches share the cold lookup and PTY order', async () => {
  const session = {};
  const events = [];
  let dbCalls = 0;
  const coordinator = inputPhases.createDurableInputDispatchCoordinator();
  const dispatch = clientMessageId => coordinator.dispatch({
    sessionId: 'ctm-1',
    clientMessageId,
    getSession: () => session,
    lookupPersistent: async () => {
      dbCalls += 1;
      events.push(`db:${clientMessageId}`);
      await new Promise(resolve => setImmediate(resolve));
      return null;
    },
    deliver: async existingInput => {
      if (existingInput) {
        events.push(`duplicate:${clientMessageId}`);
        return { durableInputPhase: existingInput.result };
      }
      events.push(`pty:${clientMessageId}`);
      return { durableInputPhase: 'delivered' };
    },
  });
  await Promise.all([dispatch('same-id'), dispatch('same-id')]);
  await dispatch('fresh-id');

  assert.equal(dbCalls, 2, 'one cold lookup per fresh ID, none for the repeated ID');
  assert.deepEqual(events, [
    'db:same-id',
    'pty:same-id',
    'duplicate:same-id',
    'db:fresh-id',
    'pty:fresh-id',
  ]);
  assert.equal(session._recentClientMessageIds, undefined, 'durable phases are the only recent-ID cache');
  assert.equal(inputPhases.findRecentDurableInputPhase(session, 'same-id').result, 'delivered');

  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const inputPath = extractFunctionSource(server, 'handleInput', { kind: 'function' }).text;
  assert.match(inputPath, /_durableInputDispatchCoordinator\.dispatch/);
});

test('CTM_CLASSIFY_TAIL_BOUND=0 preserves the parent durable-input dispatch ordering', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(
    server,
    /const _durableInputDispatchCoordinator\s*=\s*CTM_CLASSIFY_TAIL_BOUND\s*\?[\s\S]{0,120}createDurableInputDispatchCoordinator\(\)\s*:\s*null/,
  );
  const inputPath = extractFunctionSource(server, 'handleInput', { kind: 'function' }).text;
  const rollbackStart = inputPath.indexOf('if (!CTM_CLASSIFY_TAIL_BOUND)');
  const optimizedStart = inputPath.indexOf('_durableInputDispatchCoordinator.dispatch');
  assert.ok(rollbackStart !== -1 && optimizedStart > rollbackStart);
  const rollback = inputPath.slice(rollbackStart, optimizedStart);

  const tailRead = rollback.indexOf('_durableInputDispatchTails.get(sessionId)');
  const memoryRead = rollback.indexOf('session?._durableInputPhases?.get(durableInputId)');
  const dbRead = rollback.indexOf("_runReadPoolOp('readRuntimeInputEnvelope'");
  const deliver = rollback.indexOf('_handleInputPrepared(ws, msg, existingInput, options)');
  const remember = rollback.indexOf('runtimeInputPhaseCache.rememberDurableInputPhase');
  const tailWrite = rollback.indexOf('_durableInputDispatchTails.set(sessionId, task)');
  assert.ok([tailRead, memoryRead, dbRead, deliver, remember, tailWrite].every(index => index >= 0));
  assert.ok(tailRead < memoryRead);
  assert.ok(memoryRead < dbRead);
  assert.ok(dbRead < deliver);
  assert.ok(deliver < remember);
  assert.ok(remember < tailWrite);
  assert.doesNotMatch(rollback, /createDurableInputDispatchCoordinator|findRecentDurableInputPhase/);
});

test('CTM_CLASSIFY_TAIL_BOUND=0 runs the legacy DB/dedup path without the optimized coordinator', async () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const handleInputSource = extractFunctionSource(server, 'handleInput', { kind: 'function' }).text;
  const buildHandleInput = new Function(
    '_ownerRecovery',
    'agentSessionKernel',
    'CTM_CLASSIFY_TAIL_BOUND',
    '_durableInputDispatchTails',
    'sessions',
    '_runReadPoolOp',
    'dbModule',
    '_executeTerminalInputPlan',
    // handleInput now reaches the moved handler through the module seam
    // (terminalInputPrepared._handleInputPrepared), so the sandbox needs that object.
    'terminalInputPrepared',
    'runtimeInputPhaseCache',
    '_durableInputDispatchCoordinator',
    '_resumeLifecycleActive',
    // handleInput's
    // first statement now runs the box-side relayed-input gate and its per-minute rollup, so the
    // sandbox needs their module refs. These cases dispatch LOCAL frames (no `relayInput`), so the
    // gate is a pass-through here and does not touch the legacy DB/dedup ordering under test.
    'relayInputDedupe',
    'relayInputRollup',
    'relayInputRollupDeps',
    // handleInput now arbitrates
    // a HELD relayed keystroke against input typed directly at this box, so the sandbox needs the
    // module ref too. A frame with no `relayInput.held` is never judged, so the real module
    // returns `{apply: true}` for every local frame these cases dispatch.
    'relayHeldOrder',
    'console',
    `${handleInputSource}\nreturn handleInput;`,
  );
  const events = [];
  const session = { ptyProcess: {}, _durableInputPhases: new Map() };
  let optimizedCalls = 0;
  const handleInput = buildHandleInput(
    { rejectRequest: () => null },
    { normalizeClientMessageId: value => String(value || '') },
    false,
    new Map(),
    new Map([['s1', session]]),
    async (_operation, payload) => {
      events.push(`db:${payload.inputId}`);
      await new Promise(resolve => setImmediate(resolve));
      return { envelope: null };
    },
    { getDbPath: () => '/tmp/test.db' },
    async () => {
      throw new Error('input-plan path not expected');
    },
    {
      _handleInputPrepared: async (_ws, _msg, existingInput) => {
        events.push(existingInput ? 'deliver:duplicate' : 'deliver:fresh');
        return { durableInputPhase: 'delivered' };
      },
    },
    {
      rememberDurableInputPhase(target, inputId, result, details) {
        events.push(`remember:${inputId}`);
        return inputPhases.rememberDurableInputPhase(target, inputId, result, details);
      },
    },
    {
      dispatch() {
        optimizedCalls += 1;
        throw new Error('optimized coordinator must be bypassed');
      },
    },
    () => false,
    { admitRelayedInput: () => ({ accept: true }), currentSocketFor: () => null },
    { noteRelayInputRollup() {} },
    {},
    require('../lib/relay-held-order'),
    { error() {}, warn() {} },
  );

  await Promise.all([
    handleInput({}, { id: 's1', clientMessageId: 'same', data: 'hello' }),
    handleInput({}, { id: 's1', clientMessageId: 'same', data: 'hello' }),
  ]);
  assert.equal(optimizedCalls, 0);
  assert.deepEqual(events, [
    'db:web:same',
    'deliver:fresh',
    'remember:web:same',
    'deliver:duplicate',
    'remember:web:same',
  ]);
});

test('a failed cold lookup still delivers once and makes the repeat memory-hot', async () => {
  const session = {};
  let dbCalls = 0;
  const writes = [];
  const coordinator = inputPhases.createDurableInputDispatchCoordinator();
  const dispatch = () => coordinator.dispatch({
    sessionId: 'ctm-1',
    clientMessageId: 'lookup-failure',
    getSession: () => session,
    lookupPersistent: async () => {
      dbCalls += 1;
      throw new Error('read pool unavailable');
    },
    onLookupError: () => {},
    deliver: async existingInput => {
      if (existingInput) return { durableInputPhase: existingInput.result };
      writes.push('pty');
      return { durableInputPhase: 'delivered' };
    },
  });

  await Promise.all([dispatch(), dispatch()]);
  assert.equal(dbCalls, 1);
  assert.deepEqual(writes, ['pty']);
});

test('rollback runs approval self-adapt inline while default-on defers until after PTY write', () => {
  assert.equal(typeof inputPhases.runInputSelfAdaptActions, 'function');
  const run = optimized => {
    const events = [];
    let deferred = null;
    inputPhases.runInputSelfAdaptActions({
      optimized,
      actions: [() => events.push('self-adapt')],
      schedule: callback => { deferred = callback; },
    });
    events.push('pty');
    deferred?.();
    return events;
  };
  assert.deepEqual(run(false), ['self-adapt', 'pty']);
  assert.deepEqual(run(true), ['pty', 'self-adapt']);

  // _handleInputPrepared moved VERBATIM out of server.js into lib/terminal-input-prepared.js,
  // so its body reads server.js bindings as `_deps.<name>`; append the module with that seam prefix
  // stripped. The handler is the last declaration in the module, so its body runs to the end.
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
      .replace(/\b_deps\./g, '')
      .replace(/\nmodule\.exports = [\s\S]*$/, '');
  const inputStart = server.indexOf('async function _handleInputPrepared');
  const inputPath = server.slice(inputStart);
  assert.match(
    inputPath,
    /runInputSelfAdaptActions\(\{[\s\S]{0,300}optimized:\s*CTM_CLASSIFY_TAIL_BOUND/,
  );
  assert.ok(
    inputPath.indexOf('runInputSelfAdaptActions({') < inputPath.indexOf("_writeInputWithEchoTracking(session, msg.data, 'input',"),
    'rollback self-adapt must execute before the PTY write',
  );
});

// Builds ctm_runtime_input_envelopes (+ everything else db.js creates at boot)
// from the REAL production DDL via db.initDb(), instead of a hand-rolled
// CREATE TABLE. The hand-rolled version below used to include a `text` column
// that production dropped (db.js's payload-minimization rebuild
// _rebuildRuntimeKernelPayloadTablesV2 lists 'text' as `prohibited`), so this
// suite kept passing while the equivalent production query threw
// "no such column: text" — see tests/read-pool-schema-contract.test.js.
function _buildRealEnvelopeSchemaDb(dir) {
  const dbPath = path.join(dir, "task-manager.db");
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db')];
  const realDb = require('../db');
  tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: realDb });
  // Hard rule: assert the resolved DB is the
  // isolated temp dir, never the live primary, before any write.
  const tmpRoot = fs.realpathSync(os.tmpdir());
  assert.ok(fs.realpathSync(path.dirname(realDb.getDbPath())).startsWith(tmpRoot), `initDb resolved outside the temp dir: ${realDb.getDbPath()}`);
  return { realDb, dbPath };
}

// Id-based lookup by clientMessageId
// identity, not text. Both lanes ('web:' and 'memda:'), and — since this drives the
// off-thread cold-restart fallback — no phase cache / in-memory session state involved at all,
// only the real db.js schema.
test('confirmation fallback finds the delivered envelope by clientMessageId identity, both lanes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-web-confirm-mem-'));
  const { realDb } = _buildRealEnvelopeSchemaDb(dir);
  try {
    realDb.upsertRuntimeInputEnvelope({ inputId: 'web:client-web-1', ctmSessionId: 'ctm-1', result: 'delivered' });
    realDb.upsertRuntimeInputEnvelope({ inputId: 'memda:client-memda-1', ctmSessionId: 'ctm-1', result: 'delivered' });
    realDb.upsertRuntimeInputEnvelope({ inputId: 'web:other-session', ctmSessionId: 'ctm-2', result: 'delivered' });
    // ctm_runtime_input_envelopes is a 'core'-domain table and this fresh DB
    // enrolls core as flipped by default, so it physically lives in core.db, not
    // the base task-manager.db opened at `dbPath` — dbFor() resolves the same
    // physical file production's routing would.
    const handle = realDb.dbFor('ctm_runtime_input_envelopes');
    const webMatch = _findRuntimeInputEnvelopeProjectionForTests(handle, {
      sessionId: 'ctm-1', result: 'delivered', clientMessageId: 'client-web-1',
    });
    assert.equal(webMatch.inputId, 'web:client-web-1');
    const memdaMatch = _findRuntimeInputEnvelopeProjectionForTests(handle, {
      sessionId: 'ctm-1', result: 'delivered', clientMessageId: 'client-memda-1',
    });
    assert.equal(memdaMatch.inputId, 'memda:client-memda-1');
    // No entry exists for this id at all — must not fall back to a wrong session's row.
    assert.equal(_findRuntimeInputEnvelopeProjectionForTests(handle, {
      sessionId: 'ctm-1', result: 'delivered', clientMessageId: 'missing',
    }), null);
  } finally {
    try { realDb.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: already closed on assertion failure */ }
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Simulates a cold restart: fresh process, no phase cache, the ONLY thing available is the
// read pool worker talking to the real on-disk schema. Both lanes.
test('confirmation fallback executes through the read pool worker after a cold restart, both lanes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-web-confirm-'));
  const { realDb, dbPath } = _buildRealEnvelopeSchemaDb(dir);
  realDb.upsertRuntimeInputEnvelope({ inputId: 'web:client-1', ctmSessionId: 'ctm-1', result: 'delivered' });
  realDb.upsertRuntimeInputEnvelope({ inputId: 'memda:client-2', ctmSessionId: 'ctm-1', result: 'delivered' });
  realDb.closeDb({ checkpointMode: 'NONE' });
  delete require.cache[require.resolve('../db')];
  delete process.env.CTM_DATA_DIR;
  // Cold restart: no phase cache, no in-process session map — a brand-new pool is the whole point.
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 2000 });
  try {
    await pool.start();
    const webResult = await pool.request('findRuntimeInputEnvelope', {
      dbPath, sessionId: 'ctm-1', result: 'delivered', clientMessageId: 'client-1',
    });
    assert.equal(webResult.envelope.inputId, 'web:client-1');
    const memdaResult = await pool.request('findRuntimeInputEnvelope', {
      dbPath, sessionId: 'ctm-1', result: 'delivered', clientMessageId: 'client-2',
    });
    assert.equal(memdaResult.envelope.inputId, 'memda:client-2');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Replay durability: an input.confirmed canonical event must survive a durable write +
// read-back — before this change, db.js's _RUNTIME_EVENT_DROP_PATTERN matched the (then-named)
// 'agent_ui_event' wrapper on every write, so NOTHING was ever persisted and replay had no row
// to read; canonicalizeRuntimeEvent's fallback then defaulted an unmapped/absent status to
// 'input.failed'. Exercises the real db.js write + real agentSessionKernel replay path (not a
// mock), so this fails if the drop-pattern allowlist, the CANONICAL_EVENT_TYPE rename, or the
// canonicalizeRuntimeEvent input.<status> branch regresses.
test('input.confirmed survives a durable write + replay, not defaulted to input.failed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-web-confirm-durable-'));
  const { realDb } = _buildRealEnvelopeSchemaDb(dir);
  const agentSessionKernel = require('../lib/agent-session-kernel');
  try {
    const written = agentSessionKernel.recordCanonicalEvent(realDb, 'ctm-durable-1', {
      id: 'input:client-durable-1:confirmed', type: 'input.confirmed', role: 'event',
      data: { clientMessageId: 'client-durable-1', messageId: 'm-1' },
    }, { adapter: 'claude', agentSessionId: 'agent-durable-1' });
    assert.equal(written.type, 'input.confirmed');
    const replay = agentSessionKernel.replayCanonicalEvents(realDb, 'ctm-durable-1', {});
    assert.equal(replay.events.length, 1, 'the durable write must produce exactly one replayable event');
    assert.equal(replay.events[0].type, 'input.confirmed');
    assert.notEqual(replay.events[0].type, 'input.failed');
    assert.equal(replay.events[0].data.clientMessageId, 'client-durable-1');
  } finally {
    try { realDb.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: already closed on assertion failure */ }
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
