'use strict';

// @test-inputs: ../lib/best-of-launch-plan.js ../lib/agent-capabilities.js ../lib/best-of-attempts.js ../server.js ../server/

// The best-of launch decision.
//
// server.js cannot be required from a test (it opens the primary DB), so `_launchBestOfAttempt`'s
// decision lives in lib/best-of-launch-plan.js as a pure function and the ordering facts that only
// server.js can express are asserted as SOURCE text (never by loading it).
//
//   A claude source -> mode 'positional', args end with the prompt, source resume selectors
//          still stripped, so no queue lane is created.
//   A memda source -> mode 'queue' (server.js keeps calling _bestOfQueuePrompt).
//   dsh/opencode -> BEST_OF_AGENT_UNSUPPORTED, decided BEFORE _prepareCreatedSessionWorkspace,
//          so no worktree and no session are ever created.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { bestOfLaunchPlan } = require('../lib/best-of-launch-plan');
const { freshAgentArgs } = require('../lib/best-of-attempts');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const PROMPT = 'Fix the failing test in lib/queue-engine.js and report back';

// The balanced `{ ... }` block starting at `openIndex` (its first char must be '{').
function braceBalanced(source, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  throw new Error('unbalanced braces');
}

// One top-level `async function name(...) { ... }` body as source text (no evaluation).
function functionSource(source, name) {
  const marker = `async function ${name}(`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${name} not found in server.js`);
  const open = source.indexOf('{', start);
  return source.slice(start, open + braceBalanced(source, open).length);
}

// --- A positional agent rides the argv ----------------------------------------------------

test('a claude source plans positional args ending with the prompt (no queue)', () => {
  const plan = bestOfLaunchPlan({
    agentType: 'claude',
    sourceArgs: ['--model', 'opus', '--resume', 'old-session-id', '--continue'],
    prompt: PROMPT,
  });
  assert.equal(plan.mode, 'positional');
  assert.deepEqual(plan.args, ['--model', 'opus', PROMPT], 'resume selectors stripped, prompt LAST');
  assert.equal(plan.args[plan.args.length - 1], PROMPT);
  assert.ok(!plan.args.includes('--'), 'never a bare `--`');
});

test('every positional agent plans the prompt last, keeping unrelated flags', () => {
  for (const agentType of ['claude', 'codex', 'gemini', 'cursor']) {
    const plan = bestOfLaunchPlan({ agentType, sourceArgs: ['--model', 'm'], prompt: PROMPT });
    assert.equal(plan.mode, 'positional', agentType);
    assert.deepEqual(plan.args, ['--model', 'm', PROMPT], agentType);
    assert.deepEqual(plan.args, [...freshAgentArgs(agentType, ['--model', 'm']), PROMPT], `${agentType} uses freshAgentArgs`);
  }
});

test('the source CTM approval hook is still replaced (approvalHookToken honored)', () => {
  const sourceHook = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{
    type: 'http',
    url: 'http://127.0.0.1:3456/api/approval/hook',
    headers: { Authorization: 'Bearer source-token' },
  }] }] } });
  const plan = bestOfLaunchPlan({
    agentType: 'claude',
    sourceArgs: ['--settings', sourceHook, '--model', 'opus'],
    prompt: PROMPT,
    approvalHookToken: 'source-token',
  });
  assert.deepEqual(plan.args, ['--model', 'opus', PROMPT]);
});

// --- A queue agent keeps the queue lane ---------------------------------------------------

test('a memda source plans mode queue with no prompt in argv', () => {
  const plan = bestOfLaunchPlan({ agentType: 'memda', sourceArgs: ['--session', 's'], prompt: PROMPT });
  assert.equal(plan.mode, 'queue');
  assert.deepEqual(plan.args, freshAgentArgs('memda', ['--session', 's']));
  assert.ok(!plan.args.includes(PROMPT), 'a queue agent never gets the prompt as an operand');
});

// --- An agent with no launch operand is refused -------------------------------------------

test('dsh/opencode are refused with BEST_OF_AGENT_UNSUPPORTED naming the agent', () => {
  for (const agentType of ['dsh', 'opencode']) {
    assert.throws(
      () => bestOfLaunchPlan({ agentType, sourceArgs: [], prompt: PROMPT }),
      (error) => error.code === 'BEST_OF_AGENT_UNSUPPORTED' && error.message.includes(agentType),
      `${agentType} must be refused by name`,
    );
  }
  // Its aliases normalize to the same refusal.
  assert.throws(() => bestOfLaunchPlan({ agentType: 'deepseek_harness', sourceArgs: [], prompt: PROMPT }),
    (error) => error.code === 'BEST_OF_AGENT_UNSUPPORTED');
});

test('an unsafe prompt is refused as BEST_OF_PROMPT_UNSAFE, keeping the helper message', () => {
  for (const prompt of ['', '   ', null, 42, '--model opus', 'update']) {
    assert.throws(
      () => bestOfLaunchPlan({ agentType: 'claude', sourceArgs: ['--model', 'opus'], prompt }),
      (error) => error.code === 'BEST_OF_PROMPT_UNSAFE' && /launch prompt/i.test(error.message),
      `prompt ${JSON.stringify(prompt)} must be refused`,
    );
  }
});

// --- server.js wiring (source text only — server.js is never required) ----------------------------

test('server.js decides the plan BEFORE it prepares the worktree', () => {
  const body = functionSource(require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js'), '_launchBestOfAttempt');
  const planCall = body.indexOf('bestOfLaunchPlan(');
  const prepare = body.indexOf('_prepareCreatedSessionWorkspace(');
  const workspaceVar = body.indexOf('let workspace = null;');
  assert.ok(planCall >= 0, '_launchBestOfAttempt must call bestOfLaunchPlan');
  assert.ok(prepare > planCall, 'the plan must be computed before _prepareCreatedSessionWorkspace');
  assert.ok(workspaceVar > planCall,
    'the plan must be computed outside the cleanup try/catch, so a refusal cannot try to kill a session that does not exist');
});

test('server.js uses the plan args and queues only for mode queue', () => {
  const body = functionSource(require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js'), '_launchBestOfAttempt');
  assert.ok(body.includes('args: launchPlan.args,'), 'the prepared create must use exactly the planned args');
  assert.ok(!body.includes('bestOfFreshAgentArgs('),
    'the launch args are built once, by the plan (REPLACE IN PLACE)');
  const queueCall = body.indexOf('_bestOfQueuePrompt(sessionId, spec)');
  assert.ok(queueCall >= 0, 'the memda queue lane is kept');
  assert.ok(body.includes("if (launchPlan.mode === 'queue')"), 'the queue lane is gated on mode === queue');
  assert.ok(queueCall > body.indexOf('try {'), 'the queue lane still runs after a session exists');
});
