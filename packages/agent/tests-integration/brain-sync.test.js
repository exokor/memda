'use strict';

// The v2 apply's applied-row semantics (the shared-memory-every-machine design,
// migration 105) retired the v1 outbox transport this file used to drive — the
// outbox routes, the history backfill walk and their cases are gone — but these four rules are
// still exactly what a replicated row goes through, so they are kept and now go through
// brain/brain-sync-v2.js applyChanges, the only apply path left.
//
//   * LWW with the origin-id tiebreak;
//   * the memories FTS/recall-hint index still sees an applied row;
//   * an applied memory is labelled `replicated` and never clobbers local bookkeeping;
//   * a knowledge row whose superseded_by target is absent keeps its content and drops the
//     pointer, recorded as brain_fk_dropped.
//
// Every brain here is a temp file (tests/helpers/temp-brain-db cloneDb), never the real
// ~/.memda brain and never a live port.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const v2 = require('../brain/brain-sync-v2');

// Two origin ids for two machines. ORIGIN_B sorts AFTER ORIGIN_A so the equal-clock
// tiebreak (the lexicographically smaller origin keeps the row) has a deterministic winner.
const ORIGIN_A = 'memda-box-a-aaaaaa';
const ORIGIN_B = 'memda-box-b-bbbbbb';

let testDir;
let db;

// A v2 feed entry, exactly as `/api/memda/sync/v2/changes` would serve it (the apply accepts
// both spellings; the feed's camelCase one is used here).
function entry(table, over = {}) {
  return {
    table,
    rowId: over.rowId,
    origin: over.origin || ORIGIN_A,
    originSeq: over.originSeq || 1,
    updatedAt: over.updatedAt || '2026-10-18T00:00:01.000Z',
    deleted: over.deleted ? 1 : 0,
    payload: over.payload === undefined ? null : over.payload,
  };
}

function memoryEntry(over = {}) {
  const rowId = over.rowId || 'mem-1';
  return entry('memories', {
    ...over,
    rowId,
    payload: {
      id: rowId,
      source: 'test',
      memory_type: 'fact',
      content: 'replicated memory',
      timestamp: '2026-10-18T00:00:00.000Z',
      ingested_at: '2026-10-18T00:00:01.000Z',
      trigger_hint: 'quartz-lantern',
      ...(over.payload || {}),
    },
  });
}

function entityEntry(over = {}) {
  const rowId = over.rowId || 'ent-1';
  return entry('entities', {
    ...over,
    rowId,
    payload: { id: rowId, canonical_name: 'Memda', entity_type: 'project', ...(over.payload || {}) },
  });
}

function knowledgeEntry(over = {}) {
  const rowId = over.rowId || 'kn-1';
  return entry('knowledge', {
    ...over,
    rowId,
    payload: {
      id: rowId,
      category: 'work',
      subject: 'sync',
      predicate: 'replicates',
      object: 'brain rows',
      first_seen: '2026-10-18T00:00:00.000Z',
      last_confirmed: '2026-10-18T00:00:00.000Z',
      status: 'active',
      ...(over.payload || {}),
    },
  });
}

function apply(sourceInstanceId, entries) {
  return v2.applyChanges(db, { sourceInstanceId, entries });
}

function conflictReasons() {
  return db.prepare('SELECT reason FROM brain_sync_conflicts ORDER BY id').all().map((row) => row.reason);
}

describe('brain sync v2 apply: the applied-row rules', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-sync-'));
    db = cloneDb(testDir, { name: 'brain.db' });
  });

  after(async () => {
    try { brain.closeDb(true); } catch { /* expected: the clone may already be closed */ }
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    for (const table of ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
      'brain_sync_conflicts', 'brain_vv', 'brain_local_seq']) {
      db.prepare(`DELETE FROM "${table}"`).run();
    }
  });

  it('LWW: newer wins, older is skipped and recorded, an equal clock resolves by origin id', () => {
    const base = entityEntry({ rowId: 'ent-lww', originSeq: 1, updatedAt: '2026-10-18T00:00:10.000Z' });
    assert.equal(apply(ORIGIN_A, [base]).applied, 1);

    // The per-origin seq is the address — a lower seq from the SAME origin is stale, whatever
    // its timestamp says.
    const staleSeq = entityEntry({ rowId: 'ent-lww', origin: ORIGIN_A, originSeq: 1, updatedAt: '2026-10-18T00:00:99.000Z', payload: { canonical_name: 'stale-seq' } });
    const staleResult = apply(ORIGIN_A, [staleSeq]);
    assert.deepEqual([staleResult.applied, staleResult.skipped], [0, 1]);
    assert.equal(db.prepare("SELECT canonical_name FROM entities WHERE id = 'ent-lww'").get().canonical_name, 'Memda');

    // A newer seq from ANOTHER origin loses on the clock, and the loss is recorded.
    const older = entityEntry({ rowId: 'ent-lww', origin: ORIGIN_B, originSeq: 2, updatedAt: '2026-10-18T00:00:09.000Z', payload: { canonical_name: 'older' } });
    const olderResult = apply(ORIGIN_B, [older]);
    assert.deepEqual([olderResult.applied, olderResult.skipped], [0, 1]);
    assert.equal(db.prepare("SELECT canonical_name FROM entities WHERE id = 'ent-lww'").get().canonical_name, 'Memda');
    assert.ok(conflictReasons().includes('lww_lost'), 'a decided loss lands in the conflict ledger');

    // Newer from another origin: wins.
    const newer = entityEntry({ rowId: 'ent-lww', origin: ORIGIN_B, originSeq: 3, updatedAt: '2026-10-18T00:00:11.000Z', payload: { canonical_name: 'newer' } });
    assert.equal(apply(ORIGIN_B, [newer]).applied, 1);
    assert.equal(db.prepare("SELECT canonical_name FROM entities WHERE id = 'ent-lww'").get().canonical_name, 'newer');

    // Equal clocks: the lexicographically smaller origin keeps the row.
    const at = '2026-10-18T00:00:20.000Z';
    assert.equal(apply(ORIGIN_A, [entityEntry({ rowId: 'ent-tie', origin: ORIGIN_A, originSeq: 4, updatedAt: at, payload: { canonical_name: 'from-A' } })]).applied, 1);
    const hostile = apply(ORIGIN_B, [entityEntry({ rowId: 'ent-tie', origin: ORIGIN_B, originSeq: 5, updatedAt: at, payload: { canonical_name: 'from-B' } })]);
    assert.deepEqual([hostile.applied, hostile.skipped], [0, 1], 'ORIGIN_B > ORIGIN_A loses the tie');
    assert.equal(db.prepare("SELECT canonical_name FROM entities WHERE id = 'ent-tie'").get().canonical_name, 'from-A');
  });

  it('an applied memory is findable through the memories FTS index', () => {
    const applied = apply(ORIGIN_B, [memoryEntry({ rowId: 'mem-fts', payload: { trigger_hint: 'quartz-lantern-fts' } })]);
    assert.equal(applied.applied, 1);
    const hit = db.prepare(`SELECT rowid FROM memories_recall_hints_fts WHERE memories_recall_hints_fts MATCH '"quartz-lantern-fts"'`).all();
    assert.equal(hit.length, 1, 'the existing memories FTS trigger must index the applied row');
  });

  it('an applied memory is stored as replicated and the origin bookkeeping is reset', () => {
    const applied = apply(ORIGIN_B, [memoryEntry({
      rowId: 'mem-repl',
      // A payload that carries the ORIGIN's local bookkeeping must not import it.
      payload: { extraction_attempts: 7, last_accessed: '2026-10-18T00:00:00.000Z', access_count: 9, embed_failed_count: 4 },
    })]);
    assert.equal(applied.applied, 1);
    const stored = db.prepare('SELECT * FROM memories WHERE id = ?').get('mem-repl');
    assert.equal(stored.extraction_status, 'replicated');
    assert.deepEqual(
      {
        extraction_attempts: stored.extraction_attempts,
        last_accessed: stored.last_accessed,
        access_count: stored.access_count,
        embed_failed_count: stored.embed_failed_count,
      },
      { extraction_attempts: 0, last_accessed: null, access_count: 0, embed_failed_count: 0 },
    );
  });

  it('an applied memory is byte-identical to the payload apart from extraction_status', () => {
    const payload = {
      id: 'mem-ident', source: 'test', memory_type: 'fact', content: 'identical row',
      timestamp: '2026-10-18T00:00:00.000Z', trigger_hint: 'identical-row',
    };
    assert.equal(apply(ORIGIN_B, [memoryEntry({ rowId: 'mem-ident', payload })]).applied, 1);
    const stored = db.prepare('SELECT * FROM memories WHERE id = ?').get('mem-ident');
    for (const [column, value] of Object.entries(payload)) {
      assert.equal(stored[column], value, `${column} must travel verbatim`);
    }
    assert.equal(stored.extraction_status, 'replicated');
  });

  it('a replicated memory already present only takes the six watch columns', () => {
    db.prepare(`INSERT INTO memories (id, source, memory_type, content, timestamp, extraction_status)
      VALUES ('mem-local', 'test', 'fact', 'local content', '2026-10-18T00:00:00.000Z', 'pending')`).run();
    const result = apply(ORIGIN_B, [memoryEntry({
      rowId: 'mem-local',
      updatedAt: '2099-01-01T00:00:00.000Z',
      payload: { content: 'peer content', extraction_status: 'replicated' },
    })]);
    assert.equal(result.applied, 1);
    const stored = db.prepare('SELECT content, extraction_status FROM memories WHERE id = ?').get('mem-local');
    assert.equal(stored.content, 'peer content', 'a watch column moves');
    assert.equal(stored.extraction_status, 'pending', 'local classifier output is never clobbered by a peer');
  });

  it('FK: a knowledge row whose superseded_by target is absent keeps its content and drops the pointer', () => {
    const result = apply(ORIGIN_B, [knowledgeEntry({
      rowId: 'kn-dangling',
      payload: { superseded_by: 'kn-missing' },
    })]);
    assert.equal(result.applied, 1, 'the row is applied, not stalled');
    const stored = db.prepare('SELECT object, superseded_by FROM knowledge WHERE id = ?').get('kn-dangling');
    assert.equal(stored.object, 'brain rows', 'the content survives');
    assert.equal(stored.superseded_by, null, 'the dangling pointer is dropped');
    assert.ok(conflictReasons().includes('brain_fk_dropped'), 'the loss is recorded as brain_fk_dropped');
  });

  it('an unknown table is a conflict and a malformed entry is a skip — neither stops the page', () => {
    const result = apply(ORIGIN_B, [
      entry('not_a_replicated_table', { rowId: 'x-1', payload: { id: 'x-1' } }),
      entry('entities', { rowId: 'ent-malformed', payload: '{ not json' }),
      entityEntry({ rowId: 'ent-good', originSeq: 9 }),
    ]);
    assert.equal(result.applied, 1, 'the good entry still lands');
    assert.equal(result.skipped, 2);
    assert.deepEqual(conflictReasons(), ['brain_table_unknown']);
    assert.equal(db.prepare("SELECT count(*) AS c FROM entities WHERE id = 'ent-good'").get().c, 1);
  });
});
