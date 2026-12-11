'use strict';

// The fatal-path breadcrumb. A read-pool worker (thread worker or the bulk child's inner worker)
// writes a fixed 4096-byte record to its own file before every op and an idle record after, using
// synchronous positional writes on the WORKER thread. A V8 fatal OOM (SIGABRT) kills the process
// before any 'error'/'exit' handler can run, so only a write that PRECEDES the op survives; this
// module owns the path convention, the boot scan that reports a previous process's in-flight op,
// and the test-only gate for the abort op used by tests-integration/read-pool-fault-isolation.test.js.
//
// Everything here runs on the MAIN thread (the boot scan) or is a pure helper, so it uses
// fs.promises only -- never a synchronous fs call (bin/main-thread-lint.js).

const fs = require('node:fs');
const path = require('node:path');
const envFlags = require('./env-flags');

const BREADCRUMB_RECORD_BYTES = 4096;
const BREADCRUMB_DIR_NAME = 'read-pool-breadcrumbs';
const BREADCRUMB_FILE_RE = /^(\d+)-w(\d+)\.bc$/;
const TEST_ABORT_OP = '__abortForTest';

// Flag reads go through lib/env-flags.js (tools/flag-lint.js allows raw CTM_*/MEMDA_* reads only there).
// Default ON in source per project rule: `!== '0'`.
function breadcrumbsEnabled() {
  return envFlags.readPoolClientEnv.breadcrumbs() !== '0';
}

// The test-only op is armed ONLY by an explicit `CTM_READ_POOL_TEST_OPS=1` (exact token). `!== '0'`
// here would arm it for 'true'/'yes' too, and a deliberately fatal op must have one narrow switch.
// The client sends the resolved value to the worker as `workerData.testOps`, and the worker
// independently requires it before it will abort (`workers/read-pool-worker/parts/05-pump.js`).
function testOpsEnabled() {
  return envFlags.readPoolClientEnv.testOps() === '1';
}

// `options.breadcrumbDir` is the ONLY source of a directory. The server opts its own pool in with an
// explicit path (server/parts/06-run-ctm.js); a client that passes none (every test, fixture and
// helper that builds a pool without CTM_DATA_DIR) writes nothing. There is deliberately NO
// getDataDir() fallback: a default here silently wrote `<pid>-w<N>.bc` into the user's REAL data dir
// for every such client. '' still means the feature is off (flag `0`), and the flag still gates it.
function resolveBreadcrumbDir(options = {}) {
  if (!breadcrumbsEnabled()) return '';
  const provided = options ? options.breadcrumbDir : undefined;
  if (typeof provided === 'string' && provided !== '') return path.resolve(provided);
  return '';
}

function breadcrumbPathFor(dir, pid, index) {
  if (!dir) return '';
  return path.join(String(dir), `${Number(pid) || 0}-w${Number(index) || 0}.bc`);
}

// Client-side gate for the test-only abort op. Deliberately NOT in
// lib/read-pool-op-registry.js's static READ_POOL_OPS: the op must not be reachable on a production
// instance, and the worker independently requires workerData.testOps (set from the same env token at
// spawn) before it will run it.
function getTestOpDeclaration(op) {
  if (String(op || '') !== TEST_ABORT_OP) return null;
  if (!testOpsEnabled()) return null;
  return Object.freeze({
    class: 'interactive',
    expectedMs: 25,
    maxInputBytes: 64 * 1024,
    maxOutputBytes: 1024 * 1024,
    // The fatal-shape test op must exercise the PROCESS-isolated route; its
    // declaration therefore carries isolation:'process', exactly like the four heavy registry ops.
    isolation: 'process',
  });
}

// A pid is "alive" if signal 0 is deliverable; EPERM means it exists but is owned by another user.
function defaultIsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function _pidFromName(name) {
  const match = BREADCRUMB_FILE_RE.exec(String(name || ''));
  return match ? Number(match[1]) : 0;
}

function _pidFromRecord(record, name) {
  if (record && Number.isInteger(record.pid)) return record.pid;
  return _pidFromName(name);
}

function _isoOrUnknown(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : 'unknown';
}

// Boot scan: report every breadcrumb whose pid is no longer alive AND whose last state is 'busy'
// (i.e. a previous process died with an op in flight), then unlink every dead pid's file so the
// directory cannot accumulate. Async fs only. A missing directory, or an unreadable/partial record
// (no op proven), is never REPORTED as a death; the pid for such a file comes from its filename, so
// a dead owner's junk is still reclaimed while a live owner's in-progress file is left alone.
async function scanReadPoolBreadcrumbs({ dir, log, isPidAlive } = {}) {
  // No dir means there is nothing to scan: resolveBreadcrumbDir no longer invents a default.
  const targetDir = dir || '';
  if (!targetDir) return { scanned: 0, reported: 0, removed: 0 };
  const logger = log || console;
  const alive = typeof isPidAlive === 'function' ? isPidAlive : defaultIsPidAlive;
  let names;
  try {
    names = await fs.promises.readdir(targetDir);
  } catch (error) {
    // expected: no breadcrumb directory yet means no previous process left a record here
    if (error && error.code !== 'ENOENT') {
      try { logger?.warn?.(`[read-pool] breadcrumb scan failed: ${error.message}`); } catch { /* expected: a broken logger must not fail the scan it reports on */ }
    }
    return { scanned: 0, reported: 0, removed: 0 };
  }
  let scanned = 0;
  let reported = 0;
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.bc')) continue;
    scanned += 1;
    const file = path.join(targetDir, name);
    let record = null;
    try {
      record = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch {
      // expected: a torn/empty breadcrumb (a process that died between open and its first write, or
      // any non-JSON file) proves no op was in flight, so it is never REPORTED as a death. Its pid
      // still comes from the filename below, so a dead owner's file is still reclaimed -- otherwise
      // an empty file from a killed process would sit in the directory forever.
      record = null;
    }
    const pid = record ? _pidFromRecord(record, name) : _pidFromName(name);
    if (alive(pid)) continue;
    if (record && record.state === 'busy') {
      const worker = Number.isInteger(record.worker) ? record.worker : 0;
      try {
        logger?.warn?.(
          `[read-pool] previous process pid=${pid} died with in-flight op=${record.op || 'unknown'} `
          + `worker#${worker} startedAt=${_isoOrUnknown(record.startedAt)}`
        );
      } catch { /* expected: a broken logger must not stop the scan from reclaiming the file */ }
      reported += 1;
    }
    try {
      await fs.promises.unlink(file);
      removed += 1;
    } catch (error) {
      // expected: a concurrent scan/unlink race leaves nothing to remove
      if (error && error.code !== 'ENOENT') {
        try { logger?.warn?.(`[read-pool] breadcrumb unlink failed: ${error.message}`); } catch { /* expected: a broken logger must not fail the scan */ }
      }
    }
  }
  return { scanned, reported, removed };
}

module.exports = {
  BREADCRUMB_RECORD_BYTES,
  BREADCRUMB_DIR_NAME,
  TEST_ABORT_OP,
  breadcrumbsEnabled,
  testOpsEnabled,
  resolveBreadcrumbDir,
  breadcrumbPathFor,
  getTestOpDeclaration,
  defaultIsPidAlive,
  scanReadPoolBreadcrumbs,
};
