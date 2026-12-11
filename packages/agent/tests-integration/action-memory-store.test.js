'use strict';

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ActionMemoryStore,
  defaultActionMemoryDbPath,
  normalizeAction,
} = require('../coding/action-memory-store');
const { ActionMemoryPolicy } = require('../coding/action-memory-policy');
const { createBoundedActionMemoryEmbedder } = require('../coding/action-memory-embedder');

const cleanup = [];

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-action-memory-'));
  cleanup.push(dir);
  return new ActionMemoryStore({
    dbPath: path.join(dir, 'action-memory.db'),
    artifactsDir: path.join(dir, 'artifacts'),
    now: () => '2026-06-16T12:00:00.000Z',
    logger: { warn() {} },
  });
}

afterEach(() => {
  while (cleanup.length) fs.rmSync(cleanup.pop(), { recursive: true, force: true });
});

describe('ActionMemoryStore', () => {
  test('uses MEMDA_DATA_DIR side memory by default', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-action-memory-home-'));
    cleanup.push(dir);
    assert.equal(
      defaultActionMemoryDbPath({ MEMDA_DATA_DIR: dir }),
      path.join(dir, 'action-memory', 'action-memory.db')
    );
  });

  test('records payloads as side artifacts and retrieves model-neutral candidates', () => {
    const store = tempStore().init();
    const entry = store.recordActionMemoryEntry({
      context: {
        familyId: 'wf-repeat',
        repo: 'memda',
        intent: 'tool-use-replay',
        intendedTool: 'apply_patch',
        sequence: 'read_file > run_shell',
        lastTool: 'run_shell',
        taskText: 'Fix the repeated local workflow.',
      },
      action: {
        toolName: 'apply_patch',
        input: {
          patch_text: '*** Begin Patch\n*** Update File: src/app.js\n@@\n-old\n+new\n*** End Patch\n',
        },
      },
      outcome: { status: 'verified_passed', confidence: 0.95, verified: true },
      source: { kind: 'codex-jsonl', sessionId: 's1', toolCallId: 'call_patch', rowId: 'source-row-1' },
      model: { provider: 'ollama', modelId: 'qwen2.5-coder:7b', toolFormat: 'openai-tools' },
    });

    assert.ok(entry.id.startsWith('am_'));
    assert.ok(fs.existsSync(entry.payloadArtifactPath));
    assert.match(entry.payloadPreview, /apply_patch/);

    const candidates = store.searchActionMemoryCandidates({
      context: {
        familyId: 'wf-repeat',
        repo: 'memda',
        intent: 'tool-use-replay',
        intendedTool: 'apply_patch',
        sequence: 'read_file > run_shell',
        lastTool: 'run_shell',
        taskText: 'Fix the repeated local workflow.',
      },
      prediction: { name: 'apply_patch', input: {} },
      toolName: 'apply_patch',
    });

    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].modelId, 'qwen2.5-coder:7b');
    assert.equal(candidates[0].sourceRowId, 'source-row-1');
    assert.equal(candidates[0].tool, 'apply_patch');
    assert.match(candidates[0].input.patch_text, /Update File: src\/app\.js/);
    assert.ok(candidates[0].score >= 100);
  });

  test('keeps the search index in memory and rebuilds it from opaque filesystem artifacts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-action-memory-artifact-only-'));
    cleanup.push(dir);
    const dbPath = path.join(dir, 'must-not-exist.db');
    const artifactsDir = path.join(dir, 'artifacts');
    const options = {
      dbPath,
      artifactsDir,
      now: () => '2026-06-16T12:00:00.000Z',
      logger: { warn() {} },
    };
    const first = new ActionMemoryStore(options).init();
    const entry = first.recordActionMemoryEntry({
      context: { familyId: 'wf-artifact', intendedTool: 'run_shell' },
      action: { toolName: 'run_shell', input: { command: 'npm test' } },
      outcome: { status: 'verified_passed', confidence: 1 },
      source: { kind: 'opt-in-eval', sessionId: 'private-session', toolCallId: 'private-call' },
    });

    assert.equal(fs.existsSync(dbPath), false);
    assert.doesNotMatch(path.basename(entry.payloadArtifactPath), /private-session|private-call|run_shell/);
    first.close();

    const reopened = new ActionMemoryStore(options).init();
    const candidates = reopened.searchActionMemoryCandidates({
      context: { familyId: 'wf-artifact', intendedTool: 'run_shell' },
      toolName: 'run_shell',
    });
    assert.equal(fs.existsSync(dbPath), false);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].input.command, 'npm test');
    reopened.close();
  });

  test('stores provider/model as metadata, not retrieval partition', () => {
    const store = tempStore().init();
    store.recordActionMemoryEntry({
      context: {
        familyId: 'wf-test',
        repo: 'repo',
        intent: 'verify',
        intendedTool: 'run_shell',
        sequence: 'edit_file',
        taskText: 'Run verification.',
      },
      action: { toolName: 'run_shell', input: { command: 'npm test' } },
      outcome: { status: 'verified_passed', confidence: 0.9 },
      source: { kind: 'claude-jsonl', sessionId: 's2', toolCallId: 'call_test' },
      model: { provider: 'vllm', modelId: 'meta-llama/Llama-3.1-8B-Instruct', toolFormat: 'llama3_json' },
    });

    const selected = store.selectActionMemoryCandidate({
      context: {
        familyId: 'wf-test',
        repo: 'repo',
        intent: 'verify',
        intendedTool: 'run_shell',
        sequence: 'edit_file',
        taskText: 'Run verification.',
      },
      prediction: { name: 'run_shell', input: {} },
      toolName: 'run_shell',
      minScore: 90,
    });

    assert.equal(selected.selection.accepted, true);
    assert.equal(selected.selection.input.command, 'npm test');

    const audit = store.recordSelectionAudit({
      mode: 'audit',
      model: { provider: 'mlx', modelId: 'google/gemma-3n-E4B-it' },
      prediction: { name: 'run_shell', input: {} },
      selected: selected.selection,
      candidates: selected.candidates,
      reason: 'unit-test',
    });
    assert.ok(audit.id.startsWith('ams_'));
  });

  test('hard purge removes exact prompt rows and payloads while unqualified legacy rows fail closed', () => {
    const store = tempStore().init();
    const exact = store.recordActionMemoryEntry({
      context: { taskText: 'secret task' },
      action: { toolName: 'run_shell', input: { command: 'echo secret' } },
      outcome: { status: 'succeeded' },
      source: {
        kind: 'live-session', sessionId: 'run-1', toolCallId: 'call-1',
        conversationSessionId: 'conversation-1', sourceMessageId: 'source-1',
        sourceTurnId: 'turn-1', contentGeneration: 3,
      },
    });
    store.recordSelectionAudit({
      sessionId: 'conversation-1', prompt: 'secret task', candidates: [{ id: exact.id }],
      selected: { id: exact.id },
      context: {
        conversationSessionId: 'conversation-1', sourceMessageId: 'source-1',
        sourceTurnId: 'turn-1', contentGeneration: 3,
      },
    });
    const closure = {
      sessions: ['conversation-1'], sourceMessageIds: ['source-1'],
      turns: ['turn-1'], attempts: [],
    };
    assert.equal(store.promptPurgeReadiness(closure).ready, true);
    assert.equal(fs.existsSync(exact.payloadArtifactPath), true);
    store.purgePromptFamily(closure);
    assert.equal(fs.existsSync(exact.payloadArtifactPath), false);
    assert.equal(store.verifyPromptFamilyAbsent(closure).absent, true);

    store.recordActionMemoryEntry({
      context: { taskText: 'legacy task' },
      action: { toolName: 'run_shell', input: { command: 'echo legacy' } },
      source: { kind: 'live-session', sessionId: 'conversation-1', toolCallId: 'legacy-call' },
    });
    const blocked = store.promptPurgeReadiness(closure);
    assert.equal(blocked.ready, false);
    assert.equal(blocked.reason, 'action_memory_provenance_unqualified');
    assert.throws(() => store.purgePromptFamily(closure), (error) => (
      error.code === 'action_memory_provenance_unqualified'
    ));
  });

  test('retrieves contextual memories before recency fallback limit', () => {
    const store = tempStore().init();
    const target = store.recordActionMemoryEntry({
      context: {
        familyId: 'wf-old',
        repo: 'repo',
        intent: 'verify',
        intendedTool: 'run_shell',
        sequence: 'edit_file',
        taskText: 'Run verification.',
      },
      action: { toolName: 'run_shell', input: { command: 'npm test' } },
      outcome: { status: 'verified_passed', confidence: 0.9 },
      source: { kind: 'codex-jsonl', sessionId: 's-old', toolCallId: 'call_target' },
    });
    for (let i = 0; i < 5; i += 1) {
      store.recordActionMemoryEntry({
        context: {
          familyId: `wf-new-${i}`,
          repo: 'repo',
          intent: 'other',
          intendedTool: 'run_shell',
          sequence: 'run_shell',
          taskText: 'Other task.',
        },
        action: { toolName: 'run_shell', input: { command: `echo unrelated-${i}` } },
        outcome: { status: 'verified_passed', confidence: 0.9 },
        source: { kind: 'codex-jsonl', sessionId: `s-new-${i}`, toolCallId: `call_${i}` },
      });
    }

    const candidates = store.searchActionMemoryCandidates({
      context: {
        familyId: 'wf-old',
        repo: 'repo',
        intent: 'verify',
        intendedTool: 'run_shell',
        sequence: 'edit_file',
        taskText: 'Run verification.',
      },
      prediction: { name: 'run_shell', input: {} },
      toolName: 'run_shell',
      limit: 2,
    });

    assert.equal(candidates[0].id, target.id);
    assert.equal(candidates[0].input.command, 'npm test');
  });

  test('normalizes command and target hashes without storing absolute cwd text', () => {
    const action = normalizeAction({ name: 'run_shell', input: { command: 'npm   test' } });
    assert.equal(action.commandHash.length, 64);
    assert.equal(action.targetKind, 'command');
  });

  test('real store candidates retain bounded task previews for production embedding rerank', async () => {
    const store = tempStore().init();
    for (const [toolCallId, taskText, command] of [
      ['tc-tests', 'Run the focused unit tests for the routing fix.', 'npm test'],
      ['tc-lint', 'Run the repository lint checks after editing.', 'npm run lint'],
    ]) {
      store.recordActionMemoryEntry({
        context: { familyId: 'wf-preview', repo: 'repo', intent: 'verify', taskText },
        action: { toolName: 'run_shell', input: { command } },
        outcome: { status: 'verified_passed', confidence: 1 },
        source: { kind: 'live-session', sessionId: 'source-preview', toolCallId },
      });
    }
    const embeddedTexts = [];
    // No shrunk production timeout: the embedder's own
    // default budget is 1500 ms (`coding/action-memory-embedder.js:10,17`, and
    // `finiteDuration` clamps 0 up to 1 ms rather than disabling the timer), so
    // the 25 ms literal is dropped instead of replaced — this adapter answers
    // inline and never races the guard.
    const embedder = createBoundedActionMemoryEmbedder({
      embedBatch: async (texts) => {
        embeddedTexts.push(...texts);
        return texts.map((_, index) => [index + 1, 1]);
      },
      logger: { warn() {} },
    });
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar', limit: 2 });
    const result = await policy.retrieveExemplars({
      context: { familyId: 'wf-preview', repo: 'repo', intent: 'verify', taskText: 'Verify this change.' },
      toolName: 'run_shell',
      limit: 2,
      embedder,
      auditInjection: false,
    });

    assert.equal(result.exemplars.length, 2);
    assert.equal(embeddedTexts[0], 'Verify this change.');
    assert.ok(embeddedTexts.includes('Run the focused unit tests for the routing fix.'));
    assert.ok(embeddedTexts.includes('Run the repository lint checks after editing.'));
    assert.ok(embeddedTexts.slice(1).every((text) => text.length > 0 && text.length <= 500));
  });

  // A non-string repoKey/repo used to be silently stringified
  // by String(value || '') into the literal text "[object Object]" and
  // written to disk. A row whose repo_key is exactly "[object Object]" is
  // permanently unmatchable by any real repo; the writer must reject it.
  test('recordActionMemoryEntry rejects a non-string repo/repoKey instead of writing "[object Object]"', () => {
    const store = tempStore().init();
    assert.throws(
      () => store.recordActionMemoryEntry({
        context: { repo: { not: 'a string' }, intent: 'tool-use-replay' },
        action: { toolName: 'run_shell', input: { command: 'echo hi' } },
        outcome: { status: 'verified_passed', confidence: 1 },
        source: { kind: 'live-session', sessionId: 's1', toolCallId: 't1' },
      }),
      TypeError,
    );
    assert.throws(
      () => store.recordActionMemoryEntry({
        context: { repoKey: ['also', 'not', 'a', 'string'], intent: 'tool-use-replay' },
        action: { toolName: 'run_shell', input: { command: 'echo hi' } },
        outcome: { status: 'verified_passed', confidence: 1 },
        source: { kind: 'live-session', sessionId: 's2', toolCallId: 't2' },
      }),
      TypeError,
    );
  });
});
