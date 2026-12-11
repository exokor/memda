'use strict';

// Unit coverage for lib/approval-temp-root.js.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const os = require('os');

const { isTempRootPrefix } = require('../lib/approval-temp-root');

describe('isTempRootPrefix', () => {
  it('is false for an ordinary project-scoped command', () => {
    assert.equal(isTempRootPrefix('ls -la /Users/example/ws/project'), false);
  });

  it('is false for a command with no absolute path at all', () => {
    assert.equal(isTempRootPrefix('git status --short'), false);
  });

  it('is true when the command targets /tmp', () => {
    assert.equal(isTempRootPrefix('rm -rf /tmp/scratch-1234'), true);
  });

  it('is true when the command targets /private/tmp', () => {
    assert.equal(isTempRootPrefix('cat /private/tmp/build.log'), true);
  });

  it('is true when the command targets /var/folders', () => {
    assert.equal(isTempRootPrefix('ls /var/folders/xy/abc123/T/foo'), true);
  });

  it('is true when the command targets $TMPDIR', () => {
    const custom = '/Users/example/.custom-tmp';
    assert.equal(isTempRootPrefix(`cat ${custom}/out.txt`, { TMPDIR: custom }), true);
  });

  it('is true when the command targets os.tmpdir()', () => {
    const tmp = os.tmpdir().replace(/\/+$/, '');
    assert.equal(isTempRootPrefix(`ls ${tmp}/foo`, {}), true);
  });

  it('skips leading env-assignment tokens before scanning for the temp path', () => {
    // The env assignment's own RHS is not a temp path; the real exec is.
    assert.equal(isTempRootPrefix('PATH=/usr/bin:/bin node script.js'), false);
    assert.equal(isTempRootPrefix('FOO=1 cat /tmp/x'), true);
  });

  it('matches a temp-root path anywhere in the command, not only the head', () => {
    assert.equal(isTempRootPrefix('git diff -- /tmp/patch.diff'), true);
  });

  it('does not false-positive on a non-temp path that merely starts similarly', () => {
    assert.equal(isTempRootPrefix('ls /tmpfoo/bar'), false);
    assert.equal(isTempRootPrefix('ls /private/tmpx'), false);
  });

  it('is false for an empty or non-string command', () => {
    assert.equal(isTempRootPrefix(''), false);
    assert.equal(isTempRootPrefix(undefined), false);
    assert.equal(isTempRootPrefix(null), false);
  });

  it('is pure — repeated calls with the same input return the same result and touch no fs', () => {
    const cmd = 'rm -rf /tmp/a';
    assert.equal(isTempRootPrefix(cmd), isTempRootPrefix(cmd));
  });

  // Quoted paths, a literal unexpanded $TMPDIR token,
  // and a temp path hidden inside an assignment/flag VALUE (not just the
  // post-assignment argv) must all be detected — one positive row paired
  // with a matching negative row per case.
  describe('quoted paths, literal $TMPDIR, and assignment-value scanning (table)', () => {
    const cases = [
      // --- (a) quoted paths, including a space inside the quotes ---
      ['double-quoted /tmp path with a space', 'rm -rf "/tmp/my file"', true],
      ['single-quoted /tmp path with a space', "rm -rf '/tmp/my file'", true],
      ['double-quoted /private/tmp path with a space', 'cat "/private/tmp/build log.txt"', true],
      ['quoted non-temp path is NOT a temp root', 'rm -rf "/Users/example/my file"', false],
      // --- (b) a literal unexpanded $TMPDIR / ${TMPDIR} token ---
      ['literal $TMPDIR token', 'cat $TMPDIR/out.txt', true],
      ['literal ${TMPDIR} token (braced)', 'cat ${TMPDIR}/out.txt', true],
      ['bare $TMPDIR with nothing after it', 'echo $TMPDIR', true],
      ['a different var that merely starts with TMPDIR is NOT a match', 'echo $TMPDIRECTORY', false],
      ['a different var name is NOT a match', 'echo $TMPDIR_OTHER', false],
      // --- (c) a temp path inside an assignment/flag VALUE ---
      ['TMPDIR=/tmp/x as a leading env assignment value', 'TMPDIR=/tmp/x mytool', true],
      ['a temp path inside a --flag=value argument', 'mytool --out=/tmp/x', true],
      ['a temp path inside a --flag=value argument (long form)', 'rsync --log-file=/private/tmp/rsync.log src dst', true],
      // --- negative controls (must NOT match) ---
      ['a non-temp path that merely starts similarly is NOT a temp root', 'ls /tmpfoo/x', false],
      ['a --flag=value pointing outside any temp root is NOT a temp root', 'mytool --out=/Users/example/ws/project/out', false],
    ];
    for (const [label, command, expected] of cases) {
      it(`${expected ? 'IS' : 'is NOT'} a temp root: ${label} ("${command}")`, () => {
        assert.equal(isTempRootPrefix(command), expected);
      });
    }
  });
});
