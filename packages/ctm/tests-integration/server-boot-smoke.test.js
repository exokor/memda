'use strict';
// Boot smoke test for the recent server.js changes. server.js has no
// module.exports and, at require/execution time, wires up HTTP/WS listeners, the db-owner worker,
// the cooperative scheduler, etc. — so a bare `require('./server.js')` (or `node server.js`) with
// NO env overrides would try to bind the PRIMARY ports (CTM_PORT defaults to 3456) and read/write
// the PRIMARY data dir (~/.memda/data), which the house safety rules forbid touching. This test
// instead follows the exact safe pattern already established by
// tests/request-zone-conformance.test.js: spawn `node server.js` as a real child process with an
// isolated random port + isolated tmp data dir, so it can never collide with (or touch) the
// primary CTM instance.
//
// What this specifically covers:
//   - Registration wiring: the coop job registration guards `require('./lib/transcript-store')
//     .drainRowBackfillCursorReconcile` so a missing export can never crash boot. At the time this
//     test was written the export already exists, so this
//     also exercises the "export present" branch — job registration must not throw either way.
//   - General boot sanity for the debounce map init, job registration with the new
//     `breachesWithoutProgress` step contract and the restructured `_wsMessageHandler` changes
//     in this same file — a syntax or wiring mistake in any of them would crash boot or fail the
//     health check below.
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startServer } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');
const { waitFor } = require('../../../tools/wait-for');

const AUTH_TOKEN = 'goal-token-boot-smoke';

let server = null;
let DATA_DIR;
let BASE_URL;

async function removeDataDir() {
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'ENOTEMPTY' || attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError;
}

before(async () => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-smoke-'));
  // Boots via the shared server-fixture on the port the
  // scheduler leased for this file (never Math.random() a port).
  server = await startServer({
    dataDir: DATA_DIR,
    env: { MEMDA_CTM_TOKEN: AUTH_TOKEN },
  });
  BASE_URL = server.url;
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  await removeDataDir();
});

test('server.js boots on an isolated dev port without crashing (recent wiring is syntactically and structurally sound)', async () => {
  assert.ok(server && server.proc.exitCode === null, 'server process is still running after boot');
  const res = await testFetch(`${BASE_URL}/api/health`);
  assert.equal(res.ok, true, `health check failed: ${server.getLog().slice(-2000)}`);
});

test('real random-port server registers the authenticated goal API on the routed store', async () => {
  const response = await testFetch(`${BASE_URL}/api/internal/runtime-goals/open`, {
    headers: { authorization: `Bearer ${AUTH_TOKEN}`, 'x-ctm-session-id': 'session-smoke' },
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { ok: true, goal: null });
});

test('no missing-export or wiring crash logged for the new row-cursor-reconcile coop job', async () => {
  // A crash in the guarded require (or a throw during coop job registration) would show up as an
  // uncaught exception / stack trace in stdout+stderr well within the boot window already awaited
  // above. This is a negative assertion on the accumulated log, not a positive "job ran" check —
  // the job's own behavior belongs to its owner's tests, not this one.
  const serverLog = server.getLog();
  assert.ok(
    !/Cannot read propert(?:y|ies) of undefined \(reading 'call'\)/.test(serverLog),
    'no undefined-is-not-a-function crash from the guarded drainRowBackfillCursorReconcile require',
  );
  assert.ok(!/coop job requires name, step, intervalMs/.test(serverLog), 'row-cursor-reconcile registered with a valid descriptor');
});

// ── The boot child census ────────────────────────────────────────────────────────
//
// The headline acceptance criterion: a CTM boot with zero work starts nothing beyond the
// read pool (no session-host pool process, no worktree/file-resolver worker, no forked headless
// terminal worker), and that read pool size is the small-profile cap. The read-pool workers are
// `worker_threads`, so the process table cannot see them; the /api/diagnostics/event-loop
// endpoint is the only way to observe them. Everything else (session hosts, worktree workers,
// the legacy headless fork) is a real child PROCESS and is censused via the OS.
//
// Timing: the boot is fully wired by the time /api/health answers, and the event-loop diagnostics
// answer is served from that same live server — so the census is read ONCE, immediately after that
// answer, with `waitFor` polling only until the process table is populated (it never waits for the
// *absence* of a banned process, which would mask a failure as a timeout). No fixed sleep.

/** Every transitive descendant pid of `rootPid`, via `pgrep -P` walked breadth-first. */
function descendantPids(rootPid) {
  const seen = new Set();
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.pop();
    const result = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
    if (result.status !== 0 || !result.stdout) continue;
    for (const token of result.stdout.split('\n')) {
      const child = Number(token.trim());
      if (Number.isInteger(child) && child > 0 && !seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return [...seen];
}

/** The full command line of each pid in `pids` (empty list if ps declines). */
function commandLines(pids) {
  if (!pids.length) return [];
  const result = spawnSync('ps', ['-o', 'command=', '-p', pids.join(',')], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

test('a small-profile boot with zero sessions forks no boot-time workers', async () => {
  const smallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-small-census-'));
  const small = await startServer({
    dataDir: smallDir,
    env: { MEMDA_CTM_TOKEN: AUTH_TOKEN, MEMDA_MEMORY_PROFILE: 'small' },
  });
  try {
    // The diagnostics answer proves boot is complete; the census is taken against the same live
    // process immediately afterwards.
    const res = await testFetch(`${small.url}/api/diagnostics/event-loop`, {
      headers: { authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(res.ok, true, `event-loop diagnostics failed: ${small.getLog().slice(-2000)}`);
    const { workers } = await res.json();

    // The small profile caps the read pool at ctmReadPoolMax (2) and never exceeds it. Boot
    // reads (not external work) may lazily grow the pool to that cap, so the contract is the cap
    // itself, not a boot-time 1.
    assert.equal(workers.readPool.size, 2, 'small read pool is capped at ctmReadPoolMax (2)');
    assert.ok(
      workers.readPool.liveSize <= workers.readPool.size,
      `read-pool threads (${workers.readPool.liveSize}) never exceed size (${workers.readPool.size})`,
    );

    // The eager worktree/file-resolver workers are not constructed on the small profile.
    assert.equal(workers.worktreeWorker, null, 'no worktree worker forked at boot');
    assert.equal(workers.fileResolverWorker, null, 'no file-resolver worker forked at boot');

    // Nothing session-host- or worktree-related exists as a child process. `waitFor` only
    // gates on the process table being populated; the assertion itself is a plain "none present".
    if (process.platform !== 'win32') {
      const lines = await waitFor(
        () => {
          const seen = commandLines(descendantPids(small.pid));
          return seen.length ? seen : null;
        },
        // No explicit deadline: `waitFor`'s own hang guard is the bound (tools/wait-for.js). A shorter
        // one here would be exactly the fixed-delay this test is written to avoid.
        { label: 'boot descendant census' },
      );
      for (const banned of [
        'headless-term-worker.js',
        'session-host-pool-process.js',
        'session-host-process.js',
        'worktree-worker.js',
        'file-resolver-worker.js',
      ]) {
        assert.ok(
          !lines.some((line) => line.includes(banned)),
          `no boot fork of ${banned}; saw:\n${lines.join('\n')}`,
        );
      }
    }
  } finally {
    await small.stop();
    fs.rmSync(smallDir, { recursive: true, force: true });
  }
});
