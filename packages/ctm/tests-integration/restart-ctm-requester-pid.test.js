'use strict';
// @test-inputs: ../bin/restart-ctm.sh ../bin/restart-ledger-append.js ../lib/restart-ledger.js ../lib/lifecycle-journal.js ../lib/data-dir.js ../lib/env-flags.js ../../../tools/lib-env-flags-core.js

// A script-invoked restart
// must be NAMEABLE -- its row carries a numeric pid and the first 200 chars of the command that ran
// the script, and its `script` action.
//
// SAFETY: the script runs from a throwaway fixture copy and its API call reaches a STUB HTTP server on
// a LEASED, non-primary port (CTM_PORT is set to it). The script never reaches the primary (3456):
// `uname`/`systemctl` are shadowed on PATH, and no real CTM is involved. Closes the stub server after.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { binScript, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
const { pickPortNumber } = require('../tests/helpers/server-fixture');

const CTM_ROOT = path.join(__dirname, '..');
const REAL_SCRIPT = path.join(CTM_ROOT, 'bin', 'restart-ctm.sh');
const REAL_LEDGER_APPEND = path.join(CTM_ROOT, 'bin', 'restart-ledger-append.js');
const LIB_FILES = ['restart-ledger.js', 'lifecycle-journal.js', 'data-dir.js', 'env-flags.js'];
const REPO_ROOT = resolveRepoRootByBinDir(__dirname);
const REAL_ENV_FLAGS_CORE = binScript('lib-env-flags-core.js', __dirname);
const CTM_PKG_REL = path.relative(REPO_ROOT, CTM_ROOT);
const ENV_FLAGS_CORE_REL = path.relative(REPO_ROOT, REAL_ENV_FLAGS_CORE);

let PORT;
let server;
const seen = [];

function writeExec(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-ctm-pid-'));
  writeExec(path.join(root, CTM_PKG_REL, 'bin', 'restart-ctm.sh'), fs.readFileSync(REAL_SCRIPT, 'utf8'));
  fs.copyFileSync(REAL_LEDGER_APPEND, path.join(root, CTM_PKG_REL, 'bin', 'restart-ledger-append.js'));
  fs.mkdirSync(path.join(root, CTM_PKG_REL, 'lib'), { recursive: true });
  for (const file of LIB_FILES) {
    fs.copyFileSync(path.join(CTM_ROOT, 'lib', file), path.join(root, CTM_PKG_REL, 'lib', file));
  }
  fs.mkdirSync(path.dirname(path.join(root, ENV_FLAGS_CORE_REL)), { recursive: true });
  fs.copyFileSync(REAL_ENV_FLAGS_CORE, path.join(root, ENV_FLAGS_CORE_REL));
  const stubBin = path.join(root, 'stub-bin');
  // Only uname/systemctl are shadowed: curl must stay REAL so the script really talks to the stub
  // server on the leased port. uname=Linux keeps this off the macOS provisioning branch.
  writeExec(path.join(stubBin, 'uname'), '#!/bin/bash\nprintf \'%s\\n\' Linux\n');
  writeExec(path.join(stubBin, 'systemctl'), '#!/bin/bash\nexit 0\n');
  writeExec(path.join(stubBin, 'launchctl'), '#!/bin/bash\nexit 1\n');
  return { root, stubBin };
}

before(async () => {
  PORT = await pickPortNumber();
  server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.method === 'POST' && req.url.startsWith('/api/restart/ctm')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, restart_id: 'restart-stub-1' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    // Listen on ALL interfaces (no host arg): the script's curl uses `localhost`, which may resolve to
    // ::1, so binding 127.0.0.1 alone would refuse it and spin the script's 120 s health wait.
    server.listen(PORT, resolve);
  });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test('a script restart row carries a numeric pid, a parentCommand and action=script', async () => {
  assert.notEqual(PORT, 3456, 'the leased port must never be the primary');
  const fx = makeFixture();
  const ledgerPath = path.join(fx.root, 'restart-ledger.jsonl');
  // Spawn ASYNC: the stub server runs in THIS process, so a synchronous exec would block the event
  // loop and the script's health poll could never be answered.
  const child = spawn('bash', [path.join(fx.root, CTM_PKG_REL, 'bin', 'restart-ctm.sh')], {
    env: {
      PATH: `${fx.stubBin}:${process.env.PATH}`,
      HOME: fx.root,
      CTM_PORT: String(PORT),
      CTM_SKIP_DEPS_PREFLIGHT: '1',
      CTM_RESTART_LEDGER_PATH: ledgerPath,
      USER: 'pid-test-requester',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`script did not finish:\n${out}`)); }, 30_000);
    child.once('error', reject);
    child.once('close', (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.equal(code, 0, `script exit code; output:\n${out}`);
  assert.match(out, /CTM server is back up/, `script output:\n${out}`);
  assert.ok(seen.some((s) => s.startsWith('POST /api/restart/ctm')), `the stub server saw the API call: ${JSON.stringify(seen)}`);
  assert.ok(!seen.some((s) => s.includes(':3456')), 'the script never reached the primary port');

  const rows = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const scriptRow = rows.find((r) => r.method === 'script-api');
  assert.ok(scriptRow, `expected a script-api row: ${JSON.stringify(rows)}`);
  assert.ok(Number.isSafeInteger(scriptRow.requester.pid) && scriptRow.requester.pid > 0, `numeric pid: ${JSON.stringify(scriptRow.requester)}`);
  assert.equal(typeof scriptRow.requester.parentCommand, 'string');
  assert.ok(scriptRow.requester.parentCommand.length > 0 && scriptRow.requester.parentCommand.length <= 200, `bounded non-empty parentCommand: ${JSON.stringify(scriptRow.requester.parentCommand)}`);
  assert.equal(scriptRow.requester.action, 'script');
  fs.rmSync(fx.root, { recursive: true, force: true });
});
