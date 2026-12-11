'use strict';

// Incident: eight `node --test` children (title "ctm-test owner=pid-N") kept
// spinning at 100% CPU for up to 2h40m after their runner was SIGKILLed by a tool-call
// timeout — a dead runner cannot kill its children, so the CHILD must notice the parent is
// gone. tests/env-guard.js is --require'd into every test child, so the watchdog lives there:
// an unref'd poll that exits the process once it has been re-parented (ppid became 1 or
// changed). This test spawns a child with the preload, kills the intermediate parent, and
// asserts the grandchild exits on its own within the watchdog interval.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { waitFor } = require('../../../tools/wait-for');

const ENV_GUARD = path.join(__dirname, '..', 'tests', 'env-guard.js');

test('a test child exits by itself when its parent process dies (parent-death watchdog)', async () => {
  // Intermediate parent: spawns a grandchild with the env-guard preload that would otherwise
  // live forever (a never-resolving keepalive), prints the grandchild pid, then idles.
  const parentScript = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['--require', ${JSON.stringify(ENV_GUARD)}, '-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: { ...process.env, CTM_TEST_PARENT_WATCHDOG_MS: '200' } });
    process.stdout.write(String(child.pid) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ['-e', parentScript], { stdio: ['ignore', 'pipe', 'inherit'] });
  const grandchildPid = await new Promise((resolve) => {
    let buf = '';
    parent.stdout.on('data', (d) => { buf += d; const m = buf.match(/(\d+)\n/); if (m) resolve(Number(m[1])); });
  });
  assert.ok(grandchildPid > 0);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(grandchildPid), true, 'precondition: grandchild is running');
  parent.kill('SIGKILL');
  // The wait ends on the watchdog's own exit; the hang guard (no timeoutMs) bounds a watchdog
  // that never fires, instead of a 5 s deadline that turns a loaded host into a verdict.
  await waitFor(() => !alive(grandchildPid), { label: `grandchild ${grandchildPid} exits after its parent is killed` });
  assert.equal(alive(grandchildPid), false, 'grandchild must exit once its parent is gone (would spin forever on the old env-guard)');
});
