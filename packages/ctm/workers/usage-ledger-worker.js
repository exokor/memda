'use strict';

// The ONE writer of <dataDir>/usage.db.
// A dedicated worker_threads entrypoint: it opens the store, owns the LIVE lane, and
// owns the BACKFILL job on the same thread -- two writers on one SQLite file is
// SQLITE_BUSY by construction, so both jobs share this thread.
//
// The loop is a self-rescheduling setTimeout chain (never setInterval): a round that
// overruns its period delays the next one instead of piling up. LIVE is drained before
// every backfill round; a round that still owes backfill work yields with
// setImmediate so incoming messages and the next LIVE tick are serviced between rounds.

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');

const { openUsageLedger } = require('../lib/usage-ledger/store');
const { createUsageIngestor, PARSER_VERSION } = require('../lib/usage-ledger/ingest');
const { createLiveLane, rootsKey } = require('../lib/usage-ledger/live');
const { createBackfill } = require('../lib/usage-ledger/backfill');
const { createLedgerPricer } = require('../lib/usage-ledger/pricing');

const LIVE_TICK_MS = 5000;
const LIVE_SET_DEBOUNCE_MS = 250;
// How long one round may spend stepping the backfill before it must yield.
const BACKFILL_ROUND_MS = 200;
// Rows one reprice step reads (and, keyset-ordered, advances past). Measured: priceAttempt
// costs ~0.033 ms/call, so 2,000 rows is ~70 ms of pricing per write transaction -- one step
// fits inside the 200 ms round budget instead of overrunning it.
const REPRICE_LIMIT = 2000;

const data = workerData || {};
const testHooks = data.testHooks === true;
// The test-only fatal-allocation gate. Armed ONLY by
// workerData.testOps (tests that spawn this module through lib/process-hosted-worker.js set it), so a
// production instance can never reach the fatal op below.
const testOps = data.testOps === true;
// Test hook only: a test that counts LIVE status frames sets a long period, so the scheduled
// chain never adds a frame while a loaded box runs the test slowly. Production is LIVE_TICK_MS.
const liveTickMs = testHooks && Number.isFinite(data.liveTickMs) && data.liveTickMs > 0 ? data.liveTickMs : LIVE_TICK_MS;

// The LIVE lane has no fs of its own (so bin/main-thread-lint.js stays clean): the
// directory sweep is injected here, in this dedicated worker entrypoint, which is
// auto-exempt from that lint. A missing directory is normal (no subagents yet), so
// it is swallowed and reported as an empty listing.
function listDir(dir) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
    }));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err; // REPORT: lane/backfill records unexpected filesystem errors
  }
}

// LIVE retains this directory cursor between bounded rounds; no full directory array.
listDir.iterate = function* iterateDirectory(dir) {
  let handle;
  try { handle = fs.opendirSync(dir); }
  catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return;
    throw err; // REPORT: live lane records directory failures
  }
  try {
    let entry;
    while ((entry = handle.readSync())) yield { name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() };
  } finally { handle.closeSync(); }
};

// The BACKFILL corpus walk resolves the Codex sessions root (a symlink in production)
// here, for the same lint reason; an absent root is normal (provider not installed).
function realpath(p) {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err; // REPORT: backfill records unexpected filesystem errors
  }
}

const store = openUsageLedger(data.dbPath);
const pricer = createLedgerPricer();
const ingestor = createUsageIngestor({ store, pricer });
const lane = createLiveLane({ ingestor, store, listDir, isShedding: () => shedding });
const corpusRoots = {
  claudeProjectsDir: data.claudeProjectsDir,
  codexSessionsDir: data.codexSessionsDir,
};
const backfill = createBackfill({
  store,
  ingestor,
  roots: corpusRoots,
  parserVersion: PARSER_VERSION,
  isShedding: () => shedding,
  isLiveClaimed: (p) => lane.currentFiles().has(p),
  listDir,
  realpath,
});

let timer = null;
let debounceTimer = null;
let backfillTimer = null;
let shuttingDown = false;
let shedding = false;
// When LIVE last ran; a backfill round only re-runs LIVE once the 5 s period elapsed.
let lastLiveTickAt = 0;
// The last root-set identity (`rootsKey`); the immediate tick fires only on a change.
let rootKey = null;
// The reprice pass cursor: '' means "a pass is armed", null means "no work".
// A changed price row set resets it to '', which starts a fresh scan.
//
// The pricer is seed-capable from construction and therefore always has a version,
// so the worker arms ONE bounded pass at boot. That is what repairs rows left unpriced by an
// older algorithm revision (or by a catalog that could not price them) over the catalog already
// on disk: `repriceBatch` skips rows whose `price_version` already equals the current one, so the
// pass scans the table once and then stays finished until a changed row set re-arms it.
let repriceCursor = pricer.version() === null ? null : '';
let repricedTotal = 0;
let previousErrors = [];
let acceptedSourceBatch = null;

function pricingStatus() {
  return { version: pricer.version(), repricing: repriceCursor !== null, repricedTotal };
}

// Post one status frame: every status carries the backfill snapshot, the pricing
// snapshot and the pause flag.
function postStatus(live) {
  if (live) previousErrors = live.errors || previousErrors;
  parentPort.postMessage({
    type: 'status',
    live,
    backfill: backfill.status(),
    pricing: pricingStatus(),
    paused: shedding,
    errors: previousErrors,
  });
}

// One bounded reprice step, or null when a pass is not armed / is finished. A pass that
// touches nothing still advances the keyset, so it terminates in ceil(rows/limit) steps.
function repriceStep() {
  if (repriceCursor === null) return null;
  const res = store.repriceBatch({
    afterKey: repriceCursor,
    limit: REPRICE_LIMIT,
    version: pricer.version(),
    priceFn: (row) => pricer.price(row),
  });
  repriceCursor = res.lastKey;
  repricedTotal += res.updated;
  if (repriceCursor === null) store.walCheckpointPassive();
  return res;
}

// One round: run LIVE first when its 5 s period is due (or when a changed live-set
// demands it); then reprice, then step the backfill, each until its round budget is
// spent or it reports it is finished. LIVE never pauses; the reprice pass and the
// backfill both do while shedding. Returns whether more reprice OR backfill work remains
// (so the caller schedules the next round immediately).
function runRound({ forceLive = false } = {}) {
  const startedAt = Date.now();
  let live = null;
  if (forceLive || startedAt - lastLiveTickAt >= liveTickMs) {
    lastLiveTickAt = startedAt;
    const tick = lane.tick();
    live = {
      ...tick,
      filesChecked: tick.filesChecked,
      filesIngested: tick.filesIngested,
      calls: tick.calls,
      lagMs: tick.lagMs,
      lastTickAt: startedAt,
      tickMs: Date.now() - startedAt,
      // Why LIVE ran this round: `live-set` for the debounced tick a CHANGED root set
      // demands, `scheduled` for the worker's own LIVE_TICK_MS chain. A caller attributing
      // a tick to a post must key on this, never on wall-clock proximity to the post: the
      // chain runs on its own 5 s grid and can land inside any elapsed-time window.
      reason: forceLive ? 'live-set' : 'scheduled',
    };
  }

  let more = false;
  if (!shedding) {
    let stepping = true;
    while (stepping && Date.now() - startedAt < BACKFILL_ROUND_MS) stepping = repriceStep() !== null;
    more = repriceCursor !== null;
  }

  let backfillMore = true;
  while (backfillMore && Date.now() - startedAt < BACKFILL_ROUND_MS) backfillMore = backfill.step();

  postStatus(live);
  return more || backfillMore;
}

// The backfill's own fast cadence: while work remains, re-run on the next macrotask so
// messages and the scheduled LIVE tick are serviced between rounds. When the budget is
// spent (or the job pauses/finishes) the 5 s chain above owns the next round.
function scheduleBackfillRound() {
  if (shuttingDown) return;
  backfillTimer = setImmediate(() => {
    backfillTimer = null;
    if (shuttingDown) return;
    if (runRound()) scheduleBackfillRound();
    else schedule();
  });
}

function schedule() {
  if (shuttingDown) return;
  timer = setTimeout(() => {
    timer = null;
    if (shuttingDown) return;
    if (runRound()) scheduleBackfillRound();
    else schedule();
  }, liveTickMs);
  timer.unref?.();
}

// A new price row set from main. When it is a genuine change, arm a reprice pass
// from the start; the scheduled round picks it up. `setRows` builds its resolver offline
// and swaps it in atomically, so no tick ever observes a partially built pricer.
async function handlePrices(rows) {
  const { changed } = await pricer.setRows(rows);
  if (changed) repriceCursor = '';
}

parentPort.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'task-snapshot': {
      try {
        const result = store.applyTaskSnapshot(message.snapshot);
        parentPort.postMessage({ type: 'task-snapshot-ack', id: message.id, generation: message.generation, accepted: true, result });
      } catch (err) {
        parentPort.postMessage({ type: 'task-snapshot-ack', id: message.id, generation: message.generation, accepted: false, error: { code: err.code || 'task_snapshot_failed', status: err.status || 500 } });
      }
      return;
    }
    case 'task-operation': {
      const operations = { read: (payload) => store.readTaskState(payload.ctm_session_id), mutate: store.mutateTask, pending: store.pendingTaskJudgments, judgment: store.applyTaskJudgment };
      try {
        const operation = operations[message.op];
        if (!operation) throw Object.assign(new Error('invalid_task_operation'), { code: 'invalid_task_operation', status: 400 });
        const result = operation(message.payload || {});
        parentPort.postMessage({ type: 'task-reply', id: message.id, generation: message.generation, result });
      } catch (err) {
        parentPort.postMessage({ type: 'task-reply', id: message.id, generation: message.generation, error: { code: err.code || 'task_operation_failed', status: err.status || 500 } });
      }
      return;
    }
    case 'sources': {
      const key = `${message.generation}:${message.id}`;
      const result = acceptedSourceBatch === key ? { accepted: true } : lane.requestSources(message.sources, { priority: message.catalog !== true });
      if (result.accepted) acceptedSourceBatch = key;
      parentPort.postMessage({ type: 'sources-ack', id: message.id, generation: message.generation, ...result });
      return;
    }
    case 'live-set': {
      lane.setRoots(message.roots);
      const nextKey = rootsKey(message.roots);
      // Only a CHANGED root set earns the prompt immediate tick. The client re-posts
      // the same `live-set` every 5 s; firing runOnce() on every post would double the
      // tick rate (one scheduled + one debounced per period).
      if (nextKey === rootKey) return;
      rootKey = nextKey;
      // A burst of hints collapses into one extra tick.
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (!shuttingDown) runRound({ forceLive: true });
      }, LIVE_SET_DEBOUNCE_MS);
      debounceTimer.unref?.();
      return;
    }
    case 'pressure':
      shedding = !!message.shedding;
      return;
    case 'prices': {
      // Async by design: setRows awaits (or skips) its resolver build. The handler is
      // detached, so a LIVE tick that runs during the await sees either the OLD or the NEW
      // pricer -- setRows swaps the resolver only after refresh() resolves.
      handlePrices(message.rows).catch((err) => {
        // REPORT: a bad row set is a caller bug; it must never take the lane down.
        console.warn(`[usage-ledger] prices hint failed: ${(err && err.message) || err}`);
      });
      return;
    }
    case 'backfill': {
      // An explicit request forces a run on ANY instance (unlike the first-boot run).
      const reason = String(message.reason || 'manual').slice(0, 100);
      backfill.ensureRun(reason, { force: true });
      postStatus(null);
      return;
    }
    case 'shutdown':
      shuttingDown = true;
      if (timer) clearTimeout(timer);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (backfillTimer) clearImmediate(backfillTimer);
      timer = null;
      debounceTimer = null;
      backfillTimer = null;
      lane.close();
      store.close();
      parentPort.postMessage({ type: 'closed' });
      process.exit(0);
      return;
    case '__fatalAllocForTest': {
      // The FATAL-SHAPE allocation measured as process-killing inside a
      // capped worker thread (one large contiguous array past the heap cap). V8's fatal OOM handler
      // aborts the WHOLE process here, so no handler runs -- exactly the shape that must be contained
      // by the process boundary and must NOT be contained on the thread route. Armed ONLY by
      // workerData.testOps (test-only), mirroring the read-pool worker's __abortForTest gate.
      if (!testOps) return;
      new Array(300_000_000).fill(0);
      // Unreachable while the allocation is fatal. If Node ever makes it graceful, report a typed
      // marker so the test fails loudly instead of the op silently "succeeding".
      parentPort.postMessage({ type: 'fatal-alloc-survived' });
      return;
    }
    case '__crash':
      if (!testHooks) return;
      // Test hook only: die the way an uncaught worker failure does, so the client's
      // respawn path is exercised end to end.
      setImmediate(() => {
        throw new Error('usage-ledger-worker: __crash test hook');
      });
      return;
    default:
      return;
  }
});

parentPort.postMessage({ type: 'ready' });
// First-boot backfill: only on the primary instance (server.js passes
// autoBackfill: isPrimaryInstance()). Test, render and dev servers carry the REAL HOME,
// so an unconditional run would walk the user's whole corpus on every test boot. An
// explicit {type:'backfill'} message still works on every instance.
if (data.autoBackfill === true) backfill.ensureRun('first-boot');
schedule();
