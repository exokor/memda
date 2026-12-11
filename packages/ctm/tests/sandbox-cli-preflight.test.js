'use strict';

// For packages/ctm/lib/sandbox-cli-preflight.js -- the contract: a real claude runs sandboxed
// only if `claude auth status --json` already says loggedIn === true.
//
// No test here runs the real `claude`: every binary is a script written into a fs.mkdtempSync dir
// (removed in after()) and reached through an explicit `claudeBin` or a PATH that contains
// nothing else. Pure logic + fixture files, so this file belongs to the unit tier.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SandboxCliUnauthenticatedError,
  assertClaudeAuthenticated,
} = require('../lib/sandbox-cli-preflight');

const tempDirs = [];

function mktemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// A fake `claude` whose only job is to print one line and exit.
function writeFakeClaude(dir, name, script) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function jsonFake(dir, name, payload) {
  return writeFakeClaude(dir, name, `printf '%s\\n' '${JSON.stringify(payload)}'`);
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// the refusal / acceptance table
// ---------------------------------------------------------------------------

test('loggedIn:false throws SandboxCliUnauthenticatedError', async () => {
  const dir = mktemp('ctm-fake-claude-');
  const bin = jsonFake(dir, 'claude', { loggedIn: false });

  await assert.rejects(
    () => assertClaudeAuthenticated({ env: { PATH: dir }, claudeBin: bin }),
    (error) => {
      assert.ok(error instanceof SandboxCliUnauthenticatedError);
      assert.equal(error.code, 'sandbox_cli_unauthenticated');
      assert.equal(error.reason, 'not_logged_in');
      assert.equal(error.claudeBin, bin);
      return true;
    },
  );
});

test('loggedIn:true resolves { loggedIn, authMethod }', async () => {
  const dir = mktemp('ctm-fake-claude-');
  const bin = jsonFake(dir, 'claude', { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' });

  const status = await assertClaudeAuthenticated({ env: { PATH: dir }, claudeBin: bin });
  assert.deepEqual(status, { loggedIn: true, authMethod: 'claude.ai' });
});

test('non-JSON output throws', async () => {
  const dir = mktemp('ctm-fake-claude-');
  const bin = writeFakeClaude(dir, 'claude', "echo 'not json at all'");

  await assert.rejects(
    () => assertClaudeAuthenticated({ env: { PATH: dir }, claudeBin: bin }),
    (error) => {
      assert.ok(error instanceof SandboxCliUnauthenticatedError);
      assert.equal(error.reason, 'non_json');
      return true;
    },
  );
});

test('a non-zero exit throws even when stdout looks logged in', async () => {
  const dir = mktemp('ctm-fake-claude-');
  const bin = writeFakeClaude(dir, 'claude', "printf '%s\\n' '{\"loggedIn\":true}'\nexit 3");

  await assert.rejects(
    () => assertClaudeAuthenticated({ env: { PATH: dir }, claudeBin: bin }),
    (error) => {
      assert.ok(error instanceof SandboxCliUnauthenticatedError);
      assert.equal(error.reason, 'exit_status');
      assert.equal(error.status, 3);
      return true;
    },
  );
});

test('a hung claude is bounded by timeoutMs and throws', async () => {
  const dir = mktemp('ctm-fake-claude-');
  // `/bin/sleep` by absolute path: the sandbox PATH for this fixture is the fixture dir alone.
  const bin = writeFakeClaude(dir, 'claude', 'exec /bin/sleep 30');

  // The 500 ms ceiling must fire, so the reason is 'timeout' -- if the call ever ran to the
  // fixture's own 30 s sleep the file would hang and this assertion would never be reached.
  await assert.rejects(
    () => assertClaudeAuthenticated({ env: { PATH: dir }, claudeBin: bin, timeoutMs: 500 }),
    (error) => {
      assert.ok(error instanceof SandboxCliUnauthenticatedError);
      assert.equal(error.reason, 'timeout');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// binary resolution + env plumbing
// ---------------------------------------------------------------------------

test('claudeBin defaults to the first claude on env.PATH', async () => {
  const dir = mktemp('ctm-fake-claude-');
  jsonFake(dir, 'claude', { loggedIn: true, authMethod: 'claude.ai' });

  const status = await assertClaudeAuthenticated({ env: { PATH: dir } });
  assert.equal(status.loggedIn, true);
});

test('no claude on the sandbox PATH refuses without spawning anything', async () => {
  const empty = mktemp('ctm-empty-path-');

  await assert.rejects(
    () => assertClaudeAuthenticated({ env: { PATH: empty } }),
    (error) => {
      assert.ok(error instanceof SandboxCliUnauthenticatedError);
      assert.equal(error.reason, 'claude_binary_not_found');
      return true;
    },
  );
});

test('the preflight passes the sandbox env through to the CLI', async () => {
  const dir = mktemp('ctm-fake-claude-');
  // Echoes the sandbox-only variable back as authMethod, so a swallowed env would fail here.
  const bin = writeFakeClaude(
    dir,
    'claude',
    'printf \'{"loggedIn":true,"authMethod":"%s"}\\n\' "$CTM_SANDBOX_TRIPWIRE_LOG"',
  );

  const status = await assertClaudeAuthenticated({
    env: { PATH: dir, CTM_SANDBOX_TRIPWIRE_LOG: '/tmp/ctm-sandbox-marker.jsonl' },
    claudeBin: bin,
  });
  assert.equal(status.authMethod, '/tmp/ctm-sandbox-marker.jsonl');
});
