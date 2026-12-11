'use strict';

// No read/import isolate may spawn with an implicit/empty
// resourceLimits — an empty {} means Node's uncapped ~4GB old-gen default, which is one of the
// two isolates known to breach under conversation-import
// rebuild pressure.
// These tests construct the clients directly and inspect the resourceLimits object (or
// the env JSON they emit) WITHOUT spawning any worker/child process or touching a DB.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');

const { BulkReadServiceClient, _resolveBulkResourceLimitsForTests } = require('../lib/bulk-read-service-client');
const { CtmReadPoolClient } = require('../lib/read-pool-client');
const { _purgeWorkerResourceLimitsForTests } = require('../lib/prompt-purge-transcript-client');

function isFiniteCap(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0;
}

test('BulkReadServiceClient: default construction never produces an empty resourceLimits', () => {
  const client = new BulkReadServiceClient();
  assert.ok(client.resourceLimits && typeof client.resourceLimits === 'object');
  assert.ok(isFiniteCap(client.resourceLimits.maxOldGenerationSizeMb), 'maxOldGenerationSizeMb must be finite and > 0');
  assert.ok(isFiniteCap(client.resourceLimits.maxYoungGenerationSizeMb), 'maxYoungGenerationSizeMb must be finite and > 0');
  assert.equal(client.resourceLimits.maxOldGenerationSizeMb, 192);
  assert.equal(client.resourceLimits.maxYoungGenerationSizeMb, 48);
});

test('BulkReadServiceClient: an explicitly empty resourceLimits object is still capped, not passed through empty', () => {
  const client = new BulkReadServiceClient({ resourceLimits: {} });
  assert.ok(isFiniteCap(client.resourceLimits.maxOldGenerationSizeMb));
  assert.ok(isFiniteCap(client.resourceLimits.maxYoungGenerationSizeMb));
});

test('BulkReadServiceClient: honors CTM_BULK_READ_OLD_MB / CTM_BULK_READ_YOUNG_MB env overrides', () => {
  const previousOld = process.env.CTM_BULK_READ_OLD_MB;
  const previousYoung = process.env.CTM_BULK_READ_YOUNG_MB;
  try {
    process.env.CTM_BULK_READ_OLD_MB = '256';
    process.env.CTM_BULK_READ_YOUNG_MB = '64';
    const client = new BulkReadServiceClient();
    assert.equal(client.resourceLimits.maxOldGenerationSizeMb, 256);
    assert.equal(client.resourceLimits.maxYoungGenerationSizeMb, 64);
  } finally {
    if (previousOld === undefined) delete process.env.CTM_BULK_READ_OLD_MB; else process.env.CTM_BULK_READ_OLD_MB = previousOld;
    if (previousYoung === undefined) delete process.env.CTM_BULK_READ_YOUNG_MB; else process.env.CTM_BULK_READ_YOUNG_MB = previousYoung;
  }
});

test('BulkReadServiceClient: honors options.maxOldGenerationSizeMb override', () => {
  const client = new BulkReadServiceClient({ maxOldGenerationSizeMb: 96 });
  assert.equal(client.resourceLimits.maxOldGenerationSizeMb, 96);
});

test('BulkReadServiceClient: a caller-supplied real cap (e.g. from CtmReadPoolClient) passes through unchanged', () => {
  const providedLimits = { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 48, stackSizeMb: 4 };
  const client = new BulkReadServiceClient({ resourceLimits: providedLimits });
  assert.equal(client.resourceLimits, providedLimits);
});

test('BulkReadServiceClient: JSON.stringify(resourceLimits) sent to the child process is never empty', () => {
  const client = new BulkReadServiceClient();
  const emitted = JSON.parse(JSON.stringify(client.resourceLimits));
  assert.ok(isFiniteCap(emitted.maxOldGenerationSizeMb));
});

test('_resolveBulkResourceLimitsForTests: helper matches the constructor default behavior', () => {
  const limits = _resolveBulkResourceLimitsForTests({});
  assert.ok(isFiniteCap(limits.maxOldGenerationSizeMb));
  assert.ok(isFiniteCap(limits.maxYoungGenerationSizeMb));
});

test('CtmReadPoolClient: worker resourceLimits are always finite-capped (real read-pool path)', () => {
  // Construction spawns no worker_threads until .start()/.request() is called — inspecting
  // .resourceLimits on the client is safe and DB-free.
  const client = new CtmReadPoolClient({ size: 3, bulkProcessEnabled: false });
  assert.ok(isFiniteCap(client.resourceLimits.maxOldGenerationSizeMb));
  assert.ok(isFiniteCap(client.resourceLimits.maxYoungGenerationSizeMb));
  assert.equal(client.resourceLimits.maxOldGenerationSizeMb, 768);
  assert.equal(client.resourceLimits.maxYoungGenerationSizeMb, 48);
});

test('CtmReadPoolClient: honors CTM_READ_WORKER_OLD_MB / CTM_READ_WORKER_YOUNG_MB env overrides', () => {
  const previousOld = process.env.CTM_READ_WORKER_OLD_MB;
  const previousYoung = process.env.CTM_READ_WORKER_YOUNG_MB;
  try {
    process.env.CTM_READ_WORKER_OLD_MB = '128';
    process.env.CTM_READ_WORKER_YOUNG_MB = '32';
    const client = new CtmReadPoolClient({ size: 3, bulkProcessEnabled: false });
    assert.equal(client.resourceLimits.maxOldGenerationSizeMb, 128);
    assert.equal(client.resourceLimits.maxYoungGenerationSizeMb, 32);
  } finally {
    if (previousOld === undefined) delete process.env.CTM_READ_WORKER_OLD_MB; else process.env.CTM_READ_WORKER_OLD_MB = previousOld;
    if (previousYoung === undefined) delete process.env.CTM_READ_WORKER_YOUNG_MB; else process.env.CTM_READ_WORKER_YOUNG_MB = previousYoung;
  }
});

test('CtmReadPoolClient: the bulk-read service client it constructs inherits the SAME capped resourceLimits (not an empty default)', () => {
  const previous = process.env.CTM_BULK_READ_PROCESS;
  try {
    delete process.env.CTM_BULK_READ_PROCESS; // ensure the '!== 0' default-enabled branch is exercised
    const client = new CtmReadPoolClient({ size: 3, bulkProcessEnabled: true });
    assert.ok(client._bulkService, 'bulk service client should be constructed when bulkProcessEnabled');
    assert.equal(client._bulkService.resourceLimits, client.resourceLimits);
    assert.ok(isFiniteCap(client._bulkService.resourceLimits.maxOldGenerationSizeMb));
  } finally {
    if (previous === undefined) delete process.env.CTM_BULK_READ_PROCESS; else process.env.CTM_BULK_READ_PROCESS = previous;
  }
});

test('prompt-purge-transcript-client: default resourceLimits are finite-capped, never uncapped', () => {
  const limits = _purgeWorkerResourceLimitsForTests();
  assert.ok(limits && typeof limits === 'object');
  assert.ok(isFiniteCap(limits.maxOldGenerationSizeMb));
  assert.equal(limits.maxOldGenerationSizeMb, 128);
});

test('prompt-purge-transcript-client: honors CTM_PURGE_WORKER_OLD_MB env override', () => {
  const previous = process.env.CTM_PURGE_WORKER_OLD_MB;
  try {
    process.env.CTM_PURGE_WORKER_OLD_MB = '64';
    const limits = _purgeWorkerResourceLimitsForTests();
    assert.equal(limits.maxOldGenerationSizeMb, 64);
  } finally {
    if (previous === undefined) delete process.env.CTM_PURGE_WORKER_OLD_MB; else process.env.CTM_PURGE_WORKER_OLD_MB = previous;
  }
});

test('prompt-purge-transcript-client: honors options.maxOldGenerationSizeMb override', () => {
  const limits = _purgeWorkerResourceLimitsForTests({ maxOldGenerationSizeMb: 48 });
  assert.equal(limits.maxOldGenerationSizeMb, 48);
});

// Every read-pool worker reports its REAL V8 heap_size_limit in the ready
// message, and the parent logs exactly one line per spawn. This test spawns a real (tiny) pool so
// the committed-vs-effective cap gap is proven from the worker itself, not from configuration.
test('CtmReadPoolClient: logs one spawn line per worker naming the real heap_size_limit', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const lines = [];
  const logger = {
    info: (line) => lines.push(String(line)),
    log: (line) => lines.push(String(line)),
    warn: () => {},
    error: () => {},
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-spawn-'));
  const client = new CtmReadPoolClient({ size: 2, bulkProcessEnabled: false, logger, breadcrumbDir: dir });
  try {
    await client.start();
    const spawnLines = lines.filter((line) => line.includes('spawned heap_size_limit_mb='));
    assert.equal(spawnLines.length, 2, `expected one spawn line per worker, got: ${JSON.stringify(lines)}`);
    const indices = [];
    for (const line of spawnLines) {
      const match = /^\[read-pool\] worker#(\d+) spawned heap_size_limit_mb=([\d.]+) old=768 young=48 kind=thread$/.exec(line);
      assert.ok(match, `unexpected spawn line shape: ${line}`);
      indices.push(Number(match[1]));
      // The worker's own v8.getHeapStatistics().heap_size_limit -- the resourceLimits cap is
      // 768 old + 48 young, so a real number well above the cap (never 'unknown') is expected.
      assert.ok(Number(match[2]) > 768, `heap_size_limit_mb must be the real worker value: ${line}`);
    }
    assert.deepEqual(indices.sort((a, b) => a - b), [0, 1], `expected worker#0 and worker#1, got: ${JSON.stringify(indices)}`);
  } finally {
    await client.close().catch(() => { /* expected: teardown is best-effort in a test */ });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A client built with NO breadcrumbDir writes NOTHING -- not even into a CTM_DATA_DIR the test
// process is pointed at. lib/read-pool-breadcrumb.js resolveBreadcrumbDir only names a directory when
// one is given, so only the server (server/parts/06-run-ctm.js, which passes breadcrumbDir
// explicitly) can ever write a breadcrumb. Point CTM_DATA_DIR at a private temp dir for this whole
// file so the assertion is "no read-pool-breadcrumbs entry appeared HERE" -- absence proven, never
// inferred from the user's real data dir being empty.
let breadcrumbDataDir = '';
let previousDataDir;
before(() => {
  breadcrumbDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-nodir-'));
  previousDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = breadcrumbDataDir;
});
after(() => {
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = previousDataDir;
  fs.rmSync(breadcrumbDataDir, { recursive: true, force: true });
});

test('CtmReadPoolClient: no breadcrumbDir => every worker spawns with an empty breadcrumbPath and writes nothing under CTM_DATA_DIR', async () => {
  const client = new CtmReadPoolClient({
    size: 2,
    bulkProcessEnabled: false,
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });
  try {
    await client.start();
    // The handle's own breadcrumb path is exactly what it hands the worker as workerData.breadcrumbPath
    // (lib/read-pool-worker-handle.js start()); every worker must have the empty path here.
    assert.deepEqual(
      client._workers.map((worker) => worker.breadcrumbPath),
      ['', ''],
      'a client with no breadcrumbDir must spawn workers with an empty breadcrumbPath',
    );
    // Run a real op: a worker that HAD a path would write its busy record before the op and its idle
    // record after -- so this is the exact window the regression used to fill.
    await client.request('ping', { ts: 1 });
    assert.equal(
      fs.existsSync(path.join(breadcrumbDataDir, 'read-pool-breadcrumbs')),
      false,
      'no read-pool-breadcrumbs entry may appear under the process data dir when no breadcrumbDir is given',
    );
  } finally {
    await client.close().catch(() => { /* expected: teardown is best-effort in a test */ });
  }
});

// Registry pin. The natural home is an existing registry-pinning file -- either
// tests-integration/read-pool-registry.test.js ("every worker operation has a latency-class
// declaration") or tests/read-pool-registry-bound.test.js; neither is owned by this pack, so per the
// brief's fallback the pin lives here. The four ops measured at >= +300 MB heap/call must run
// behind the process boundary.
test('registry pin: the four measured heavy ops declare isolation:process', () => {
  const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
  for (const op of ['getAllSessionsData', 'buildRecentCatalogVariants', 'computeSessionTokenUsage', 'sessionIntegrityDetect']) {
    assert.equal(READ_POOL_OPS[op]?.isolation, 'process', `${op} must declare isolation:'process'`);
  }
});

// rule: any op whose declared maxOutputBytes exceeds the 32 MiB floor must be isolated. Two
// ops already exceeded the floor at the base commit (buildSessionExportResponse and
// getSessionMessageFullContent -- 64 MiB each), and neither is in the four-op list;
// isolating them would change routing for a user-visible interactive read and a live export, so they
// are recorded here as NAMED exemptions. A NEW over-floor op, or any change to this set, fails the pin.
test('registry pin: every op over the 32 MiB output floor is process-isolated (bar the two recorded ops)', () => {
  const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
  const FLOOR = 32 * 1024 * 1024;
  const EXEMPT = ['buildSessionExportResponse', 'getSessionMessageFullContent'];
  const overFloor = Object.entries(READ_POOL_OPS)
    .filter(([, spec]) => (Number(spec.maxOutputBytes) || 0) > FLOOR);
  for (const [op, spec] of overFloor) {
    if (EXEMPT.includes(op)) continue;
    assert.equal(spec.isolation, 'process',
      `${op} declares maxOutputBytes ${spec.maxOutputBytes} > 32 MiB and must be process-isolated`);
  }
  const unisolated = overFloor.filter(([, spec]) => spec.isolation !== 'process').map(([op]) => op).sort();
  assert.deepEqual(unisolated, [...EXEMPT].sort(),
    'the over-floor ops that are NOT isolated must be exactly the recorded exemptions');
});

// The kill switch CTM_READPOOL_PROCESS_ISOLATION=0 must restore today's thread route for
// every isolation:'process' op -- shouldIsolate() is the single routing decision the pool consults.
test('CTM_READPOOL_PROCESS_ISOLATION=0 restores the thread route for isolation:process ops', () => {
  const { shouldIsolate, isolationEnabled } = require('../lib/read-pool-isolation');
  const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
  const spec = READ_POOL_OPS.computeSessionTokenUsage;
  const client = { _bulkService: { getStatus: () => ({ circuit: 'idle' }), request: async () => ({}) } };
  const previous = process.env.CTM_READPOOL_PROCESS_ISOLATION;
  try {
    delete process.env.CTM_READPOOL_PROCESS_ISOLATION;
    assert.equal(isolationEnabled(), true, 'the flag defaults ON in source (!== \'0\')');
    assert.equal(shouldIsolate(spec, client), true, 'a declared op with a healthy bulk service is isolated by default');
    process.env.CTM_READPOOL_PROCESS_ISOLATION = '0';
    assert.equal(isolationEnabled(), false, "flag '0' disables isolation");
    assert.equal(shouldIsolate(spec, client), false, "flag '0' must restore today's thread route");
    // A non-isolated op is never routed to the child, flag or not.
    assert.equal(shouldIsolate(READ_POOL_OPS.ping, client), false, 'an op with no isolation field stays on the thread route');
  } finally {
    if (previous === undefined) delete process.env.CTM_READPOOL_PROCESS_ISOLATION;
    else process.env.CTM_READPOOL_PROCESS_ISOLATION = previous;
  }
});

// A fatal abort of the bulk child feeds the pool's existing memory-death counter; two
// deaths on the same op signature put that signature into the 5-minute quarantine fast-fail. Unit-level
// with a fake bulk service that dies exactly like a SIGABRT'd child on every isolated op.
test('two isolated child deaths on one op signature put it in quarantine fast-fail', async () => {
  const previous = process.env.CTM_READPOOL_PROCESS_ISOLATION;
  delete process.env.CTM_READPOOL_PROCESS_ISOLATION;
  const { createReadPoolClient } = require('../lib/read-pool-client');
  const { isolateAbortedError } = require('../lib/read-pool-isolation');
  const pool = createReadPoolClient({ size: 1, bulkProcessEnabled: true, requestTimeoutMs: 0 });
  let dispatches = 0;
  pool._bulkService = {
    getStatus: () => ({ circuit: 'idle' }),
    request: async (op) => { dispatches += 1; throw isolateAbortedError({ op, exitCode: null, signal: 'SIGABRT' }); },
    close: async () => {},
  };
  try {
    await assert.rejects(
      pool.request('computeSessionTokenUsage', { marker: 'sig' }),
      (error) => error.code === 'CTM_READ_POOL_ISOLATE_ABORTED',
    );
    await assert.rejects(
      pool.request('computeSessionTokenUsage', { marker: 'sig' }),
      (error) => error.code === 'CTM_READ_POOL_ISOLATE_ABORTED',
    );
    assert.equal(dispatches, 2, 'both isolated attempts must have reached the bulk child');
    await assert.rejects(
      pool.request('computeSessionTokenUsage', { marker: 'sig' }),
      (error) => error.code === 'CTM_READ_POOL_OP_QUARANTINED',
    );
    assert.equal(dispatches, 2, 'a quarantined signature must be refused before any further dispatch');
  } finally {
    if (previous === undefined) delete process.env.CTM_READPOOL_PROCESS_ISOLATION;
    else process.env.CTM_READPOOL_PROCESS_ISOLATION = previous;
    await pool.close().catch(() => { /* expected: teardown is best-effort in a test */ });
  }
});

// An isolation:'process' op is dispatched to the bulk child BEFORE class-slot
// admission, so batch load-shedding (_pauseBatch) can never pause it. A batch-class op would normally
// be refused with 'admission is paused' while the batch lane is paused; this op still reaches the child.
test('a paused batch lane does not pause an isolation:process op', async () => {
  const previous = process.env.CTM_READPOOL_PROCESS_ISOLATION;
  delete process.env.CTM_READPOOL_PROCESS_ISOLATION;
  const { createReadPoolClient } = require('../lib/read-pool-client');
  const pool = createReadPoolClient({ size: 1, bulkProcessEnabled: true, requestTimeoutMs: 0 });
  let dispatched = 0;
  pool._bulkService = {
    getStatus: () => ({ circuit: 'idle' }),
    request: async () => { dispatched += 1; return { ok: true }; },
    close: async () => {},
  };
  try {
    // buildRecentCatalogVariants is class 'batch' AND isolation:'process' -- the exact op a paused
    // batch lane would refuse if isolation did not bypass class admission.
    pool.setHostPressure({ hostPressure: 0.95, shedding: true, pauseBatch: true });
    assert.equal(pool.getStatus().pauseBatch, true, 'the batch lane must actually be paused for this test to mean anything');
    const result = await pool.request('buildRecentCatalogVariants', { dbPath: '/nonexistent' });
    assert.deepEqual(result, { ok: true }, 'the isolated op must still dispatch while the batch lane is paused');
    assert.equal(dispatched, 1, 'the isolated op must have reached the bulk child exactly once');
  } finally {
    if (previous === undefined) delete process.env.CTM_READPOOL_PROCESS_ISOLATION;
    else process.env.CTM_READPOOL_PROCESS_ISOLATION = previous;
    await pool.close().catch(() => { /* expected: teardown is best-effort in a test */ });
  }
});

// Regression fix: the bulk queue byte budget counts INPUT bytes only. A process-isolated op's
// declared OUTPUT bound is enforced in the child (streaming framer + reply check), never reserved
// against the queue budget -- otherwise ONE in-flight 64 MiB-declared op would refuse every other
// concurrent op with QUEUE_BYTES_FULL. This stubs the transport (_request) so the real request()
// admission path is exercised with no fork/child.
test('fix: concurrent isolated ops are admitted on input bytes, not declared output bytes', async () => {
  const { BulkReadServiceClient } = require('../lib/bulk-read-service-client');
  const client = new BulkReadServiceClient();
  assert.equal(client.maxQueueBytes, 64 * 1024 * 1024, 'the default byte budget stays the 64 MiB floor');
  const gate = [];
  const realRequest = client._request;
  client._request = (op, payload, options) => new Promise((resolve, reject) => gate.push({ op, options, resolve, reject }));
  try {
    const sixtyFourMiB = 64 * 1024 * 1024;
    const p1 = client.request('getAllSessionsData', {}, { inputBytes: 0, maxOutputBytes: sixtyFourMiB, isolation: 'process' });
    const p2 = client.request('getAllSessionsData', {}, { inputBytes: 0, maxOutputBytes: sixtyFourMiB, isolation: 'process' });
    const p3 = client.request('buildRecentCatalogVariants', {}, { inputBytes: 4096 });
    await Promise.resolve();
    assert.equal(gate.length, 3,
      `all three requests must reach the transport, none refused with QUEUE_BYTES_FULL (saw ${gate.length})`);
    assert.equal(client._status.queueByteRejects, 0, 'no request may be refused on the byte budget');
    for (const entry of gate) entry.resolve({ ok: true });
    assert.deepEqual(await Promise.all([p1, p2, p3]), [{ ok: true }, { ok: true }, { ok: true }]);
  } finally {
    client._request = realRequest;
  }
});

// A bulk service that could not terminate its prior process is quarantined
// (open circuit) and must not be selected -- the op runs on the ordinary THREAD route instead, and
// the pool reports the fallback once. Complements the flag-switch test with the circuit-open case.
test('a quarantined bulk service makes shouldIsolate false and the op runs on the thread route', async () => {
  const { createReadPoolClient } = require('../lib/read-pool-client');
  const { shouldIsolate } = require('../lib/read-pool-isolation');
  const { getReadPoolOp } = require('../lib/read-pool-op-registry');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-quarantine-'));
  const workerPath = path.join(dir, 'thread-worker.js');
  // A worker that answers on the THREAD route (and the graceful close, so teardown is instant).
  fs.writeFileSync(workerPath, `
    'use strict';
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', (msg) => {
      if (!msg) return;
      if (msg.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); return; }
      if (msg.type !== 'request') return;
      parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { route: 'thread', ts: msg.payload.ts } });
    });
  `);
  const warnings = [];
  const pool = createReadPoolClient({
    size: 1,
    bulkProcessEnabled: true,
    workerPath,
    requestTimeoutMs: 5000,
    logger: { info() {}, log() {}, warn: (line) => warnings.push(String(line)), error() {} },
  });
  let bulkRequests = 0;
  // The client-side object a real BulkReadServiceClient exposes: isQuarantined() true means the
  // circuit is open. request() must never be reached on this stub.
  pool._bulkService = {
    isQuarantined: () => true,
    request: async () => { bulkRequests += 1; return { route: 'bulk' }; },
    close: async () => {},
  };
  try {
    const declaration = getReadPoolOp('getAllSessionsData');
    assert.equal(declaration?.isolation, 'process', 'this test needs a declared isolation:process op');
    assert.equal(shouldIsolate(declaration, pool), false, 'a quarantined bulk service must not be selected');

    const result = await pool.request('getAllSessionsData', { ts: 5 });
    assert.deepEqual(result, { route: 'thread', ts: 5 }, 'the op must have been served by the thread worker');
    assert.equal(bulkRequests, 0, 'the quarantined bulk child must not receive the op');
    assert.ok(
      warnings.some((line) => line.includes('process isolation unavailable for op=getAllSessionsData')),
      `expected the fallback REPORT line, got: ${JSON.stringify(warnings)}`,
    );
  } finally {
    await pool.close().catch(() => { /* expected: teardown is best-effort in a test */ });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// A peer request's OWN timeout recycles the shared bulk child and used
// to reject every co-tenant with the same typed abort a fatal crash produces. These tests drive the
// REAL CtmReadPoolClient + the REAL BulkReadServiceClient over a fake EventEmitter child (the exact
// seam tests-integration/bulk-read-service.test.js already uses), so the classification and the
// one-shot retry in lib/read-pool-isolation.js run as they do in production -- no fork, no DB.
// ---------------------------------------------------------------------------------------------

// A bulk child that answers nothing until the test says so. `kill` is how terminate() recycles it;
// the queueMicrotask mirrors a real fork's asynchronous 'exit' event.
class SilentBulkChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.connected = true;
    this.requests = [];
    this.killed = null;
  }

  send(message) {
    if (message?.type === 'request') this.requests.push(message);
  }

  kill(signal) {
    this.killed = signal;
    this.connected = false;
    queueMicrotask(() => this.emit('exit', 0, null));
  }

  emitReady() { this.emit('message', { type: 'ready' }); }

  answer(requestId, result) { this.emit('message', { type: 'response', requestId, result }); }
}

// A pool whose bulk service is real but whose child is a controllable fake. Every refork appends a
// new SilentBulkChild, so a retry is observable as `children.length === 2`.
function isolatedPoolWithFakeChildren(children) {
  const { createReadPoolClient } = require('../lib/read-pool-client');
  let index = 0;
  return createReadPoolClient({
    size: 1,
    bulkProcessEnabled: true,
    requestTimeoutMs: 5000,
    logger: { info() {}, log() {}, warn() {}, error() {} },
    bulkServiceOptions: {
      idleMs: 60_000,
      forkFn: () => {
        const child = new SilentBulkChild(7000 + index);
        index += 1;
        children.push(child);
        return child;
      },
    },
  });
}

test('a peer timeout recycles the child and an in-flight isolated co-tenant resolves after one retry', async () => {
  const children = [];
  const pool = isolatedPoolWithFakeChildren(children);
  try {
    // Two isolation:'process' ops share one bulk child. The peer names a short per-request timeout;
    // the co-tenant names a generous one. Neither is answered until the test says so.
    const peer = pool.request('getAllSessionsData', { marker: 'peer' }, { timeoutMs: 80 });
    const tenant = pool.request('getAllSessionsData', { marker: 'co-tenant' }, { timeoutMs: 4000 });
    await sharedWaitFor(() => children.length === 1, { label: 'first bulk child forked' });
    children[0].emitReady();
    await sharedWaitFor(() => children[0].requests.length === 2, { label: 'both requests share the one child' });

    // The PEER's own timer fires, recycling the whole child (the collateral damage).
    await assert.rejects(peer, (error) => error.code === 'CTM_BULK_TIMEOUT');
    assert.equal(children[0].killed, 'SIGTERM', 'the timed-out request must recycle the child');
    assert.equal(
      children[0].requests.filter((request) => request.payload.marker === 'peer').length, 1,
      'the culprit request itself must not be retried',
    );

    // The co-tenant is NOT handed an isolate-abort error: it is retried once on a fresh child.
    await sharedWaitFor(() => children.length === 2, { label: 'bulk child re-forked for the co-tenant retry' });
    children[1].emitReady();
    await sharedWaitFor(() => children[1].requests.length === 1, { label: 'co-tenant retried on the new child' });
    assert.equal(children[1].requests[0].payload.marker, 'co-tenant', 'the retry must be the co-tenant, not a second peer');
    children[1].answer(children[1].requests[0].requestId, { pong: true, ts: 77, route: 'bulk' });

    assert.deepEqual(await tenant, { pong: true, ts: 77, route: 'bulk' }, 'the co-tenant must resolve after its one retry');
    assert.equal(pool._opMemoryDeaths.size, 0, 'a peer recycle must not feed the memory-death counter');
    assert.equal(pool._opQuarantined.size, 0, 'a peer recycle must not quarantine the op');
  } finally {
    await pool.close().catch(() => { /* expected: teardown is best-effort in a test */ });
  }
});

test('the request whose own timeout recycled the child rejects CTM_BULK_TIMEOUT and is not retried', async () => {
  const children = [];
  const pool = isolatedPoolWithFakeChildren(children);
  try {
    const culprit = pool.request('buildRecentCatalogVariants', { dbPath: '/nonexistent' }, { timeoutMs: 60 });
    await sharedWaitFor(() => children.length === 1, { label: 'bulk child forked' });
    children[0].emitReady();
    await sharedWaitFor(() => children[0].requests.length === 1, { label: 'culprit request dispatched' });

    await assert.rejects(
      culprit,
      (error) => error.code === 'CTM_BULK_TIMEOUT' && error.code !== 'CTM_BULK_PEER_RECYCLED',
    );
    assert.equal(children[0].killed, 'SIGTERM');
    assert.equal(children.length, 1, 'the culprit must not be re-dispatched on a new child');
    assert.equal(pool._opMemoryDeaths.size, 0, 'the culprit timeout is not a memory-limit death');
  } finally {
    await pool.close().catch(() => { /* expected: teardown is best-effort in a test */ });
  }
});

test('a real fatal abort still rejects the in-flight isolated op with CTM_READ_POOL_ISOLATE_ABORTED, never a peer recycle', async () => {
  const children = [];
  const pool = isolatedPoolWithFakeChildren(children);
  try {
    const victim = pool.request('getAllSessionsData', { marker: 'victim' }, { timeoutMs: 5000 });
    await sharedWaitFor(() => children.length === 1, { label: 'bulk child forked' });
    children[0].emitReady();
    await sharedWaitFor(() => children[0].requests.length === 1, { label: 'isolated op dispatched' });

    // A SPONTANEOUS crash: no terminate() call, so no recycle is recorded -- this is the fatal-abort
    // path already owned, which the classification must leave exactly as it was.
    children[0].connected = false;
    children[0].emit('exit', null, 'SIGABRT');

    await assert.rejects(
      victim,
      (error) => error.code === 'CTM_READ_POOL_ISOLATE_ABORTED'
        && error.code !== 'CTM_BULK_PEER_RECYCLED'
        && error.signal === 'SIGABRT',
    );
    assert.equal(children.length, 1, 'an isolate abort must never be retried');
    assert.equal(pool._opMemoryDeaths.get('getAllSessionsData'), 1, 'a fatal abort must feed the memory-death counter');
  } finally {
    await pool.close().catch(() => { /* expected: teardown is best-effort in a test */ });
  }
});
