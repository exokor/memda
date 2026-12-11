'use strict';

// "Absence of evidence is never an assertion."
// Guards two things:
//   (action-memory-policy.js): an exemplar with no recorded outcome must
//     render as `→ unknown`, never `→ verified`.
//   (action-memory-store.js): `outcome_status = 'unknown'` must not score
//     as positive evidence — it must not survive a positiveOnly candidate search.

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ActionMemoryStore } = require('../coding/action-memory-store');
const { ActionMemoryPolicy, formatExemplars } = require('../coding/action-memory-policy');

const cleanup = [];

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-action-memory-absence-'));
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

describe('absence of evidence renders and scores as unknown, never verified', () => {
  test('an exemplar with no recorded outcome renders as "→ unknown", never "→ verified"', async () => {
    const store = fakeStore([
      { id: 'no-evidence', tool: 'run_shell', input: { command: 'npm test' }, score: 100 },
    ]);
    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const { exemplars, text } = await policy.retrieveExemplars({
      context: { taskText: 'run tests' },
      toolName: 'run_shell',
      limit: 1,
    });
    assert.equal(exemplars[0].outcome, 'unknown');
    assert.match(text, /→ unknown/);
    assert.doesNotMatch(text, /→ verified\b/);
  });

  test('formatExemplars renders the unknown outcome directly', () => {
    const text = formatExemplars([{ tool: 'read_file', input: { file_path: 'a.js' }, outcome: 'unknown' }]);
    assert.match(text, /→ unknown/);
  });

  test('outcome_status="unknown" no longer scores as positive: it is excluded from positiveOnly search', () => {
    const store = tempStore().init();
    store.recordActionMemoryEntry({
      context: { familyId: 'wf-unknown', intendedTool: 'run_shell', taskText: 'run tests' },
      action: { toolName: 'run_shell', input: { command: 'npm test' } },
      outcome: { status: 'unknown' },
      source: { kind: 'codex-jsonl', sessionId: 's-unknown', toolCallId: 'call-unknown' },
    });

    const candidates = store.searchActionMemoryCandidates({
      context: { familyId: 'wf-unknown', intendedTool: 'run_shell' },
      toolName: 'run_shell',
      positiveOnly: true,
    });
    assert.equal(candidates.length, 0);
  });

  test('a fixture whose candidates are ALL unknown yields no injected exemplar', async () => {
    const store = tempStore().init();
    store.recordActionMemoryEntry({
      context: { familyId: 'wf-all-unknown', intendedTool: 'run_shell', taskText: 'run tests' },
      action: { toolName: 'run_shell', input: { command: 'npm test' } },
      outcome: { status: 'unknown' },
      source: { kind: 'codex-jsonl', sessionId: 's-all-unknown-1', toolCallId: 'call-1' },
    });
    store.recordActionMemoryEntry({
      context: { familyId: 'wf-all-unknown', intendedTool: 'run_shell', taskText: 'run tests again' },
      action: { toolName: 'run_shell', input: { command: 'npm lint' } },
      outcome: { status: 'unknown' },
      source: { kind: 'codex-jsonl', sessionId: 's-all-unknown-2', toolCallId: 'call-2' },
    });

    const policy = new ActionMemoryPolicy({ store, mode: 'exemplar' });
    const { exemplars, text } = await policy.retrieveExemplars({
      context: { familyId: 'wf-all-unknown', taskText: 'run tests' },
      toolName: 'run_shell',
      limit: 3,
    });
    assert.deepEqual(exemplars, []);
    assert.equal(text, '');
  });

  test('ranking of genuinely succeeded/verified_passed entries is unchanged (pinned corpus, byte-identical order)', () => {
    const store = tempStore().init();
    const specs = [
      { id: 'succeeded-1', status: 'succeeded', taskText: 'apply patch A', file: 'src/a.js' },
      { id: 'verified-1', status: 'verified_passed', taskText: 'apply patch B', file: 'src/b.js' },
      { id: 'applied-1', status: 'applied', taskText: 'apply patch C', file: 'src/c.js' },
      { id: 'succeeded-2', status: 'succeeded', taskText: 'apply patch D', file: 'src/d.js' },
    ];
    for (const spec of specs) {
      store.recordActionMemoryEntry({
        context: {
          familyId: 'wf-pinned-corpus',
          intendedTool: 'edit_file',
          taskText: spec.taskText,
        },
        action: { toolName: 'edit_file', input: { file_path: spec.file, old_string: 'x', new_string: 'y' } },
        outcome: { status: spec.status, confidence: 0.9 },
        source: { kind: 'codex-jsonl', sessionId: `s-${spec.id}`, toolCallId: `call-${spec.id}` },
      });
    }

    const candidates = store.searchActionMemoryCandidates({
      context: { familyId: 'wf-pinned-corpus', intendedTool: 'edit_file' },
      toolName: 'edit_file',
      positiveOnly: true,
    });

    const order = candidates.map((c) => c.sourceRowId || c.input?.file_path);
    // Pinned against HEAD (pre-change) behaviour for this corpus of ONLY
    // genuinely-positive outcomes — removing 'unknown' from
    // POSITIVE_OUTCOMES must not perturb this ordering at all. Order captured
    // via `git show HEAD:packages/agent/coding/action-memory-store.js` behaviour.
    assert.deepEqual(order, ['src/b.js', 'src/a.js', 'src/d.js', 'src/c.js']);
    assert.equal(candidates.length, 4);
  });
});
