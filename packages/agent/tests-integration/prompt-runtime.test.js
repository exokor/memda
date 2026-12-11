'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildAgentSystemPrompt,
} = require('../coding-prompts');
const {
  buildChildScopeSection,
  buildPromptBundle,
  buildPromptEnvelope,
  buildReviewerEnvelope,
  createPromptSection,
  redactPromptContent,
  renderPromptEnvelope,
} = require('../coding/prompt-bundle');

// GitHub prompt context and the MCP server-instructions contract.
const { projectGithubPromptContext, buildGithubAccountContext } = require('../github/prompt-context');
const { SERVER_INSTRUCTIONS } = require('../mcp-protocol-contract');

test('createPromptSection records source, cacheability, recipient, and token estimate', () => {
  const section = createPromptSection({
    id: 'project-context',
    source: 'project',
    content: 'Use node:test.',
    recipient: 'child',
    cacheable: false,
  });

  assert.equal(section.id, 'project-context');
  assert.equal(section.source, 'project');
  assert.equal(section.recipient, 'child');
  assert.equal(section.cacheable, false);
  assert.ok(section.tokenEstimate > 0);
});

test('buildPromptEnvelope orders stable policy before dynamic runtime context', () => {
  const envelope = buildPromptEnvelope({
    stablePolicy: 'stable rules',
    runtimeOnlyContext: 'runtime state',
    nextTurnContext: 'next turn',
    userTask: 'do work',
  });

  assert.deepEqual(envelope.sections.map(section => section.id), [
    'stable-policy',
    'runtime-only-context',
    'next-turn-context',
    'user-task',
  ]);
  assert.equal(envelope.sections[0].cacheable, true);
  assert.equal(envelope.sections[1].cacheable, false);
  assert.equal(envelope.sections[1].visibility, 'runtime-only');
});

test('renderPromptEnvelope can omit runtime-only sections for transcript persistence', () => {
  const envelope = buildPromptEnvelope({
    stablePolicy: 'stable',
    runtimeOnlyContext: 'secret runtime state',
    userTask: 'task',
  });

  const rendered = renderPromptEnvelope(envelope, { includeRuntimeOnly: false });
  assert.match(rendered, /stable/);
  assert.match(rendered, /task/);
  assert.doesNotMatch(rendered, /secret runtime state/);
});

test('prompt bundle preserves legacy string output and can return envelopes', () => {
  const legacy = buildPromptBundle({ body: 'Legacy body.', mode: 'plan' });
  assert.match(legacy, /Planning mode reminder/);
  assert.match(legacy, /Legacy body/);

  const envelope = buildPromptBundle({ body: 'Legacy body.', mode: 'plan', returnEnvelope: true });
  assert.equal(envelope.version, 1);
  assert.ok(envelope.sections.some(section => section.id === 'stable-policy'));
  assert.ok(envelope.sections.some(section => section.id === 'tool-policy'));
});

test('buildAgentSystemPrompt can return a runtime envelope with provider context', () => {
  const envelope = buildAgentSystemPrompt({
    resolvedCwd: '/repo',
    provider: 'deepseek',
    runtimeContext: {
      providerContribution: 'DeepSeek: keep final answer concise.',
      childScope: 'Write scope: memda',
    },
    returnEnvelope: true,
  });

  assert.equal(envelope.version, 1);
  assert.ok(envelope.sections.some(section => section.id === 'provider-contribution'));
  assert.ok(envelope.sections.some(section => section.id === 'child-scope'));
  assert.match(renderPromptEnvelope(envelope), /DeepSeek/);
});

test('child scope section captures parent and write restrictions', () => {
  const section = buildChildScopeSection({
    mode: 'build',
    parentRunId: 'parent-1',
    writeScope: ['src/ui', 'tests/ui'],
    instructions: 'No backend edits.',
  });

  assert.equal(section.id, 'child-scope');
  assert.match(section.content, /parent-1/);
  assert.match(section.content, /src\/ui, tests\/ui/);
  assert.match(section.content, /No backend edits/);
});

test('reviewer envelope includes diff and tests without exposing runtime-only context by default', () => {
  const envelope = buildReviewerEnvelope({
    builder: 'codex',
    context: 'internal trace',
    diff: 'diff --git a/file.js b/file.js',
    tests: 'node --test ok',
  });
  const rendered = renderPromptEnvelope(envelope, { includeRuntimeOnly: false });

  assert.match(rendered, /reviewing coding work/i);
  assert.match(rendered, /diff --git/);
  assert.match(rendered, /node --test ok/);
  assert.doesNotMatch(rendered, /internal trace/);
});

test('redactPromptContent redacts standard secret and email patterns', () => {
  const redacted = redactPromptContent('token = "abc123"\nContact human@example.com', 'standard');
  assert.doesNotMatch(redacted, /abc123/);
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /\[REDACTED_EMAIL\]/);
});

test('redactPromptContent covers structured, environment, flag, and positional secret spellings', () => {
  const redacted = redactPromptContent([
    '{"password":"json_hunter2"}',
    'CUSTOM_CREDENTIAL=env_hunter2',
    '--password flag_hunter2',
    '["--token", "argv_hunter2"]',
  ].join('\n'), 'secrets');
  for (const secret of ['json_hunter2', 'env_hunter2', 'flag_hunter2', 'argv_hunter2']) {
    assert.doesNotMatch(redacted, new RegExp(secret));
  }
});

test('workspace persona sections expose user-editable prompts as cacheable sections', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-prompt-runtime-'));
  const origHome = process.env.HOME;
  // The workspace dir is MEMDA_DATA_DIR when set (the hermetic runner always sets it), else
  // $HOME/.memda; clear it so this test exercises the $HOME/.memda fallback.
  const origDataDir = process.env.MEMDA_DATA_DIR;
  try {
    process.env.HOME = home;
    delete process.env.MEMDA_DATA_DIR;
    fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
    fs.writeFileSync(path.join(home, '.memda', 'USER.md'), 'Name: Test User\nEmail: user@example.com', 'utf8');
    delete require.cache[require.resolve('../loops/workspace-prompts')];
    const wp = require('../loops/workspace-prompts');
    const sections = wp.getWorkspacePersonaSections({ recipient: 'reviewer' });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].id, 'workspace-user');
    assert.equal(sections[0].recipient, 'reviewer');
    assert.equal(sections[0].cacheable, true);
    const envelope = buildPromptEnvelope({ sections });
    assert.doesNotMatch(renderPromptEnvelope(envelope), /user@example.com/);
  } finally {
    process.env.HOME = origHome;
    if (origDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = origDataDir;
    delete require.cache[require.resolve('../loops/workspace-prompts')];
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── The GitHub account block ────────────────────────────────────────────────────────

test('the selected GitHub account rides the per-turn runtime context, never the stable policy', () => {
  const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
  const snapshot = projectGithubPromptContext({
    ok: true,
    ownerMachineId: 'M0FIXTURE',
    machineId: 'M0FIXTURE',
    selected: { accountId: ACCOUNT_ID, login: 'octocat', source: 'session', revision: 3 },
    accounts: [{ accountId: ACCOUNT_ID, login: 'octocat', enabled: true, machineId: 'M0FIXTURE', lastApiOutcome: 'ok', profileSource: 'native' }],
  }, { mcpAvailability: 'available' });
  assert.equal(snapshot.state, 'selected');

  const envelope = buildAgentSystemPrompt({
    resolvedCwd: '/repo',
    runtimeContext: { githubAccountContext: snapshot },
    returnEnvelope: true,
  });
  const stable = envelope.sections.find((section) => section.id === 'stable-policy');
  assert.ok(stable, 'the stable-policy section must exist');
  assert.doesNotMatch(stable.content, /octocat/, 'private per-session account facts never enter the cacheable policy');
  assert.match(renderPromptEnvelope(envelope), /octocat/);
});

test('the global MCP guidance names the three tools and carries no roster, account or credential', () => {
  assert.match(SERVER_INSTRUCTIONS, /memda_github_accounts/);
  assert.match(SERVER_INSTRUCTIONS, /memda_github_read/);
  assert.match(SERVER_INSTRUCTIONS, /memda_github_search/);
  assert.match(SERVER_INSTRUCTIONS, /github_accounts/);
  assert.match(SERVER_INSTRUCTIONS, /never starts a login|never start a login|never starts a login/i);
  // Static text: nothing that belongs to one owner's machine may be baked in.
  assert.doesNotMatch(SERVER_INSTRUCTIONS, /\bA0FIXTURE\b/);
  assert.doesNotMatch(SERVER_INSTRUCTIONS, /SENTINEL/);
  assert.doesNotMatch(SERVER_INSTRUCTIONS, /ghp_|GITHUB_TOKEN=|GH_TOKEN=/);
  // The delegation contract in the first 512 characters is untouched by the GitHub section.
  assert.match(SERVER_INSTRUCTIONS.slice(0, 512), /memda_delegate_implementation/);
});
