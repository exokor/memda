'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeShellCommand, initParser } = require('../tools/shell-analyzer');
const { buildToolPermissionRequests } = require('../coding/permission-service');
const { clearShellPolicyCaches } = require('../tools/shell-policy');

test('unlisted executable produces an ask reason under its basename', async () => {
  await initParser();
  // Isolate HOME: resolveShellPolicy() folds every executable under
  // ~/.memda/bin into the allowlist (see shell-policy.js memdaBinHeads()).
  // On hosts that have installed the `gws` CLI, the real ~/.memda/bin
  // contains a `gws` executable, which would silently promote this exact
  // example command out of "unlisted" and make the test host-dependent.
  // Point HOME at an empty scratch dir so the allowlist reflects only the
  // built-in list, matching what this test actually claims to verify.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-shell-ask-home-'));
  fs.mkdirSync(path.join(home, '.memda', 'bin'), { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  clearShellPolicyCaches();
  try {
    const analysis = await analyzeShellCommand('/opt/custom/bin/gws docs create', process.cwd());
    assert.equal(analysis.denied, false);
    assert.match(analysis.askReason, /^gws is not in the built-in allowlist$/);
    const [request] = await buildToolPermissionRequests('run_shell', {
      command: '/opt/custom/bin/gws docs create',
    }, { cwd: process.cwd(), projectRoot: process.cwd() });
    assert.match(request.check.askReason, /gws/);
    assert.match(request.metadata.approvalMessage, /Memda wants to run gws/);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    clearShellPolicyCaches();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('destructive executable escalates to an ask instead of a hard deny', async () => {
  await initParser();
  const analysis = await analyzeShellCommand('rm -rf /tmp/example', process.cwd());
  assert.equal(analysis.denied, false);
  assert.equal(analysis.allowed, false);
  assert.equal(analysis.destructiveAsk, 'rm');
  assert.match(analysis.askReason, /destructive/);
});
