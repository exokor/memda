'use strict';

/*
 * The behavioural contracts of the CTM controlled Root prompt producer.
 *
 * The helper owns the CASES; the host file (`tests-integration/pool-input-ack.test.js`) owns the runner
 * wiring and calls `registerPromptOriginRuntimeContracts({ test, assert })` once -- so this coverage
 * needs no new `.test.js` entry and no file-size-ceiling change.
 *
 * NOTHING HERE IS A FABRICATED PROOF OBJECT. Frames and ACKs come from the REAL production boundary:
 * `lib/host-input-ack.js#createOwnedInputFrame` mints the private adapter epoch and
 * `dispatchOwnedInputAck` re-validates the live `manager.hosts` route, the adapter incarnation and that
 * epoch before anything is observed. The store is the REAL `lib/prompt-origin-store.js#recordPromptOrigin`
 * over a REAL in-memory core DB built by the real v62 migration helper (`ensurePromptOriginSchema`) --
 * never `initDb()`, never the user's database. The snapshot deadline is driven by an INJECTED clock, so
 * the bound is proven without any real elapsed time.
 */

const { loadDatabase } = require('@memda/shared/storage/dev/schema-port');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { parseSourceFence } = require('@memda/shared/agent-memory-source-binding');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { recordPromptOrigin } = require('../../lib/prompt-origin-store');
const { ensurePromptOriginSchema } = require('../../lib/migrations/v62-prompt-origin');
const {
  createOwnedInputFrame, dispatchOwnedInputAck, observeOwnedInput, MAX_INPUT_OBSERVERS,
} = require('../../lib/host-input-ack');
const {
  createPromptOriginRuntime, configure, deliverRoot: singletonDeliverRoot, classifyDoor, _resetForTest,
} = require('../../lib/prompt-origin-runtime');
const {
  createTypedLineProducer, TYPED_LINE_IDLE_MS, _resetForTest: resetTypedLineForTest,
} = require('../../lib/prompt-origin-typed-line');

const SESSION_ID = 'ctm-root-1';
const PROVIDER_ID = 'prov-1';
const PROMPT = 'hello — 日本語 prompt\nsecond line';
const TRANSCRIPT_PATH = '/tmp/producer/transcript.jsonl';
const STAT = Object.freeze({ size: 4096, ino: 7788 });
const REPOSITORY_ID = '/repo/source-time';
const TEXT_SEQ = 11;
const ENTER_SEQ = 12;

// A REAL in-memory core DB with the REAL v62 prompt-origin schema (never initDb, never the user's DB).
function coreDb() {
  const Database = loadDatabase();
  const db = new Database(':memory:');
  ensurePromptOriginSchema({ getDb: () => db });
  return db;
}

function makeAdapter(sessionId = SESSION_ID) {
  return { sessionId, closed: false, ptyClosed: false };
}

function makeManager(adapter, onInputAck = null) {
  return { hosts: new Map([[adapter.sessionId, adapter]]), logger: { warn() {} }, _onInputAck: onInputAck };
}

// One outbound frame through the real boundary (mints/binds the adapter's private epoch).
function postFrame(adapter, data, inputSeq) {
  return createOwnedInputFrame(adapter, data, inputSeq);
}

// One ACK through the real boundary, bound to the REAL frame it acknowledges. The epoch is lifted from
// that frame (never invented), so unless it matches the adapter's bound epoch AND the manager still
// routes this session to this very adapter, NOTHING is dispatched. `bytes`/`outcome` may be overridden
// to prove the negative cases (a wrong length, a failed write).
function sendAck({ manager, adapter, frame, sessionId = adapter.sessionId, bytes, outcome = 'written' }) {
  return dispatchOwnedInputAck(manager, sessionId, {
    type: 'input-ack',
    inputSeq: frame.inputSeq,
    bytes: bytes === undefined ? Buffer.byteLength(String(frame.data ?? ''), 'utf8') : bytes,
    outcome,
    inputEpoch: frame.inputEpoch,
  }, adapter);
}

function typedFrames(adapter, payload) {
  const text = postFrame(adapter, payload, TEXT_SEQ);
  const enter = postFrame(adapter, '\r', ENTER_SEQ);
  return {
    text, enter,
    textBytes: Buffer.byteLength(text.data, 'utf8'),
    enterBytes: Buffer.byteLength(enter.data, 'utf8'),
  };
}

// A complete, physically-confirmed controlled delivery: exact payload + its written ACK, then one
// Enter + its written ACK -- every step through the real boundary.
function deliverTyped({ manager, adapter, payload, ackText = true, ackEnter = true }) {
  const frames = typedFrames(adapter, payload);
  if (ackText) sendAck({ manager, adapter, frame: frames.text });
  if (ackEnter) sendAck({ manager, adapter, frame: frames.enter });
  return { ok: true, status: 'sent' };
}

function makeInput(overrides = {}) {
  return {
    session: { id: SESSION_ID },
    target: { isCurrent: () => true },
    sessionId: SESSION_ID,
    submissionId: 'receipt-1',
    text: PROMPT,
    auth: { source: 'loopback', authenticated: true, isLoopback: true },
    transportKind: 'ws',
    isCurrent: () => true,
    buildWritePayload: (_session, text) => text,
    ...overrides,
  };
}

function makeRuntime(db, adapter, overrides = {}) {
  return createPromptOriginRuntime({
    getIdentity: () => ({
      providerSessionId: PROVIDER_ID, processGeneration: 7,
      repositoryId: REPOSITORY_ID, memoryRepositoryId: null,
    }),
    readSourceIdentity: async () => ({
      ctmSessionId: SESSION_ID, primaryAgentSessionId: PROVIDER_ID,
      primaryJsonlPath: TRANSCRIPT_PATH, primaryProvider: 'claude',
    }),
    statSource: async () => ({ isFile: () => true, size: STAT.size, ino: STAT.ino }),
    writeOrigin: (payload) => recordPromptOrigin(db, payload),
    resolveAdapter: () => adapter,
    report: () => {},
    ...overrides,
  });
}

function originRows(db) {
  return db.prepare('SELECT * FROM ctm_prompt_origins ORDER BY created_at_ms').all();
}

// A complete clock: the runtime honours an injected clock only when all three members are present.
function fakeClock() {
  const timers = [];
  let nextId = 1;
  return {
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    now: () => 0,
    pending: () => timers.length,
    fire() {
      const due = timers.splice(0, timers.length);
      for (const timer of due) timer.fn();
      return due.length;
    },
  };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

// ── The TYPED TUI LINE producer ────────────────────────────────────────────────────────────────
// A complete, physically-confirmed typed keystroke: the exact byte the owner sent, posted through the
// REAL boundary (`createOwnedInputFrame`) and confirmed by the REAL ACK path (`dispatchOwnedInputAck`).
const OWNER_WS_AUTH = Object.freeze({ source: 'loopback', authenticated: true, isLoopback: true });
const PEER_WS_AUTH = Object.freeze({ source: 'sync-peer-token', authenticated: true });
const APP_WS_AUTH = Object.freeze({ source: 'env-scoped-token', authenticated: true, isLoopback: false });

function makeTypedHarness(db, options = {}) {
  const adapter = makeAdapter();
  const manager = makeManager(adapter);
  const reports = [];
  let nowMs = 1_700_000_000_000;
  const runtime = makeRuntime(db, adapter, { report: (event) => reports.push(event) });
  const producer = createTypedLineProducer(runtime, { now: () => nowMs });
  const auth = options.auth === undefined ? OWNER_WS_AUTH : options.auth;
  const ws = { clientId: 'box-a', readyState: 1, auth };
  const ctx = { ws, getSession: () => ({ id: SESSION_ID }), send() {} };
  let seq = 100;
  function post(data) {
    const frame = postFrame(adapter, data, seq);
    sendAck({ manager, adapter, frame });
    seq += 1;
    return frame;
  }
  return {
    db, adapter, manager, runtime, producer, reports, ws, ctx,
    // One owner keystroke: the synchronous note, then its real frame + real ACK.
    type: (data) => { producer.noteKeystroke(ctx, { type: 'input', id: SESSION_ID, data }); post(data); },
    // A write this producer did NOT queue (automation, a peer, a whole-prompt delivery).
    foreign: (data) => post(data),
    setNow: (value) => { nowMs = value; },
    getNow: () => nowMs,
  };
}

function typedReports(reports, phase, code) {
  return reports.some((event) => event.phase === phase && (code === undefined || event.code === code));
}

function registerPromptOriginRuntimeContracts({ test, assert }) {
  test('producer: exact payload then Enter with two written ACKs journals ONE immutable row', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    const result = await runtime.deliverRoot(makeInput(), () => deliverTyped({ manager, adapter, payload: PROMPT }));
    assert.equal(result.ok, true);
    const rows = originRows(db);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.actor, 'owner');
    assert.equal(row.source, 'owner_ui');
    assert.equal(row.ctm_session_id, SESSION_ID);
    assert.equal(row.provider_session_id, PROVIDER_ID);
    assert.equal(row.process_generation, 7);
    assert.equal(row.submission_id, 'receipt-1');
    assert.equal(row.text_sha256, sourceTextSha256(PROMPT));
    assert.equal(row.matched_stable_key, null);
    assert.equal(row.source_repository_id, REPOSITORY_ID);
    assert.equal(row.source_memory_repository_id, null);
    // The store computed the authority revision itself; the producer never supplied one.
    assert.equal(row.authority_revision, computeAuthorityRevision(row));
    // The fence names the EXACT source position, in bytes, in the real source space.
    const fence = parseSourceFence(row.source_cursor);
    assert.equal(fence.unit, 'byte');
    assert.equal(fence.position, STAT.size);
    assert.equal(fence.source_id, `claude:${PROVIDER_ID}`);
    // NO prompt text is stored anywhere in the row -- only its content hash.
    assert.equal(JSON.stringify(row).includes(PROMPT), false);
  });

  test('producer: ACKs arriving AFTER the callback still finalize exactly once', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    let frames = null;
    const result = await runtime.deliverRoot(makeInput(), () => {
      frames = typedFrames(adapter, PROMPT);
      return { ok: true, status: 'sent' };
    });
    assert.equal(result.ok, true);
    // Nothing is written before the bytes are physically confirmed.
    assert.equal(originRows(db).length, 0);
    sendAck({ manager, adapter, frame: frames.text });
    assert.equal(originRows(db).length, 0);
    sendAck({ manager, adapter, frame: frames.enter });
    assert.equal(originRows(db).length, 1);
    // A duplicate identical ACK adds nothing: the observation was released at finalization.
    sendAck({ manager, adapter, frame: frames.enter });
    assert.equal(originRows(db).length, 1);
  });

  test('producer: posted frames with no ACK, and a failed ACK, stay unknown', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    await runtime.deliverRoot(makeInput(), () => {
      typedFrames(adapter, PROMPT);
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);

    const failing = makeRuntime(db, adapter);
    await failing.deliverRoot(makeInput(), () => {
      const frames = typedFrames(adapter, PROMPT);
      sendAck({ manager, adapter, frame: frames.text });
      sendAck({ manager, adapter, frame: frames.enter, outcome: 'failed' });
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);
  });

  test('producer: a length-mismatched or reused-sequence ACK grants nothing', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    await runtime.deliverRoot(makeInput(), () => {
      const frames = typedFrames(adapter, PROMPT);
      sendAck({ manager, adapter, frame: frames.text });
      sendAck({ manager, adapter, frame: frames.enter, bytes: 99 });   // wrong byte length
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);

    const adapter2 = makeAdapter();
    const manager2 = makeManager(adapter2);
    const runtime2 = makeRuntime(db, adapter2);
    await runtime2.deliverRoot(makeInput(), () => {
      const frames = typedFrames(adapter2, PROMPT);
      sendAck({ manager: manager2, adapter: adapter2, frame: frames.text });
      const reused = postFrame(adapter2, '\r', TEXT_SEQ);   // the Enter reuses the text sequence
      sendAck({ manager: manager2, adapter: adapter2, frame: reused, bytes: 1 });
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);
  });

  test('producer: interference — an extra frame or a foreign ACK — refuses the proof', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    await runtime.deliverRoot(makeInput(), () => {
      const frames = typedFrames(adapter, PROMPT);
      const interference = postFrame(adapter, 'typed-by-hand', 13);   // real typing, not convenience
      sendAck({ manager, adapter, frame: frames.text });
      sendAck({ manager, adapter, frame: frames.enter });
      assert.ok(interference.inputSeq === 13);
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);

    const adapter2 = makeAdapter();
    const manager2 = makeManager(adapter2);
    const runtime2 = makeRuntime(db, adapter2);
    await runtime2.deliverRoot(makeInput(), () => {
      typedFrames(adapter2, PROMPT);
      // An ACK for a sequence this observation never posted: another write is in flight.
      sendAck({ manager: manager2, adapter: adapter2, frame: postFrame(adapter2, 'other', 999) });
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);
  });

  test('producer: a stale epoch or a replaced adapter never attests the wrong incarnation', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const other = makeAdapter('other-session');
    // A foreign epoch, minted by the REAL boundary for a different adapter incarnation -- never
    // an invented token. `postFrame` is the production `createOwnedInputFrame` builder.
    const stale = postFrame(other, 'x', 1).inputEpoch;
    const runtime = makeRuntime(db, adapter);
    await runtime.deliverRoot(makeInput(), () => {
      const frames = typedFrames(adapter, PROMPT);
      // An ACK whose epoch belongs to a DIFFERENT adapter is dropped by the boundary itself.
      sendAck({ manager, adapter, frame: { ...frames.text, inputEpoch: stale } });
      sendAck({ manager, adapter, frame: frames.enter });
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);

    const adapter3 = makeAdapter();
    const manager3 = makeManager(adapter3);
    const runtime3 = makeRuntime(db, adapter3);
    await runtime3.deliverRoot(makeInput(), () => {
      const frames = typedFrames(adapter3, PROMPT);
      // The session is re-routed to a NEW incarnation before its own ACKs arrive.
      manager3.hosts.set(SESSION_ID, makeAdapter());
      sendAck({ manager: manager3, adapter: adapter3, frame: frames.text });
      sendAck({ manager: manager3, adapter: adapter3, frame: frames.enter });
      return { ok: true };
    });
    assert.equal(originRows(db).length, 0);
  });

  test('producer: the actor/source pair follows the lexical door, never request fields', async () => {
    assert.deepEqual(classifyDoor('ws', { source: 'loopback', authenticated: true, isLoopback: true }),
      { actor: 'owner', source: 'owner_ui' });
    assert.deepEqual(classifyDoor('ws', { source: 'microsoft-owner-session', authenticated: true }),
      { actor: 'owner', source: 'owner_ui' });
    assert.deepEqual(classifyDoor('ws', { principal: { kind: 'owner' }, authenticated: true }),
      { actor: 'owner', source: 'owner_ui' });
    assert.deepEqual(classifyDoor('ws', { source: 'device-token', authenticated: true, isLoopback: false }),
      { actor: 'owner', source: 'owner_phone' });
    assert.deepEqual(classifyDoor('ws', { source: 'sync-peer-token', authenticated: true }),
      { actor: 'peer', source: 'session_peer' });
    // Every other door -- CTM's own runtime HTTP route and an env credential included -- is an
    // application door.
    assert.deepEqual(classifyDoor('http', { source: 'loopback', authenticated: true, isLoopback: true }),
      { actor: 'application', source: 'runtime_api' });
    assert.deepEqual(classifyDoor('ws', { source: 'env-scoped-token', authenticated: true, isLoopback: false }),
      { actor: 'application', source: 'runtime_api' });

    // End-to-end: a caller-supplied actor/source/origin label changes NOTHING.
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    await runtime.deliverRoot(makeInput({
      transportKind: 'http', actor: 'owner', source: 'owner_ui', origin: 'owner',
      auth: { source: 'legacy-remote-disabled', authenticated: false, isLoopback: false },
    }), () => deliverTyped({ manager, adapter, payload: PROMPT }));
    const rows = originRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, 'application');
    assert.equal(rows[0].source, 'runtime_api');
  });

  test('producer: a foreign path/root/provider or a rebind after the await stays unknown', async () => {
    const cases = [
      ['path missing', { primaryJsonlPath: '' }],
      ['provider id differs', { primaryAgentSessionId: 'other-provider' }],
      ['root differs', { ctmSessionId: 'other-root' }],
      ['provider unsupported', { primaryProvider: 'gemini' }],
    ];
    for (const [label, identityOverride] of cases) {
      const db = coreDb();
      const adapter = makeAdapter();
      const manager = makeManager(adapter);
      const runtime = makeRuntime(db, adapter, {
        readSourceIdentity: async () => ({
          ctmSessionId: SESSION_ID, primaryAgentSessionId: PROVIDER_ID,
          primaryJsonlPath: TRANSCRIPT_PATH, primaryProvider: 'claude', ...identityOverride,
        }),
      });
      await runtime.deliverRoot(makeInput(), () => deliverTyped({ manager, adapter, payload: PROMPT }));
      assert.equal(originRows(db).length, 0, label);
    }

    for (const [label, identityOverride] of [
      ['provider unknown', { providerSessionId: null }],
      ['generation unknown', { processGeneration: null }],
    ]) {
      const db = coreDb();
      const adapter = makeAdapter();
      const manager = makeManager(adapter);
      const runtime = makeRuntime(db, adapter, {
        getIdentity: () => ({
          providerSessionId: PROVIDER_ID, processGeneration: 7,
          repositoryId: REPOSITORY_ID, ...identityOverride,
        }),
      });
      await runtime.deliverRoot(makeInput(), () => deliverTyped({ manager, adapter, payload: PROMPT }));
      assert.equal(originRows(db).length, 0, label);
    }

    // The canonical repository is RE-READ after every await: a rebind mid-snapshot is not this identity.
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    let reads = 0;
    const runtime = makeRuntime(db, adapter, {
      getIdentity: () => {
        reads += 1;
        return {
          providerSessionId: PROVIDER_ID, processGeneration: 7,
          repositoryId: reads === 1 ? REPOSITORY_ID : '/repo/rebound',
          memoryRepositoryId: null,
        };
      },
    });
    await runtime.deliverRoot(makeInput(), () => deliverTyped({ manager, adapter, payload: PROMPT }));
    assert.equal(originRows(db).length, 0, 'repository rebind');
  });

  test('producer: ONE bounded deadline; a late lookup never arms an observer or journals', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const clock = fakeClock();
    let lateResolve = null;
    const lateLookup = new Promise((resolve) => { lateResolve = resolve; });
    let delivered = 0;
    const runtime = makeRuntime(db, adapter, { clock, readSourceIdentity: () => lateLookup });
    const pending = runtime.deliverRoot(makeInput(), () => {
      delivered += 1;
      return deliverTyped({ manager, adapter, payload: PROMPT });
    });
    // The snapshot is bounded AND precedes delivery: the prompt has not been touched yet.
    await flushMicrotasks();
    assert.equal(delivered, 0);
    // Exactly ONE deadline covers the whole lookup+stat, not one per await.
    assert.equal(clock.pending(), 1);
    clock.fire();
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(delivered, 1);
    // The late identity/stat lands AFTER the deadline: it can neither arm an observer nor reach the
    // journal, even though the observation would otherwise have been complete.
    lateResolve({
      ctmSessionId: SESSION_ID, primaryAgentSessionId: PROVIDER_ID,
      primaryJsonlPath: TRANSCRIPT_PATH, primaryProvider: 'claude',
    });
    await flushMicrotasks();
    assert.equal(originRows(db).length, 0);
  });

  test('producer: a writer rejection is a fixed, content-free reason and never fails delivery', async () => {
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const reports = [];
    const secret = 'SECRET-PROMPT-TEXT /private/path.jsonl';
    const runtime = makeRuntime(null, adapter, {
      writeOrigin: () => { throw new Error(secret); },
      report: (event) => reports.push(event),
    });
    const result = await runtime.deliverRoot(makeInput(), () => deliverTyped({ manager, adapter, payload: PROMPT }));
    assert.equal(result.ok, true);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].phase, 'origin_write_failed');
    assert.equal(reports[0].code, 'write_refused');
    assert.equal(JSON.stringify(reports).includes('SECRET-PROMPT-TEXT'), false);
    assert.equal(JSON.stringify(reports).includes('/private/path.jsonl'), false);
  });

  test('producer: the runtime returns the EXACT delivery value and propagates its error', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    const value = Object.freeze({ ok: true, status: 'sent', marker: 'exact' });
    assert.equal(await runtime.deliverRoot(makeInput(), () => value), value);

    const failure = new Error('delivery blew up');
    failure.code = 'DELIVERY_BOOM';
    await assert.rejects(
      runtime.deliverRoot(makeInput(), () => { throw failure; }),
      (error) => error === failure && error.code === 'DELIVERY_BOOM',
    );
    // A thrown callback cancels the observation: the physical proof it never produced cannot exist.
    assert.equal(originRows(db).length, 0);

    // A result that is not `ok` is never a proof, and its value is still returned unchanged.
    const refused = Object.freeze({ ok: false, code: 'root_job_unavailable' });
    assert.equal(await runtime.deliverRoot(makeInput(), () => refused), refused);
    assert.equal(originRows(db).length, 0);
  });

  test('producer: the per-adapter observer cap is bounded and cleanup is idempotent', () => {
    const adapter = makeAdapter('cap-session');
    const seen = [];
    const cleanups = [];
    for (let index = 0; index < MAX_INPUT_OBSERVERS; index += 1) {
      cleanups.push(observeOwnedInput(adapter, (event) => seen.push(event)));
    }
    assert.equal(cleanups.every((cleanup) => typeof cleanup === 'function'), true);
    // Over-cap is a REFUSAL, never a partial grant.
    assert.equal(observeOwnedInput(adapter, () => {}), null);
    postFrame(adapter, 'x', 1);
    assert.equal(seen.length, MAX_INPUT_OBSERVERS);
    cleanups[0]();
    cleanups[0]();   // idempotent
    const replacement = observeOwnedInput(adapter, () => {});
    assert.equal(typeof replacement, 'function');
    replacement();
    assert.equal(observeOwnedInput(adapter, 'not-a-function'), null);
    assert.equal(observeOwnedInput(null, () => {}), null);
  });

  test('producer: a throwing observer is contained, content-free, and never steals the ACK', () => {
    const adapter = makeAdapter('boom-session');
    const manager = makeManager(adapter);
    const acks = [];
    manager._onInputAck = (sessionId, ack) => acks.push({ sessionId, ...ack });
    const cleanup = observeOwnedInput(adapter, () => { throw new Error('OBSERVER-SECRET-TEXT'); });
    const lines = [];
    const originalError = console.error;
    console.error = (line) => lines.push(String(line));
    try {
      let frame = null;
      assert.doesNotThrow(() => { frame = postFrame(adapter, 'x', 1); });
      assert.doesNotThrow(() => sendAck({ manager, adapter, frame }));
    } finally {
      console.error = originalError;
      cleanup();
    }
    // The legacy hook is preserved exactly when present...
    assert.equal(acks.length, 1);
    assert.equal(acks[0].outcome, 'written');
    // ...and the diagnostic is FIXED: the observer's own exception text is never logged.
    assert.equal(lines.length, 2);
    assert.equal(lines.every((line) => !line.includes('OBSERVER-SECRET-TEXT')), true);
  });

  test('producer: without the legacy hook the normalized ACK is still observed', () => {
    const adapter = makeAdapter('no-hook-session');
    const manager = makeManager(adapter, null);
    const events = [];
    const cleanup = observeOwnedInput(adapter, (event) => events.push(event));
    try {
      const frame = postFrame(adapter, 'x', 3);
      sendAck({ manager, adapter, frame });
    } finally {
      cleanup();
    }
    assert.deepEqual(events.map((event) => event.kind), ['frame', 'ack']);
    assert.equal(events[1].ack.outcome, 'written');
    assert.equal(events[1].sessionId, 'no-hook-session');
  });

  test('producer: the UNCONFIGURED singleton is a pass-through', () => {
    _resetForTest();
    const value = Object.freeze({ ok: true, status: 'sent' });
    assert.equal(singletonDeliverRoot(makeInput(), () => value), value);
    assert.throws(() => singletonDeliverRoot(makeInput(), null), TypeError);
    // Configuring it (as lib/agent-memory-bootstrap.js#configureForServer does) routes through the
    // observation path without changing the delivered value.
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    configure({
      getIdentity: () => null,
      readSourceIdentity: async () => null,
      statSource: async () => null,
      writeOrigin: () => null,
      resolveAdapter: () => adapter,
    });
    return singletonDeliverRoot(makeInput(), () => deliverTyped({ manager, adapter, payload: PROMPT }))
      .then((result) => { assert.equal(result.ok, true); _resetForTest(); });
  });

  // ── The typed-line producer ────────────────────────────────────────────
  // The OWNER door, keystrokes `h`,`i`,` `,`x` then `\r` → exactly ONE row, owner/owner_ui,
  // text_sha256 = hash of `hi x`.
  test('typed line: owner keystrokes then Enter journal ONE immutable row', async () => {
    const harness = makeTypedHarness(coreDb());
    for (const key of ['h', 'i', ' ', 'x']) harness.type(key);
    await flushMicrotasks();
    // Nothing is journaled before the line is completed (there is no pre-write intent).
    assert.equal(originRows(harness.db).length, 0);
    harness.type('\r');
    await flushMicrotasks();
    await flushMicrotasks();
    const rows = originRows(harness.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, 'owner');
    assert.equal(rows[0].source, 'owner_ui');
    assert.equal(rows[0].ctm_session_id, SESSION_ID);
    assert.equal(rows[0].text_sha256, sourceTextSha256('hi x'));
    assert.equal(JSON.stringify(rows[0]).includes('hi x'), false, 'no line text is stored, only its hash');
    // The producer reports the line as HANDED to the writer (`completed`), never as `written`: the
    // write truth is finalizeOrigin's own `origin_written` diagnostic.
    assert.equal(typedReports(harness.reports, 'typed_line_completed', 'ok'), true);
    assert.equal(typedReports(harness.reports, 'typed_line_written'), false);
    // ...and the write truth is finalizeOrigin's own diagnostic, emitted through the SAME sink.
    assert.equal(typedReports(harness.reports, 'origin_written', 'ok'), true);
  });

  // A backspace deletes the last character before hashing.
  test('typed line: backspace deletes the last character', async () => {
    const harness = makeTypedHarness(coreDb());
    for (const key of ['a', 'b', '\x7f', 'c', '\r']) harness.type(key);
    await flushMicrotasks();
    await flushMicrotasks();
    const rows = originRows(harness.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text_sha256, sourceTextSha256('ac'));
  });

  // A bracketed paste contributes its inner text.
  test('typed line: a bracketed paste contributes its inner text', async () => {
    const harness = makeTypedHarness(coreDb());
    harness.type('\x1b[200~pasted — 日本語 text\x1b[201~');
    harness.type('\r');
    await flushMicrotasks();
    await flushMicrotasks();
    const rows = originRows(harness.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text_sha256, sourceTextSha256('pasted — 日本語 text'));
  });

  // An arrow key abandons the line — no row, telemetry abandoned.
  test('typed line: an arrow key mid-line abandons the line', async () => {
    const harness = makeTypedHarness(coreDb());
    harness.type('a');
    harness.type('\x1b[A');
    harness.type('\r');
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(originRows(harness.db).length, 0);
    assert.equal(typedReports(harness.reports, 'typed_line_abandoned', 'escape_sequence'), true);
  });

  // No Enter means no row; an idle line is dropped after TYPED_LINE_IDLE_MS (injected time).
  test('typed line: an unterminated line writes nothing and an idle line is dropped', async () => {
    const unterminated = makeTypedHarness(coreDb());
    for (const key of ['h', 'i', ' ', 'x']) unterminated.type(key);
    await flushMicrotasks();
    assert.equal(originRows(unterminated.db).length, 0, 'no Enter -> no row');

    const idle = makeTypedHarness(coreDb());
    idle.type('a');
    idle.setNow(idle.getNow() + TYPED_LINE_IDLE_MS + 1);
    idle.type('b');
    idle.type('\r');
    await flushMicrotasks();
    await flushMicrotasks();
    const rows = originRows(idle.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text_sha256, sourceTextSha256('b'), 'the idle prefix was dropped');
    assert.equal(typedReports(idle.reports, 'typed_line_abandoned', 'idle'), true);
  });

  // The same keystrokes on a peer door and on an application door write nothing.
  test('typed line: a peer or application door never journals', async () => {
    for (const auth of [PEER_WS_AUTH, APP_WS_AUTH]) {
      const harness = makeTypedHarness(coreDb(), { auth });
      for (const key of ['h', 'i', ' ', 'x', '\r']) harness.type(key);
      await flushMicrotasks();
      assert.equal(originRows(harness.db).length, 0);
      assert.equal(harness.reports.length, 0, 'a non-owner keystroke opens no observation at all');
    }
  });

  // A foreign write into the same session while a line is open abandons it.
  test('typed line: a foreign write mid-line abandons the line', async () => {
    const harness = makeTypedHarness(coreDb());
    harness.type('h');
    harness.type('i');
    harness.foreign('Z'); // automation / a peer: a frame this producer never queued
    harness.type('\r');
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(originRows(harness.db).length, 0);
    assert.equal(typedReports(harness.reports, 'typed_line_abandoned', 'foreign_write'), true);
  });

  // Regression — the deliverRoot composer contract is unchanged on an adapter a typed line used.
  test('typed line: a whole-prompt delivery on the same adapter still journals', async () => {
    const db = coreDb();
    const adapter = makeAdapter();
    const manager = makeManager(adapter);
    const runtime = makeRuntime(db, adapter);
    // A typed line runs to completion first...
    const harness = makeTypedHarness(db);
    for (const key of ['h', 'i', ' ', 'x', '\r']) harness.type(key);
    await flushMicrotasks();
    assert.equal(originRows(db).length, 1);
    // ...then the composer's controlled delivery on the SAME adapter is unaffected.
    const result = await runtime.deliverRoot(makeInput(), () => deliverTyped({ manager, adapter, payload: PROMPT }));
    assert.equal(result.ok, true);
    const rows = originRows(db);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].text_sha256, sourceTextSha256(PROMPT));
    assert.equal(rows[1].actor, 'owner');
    assert.equal(rows[1].source, 'owner_ui');
  });

  // The keystroke path is synchronous — the producer's `noteKeystroke` returns in the SAME tick
  // and never throws, even when observation setup throws, observation setup never resolves, or the final
  // write throws. Nothing it does can delay, reorder, block or drop the delivered keystroke.
  //
  // This is the PRODUCER level on purpose: no test in this file requires lib/ws/input.js, so the reach
  // ratchet stays put. The handler level — the producer runs BEFORE `_deps.handleInput` and never delays
  // it — is proved in tests/prompt-submission-surfaces.test.js, whose VM harness already loads
  // lib/ws/input.js with NO real require edge.
  test('typed line: noteKeystroke is synchronous and never throws, even when setup or the write throws or hangs', async () => {
    try {
      const adapter = makeAdapter();
      const manager = makeManager(adapter);
      const reports = [];
      const db = coreDb();
      const ws = { clientId: 'box-a', readyState: 1, auth: OWNER_WS_AUTH };
      const ctx = { ws, getSession: () => ({ id: SESSION_ID }), send() {} };
      let seq = 700;
      // One physically-confirmed keystroke: the synchronous note, then the REAL frame + REAL ACK.
      function type(producer, data) {
        assert.equal(producer.noteKeystroke(ctx, { type: 'input', id: SESSION_ID, data }), undefined,
          'noteKeystroke returns in the same tick');
        const frame = postFrame(adapter, data, seq);
        sendAck({ manager, adapter, frame });
        seq += 1;
      }
      const runtimeFor = (overrides) => ({
        resolveAdapterForSession: () => adapter,
        beginTypedObservation: async () => ({ ok: false, reason: 'observer_failed' }),
        completeTypedObservation: () => {},
        reportTyped: (kind, reason) => reports.push({ phase: `typed_line_${kind}`, code: reason }),
        ...overrides,
      });

      // (a) setup THROWS synchronously: contained, no row, telemetry skips the line.
      const throwingSetup = createTypedLineProducer(
        runtimeFor({ beginTypedObservation: () => { throw new Error('setup boom'); } }), { now: () => 0 });
      type(throwingSetup, 'h');
      type(throwingSetup, 'i');
      type(throwingSetup, '\r');

      // (b) the final WRITE throws: contained, no row.
      const throwingWrite = createTypedLineProducer(runtimeFor({
        beginTypedObservation: async () => ({ ok: true, observation: { adapter } }),
        completeTypedObservation: () => { throw new Error('write boom'); },
      }), { now: () => 0 });
      type(throwingWrite, 'h');
      type(throwingWrite, '\r');

      // (c) setup NEVER resolves: the line simply never completes; nothing throws, nothing is written.
      const hanging = createTypedLineProducer(
        runtimeFor({ beginTypedObservation: () => new Promise(() => {}) }), { now: () => 0 });
      type(hanging, 'h');
      type(hanging, '\r');

      await flushMicrotasks();
      await flushMicrotasks();
      // No hostile runtime ever reached the store, and every fault was REPORTED, never thrown.
      assert.equal(originRows(db).length, 0, 'no row is fabricated by a hostile runtime');
      assert.equal(typedReports(reports, 'typed_line_skipped', 'observer_failed'), true);
      assert.equal(typedReports(reports, 'typed_line_skipped', 'write_failed'), true);
    } finally {
      resetTypedLineForTest(); // leave no module singleton behind for the next file
    }
  });

  // Requirement 8: the kill switch is default-ON in source (`!== '0'` polarity) and reading it has no
  // side effect on the producer. Exercised here so the flag surface's ownership-registry evidence
  // names a real contract in this file.
  test('typed line (flag): CTM_TYPED_PROMPT_ORIGIN defaults on and 0 makes the producer inert', async () => {
    const producer = require('../../lib/prompt-origin-typed-line');
    const previous = process.env.CTM_TYPED_PROMPT_ORIGIN;
    try {
      delete process.env.CTM_TYPED_PROMPT_ORIGIN;
      assert.equal(producer.typedPromptOriginEnabled(), true);
      process.env.CTM_TYPED_PROMPT_ORIGIN = '0';
      assert.equal(producer.typedPromptOriginEnabled(), false);
      process.env.CTM_TYPED_PROMPT_ORIGIN = '1';
      assert.equal(producer.typedPromptOriginEnabled(), true);
    } finally {
      if (previous === undefined) delete process.env.CTM_TYPED_PROMPT_ORIGIN;
      else process.env.CTM_TYPED_PROMPT_ORIGIN = previous;
    }
  });
}

module.exports = { registerPromptOriginRuntimeContracts };
