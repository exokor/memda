'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { injectCodexSandboxArgs, _hasOwnPolicy } = require('../lib/codex-sandbox-args');

describe('injectCodexSandboxArgs', () => {
  test('disabled → args untouched', () => {
    const r = injectCodexSandboxArgs(['resume', 'abc'], { enabled: false });
    assert.deepEqual(r.args, ['resume', 'abc']);
    assert.equal(r.injected, false);
  });

  test('enabled + no policy → prepends sandbox + approval flags before the subcommand', () => {
    const r = injectCodexSandboxArgs(['resume', 'abc'], { enabled: true });
    assert.deepEqual(r.args, ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', 'resume', 'abc']);
    assert.equal(r.injected, true);
  });

  test('fresh session (empty args) → just the flags', () => {
    const r = injectCodexSandboxArgs([], { enabled: true });
    assert.deepEqual(r.args, ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request']);
  });

  test('honors custom mode/policy', () => {
    const r = injectCodexSandboxArgs([], { enabled: true, sandboxMode: 'read-only', approvalPolicy: 'untrusted' });
    assert.deepEqual(r.args, ['--sandbox', 'read-only', '--ask-for-approval', 'untrusted']);
  });

  test('does NOT override an explicit operator policy', () => {
    for (const own of [
      ['-s', 'read-only'],
      ['--sandbox', 'danger-full-access'],
      ['-a', 'never'],
      ['--ask-for-approval', 'untrusted'],
      ['--full-auto'],
      ['--dangerously-bypass-approvals-and-sandbox'],
      ['-c', 'sandbox_mode=read-only'],
      ['-c', 'approval_policy=never'],
    ]) {
      const r = injectCodexSandboxArgs(own, { enabled: true });
      assert.equal(r.injected, false, `should skip when args carry ${own.join(' ')}`);
      assert.deepEqual(r.args, own);
    }
  });
});

describe('_hasOwnPolicy', () => {
  test('detects sandbox/approval/bypass flags and -c config overrides', () => {
    assert.equal(_hasOwnPolicy(['-s', 'read-only']), true);
    assert.equal(_hasOwnPolicy(['--ask-for-approval', 'never']), true);
    assert.equal(_hasOwnPolicy(['--yolo']), true);
    assert.equal(_hasOwnPolicy(['sandbox_mode=workspace-write']), true);
    assert.equal(_hasOwnPolicy(['resume', 'abc']), false);
    assert.equal(_hasOwnPolicy([]), false);
  });
});
