// @test-inputs: ../../../lib/api/lane-probe.js ../../../lib/lane-probe/door.js ../../../lib/storage/probe-receipt-store.js ../../../lib/lane-probe/sandbox.js ../../../lib/lane-probe/tokens.js ../../../lib/lane-probe/flags.js ../../../lib/migrations/v91-probe-receipts.js ../../../../shared/sqlite-write-lock.js ../../../../../tools/fast-precommit.js ../../../../../tools/lib-test-env.js ../../../bin/ctm-probe-mcp.js ../../helpers/source-slice.js
'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const ROUTE_SESSION = 'sess-route';



/** A bare in-memory handle with the receipt schema ensured. */
function receiptDb() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  S.ensureProbeReceiptsSchema({ getDb: () => db });
  return db;
}

/**
 * A fake `ctx`: every seam the door calls is a recording stub. `runs`/`probeRuns`/`worktrees` let a
 * case assert what the door did (and that it did NOTHING on a refusal).
 */
function makeCtx(overrides = {}) {
  const db = receiptDb();
  const record = { runs: [], probeRuns: [], worktrees: [], removed: [], gitCalls: [] };
  let clock = 1000;
  const states = {
    runFilesAtRevResult: { ran: true, code: 0, killed: false, failed: new Set(), output: 'pass\n' },
    spawnBoundedResult: { code: 0, killed: false, output: '1\n' },
    gitCode: 0,
  };
  const ctx = {
    db,
    session: {
      id: 'sess-probe',
      role: 'reviewer',
      cwd: '/repo',
      laneTicketId: 'lane-7',
      generationStartedAt: 0,
    },
    privateTmpRoot: '/tmp/ctm-probe-unit',
    now: () => (clock += 5),
    resolveRevs: async () => ({ head: S.HEAD, merge_base: S.BASE }),
    runGit: async (check) => { record.gitCalls.push(check); return { code: states.gitCode, output: '', killed: false }; },
    runFilesAtRev: async (input) => { record.runs.push(input); return { ...states.runFilesAtRevResult }; },
    probeArgv: ({ worktreeDir }) => ({ argv: ['node', 'probe.js'], cleanup: () => { record.probeRuns.push(worktreeDir); } }),
    spawnBounded: async (argv, opts) => { record.spawnArgs = { argv, opts }; return { ...states.spawnBoundedResult }; },
    makeWorktree: async (rev) => {
      const dir = `/repo/.worktrees/probe-${rev.slice(0, 6)}`;
      record.worktrees.push(dir);
      return { dir, remove: async () => { record.removed.push(dir); } };
    },
    ...overrides,
  };
  return { ctx, record, states };
}

/** The stored receipt rows for a session, newest last. */
function rowsFor(db, sessionId = 'sess-probe') {
  return db.prepare('SELECT * FROM probe_receipts WHERE requester_session = ? ORDER BY created_at, id').all(sessionId);
}

function tempWorktreeCtx(overrides = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-wt-'));
  S.TMP_DIRS.push(base);
  // The dir must EXIST before the door runs: the extra_file write `fsp.realpath`s the worktree root
  // first, so a pretend `/repo/.worktrees/…` path would ENOENT.
  const dir = path.join(base, 'worktree');
  fs.mkdirSync(dir);
  const built = makeCtx({
    makeWorktree: async () => ({ dir, remove: async () => { built.record.removed.push(dir); } }),
    ...overrides,
  });
  return { ...built, base, dir };
}

/** A stub door ctx — lib/lane-probe/door.js's own behaviour is asserted above. */
function routeStubCtx() {
  return {
    db: {
      prepare: () => ({
        get: () => ({ calls: 0, wallMs: 0 }),
        run: () => {},
        all: () => [],
      }),
    },
    session: { id: ROUTE_SESSION, role: 'worker', cwd: '/repo', laneTicketId: null, generationStartedAt: 0 },
    privateTmpRoot: '/tmp/ctm-probe-route-unit',
    now: () => 1,
    resolveRevs: async () => ({ head: S.ROUTE_HEAD, merge_base: S.ROUTE_HEAD }),
    runGit: async () => ({ code: 0, output: '' }),
    runFilesAtRev: async () => ({ ran: true, code: 0, killed: false, failed: new Set(), output: 'ok\n' }),
    probeArgv: async () => ({ argv: ['node', '-e', '1'], cleanup: async () => {} }),
    spawnBounded: async () => ({ code: 0, killed: false, output: '1\n' }),
    makeWorktree: async () => ({ dir: '/nonexistent', worktree: true, remove: async () => {} }),
  };
}

/** A synthetic req: `socket.remoteAddress`, the token header, and an async-iterable body. */
function syntheticReq({ body, token, remoteAddress = '127.0.0.1', headers = {} } = {}) {
  const headerMap = { ...headers };
  if (token !== undefined) headerMap[S.api.TOKEN_HEADER] = token;
  const chunks = body === undefined ? [] : [Buffer.from(String(body), 'utf8')];
  return {
    method: 'POST',
    headers: headerMap,
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
  };
}

/** A synthetic res collecting the status and the body the handler wrote. */
function syntheticRes() {
  const state = { statusCode: 0, headers: null, body: '' };
  const res = {
    headersSent: false,
    writeHead(statusCode, headers) { state.statusCode = statusCode; state.headers = headers || null; this.headersSent = true; },
    end(chunk) { state.body = chunk == null ? '' : String(chunk); },
  };
  return { res, state };
}

/** Drive `handleRun` once and parse the JSON reply (null when the body is not JSON). */
async function callRoute(options) {
  const { res, state } = syntheticRes();
  await S.api.handleRun(syntheticReq(options), res);
  let json = null;
  try { json = JSON.parse(state.body); } catch { /* expected: only a JSON route body is asserted */ }
  return { status: state.statusCode, json, text: state.body };
}

// The door's runCheck rides lib/process-launch.js, never child_process ─────────
//
// `Lib/lane-probe/door.js` spawns through process-launch.spawnStreaming (the broker), never
// node:child_process. An injected launcher proves the result shape, the 256 KiB output cap and the
// deadline -> whole-group kill with no real fork; a source scan proves the seam exists at all.
// Tier: unit -- no child, no port, no db beyond the receipt store's in-memory handle.

/** A fake process-launch.spawnStreaming: records the launch and lets the case stream bytes and end
 *  the launch however it likes. `kill()` records the signal handed to the (whole) group. */
function fakeLauncher(script) {
  const calls = [];
  const spawnStreaming = (file, args, opts) => {
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const call = {
      file,
      args,
      opts,
      kills: [],
      onKill: null,
      emit: (fd, data) => opts.onChunk(fd, Buffer.isBuffer(data) ? data : Buffer.from(String(data))),
      settle: (result) => resolveDone(result),
    };
    calls.push(call);
    const handle = {
      pid: 4242,
      kill(signal = 'SIGTERM') {
        call.kills.push(signal);
        if (call.onKill) call.onKill(signal);
        return true;
      },
      done,
    };
    if (script) script(call, opts);
    return handle;
  };
  return { spawnStreaming, calls };
}

/** A REAL second thread that takes the cooperative lock on `lockPath`, reports HELD, holds
 * `holdMs`, then releases (its lock callback returns and the lock COMMITs).
 *
 * `holdMs` (1200) is well above the few milliseconds the writer needs to reach its INSERT on a loaded
 * host, and well below the 5,000 ms worker recipe — so the contended round really waits, and the
 * 0 ms control really meets the holder. */
function startWriteLockHolder(lockPath, { holdMs = 1200 } = {}) {
  const code = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { createSqliteWriteLock } = require(workerData.lockModule);
    const lock = createSqliteWriteLock(workerData.lockPath, {
      Database: require(workerData.databaseModule),
      timeoutMs: 0, pollMs: 5, label: 'probe-receipt-lock-test', role: 'test',
    });
    lock(() => {
      parentPort.postMessage('HELD');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
    }, 'probe-receipt-lock-test');
    parentPort.postMessage('RELEASED');
  `;
  const worker = new S.Worker(code, {
    eval: true,
    workerData: { lockPath, holdMs, lockModule: S.LOCK_MODULE_PATH, databaseModule: S.DATABASE_MODULE_PATH },
  });
  const held = new Promise((resolve, reject) => {
    worker.once('message', (message) => {
      if (message === 'HELD') resolve();
      else reject(new Error(`unexpected lock-holder message: ${String(message)}`));
    });
    worker.once('error', reject);
    worker.once('exit', (exitCode) => reject(new Error(`lock holder exited before reporting HELD (code ${exitCode})`)));
  });
  return { held, stop: () => worker.terminate() };
}

/**
 * One round of the experiment: a temp core.db with `probe_receipts`, a write-lock handle
 * installed with `timeoutMs` (5,000 = the db-owner worker recipe; 0 = the serving-thread recipe),
 * the door's own `runProbe` driven through a ctx whose `insertReceipt` writes on that handle.
 */
async function runReceiptUnderContention(timeoutMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-lock-'));
  S.LOCK_TEST_DIRS.push(dir);
  const dbPath = path.join(dir, 'core.db');
  const db = new Database(dbPath);
  S.ensureProbeReceiptsSchema({ getDb: () => db });
  // `onEvent` is the lock's own instrumentation: the release event carries `waitedMs`, which is what
  // proves the contended round really WAITED rather than passing vacuously.
  const events = [];
  S.installSqliteWriteLock(db, dbPath, {
    timeoutMs, pollMs: 3, label: 'probe-receipt-test', onEvent: (event) => events.push(event),
  });
  const holder = startWriteLockHolder(`${dbPath}.write-lock`);
  try {
    await holder.held;
    const { ctx } = makeCtx({ db, insertReceipt: async (row) => S.insertReceipt(db, row) });
    let outcome;
    let thrown = null;
    try {
      outcome = await S.door.runProbe({ kind: 'probe', interpreter: 'node', script: 'console.log(1+1)', revs: ['head'] }, ctx);
    } catch (error) {
      thrown = error;
    }
    return { outcome, thrown, rows: rowsFor(db), events };
  } finally {
    await holder.stop();
    db.close();
    S.closeSqliteWriteLocksForTests();
  }
}

/** A stub fetch reply: `Response` is a Node global, and the shim only reads status/text. */
function doorReply(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'content-type': 'application/json' } });
}

/** Run the shim's one tool with `stub` installed as `global.fetch`; restores it, always. */
async function driveShim({ args = { kind: 'probe', interpreter: 'node', script: 'console.log(1+1)' }, tokenFile, token = 'tok-abc\n', stub }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-shim-'));
  const file = tokenFile || path.join(dir, 'token');
  if (!tokenFile) fs.writeFileSync(file, token, { mode: 0o600 });
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return stub(url, options);
  };
  try {
    const result = await S.shim.callTool({ tokenFile: file, origin: 'http://127.0.0.1:1' }, { params: { name: 'probe_run', arguments: args } });
    return { result, calls };
  } finally {
    global.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ===================================================================================================
// The second tool, `related_sites`, listed/served only with `--related-sites` in argv
// ===================================================================================================

/** Drive ONE shim tool call with `stub` as `global.fetch`; restores it, always. */
async function driveShimTool({ name, args, relatedSites = false, tokenFile, token = 'tok-abc\n', stub }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-shim-rel-'));
  const file = tokenFile || path.join(dir, 'token');
  if (!tokenFile) fs.writeFileSync(file, token, { mode: 0o600 });
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return stub(url, options);
  };
  try {
    const config = { tokenFile: file, origin: 'http://127.0.0.1:1', relatedSites };
    const result = await S.shim.callTool(config, { params: { name, ...(args === undefined ? {} : { arguments: args }) } });
    return { result, calls, config };
  } finally {
    global.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
exports.receiptDb = receiptDb;
exports.makeCtx = makeCtx;
exports.rowsFor = rowsFor;
exports.tempWorktreeCtx = tempWorktreeCtx;
exports.routeStubCtx = routeStubCtx;
exports.syntheticReq = syntheticReq;
exports.syntheticRes = syntheticRes;
exports.callRoute = callRoute;
exports.fakeLauncher = fakeLauncher;
exports.startWriteLockHolder = startWriteLockHolder;
exports.runReceiptUnderContention = runReceiptUnderContention;
exports.doorReply = doorReply;
exports.driveShim = driveShim;
exports.driveShimTool = driveShimTool;
