'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../tests/helpers/server-fixture');

const ROOT = path.join(__dirname, '..');

function spawnNode(args, env) {
  return spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// The CTM_CI_SOAK opt-in gate is gone -- this soak now
// lives in the non-gating tests-slow/ bench lane, where naming it is the opt-in.
test('CI event-loop soak gate boots its own isolated instance', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ci-soak-'));
  // Boots via the shared server-fixture on the port the
  // scheduler leased for this file (never Math.random() a port). Fresh
  // isolated databases run the complete migration set before the listener is
  // opened, so slow CI disks need a generous ready budget.
  const server = await startServer({
    dataDir,
    env: {
      CTM_ASSERT_NO_MAIN_WRITES: '1',
      CTM_EXIT_IF_ORPHANED: '1',
    },
  });
  try {
    const soak = spawnNode([path.join(ROOT, 'tests', 'event-loop-soak.js')], {
      CTM_TEST_PORT: String(server.port),
      SOAK_SECONDS: process.env.SOAK_SECONDS || '5',
      SOAK_SESSIONS: process.env.SOAK_SESSIONS || '1',
    });
    let out = '';
    soak.stdout.on('data', d => { out += d.toString(); });
    soak.stderr.on('data', d => { out += d.toString(); });
    const code = await new Promise(resolve => soak.on('exit', resolve));
    assert.equal(code, 0, out);
    assert.match(out, /SOAK PASS|SKIP:/);
  } finally {
    await server.stop();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});
