'use strict';

// The codex
// child ALWAYS gets a CODEX_HOME, even when the caller never set one. Before
// this fix, buildCodexChildEnv only forwarded a caller-supplied CODEX_HOME
// (or left it undefined) — the codex CLI then looked for auth.json in the
// empty scratch $HOME/.codex and failed every call with 401s. See
// agent-runners/codex.js:102-104,129 -> coding/codex-child-env.js:5-18.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildCodexChildEnv } = require('../coding/codex-child-env');

test('Absent CODEX_HOME resolves to the real ~/.codex when it exists', () => {
  const env = buildCodexChildEnv('/tmp/memda-codex-child-scratch-home', { PATH: '/usr/bin:/bin' });
  const expectedJoined = path.join(os.homedir(), '.codex');
  let expected = expectedJoined;
  try { expected = fs.realpathSync(expectedJoined); } catch { /* expected: no real ~/.codex on this box */ }
  assert.equal(env.CODEX_HOME, expected);
});

test('An explicit CODEX_HOME in baseEnv is preserved verbatim', () => {
  const env = buildCodexChildEnv('/tmp/memda-codex-child-scratch-home', {
    PATH: '/usr/bin:/bin',
    CODEX_HOME: '/tmp/memda-dev/codex-home',
  });
  assert.equal(env.CODEX_HOME, '/tmp/memda-dev/codex-home');
});

test('Child HOME is never the real homedir', () => {
  const env = buildCodexChildEnv('/tmp/memda-codex-child-scratch-home', { PATH: '/usr/bin:/bin' });
  assert.equal(env.HOME, '/tmp/memda-codex-child-scratch-home');
  assert.notEqual(env.HOME, os.homedir());
});

test('A symlinked .codex in a fake home resolves to its realpath, via options.homeDir injection', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-fake-home-'));
  const realCodexDir = path.join(root, 'real-codex');
  const fakeHome = path.join(root, 'fake-home');
  fs.mkdirSync(realCodexDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const symlinkPath = path.join(fakeHome, '.codex');
  fs.symlinkSync(realCodexDir, symlinkPath, 'dir');

  try {
    const env = buildCodexChildEnv('/tmp/memda-codex-child-scratch-home', { PATH: '/usr/bin:/bin' }, {
      homeDir: fakeHome,
    });
    assert.equal(env.CODEX_HOME, fs.realpathSync(realCodexDir));
    assert.notEqual(env.CODEX_HOME, symlinkPath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('realpath failure on a non-symlink, non-existent .codex falls back to the unresolved joined path, never throws', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-no-dotcodex-'));
  try {
    const env = buildCodexChildEnv('/tmp/memda-codex-child-scratch-home', { PATH: '/usr/bin:/bin' }, {
      homeDir: fakeHome,
    });
    assert.equal(env.CODEX_HOME, path.join(fakeHome, '.codex'));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('scratch HOME, BASH_ENV, and OPENAI_API_KEY handling are unchanged', () => {
  const env = buildCodexChildEnv('/tmp/memda-codex-child-scratch-home', {
    PATH: '/usr/bin:/bin',
    OPENAI_API_KEY: 'must-not-leak',
  });
  assert.equal(env.HOME, '/tmp/memda-codex-child-scratch-home');
  assert.equal(env.BASH_ENV, '/dev/null');
  assert.equal(env.OPENAI_API_KEY, undefined);

  const withApiKeyAuth = buildCodexChildEnv('/tmp/memda-codex-child-scratch-home', {
    PATH: '/usr/bin:/bin',
    OPENAI_API_KEY: 'kept',
  }, { useApiKeyAuth: true });
  assert.equal(withApiKeyAuth.OPENAI_API_KEY, 'kept');
});
