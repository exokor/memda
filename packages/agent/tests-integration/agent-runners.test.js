'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const {
  normalizeAgentMode,
  normalizeAgentRunResult,
} = require('../agent-runners/contract');
const {
  hasOverlappingWriteScopes,
  isPathInScope,
  listAgentHarnesses,
  listAgentRunners,
  runAgentTask,
  runControlledMultiAgent,
} = require('../agent-runners');
const claudeCode = require('../agent-runners/claude-code');
const codex = require('../agent-runners/codex');
const gemini = require('../agent-runners/gemini');

function initGitProject(tmpDir) {
  fs.writeFileSync(path.join(tmpDir, 'server.js'), 'module.exports = {};\n');
  execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: tmpDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: tmpDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { env: sanitizedGitEnv(), cwd: tmpDir });
  execFileSync('git', ['add', '.'], { env: sanitizedGitEnv(), cwd: tmpDir });
  execFileSync('git', ['commit', '-m', 'init'], { env: sanitizedGitEnv(), cwd: tmpDir });
}

test('agent runner contract normalizes unknown modes and result shape', () => {
  assert.equal(normalizeAgentMode('plan'), 'plan');
  assert.equal(normalizeAgentMode('not-a-mode'), 'build');

  const result = normalizeAgentRunResult({ success: true, output: 'done' }, {
    runnerId: 'mock',
    providerType: 'test',
    mode: 'analysis',
    sessionId: 'sid-1',
  });

  assert.equal(result.runnerId, 'mock');
  assert.equal(result.providerType, 'test');
  assert.equal(result.mode, 'analysis');
  assert.equal(result.sessionId, 'sid-1');
  assert.equal(result.resumeHandle, 'sid-1');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.changedFiles, []);
});

test('agent runner registry exposes claude-code', () => {
  const runners = listAgentRunners();
  const claude = runners.find(r => r.id === 'claude-code');
  const codexRunner = runners.find(r => r.id === 'codex');
  const geminiRunner = runners.find(r => r.id === 'gemini');
  assert.ok(claude);
  assert.ok(codexRunner);
  assert.ok(geminiRunner);
  assert.equal(claude.providerType, 'anthropic');
  assert.equal(codexRunner.providerType, 'openai');
  assert.equal(geminiRunner.providerType, 'google');
  assert.equal(claude.kind, 'cli-agent');
  assert.equal(claude.capabilities.resume, true);
});

test('agent runner registry exposes harness metadata without depending on agent-runtime', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'agent-runners', 'index.js'), 'utf8');
  assert.equal(source.includes('../agent-runtime'), false);

  const harnesses = listAgentHarnesses();
  const codexHarness = harnesses.find(h => h.id === 'codex');
  assert.ok(codexHarness);
  assert.equal(codexHarness.runnerId, 'codex');
  assert.equal(codexHarness.providerType, 'openai');
  assert.equal(codexHarness.capabilities.codeEditing, true);
  assert.ok(codexHarness.capabilities.modes.includes('build'));
});

test('claude-code builds stdin-compatible non-interactive args', () => {
  const args = claudeCode.buildClaudeArgs('do work', {
    sessionId: '00000000-0000-4000-8000-000000000000',
    budgetUsd: 1.25,
    model: 'sonnet',
    permissionMode: 'plan',
  });
  assert.equal(args[0], '-p');
  assert.equal(args.includes('do work'), false, 'large prompts should be sent via stdin, not argv');
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('json'));
  assert.ok(args.includes('--session-id'));
  assert.ok(args.includes('00000000-0000-4000-8000-000000000000'));
  assert.ok(args.includes('--max-budget-usd'));
  assert.ok(args.includes('1.25'));
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('sonnet'));
  assert.ok(args.includes('--permission-mode'));
  assert.ok(args.includes('plan'));
});

test('codex builds non-interactive JSONL args with final-message capture', () => {
  const args = codex.buildCodexArgs('do work', {
    outputLastMessage: '/tmp/final.txt',
    model: 'gpt-5.5',
    fullAuto: true,
    sandbox: 'workspace-write',
  });
  assert.deepEqual(args.slice(0, 2), ['exec', '--skip-git-repo-check']);
  assert.ok(args.includes('--json'));
  assert.ok(args.includes('--output-last-message'));
  assert.ok(args.includes('/tmp/final.txt'));
  assert.ok(args.includes('--full-auto'));
  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('workspace-write'));
  assert.ok(args.includes('-m'));
  assert.ok(args.includes('gpt-5.5'));
  assert.equal(args.at(-1), 'do work');
});

test('gemini builds headless JSON args', () => {
  const args = gemini.buildGeminiArgs('do work', {
    model: 'gemini-2.5-pro',
    approvalMode: 'plan',
    sandbox: true,
    includeDirectories: ['../lib', '../docs'],
  });
  assert.deepEqual(args.slice(0, 2), ['--model', 'gemini-2.5-pro']);
  assert.ok(args.includes('--prompt'));
  assert.ok(args.includes('do work'));
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('json'));
  assert.ok(args.includes('--approval-mode'));
  assert.ok(args.includes('plan'));
  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('--include-directories'));
  assert.ok(args.includes('../lib,../docs'));
});

test('multi-agent write scopes detect overlaps conservatively', () => {
  assert.equal(isPathInScope('src/ui/button.js', ['src/ui']), true);
  assert.equal(isPathInScope('src/api/server.js', ['src/ui']), false);
  assert.equal(hasOverlappingWriteScopes([
    { id: 'ui', writeScope: ['src/ui'] },
    { id: 'api', writeScope: ['src/api'] },
  ]), false);
  assert.equal(hasOverlappingWriteScopes([
    { id: 'ui', writeScope: ['src/ui'] },
    { id: 'button', writeScope: ['src/ui/button.js'] },
  ]), true);
});

test('controlled multi-agent refuses parallel execution with overlapping write scopes', async () => {
  let runs = 0;
  const result = await runControlledMultiAgent([
    { id: 'a', runnerId: 'claude-code', prompt: 'change UI', writeScope: ['src/ui'] },
    { id: 'b', runnerId: 'codex', prompt: 'change button', writeScope: ['src/ui/button.js'] },
  ], {
    parallel: true,
    runTask: async () => {
      runs += 1;
      return { success: true };
    },
  });

  assert.equal(result.success, false);
  assert.equal(result.refused, true);
  assert.match(result.error, /write scopes overlap/);
  assert.equal(result.overlaps.length, 1);
  assert.equal(runs, 0);
});

test('controlled multi-agent runs serial assignments as scoped proposals', async () => {
  const seen = [];
  const result = await runControlledMultiAgent([
    { id: 'docs', runnerId: 'claude-code', prompt: 'write docs', writeScope: ['docs'] },
    { id: 'tests', runnerId: 'codex', prompt: 'write tests', writeScope: ['tests'] },
  ], {
    cwd: '/tmp/project',
    runTask: async (runnerId, opts) => {
      seen.push({ runnerId, prompt: opts.prompt, cwd: opts.cwd, writeScope: opts.writeScope });
      return {
        success: true,
        runnerId,
        providerType: runnerId === 'codex' ? 'openai' : 'anthropic',
        output: `${runnerId} done`,
        changedFiles: [`${opts.writeScope[0]}/file.md`],
        diff: 'diff',
      };
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.mode, 'serial');
  assert.deepEqual(seen.map(item => item.runnerId), ['claude-code', 'codex']);
  assert.equal(seen[0].cwd, '/tmp/project');
  assert.match(seen[0].prompt, /Write scope: docs/);
  assert.equal(result.proposals.length, 2);
  assert.equal(result.proposals[1].providerType, 'openai');
});

test('controlled multi-agent marks proposals that write outside their scope', async () => {
  const result = await runControlledMultiAgent([
    { id: 'ui', runnerId: 'gemini', prompt: 'change UI', writeScope: ['src/ui'] },
  ], {
    runTask: async () => ({
      success: true,
      runnerId: 'gemini',
      providerType: 'google',
      output: 'done',
      changedFiles: ['src/api/server.js'],
    }),
  });

  assert.equal(result.success, false);
  assert.equal(result.proposals[0].scopeViolation, true);
  assert.deepEqual(result.proposals[0].outOfScopeFiles, ['src/api/server.js']);
  assert.match(result.error, /outside write scope/);
});

test('claude-code runner returns normalized output and changed files with mock binary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-bin-'));
  const originalPath = process.env.PATH;
  const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
  const originalAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
  try {
    initGitProject(tmpDir);

    const mockClaude = `#!/bin/sh
if [ -n "$ANTHROPIC_API_KEY" ] || [ -n "$ANTHROPIC_AUTH_TOKEN" ]; then
  echo "leaked Anthropic env" >&2
  exit 42
fi
prompt="$(cat)"
if [ "$prompt" != "implement" ]; then
  echo "unexpected prompt stdin: $prompt" >&2
  exit 43
fi
echo "// changed by mock" >> "$PWD/server.js"
echo '{"result":"done","is_error":false}'
`;
    fs.writeFileSync(path.join(binDir, 'claude'), mockClaude);
    fs.chmodSync(path.join(binDir, 'claude'), 0o755);
    process.env.PATH = `${binDir}:${originalPath}`;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-stale';
    process.env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-api03-unused';

    // No shrunk production timeout here — the runner's own default
    // (agent-runners/utils.js: 300 s) is the kill guard for the mock binary.
    const result = await runAgentTask('claude-code', {
      prompt: 'implement',
      cwd: tmpDir,
      sessionId: '00000000-0000-4000-8000-000000000000',
    });

    assert.equal(result.success, true);
    assert.equal(result.runnerId, 'claude-code');
    assert.equal(result.providerType, 'anthropic');
    assert.equal(result.sessionId, '00000000-0000-4000-8000-000000000000');
    assert.equal(result.output, 'done');
    assert.ok(result.outputRaw.includes('"result":"done"'));
    assert.deepEqual(result.changedFiles, ['server.js']);
    assert.ok(result.diff.includes('changed by mock'));
  } finally {
    process.env.PATH = originalPath;
    if (originalAnthropicApiKey == null) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
    if (originalAnthropicAuthToken == null) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = originalAnthropicAuthToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('codex runner captures final message and JSONL events with mock binary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-codex-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-codex-bin-'));
  // (Credential pre-flight): runTask now requires CODEX_HOME/auth.json
  // before it will spawn codex — give it a fixture credential dir so this stays
  // isolated from the hermetic runner's fake $HOME (tests/run-hermetic.js).
  const codexHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-codex-home-'));
  fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), '{}');
  const originalPath = process.env.PATH;
  const originalCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHomeDir;
  try {
    initGitProject(tmpDir);
    const mockCodex = `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--output-last-message" ]; then out="$arg"; fi
  prev="$arg"
done
echo "// changed by codex" >> "$PWD/server.js"
if [ -n "$out" ]; then echo "codex final" > "$out"; fi
echo '{"type":"thread.started","thread_id":"t1"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"codex fallback"}}'
`;
    fs.writeFileSync(path.join(binDir, 'codex'), mockCodex);
    fs.chmodSync(path.join(binDir, 'codex'), 0o755);
    process.env.PATH = `${binDir}:${originalPath}`;

    // The codex run uses the runner's own 300 s timeout default.
    const result = await runAgentTask('codex', {
      prompt: 'implement',
      cwd: tmpDir,
      sessionId: 'codex-session',
    });

    assert.equal(result.success, true);
    assert.equal(result.runnerId, 'codex');
    assert.equal(result.providerType, 'openai');
    assert.equal(result.output, 'codex final');
    assert.equal(result.events.length, 2);
    assert.deepEqual(result.changedFiles, ['server.js']);
    assert.ok(result.diff.includes('changed by codex'));
  } finally {
    process.env.PATH = originalPath;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(codexHomeDir, { recursive: true, force: true });
  }
});

test('gemini runner parses JSON response and stats with mock binary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-gemini-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-gemini-bin-'));
  const originalPath = process.env.PATH;
  try {
    initGitProject(tmpDir);
    const mockGemini = `#!/bin/sh
echo "// changed by gemini" >> "$PWD/server.js"
cat <<'JSON'
{"response":"gemini final","stats":{"models":{"gemini-2.5-pro":{"tokens":{"total":12}}},"tools":{"totalCalls":1},"files":{"totalLinesAdded":1}}}
JSON
`;
    fs.writeFileSync(path.join(binDir, 'gemini'), mockGemini);
    fs.chmodSync(path.join(binDir, 'gemini'), 0o755);
    process.env.PATH = `${binDir}:${originalPath}`;

    // The gemini run uses the runner's own 300 s timeout default.
    const result = await runAgentTask('gemini', {
      prompt: 'implement',
      cwd: tmpDir,
      sessionId: 'gemini-session',
    });

    assert.equal(result.success, true);
    assert.equal(result.runnerId, 'gemini');
    assert.equal(result.providerType, 'google');
    assert.equal(result.output, 'gemini final');
    assert.equal(result.events[0].type, 'gemini.stats');
    assert.ok(result.usage.stats.models['gemini-2.5-pro']);
    assert.deepEqual(result.changedFiles, ['server.js']);
    assert.ok(result.diff.includes('changed by gemini'));
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
