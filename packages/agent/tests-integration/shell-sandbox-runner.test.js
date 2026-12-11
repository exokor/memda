'use strict';

// End-to-end: with MEMDA_SHELL_SANDBOX on, runShell executes commands CONTAINED — writes
// are bounded to the workspace (an escape write fails), unlisted commands still run, and a
// denylisted command is refused (not sandboxed). Gated on macOS + sandbox-exec.
//
// Note: runShell reports a non-zero exit in its RESULT ({ stderr, exitCode }) rather than
// rejecting, so containment is asserted via the result + the (absent) escape file.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { sandboxAvailable, resolveSandboxFilesystemPolicy } = require('../coding/shell-sandbox');
const { runShell } = require('../tools/local-tools');

const MAC_SBX = process.platform === 'darwin' && sandboxAvailable();

function withFlag(value, fn) {
  const prev = process.env.MEMDA_SHELL_SANDBOX;
  if (value === null) delete process.env.MEMDA_SHELL_SANDBOX;
  else process.env.MEMDA_SHELL_SANDBOX = value;
  return Promise.resolve().then(fn).finally(() => {
    if (prev === undefined) delete process.env.MEMDA_SHELL_SANDBOX;
    else process.env.MEMDA_SHELL_SANDBOX = prev;
  });
}

test('runShell: an unlisted command runs inside the sandbox', async (t) => {
  if (!MAC_SBX) { t.skip('darwin-only: asserts macOS Seatbelt (sandbox-exec) behaviour'); return; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbxrun-'));
  try {
    // sw_vers is not on the shell allowlist; with the sandbox on it runs contained.
    const res = await withFlag('1', () => runShell({ command: 'sw_vers', cwd: work }));
    assert.match(String(res.stdout || ''), /ProductName|macOS|Mac OS/i, 'unlisted command produced output');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('runShell: under the sandbox, writes are contained to the workspace', async (t) => {
  if (!MAC_SBX) { t.skip('darwin-only: asserts macOS Seatbelt (sandbox-exec) behaviour'); return; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbxrun-'));
  // The escape target must sit OUTSIDE every writable root the sandbox will grant for this
  // cwd. $HOME is NOT such a place any more: tools/lib-test-env.js puts HOME under the run's
  // tmp root, and defaultWritableRoots() always grants os.tmpdir() — so the old
  // os.homedir()-based target was INSIDE the sandbox under the hermetic runner and this test
  // failed on a false premise (it only passed when run standalone against the real $HOME).
  // Ask the module for the roots it will actually apply, and assert the premise before
  // asserting the containment it is supposed to prove.
  const policy = resolveSandboxFilesystemPolicy(work);
  const escape = path.join(__dirname, `memda-sbxrun-escape-${Date.now()}`);
  const escapeReal = path.resolve(escape);
  assert.ok(
    !policy.writableRoots.some((root) => escapeReal === root || escapeReal.startsWith(`${root}${path.sep}`)),
    `test premise broken: escape target ${escapeReal} is inside a writable root (${policy.writableRoots.join(', ')})`,
  );
  try {
    await withFlag('1', async () => {
      // write inside cwd → allowed
      const inside = await runShell({ command: 'touch ok.txt', cwd: work });
      assert.ok(fs.existsSync(path.join(work, 'ok.txt')), 'write inside cwd succeeded');
      assert.ok(!inside.exitCode, 'inside write exited 0');

      // write outside cwd ($HOME) → blocked by the sandbox: non-zero exit, file not created
      const outside = await runShell({ command: `touch ${escape}`, cwd: work });
      assert.ok(!fs.existsSync(escape), 'escape write was blocked');
      assert.ok(outside.exitCode || /not permitted|denied/i.test(String(outside.stderr || '')),
        'escape write reported failure');
    });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    try { fs.rmSync(escape, { force: true }); } catch {}
  }
});

test('runShell: a denylisted command is refused even with the sandbox on', async (t) => {
  if (!MAC_SBX) { t.skip('darwin-only: asserts macOS Seatbelt (sandbox-exec) behaviour'); return; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sbxrun-'));
  try {
    // sudo is on the denylist → maybeSandboxShellArgv returns null → the static gate refuses it.
    await withFlag('1', () =>
      assert.rejects(() => runShell({ command: 'sudo echo nope', cwd: work }), /not allowed|denied|sudo/i,
        'denylisted command is refused, not sandboxed'));
    // ...even when hidden behind a benign clause (every clause head is checked).
    await withFlag('1', () =>
      assert.rejects(() => runShell({ command: 'echo ok && sudo rm -rf /tmp/x', cwd: work }), /not allowed|denied|sudo|rm/i,
        'a denylisted clause anywhere in the command is refused'));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
