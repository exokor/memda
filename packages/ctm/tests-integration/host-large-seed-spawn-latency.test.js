'use strict';

// @test-inputs: ../workers/session-host-process.js ../workers/session-host-pool-process.js

// An incident observed on the primary host: sessions showed "Claude Code started but produced no terminal output."
// while their own wake-phases said the agent was never started at all:
//   {"outcome":"blocked","spawnStartedMs":255,"ptyStartedMs":-1,"firstOutputMs":-1,"tuiPaintedMs":-1}
// Both host processes AWAITED the initialHeadlessData seed feed into the xterm mirror BEFORE
// pty.spawn(). The two blocked sessions carried 3.7 MB and 34,975,489-byte transcripts, so the
// spawn sat behind minutes of mirror parsing and the no-byte deadline fired first — the agent had
// never been launched.
//
// Seed-before-live ORDER is still required (it is the mirror's only scrollback source), but it is
// guaranteed by the per-session queue in lib/headless-term-service.js (dispatchHeadlessMessage ->
// enqueueSessionOp), so the spawn does not need to wait for the seed to finish.
//
// THREE KINDS OF PROOF, deliberately different:
//
//  1. Two NATIVE cases (one per host variant) put a real 12 MiB seed through a real host process and
//     poll the mirror until seed bytes and live bytes are both present, in that order. They assert
//     ORDER and LIVENESS, never a measured duration (tools/test-timing-lint.js TM-2: this host and a
//     50x slower one must reach the same verdict). "The spawn did not wait for the seed" cannot be
//     proved with a stopwatch — only with a seed that can never finish.
//
//  2. A VIEWPORT probe against the ACTUAL bound headless service with the seed write held open: the
//     read must dispatch, answer under back-pressure and report writesPending:true while that write
//     is outstanding, while a serialize queued behind the same write stays unanswered. After the
//     hold is released the SAME read must report writesPending:false and seed-only — the healthy
//     drained shape that the retired "a read must not report seedProvenance 'seed-only'" oracle
//     rejects. That oracle is kept below as an EXPECTED FAILURE so nobody re-introduces it as a
//     verdict: it can only pass inside the race window it was measuring.
//
//  3. A START-SESSION probe per host variant that runs the ACTUAL startSession body (sliced out of
//     workers/session-host-process.js / workers/session-host-pool-process.js — never re-typed, never
//     loaded as a module, which would boot a whole host process) inside a strict vm, against a real
//     bound headless service whose seed write is held open and a controlled non-spawning PTY
//     recorder. If the spawn and the 'started' frame are observed while that write is still
//     outstanding, the spawn genuinely did not wait for the seed (FIXTURE_SEED_BLOCKED_SPAWN). Each
//     variant also carries a VM-only mutation of the same text — the seed feed made awaited, the
//     exact shape of the live bug — that must trip that check.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createSessionHostManager } = require('../lib/session-host-manager');
const svc = require('../lib/headless-term-service');
const { createHostedMirrorFeedCoalescer } = require('../lib/mirror-feed-sanitize');
const {
  modelProcessGenerationFromEnv, modelProcessGenerationMetadata,
  modelStorageRootsFromEnv, modelStorageRootsMetadata, launchEnvironmentMetadata,
} = require('../lib/host-handoff');
const { modelExecutionRecipeFromEnv, modelExecutionRecipeMetadata } = require('../lib/model-execution-recipe-metadata');
const { isWorkerDisplaySession, workerAgentOf } = require('../lib/worker-terminal-output');
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { windowsPtyMetadata } = require('@memda/shared/platform/shell.js');
// The spawn helper the sliced `startSession` calls: it computes node-pty's argument through the same
// seam rule and writes the launch line, which this fixture records rather than prints.
const { ptyLaunchArgs } = require('../lib/pty-launch-log');
const { createPreAttachInputQueue } = require('../lib/session-host-preattach-input');

// Test-side wait deadline = the file's hang guard, never a shorter literal and never a
// verdict: every wait below ends on an observed event or an explicit signal, not on the clock.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

function waitForEvent(emitter, eventName, predicate = () => true, { signal, timeoutMs = HANG_GUARD_MS } = {}) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      emitter.off(eventName, onEvent);
      signal?.removeEventListener('abort', onAbort);
    };
    const onEvent = (...args) => {
      if (!predicate(...args)) return;
      cleanup();
      resolve(args.length > 1 ? args : args[0]);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error(`aborted waiting for ${eventName}`, { cause: signal?.reason }));
    };
    if (signal?.aborted) {
      reject(new Error(`aborted before waiting for ${eventName}`, { cause: signal.reason }));
      return;
    }
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${eventName} after ${Date.now() - startedAt}ms`));
    }, timeoutMs);
    emitter.on(eventName, onEvent);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// A named failure OF THE FIXTURE (never of production): the probe could not establish the causal
// fact it exists to establish. Both codes are fixed strings so the negative controls below can tell
// "the probe bit" from "something else went wrong", and so a fixture fault can never be mistaken for
// the production bug it is looking for.
const FIXTURE_READ_QUEUED_BEHIND_SEED = 'FIXTURE_READ_QUEUED_BEHIND_SEED';
const FIXTURE_SEED_BLOCKED_SPAWN = 'FIXTURE_SEED_BLOCKED_SPAWN';
const FIXTURE_SLICE_BINDING_MISSING = 'FIXTURE_SLICE_BINDING_MISSING';

function fixtureFault(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

let sessionSequence = 0;
function nextSessionId(tag) {
  sessionSequence += 1;
  return `${tag}-${process.pid}-${sessionSequence}`;
}

function deferred() {
  // The settle-once guard is closure state, deliberately NOT a property of the returned handle: a
  // copied boolean would go stale the moment the deferred settled, and a stale `settled` is worse
  // than none (nothing can read it as a live answer).
  let settled = false;
  const handle = { promise: null, resolve: null, reject: null };
  handle.promise = new Promise((resolve, reject) => {
    handle.resolve = (value) => { if (settled) return; settled = true; resolve(value); };
    handle.reject = (error) => { if (settled) return; settled = true; reject(error); };
  });
  return handle;
}

// ~12 MB of realistic scrollback. Large enough that parsing it into a mirror takes real work, small
// enough to keep the test quick — the live incident carried 35 MB.
function bigSeed(fill = 'x') {
  const line = `${fill.repeat(160)}\r\n`;
  return line.repeat(Math.ceil((12 * 1024 * 1024) / line.length));
}

// ---------------------------------------------------------------------------
// (1) Native: a real 12 MiB seed through a real host process
// ---------------------------------------------------------------------------

for (const [label, opts] of [
  ['dedicated host', { workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js') }],
  ['pooled host', { usePool: true }],
]) {
  test(`${label}: a real 12 MiB seed is ordered before live bytes, and the host still spawns its PTY`, async () => {
    const manager = createSessionHostManager({ ...opts, logger: { log() {}, warn() {} } });
    const sessionId = `big-seed-${label.replace(/\W+/g, '-')}-${process.pid}`;
    const seed = bigSeed();
    const abort = new AbortController();
    const pending = [];
    const host = manager.createPty({
      sessionId,
      cmd: process.execPath,
      args: ['-e', ['process.stdout.write("LIVE_AFTER_BIG_SEED\\n");', 'setInterval(() => {}, 1000);'].join('')],
      cwd: '/tmp',
      // The sanctioned builder for a non-primary child env, never a raw process.env hand-off.
      env: buildSandboxCliEnv({ baseEnv: process.env }),
      cols: 80,
      rows: 8,
      initialHeadlessData: seed,
    });

    try {
      // Armed BEFORE the first await, and accumulated rather than matched per chunk: the live marker
      // can arrive split across chunks, which a single-chunk match would miss.
      let liveOutput = '';
      const liveSeen = waitForEvent(host._events, 'data', (data) => {
        liveOutput += String(data);
        return liveOutput.includes('LIVE_AFTER_BIG_SEED');
      }, { signal: abort.signal });
      const started = waitForEvent(host._events, 'started', () => true, { signal: abort.signal });
      pending.push(liveSeen, started);

      // Both listeners are armed before the first await above; Promise.all attaches a handler to each
      // immediately, so a failure in the wait the body has not reached yet can never surface as an
      // unhandled rejection instead of the failure it is.
      // The host process itself starts its PTY (the live incident's symptom was that it never did).
      // No duration verdict here: "spawned before the seed" is proved causally by the probes below,
      // which hold the seed open where it can never finish. The agent must still actually run and be
      // heard from.
      await Promise.all([started, liveSeen]);

      // And seed-before-live ordering must survive the concurrency. The mirror applies writes in
      // FIFO order, so once a snapshot holds the live line every seed byte has been applied before
      // it. Poll serialize (production queue-wait default) until the live line is in the mirror
      // (No widened queueWaitTimeoutMs racing the 12 MB parse).
      let serializeAttempt = 0;
      const data = await waitFor(async () => {
        const requestId = `ser-${sessionId}-${serializeAttempt++}`;
        const serialized = waitForEvent(
          manager, 'headless-message',
          (msg) => msg.type === 'serialized' && msg.requestId === requestId,
          { signal: abort.signal },
        );
        pending.push(serialized);
        host.postHeadlessMessage({ type: 'serialize', sessionId, requestId, scrollback: 40 });
        const text = String((await serialized).data || '');
        return text.includes('LIVE_AFTER_BIG_SEED') ? text : null;
      }, { label: 'serialized mirror holding the live line' });
      const seedIdx = data.lastIndexOf('xxxxxxxx');
      const liveIdx = data.indexOf('LIVE_AFTER_BIG_SEED');
      assert.ok(liveIdx >= 0, 'the live line must reach the mirror');
      assert.ok(seedIdx >= 0, 'the seed must reach the mirror');
      assert.ok(seedIdx < liveIdx, 'seed must still land BEFORE live bytes in the mirror');
    } finally {
      // Abort every admitted wait first (so no hang-guard timer outlives the test), join them, then
      // stop the real host processes through the manager's own teardown.
      abort.abort();
      await Promise.allSettled(pending);
      await manager.terminateAll();
    }
  });
}

// ---------------------------------------------------------------------------
// Shared held-write fixture: the FIRST write of a real mirror entry, held open
// ---------------------------------------------------------------------------

// > 64 KiB: lib/headless-term-service.js's _writeHeadlessSync only takes the synchronous
// core.writeSync path up to 64 KiB, so a payload above it always reaches the public
// term.write(data, cb) — the one write a test can hold open. A payload size, not a cap.
const HELD_SEED_BYTES = 70 * 1024;
const heldSeedPayload = () => `${'s'.repeat(HELD_SEED_BYTES)}\r\n`;

// Intercepts the first write of a real mirror entry and keeps it outstanding until release(). This
// is the interception the existing queue-wait fixture already uses
// (tests-integration/session-host-manager.test.js holdWrite): production code is untouched, and the
// held write IS the real xterm write once released, so the seed is later parsed by the real parser.
function holdFirstMirrorWrite(entry) {
  const realWrite = entry.term.write.bind(entry.term);
  const held = { release: null };
  let settleEntered;
  let failEntered;
  const entered = new Promise((resolve, reject) => { settleEntered = resolve; failEntered = reject; });
  entry.term.write = (data, callback) => {
    entry.term.write = realWrite; // exactly one held write
    held.release = () => realWrite(data, callback);
    settleEntered();
  };
  return {
    entered,
    failEntered: (error) => failEntered(error),
    hasEntered: () => held.release !== null,
    release() {
      const release = held.release;
      held.release = null;
      if (!release) throw new Error('holdFirstMirrorWrite: release() before the write was entered');
      release();
    },
  };
}

const viewportReplyFor = (messages, requestId) => messages.find((m) => m.type === 'viewport-text' && m.requestId === requestId);
const serializedReplyFor = (messages, requestId) => messages.find((m) => m.type === 'serialized' && m.requestId === requestId);

// ---------------------------------------------------------------------------
// (2) Viewport read against the actual bound service, seed write held open
// ---------------------------------------------------------------------------

// queueRead is a DRIVER-ONLY negative control (not a production option, not a source feature): it
// makes the driver wait for the held feed BEFORE dispatching anything, which is the live bug's
// shape. The probe must then reject with FIXTURE_READ_QUEUED_BEHIND_SEED, so the "a correlated reply
// is already here" check below cannot pass vacuously.
async function runHeldSeedViewportProbe(t, { queueRead = false } = {}) {
  const sessionId = nextSessionId('held-seed-viewport');
  const messages = [];
  const bound = svc.bindHeadlessTerminalService({ postMessage: (message) => messages.push(message) });
  const admitted = [];
  let hold = null;
  let released = false;
  let bodyFailed = false;

  const releaseAndJoin = async () => {
    if (!released) {
      released = true;
      // Reset the fake clock BEFORE the real write runs (the sanctioned fixture shape): the
      // production 5000 ms write watchdog armed inside enqueueWrite is dropped, never fired.
      t.mock.timers.reset();
      if (hold?.hasEntered()) hold.release();
    }
    return Promise.allSettled(admitted);
  };

  try {
    await bound.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    hold = holdFirstMirrorWrite(svc.getOrCreate(sessionId));
    // The production write watchdog is a real 5000 ms setTimeout armed inside enqueueWrite; fake
    // timers keep this file from ever waiting on it. Only the read's own 300 ms budget is ticked.
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const requestId = `vp-${sessionId}`;
    const serializeRequestId = `ser-${sessionId}`;

    // The seed: 70 KiB, seed:true (exactly the production seed shape). Its write is held open, so
    // this op can never complete while the hold is in place.
    const feeding = bound.handleMessage({ type: 'feed', sessionId, data: heldSeedPayload(), seed: true });
    admitted.push(feeding);
    // The tracker is attached HERE, at the dispatch, not at the barrier: a feed that had already
    // settled by the time the probe looked would be invisible to a tracker attached afterwards, and
    // the check below would then read `false` unconditionally instead of reporting the real state.
    // Both the fulfilment and the rejection path are owned here (the rejection is also re-thrown as
    // itself, never converted into a fixture code), and `feeding` stays in `admitted` for the join.
    let feedSettled = false;
    let feedFailure = null;
    feeding.then(() => { feedSettled = true; }, (error) => { feedFailure = error; });
    await hold.entered;

    // A genuinely QUEUED op on the same session: dispatchHeadlessMessage routes serialize through
    // enqueueSessionOp, i.e. behind the seed feed. queueWaitTimeoutMs 0 disables its own deadline, so
    // the held write is the only thing it can be waiting on — the ordered-channel control.
    const serializing = bound.handleMessage({ type: 'serialize', sessionId, requestId: serializeRequestId, scrollback: 0, queueWaitTimeoutMs: 0 });
    admitted.push(serializing);

    // ONE request object for both branches, so the causal probe and its negative control dispatch the
    // identical getViewportText request (same sessionId, same requestId, same caller budget).
    const viewportRequest = { type: 'getViewportText', sessionId, requestId, queueWaitTimeoutMs: 300 /* timing-keep: the caller's queue-wait budget is the subject; the read must not wait for the seed */ };

    // queueRead is the driver-only negative control: the read is dispatched only once the HELD feed
    // resolves — genuinely queued behind the held write, the live bug's shape — so it can produce no
    // held-phase reply at all, and it dispatches and settles only after the finally has released the
    // write. It is admitted in both branches, so the join below always owns it.
    const reading = queueRead
      ? feeding.then(() => bound.handleMessage(viewportRequest))
      : bound.handleMessage(viewportRequest);
    admitted.push(reading);

    // The read's own 300 ms caller budget (the literal in `viewportRequest` above) is the ONLY thing
    // ticked here; the production 5000 ms write watchdog is never advanced.
    t.mock.timers.tick(300);
    // A phase boundary, not a sleep: the deadline callback runs inside tick(), and the handler has
    // only promise continuations plus one synchronous postMessage left to run after it.
    await new Promise(setImmediate);

    // A feed rejection is an unexpected failure of the transport, not the fixture's verdict: surface
    // it as itself before judging the held-phase shape.
    if (feedFailure) throw feedFailure;
    const held = viewportReplyFor(messages, requestId);
    if (!held) throw fixtureFault(FIXTURE_READ_QUEUED_BEHIND_SEED, 'the viewport read did not dispatch/answer while the seed write was held');
    if (held.writesPending !== true) throw fixtureFault(FIXTURE_READ_QUEUED_BEHIND_SEED, `the read answered with writesPending=${String(held.writesPending)} while a 70 KiB seed write is outstanding`);
    if (feedSettled) throw fixtureFault(FIXTURE_READ_QUEUED_BEHIND_SEED, 'the held seed write completed while it was supposed to be held');
    if (serializedReplyFor(messages, serializeRequestId)) throw fixtureFault(FIXTURE_READ_QUEUED_BEHIND_SEED, 'a serialize queued behind the seed answered before the held write drained');

    // Drain for real, then ask the same production service the same question. queueWaitTimeoutMs 0
    // arms no deadline at all, so "it answered" can only mean the write queue is drained.
    await releaseAndJoin();
    const drainedRequestId = `${requestId}-drained`;
    const drainedDispatch = bound.handleMessage({ type: 'getViewportText', sessionId, requestId: drainedRequestId, queueWaitTimeoutMs: 0 });
    admitted.push(drainedDispatch);
    await drainedDispatch;
    const drained = viewportReplyFor(messages, drainedRequestId);
    if (!drained) throw fixtureFault(FIXTURE_READ_QUEUED_BEHIND_SEED, 'the drained read produced no correlated reply');

    // Transport health: the held write must not have tripped the production watchdog, and no op may
    // have failed silently on the way here.
    const stalls = messages.filter((m) => m.type === 'write-stall');
    const workerErrors = messages.filter((m) => m.type === 'worker-error');
    if (stalls.length || workerErrors.length) {
      throw fixtureFault(FIXTURE_READ_QUEUED_BEHIND_SEED, `the held write produced transport trouble (${stalls.length} write-stall, ${workerErrors.length} worker-error)`);
    }
    return { held, drained };
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    await releaseAndJoin();
    await bound.handleMessage({ type: 'destroy', sessionId });
    await bound.close();
    const stats = bound.getStats();
    // Only judged when the body itself succeeded: a cleanup complaint must never mask the primary
    // failure that the caller is actually being told about.
    if (!bodyFailed && (stats.opQueues !== 0 || stats.writeQueues !== 0)) {
      throw fixtureFault(FIXTURE_READ_QUEUED_BEHIND_SEED, `the probe leaked service state (opQueues=${stats.opQueues}, writeQueues=${stats.writeQueues})`);
    }
  }
}

test('a viewport read dispatches, answers under back-pressure and reports the held seed write as pending', async (t) => {
  const { held, drained } = await runHeldSeedViewportProbe(t);
  assert.equal(held.writesPending, true, 'the reply must report the outstanding seed write');
  assert.equal(held.missing, false, 'the session exists, so this is not a missing-mirror reply');
  assert.equal(drained.writesPending, false, 'once the write drains, nothing is pending');
  assert.equal(drained.seedProvenance, 'seed-only', 'the drained mirror holds the seed and no live bytes');
  assert.equal(Number(drained.liveBytesSinceSeed), 0, 'no live byte arrived after the seed');
  // The RETIRED oracle, kept as an expected failure — the counterexample, not a wish. It rejects the
  // healthy drained answer (seed-only is the correct post-drain provenance for a seeded mirror with
  // no live output yet), so it could only ever have passed inside the race window it measured. If
  // this assert.throws ever stops throwing, the retired verdict has been re-introduced somewhere.
  assert.throws(
    () => assert.notEqual(drained.seedProvenance, 'seed-only', 'the read must answer before the seed write is applied'),
    (error) => error.name === 'AssertionError',
    'the retired not-seed-only oracle must reject the healthy drained state',
  );
});

test('fixture control: a driver that queues the read behind the held seed trips the probe, which still cleans up', async (t) => {
  await assert.rejects(
    runHeldSeedViewportProbe(t, { queueRead: true }),
    (error) => error.code === FIXTURE_READ_QUEUED_BEHIND_SEED,
  );
});

// ---------------------------------------------------------------------------
// (3) The ACTUAL startSession source, per host variant, against a held seed
// ---------------------------------------------------------------------------

const WORKER_FILES = {
  dedicated: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
  pooled: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
};

// The EXACT production text, sliced from the worker that ships it — never a hand-rewritten model.
function startSessionSourceFor(variant) {
  const file = WORKER_FILES[variant];
  const source = fs.readFileSync(file, 'utf8');
  const startSession = extractFunctionSource(source, 'startSession', { kind: 'function', sourcePath: file }).text;
  // The pooled host's startSession reads its session state through this factory; running the real one
  // keeps the probe on production code rather than a re-modelled state object.
  const prelude = variant === 'pooled'
    ? `${extractFunctionSource(source, 'createSessionState', { kind: 'function', sourcePath: file }).text}\n`
    : '';
  return { file, prelude, startSession };
}

// The mutation negative control: the seed feed made AWAITED — the exact shape of the live bug.
// Applied to the sliced TEXT in memory only; the worker on disk is never modified, and no flag,
// preload or runtime hook is involved.
function awaitSeedMutation(startSessionText, file) {
  const anchor = "Promise.resolve(headless.handleMessage({ type: 'feed'";
  const parts = startSessionText.split(anchor);
  if (parts.length !== 2) throw new Error(`expected exactly one seed-feed site in ${file}, found ${parts.length - 1}`);
  return `${parts[0]}await ${anchor}${parts[1]}`;
}

function compileStartSession({ variant, awaitSeed = false, bindings }) {
  const { file, prelude, startSession } = startSessionSourceFor(variant);
  const text = awaitSeed ? awaitSeedMutation(startSession, file) : startSession;
  // A strict vm with explicit free bindings only: the real `process` is never exposed, so a sliced
  // body cannot reach this test's process, and no worker module is ever loaded (its bootstrap, its
  // network guard and its real PTY would all run).
  const context = vm.createContext(
    { console: { log() {}, warn() {}, error() {} }, ...bindings },
    { name: `startSession:${variant}`, codeGeneration: { strings: false, wasm: false } },
  );
  vm.runInContext(`'use strict';\n${prelude}${text}\nglobalThis.startSession = startSession;`, context, { filename: file });
  return context.startSession;
}

// The probe binds the workers' module-level state explicitly (the `bindings` object in
// runStartSessionSourceProbe), so a worker that gains a new module-level `let`/`const` the slice reads
// (`preStartGrid` is the precedent) resolves to a free identifier the strict vm rejects with a
// bare `ReferenceError: <name> is not defined` — reported against the worker, as if the worker were
// broken. Re-report it as the fixture contract it is, naming the missing binding. Only a miss whose
// stack is inside the sliced worker is this probe's contract; a ReferenceError raised by a fixture
// callback keeps its own message.
function bindingFaultFor(error, variant) {
  // `error.name`, not `instanceof`: the ReferenceError is constructed inside the vm context, whose
  // built-ins are a different realm, so it is not an instance of this file's ReferenceError.
  if (!error || error.name !== 'ReferenceError') return error;
  const name = /([A-Za-z_$][\w$]*) is not defined/.exec(error.message)?.[1];
  if (!name || !String(error.stack || '').includes(WORKER_FILES[variant])) return error;
  return fixtureFault(
    FIXTURE_SLICE_BINDING_MISSING,
    `${variant}: the sliced startSession read \`${name}\`, which this probe does not bind — a worker `
    + 'module-level addition must be added to the `bindings` object in runStartSessionSourceProbe',
  );
}

async function runStartSessionSourceProbe(t, { variant, awaitSeed = false } = {}) {
  const sessionId = nextSessionId(`start-session-${variant}`);
  const messages = [];
  const bound = svc.bindHeadlessTerminalService({ postMessage: (message) => messages.push(message) });
  const admitted = [];
  const observed = { spawns: [], sent: [], errors: [], attached: [], tripwires: [], cleanups: [], finishes: [], launchWaits: [], launchLines: [] };
  const feed = { requested: false, promise: null, settled: false };
  const sessions = new Map();
  let hold = null;
  let writeEntered = false;
  let released = false;
  const entry = deferred();

  const releaseAndJoin = async () => {
    if (!released) {
      released = true;
      // Reset the fake clock BEFORE the real write runs, so the production 5000 ms write watchdog the
      // held write armed is dropped rather than fired (the sanctioned fixture shape).
      t.mock.timers.reset();
      if (hold?.hasEntered()) hold.release();
    }
    return Promise.allSettled(admitted);
  };

  const pty = {
    spawn(cmd, args, options) {
      observed.spawns.push({ cmd, args, options });
      // Deliberately not a child process and deliberately without a real fd: nothing here may be
      // spawned, written or signalled. write/kill throw, so a sliced body that reached for them fails
      // loudly instead of quietly acting on this test process.
      return {
        pid: 0,
        env: options.env,
        cwd: options.cwd,
        onData: () => {},
        onExit: () => {},
        write: () => { throw new Error('the fixture PTY must never be written through'); },
        kill: () => { throw new Error('the fixture PTY must never be signalled'); },
      };
    },
  };
  const fakeProcess = {
    env: {},
    cwd: () => '/tmp/ctm-fixture-cwd',
    kill: () => { throw new Error('the sliced startSession must never signal a process'); },
    exit: () => { throw new Error('the sliced startSession must never exit a process'); },
  };
  const headless = {
    hasTerminal: (id) => bound.hasTerminal(id),
    handleMessage: (message) => {
      const type = message && message.type;
      if (type === 'create') {
        return Promise.resolve(bound.handleMessage(message)).then(() => {
          // The real mirror entry exists now: fake the clock and hold its first write BEFORE the
          // sliced body resumes, so the seed can neither be applied before the spawn nor complete
          // while the probe is looking.
          t.mock.timers.enable({ apis: ['setTimeout'] });
          hold = holdFirstMirrorWrite(svc.getOrCreate(message.sessionId));
          hold.entered.then(() => { writeEntered = true; entry.resolve(hold); }, (error) => entry.reject(error));
        });
      }
      if (type === 'feed') {
        feed.requested = true;
        feed.promise = Promise.resolve(bound.handleMessage(message));
        admitted.push(feed.promise);
        feed.promise.then(() => {
          feed.settled = true;
          // A feed that completes without the held write ever being entered means the hold did not
          // take: the probe would otherwise wait forever on a fact that cannot happen.
          if (!writeEntered) entry.reject(fixtureFault(FIXTURE_SEED_BLOCKED_SPAWN, 'the seed feed completed without ever entering the held write'));
        }, (error) => entry.reject(error));
        return feed.promise;
      }
      return Promise.resolve(bound.handleMessage(message));
    },
  };

  const bindings = {
    pty,
    process: fakeProcess,
    headless,
    send: (message) => observed.sent.push(message),
    // The pooled createSessionState builds its pre-attach input queue from this real factory.
    createPreAttachInputQueue,
    // The dedicated host's module-level state that its startSession writes and its spawn catch reads.
    startBegun: false,
    preAttachInput: createPreAttachInputQueue({ sendFailedAck: (ack) => observed.sent.push(ack) }),
    // Both workers call hostError differently (dedicated: (message, details); pooled:
    // (sessionId, message, details)) — record every argument shape rather than guess one.
    hostError: (...args) => observed.errors.push(args),
    attachSessionProcess: (...args) => observed.attached.push(args),
    armSessionLoginTripwire: (options) => observed.tripwires.push(options),
    finishHostProcess: (options) => observed.finishes.push(options),
    // lib/agent-cli-update-wait.js#waitForLaunchCommand: the pre-spawn wait both workers added for the
    // agent-CLI auto-update window. The real one polls the filesystem for up to
    // 90 s, so the probe binds a recorder instead — the fixture cmd is a recorded call, never executed,
    // and nothing here may touch the disk. Recorded so the probe proves the wait ran exactly once and
    // resolved {ok:true} before pty.spawn; a source that stopped calling it would be visible here.
    waitForLaunchCommand: (cmd, env) => { observed.launchWaits.push({ cmd, env }); return Promise.resolve({ ok: true }); },
    modelProcessGenerationFromEnv,
    modelProcessGenerationMetadata,
    modelStorageRootsFromEnv,
    modelStorageRootsMetadata,
    modelExecutionRecipeFromEnv,
    modelExecutionRecipeMetadata,
    launchEnvironmentMetadata,
    windowsPtyMetadata,
    // The REAL spawn helper, with its one line captured instead of printed, so the sliced body gets
    // the same argument node-pty would and the launch line stays out of the runner's output.
    ptyLaunchArgs: (message, options) => ptyLaunchArgs(message, { ...options, log: (line) => observed.launchLines.push(line) }),
    isWorkerDisplaySession,
    workerAgentOf,
    ptyProcess: null,
    sessionId: '',
    sessionCmd: '',
    sessionCols: 0,
    sessionRows: 0,
    // Module-level state both hosts gained — a `resize` committed for a session that has not
    // started yet (workers/session-host-process.js:51, workers/session-host-pool-process.js:42). This
    // probe delivers no such frame, so the committed grid is null, exactly as the worker's module top
    // initializes it; the binding must still exist or the strict vm reports the slice's read as a bare
    // `ReferenceError: preStartGrid is not defined`.
    preStartGrid: null,
    sessionMeta: {},
    workerDisplayContext: null,
    suppressPtyHeadlessUntilInput: false,
    loginBlocked: null,
    ...(variant === 'pooled' ? {
      sessions,
      createHostedMirrorFeedCoalescer,
      cleanupSession: (id, reason) => { observed.cleanups.push([id, reason]); return Promise.resolve(); },
    } : {}),
  };

  try {
    const startSession = compileStartSession({ variant, awaitSeed, bindings });
    const message = {
      sessionId,
      cmd: 'ctm-fixture-agent', // a name in a recorded call, never executed: pty.spawn is a recorder
      args: [],
      cwd: '/tmp/ctm-fixture-cwd',
      env: {},
      cols: 80,
      rows: 24,
      name: 'xterm-256color',
      initialHeadlessData: heldSeedPayload(),
    };
    const start = Promise.resolve().then(() => startSession(message)).catch((error) => { throw bindingFaultFor(error, variant); });
    admitted.push(start);
    // Early rejection handler: a source failure must fail the probe fast, never leave it waiting on a
    // held write that a failed run will never reach. An unexpected failure is reported as ITSELF (the
    // sliced body's own catch calls hostError and then resolves, so a resolve is not proof of health).
    start.then(() => {
      const recorded = observed.errors[0] || messages.find((message) => message.type === 'worker-error');
      if (recorded) {
        hold?.failEntered(new Error(`the sliced startSession reported a failure: ${JSON.stringify(recorded)}`));
        entry.reject(new Error(`the sliced startSession reported a failure: ${JSON.stringify(recorded)}`));
        return;
      }
      if (!feed.requested) entry.reject(fixtureFault(FIXTURE_SEED_BLOCKED_SPAWN, 'the sliced startSession completed without ever requesting a seed feed'));
    }, (error) => { hold?.failEntered(error); entry.reject(error); });

    await entry.promise;
    const atEntry = {
      spawnCalls: observed.spawns.length,
      startedMessages: observed.sent.filter((sent) => sent.type === 'started').length,
      feedRequested: feed.requested,
      feedSettled: feed.settled,
    };
    // The causal fact: the seed write is still outstanding, and the spawn plus its 'started' frame
    // already happened. A source that waited for the seed cannot be here with feedSettled false.
    if (atEntry.spawnCalls !== 1 || atEntry.startedMessages !== 1 || !atEntry.feedRequested || atEntry.feedSettled) {
      throw fixtureFault(FIXTURE_SEED_BLOCKED_SPAWN, `the seed write was entered while the spawn had not happened yet (${JSON.stringify(atEntry)})`);
    }

    await releaseAndJoin();
    const drainedRequestId = `vp-${sessionId}-drained`;
    const drainedDispatch = bound.handleMessage({ type: 'getViewportText', sessionId, requestId: drainedRequestId, queueWaitTimeoutMs: 0 });
    admitted.push(drainedDispatch);
    await drainedDispatch;
    const drained = viewportReplyFor(messages, drainedRequestId);
    if (!drained) throw fixtureFault(FIXTURE_SEED_BLOCKED_SPAWN, 'the drained read produced no correlated reply');
    return { atEntry, drained, observed, sessionId };
  } finally {
    await releaseAndJoin();
    sessions.clear();
    await bound.handleMessage({ type: 'destroy', sessionId });
    await bound.close();
  }
}

for (const variant of ['dedicated', 'pooled']) {
  test(`${variant} startSession: the seed feed is dispatched without being awaited, so the spawn never waits for it`, async (t) => {
    const result = await runStartSessionSourceProbe(t, { variant });
    assert.equal(result.atEntry.spawnCalls, 1, 'the real spawn ran exactly once');
    assert.equal(result.atEntry.startedMessages, 1, "the real 'started' frame was sent while the seed was still held");
    assert.equal(result.observed.errors.length, 0, 'no host error was reported on the happy path');
    assert.equal(result.observed.launchWaits.length, 1, 'the pre-spawn launch-command wait ran exactly once');
    // Through the real sliced body: the spawn site logs ONE line naming the resolved binary, the
    // cwd and the argument vector node-pty is handed (the win32 spelling is `cmdline`), which is what a
    // launch that never reached a prompt is read back from.
    assert.equal(result.observed.launchLines.length, 1, 'the spawn site logged exactly one launch line');
    assert.match(result.observed.launchLines[0],
      /^\[pty-launch\] bin=ctm-fixture-agent cwd=\/tmp\/ctm-fixture-cwd (?:args|cmdline)=/,
      'the launch line names the resolved binary, the cwd and the argument vector');
    assert.equal(result.observed.attached.length, 1, 'the post-spawn wiring ran exactly once');
    assert.equal(result.observed.tripwires.length, 1, 'the login tripwire was armed on the recorded PTY');
    // The seed the production source dispatched really landed: the real mirror holds it and no live
    // byte has arrived, i.e. the seed was applied by the real parser after the spawn.
    assert.equal(result.drained.writesPending, false, 'once the write drains, nothing is pending');
    assert.equal(result.drained.seedProvenance, 'seed-only', 'the seed reached the mirror and no live byte did');
  });

  test(`fixture control: awaiting that same seed feed in the sliced source trips the spawn check (${variant})`, async (t) => {
    await assert.rejects(
      runStartSessionSourceProbe(t, { variant, awaitSeed: true }),
      (error) => error.code === FIXTURE_SEED_BLOCKED_SPAWN,
    );
  });
}
