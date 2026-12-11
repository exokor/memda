'use strict';

// A stand-in for a real Memda daemon.
//
// `packages/agent/http/sync-api.js` resolves its brain through `_setSyncBrainForTests()`, which is
// MODULE-GLOBAL: two stubs in one process would share whichever override was installed last, so
// every host's brain must live in its OWN child process. This helper therefore spawns itself
// (`require.main === module`) as that child and speaks a one-line readiness handshake.
//
// The child mounts the REAL route module over a REAL temp brain DB (the `memda/tests/helpers/
// temp-brain-db.js` clone, which carries the shipping capture-trigger schema), so a row written
// into that host's brain fires the production capture trigger exactly as a live daemon's would.
// Only the process boundary and the daemon lifecycle are faked; the wire format, the auth and the
// version-vector bookkeeping are the shipping code.
//
// Migration 104 retired the v1 `brain_outbox` transport, so the v1-only parent helpers that
// read that table (`remember()` + its `operationIdFor()` cursor) are gone with it: the mount now
// serves ONLY `/api/memda/sync/v2/*` (the version-vector feed), and callers seed rows through
// `write()`/`all()`/`read()`/`count()` on the host's own brain file.
//
// Ports are ALWAYS leased by the caller (`pickPortNumber()`); this helper never probes
// and never guesses.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { waitFor } = require('../../../../tools/wait-for');

const WORKTREE_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const MEMDA_ROOT = path.join(WORKTREE_ROOT, 'packages/agent');

// The Memda modules the child needs are required by LITERAL specifier inside `_runStubChild()`:
// a `require(someConstant)` is a dynamic site the test-impact graph cannot follow and
// `../../tools/dynamic-require-lint.js` rejects, so routing the path through a constant would hide
// this helper's real dependencies from the planner.

const BRAIN_DB_NAME = 'brain.db';
const READY_PREFIX = 'memda-sync-stub ready';

function brainDbPath(dataDir) {
  return path.join(dataDir, BRAIN_DB_NAME);
}

// ---------------------------------------------------------------------------------------------
// Child entry (this file, re-executed with the db dir + port as argv).
// ---------------------------------------------------------------------------------------------

function _runStubChild() {
  const [dataDir, portRaw] = process.argv.slice(2);
  if (!dataDir || !portRaw) {
    process.exitCode = 2;
    return;
  }
  const port = Number(portRaw);
  const http = require('node:http');
  const brain = require('@memda/agent/brain');
  const target = brainDbPath(dataDir);

  // First boot clones the pre-migrated template (cheap); a restart re-opens the file the killed
  // process left behind, exactly like a daemon coming back up on the same data dir.
  if (fs.existsSync(target)) {
    brain.initDb(target);
  } else {
    require('@memda/agent/tests/helpers/temp-brain-db.js').cloneDb(dataDir, { name: BRAIN_DB_NAME });
  }

  const syncApi = require('@memda/agent/http/sync-api.js');
  syncApi._setSyncBrainForTests(brain);

  const server = http.createServer((req, res) => {
    let url = null;
    try {
      url = new URL(req.url, `http://127.0.0.1:${port}`);
    } catch {
      url = null; // REPORT: an unparseable request target is answered 404 below, never a crash
    }
    // handleSyncApi answers `true` once it owns the response (asynchronously); anything else is
    // not a sync path and is this stub's own 404.
    if (url && syncApi.handleSyncApi(req, res, url, { env: process.env }) === true) return;
    if (res.headersSent) return;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"ok":false,"error":"not_found"}');
  });

  server.on('error', (err) => {
    process.stderr.write(`memda-sync-stub listen failed: ${err && err.message}\n`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`${READY_PREFIX} ${port}\n`);
  });

  const shutdown = () => {
    try { server.close(); } catch { /* expected: the listener may already be closing */ }
    try { brain.closeDb(true); } catch { /* expected: the db may already be closed */ }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  _runStubChild();
}

// ---------------------------------------------------------------------------------------------
// Parent API
// ---------------------------------------------------------------------------------------------

function _hasExited(proc) {
  return !proc || proc.exitCode !== null || proc.signalCode !== null;
}

function _openBrain(dbPath, { readonly }) {
  const Database = require('better-sqlite3');
  return new Database(dbPath, { readonly, fileMustExist: true, timeout: 5000 });
}

/**
 * Start one host's Memda stand-in.
 *
 * @param {object} opts
 * @param {string} opts.dataDir     directory that will hold `brain.db` (created if missing)
 * @param {number} opts.port        an ALREADY LEASED port (pickPortNumber()/pickAdjacentPorts())
 * @param {string} [opts.peerTokens] value of CTM_SYNC_PEER_TOKENS this stub accepts bearers for
 * @param {string} [opts.peerToken]  value of CTM_SYNC_PEER_TOKEN (single-token form)
 * @param {(chunk:string)=>void} [opts.log] sink for the child's stdout/stderr
 * @returns {Promise<{port:number,url:string,dbPath:string,pid:number,stop:()=>Promise<void>,
 *                    write:(fn:(db:any)=>any)=>any,read:(sql:string,params?:any[])=>any,
 *                    count:(sql:string,params?:any[])=>number,all:(sql:string,params?:any[])=>any[]}>}
 */
async function startMemdaSyncStub({ dataDir, port, peerTokens, peerToken, log } = {}) {
  if (!dataDir) throw new Error('startMemdaSyncStub: dataDir is required');
  if (!Number.isInteger(port) || port <= 0) throw new Error('startMemdaSyncStub: a leased port is required');
  fs.mkdirSync(dataDir, { recursive: true });

  const env = { ...process.env, MEMDA_DISABLED: '1' };
  // The stub is a pure receiver: it must never be mistaken for a peer-configured host of its own.
  delete env.CTM_SYNC_PEERS;
  delete env.CTM_SYNC_PEER_URLS;
  delete env.CTM_SYNC_PEER_TOKEN;
  delete env.CTM_SYNC_PEER_TOKENS;
  if (peerTokens) env.CTM_SYNC_PEER_TOKENS = String(peerTokens);
  if (peerToken) env.CTM_SYNC_PEER_TOKEN = String(peerToken);

  const proc = spawn(process.execPath, [__filename, dataDir, String(port)], {
    env,
    cwd: MEMDA_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  proc.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
    if (typeof log === 'function') log(chunk.toString());
  });
  proc.stderr.on('data', (chunk) => { if (typeof log === 'function') log(chunk.toString()); });

  await waitFor(
    () => (stdout.includes(READY_PREFIX) ? true : (_hasExited(proc) ? `exited:${proc.exitCode ?? proc.signalCode}` : false)),
    { label: `memda-sync-stub ready on ${port}` },
  );
  if (!stdout.includes(READY_PREFIX)) throw new Error(`memda-sync-stub on ${port} exited before ready: ${stdout}`);

  const dbPath = brainDbPath(dataDir);

  async function stop() {
    if (_hasExited(proc)) return;
    await new Promise((resolve) => {
      proc.once('exit', () => resolve());
      try { proc.kill('SIGKILL'); } catch { resolve(); /* already gone */ }
    });
  }

  // Run writes on this host's brain directly (a direct, short-lived SQLite connection into the
  // real brain file, in the PARENT process on purpose: the point of a round trip is that the row
  // reaches the other host over HTTP, not that this process and the stub share a handle). The
  // shipping capture triggers fire in the same transaction, exactly as a live writer's would.
  function write(fn) {
    const db = _openBrain(dbPath, { readonly: false });
    try {
      return db.transaction(() => fn(db)).immediate();
    } finally {
      db.close();
    }
  }

  function all(sql, params = []) {
    const db = _openBrain(dbPath, { readonly: true });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  }

  function read(sql, params = []) {
    const db = _openBrain(dbPath, { readonly: true });
    try {
      return db.prepare(sql).get(...params);
    } finally {
      db.close();
    }
  }

  function count(sql, params = []) {
    const row = read(sql, params);
    if (!row) return 0;
    const value = Object.values(row)[0];
    return Number(value || 0) || 0;
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    dbPath,
    pid: proc.pid,
    proc,
    stop,
    write,
    all,
    read,
    count,
  };
}

module.exports = { startMemdaSyncStub, brainDbPath };
