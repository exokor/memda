'use strict';

// @test-inputs: ../bin/plugin-hook.js ../bin/claude-hook.js ../lib/agent-presets.js ../lib/agent-hooks-shim.js
// The generic before-edit dispatcher.
//
// Driven through its REAL bins with a scratch HOME and the fixture plugin handed in through
// MEMDA_PLUGINS, so what is exercised is exactly the process the installer runs. Claude's row and
// Codex's shim both funnel into one implementation (bin/plugin-hook.js#runPreToolUse) — the Claude
// payload arrives through bin/claude-hook.js <port> plugin-pre-tool-use, the Codex payload through
// the shim's `node plugin-hook.js <port> PreToolUse`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const CTM_BIN = path.join(__dirname, '..', 'bin');
const PLUGIN_HOOK = path.join(CTM_BIN, 'plugin-hook.js');
const CLAUDE_HOOK = path.join(CTM_BIN, 'claude-hook.js');
const CTM_PORT = '39999'; // accepted for parity with the hook's siblings; the dispatcher makes no call

const FIXTURES = path.join(__dirname, '..', 'tests', 'fixtures', 'plugins');
const DENY_FIXTURE = path.join(FIXTURES, 'fixture-deny-edits');
const THROW_FIXTURE = path.join(FIXTURES, 'fixture-throws');

function mkTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-hook-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A scratch HOME; MEMDA_PLUGINS points at the fixture(s) under test. */
function homeWith(t, plugins) {
  const home = mkTemp(t);
  const env = { ...process.env, HOME: home };
  if (plugins) env.MEMDA_PLUGINS = [].concat(plugins).join(',');
  else delete env.MEMDA_PLUGINS;
  return { home, env };
}

function runBin(bin, argv, payload, env) {
  const result = spawnSync(process.execPath, [bin, CTM_PORT, ...argv], {
    encoding: 'utf8',
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    timeout: 20000,
    env,
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function runBinAsync(bin, argv, payload, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, CTM_PORT, ...argv], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => resolve({ status: null, stdout, stderr: String(err && err.message) }));
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

/** Parse the deny line and return its reason; asserts the exact wire shape.*/
function denyReason(stdout) {
  const lines = stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `exactly one output line, got ${JSON.stringify(stdout)}`);
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(parsed.hookSpecificOutput).sort(), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
  return parsed.hookSpecificOutput.permissionDecisionReason;
}

const writePayload = (file) => ({ tool_name: 'Write', tool_input: { file_path: file } });
const patchPayload = (file) => ({ tool_name: 'apply_patch', tool_input: { input: `*** Begin Patch\n*** Update File: ${file}\n@@\n-old\n+new\n*** End Patch` } });

test('a Claude Write payload naming DENYME is denied by the fixture contribution', (t) => {
  const { env } = homeWith(t, DENY_FIXTURE);
  const { status, stdout, stderr } = runBin(CLAUDE_HOOK, ['plugin-pre-tool-use'], writePayload('/tmp/DENYME/a.js'), env);
  assert.equal(status, 0, stderr);
  assert.match(denyReason(stdout), /fixture-deny-edits refuses \/tmp\/DENYME\/a\.js/);
});

test('a Codex apply_patch payload naming DENYME is denied the same way', (t) => {
  const { env } = homeWith(t, DENY_FIXTURE);
  const { status, stdout } = runBin(PLUGIN_HOOK, ['PreToolUse'], patchPayload('/tmp/DENYME/b.js'), env);
  assert.equal(status, 0);
  const reason = denyReason(stdout);
  assert.match(reason, /fixture-deny-edits refuses/);
  assert.match(reason, /DENYME\/b\.js/);
});

test('a non-matching payload, a malformed payload and an oversized payload are all silent', (t) => {
  const { env } = homeWith(t, DENY_FIXTURE);
  for (const payload of [writePayload('/tmp/ok/a.js'), 'not json at all', '{}', '[]']) {
    const { status, stdout, stderr } = runBin(PLUGIN_HOOK, ['PreToolUse'], payload, env);
    assert.equal(status, 0, String(payload));
    assert.equal(stdout, '', String(payload));
    assert.equal(stderr, '', String(payload));
  }
  const oversized = `{"tool_name":"Write","tool_input":{"file_path":"${'x'.repeat(8000000)}"}}`;
  const { status, stdout } = runBin(PLUGIN_HOOK, ['PreToolUse'], oversized, env);
  assert.equal(status, 0);
  assert.equal(stdout, '');
});

test('a contribution that throws is "no opinion" — silence and exit 0', (t) => {
  const { env } = homeWith(t, THROW_FIXTURE);
  const { status, stdout, stderr } = runBin(PLUGIN_HOOK, ['PreToolUse'], writePayload('/tmp/DENYME/a.js'), env);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, '', 'a throwing contribution never blocks');
});

test('with no plugin configured the dispatcher prints nothing (core alone installs no rule)', (t) => {
  const { env } = homeWith(t, null);
  for (const [bin, argv] of [[PLUGIN_HOOK, ['PreToolUse']], [CLAUDE_HOOK, ['plugin-pre-tool-use']]]) {
    const { status, stdout } = runBin(bin, argv, writePayload('/tmp/DENYME/a.js'), env);
    assert.equal(status, 0);
    assert.equal(stdout, '');
  }
});

test('the first deny in config order wins when two contributions both deny', (t) => {
  // Both fixtures are configured, the deny one first: its reason is the one printed. MEMDA_PLUGINS
  // keeps list order, and listHookContributions preserves it.
  const { env } = homeWith(t, [DENY_FIXTURE, THROW_FIXTURE]);
  const { status, stdout } = runBin(PLUGIN_HOOK, ['PreToolUse'], writePayload('/tmp/DENYME/a.js'), env);
  assert.equal(status, 0);
  assert.match(denyReason(stdout), /fixture-deny-edits refuses/);
});

test('meta: 50 concurrent spawns never leak a deny from the throwing fixture and all exit 0', async (t) => {
  const denyEnv = homeWith(t, DENY_FIXTURE).env;
  const throwEnv = homeWith(t, THROW_FIXTURE).env;
  const jobs = [];
  for (let i = 0; i < 50; i += 1) {
    const deny = i % 2 === 0;
    jobs.push(runBinAsync(PLUGIN_HOOK, ['PreToolUse'], writePayload(`/tmp/DENYME/${i}.js`), deny ? denyEnv : throwEnv));
  }
  const results = await Promise.all(jobs);
  assert.equal(results.length, 50);
  for (const r of results) assert.equal(r.status, 0, r.stderr);
  const denied = results.filter((r) => r.stdout.includes('"permissionDecision":"deny"')).length;
  assert.equal(denied, 25, 'exactly the 25 deny-fixture runs print a deny line');
  for (const r of results.filter((x) => x.stdout === '')) assert.equal(r.stdout, '');
});
