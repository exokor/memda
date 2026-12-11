'use strict';

// @test-inputs: ../lib/agent-capabilities.js

// `launchPrompt` is the per-agent declaration of how an agent takes its INITIAL prompt, and
// `launchPromptArgv`/`launchPromptMode` are the only code that turns it into argv.
//
//   positional  claude, codex, gemini, cursor  (the CLI's own initial-prompt operand)
//   queue       memda                          (a real structured turn over the session transport)
//   null        dsh, opencode, shell           (no measured way to submit)
//
// An unsafe prompt (empty, leading `-`, single bare word, non-string) is refused with
// `prompt_not_argv_safe`, and argv NEVER gets a bare `--` (resolve-launch-params.js:327).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AGENT_CAPABILITIES,
  launchPromptMode,
  launchPromptArgv,
} = require('../lib/agent-capabilities');

const POSITIONAL = ['claude', 'codex', 'gemini', 'cursor'];
const UNSUPPORTED = ['dsh', 'opencode', 'shell'];
const PROMPT = 'Fix the failing test in lib/queue-engine.js and report back';

// --- the per-agent declaration --------------------------------------------------------------------

test('every agent declares launchPrompt, and the modes are exactly as designed', () => {
  for (const [agentType, caps] of Object.entries(AGENT_CAPABILITIES)) {
    assert.ok(['positional', 'queue'].includes(caps.launchPrompt) || caps.launchPrompt === null,
      `${agentType}.launchPrompt must be 'positional' | 'queue' | null, got ${JSON.stringify(caps.launchPrompt)}`);
  }
  const byMode = (mode) => Object.entries(AGENT_CAPABILITIES)
    .filter(([, caps]) => caps.launchPrompt === mode).map(([agentType]) => agentType).sort();
  assert.deepEqual(byMode('positional'), [...POSITIONAL].sort());
  assert.deepEqual(byMode('queue'), ['memda']);
  assert.deepEqual(byMode(null), [...UNSUPPORTED].sort());
});

test('launchPromptMode answers positional / queue / null per agent', () => {
  for (const agentType of POSITIONAL) assert.equal(launchPromptMode(agentType), 'positional', agentType);
  assert.equal(launchPromptMode('memda'), 'queue');
  for (const agentType of UNSUPPORTED) assert.equal(launchPromptMode(agentType), null, agentType);
  // Normalization is shared with getAgentCapabilities, so the alias spellings agree.
  assert.equal(launchPromptMode('claude-code'), 'positional');
  assert.equal(launchPromptMode('gemini-cli'), 'positional');
  assert.equal(launchPromptMode('cursor-agent'), 'positional');
  assert.equal(launchPromptMode('deepseek_harness'), null);
  assert.equal(launchPromptMode('open-code'), null);
  // An unknown agent normalizes to shell, which has no launch operand.
  assert.equal(launchPromptMode('no-such-agent'), null);
  assert.equal(launchPromptMode(''), null);
  assert.equal(launchPromptMode(null), null);
});

// --- the argv builder -----------------------------------------------------------------------------

test('launchPromptArgv is the prompt alone, verbatim, for every positional agent', () => {
  for (const agentType of POSITIONAL) {
    assert.deepEqual(launchPromptArgv(agentType, PROMPT), [PROMPT], agentType);
    // Never a bare `--` before the prompt — resolve-launch-params.js:327 declines its approval-hook
    // injection for an argv whose terminator is not last.
    assert.ok(!launchPromptArgv(agentType, PROMPT).includes('--'), agentType);
    // The prompt is not repaired, trimmed or rewritten on the way through.
    assert.deepEqual(launchPromptArgv(agentType, '  spaced  prompt  '), ['  spaced  prompt  ']);
  }
});

test('launchPromptArgv refuses an agent with no launch operand', () => {
  for (const agentType of [...UNSUPPORTED, 'no-such-agent', '', null, undefined]) {
    assert.throws(
      () => launchPromptArgv(agentType, PROMPT),
      (error) => error.code === 'launch_prompt_unsupported',
      `${JSON.stringify(agentType)} must be refused`,
    );
  }
  assert.throws(() => launchPromptArgv('memda', PROMPT), (error) => error.code === 'launch_prompt_unsupported',
    'a memda session takes its prompt over its own transport, not as argv');
});

test('launchPromptArgv refuses every unsafe prompt with prompt_not_argv_safe', () => {
  const unsafe = [
    ['', 'empty'],
    ['   ', 'whitespace only'],
    [null, 'null'],
    [undefined, 'undefined'],
    [42, 'a number'],
    [{}, 'an object'],
    ['--model opus', 'a leading option'],
    ['-p do the thing', 'a leading short option'],
    ['update', 'a single bare word that could be a subcommand'],
    ['  mcp  ', 'whitespace-padded bare word'],
  ];
  for (const [prompt, label] of unsafe) {
    for (const agentType of POSITIONAL) {
      assert.throws(
        () => launchPromptArgv(agentType, prompt),
        (error) => error.code === 'prompt_not_argv_safe',
        `${agentType} + ${label} must be refused`,
      );
    }
  }
});

test('a multi-word prompt is accepted; the check is "has whitespace", not a word count', () => {
  assert.deepEqual(launchPromptArgv('claude', 'fix it'), ['fix it']);
  assert.deepEqual(launchPromptArgv('codex', 'x\ny'), ['x\ny']);
  assert.deepEqual(launchPromptArgv('gemini', 'a\tb'), ['a\tb']);
  // A real resolver brief is exactly this shape: one multi-word argv entry.
  assert.equal(launchPromptArgv('claude', "You are this box's fleet-sync resolver. Job job-1: local main aaaa and origin/main bbbb\n").length, 1);
});

test('the two helpers agree — anything launchPromptMode calls null never builds argv', () => {
  for (const [agentType, caps] of Object.entries(AGENT_CAPABILITIES)) {
    if (caps.launchPrompt === 'positional') {
      assert.deepEqual(launchPromptArgv(agentType, PROMPT), [PROMPT], agentType);
    } else {
      assert.throws(() => launchPromptArgv(agentType, PROMPT), (error) => error.code === 'launch_prompt_unsupported', agentType);
    }
  }
});
