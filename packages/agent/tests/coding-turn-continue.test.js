'use strict';

// Compact-and-continue for interactive coding: a fixed turn cap that force-strips
// tools into a "summarize what's left" round turns "out of steps" into a dead-end
// ("I investigated; confirm and I'll apply it"). Interactive runs already have NO
// wall-clock deadline (run until done, like Claude Code / opencode); the turn counter
// was the last hard ceiling. When an interactive run is STILL making progress at the
// cap edge we extend the budget (bounded) + nudge it to land the edit instead.

const { test, describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { useTempMemdaSessionsDir } = require('./helpers/temp-memda-sessions');

const {
  runAgentLoop,
  resolveAgentTurnBudget,
  shouldExtendInteractiveBudget,
} = require('../coding-orchestrator');

let memdaSessionsStorage;
before(() => {
  memdaSessionsStorage = useTempMemdaSessionsDir();
});
after(() => {
  memdaSessionsStorage.cleanup();
});

// The turn-cap logic under test never looks at worktree snapshots, but the default
// SnapshotService runs ~10 synchronous `git` spawns per turn (captureStepStart /
// captureStepFinish -> coding/side-git-snapshot.js). The 52-turn test below spent
// most of its time in spawnSync and was killed at the 60 s unit budget whenever
// the host was loaded. Same stub as
// tests/redrive-winnability.test.js.
function noSnapshotCost() {
  return {
    async captureStepStart() { return { boundaryId: 'test-boundary' }; },
    async captureToolInput() { return null; },
    async captureStepFinish() { return { boundaryId: 'test-boundary', turnDiff: null }; },
  };
}

const okCall = (name = 'read_file', inputHash = 'h1') => ({ name, inputHash, ok: true });
const baseState = (over = {}) => ({
  enabled: true,
  interactive: true,
  turnIndex: 49,         // at the cap edge (turns - 1)
  turns: 50,
  turnExtensions: 0,
  maxExtensions: 12,
  absoluteMax: 200,
  recent: [okCall()],
  doomThreshold: 3,
  ...over,
});

describe('shouldExtendInteractiveBudget (gate)', () => {
  it('extends an interactive run that is still making progress at the cap edge', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState()), true);
  });

  it('does NOT extend before the cap edge', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({ turnIndex: 40 })), false);
  });

  it('does NOT extend when disabled by the kill-switch', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({ enabled: false })), false);
  });

  it('does NOT extend a non-interactive (headless/benchmark) run', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({ interactive: false })), false);
  });

  it('does NOT extend once the extension budget is spent', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({ turnExtensions: 12 })), false);
  });

  it('does NOT extend past the absolute ceiling', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({ turns: 200 })), false);
  });

  it('does NOT extend a run with no recent successful tool activity (idle/erroring)', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({ recent: [] })), false);
    assert.equal(shouldExtendInteractiveBudget(baseState({ recent: [{ name: 'run_shell', inputHash: 'x', ok: false }] })), false);
  });

  it('does NOT extend a doom-loop (the loop detector + its wrap-up own that case)', () => {
    const spinning = [okCall('read_file', 'same'), okCall('read_file', 'same'), okCall('read_file', 'same')];
    assert.equal(shouldExtendInteractiveBudget(baseState({ recent: spinning })), false);
  });

  it('DOES extend when recent calls vary (progressing, not spinning)', () => {
    const varied = [okCall('read_file', 'a'), okCall('grep_files', 'b'), okCall('read_file', 'c')];
    assert.equal(shouldExtendInteractiveBudget(baseState({ recent: varied })), true);
  });
});

describe('resolveAgentTurnBudget', () => {
  it('has no implicit turn ceiling for an interactive run', () => {
    assert.equal(resolveAgentTurnBudget({ interactive: true }), Infinity);
  });

  it('keeps automated runs bounded and honors explicit limits', () => {
    assert.equal(resolveAgentTurnBudget({ interactive: false }), 50);
    assert.equal(resolveAgentTurnBudget({ interactive: true, maxTurns: 7 }), 7);
    assert.equal(resolveAgentTurnBudget({ interactive: false, maxTurns: 9 }), 9);
  });
});

// ─── Todo-progress override (Change C) ──────────────────────────────────────
// While the model's own plan (currentTodos) still has unfinished items, keep
// extending past the extension-count / no-progress-streak / recent-activity
// gates — those gates exist to detect "nothing left to do", which does not
// apply while todos remain. The absolute ceiling and the identical-call
// doom-loop detector must still be respected either way.

describe('shouldExtendInteractiveBudget (todo-progress override)', () => {
  it('extends even past maxExtensions when unfinished todos remain', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      turnExtensions: 12, // == maxExtensions, would normally block
      hasUnfinishedTodos: true,
    })), true);
  });

  it('extends even with a noProgressStreak > 0 when unfinished todos remain', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      noProgressStreak: 3,
      hasUnfinishedTodos: true,
    })), true);
  });

  it('extends even with no recent successful tool activity when unfinished todos remain', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      recent: [],
      hasUnfinishedTodos: true,
    })), true);
  });

  it('extends past ALL three bypassed gates at once when unfinished todos remain', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      turnExtensions: 999,
      noProgressStreak: 5,
      recent: [{ name: 'run_shell', inputHash: 'x', ok: false }],
      hasUnfinishedTodos: true,
    })), true);
  });

  it('still does NOT extend past the absolute ceiling, even with unfinished todos', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      turns: 200,
      hasUnfinishedTodos: true,
    })), false);
  });

  it('still does NOT extend a doom-loop (identical-call looping), even with unfinished todos', () => {
    const spinning = [okCall('read_file', 'same'), okCall('read_file', 'same'), okCall('read_file', 'same')];
    assert.equal(shouldExtendInteractiveBudget(baseState({
      recent: spinning,
      hasUnfinishedTodos: true,
    })), false);
  });

  it('a headless (non-interactive) run with unfinished todos is still not extended', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      interactive: false,
      hasUnfinishedTodos: true,
    })), false);
  });

  it('a disabled kill-switch with unfinished todos is still not extended', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      enabled: false,
      hasUnfinishedTodos: true,
    })), false);
  });

  it('does NOT extend before the cap edge, even with unfinished todos', () => {
    assert.equal(shouldExtendInteractiveBudget(baseState({
      turnIndex: 40,
      hasUnfinishedTodos: true,
    })), false);
  });
});

// ─── End-to-end through runAgentLoop (stream path) ──────────────────────────

function makeCwd() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-turn-continue-'));
  fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
  return cwd;
}

// Provider that "works" (a successful read_file) for the first two turns, then
// answers — so a 2-turn budget would strip tools on turn 2, but an extended budget
// lets it keep its tools and finish on its own terms.
function makeWorkingProvider(cwd) {
  const seen = [];
  const provider = {
    type: 'fake-provider',
    async chat(params) {
      seen.push(params);
      if (seen.length <= 2) {
        return {
          content: 'Inspecting context.',
          toolCalls: [{ id: `read-${seen.length}`, name: 'read_file', input: { file_path: path.join(cwd, 'README.md') } }],
          stopReason: 'tool_use',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      }
      return { content: 'DONE', toolCalls: [], stopReason: 'end_turn', provider: 'fake-provider', model: 'fake-model' };
    },
  };
  provider._seen = seen;
  return provider;
}

const READ_ONLY_INTENT = { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' };
const directiveSeen = (provider) => provider._seen.some(p =>
  JSON.stringify(p.messages || []).includes('STOP investigating and APPLY'));

function withFlag(value, fn) {
  const prev = process.env.MEMDA_CODING_TURN_CONTINUE;
  if (value === undefined) delete process.env.MEMDA_CODING_TURN_CONTINUE;
  else process.env.MEMDA_CODING_TURN_CONTINUE = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.MEMDA_CODING_TURN_CONTINUE;
      else process.env.MEMDA_CODING_TURN_CONTINUE = prev;
    });
}

test('interactive run still working at the cap edge gets extended + an apply-now nudge', async () => {
  const cwd = makeCwd();
  const provider = makeWorkingProvider(cwd);
  try {
    await withFlag(undefined, () => runAgentLoop('investigate then fix', {
      cwd, provider, model: 'fake-model', maxTurns: 2, interactive: true, codingIntent: READ_ONLY_INTENT, snapshotService: noSnapshotCost(),
    }));
    // Without the extension a 2-turn budget calls the provider exactly twice (the 2nd
    // tool-less). The extension lets it run past the cap to deliver its own answer.
    assert.ok(provider._seen.length > 2, `expected >2 provider calls, got ${provider._seen.length}`);
    assert.ok(directiveSeen(provider), 'the apply-now directive was injected after the extension');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('kill-switch off (MEMDA_CODING_TURN_CONTINUE=0) keeps the hard cap — no extension', async () => {
  const cwd = makeCwd();
  const provider = makeWorkingProvider(cwd);
  try {
    await withFlag('0', () => runAgentLoop('investigate then fix', {
      cwd, provider, model: 'fake-model', maxTurns: 2, interactive: true, codingIntent: READ_ONLY_INTENT, snapshotService: noSnapshotCost(),
    }));
    // Pre-existing at HEAD this asserted exactly 2 calls — the pre-WP-3/D-9
    // accounting. Unrelated to this branch: resolveTurnAccounting()
    // (coding-orchestrator.js, ~line 1429) reserves one extra tool-less
    // wrap-up round ON TOP OF the `maxTurns` usable tool-turn budget
    // (WRAPUP_RESERVE_TURNS), so a 2-turn hard cap without any extension is
    // 2 usable tool turns + 1 wrap-up round = 3 provider calls, not 2. The
    // hard cap itself is still honored — no extension beyond that 3rd,
    // tool-less round happens, which the directiveSeen() assertion below
    // still verifies.
    assert.equal(provider._seen.length, 3, 'stops at the 2-turn cap plus its one reserved tool-less wrap-up round');
    assert.ok(!directiveSeen(provider), 'no extension directive when disabled');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('headless run is never extended (the cap protects CI/background work)', async () => {
  const cwd = makeCwd();
  const provider = makeWorkingProvider(cwd);
  try {
    await withFlag(undefined, () => runAgentLoop('investigate then fix', {
      cwd, provider, model: 'fake-model', maxTurns: 2, headless: true, codingIntent: READ_ONLY_INTENT, snapshotService: noSnapshotCost(),
    }));
    // See the kill-switch test above: the reserved tool-less wrap-up round
    // (WRAPUP_RESERVE_TURNS) makes a 2-turn hard cap 3 provider calls, not
    // 2, independent of the interactive-extension machinery this test is
    // actually about.
    assert.equal(provider._seen.length, 3, 'headless honors the hard cap plus its one reserved tool-less wrap-up round');
    assert.ok(!directiveSeen(provider), 'no extension directive for headless');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('interactive run without an explicit limit continues past the default ceiling with extensions disabled', async () => {
  const cwd = makeCwd();
  const TOOL_TURNS = 52;
  let calls = 0;
  const provider = {
    type: 'fake-provider',
    async chat() {
      calls += 1;
      if (calls <= TOOL_TURNS) {
        return {
          content: `Inspecting ${calls}.`,
          toolCalls: [{
            id: `read-${calls}`,
            name: 'read_file',
            input: { file_path: path.join(cwd, `item-${calls}.txt`) },
          }],
          stopReason: 'tool_use',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      }
      return {
        content: 'DONE',
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };
  const toolRegistry = {
    async getDefinitions() {
      return [{
        name: 'read_file',
        description: 'Read a test item.',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      }];
    },
    async execute() {
      return { content: 'ok' };
    },
  };

  try {
    const result = await withFlag('0', () => runAgentLoop('Inspect all items and report.', {
        cwd,
        provider,
        model: 'fake-model',
        interactive: true,
        codingIntent: READ_ONLY_INTENT,
        toolRegistry,
        permissionService: { authorize: async () => ({ decision: 'allow', source: 'test' }) },
        persistTranscript: false,
        snapshotService: noSnapshotCost(),
      }));

    assert.equal(result.success, true);
    assert.equal(calls, TOOL_TURNS + 1);
    assert.equal(result.output.trim(), 'DONE');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
