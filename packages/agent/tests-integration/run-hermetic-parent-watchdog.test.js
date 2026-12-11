'use strict';

// The shared parent-death watchdog
// (tools/lib-test-parent-watchdog.js) is installed at the top of BOTH runners --
// packages/ctm/bin/run-test-suite.js (see the sibling
// tests-integration/run-test-suite-parent-watchdog.test.js for a full runner-level
// integration test) and packages/agent/tests/run-hermetic.js (this file's subject).
//
// IMPORTANT, HONESTLY DOCUMENTED GAP: unlike CTM's runner (which spawns MULTIPLE
// core files via async `spawn`, keeping the event loop free), memda's runner
// (tests/run-hermetic.js) processes EVERY file -- one, or a hundred -- through
// `spawnSync`, unconditionally, for its entire default (MEMDA_TEST_CONCURRENCY=1)
// execution path; there is no async alternative here the way there is in CTM.
// `spawnSync` blocks the ENTIRE thread, including every timer, for as long as the
// child runs; the loop between files has NO `await` point either. Measured
// empirically (fs.appendFileSync inside the watchdog's own callback, bypassing all
// stream buffering, killing the wrapper the instant the runner's pid is known):
// zero watchdog fires over a full 2+ second window regardless of how tight the
// poll interval is set, because the runner is already inside (or about to enter)
// a blocking spawnSync call before the first tick could ever land. The memda
// runner's own external per-file kill timeout (`spawnSync({ timeout })`, floored
// at 30_000ms) is the actual backstop for a hung FILE -- but that backstop already
// existed before this change and is orthogonal to detecting a DEAD PARENT specifically
// (the runner exits via its own normal completion path once that timeout fires,
// with or without this watchdog).
//
// Given that, this file tests the MECHANISM the fix actually relies on --
// installParentDeathWatchdog() with unref:false correctly detects a dead parent
// and exits 75 within a few multiples of the poll interval -- using the SAME
// harness pattern as packages/ctm/tests-integration/
// env-guard-parent-watchdog.test.js, rather than asserting a runner-level bound
// memda's current architecture cannot deliver. Converting memda's file loop to
// an async spawn model (mirroring CTM's runCoreFilesConcurrently) would close this
// gap for real; that is a larger, separate architectural change, out of scope here.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { waitFor } = require('../../../tools/wait-for');

const WATCHDOG_LIB = path.join(__dirname, '..', '..', '..', 'tools', 'lib-test-parent-watchdog.js');

test('installParentDeathWatchdog({ unref: false }) exits the process once its parent is gone', async () => {
  // A leaf process that installs the SAME watchdog the runners use (unref:false,
  // matching what both runners now pass) and otherwise just idles -- proving the
  // fix's own mechanism, independent of either runner's spawnSync architecture.
  //
  // The parent is killed only after the leaf has ARMED (it reports "armed"): this unguarded
  // `node -e` parent never names itself as a spawner, so a parent killed before the leaf
  // loads leaves no portable signal on Linux -- the leaf starts already reparented to the
  // `systemd --user` subreaper, not pid 1. That orphaned-before-load race is covered with a guarded spawner by
  // tests-integration/parent-watchdog-orphan-at-start.test.js.
  const leafScript = `
    require(${JSON.stringify(WATCHDOG_LIB)}).installParentDeathWatchdog({ label: 'leaf-test', unref: false });
    process.stdout.write('armed\\n');
    setInterval(() => {}, 1000);
  `;
  const parentScript = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(leafScript)}], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, CTM_TEST_PARENT_WATCHDOG_MS: '200' },
    });
    child.stdout.once('data', () => process.stdout.write(String(child.pid) + '\\n'));
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ['-e', parentScript], { stdio: ['ignore', 'pipe', 'inherit'] });
  const leafPid = await new Promise((resolve) => {
    let buf = '';
    parent.stdout.on('data', (d) => { buf += d; const m = buf.match(/(\d+)\n/); if (m) resolve(Number(m[1])); });
  });
  assert.ok(leafPid > 0);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(leafPid), true, 'precondition: leaf process is running');
  parent.kill('SIGKILL');
  // EVENT: wait on the state the assertion reads (the leaf is gone), with the
  // default hang guard instead of a 3 s poll deadline — the kill is a real terminal event.
  await waitFor(() => alive(leafPid) === false, { label: 'parent-death watchdog exits the leaf process' });
  assert.equal(alive(leafPid), false, 'the watchdog must exit the leaf process once its parent is gone');
});
