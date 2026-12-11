'use strict';

// The
// pure table for `sshPoolMemberTarget` — the tokeniser behind `hub_exec`'s ssh refusal. No I/O, no
// session, no CTM: every row is command text in, matched pool-member name out.

const test = require('node:test');
const assert = require('node:assert/strict');

const { sshPoolMemberTarget } = require('../memory/hub-ssh-pool-member');

const NAMES = ['M', 'L-box', 'H'];

test('an ssh whose destination is a known pool member returns that member', () => {
  const rows = [
    // The shape that caused the incident: a bare display name behind a quoted remote command.
    ["ssh M 'git -C ~/src/tools rev-parse main'", 'M'],
    // Options that take a value (attached and detached), a `user@` prefix, and a quoted `&&`.
    ["ssh -o ConnectTimeout=5 -o BatchMode=yes user@m 'cd x && git log'", 'M'],
    // A separator starts a new simple command, and the program may be a path (case-insensitive match).
    ['cd /tmp; /usr/bin/ssh -p 22 m uptime', 'M'],
    // Leading VAR=value assignment plus `timeout <n>`, and a combined no-value flag (`-tt`).
    ['FOO=1 timeout 5 ssh -tt l-box', 'L-box'],
    // `&&`, an `ssh://` URL, a port, and a case-insensitive name.
    ['git fetch && ssh ssh://user@H:2222 ls', 'H'],
  ];
  for (const [command, expected] of rows) {
    assert.equal(sshPoolMemberTarget(command, NAMES), expected, command);
  }
});

test('an ssh that is not a pool member (or is not really an ssh) is left alone', () => {
  const rows = [
    'ssh github.com',
    'echo ssh M',
    'echo "ssh M"',
    'git ls-remote ssh://git@github.com/x',
    'sshfs M:/ x',
    'ssh -J M other-host', // -J takes a value: the destination is other-host
  ];
  for (const command of rows) {
    assert.equal(sshPoolMemberTarget(command, NAMES), null, command);
  }
});

test('non-string or empty input answers null and never throws', () => {
  for (const value of [undefined, null, 42, {}, [], '', '   ', '\n;&&|()']) {
    assert.equal(sshPoolMemberTarget(value, NAMES), null, JSON.stringify(value));
  }
  // No known names means nothing to compare against — including a malformed/absent roster.
  assert.equal(sshPoolMemberTarget('ssh M', []), null);
  assert.equal(sshPoolMemberTarget('ssh M', null), null);
  assert.equal(sshPoolMemberTarget('ssh M', 'M'), null, 'a non-array roster is not a roster');
  assert.equal(sshPoolMemberTarget('ssh M', ['', '   ', null]), null, 'blank names are skipped');
});

test('the matching ENTRY is returned, so the caller keeps the member\'s own spelling', () => {
  assert.equal(sshPoolMemberTarget('ssh alpha-box', ['Alpha-Box', 'Other']), 'Alpha-Box');
  assert.equal(sshPoolMemberTarget('ssh Other', ['Alpha-Box', 'Other']), 'Other');
  // Two invocations: the first matching one wins, and a trailing one without a destination is fine.
  assert.equal(sshPoolMemberTarget('ssh nope && ssh alpha-box && timeout', ['Alpha-Box']), 'Alpha-Box');
});
