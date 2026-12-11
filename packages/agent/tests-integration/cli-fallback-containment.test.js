'use strict';

// CLI-fallback containment — explicit permission
// posture, strict MCP config, typed cli_fallback_timeout/cli_fallback_failed results.
//
// GUARD (fail-on-base) evidence, verified against the pre-change code before this file
// existed:
//   - "always contains --permission-mode" / "defaults to plan": the pre-change
//     buildClaudeArgs pushed NOTHING when opts.permissionMode was absent (the
//     `else if (opts.permissionMode)` branch had no `else`) — args.indexOf('--permission-mode')
//     was -1 and the assertion `notStrictEqual(idx, -1)` failed.
//   - strict-mcp: the pre-change buildClaudeArgs never referenced
//     MEMDA_CLI_FALLBACK_STRICT_MCP or --strict-mcp-config at all — args never
//     contained '--strict-mcp-config' under any env value.
//   - the pre-change normalizeAgentRunResult (agent-runners/contract.js) had no
//     failureKind/failureDetail/toolEventsUnavailable fields in its return object at
//     all, so result.failureKind was `undefined` on every path, not 'cli_fallback_timeout'
//     / 'cli_fallback_failed'.
//   - before this change, a CLI-fallback timeout produced a bare
//     `agent_runtime_failed` (deriveCodingOutcome's normalizeFailureKind fallback for
//     an undefined result.failureKind) — never 'cli_fallback_timeout'.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const claudeCode = require('../agent-runners/claude-code');
const { buildClaudeArgs, runTask } = claudeCode;
const { buildStrictMcpConfig } = require('../coding/cli-fallback-mcp-config');
const orchestrator = require('../coding-orchestrator');
const { deriveCodingOutcome } = require('../coding/coding-run-controller');

const FLAG = 'MEMDA_CLI_FALLBACK_STRICT_MCP';

function withFlag(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, FLAG);
  const old = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    return fn();
  } finally {
    if (had) process.env[FLAG] = old;
    else delete process.env[FLAG];
  }
}

function findMcpConfigPaths(args) {
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mcp-config') paths.push(args[i + 1]);
  }
  return paths;
}

function cleanupPaths(paths) {
  for (const p of paths) {
    if (!p) continue;
    try { fs.unlinkSync(p); } catch { /* expected: best-effort test cleanup */ }
  }
}

// ─── CLI auto- ──
// ─── fallback only picks a CLI runtime that is a listed fallback route ─────

function brainWithFallbackRoutes(rows) {
  return {
    getDb: () => ({}), // a real, open DB — exercises the listed-route check rather than the "no brain" bypass
    getModelRoutingPolicy: () => ({ policy: { seeded_at: '2026-09-24T00:00:00.000Z' }, routes: { effective: rows } }),
  };
}

test('shouldAutoFallbackToCli: a CLI runtime absent from the stored fallback list is never called', () => {
  // The stored list has no claude-cli/codex-cli row at all (e.g. only a
  // provider-card route) — shouldAutoFallbackToCli must return false, so the
  // caller never spawns claude-code/codex.
  const brain = brainWithFallbackRoutes([
    { provider_id: 'anthropic-1', provider_type: 'anthropic', runtime_type: 'anthropic', enabled: true },
  ]);
  assert.strictEqual(
    orchestrator.shouldAutoFallbackToCli({ opts: {}, explicitProvider: false, requestedTools: ['read_file'], brain, runnerId: 'claude-code' }),
    false,
    'claude-cli is not a listed route — auto CLI fallback must not fire',
  );
  assert.strictEqual(
    orchestrator.shouldAutoFallbackToCli({ opts: {}, explicitProvider: false, requestedTools: ['read_file'], brain, runnerId: 'codex' }),
    false,
    'codex-cli is not a listed route either',
  );
});

test('shouldAutoFallbackToCli review-fix: no brain, or an unreadable list => false (fail closed, never a default-allow)', () => {
  const args = { opts: {}, explicitProvider: false, requestedTools: ['read_file'], runnerId: 'claude-code' };
  assert.strictEqual(orchestrator.shouldAutoFallbackToCli({ ...args }), false, 'no brain');
  const unreadable = { getDb: () => ({}), getModelRoutingPolicy: () => { throw new Error('policy store unreadable'); } };
  assert.strictEqual(orchestrator.shouldAutoFallbackToCli({ ...args, brain: unreadable }), false, 'unreadable list');
  const noDb = { getModelRoutingPolicy: () => { throw new Error('Database not initialized'); } };
  assert.strictEqual(orchestrator.shouldAutoFallbackToCli({ ...args, brain: noDb }), false, 'brain with no open DB');
});

test('shouldAutoFallbackToCli: a listed CLI route is honored', () => {
  const brain = brainWithFallbackRoutes([
    { provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true },
  ]);
  assert.strictEqual(
    orchestrator.shouldAutoFallbackToCli({ opts: {}, explicitProvider: false, requestedTools: ['read_file'], brain, runnerId: 'claude-code' }),
    true,
  );
});

test('shouldAutoFallbackToCli: MEMDA_CODING_AUTO_CLI_FALLBACK=0 still wins outright (existing off switch, no new flag)', () => {
  const brain = brainWithFallbackRoutes([
    { provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true },
  ]);
  const had = Object.prototype.hasOwnProperty.call(process.env, 'MEMDA_CODING_AUTO_CLI_FALLBACK');
  const old = process.env.MEMDA_CODING_AUTO_CLI_FALLBACK;
  process.env.MEMDA_CODING_AUTO_CLI_FALLBACK = '0';
  try {
    assert.strictEqual(
      orchestrator.shouldAutoFallbackToCli({ opts: {}, explicitProvider: false, requestedTools: ['read_file'], brain, runnerId: 'claude-code' }),
      false,
    );
  } finally {
    if (had) process.env.MEMDA_CODING_AUTO_CLI_FALLBACK = old;
    else delete process.env.MEMDA_CODING_AUTO_CLI_FALLBACK;
  }
});

// ─── Explicit permission posture ────────────────────────────────────

test('absent permissionMode ALWAYS gets an explicit --permission-mode (never silence)', () => {
  withFlag('0', () => {
    const args = buildClaudeArgs('do work', { mode: 'build', sessionId: 's' });
    const idx = args.indexOf('--permission-mode');
    assert.notStrictEqual(idx, -1, '--permission-mode must always be present');
    assert.strictEqual(args[idx + 1], 'plan', 'default posture must be the restrictive plan mode');
    assert.ok(!args.includes('--allow-dangerously-skip-permissions'), 'must never default to bypass');
  });
});

test('explicit permissionMode still passes through unchanged', () => {
  withFlag('0', () => {
    const args = buildClaudeArgs('do work', { mode: 'build', sessionId: 's', permissionMode: 'acceptEdits' });
    const idx = args.indexOf('--permission-mode');
    assert.strictEqual(args[idx + 1], 'acceptEdits');
  });
});

test('bypassPermissions is only ever selected by explicit opt-in', () => {
  withFlag('0', () => {
    const args = buildClaudeArgs('do work', { mode: 'build', sessionId: 's', permissionMode: 'bypassPermissions' });
    assert.ok(args.includes('--allow-dangerously-skip-permissions'));
    const idx = args.indexOf('--permission-mode');
    assert.strictEqual(args[idx + 1], 'bypassPermissions');
  });
});

// ─── Strict MCP config flag ─────────────────────────────────────────

test('strict MCP config is present when the flag is UNSET (default ON)', () => {
  withFlag(undefined, () => {
    const args = buildClaudeArgs('do work', { mode: 'build', sessionId: 's' });
    assert.ok(args.includes('--strict-mcp-config'));
    const paths = findMcpConfigPaths(args);
    assert.equal(paths.length, 1);
    assert.ok(paths[0] && fs.existsSync(paths[0]));
    cleanupPaths(paths);
  });
});

test('strict MCP config is present when the flag is "1"', () => {
  withFlag('1', () => {
    const args = buildClaudeArgs('do work', { mode: 'build', sessionId: 's' });
    assert.ok(args.includes('--strict-mcp-config'));
    cleanupPaths(findMcpConfigPaths(args));
  });
});

test('strict MCP config is ABSENT when the flag is "0"', () => {
  withFlag('0', () => {
    const args = buildClaudeArgs('do work', { mode: 'build', sessionId: 's' });
    assert.ok(!args.includes('--strict-mcp-config'));
    assert.ok(!args.includes('--mcp-config'));
  });
});

// ─── Strict-config content ─────────────────────────────────────────────────

test('strict MCP config file: contains only the memda server (or empty), mode 0600', () => {
  withFlag(undefined, () => {
    const args = buildClaudeArgs('do work', { mode: 'build', sessionId: 's' });
    const [configPath] = findMcpConfigPaths(args);
    try {
      assert.ok(configPath, 'a --mcp-config path must have been written');
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      assert.ok(parsed && typeof parsed === 'object');
      assert.ok(parsed.mcpServers && typeof parsed.mcpServers === 'object');
      const names = Object.keys(parsed.mcpServers);
      assert.ok(names.length === 0 || (names.length === 1 && names[0] === 'memda'),
        `expected [] or ['memda'], got ${JSON.stringify(names)}`);
      const mode = fs.statSync(configPath).mode & 0o777;
      assert.equal(mode, 0o600, `expected file mode 0600, got ${mode.toString(8)}`);
    } finally {
      cleanupPaths([configPath]);
    }
  });
});

test('buildStrictMcpConfig() is directly callable and returns a well-shaped object', () => {
  const config = buildStrictMcpConfig();
  assert.ok(config && typeof config === 'object');
  assert.ok(config.mcpServers && typeof config.mcpServers === 'object');
});

// ─── Typed runner-result mapping (real short-lived spawn, mock `claude`) ────

function tmpBinDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cli-fallback-bin-'));
}

function tmpCwd() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cli-fallback-cwd-'));
}

function installMockClaude(binDir, script) {
  const target = path.join(binDir, 'claude');
  fs.writeFileSync(target, script);
  fs.chmodSync(target, 0o755);
  return target;
}

test('a timed-out child produces failureKind cli_fallback_timeout, exitCode 124, and a truncated stderr TAIL', async (t) => {
  const binDir = tmpBinDir();
  const cwd = tmpCwd();
  const originalPath = process.env.PATH;
  const written = path.join(binDir, 'stderr-written');
  try {
    // Emit >2048 bytes in one shell-builtin write, then hang. The runner's
    // timeout timer is mocked and fires only once the child has touched
    // `written` (after its stderr write): with a real 1000 ms timer, host load
    // could deliver SIGTERM before sh reached printf, leaving no tail to keep.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stderrPayload = Array.from({ length: 60 }, (_, i) => (
      `line-${i}-0123456789012345678901234567890123456789`
    )).concat('TAIL_MARKER_END').join('\n');
    installMockClaude(binDir, `#!/bin/sh
printf '%s\n' '${stderrPayload}' >&2
: > '${written}'
exec sleep 30
`);
    process.env.PATH = `${binDir}:${originalPath}`;

    const pending = runTask({
      prompt: 'do work',
      cwd,
      sessionId: '5e553642-5e55-4040-8462-8b9ec6acf6c5',
      timeoutMs: 1000,
    });
    while (!fs.existsSync(written)) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1000);
    const result = await pending;

    assert.equal(result.success, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, 124);
    assert.equal(result.failureKind, 'cli_fallback_timeout');
    assert.ok(result.failureDetail, 'failureDetail must be populated');
    assert.ok(Buffer.byteLength(result.failureDetail, 'utf8') <= 2048);
    assert.ok(result.failureDetail.includes('TAIL_MARKER_END'),
      'failureDetail must keep the TAIL of stderr, not the head');
    assert.ok(!result.failureDetail.includes('line-0-'),
      'the head of a >2048-byte stderr must have been dropped');
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('a non-zero, non-timeout exit produces failureKind cli_fallback_failed', async (t) => {
  // The child exits on its own; the runner's timeout timer is mocked and never ticked, so host
  // load cannot turn a slow spawn into a spurious timeout.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const binDir = tmpBinDir();
  const cwd = tmpCwd();
  const originalPath = process.env.PATH;
  try {
    installMockClaude(binDir, `#!/bin/sh
cat >/dev/null
echo "boom: provider rejected the request" >&2
exit 7
`);
    process.env.PATH = `${binDir}:${originalPath}`;

    const result = await runTask({
      prompt: 'do work',
      cwd,
      sessionId: '5e55cd4b-5e55-4978-8471-954665f072bc',
      timeoutMs: 5000,
    });

    assert.equal(result.success, false);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 7);
    assert.equal(result.failureKind, 'cli_fallback_failed');
    assert.ok(result.failureDetail.includes('boom: provider rejected the request'));
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('toolEventsUnavailable is stamped true on every CLI-lane result (success or failure)', async (t) => {
  // The child exits on its own; the runner's timeout timer is mocked and never ticked, so host
  // load cannot turn a slow spawn into a spurious timeout.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const binDir = tmpBinDir();
  const cwd = tmpCwd();
  const originalPath = process.env.PATH;
  try {
    installMockClaude(binDir, `#!/bin/sh
cat >/dev/null
echo '{"result":"done","is_error":false}'
`);
    process.env.PATH = `${binDir}:${originalPath}`;

    const result = await runTask({
      prompt: 'do work',
      cwd,
      sessionId: '5e552b3b-5e55-4a35-87dc-bad161191f9f',
      timeoutMs: 5000,
    });

    assert.equal(result.success, true);
    assert.equal(result.toolEventsUnavailable, true);
    assert.deepEqual(result.events, []);
    assert.equal(result.failureKind, null);
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── end-to-end — turn terminates with reason cli_fallback_timeout ──────

// No per-test `{ timeout }` here (removed, not widened): the file-level runner ceiling is the
// backstop for a genuine hang. The timeoutMs:300 passed into runAgentLoop below governs when
// the CLI fallback gives up; its timer is mocked and ticked only once the mock `claude` has
// touched `written` (after its stderr write), so containment is asserted by event order and
// host load cannot deliver the timeout before the child started.
test('CLI-fallback timeout end-to-end resolves outcome.reason === cli_fallback_timeout (no real claude spawn, no long wait)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const binDir = tmpBinDir();
  const cwd = tmpCwd();
  const written = path.join(binDir, 'stalled');
  const originalPath = process.env.PATH;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  try {
    installMockClaude(binDir, `#!/bin/sh
cat >/dev/null
echo "stalling in ask-mode" >&2
: > '${written}'
exec sleep 30
`);
    process.env.PATH = `${binDir}:${originalPath}`;

    // No "no authority" exemption: the CLI hop only fires for a LISTED
    // CLI route — pass a brain fixture that lists claude-cli so the timeout
    // machinery under test still gets exercised.
    const pending = orchestrator.runAgentLoop('Create a file.', {
      cwd,
      provider: { type: 'fake-notools', capabilities: { tools: false } },
      model: 'fake-notools',
      mode: 'build',
      headless: true,
      headlessPolicy: 'reject',
      allowCliFallback: true,
      persistTranscript: false,
      timeoutMs: 300,
      brain: brainWithFallbackRoutes([
        { provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true },
      ]),
    });
    while (!fs.existsSync(written)) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(300);
    const result = await pending;

    assert.equal(result.success, false);
    assert.equal(result.failureKind, 'cli_fallback_timeout');

    const outcome = deriveCodingOutcome(result);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.reason, 'cli_fallback_timeout');
  } finally {
    process.env.PATH = originalPath;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// No exemption for "no authority to consult" — a brain-less
// run (or one whose stored list has no CLI route) must NEVER auto-fallback
// to the CLI, even though the same tool-support gap that triggers the
// hop is present. The turn fails on the ORIGINAL provider error instead.
test('review-fix: no brain (no stored-list authority) => no CLI auto-fallback, never a default-allow', async () => {
  const binDir = tmpBinDir();
  const cwd = tmpCwd();
  const originalPath = process.env.PATH;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  try {
    installMockClaude(binDir, `#!/bin/sh
cat >/dev/null
echo "should never be invoked" >&2
exit 1
`);
    process.env.PATH = `${binDir}:${originalPath}`;

    const result = await orchestrator.runAgentLoop('Create a file.', {
      cwd,
      provider: { type: 'fake-notools', capabilities: { tools: false } },
      model: 'fake-notools',
      mode: 'build',
      headless: true,
      headlessPolicy: 'reject',
      allowCliFallback: true,
      persistTranscript: false,
      // No timeoutMs override: coding-orchestrator.js:1368-1371
      // resolveRunTimeoutMs() returns 300000 for a headless run — never shorter
      // than the 5000 this used to shrink it to.
      // No opts.brain — no authority to consult; fail closed, not allow.
    });

    assert.equal(result.success, false);
    assert.notEqual(result.failureKind, 'cli_fallback_timeout', 'no brain-less CLI hop must ever be attempted');
  } finally {
    process.env.PATH = originalPath;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── no_provider_configured shim ───────────────────────────────────────────

test('no_provider_configured stamps a typed failureKind (deriveCodingOutcome unit check)', () => {
  const outcome = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'no_provider_configured',
    stderr: 'No LLM provider configured',
  });
  assert.equal(outcome.reason, 'no_provider_configured');
});

// ─── The list authority reaches the gate on the REAL ────
// ─── production path. CodingRunController (the CTM Memda session entry) passes ──
// ─── NO `brain` to runAgentLoop, so the gate must read the process's brain ─────
// ─── capabilities (as llm/client.js getDefaultClient does). ───────────────────

async function runControllerTurnWithListedRoutes(t, effectiveRoutes) {
  const { CodingRunController } = require('../coding/coding-run-controller');
  const brainEvents = require('../lib/brain-events');
  let previous = null;
  try { previous = brainEvents.getBrainCapabilities(); } catch { /* expected: no capabilities set in this test process */ }
  brainEvents.setBrainCapabilities(brainWithFallbackRoutes(effectiveRoutes));
  const binDir = tmpBinDir();
  const cwd = tmpCwd();
  const marker = path.join(binDir, 'claude-invoked');
  const originalPath = process.env.PATH;
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  t.after(() => {
    process.env.PATH = originalPath;
    if (oldDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = oldDataDir;
    brainEvents.setBrainCapabilities(previous);
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  installMockClaude(binDir, `#!/bin/sh
cat >/dev/null
: > '${marker}'
echo '{"result":"cli fallback answer","is_error":false}'
`);
  process.env.PATH = `${binDir}:${originalPath}`;
  const controller = new CodingRunController();
  const result = await controller.runTurn({
    message: 'Create a file.',
    codingRunId: `cli-fallback-controller-${Math.random().toString(36).slice(2, 8)}`,
    cwd,
    model: 'fake-notools',
    providerFactory: () => ({ type: 'fake-notools', capabilities: { tools: false } }),
    allowProviderFallback: true,
    headless: true,
    headlessPolicy: 'reject',
    persistTranscript: false,
    // No timeoutMs override: coding-orchestrator.js:1368-1371
    // resolveRunTimeoutMs() returns 300000 for a headless run — never shorter
    // than the 5000 this used to shrink it to.
  });
  return { result, invoked: fs.existsSync(marker) };
}

test('production seam: CodingRunController with NO brain + claude-cli listed => CLI auto-fallback fires', async (t) => {
  const { invoked } = await runControllerTurnWithListedRoutes(t, [
    { provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true },
  ]);
  assert.equal(invoked, true, 'claude-cli is a listed route: the fallback must reach the CLI runner');
});

test('production seam: CodingRunController with NO brain + claude-cli NOT listed => CLI auto-fallback does not fire', async (t) => {
  const { invoked } = await runControllerTurnWithListedRoutes(t, [
    { provider_id: 'anthropic-1', provider_type: 'anthropic', runtime_type: 'anthropic', enabled: true },
  ]);
  assert.equal(invoked, false, 'claude-cli is not listed: the CLI runner must never be spawned');
});
