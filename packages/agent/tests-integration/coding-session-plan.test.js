'use strict';

// A multi-turn coding session re-investigated from scratch every
// time the user yielded ("go ahead", "continue") because the agent's plan/todos
// lived only in a per-run variable, wiped at turn end. session-plan persists the
// plan in brain KV so the next turn resumes the open checklist instead of
// restarting. Mirrors OpenCode/Claude Code's session-scoped TodoWrite.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readSessionPlan, writeSessionPlan, formatSessionPlanForPrompt, KEY_PREFIX } = require('../coding/session-plan');

function fakeBrain() {
  const store = new Map();
  return {
    store,
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
}

const TODOS = [
  { content: 'Read index.html + gallery CSS', status: 'completed' },
  { content: 'Align gallery to a complete 3x3 grid', status: 'in_progress' },
  { content: 'Verify in a browser screenshot', status: 'pending' },
];

test('writes and reads back a plan for a session', () => {
  const brain = fakeBrain();
  const out = writeSessionPlan(brain, 'sess-1', TODOS);
  assert.deepEqual(out, TODOS);
  assert.deepEqual(readSessionPlan(brain, 'sess-1'), TODOS);
});

test('a later turn overwrites the plan with the full latest list (the tool sends full state)', () => {
  const brain = fakeBrain();
  writeSessionPlan(brain, 'sess-1', TODOS);
  const next = [{ content: 'Align gallery to a complete 3x3 grid', status: 'completed' }, { content: 'Verify in a browser screenshot', status: 'in_progress' }];
  writeSessionPlan(brain, 'sess-1', next);
  assert.deepEqual(readSessionPlan(brain, 'sess-1'), next);
});

test('normalizes bad input: drops empty content, defaults unknown status to pending, caps length', () => {
  const brain = fakeBrain();
  const out = writeSessionPlan(brain, 'sess-1', [
    { content: '  ok  ', status: 'weird' },
    { content: '', status: 'pending' },
    { nope: true },
    'not-an-object',
  ]);
  assert.deepEqual(out, [{ content: 'ok', status: 'pending' }]);
});

test('keeps sessions independent', () => {
  const brain = fakeBrain();
  writeSessionPlan(brain, 'sess-1', [{ content: 'a', status: 'pending' }]);
  writeSessionPlan(brain, 'sess-2', [{ content: 'b', status: 'pending' }]);
  assert.deepEqual(readSessionPlan(brain, 'sess-1'), [{ content: 'a', status: 'pending' }]);
  assert.deepEqual(readSessionPlan(brain, 'sess-2'), [{ content: 'b', status: 'pending' }]);
});

test('tolerates a missing brain or corrupt KV (never throws)', () => {
  assert.deepEqual(writeSessionPlan(null, 'sess-1', TODOS), TODOS);
  assert.deepEqual(readSessionPlan(null, 'sess-1'), []);
  const brain = fakeBrain();
  brain.setKv(KEY_PREFIX + 'sess-1', '{not json');
  assert.deepEqual(readSessionPlan(brain, 'sess-1'), []);
});

test('formatSessionPlanForPrompt renders open items and tells the agent to continue', () => {
  const block = formatSessionPlanForPrompt(TODOS);
  assert.match(block, /<session_plan>/);
  assert.match(block, /CONTINUE it/);
  assert.match(block, /Align gallery to a complete 3x3 grid/);
  assert.match(block, /\[x\] Read index\.html/);
  assert.match(block, /\[~\] Align gallery/);
  assert.match(block, /\[ \] Verify in a browser/);
});

test('formatSessionPlanForPrompt is empty when there is no plan or all items are done', () => {
  assert.equal(formatSessionPlanForPrompt([]), '');
  assert.equal(formatSessionPlanForPrompt(null), '');
  assert.equal(formatSessionPlanForPrompt([{ content: 'done', status: 'completed' }]), '', 'all-completed → nothing to resume');
});

// Integration: prove the orchestrator (1) surfaces a persisted plan in the LIVE
// system prompt at the START of a turn, and (2) persists the agent's update_todos
// back to brain KV so the NEXT turn can resume it.
test('orchestrator surfaces a persisted plan and writes the agent\'s todos back', async () => {
  const orchestrator = require('../coding-orchestrator');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plan-')));
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  const store = new Map([[KEY_PREFIX + 'chat-1', JSON.stringify([
    { content: 'Align the gallery grid', status: 'in_progress' },
    { content: 'Screenshot to verify', status: 'pending' },
  ])]]);
  const brain = {
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
  let capturedSystem = '';
  let calls = 0;
  const provider = {
    type: 'fake-provider',
    async chat(opts) {
      if (!capturedSystem) capturedSystem = String(opts.system || '');
      calls++;
      if (calls === 1) {
        // Agent reports the grid is done; one item still open.
        return {
          content: 'Marking the grid done.',
          toolCalls: [{ id: 'todo-1', name: 'update_todos', input: { todos: [
            { content: 'Align the gallery grid', status: 'completed' },
            { content: 'Screenshot to verify', status: 'in_progress' },
          ] } }],
          stopReason: 'tool_use', provider: 'fake-provider', model: 'fake-1',
        };
      }
      return { content: 'Done.', toolCalls: [], stopReason: 'end_turn', provider: 'fake-provider', model: 'fake-1' };
    },
  };
  try {
    await orchestrator.runAgentLoop('continue', {
      cwd,
      chatSessionId: 'chat-1',
      brain,
      provider,
      model: 'fake-1',
      mode: 'build',
      maxTurns: 3,
      interactive: true,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
    });
    assert.match(capturedSystem, /<session_plan>/, 'persisted plan surfaced in the live prompt');
    assert.ok(capturedSystem.includes('Align the gallery grid'), 'plan items present in the prompt');
    const saved = readSessionPlan(brain, 'chat-1');
    assert.ok(saved.some((t) => t.content === 'Align the gallery grid' && t.status === 'completed'), 'agent update_todos persisted back to brain KV for the next turn');
  } finally {
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
