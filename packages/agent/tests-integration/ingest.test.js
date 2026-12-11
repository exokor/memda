const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const ingest = require('../loops/ingest');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');
const memoryFileKnowledge = require('../adapters/memory-file-knowledge');
const { contentSha } = require('../adapters/memory-files-common');
// The current derivation-policy version: asserted against the constant so a bump cannot silently
// break this file. The `1` written by a pre-marker cursor stays a literal — it means "no marker yet".
const { KNOWLEDGE_POLICY_VERSION } = require('../adapters/memory-file-adapter');

// The Memda ctm adapter is gone, so ingest.runOnce is driven by a stub poll adapter. Like the
// real ones it returns only what is newer than `since` (its own last_memory_at checkpoint).
class StubPollAdapter {
  constructor(name, source, rows) {
    this.name = name;
    this.source = source;
    this.rows = rows;
  }

  async poll(since) {
    return this.rows
      .filter((row) => !since || row.timestamp > since)
      .map((row) => ({
        source: this.source, memory_type: 'message_received', direction: 'inbound', ...row,
      }));
  }
}

describe('Ingest Loop', () => {
  let tmpDir;
  let adapter;

  const rows = [
    { source_id: 'ingest-msg-001', content: 'Implement the login feature', timestamp: '2026-03-22T10:00:00Z' },
    { source_id: 'ingest-msg-002', content: 'Sure, creating login feature now.', timestamp: '2026-03-22T10:01:00Z' },
  ];

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-test-'));
    cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
    adapter = new StubPollAdapter('stub-poll', 'stub', rows);
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runOnce([adapter]) returns {memoriesIngested: N} where N >= 1', async () => {
    const result = await ingest.runOnce([adapter]);
    assert.ok(result.memoriesIngested >= 1, `expected at least 1, got ${result.memoriesIngested}`);
  });

  it('after ingest, brain.listMemories({source:"stub"}) contains ingested memories', () => {
    const memories = brain.listMemories({ source: 'stub' });
    assert.ok(memories.length >= 1, `expected at least 1 memory, got ${memories.length}`);
    assert.ok(memories.every(m => m.source === 'stub'));
  });

  it('brain.getCheckpoint("ingest") has been updated', () => {
    const checkpoint = brain.getCheckpoint('ingest');
    assert.ok(checkpoint, 'checkpoint should exist');
    assert.ok(checkpoint.last_run_at, 'checkpoint should have last_run_at');
    assert.ok(checkpoint.last_memory_at, 'checkpoint should have last_memory_at');

    const adapterCheckpoint = brain.getCheckpoint('ingest:stub-poll');
    assert.ok(adapterCheckpoint, 'adapter checkpoint should exist');
    assert.ok(adapterCheckpoint.last_run_at, 'adapter checkpoint should have last_run_at');
    assert.ok(adapterCheckpoint.last_memory_at, 'adapter checkpoint should have last_memory_at');
  });

  it('running runOnce again returns {memoriesIngested: 0} (dedup)', async () => {
    const result = await ingest.runOnce([adapter]);
    assert.strictEqual(result.memoriesIngested, 0, 'second run should ingest 0 due to dedup');
  });

  it('if adapter throws during poll(), ingest continues with other adapters', async () => {
    const failAdapter = {
      name: 'fail-adapter',
      async poll() { throw new Error('Simulated adapter failure'); },
    };
    const freshAdapter = new StubPollAdapter('stub-fresh', 'stub-fresh', [
      { source_id: 'ingest-fresh-001', content: 'Fresh message for error test', timestamp: '2026-03-22T11:00:00Z' },
    ]);

    const result = await ingest.runOnce([failAdapter, freshAdapter]);
    assert.ok(result.memoriesIngested >= 1, `expected at least 1 from working adapter, got ${result.memoriesIngested}`);
  });

  it('runOnce([]) with empty adapter list returns {memoriesIngested: 0}', async () => {
    const result = await ingest.runOnce([]);
    assert.strictEqual(result.memoriesIngested, 0);
  });

  it('does not let the legacy global checkpoint skip an unseen adapter backlog', async () => {
    const backlogAdapter = new StubPollAdapter('stub-backlog', 'stub-backlog', [
      { source_id: 'ingest-backlog-001', content: 'Backlog message from before global checkpoint', timestamp: '2026-03-22T09:00:00Z' },
    ]);

    brain.upsertCheckpoint('ingest', {
      last_memory_at: '2026-03-23T00:00:00Z',
      metadata: JSON.stringify({ test: 'legacy checkpoint ahead of unseen adapter backlog' }),
    });

    const result = await ingest.runOnce([backlogAdapter]);

    assert.equal(result.memoriesIngested, 1);
    const memories = brain.listMemories({ source: 'stub-backlog' });
    assert.ok(
      memories.some(m => m.source_id === 'ingest-backlog-001'),
      'expected the backlog memory to be ingested despite the future global checkpoint'
    );
    assert.equal(brain.getCheckpoint('ingest:stub-backlog').last_memory_at, '2026-03-22T09:00:00Z');
  });

  // A loadCursor()/poll(since, ctx) call was added
  // and a cursorState() merge before/after adapter.poll(); an adapter shaped
  // like the pre-existing ones (slack — no loadCursor/cursorState) must
  // still ingest correctly, since ingest.js only calls those methods when present.
  it('an adapter without loadCursor/cursorState still ingests correctly', async () => {
    const plainAdapter = {
      name: 'plain-no-cursor',
      async poll(since, ctx) {
        // Prove the extra ctx arg is delivered but harmless to ignore.
        assert.ok(ctx && typeof ctx === 'object');
        return [{
          source: 'plain', source_id: 'plain-msg-001', memory_type: 'message_received',
          direction: 'inbound', content: 'no cursor methods here', timestamp: '2026-03-24T00:00:00Z',
        }];
      },
    };

    const result = await ingest.runOnce([plainAdapter]);
    assert.equal(result.memoriesIngested, 1);
    const memories = brain.listMemories({ source: 'plain' });
    assert.ok(memories.some(m => m.source_id === 'plain-msg-001'));

    const second = await ingest.runOnce([plainAdapter]);
    assert.equal(second.memoriesIngested, 0, 'dedup on second run');
  });

  it('running runOnce twice over the same imessage batch yields the same exchange row count', async () => {
    // Returns the same batch on every poll, regardless of `since`, like a re-scan of one chat.
    const batch = [
      { source_id: 'im-1', content: 'Can you review the plan?', timestamp: '2026-03-22T10:00:00Z', direction: 'outbound' },
      { source_id: 'im-2', content: 'Yes, reviewing it now.', timestamp: '2026-03-22T10:01:00Z', direction: 'inbound' },
      { source_id: 'im-3', content: 'Thanks, any concerns?', timestamp: '2026-03-22T10:02:00Z', direction: 'outbound' },
    ].map((row) => ({ source: 'imessage', source_channel: 'chat-1', memory_type: 'message_received', ...row }));
    const adapter = { name: 'imessage-replay', async poll() { return batch.map((row) => ({ ...row })); } };

    // A moving clock is what made the old Date.now()-based ids differ between runs.
    let tick = 1_700_000_000_000;
    const clock = mock.method(Date, 'now', () => (tick += 1000));
    try {
      await ingest.runOnce([adapter]);
    } finally {
      clock.mock.restore();
    }
    const first = brain.listMemories({ memoryType: 'exchange' });
    assert.ok(first.length >= 1, 'the first run must produce at least one exchange row');
    const clock2 = mock.method(Date, 'now', () => (tick += 1000));
    try {
      await ingest.runOnce([adapter]);
    } finally {
      clock2.mock.restore();
    }
    const second = brain.listMemories({ memoryType: 'exchange' });
    assert.equal(second.length, first.length);
    for (const row of second) assert.match(row.source_id, /^exchange-[0-9a-f]{24}$/);
  });

  it('sliding window: overlapping poll batches yield one exchange row per pair', async () => {
    const mk = (n, direction) => ({
      source: 'imessage', source_channel: 'chat-slide', memory_type: 'message_received', direction,
      source_id: `slide-${n}`, content: `slide message ${n}`, timestamp: `2026-03-23T10:0${n}:00Z`,
    });
    const m = [null, mk(1, 'outbound'), mk(2, 'inbound'), mk(3, 'outbound'), mk(4, 'inbound'), mk(5, 'outbound'), mk(6, 'inbound')];
    const batches = [[m[1], m[2]], [m[1], m[2], m[3], m[4]], [m[2], m[3], m[4], m[5], m[6]]];
    let call = 0;
    const adapter = { name: 'imessage-slide', async poll() { return batches[call++].map((row) => ({ ...row })); } };
    for (let k = 0; k < 3; k++) await ingest.runOnce([adapter]);
    const rowsOut = brain.listMemories({ memoryType: 'exchange' }).filter((r) => r.source_channel === 'chat-slide');
    assert.equal(rowsOut.length, 3);
    const ids = rowsOut.map((r) => r.source_id);
    for (const id of ids) assert.match(id, /^exchange-[0-9a-f]{24}$/);
    assert.equal(new Set(ids).size, 3);
  });
});

// The ingest callback boundary. A native memory-file
// knowledge write is the ONLY derivation a native source gets, so it must be a transcription barrier: the
// adapter checkpoint may not record the source as upgraded until the derivation actually succeeded, and a
// retry that finds the raw row already stored (insert dedupes to null) must still derive the note.
describe('Ingest Loop — native derivation is a causal barrier before the adapter cursor advances', () => {
  let tmpDir;
  let root;
  let memDir;
  let retrySha;
  let freshSha;

  const RETRY_ID = 'proj-a/n-retry.md';
  const FRESH_ID = 'proj-a/n-fresh.md';
  const claudeAdapter = () => new ClaudeMemoryAdapter({ roots: [root] });
  // The note contract the adapters read: top-level `type`/`modified` (the frontmatter parser also flattens a
  // legacy nested `metadata:` block, but the real note files carry the flat form, so the fixture does too).
  const nativeNote = (name, type, description, body) => `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\nmodified: 2026-10-01T00:00:00.000Z\n---\n\n${body}\n`;
  const nativeMemories = () => brain.getDb().prepare("SELECT * FROM memories WHERE source = 'claude-memory'").all();
  const knowledgeFor = (sourceId) => brain.getDb().prepare(
    "SELECT * FROM knowledge WHERE extraction_method = 'memory-file' AND json_extract(metadata_json, '$.source_id') = ?"
  ).all(sourceId);
  const adapterCursor = () => brain.getCheckpoint('ingest:claude-memory');

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-native-'));
    cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
    brain.setOwner('name', 'Test Owner');
    root = path.join(tmpDir, 'projects');
    memDir = path.join(root, 'proj-a', 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    const text = nativeNote('n-retry', 'feedback', 'Keep diffs small', 'Rule.\n\n**Why:** reviews stall on big diffs.\n\n**How to apply:** split work into commits.');
    fs.writeFileSync(path.join(memDir, 'n-retry.md'), text);
    retrySha = contentSha(text);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: db may already be closed */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a transient derivation failure aborts the tick before the cursor advances, and the very next tick derives exactly one note that replays without inflation', async () => {
    // Legacy fixture: the raw native source row is already stored and the file's sha is already recorded
    // (a version-1 cursor, no policy marker), exactly the state the old swallow left behind — the file
    // is "recorded" but its structured note was never derived. The adapter therefore owes the bounded
    // unchanged-file upgrade, which walks the existing updateContent callback.
    const seeded = claudeAdapter().scan().find((item) => item.source_id === RETRY_ID);
    assert.ok(seeded, 'fixture note must be scannable');
    assert.ok(brain.insertMemory({ ...seeded.memory }), 'the raw native source row must be stored');
    const legacyCursor = JSON.stringify({ shas: { [RETRY_ID]: retrySha } });
    brain.upsertCheckpoint('ingest:claude-memory', { last_memory_at: seeded.memory.timestamp, metadata: legacyCursor });
    assert.equal(knowledgeFor(RETRY_ID).length, 0, 'no native note exists before the tick');

    // Tick 1: the derivation callback fails once. The failure is injected causally (not a sleep), and the
    // tick must treat it as an adapter error — nothing below the callback may commit.
    let calls = 0;
    const fail = mock.method(memoryFileKnowledge, 'recordMemoryFileKnowledge', async () => {
      calls += 1;
      throw new Error('transient derivation failure');
    });
    const sibling = new StubPollAdapter('stub-native-sibling', 'stub-native-sibling', [
      { source_id: 'stub-native-sibling-1', content: 'unrelated adapter row', timestamp: '2026-03-25T00:00:00Z' },
    ]);
    try {
      await ingest.runOnce([claudeAdapter(), sibling]);
    } finally {
      fail.mock.restore();
    }
    assert.equal(calls, 1, 'the failure must have been injected exactly once');
    assert.equal(knowledgeFor(RETRY_ID).length, 0, 'a failed derivation may leave no note behind');
    assert.equal(adapterCursor().metadata, legacyCursor, 'the adapter cursor must not advance past a failed derivation');
    assert.equal(
      JSON.parse(brain.getCheckpoint('ingest').metadata).adapters['claude-memory'].error,
      'transient derivation failure',
      'the adapter failure reaches runOnce\'s adapter-error path'
    );
    // One adapter failing still lets the unrelated sibling adapter run.
    assert.ok(
      brain.listMemories({ source: 'stub-native-sibling' }).some((m) => m.source_id === 'stub-native-sibling-1'),
      'the unrelated stub adapter still ingests after the native failure'
    );

    // Tick 2: no mock — the real callback runs and the file is re-offered because the cursor never advanced.
    const second = await ingest.runOnce([claudeAdapter()]);
    assert.equal(second.memoriesIngested, 0, 'the raw row already exists; knowledge derives without re-inserting');
    assert.equal(knowledgeFor(RETRY_ID).length, 1, 'exactly one native note is derived once the callback succeeds');
    const converged = JSON.parse(adapterCursor().metadata);
    assert.equal(converged.knowledge_policy_version, KNOWLEDGE_POLICY_VERSION, 'the policy version advances only after the callback completed');
    assert.equal(converged.knowledge_upgrade_after, '', 'no source id is left pending');
    assert.equal(converged.shas[RETRY_ID], retrySha, 'the recorded source revision is unchanged');

    // Tick 3: a replay converges — no extra note, no confirmation inflation.
    const before = knowledgeFor(RETRY_ID)[0];
    const replay = await ingest.runOnce([claudeAdapter()]);
    assert.equal(replay.memoriesIngested, 0);
    const after = knowledgeFor(RETRY_ID);
    assert.equal(after.length, 1, 'replay must not mint a second note');
    assert.equal(after[0].id, before.id);
    assert.equal(after[0].times_confirmed, before.times_confirmed, 'replay must not inflate times_confirmed');
  });

  it('a failed derivation on the fresh poll is retried on the next tick even though the raw insert dedupes to null', async () => {
    const text = nativeNote('n-fresh', 'user', 'Prefer small commits', 'Always commit in small steps.');
    fs.writeFileSync(path.join(memDir, 'n-fresh.md'), text);
    freshSha = contentSha(text);
    assert.equal(knowledgeFor(FRESH_ID).length, 0, 'no native note exists before the tick');
    const cursorBefore = adapterCursor().metadata;

    // Tick 1: the raw source inserts, then the derivation callback fails once.
    let calls = 0;
    const fail = mock.method(memoryFileKnowledge, 'recordMemoryFileKnowledge', async () => {
      calls += 1;
      throw new Error('transient fresh derivation failure');
    });
    try {
      await ingest.runOnce([claudeAdapter()]);
    } finally {
      fail.mock.restore();
    }
    assert.equal(calls, 1);
    assert.equal(nativeMemories().filter((m) => m.source_id === FRESH_ID).length, 1, 'the raw native row is committed');
    assert.equal(knowledgeFor(FRESH_ID).length, 0, 'the failed derivation stores no note');
    assert.equal(adapterCursor().metadata, cursorBefore, 'the cursor does not record the source as derived');
    assert.equal(JSON.parse(cursorBefore).shas[FRESH_ID], undefined, 'the un-derived source id is not recorded');

    // Tick 2: poll re-offers the file, the raw insert dedupes to null, and the note is derived anyway.
    const second = await ingest.runOnce([claudeAdapter()]);
    assert.equal(second.memoriesIngested, 0, 'the retry inserts nothing: the raw row already exists');
    assert.equal(nativeMemories().filter((m) => m.source_id === FRESH_ID).length, 1, 'no duplicate raw row');
    assert.equal(knowledgeFor(FRESH_ID).length, 1, 'the note is derived on the retry despite the null insert result');
    const cursorAfter = JSON.parse(adapterCursor().metadata);
    assert.equal(cursorAfter.shas[FRESH_ID], freshSha, 'the cursor records the source revision only after success');
    assert.equal(cursorAfter.knowledge_policy_version, KNOWLEDGE_POLICY_VERSION);
    assert.equal(cursorAfter.knowledge_upgrade_after, '');
  });

  it('an unreadable stored row is a typed failure, not a success — the cursor stays put and the next tick derives from the real row', async () => {
    const text = nativeNote('n-lookup', 'feedback', 'Never guess the row', 'Derive only from the stored row.');
    fs.writeFileSync(path.join(memDir, 'n-lookup.md'), text);
    const LOOKUP_ID = 'proj-a/n-lookup.md';
    assert.equal(knowledgeFor(LOOKUP_ID).length, 0, 'no native note exists before the tick');
    const cursorBefore = adapterCursor().metadata;

    // Tick 1: the raw row commits, but the read-back finds nothing. The derivation must NOT be keyed on a
    // guessed insertion payload: an unreadable stored row is a fixed typed failure that reaches the adapter
    // error path before the checkpoint, so the source id is re-offered next tick.
    let lookups = 0;
    const missing = mock.method(memoryFileKnowledge, 'lookupMemory', () => {
      lookups += 1;
      return null;
    });
    try {
      await ingest.runOnce([claudeAdapter()]);
    } finally {
      missing.mock.restore();
    }
    assert.equal(lookups, 1, 'the read-back is attempted exactly once for the polled native source');
    assert.equal(nativeMemories().filter((m) => m.source_id === LOOKUP_ID).length, 1, 'the raw row still commits');
    assert.equal(knowledgeFor(LOOKUP_ID).length, 0, 'no note may be derived from an unreadable row');
    assert.equal(adapterCursor().metadata, cursorBefore, 'the cursor must not advance when the stored row is unavailable');
    assert.equal(
      JSON.parse(brain.getCheckpoint('ingest').metadata).adapters['claude-memory'].error,
      'native_source_unavailable',
      'the absent stored row propagates the fixed typed failure, never a silent success'
    );

    // Tick 2: the real lookup succeeds and the note is derived exactly once.
    const second = await ingest.runOnce([claudeAdapter()]);
    assert.equal(second.memoriesIngested, 0, 'the raw row already exists; only the derivation retries');
    assert.equal(nativeMemories().filter((m) => m.source_id === LOOKUP_ID).length, 1, 'no duplicate raw row');
    assert.equal(knowledgeFor(LOOKUP_ID).length, 1, 'the retry derives from the real stored row');
    const cursorAfter = JSON.parse(adapterCursor().metadata);
    assert.equal(cursorAfter.shas[LOOKUP_ID], contentSha(text), 'the cursor records the source revision only after success');
    assert.equal(cursorAfter.knowledge_policy_version, KNOWLEDGE_POLICY_VERSION);
    assert.equal(cursorAfter.knowledge_upgrade_after, '');
  });
});
