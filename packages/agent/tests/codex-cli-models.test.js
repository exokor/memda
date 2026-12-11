'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createCodexCliProvider,
  _internals,
} = require('../llm/codex-cli');

test('codex-cli no longer advertises stale ChatGPT-account incompatible models', async () => {
  const provider = createCodexCliProvider({});
  const models = await provider.listModels();
  const ids = models.map((model) => model.id);

  assert.deepEqual(ids, ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini']);
  assert.equal(ids.includes('gpt-5.3-codex'), false);
});

test('codex-cli normalizes stale persisted model choices to the runtime default', () => {
  assert.equal(_internals.DEFAULT_CODEX_CLI_MODEL, 'gpt-5.5');
  assert.equal(_internals.resolveCodexCliModel('gpt-5.5'), 'gpt-5.5');
  assert.equal(_internals.resolveCodexCliModel('gpt-5.4'), 'gpt-5.4');
  assert.equal(_internals.resolveCodexCliModel('gpt-5.3-codex'), undefined);
});

test('codex-cli provider invocation avoids inherited coding-session config by default', () => {
  const built = _internals.buildCodexExecArgs('hello', {
    model: 'gpt-5.3-codex',
    outFile: '/tmp/reply.txt',
  });

  assert.equal(built.forwardedModel, undefined);
  assert.equal(built.resolvedReasoningEffort, 'low');
  assert.ok(built.args.includes('--ignore-user-config'));
  assert.deepEqual(
    built.args.slice(0, 7),
    [
      'exec', '--ignore-user-config', '-c', 'sandbox_workspace_write.writable_roots=[]',
      '--skip-git-repo-check', '--ephemeral', '--output-last-message',
    ],
  );
  assert.equal(built.args.includes('gpt-5.3-codex'), false);
  assert.equal(built.args.includes('model_reasoning_effort="low"'), true);
  assert.equal(built.args.includes('sandbox_workspace_write.writable_roots=[]'), true);
  assert.equal(built.args.at(-1), '-');
  assert.equal(built.args.includes('hello'), false);
  assert.equal(built.promptTransport, 'stdin');
});

test('codex-cli provider invocation can opt into explicit compatible model and config inheritance', () => {
  const built = _internals.buildCodexExecArgs('hello', {
    model: 'gpt-5.4',
    outFile: '/tmp/reply.txt',
    ignoreUserConfig: false,
    reasoningEffort: 'medium',
  });

  assert.equal(built.forwardedModel, 'gpt-5.4');
  assert.equal(built.resolvedReasoningEffort, 'medium');
  assert.equal(built.args.includes('--ignore-user-config'), false);
  assert.equal(built.args.includes('sandbox_workspace_write.writable_roots=[]'), false);
  assert.equal(built.args.includes('model_reasoning_effort="medium"'), true);
  assert.deepEqual(built.args.slice(-3), ['-m', 'gpt-5.4', '-']);
  assert.equal(built.args.includes('hello'), false);
  assert.equal(built.promptTransport, 'stdin');
});

test('codex-cli provider isolates HOME while preserving the dedicated Codex auth home', () => {
  const env = _internals.buildCodexChildEnv('/tmp/memda-codex-provider-home', {
    HOME: '/Users/example',
    CODEX_HOME: '/tmp/memda-dev/codex',
    OPENAI_API_KEY: 'must-not-leak',
    BASH_ENV: '/Users/example/.codex/plugin-bash-env.sh',
    PATH: '/usr/bin:/bin',
    MEMDA_AGENT_SHELL_MEMDA_BIN: '0',
  });

  assert.equal(env.HOME, '/tmp/memda-codex-provider-home');
  assert.equal(env.CODEX_HOME, '/tmp/memda-dev/codex');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.BASH_ENV, '/dev/null');
});
