'use strict';

// Pre-flight
// before spawn. A codex coding turn used to spawn `codex exec` with no usable
// credential and burn ten HTTP 401s over 30s before surfacing as a generic
// `agent_runtime_failed`. `preflightCodexAuth` must catch this before any
// child is spawned, and the same check must gate `llm/codex-cli.js`'s
// `_spawnCodex` (the chat-lane provider) with `error.providerError.type ===
// 'auth_error'`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cpuMsOf } = require('../../../tools/test-timing');

const codexRunner = require('../agent-runners/codex');
const { _spawnCodex } = require('../llm/codex-cli');

test('preflightCodexAuth passes when CODEX_HOME/auth.json exists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-preflight-ok-'));
  try {
    fs.writeFileSync(path.join(root, 'auth.json'), '{}');
    const result = codexRunner.preflightCodexAuth({ CODEX_HOME: root });
    assert.deepEqual(result, { ok: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('preflightCodexAuth fails cli_auth_failed when auth.json is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-preflight-missing-'));
  try {
    const result = codexRunner.preflightCodexAuth({ CODEX_HOME: root });
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'cli_auth_failed');
    assert.ok(typeof result.detail === 'string' && result.detail.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('preflightCodexAuth with useApiKeyAuth:true passes when OPENAI_API_KEY is set', () => {
  const result = codexRunner.preflightCodexAuth({ OPENAI_API_KEY: 'sk-test' }, { useApiKeyAuth: true });
  assert.deepEqual(result, { ok: true });
});

test('preflightCodexAuth with useApiKeyAuth:true fails when OPENAI_API_KEY is empty', () => {
  const result = codexRunner.preflightCodexAuth({}, { useApiKeyAuth: true });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'cli_auth_failed');
});

test('preflightCodexAuth returns cli_auth_failed for an empty CODEX_HOME (CPU printed as a diagnostic)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-preflight-timing-'));
  try {
    // Warm up require/JIT once before measuring, so the diagnostic reports the
    // check itself, not first-call module-load overhead.
    codexRunner.preflightCodexAuth({ CODEX_HOME: root });
    const { result, cpuMs } = cpuMsOf(() => codexRunner.preflightCodexAuth({ CODEX_HOME: root }));
    // The verdict is the assertion (a CPU bound is
    // not a verdict — the property "this check does no real work" is that it
    // reads the directory and returns the auth failure, which is what is
    // asserted here). The CPU number stays as a diagnostic for humans.
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'cli_auth_failed');
    t.diagnostic(`preflightCodexAuth CPU: ${cpuMs}ms`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runTask fails with cli_auth_failed and never spawns codex when auth.json is missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-runner-preflight-test-'));
  const binDir = path.join(root, 'bin');
  const workspace = path.join(root, 'workspace');
  const codexHome = path.join(root, 'codex-home-no-auth');
  const marker = path.join(root, 'codex-was-invoked.marker');
  const mockCodex = path.join(binDir, 'codex');
  const previousPath = process.env.PATH;
  const previousCodexHome = process.env.CODEX_HOME;
  fs.mkdirSync(binDir);
  fs.mkdirSync(workspace);
  fs.mkdirSync(codexHome);
  fs.writeFileSync(mockCodex, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, 'utf8');
  fs.chmodSync(mockCodex, 0o755);
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  process.env.CODEX_HOME = codexHome;

  try {
    const result = await codexRunner.runTask({ prompt: 'do it', cwd: workspace });

    assert.equal(result.success, false);
    assert.equal(result.failureKind, 'cli_auth_failed');
    assert.equal(result.output, '');
    assert.deepEqual(result.toolCalls, []);
    assert.deepEqual(result.events, []);
    assert.equal(result.exitCode, -1);
    // "Fails without a real spawn/network round trip" (the live incident this
    // fixes burned 30s of 401 retries) is asserted structurally, not by
    // elapsed time: the mock codex on PATH would have touched this marker, so
    // its absence is the no-spawn proof at any host speed.
    assert.equal(fs.existsSync(marker), false, 'codex binary must never be invoked when pre-flight fails');
  } finally {
    process.env.PATH = previousPath;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runTask pre-flight passes with useApiKeyAuth:true and OPENAI_API_KEY set (does not fail on auth)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-runner-preflight-apikey-'));
  const binDir = path.join(root, 'bin');
  const workspace = path.join(root, 'workspace');
  const mockCodex = path.join(binDir, 'codex');
  const previousPath = process.env.PATH;
  const previousApiKey = process.env.OPENAI_API_KEY;
  fs.mkdirSync(binDir);
  fs.mkdirSync(workspace);
  fs.writeFileSync(mockCodex, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
printf 'ok' > "$out"
`, 'utf8');
  fs.chmodSync(mockCodex, 0o755);
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  process.env.OPENAI_API_KEY = 'sk-test-key';

  try {
    const result = await codexRunner.runTask({ prompt: 'do it', cwd: workspace, useApiKeyAuth: true });
    assert.notEqual(result.failureKind, 'cli_auth_failed');
  } finally {
    process.env.PATH = previousPath;
    if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousApiKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('llm/codex-cli.js _spawnCodex rejects with providerError.type "auth_error" when auth.json is missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-cli-preflight-'));
  const codexHome = path.join(root, 'codex-home-no-auth');
  const previousCodexHome = process.env.CODEX_HOME;
  fs.mkdirSync(codexHome);
  process.env.CODEX_HOME = codexHome;

  try {
    await assert.rejects(
      () => _spawnCodex('hello', { cwd: root }),
      (err) => {
        assert.ok(err.providerError, 'error must carry a providerError');
        assert.equal(err.providerError.type, 'auth_error');
        return true;
      },
    );
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
