'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  ActionMemoryPolicy,
  executeToolCallWithActionMemoryPolicy,
  formatExemplars,
  cosineSimilarity,
} = require('../coding/action-memory-policy');
// packages/agent/eval/** is not part of the OSS export: the eval splits helper is an optional
// require. Absent, the two cases that assert on it are skipped by their own `skip:`.
let hasSyntheticPass = null;
try { ({ hasSyntheticPass } = require('../eval/eval-splits')); } // optional: the eval helper may be absent
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }

function fakeStore(candidates = []) {
  return {
    searchActionMemoryCandidates() { return candidates; },
    selectActionMemoryCandidate() {
      const top = candidates[0];
      return { selection: top ? { ...top, accepted: true } : null, candidates };
    },
    recordSelectionAudit() { return null; },
  };
}

describe('action-memory exemplar (honest RAG) mode', () => {
  test('off mode neither retrieves nor logs a selection', async () => {
    let searches = 0;
    let audits = 0;
    const store = fakeStore([{ id: 'memory', tool: 'run_shell', input: { command: 'npm test' } }]);
    store.selectActionMemoryCandidate = () => { searches += 1; return { selection: null, candidates: [] }; };
    store.recordSelectionAudit = () => { audits += 1; };
    const policy = new ActionMemoryPolicy({ store, mode: 'off' });
    const evaluated = await policy.evaluateToolCall({ call: { name: 'run_shell', input: { command: 'npm lint' } } });
    assert.equal(evaluated.decision.action, 'skip');
    assert.equal(searches, 0);
    assert.equal(audits, 0);
  });

  test('empty exemplar store injects nothing and writes no empty selection audit', async () => {
    let audits = 0;
    const store = fakeStore([]);
    store.recordSelectionAudit = () => { audits += 1; };
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const retrieved = await policy.retrieveExemplars({ context: { taskText: 'fix tests' } });
    const evaluated = await policy.evaluateToolCall({
      call: { name: 'run_shell', input: { command: 'npm test' } },
      context: { taskText: 'fix tests' },
    });
    assert.deepEqual(retrieved, { exemplars: [], text: '' });
    assert.equal(evaluated.decision.reason, 'no_candidate');
    assert.equal(audits, 0);
  });

  test('exemplar mode never mutates the model call', async () => {
    const store = fakeStore([{ id: 'm1', tool: 'edit_file', input: { file_path: 'a.js', old_string: 'x', new_string: 'y' }, score: 200, accepted: true }]);
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const call = { name: 'edit_file', input: { file_path: 'mine.js' } };
    const out = await policy.evaluateToolCall({ call, context: { taskText: 'add health' } });
    assert.equal(out.decision.action, 'exemplar');
    assert.equal(out.decision.mutatedByMemory, false);
    // call is unchanged — the model keeps its own input
    assert.deepEqual(out.call.input, { file_path: 'mine.js' });
  });

  test('nonempty exemplar selection writes one auditable selection row', async () => {
    let audit = null;
    const store = fakeStore([{ id: 'm1', tool: 'run_shell', input: { command: 'npm test' }, score: 200 }]);
    store.recordSelectionAudit = (row) => { audit = row; };
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const evaluated = await policy.evaluateToolCall({
      call: { name: 'run_shell', input: { command: 'npm lint' } },
      context: { taskText: 'verify' },
      sessionId: 's-exemplar',
    });
    assert.equal(evaluated.decision.action, 'exemplar');
    assert.equal(evaluated.candidates.length, 1);
    assert.equal(audit.candidates.length, 1);
    assert.equal(audit.sessionId, 's-exemplar');
  });

  test('apply mode still mutates AND is flagged mutatedByMemory', async () => {
    const store = fakeStore([{ id: 'm1', tool: 'edit_file', input: { file_path: 'a.js', old_string: 'x', new_string: 'y' }, score: 200, accepted: true }]);
    const policy = new ActionMemoryPolicy({ store, mode: 'apply', minScore: 0, minMargin: 0 });
    const call = { name: 'edit_file', input: { file_path: 'mine.js' } };
    const out = await policy.evaluateToolCall({ call, context: {} });
    assert.equal(out.decision.action, 'apply');
    assert.equal(out.decision.mutatedByMemory, true);
    assert.equal(out.call.input.file_path, 'a.js');
  });

  test('retrieveExemplars returns formatted verified examples without mutating', async () => {
    const store = fakeStore([
      { id: 'm1', tool: 'run_shell', input: { command: 'npm test' }, outcomeStatus: 'verified_passed', score: 180 },
      { id: 'm2', tool: 'edit_file', input: { file_path: 'server.js', old_string: 'a', new_string: 'b' }, outcomeStatus: 'verified_passed', score: 160 },
    ]);
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const { exemplars, text } = await policy.retrieveExemplars({ context: { taskText: 'fix /health' }, toolName: 'run_shell', limit: 2 });
    assert.equal(exemplars.length, 2);
    assert.equal(exemplars[0].tool, 'run_shell');
    assert.match(text, /MEMORY/);
    assert.match(text, /npm test/);
  });
});

describe('action-memory execution tagging', () => {
  test('apply execution is tagged memoryMutatedToolResults so eval excludes it', { skip: !hasSyntheticPass && 'eval module not in this tree' }, async () => {
    const store = fakeStore([{ id: 'm1', tool: 'run_shell', input: { command: 'npm test' }, score: 200, accepted: true }]);
    const policy = new ActionMemoryPolicy({ store, mode: 'apply', minScore: 0, minMargin: 0 });
    const execution = await executeToolCallWithActionMemoryPolicy({
      call: { name: 'run_shell', input: { command: 'echo wrong' } },
      policy,
      execute: async () => ({ ok: true, result: 'done' }),
    });
    assert.equal(execution.actionMemory.action, 'apply');
    assert.equal(execution.memoryMutatedToolResults, 1);
    // eval-splits must treat this as a non-capability (synthetic-equivalent) pass
    assert.equal(hasSyntheticPass({ raw: execution }), true);
  });

  test('exemplar execution is NOT flagged (legitimate model pass)', { skip: !hasSyntheticPass && 'eval module not in this tree' }, async () => {
    const store = fakeStore([{ id: 'm1', tool: 'run_shell', input: { command: 'npm test' }, score: 200 }]);
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const execution = await executeToolCallWithActionMemoryPolicy({
      call: { name: 'run_shell', input: { command: 'npm test' } },
      policy,
      execute: async () => ({ ok: true, result: 'done' }),
    });
    assert.equal(execution.actionMemory.action, 'exemplar');
    assert.equal(execution.actionMemory.mutated, false);
    assert.equal(hasSyntheticPass({ raw: execution }), false);
  });
});

describe('action-memory embedding rerank', () => {
  test('cosineSimilarity basics', () => {
    assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([], [1]), 0);
  });

  test('retrieveExemplars re-ranks by embedding similarity to the task', async () => {
    const store = fakeStore([
      { id: 'far', tool: 'run_shell', input: { command: 'rm -rf build' }, taskPreview: 'delete build artifacts', score: 300 },
      { id: 'near', tool: 'run_shell', input: { command: 'npm test' }, taskPreview: 'run the tests', score: 100 },
    ]);
    // fake embedder: map known phrases to vectors so "near" is closest to the task
    const vecFor = (t) => {
      if (/run the tests|run tests for/i.test(t)) return [1, 0];
      if (/delete build/i.test(t)) return [0, 1];
      return [0.9, 0.1]; // the task text
    };
    const embedder = { embed: async (texts) => texts.map(vecFor) };
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const { exemplars } = await policy.retrieveExemplars({
      context: { taskText: 'run tests for the project' },
      toolName: 'run_shell',
      limit: 2,
      embedder,
    });
    // Despite lower store score, the embedding-near candidate ranks first.
    assert.equal(exemplars[0].input.command, 'npm test');
  });

  test('configured embedding timeout opens a circuit and deterministically falls back to lexical order', async () => {
    let calls = 0;
    const store = fakeStore([
      { id: 'first', tool: 'run_shell', input: { command: 'npm test' }, taskPreview: 'tests', score: 200 },
      { id: 'second', tool: 'run_shell', input: { command: 'npm lint' }, taskPreview: 'lint', score: 100 },
    ]);
    const { createBoundedActionMemoryEmbedder } = require('../coding/action-memory-embedder');
    const embedder = createBoundedActionMemoryEmbedder({
      embedBatch: async () => { calls += 1; return new Promise(() => {}); },
      timeoutMs: 5,
      failureThreshold: 1,
      cooldownMs: 60_000,
      logger: { warn() {} },
    });
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const first = await policy.retrieveExemplars({ context: { taskText: 'run checks' }, limit: 2, embedder });
    const second = await policy.retrieveExemplars({ context: { taskText: 'run checks' }, limit: 2, embedder });
    assert.equal(first.exemplars[0].input.command, 'npm test');
    assert.equal(second.exemplars[0].input.command, 'npm test');
    assert.equal(calls, 1, 'open circuit should skip the configured adapter during cooldown');
  });

  test('explicit configured adapter is called with a bounded request timeout', async () => {
    const Module = require('node:module');
    const { createConfiguredActionMemoryEmbedder } = require('../coding/action-memory-embedder');
    let received = null;
    let globalProbeCount = 0;
    const originalLoad = Module._load;
    Module._load = function loadWithoutGlobalEmbeddingProbe(request, parent, isMain) {
      if (request === '../embeddings' && parent?.filename?.endsWith('/coding/action-memory-embedder.js')) {
        globalProbeCount += 1;
      }
      return originalLoad.call(this, request, parent, isMain);
    };

    let vectors;
    try {
      const embedder = createConfiguredActionMemoryEmbedder({
        embedBatch: async (texts, options) => {
          received = { texts, options };
          return texts.map((_, index) => [index, 1]);
        },
        timeoutMs: 25,
        logger: { warn() {} },
      });
      vectors = await embedder.embed(['one', 'two']);
    } finally {
      Module._load = originalLoad;
    }

    assert.deepEqual(vectors, [[0, 1], [1, 1]]);
    assert.deepEqual(received.texts, ['one', 'two']);
    assert.equal(received.options.timeoutMs, 25);
    assert.equal(globalProbeCount, 0, 'explicit adapter must not probe global embedding infrastructure');
  });
});

describe('formatExemplars', () => {
  test('empty → empty string; non-empty → labeled block', () => {
    assert.equal(formatExemplars([]), '');
    const text = formatExemplars([{ tool: 'read_file', input: { file_path: 'a.js' }, outcome: 'verified' }]);
    assert.match(text, /read_file/);
    assert.match(text, /verified/);
  });
});
