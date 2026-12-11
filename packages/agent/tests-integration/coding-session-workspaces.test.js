'use strict';

// A long-lived coding session can be reused across TWO unrelated repos. A lookup
// that treated the session's CURRENT cwd as the only root missed a file it had
// actually built in the other repo. Root cause: Memda
// tracked only a single per-turn cwd, never the set of directories a session had
// worked in. recordSessionWorkspace accumulates that set (in brain KV) so the
// prompt can surface every root the session touched.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { recordSessionWorkspace, readWorkspaces, recordSessionAnchor, readSessionAnchor } = require('../coding/session-workspaces');

function fakeBrain() {
  const store = new Map();
  return {
    store,
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
}

test('records the first cwd for a session', () => {
  const brain = fakeBrain();
  const out = recordSessionWorkspace(brain, 'sess-1', '/Users/example-x/repo-a');
  assert.deepEqual(out, ['/Users/example-x/repo-a']);
  assert.deepEqual(readWorkspaces(brain, 'sess-1'), ['/Users/example-x/repo-a']);
});

test('accumulates a second, different cwd (the cross-repo reuse)', () => {
  const brain = fakeBrain();
  recordSessionWorkspace(brain, 'sess-1', '/work/site-repo');
  const out = recordSessionWorkspace(brain, 'sess-1', '/work/app-repo');
  assert.deepEqual(out, ['/work/site-repo', '/work/app-repo']);
});

test('does not duplicate an already-recorded cwd', () => {
  const brain = fakeBrain();
  recordSessionWorkspace(brain, 'sess-1', '/a');
  const out = recordSessionWorkspace(brain, 'sess-1', '/a');
  assert.deepEqual(out, ['/a']);
});

test('keeps sessions independent', () => {
  const brain = fakeBrain();
  recordSessionWorkspace(brain, 'sess-1', '/a');
  recordSessionWorkspace(brain, 'sess-2', '/b');
  assert.deepEqual(readWorkspaces(brain, 'sess-1'), ['/a']);
  assert.deepEqual(readWorkspaces(brain, 'sess-2'), ['/b']);
});

test('tolerates a missing brain or session key (returns the cwd, never throws)', () => {
  assert.deepEqual(recordSessionWorkspace(null, 'sess-1', '/a'), ['/a']);
  assert.deepEqual(recordSessionWorkspace(undefined, '', '/a'), ['/a']);
  assert.deepEqual(recordSessionWorkspace(fakeBrain(), 'sess-1', ''), []);
});

test('tolerates a corrupt KV value', () => {
  const brain = fakeBrain();
  brain.setKv('coding_session_workspaces:sess-1', '{not json');
  const out = recordSessionWorkspace(brain, 'sess-1', '/a');
  assert.deepEqual(out, ['/a']);
});

test('caps the set so a churny session cannot grow unbounded', () => {
  const brain = fakeBrain();
  for (let i = 0; i < 20; i++) recordSessionWorkspace(brain, 'sess-1', '/d' + i);
  const out = readWorkspaces(brain, 'sess-1');
  assert.ok(out.length <= 12, `capped (got ${out.length})`);
  assert.equal(out[out.length - 1], '/d19', 'keeps the most recent');
});

// Anchor: the session's home project is its FIRST root, set once and never changed —
// so a session has a stable identity even when later turns point elsewhere.
test('records the anchor from the first root and never changes it', () => {
  const brain = fakeBrain();
  assert.equal(recordSessionAnchor(brain, 'sess-1', '/work/site-repo'), '/work/site-repo');
  // a later turn in a DIFFERENT repo must not move the anchor
  assert.equal(recordSessionAnchor(brain, 'sess-1', '/work/app-repo'), '/work/site-repo');
  assert.equal(readSessionAnchor(brain, 'sess-1'), '/work/site-repo');
});

test('anchor: keeps sessions independent and tolerates missing brain/root', () => {
  const brain = fakeBrain();
  recordSessionAnchor(brain, 'sess-1', '/a');
  recordSessionAnchor(brain, 'sess-2', '/b');
  assert.equal(readSessionAnchor(brain, 'sess-1'), '/a');
  assert.equal(readSessionAnchor(brain, 'sess-2'), '/b');
  // no brain → returns the root anyway (can't persist), never throws; no root → ''
  assert.equal(recordSessionAnchor(null, 'sess-1', '/a'), '/a');
  assert.equal(recordSessionAnchor(brain, 'sess-3', ''), '');
  assert.equal(readSessionAnchor(brain, 'sess-3'), '');
});

// Integration: prove the orchestrator threads the recorded workspaces (and the
// per-turn <env> block) into the LIVE system prompt the provider receives — i.e.
// a session reused across two repos surfaces BOTH roots, so "show me the web page"
// can resolve to where it was actually built instead of a glob of the cwd.
test('orchestrator surfaces every directory a reused session has worked in', async () => {
  const orchestrator = require('../coding-orchestrator');
  const cwdA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ws-site-')));
  const cwdB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ws-app-')));
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwdB, '.memda-data');
  // Session has already worked in cwdA (the site repo) and is now pointed at cwdB.
  const store = new Map([['coding_session_workspaces:chat-1', JSON.stringify([cwdA, cwdB])]]);
  const brain = {
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
  let capturedSystem = '';
  const provider = {
    type: 'fake',
    chatStream(opts) {
      if (!capturedSystem) capturedSystem = String(opts.system || '');
      return (async function* () {
        yield { type: 'text_delta', data: { text: `The web page is at ${cwdA}/site/index.html` } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
      })();
    },
  };
  try {
    await orchestrator.runAgentLoop('show me the web page file path', {
      cwd: cwdB,
      chatSessionId: 'chat-1',
      brain,
      provider,
      model: 'fake-1',
      mode: 'build',
      maxTurns: 2,
      interactive: true,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
    });
    assert.match(capturedSystem, /<env>/, 'per-turn env grounding block present in the live prompt');
    assert.ok(capturedSystem.includes(cwdB), 'env names the current working directory');
    assert.match(capturedSystem, /<session_workspaces>/, 'workspaces block present when the session spans >1 directory');
    assert.ok(capturedSystem.includes(cwdA), 'workspaces block surfaces the OTHER directory the session built in');
  } finally {
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwdA, { recursive: true, force: true });
    fs.rmSync(cwdB, { recursive: true, force: true });
  }
});

// ── Durable Working Set accumulators ──

const {
  recordSessionUserTurn, readSessionUserTurns,
  recordSessionChangedFiles, readSessionChangedFiles,
} = require('../coding/session-workspaces');

test('recordSessionUserTurn accumulates verbatim, dedupes an immediate repeat, caps + truncates', () => {
  const brain = fakeBrain();
  recordSessionUserTurn(brain, 's1', 'build the gallery');
  recordSessionUserTurn(brain, 's1', 'build the gallery'); // immediate dup → ignored
  recordSessionUserTurn(brain, 's1', 'crop the banner, raise height');
  assert.deepEqual(readSessionUserTurns(brain, 's1'), ['build the gallery', 'crop the banner, raise height']);
  // over-long is truncated with an ellipsis
  recordSessionUserTurn(brain, 's1', 'x'.repeat(5000));
  const last = readSessionUserTurns(brain, 's1').at(-1);
  assert.ok(last.length < 5000 && last.endsWith('…'));
  // count cap
  for (let i = 0; i < 40; i++) recordSessionUserTurn(brain, 's1', `turn ${i}`);
  assert.ok(readSessionUserTurns(brain, 's1').length <= 24);
  // no brain → no throw, empty
  assert.deepEqual(readSessionUserTurns(null, 's1'), []);
});

test('recordSessionChangedFiles unions the per-turn changed paths (dedup, capped)', () => {
  const brain = fakeBrain();
  recordSessionChangedFiles(brain, 's2', ['index.html', 'style.css']);
  recordSessionChangedFiles(brain, 's2', ['index.html', 'app.js']); // index.html dedup
  assert.deepEqual(readSessionChangedFiles(brain, 's2'), ['index.html', 'style.css', 'app.js']);
  assert.deepEqual(recordSessionChangedFiles(brain, 's2', []), ['index.html', 'style.css', 'app.js']);
});

test('a file edited in one orchestrator run appears in the working set on the next turn', async () => {
  const orchestrator = require('../coding-orchestrator');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-working-set-edit-')));
  const brain = fakeBrain();
  let calls = 0;
  const editingProvider = {
    type: 'fake',
    async chat() {
      calls += 1;
      if (calls === 1) {
        return {
          content: 'Editing the requested file.',
          toolCalls: [{
            id: 'write-1',
            name: 'write_file',
            input: { file_path: 'notes.txt', content: 'remember this file\n' },
          }],
          stopReason: 'tool_use',
          usage: { input: 1, output: 1 },
          model: 'fake-1',
          provider: 'fake',
        };
      }
      return {
        content: 'Done.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'fake-1',
        provider: 'fake',
      };
    },
  };
  let capturedSystem = '';
  const nextTurnProvider = {
    type: 'fake',
    async chat(opts) {
      capturedSystem = String(opts.system || '');
      return {
        content: 'Continuing.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'fake-1',
        provider: 'fake',
      };
    },
  };

  try {
    await orchestrator.runAgentLoop('Create notes.txt', {
      cwd, chatSessionId: 'chat-edit', brain, provider: editingProvider, model: 'fake-1',
      maxTurns: 3, persistTranscript: false, snapshotService: { captureBefore: async () => null },
    });
    await orchestrator.runAgentLoop('Continue the work', {
      cwd, chatSessionId: 'chat-edit', brain, provider: nextTurnProvider, model: 'fake-1',
      maxTurns: 2, persistTranscript: false, snapshotService: { captureBefore: async () => null },
    });

    assert.deepEqual(readSessionChangedFiles(brain, 'chat-edit'), ['notes.txt']);
    assert.match(capturedSystem, /<working_set>/);
    assert.match(capturedSystem, /Changed this session: notes\.txt/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('production controller persists the working set through the owner across two turns', async () => {
  const { CodingRunController } = require('../coding/coding-run-controller');
  const { createBrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
  const { CHANGED_FILES_KEY_PREFIX } = require('../coding/session-workspaces');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-working-set-')));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-working-set-db-'));
  const client = createBrainOwnerWorkerClient({
    dbPath: path.join(dataDir, 'brain.db'),
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  let calls = 0;
  let capturedSecondSystem = '';
  const firstProvider = {
    type: 'fake',
    async chat() {
      calls += 1;
      if (calls === 1) {
        return {
          content: 'Editing the requested file.',
          toolCalls: [{
            id: 'write-owner-1', name: 'write_file',
            input: { file_path: 'owner-notes.txt', content: 'owner-backed working set\n' },
          }],
          stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
        };
      }
      return {
        content: 'Done.', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
      };
    },
  };
  const secondProvider = {
    type: 'fake',
    async chat(options) {
      capturedSecondSystem = String(options.system || '');
      return {
        content: 'Continuing.', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
      };
    },
  };
  const controller = new CodingRunController({ brainOwnerClient: client });
  const common = {
    cwd,
    chatSessionId: 'owner-chat',
    session_id: 'owner-chat',
    model: 'fake-1',
    maxTurns: 3,
    persistTranscript: false,
    interactive: true,
    headlessPolicy: 'allow',
    // This case verifies durable ownership, not the optional-context latency policy.
    workingSetOwnerTimeoutMs: client.requestTimeoutMs,
    workingSetFlushTimeoutMs: client.requestTimeoutMs,
    snapshotService: { captureBefore: async () => null },
    journalDispatcher: { dispatchEntry: async () => null, dispatchSegment: async () => null },
    journalNarrativeEnabled: false,
  };
  try {
    await client.start();
    await controller.runTurn({
      ...common,
      codingRunId: 'owner-turn-1',
      message: 'Create owner-notes.txt',
      providerFactory: () => firstProvider,
    });
    const afterFirst = await client.prepareCodingSessionWorkingSet({
      sessionKey: 'owner-chat', cwd, root: cwd, prompt: '',
    });
    const firstChanged = afterFirst.entries.find((entry) => entry.key === `${CHANGED_FILES_KEY_PREFIX}owner-chat`);
    assert.deepEqual(JSON.parse(firstChanged.value), ['owner-notes.txt'], 'the first turn is durable before turn two');
    await controller.runTurn({
      ...common,
      codingRunId: 'owner-turn-2',
      message: 'Continue the work',
      providerFactory: () => secondProvider,
    });

    assert.match(capturedSecondSystem, /<working_set>/);
    assert.match(capturedSecondSystem, /Changed this session: owner-notes\.txt/);
    const snapshot = await client.prepareCodingSessionWorkingSet({
      sessionKey: 'owner-chat', cwd, root: cwd, prompt: '',
    });
    const changed = snapshot.entries.find((entry) => entry.key === `${CHANGED_FILES_KEY_PREFIX}owner-chat`);
    assert.deepEqual(JSON.parse(changed.value), ['owner-notes.txt']);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('owner atomically unions changed files from concurrent same-session facades', async () => {
  const { createBrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
  const { hydrateCodingSessionWorkingSet } = require('../coding/session-working-set-owner');
  const { CHANGED_FILES_KEY_PREFIX } = require('../coding/session-workspaces');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-working-set-race-'));
  const client = createBrainOwnerWorkerClient({
    dbPath: path.join(dataDir, 'brain.db'),
    requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await client.start();
    const common = { client, sessionKey: 'concurrent-chat', cwd: '/repo', root: '/repo', timeoutMs: client.requestTimeoutMs };
    const [facadeA, facadeB] = await Promise.all([
      hydrateCodingSessionWorkingSet({ ...common, prompt: 'turn a' }),
      hydrateCodingSessionWorkingSet({ ...common, prompt: 'turn b' }),
    ]);
    recordSessionChangedFiles(facadeA, 'concurrent-chat', ['a.txt']);
    recordSessionChangedFiles(facadeB, 'concurrent-chat', ['b.txt']);
    await Promise.all([facadeA.flush(), facadeB.flush()]);

    const snapshot = await client.prepareCodingSessionWorkingSet({
      sessionKey: 'concurrent-chat', cwd: '/repo', root: '/repo', prompt: '',
    });
    const changed = snapshot.entries.find(
      (entry) => entry.key === `${CHANGED_FILES_KEY_PREFIX}concurrent-chat`
    );
    assert.deepEqual(JSON.parse(changed.value).sort(), ['a.txt', 'b.txt']);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
