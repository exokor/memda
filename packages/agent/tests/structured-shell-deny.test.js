'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runShell } = require('../tools/local-tools');
const { structuredShellDenial } = require('../tools/shell-denial');

function assertGrantGate(value) {
  assert.equal(value.code, 'MEMDA_SHELL_GRANT_GATE');
  assert.equal(value.class, 'grant_gate');
  assert.equal(value.grant_reason, 'no_grant');
  assert.match(value.askReason, /authorization is incomplete/i);
  assert.equal(value.command_head, 'definitely-unlisted-command');
  assert.deepEqual(value.approval_options, ['allow_once', 'deny']);
}

test('structured denial presents an absolute executable as its basename', () => {
  const denial = structuredShellDenial({ command: '/Users/example/.memda/bin/gws sheets get abc' });
  assert.equal(denial.command_head, 'gws');
  assert.match(denial.approval_options[1].label, /gws \*/);
  assert.doesNotMatch(denial.approval_options[1].label, /Users/);
});

test('foreground unlisted command names the missing execution grant', async () => {
  await assert.rejects(
    runShell({ command: 'definitely-unlisted-command --flag', cwd: '/tmp' }),
    (error) => { assertGrantGate(error); return true; },
  );
});

test('background unlisted command names the missing execution grant', async () => {
  const result = await runShell({ command: 'definitely-unlisted-command --flag', cwd: '/tmp', background: true });
  assert.equal(result.ok, false);
  assertGrantGate(result);
});
