'use strict';

// Regression: the backfill loop runs every 30s ON the main thread, and
// better-sqlite3 is synchronous, so an unbounded scan here blocks Memda's whole
// event loop (HTTP included). The classify pass used to drive off idx_memories_domain
// and build a TEMP B-TREE over EVERY unclassified row (reading each row's content)
// before applying LIMIT, so on a multi-GB brain a single tick wedged the daemon for
// tens of seconds — the setup page then showed "no providers" because CTM's provider
// fetch timed out. These tests lock in that the classify query is bounded (no temp
// b-tree), drains the whole backlog without stranding, and the done-gate counts stay
// cheap.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain');
const { runOnce, getProgress } = require('../loops/backfill');

const CLASSIFY_SQL = `
  SELECT id, content, source, source_channel FROM memories
  WHERE domain IS NULL AND content IS NOT NULL AND length(content) > 10
  LIMIT ?
`;

describe('backfill - bounded scans', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-bounded-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', 'TestOwner');

    // A backlog larger than one CLASSIFY_BATCH (500) so we exercise multi-batch drain.
    for (let i = 0; i < 1200; i++) {
      brain.insertMemory({
        source: 'test', memory_type: 'message_received',
        content: `Generic project update number ${i} with enough length to embed`,
        timestamp: `2026-03-22T10:00:00Z`,
      });
    }
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('classify query plan does NOT build a temp b-tree (the boot-hang signature)', () => {
    const plan = brain.getDb().prepare('EXPLAIN QUERY PLAN ' + CLASSIFY_SQL).all(500);
    const detail = plan.map((r) => r.detail).join(' | ');
    assert.ok(
      !/TEMP B-TREE/i.test(detail),
      `classify query must not sort the whole unclassified set; plan was: ${detail}`,
    );
  });

  it('countUnclassified (via getProgress) is capped, not a full count', () => {
    // 1200 unclassified rows, but the bounded probe stops at 21 — proving it never
    // scans (and reads content for) the whole backlog just to answer the done-gate.
    assert.equal(getProgress().unclassified, 21);
  });

  it('classifyBatch self-drains the entire backlog across ticks (no stranding)', async () => {
    let guard = 0;
    // Each runOnce classifies up to MAX_CLASSIFY_PER_TICK (5000); 1200 fits in one,
    // but loop a few times defensively to prove it converges to zero and stops.
    let result;
    do {
      result = await runOnce();
      guard += 1;
    } while (result.classified > 0 && guard < 10);

    assert.equal(getProgress().unclassified, 0, 'all memories should end classified');
    // Every row got a non-null domain — the self-draining set actually emptied.
    const remaining = brain.getDb()
      .prepare('SELECT count(*) AS c FROM memories WHERE domain IS NULL')
      .get().c;
    assert.equal(remaining, 0);
  });

  it('reports done once the backlog is drained (no embedding model configured)', async () => {
    const result = await runOnce();
    assert.equal(result.classified, 0);
    assert.equal(result.done, true);
  });
});

// ---------------------------------------------------------------------------------------------
// The historical relabel. The classifiers run at READ time, so
// every row written before the classifiers existed carries no authorship label at all. This is the
// one-shot catch-up (memory/relabel-backfill.js + bin/relabel-backfill.js) and the only place in
// the tree that rewrites a historical `metadata` column — hence the revert log it can be undone
// from.
//
// These cases share THIS file (the test-file ratchet is closed), so every fixture is local: a
// migrated brain clone in this describe's own temp dir plus an in-memory CTM store holding the
// conversation_text_items_v2 slice the shingle index and the accepted-final scan read.
//
// Fixture texts are deliberately paraphrases of nobody: one assistant final whose text the owner
// later pasted back (overlap 1.0, the ai_assisted case), one owner draft pair (the accepted
// final), and one landing-queue reminder that shares no 8-word run with either (overlap 0.0).
// ---------------------------------------------------------------------------------------------
describe('historical relabel backfill', () => {
  const crypto = require('node:crypto');
  const BetterSqlite3 = require('better-sqlite3');
  const { cloneDb, assertDisposableDataDir } = require('../tests/helpers/temp-brain-db');
  const backfill = require('../memory/relabel-backfill');
  const aiShingleIndex = require('../lib/ai-shingle-index');
  // The pair store is read here only through its own exported read path (`selectPairs`), and the
  // fixture rows carry the prompt sha the store writes today -- so a served pair really is servable.
  const writingPairs = require('../memory/writing-pairs');

  const NOW_MS = Date.parse('2026-11-11T12:00:00.000Z');
  const BRAIN_FILENAME = 'relabel-brain.db';

  // The assistant final the owner pasted back verbatim; its turn is a CODE turn, so the accepted-final
  // scan never considers it a draft the owner could have accepted.
  const AI_ASSISTANT_TEXT = 'Here is the release checklist I promised. Freeze the legacy writer first, replay the outbox into the new schema, then flip the readers once reconciliation reports zero drift for two consecutive hours.';
  // The edit pair: an owner-prose prompt, its assistant draft, and the owner's SENT version of it.
  const DRAFT_TEXT = 'Team, after four years it is time for me to say goodbye. I have loved working with all of you on the migration, and I will miss the quiet competence you bring to every problem. Thank you for your patience and for the laughter in the small hours. Keep shipping good work, and stay in touch. I will be cheering from the sidelines.';
  const OWNER_SENT = 'Team, after four years it is time for me to say goodbye. I have loved working with all of you on the migration, but I will truly treasure the calm way this team solves problems. Thank you for your patience and for the laughter in the small hours. Keep shipping good work, and stay in touch. I will be cheering from the sidelines.';
  const UNRELATED = 'Reminder that the landing queue is frozen until Thursday while we finish the rollback drill. Ping me if anything needs to move earlier than that, otherwise see you at the retro.';
  const PROSE_PROMPT = 'help me write a farewell note for [recipient] in slack';
  const CODE_PROMPT = 'write a function that formats the release note string';

  let dataDir = null;
  let prevDataDir;
  let logDir = null;

  before(() => {
    // brain.js resolves its data dir at module load, so the fixture directory is published (and
    // restored in after()) rather than set at module top level.
    prevDataDir = process.env.MEMDA_DATA_DIR;
    // The test ALWAYS owns its data dir (2026-11-12 incident): a fresh mkdtemp dir it deletes
    // from, never the one it inherited. The pre-fix branch adopted whatever MEMDA_DATA_DIR said,
    // which under a raw `node --test` from an agent shell was the live brain's directory.
    // assertDisposableDataDir stays as defence in depth on the dir we created.
    dataDir = assertDisposableDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-relabel-')));
    process.env.MEMDA_DATA_DIR = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-relabel-log-'));
  });

  after(() => {
    try { brain.closeDb(true); } catch { /* expected: a setup failure may leave the handle already closed */ }
    if (prevDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = prevDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (logDir) fs.rmSync(logDir, { recursive: true, force: true });
  });

  // A migrated brain clone in this describe's data dir, with `memories` empty: every test starts from
  // the transition set it inserts itself.
  function freshBrainDb() {
    brain.closeDb(true);
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(dataDir, `${BRAIN_FILENAME}${suffix}`), { force: true });
    aiShingleIndex._resetAiShingleIndexCacheForTests();
    return cloneDb(dataDir, { name: BRAIN_FILENAME, brainModule: brain });
  }

  // One in-memory CTM conversation store: the code turn (whose final the owner pasted back) and the
  // owner-prose turn (whose final is the draft the owner edited).
  function ctmStore() {
    const db = new BetterSqlite3(':memory:');
    db.exec('CREATE TABLE conversation_text_items_v2 (item_id INTEGER PRIMARY KEY, stable_key TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at_ms INTEGER NOT NULL)');
    const insert = db.prepare('INSERT INTO conversation_text_items_v2 (stable_key, session_id, turn_id, kind, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)');
    for (const turn of [
      { sessionId: 'code-s', turnId: 'code-t', prompt: CODE_PROMPT, draft: AI_ASSISTANT_TEXT },
      { sessionId: 'prose-s', turnId: 'prose-t', prompt: PROSE_PROMPT, draft: DRAFT_TEXT },
    ]) {
      insert.run(`${turn.sessionId}-p`, turn.sessionId, turn.turnId, 'user_prompt', turn.prompt, NOW_MS);
      insert.run(`${turn.sessionId}-f`, turn.sessionId, turn.turnId, 'assistant_final', turn.draft, NOW_MS);
    }
    return db;
  }

  function insertOwnerRow(handle, id, content, metadata = null) {
    handle.prepare(
      'INSERT INTO memories (id, source, memory_type, direction, content, timestamp, occurred_at_ms, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, 'slack', 'message_sent', 'outbound', content, new Date(NOW_MS).toISOString(), NOW_MS, metadata);
  }

  const metadataOf = (id) => brain.getDb().prepare('SELECT metadata FROM memories WHERE id = ?').get(id)?.metadata ?? null;
  const allMetadata = () => brain.getDb().prepare('SELECT id, metadata FROM memories ORDER BY id').all();
  // A whole-table checksum: "wrote nothing" is a byte claim, not a row count.
  const memoriesChecksum = () => crypto.createHash('sha256')
    .update(JSON.stringify(brain.getDb().prepare('SELECT * FROM memories ORDER BY id').all()))
    .digest('hex');
  const exemplarRows = () => brain.getDb()
    .prepare("SELECT id, metadata FROM memories WHERE source = 'memda-writing' AND memory_type = 'writing_exemplar'").all();

  // The five transition classes, one row each. `AI_ASSISTANT_TEXT` copied verbatim scores overlap 1.0
  // against the index; UNRELATED scores 0.0.
  function transitionFixture() {
    const handle = freshBrainDb();
    insertOwnerRow(handle, 'relabel-copy', AI_ASSISTANT_TEXT, null);
    insertOwnerRow(handle, 'relabel-other', UNRELATED, null);
    insertOwnerRow(handle, 'relabel-false-true', AI_ASSISTANT_TEXT, '{"ai_assisted":false}');
    insertOwnerRow(handle, 'relabel-true-false', UNRELATED, '{"ai_assisted":true}');
    insertOwnerRow(handle, 'relabel-stable', AI_ASSISTANT_TEXT, '{"ai_assisted":true,"ai_overlap":1,"relabel_version":"job-kind/v1"}');
    return handle;
  }

  // The fixture: the paste-back, the unrelated note (which already carries foreign metadata,
  // so revert has a non-NULL value to restore byte-for-byte), and the edited accepted final.
  function acceptedFinalFixture() {
    const handle = freshBrainDb();
    insertOwnerRow(handle, 'relabel-copy', AI_ASSISTANT_TEXT, null);
    insertOwnerRow(handle, 'relabel-other', UNRELATED, '{"channel":"slack","thread":"wr-1"}');
    insertOwnerRow(handle, 'relabel-sent', OWNER_SENT, null);
    return handle;
  }

  const run = (handle, ctm, extra = {}) => backfill.runRelabelBackfill({
    brainDb: handle, ctmDb: ctm, nowMs: NOW_MS, ...extra,
  });

  it('a dry run counts every transition class and writes nothing at all', async () => {
    const handle = transitionFixture();
    const ctm = ctmStore();
    const before = memoriesChecksum();
    const logPath = path.join(logDir, 'dry-run.jsonl');
    try {
      const result = await run(handle, ctm, { mode: 'dry-run', logPath, steps: ['ai_assisted'] });
      assert.equal(result.mode, 'dry-run');
      assert.equal(result.logPath, null, 'a dry run owns no log');
      assert.equal(fs.existsSync(logPath), false, 'and never creates one');
      assert.deepEqual(result.steps.ai_assisted.transitions, {
        'unset→true': 1, 'unset→false': 1, 'true→false': 1, 'false→true': 1, unchanged: 1,
      });
      assert.equal(result.steps.ai_assisted.scanned, 5);
      assert.equal(result.steps.ai_assisted.written, 0);
      assert.equal(result.steps.ai_assisted.truncated, false);
      assert.equal(Object.prototype.hasOwnProperty.call(result.steps, 'accepted_finals'), false, '--steps selected one step');
      assert.equal(memoriesChecksum(), before, 'the memories table is byte-identical after a dry run');
      assert.equal(metadataOf('relabel-copy'), null, 'not even the unset rows were stamped');
    } finally {
      ctm.close();
      brain.closeDb(true);
    }
  });

  it('apply then revert restores byte-identical metadata and removes exactly the exemplars', async () => {
    const handle = acceptedFinalFixture();
    const ctm = ctmStore();
    const logPath = path.join(logDir, 'apply-revert.jsonl');
    const before = allMetadata();
    // The real CLI injects the brain's own metadata writer, so the applied rows replicate like any
    // memory edit; the revert below proves that path restores the original bytes too.
    const updateMetadata = (id, text) => brain.updateMemoryMetadata(id, text);
    try {
      const applied = await run(handle, ctm, { mode: 'apply', logPath, updateMetadata });
      assert.equal(applied.steps.ai_assisted.written, 3, 'all three owner rows are stamped');
      assert.equal(applied.steps.accepted_finals.recorded, 1, 'the edited send is recorded as one exemplar');
      assert.equal(exemplarRows().length, 1);
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
      assert.equal(applied.steps.accepted_finals.edit_pairs, 1, 'the edited send is also one edit pair');
      assert.equal(lines.length, 5, 'one log line per touched row (3 updates + 1 exemplar insert + 1 pair insert)');

      const reverted = await run(handle, ctm, { mode: 'revert', logPath, updateMetadata });
      assert.equal(reverted.reverted.restored, 3);
      assert.equal(reverted.reverted.deleted, 2, 'the exemplar and the edit pair are both removed');
      assert.deepEqual(allMetadata(), before, 'every touched row is back byte-for-byte');
      assert.equal(exemplarRows().length, 0, 'the inserted exemplar is gone');

      // Replay is idempotent: nothing left to restore, nothing left to delete.
      const again = await run(handle, ctm, { mode: 'revert', logPath, updateMetadata });
      assert.equal(again.reverted.restored, 0);
      assert.equal(again.reverted.deleted, 0);
    } finally {
      ctm.close();
      brain.closeDb(true);
    }
  });

  it('after apply the paste-back is ai_assisted, the unrelated note is not, and the accepted final is recorded', async () => {
    const handle = acceptedFinalFixture();
    const ctm = ctmStore();
    try {
      const result = await run(handle, ctm, { mode: 'apply', logPath: path.join(logDir, 'apply-relabel.jsonl') });
      assert.equal(result.steps.ai_assisted.scanned, 3);
      assert.equal(result.steps.accepted_finals.matched, 1);

      const copy = JSON.parse(metadataOf('relabel-copy'));
      assert.equal(copy.ai_assisted, true, 'the owner pasted an assistant final back verbatim');
      assert.equal(copy.ai_overlap, 1);
      assert.equal(copy.relabel_version, 'job-kind/v1');

      const other = JSON.parse(metadataOf('relabel-other'));
      assert.equal(other.ai_assisted, false, 'unrelated owner prose is never flagged');
      assert.equal(other.ai_overlap, 0);

      const rows = exemplarRows();
      assert.equal(rows.length, 1, 'exactly one accepted final, and the OTHER two owner rows recorded none');
      const meta = JSON.parse(rows[0].metadata);
      assert.equal(meta.origin, 'accepted_final');
      assert.equal(brain.getDb().prepare("SELECT content FROM memories WHERE memory_type = 'writing_exemplar'").get().content, OWNER_SENT, 'the OWNER text is the exemplar');
    } finally {
      ctm.close();
      brain.closeDb(true);
    }
  });

  it('a second apply changes 0 rows and records 0 new exemplars', async () => {
    const handle = acceptedFinalFixture();
    const ctm = ctmStore();
    try {
      const first = await run(handle, ctm, { mode: 'apply', logPath: path.join(logDir, 'apply-second-1.jsonl') });
      assert.equal(first.steps.ai_assisted.written, 3);
      assert.equal(first.steps.accepted_finals.recorded, 1);

      const second = await run(handle, ctm, { mode: 'apply', logPath: path.join(logDir, 'apply-second-2.jsonl') });
      assert.equal(second.steps.ai_assisted.written, 0, 'nothing left to stamp');
      assert.equal(second.steps.ai_assisted.transitions.unchanged, 3, 'every row already carries this verdict');
      assert.equal(second.steps.ai_assisted.transitions['unset→true'], 0);
      assert.equal(second.steps.accepted_finals.recorded, 0, 'the exemplar is already there');
      assert.equal(second.steps.accepted_finals.matched, 0, 'and the dedup marker skips it before matching');
      assert.equal(exemplarRows().length, 1);
      assert.equal(fs.readFileSync(path.join(logDir, 'apply-second-2.jsonl'), 'utf8'), '', 'a no-op apply appends nothing to its log');
    } finally {
      ctm.close();
      brain.closeDb(true);
    }
  });

  it('--apply without an explicit --log is refused, and the router hint names the dataset rebuild', async () => {
    const handle = transitionFixture();
    try {
      const refused = await run(handle, null, { mode: 'apply', steps: ['ai_assisted'] });
      assert.equal(refused.error, 'log_required');
      assert.equal(refused.logPath, null);
      // The hint is printed for a HUMAN, so it names the action and never a plugin's own path
      // or entry file.
      assert.match(backfill.ROUTER_HINT, /rebuild the router dataset/);
      assert.match(backfill.ROUTER_HINT, /dataset CLI/);
      assert.doesNotMatch(backfill.ROUTER_HINT, /plugins\//);
      const ok = await run(handle, null, { mode: 'dry-run', steps: ['ai_assisted'] });
      assert.equal(ok.router_hint, backfill.ROUTER_HINT);
      assert.equal(ok.steps.ai_assisted.truncated, false, 'no CTM store -> an empty index, never a throw');
    } finally {
      brain.closeDb(true);
    }
  });

  // ("Edit pairs need >= MIN_SENTENCE_WORDS (6) words on
  // the after side"): the guard in memory/writing-pairs.js only stops NEW fragments, so the
  // ones already stored are revoked by name. The floor is the guard's own -- EDIT only (`correction` is
  // a SPAN the owner quoted, so it may legitimately be short; review verdict), the sentence units'
  // prose-word counter -- nothing is deleted, and `selectPairs` (which already filters on
  // `json_extract(metadata, '$.revoked_at') IS NULL`) stops serving the revoked row.
  it('edit_pair_floor counts the fragments, revokes exactly the short edits, hides them from selectPairs, and reverts', async () => {
    const handle = freshBrainDb();
    const pairMeta = (origin, neutral) => JSON.stringify({
      register: 'document',
      neutral,
      origin,
      split: 'train',
      fp_rank: null,
      revoked_at: null,
      built_with: { model: null, prompt_sha: writingPairs.promptSha() },
    });
    const insertPair = (id, content, origin, neutral) => handle.prepare(
      `INSERT INTO memories
         (id, source, source_id, memory_type, direction, content, timestamp, occurred_at_ms, metadata)
       VALUES (?, 'memda-writing', ?, 'writing_pair', 'outbound', ?, ?, ?, ?)`,
    ).run(id, id, content, new Date(NOW_MS).toISOString(), NOW_MS, pairMeta(origin, neutral));

    // Two short real edits of DIFFERENT origins, one whole-sentence real edit, and a SYNTHETIC
    // fragment -- all built inside the window, so the step must leave the whole sentence and the
    // synthetic one alone. The short `correction` is a span the owner quoted, so the EDIT-only floor
    // must NOT revoke it (review verdict); only the short `edit` is revoked.
    insertPair('floor-frag-edit', 'Done', 'edit', 'We will finish the migration for you this week.');
    insertPair('floor-frag-corr', '4 of 12 items', 'correction', 'We shipped twelve of the twelve items.');
    insertPair('floor-whole', 'We rolled the migration out to every region this week', 'edit', 'The rollout covered every region this week, and the numbers look steady.');
    insertPair('floor-synthetic', 'Two words', 'synthetic', 'Two words');

    const dryPath = path.join(logDir, 'floor-dry.jsonl');
    const before = memoriesChecksum();
    try {
      const dry = await run(handle, null, { mode: 'dry-run', steps: ['edit_pair_floor'], logPath: dryPath });
      assert.equal(dry.steps.edit_pair_floor.scanned, 4);
      assert.equal(dry.steps.edit_pair_floor.revoke, 1, 'only the short EDIT -- never the short correction, never the synthetic');
      assert.equal(fs.existsSync(dryPath), false, 'a dry run creates no log');
      assert.equal(memoriesChecksum(), before, 'and writes nothing at all');

      const logPath = path.join(logDir, 'floor-apply.jsonl');
      const applied = await run(handle, null, { mode: 'apply', steps: ['edit_pair_floor'], logPath });
      assert.equal(applied.steps.edit_pair_floor.revoke, 1);
      assert.equal(fs.readFileSync(logPath, 'utf8').trim().split('\n').length, 1, 'one revert-log line per revoked row');
      assert.equal(JSON.parse(metadataOf('floor-frag-edit')).revoked_at, new Date(NOW_MS).toISOString(), 'floor-frag-edit is revoked');
      for (const id of ['floor-frag-corr', 'floor-whole', 'floor-synthetic']) {
        assert.equal(JSON.parse(metadataOf(id)).revoked_at, null, `${id} is untouched`);
      }

      // The served set is the whole-sentence pair, the short correction and the synthetic one
      // -- only the short EDIT is gone.
      const served = writingPairs.selectPairs({ register: 'document', brainDb: handle })
        .map((pair) => pair.original).sort();
      assert.deepEqual(served, [
        '4 of 12 items',
        'Two words',
        'We rolled the migration out to every region this week',
      ]);

      // A second apply is a no-op: a revoked row is not a live row any more.
      const secondLog = path.join(logDir, 'floor-apply-2.jsonl');
      const again = await run(handle, null, { mode: 'apply', steps: ['edit_pair_floor'], logPath: secondLog });
      assert.equal(again.steps.edit_pair_floor.revoke, 0);
      assert.equal(fs.readFileSync(secondLog, 'utf8'), '', 'a no-op apply appends nothing');

      const reverted = await run(handle, null, { mode: 'revert', logPath });
      assert.equal(reverted.reverted.restored, 1);
      assert.equal(JSON.parse(metadataOf('floor-frag-edit')).revoked_at, null);
      assert.equal(JSON.parse(metadataOf('floor-frag-corr')).revoked_at, null, 'the correction was never touched, so revert has nothing to restore there');
      assert.equal(writingPairs.selectPairs({ register: 'document', brainDb: handle }).length, 4, 'revert puts the fragment back in the store');

      const replayed = await run(handle, null, { mode: 'revert', logPath });
      assert.equal(replayed.reverted.restored, 0, 'replay is idempotent');
    } finally {
      brain.closeDb(true);
    }
  });
});
