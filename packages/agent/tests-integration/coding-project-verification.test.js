'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  detectVerificationHooks,
  runVerificationHooks,
  adaptProjectVerificationResult,
} = require('../coding/project-verification');

function project() { return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-verify-')); }

test('production verification adapter never promotes compact pass or failure evidence', () => {
  for (const pass of [true, false]) {
    const result = adaptProjectVerificationResult({ configured: true, pass, hooks: [] }, {
      verificationApplicability: { required: true },
      workspaceRevision: 7,
    });
    assert.deepEqual(result, {
      required: true,
      status: 'not_run',
      reason: 'no_safe_verifier',
      planId: null,
      workspaceRevision: 7,
      checks: [],
    });
  }
  assert.deepEqual(adaptProjectVerificationResult({ configured: false, pass: true }, {
    verificationApplicability: { required: false },
    workspaceRevision: 8,
  }), {
    required: false,
    status: 'not_run',
    reason: 'not_required',
    planId: null,
    workspaceRevision: 8,
    checks: [],
  });
});

test('detectVerificationHooks prefers explicit project commands and supports opt-out', () => {
  const cwd = project();
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js', lint: 'node lint.js' } }));
  assert.deepEqual(detectVerificationHooks(cwd, { verifyHooks: ['node custom.js'] }).map((hook) => hook.command), ['node custom.js']);
  assert.deepEqual(detectVerificationHooks(cwd, { verify: false }), []);
  assert.deepEqual(detectVerificationHooks(cwd).map((hook) => hook.name), ['test', 'lint']);
});

test('detectVerificationHooks rejects external policy symlinks and records contained provenance', () => {
  const cwd = project();
  const outside = project();
  fs.mkdirSync(path.join(cwd, '.memda', 'hooks'), { recursive: true });
  const externalHook = path.join(outside, 'verify');
  fs.writeFileSync(externalHook, '#!/bin/sh\nexit 0\n');
  fs.symlinkSync(externalHook, path.join(cwd, '.memda', 'hooks', 'verify'));
  assert.throws(() => detectVerificationHooks(cwd), /hook.*escapes|escapes.*hook/i);

  fs.unlinkSync(path.join(cwd, '.memda', 'hooks', 'verify'));
  const localHook = path.join(cwd, '.memda', 'hooks', 'verify');
  fs.writeFileSync(localHook, '#!/bin/sh\nexit 0\n');
  const [hook] = detectVerificationHooks(cwd);
  assert.equal(hook.sourcePath, fs.realpathSync(localHook));

  fs.unlinkSync(localHook);
  const externalConfig = path.join(outside, 'config.json');
  fs.writeFileSync(externalConfig, JSON.stringify({ verification: { commands: ['node external.js'] } }));
  fs.symlinkSync(externalConfig, path.join(cwd, '.memda', 'config.json'));
  assert.throws(() => detectVerificationHooks(cwd), /config.*escapes|escapes.*config/i);

  fs.unlinkSync(path.join(cwd, '.memda', 'config.json'));
  fs.symlinkSync(path.join(outside, 'missing-verify'), path.join(cwd, '.memda', 'hooks', 'verify'));
  assert.throws(() => detectVerificationHooks(cwd), /hook.*resolve|regular file/i);
});

test('timed out verifier returns schema-valid not_run/interrupted facts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await runVerificationHooks({
    cwd: root,
    // The hook sleeps 3 600 s, so the child can never exit on its own: only the
    // production kill timer (an execFile `timeout`, not patchable by mock
    // timers) can settle the command, and `timedOut === true` below is the
    // timer's own fact.
    hooks: [{ name: 'slow', command: 'node -e "setTimeout(() => {}, 3600000)"', source: 'test' }],
    /* timing-keep: one-sided — the hook child sleeps 3600 s, so the competing child-exit event cannot happen before the 10 ms production kill timer */
    timeoutMs: 10,
  });
  assert.equal(result.status, 'not_run');
  assert.equal(result.reason, 'interrupted');
  assert.equal(result.checks[0].status, 'not_run');
  assert.equal(result.checks[0].timedOut, true);
});

test('runVerificationHooks stops on the first failure and keeps execution evidence', async () => {
  const cwd = project();
  const result = await runVerificationHooks({ cwd, hooks: [
    { name: 'pass', command: 'printf passed' },
    { name: 'fail', command: 'printf failed >&2; exit 7' },
    { name: 'never', command: 'exit 0' },
  ] });
  assert.equal(result.configured, true);
  assert.equal(result.pass, false);
  assert.equal(result.hooks.length, 2);
  assert.equal(result.hooks[0].stdout, 'passed');
  assert.equal(result.hooks[1].exitCode, 7);
  assert.match(result.detail, /fail failed/);
  assert.equal(result.checks.length, 2);
  assert.equal(result.checks[1].command, 'printf failed >&2; exit 7');
  assert.equal(result.checks[1].projectRoot, fs.realpathSync(cwd));
  assert.equal(result.checks[1].status, 'failed');
  assert.equal(result.checks[1].outputDigest, crypto.createHash('sha256')
    .update(JSON.stringify({ stderr: 'failed', stdout: '' })).digest('hex'));
  assert.match(result.checks[1].resultRef, /^verification_result_[0-9a-f]{24}$/);
});

test('runVerificationHooks is an honest no-op when the project has no hook', async () => {
  const result = await runVerificationHooks({ cwd: project() });
  assert.equal(result.configured, false);
  assert.equal(result.pass, null);
  assert.equal(result.required, true);
  assert.equal(result.status, 'not_run');
  assert.equal(result.reason, 'no_safe_verifier');
  assert.match(result.detail, /not verified/i);
});
