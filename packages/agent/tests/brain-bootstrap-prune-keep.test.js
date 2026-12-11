'use strict';

// The CTM-side first-boot rebuild learned it (tools/conversation-storage-v2-prune-keep.js
// + tools/conversation-storage-v2-migration.js:rebuildMemdaFromCtm): a rebuild/prune PROJECTS CTM, it is
// not an authority that may destroy content CTM no longer holds. A prune that deletes projection rows
// no CTM table holds can lose the only copy, and the post-rebuild rollback copy cannot restore them.
//
// loops/brain-custom-writes.js:finishConversationBootstrap is the sibling. After the snapshot walk fills
// conversation_subscriber_desired_v2 it pruned every origin='ctm' row absent from that set. These tests
// pin the rule it now applies: a stale origin='ctm' row is deleted ONLY when an equal-content row
// (same session_id + kind + text, pruneKeep.projectionContentDigest) survives it; every other stale row
// is KEPT in place (origin stays 'ctm', row text and its artifacts untouched) and counted.
//
// Unit tier: a fresh temp brain per test (tests/helpers/temp-brain-db.js `cloneDb`, the same fixture
// tests/source-freshness.test.js uses). No server, no ports, no write outside os.tmpdir().

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The brain singleton is reached only through the shared fixture helper (tests/helpers/temp-brain-db.js
// `cloneDb`), which is also how this file stays a unit-tier test: no direct heavy-module require here.
const { cloneDb } = require('./helpers/temp-brain-db');
const {
  finishConversationBootstrap,
  applyConversationSnapshotPage,
  CONVERSATION_SUBSCRIBER_STATE_KEY,
} = require('../loops/brain-custom-writes');
const {
  commitConversationProjectionV2,
  commitConversationProjectionBatchV2,
  readConversationProjectionV2,
  searchConversationProjectionV2,
} = require('../memory/conversation-projection-v2');

// One fixed instant for every fixture: createdAtMs is part of the row identity, never "about now".
const FIXED_MS = Date.parse('2026-11-16T09:00:00.000Z');

// The CTM session ids the walk carries: a plain one, and one shaped like CTM's own
// `<...>-jsonl:<provider>:<id>` ids -- which is also the shape the path-B cleanup targets, so a
// CTM-origin row and a path-B row can share one content identity.
const SESSION_A = 'fixture-session-a';
const SESSION_B = 'fixture-session-b';
const SESSION_JSONL = 'fixture-jsonl:provider:one';

let dir = null;
let db = null;

// One fresh fixture brain per test, exactly like tests/source-freshness.test.js.
function openBrain(name) {
  db = cloneDb(dir, { name });
  return db;
}

// One projection item: exactly the ten durable fields packages/shared/conversation-admission.js admits.
function projectionItem(stableKey, sessionId, text, over = {}) {
  return {
    stableKey, sessionId, turnId: `turn-${stableKey}`, kind: 'user_prompt', text,
    provenance: 'human', provider: 'openai', model: null,
    createdAtMs: FIXED_MS, positionKey: `pos-${stableKey}`,
    ...over,
  };
}

// A pre-existing CTM-origin row (what the brain already holds from an earlier walk/feed page).
function seedCtmRows(db, items) {
  commitConversationProjectionBatchV2(db, items, { origin: 'ctm', nowMs: FIXED_MS });
}

// A path-B row: no origins row, and a *-jsonl:* session id. The writer that made these
// (memory/idle-session-ingest.js) is retired; this is legacy brain state.
function seedPathBRow(db, item) {
  commitConversationProjectionV2(db, [item]);
  assert.equal(
    db.prepare('SELECT 1 AS present FROM conversation_projection_origins_v2 WHERE stable_key = ?').get(item.stableKey),
    undefined,
    'a path-B row is unmarked',
  );
}

const rowKeys = (db, sessionId) => db.prepare(
  'SELECT stable_key FROM conversation_projection_v2 WHERE session_id = ? ORDER BY stable_key',
).all(sessionId).map((row) => row.stable_key);

const hasRow = (db, stableKey) => !!db.prepare(
  'SELECT 1 AS present FROM conversation_projection_v2 WHERE stable_key = ?',
).get(stableKey);

const originOf = (db, stableKey) => db.prepare(
  'SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key = ?',
).get(stableKey)?.origin;

const contentRows = (db, sessionId, text) => db.prepare(
  'SELECT stable_key FROM conversation_projection_v2 WHERE session_id = ? AND kind = ? AND text = ? ORDER BY stable_key',
).all(sessionId, 'user_prompt', text).map((row) => row.stable_key);

// A provenance row the projection-artifact invalidation path would sweep (packages/agent/memory/projection-artifacts.js):
// a bare lineage row is enough to prove "the kept source was not invalidated".
let artifactSeq = 0;
function seedArtifact(db, stableKey, sessionId) {
  artifactSeq += 1;
  const artifactId = `fixture-note-${artifactSeq}`;
  db.prepare(`INSERT INTO conversation_artifact_provenance (
      artifact_store,artifact_type,artifact_id,session_id,origin_turn_id,origin_attempt_id,source_message_id,content_generation)
    VALUES ('knowledge','agent-memory-projection',?,?,?,'','conversation-v2:' || ?,1)`).run(
    artifactId, sessionId, `turn-${stableKey}`, stableKey,
  );
  return artifactId;
}

const artifactCount = (db, stableKey) => db.prepare(
  'SELECT COUNT(*) AS n FROM conversation_artifact_provenance WHERE source_message_id = ?',
).get(`conversation-v2:${stableKey}`).n;

// The subscriber's one cursor document, read straight off its kv row (the same row
// loops/brain-custom-writes.js:_writeSubscriberState writes).
const subscriberState = (db) => JSON.parse(
  db.prepare('SELECT value FROM kv_store WHERE key = ?').get(CONVERSATION_SUBSCRIBER_STATE_KEY).value,
);

// The real caller's loop (memory/conversation-subscriber.js:220-226), bounded the way it is there.
function runFinishLoop(state, batchLimit, log) {
  let finished = null;
  let calls = 0;
  for (; calls < 50; calls += 1) {
    finished = finishConversationBootstrap({ state, batchLimit, log });
    if (finished && finished.done) break;
  }
  calls += 1; // the call that returned done:true is the last one the caller makes
  return { finished, calls };
}

describe('finishConversationBootstrap keeps a projection row whose content exists nowhere else', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bootstrap-prune-keep-'));
    // Safety rule: the fixture root is asserted under tmpdir BEFORE the first write.
    const root = fs.realpathSync(dir);
    const tmp = fs.realpathSync(os.tmpdir());
    assert.ok(root.startsWith(tmp + path.sep), `fixture root ${root} must live under ${tmp}`);
  });

  after(() => {
    if (db) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('(i)-(iv) desired rows stay, an equal-content stale row is pruned, every other stale row and the path-B twin survive', () => {
    const db = openBrain('bootstrap-prune-keep.db');

    // The walked snapshot: what CTM holds right now. Only these keys are "desired".
    const desired = [
      projectionItem('a-desired', SESSION_A, 'alpha desired body'),
      projectionItem('b-desired', SESSION_B, 'beta shared body'),
    ];
    applyConversationSnapshotPage({ items: desired, state: { epoch: 'fixture-epoch' }, firstPage: true, originSchema: 0 });

    // Pre-existing brain rows a previous bootstrap/feed left behind.
    seedCtmRows(db, [
      projectionItem('a-orphan', SESSION_A, 'alpha orphan body'),            // (iii) no twin anywhere
      projectionItem('b-twin', SESSION_B, 'beta shared body'),               // (ii) equal content to b-desired
      projectionItem('b-kept', SESSION_B, 'beta kept body'),                 // (iii) no twin anywhere
      projectionItem('c-pathb-twin', SESSION_JSONL, 'gamma pathb body'),     // (iv) its only twin is path-B
    ]);
    // (iv) the path-B row: same session_id + kind + text as c-pathb-twin, but unmarked.
    seedPathBRow(db, projectionItem('pathb-1', SESSION_JSONL, 'gamma pathb body'));

    seedArtifact(db, 'b-twin', SESSION_B);
    seedArtifact(db, 'a-orphan', SESSION_A);
    seedArtifact(db, 'c-pathb-twin', SESSION_JSONL);

    const lines = [];
    const { finished, calls } = runFinishLoop(
      { epoch: 'fixture-epoch' }, 500, (line) => lines.push(line),
    );

    assert.equal(finished.done, true, 'the pass completes');
    assert.equal(calls, 1, 'kept rows never force the caller to loop');
    // Totals: one pruned (b-twin), three kept (a-orphan, b-kept, c-pathb-twin), one path-B row deleted.
    assert.equal(finished.pruned, 1);
    assert.equal(finished.kept, 3);
    assert.equal(finished.pathb_deleted, 1);
    // One stderr count line per completing call, shaped like the CTM side's rebuild line.
    assert.deepEqual(lines, ['[conversation-bootstrap] finish rows={"pruned":1,"kept":3,"pathb_deleted":1}\n']);

    // (i) a desired row is untouched.
    assert.equal(hasRow(db, 'a-desired'), true);
    assert.equal(originOf(db, 'a-desired'), 'ctm');

    // (ii) the stale row whose content survives under another key is pruned, and exactly one row holds it.
    assert.equal(hasRow(db, 'b-twin'), false, 'the re-projected stale row goes');
    assert.deepEqual(contentRows(db, SESSION_B, 'beta shared body'), ['b-desired'], 'exactly one survivor');
    assert.equal(artifactCount(db, 'b-twin'), 0, 'the pruned source takes its lineage rows with it');

    // (iii) a stale row with no equal-content survivor is KEPT, text intact, origin unchanged,
    // its artifacts untouched, and still readable by the product's projection read/FTS.
    assert.equal(hasRow(db, 'a-orphan'), true, 'the last copy stays');
    assert.equal(originOf(db, 'a-orphan'), 'ctm', 'its origin stays ctm, so a later backfill cannot rewrite it');
    assert.equal(artifactCount(db, 'a-orphan'), 1, 'a kept source is never invalidated');
    assert.equal(
      db.prepare('SELECT text FROM conversation_projection_v2 WHERE stable_key = ?').get('a-orphan').text,
      'alpha orphan body',
    );
    assert.deepEqual(
      readConversationProjectionV2(db, { sessionId: SESSION_A }).map((row) => row.stableKey).sort(),
      ['a-desired', 'a-orphan'],
    );
    assert.deepEqual(
      searchConversationProjectionV2(db, { query: 'alpha orphan' }).map((row) => row.stableKey),
      ['a-orphan'],
      'the kept row is still in the product FTS index',
    );

    // (iv) the stale row whose ONLY equal-content twin is a path-B row is kept, because that twin is
    // deleted a few statements later -- counting it as a survivor would lose the content twice.
    assert.equal(hasRow(db, 'pathb-1'), false, 'the path-B row is deleted');
    assert.equal(hasRow(db, 'c-pathb-twin'), true, 'its CTM-origin twin is kept');
    assert.deepEqual(contentRows(db, SESSION_JSONL, 'gamma pathb body'), ['c-pathb-twin'], 'exactly one row left');

    // Per-session counts.
    assert.deepEqual(rowKeys(db, SESSION_A), ['a-desired', 'a-orphan']);
    assert.deepEqual(rowKeys(db, SESSION_B), ['b-desired', 'b-kept']);
    assert.deepEqual(rowKeys(db, SESSION_JSONL), ['c-pathb-twin']);

    // The state document commits the completed cleanup.
    assert.equal(subscriberState(db).pathb_cleanup_done, true);
  });

  test('a second bootstrap over the same snapshot is a no-op', () => {
    const db = openBrain('bootstrap-prune-keep-noop.db');

    const desired = [
      projectionItem('a-desired', SESSION_A, 'alpha desired body'),
      projectionItem('b-desired', SESSION_B, 'beta shared body'),
    ];
    applyConversationSnapshotPage({ items: desired, state: { epoch: 'fixture-epoch' }, firstPage: true, originSchema: 0 });
    seedCtmRows(db, [
      projectionItem('a-orphan', SESSION_A, 'alpha orphan body'),
      projectionItem('c-pathb-twin', SESSION_JSONL, 'gamma pathb body'),
    ]);
    seedPathBRow(db, projectionItem('pathb-1', SESSION_JSONL, 'gamma pathb body'));

    const first = runFinishLoop({ epoch: 'fixture-epoch' }, 500, () => {}).finished;
    assert.equal(first.done, true);
    assert.equal(first.pruned, 0);
    assert.equal(first.kept, 2);
    assert.equal(first.pathb_deleted, 1);
    const afterFirst = db.prepare('SELECT stable_key FROM conversation_projection_v2 ORDER BY stable_key')
      .all().map((row) => row.stable_key);

    // The same walk again (a fresh bootstrap): it re-projects the same items and must change nothing.
    applyConversationSnapshotPage({ items: desired, state: { epoch: 'fixture-epoch' }, firstPage: true, originSchema: 0 });
    const second = runFinishLoop({ epoch: 'fixture-epoch' }, 500, () => {}).finished;
    assert.equal(second.done, true);
    // A kept row stays a candidate (it is stale by definition), so it is re-counted -- never re-deleted.
    assert.deepEqual(
      { pruned: second.pruned, kept: second.kept, pathb_deleted: second.pathb_deleted },
      { pruned: 0, kept: first.kept, pathb_deleted: 0 },
    );
    assert.deepEqual(
      db.prepare('SELECT stable_key FROM conversation_projection_v2 ORDER BY stable_key').all().map((row) => row.stable_key),
      afterFirst,
    );
  });

  test('more kept rows than batchLimit still reach done:true, and a repeated call deletes nothing', () => {
    const db = openBrain('bootstrap-prune-keep-termination.db');

    const batchLimit = 3;
    const keptKeys = [];
    // Seven stale rows, all unique content: every one of them must be KEPT, so "kept" alone can never
    // drive the caller's loop -- the pass pages by stable_key to the end of the candidate range.
    for (let i = 0; i < 7; i += 1) {
      const key = `term-kept-${i}`;
      keptKeys.push(key);
      seedCtmRows(db, [projectionItem(key, SESSION_A, `termination body ${i}`)]);
    }
    // One stale row that IS prunable (its content survives under the desired key).
    seedCtmRows(db, [projectionItem('term-twin', SESSION_B, 'termination shared body')]);
    applyConversationSnapshotPage({
      items: [projectionItem('term-desired', SESSION_B, 'termination shared body')],
      state: { epoch: 'fixture-epoch' }, firstPage: true, originSchema: 0,
    });

    const { finished, calls } = runFinishLoop({ epoch: 'fixture-epoch' }, batchLimit, () => {});

    assert.equal(finished.done, true, '>= batchLimit kept rows still complete');
    assert.equal(finished.pruned, 1);
    assert.equal(finished.kept, 7, 'every unique-content stale row is kept and counted');
    assert.equal(calls, 1, 'the caller loop is entered once, never exhausted');
    assert.deepEqual(rowKeys(db, SESSION_A), [...keptKeys].sort(), 'all seven kept rows are still there');

    // A partial call is safely repeatable: running the pass again changes nothing.
    const again = finishConversationBootstrap({ state: { epoch: 'fixture-epoch' }, batchLimit });
    assert.equal(again.pruned, 0);
    assert.equal(again.pathb_deleted, 0);
    assert.deepEqual(rowKeys(db, SESSION_A), [...keptKeys].sort());
  });
});
