'use strict';

// The Memory surface, end to end over a real
// brain and the real route handler.
//
//   GET /api/memda/memory/timeline orders by `memories.occurred_at_ms`
//          (the migration-89 INTEGER) — never the TEXT `timestamp` — puts rows
//          more than a day in the future in `upcoming`, pages with the
//          `before_ms` cursor with no overlap and no gap, and skips the rows the
//          backfill could not parse at all.
//   POST /api/memda/memory/conflicts bulk-resolves contradiction
//          questions: keep_newer supersedes the old row, keep_older retracts the
//          new one, dismiss touches nothing, a stale question is skipped and
//          dismissed, and `all:true` clears the pending set in bounded pages.
//
// The brain is a real one on a temp path (the same shape api-memda.test.js uses)
// and the routes are driven through api.handleMemdaApi, so every assertion below
// runs against the shipped store, its owner-write path and the real dispatch —
// no hand-rolled doubles for the behaviour under test.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain.js');
const api = require('../api-memda.js');

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// Captured once: the fixture rows are placed relative to the wall clock, because
// the ROUTE has no `now` knob — it calls the store with the real one, and the
// one-day upcoming horizon has to be measured against the same clock the request
// will use. (The pinned-`now` path is exercised separately, directly on the
// store, where `now` IS injectable.)
const NOW = Date.now();

let testDir;
let readDb;
let sourceSeq = 0;

function setupTestDb(tag) {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-memory-surface-${tag}-`));
  const testDbPath = path.join(testDir, 'test-brain.db');
  try { brain.closeDb(); } catch {}
  brain.initDb(testDbPath);
  const Database = require('better-sqlite3');
  readDb = new Database(testDbPath, { readonly: true });
  api._setReadDb(readDb);
  api._setBrain(brain);
}

function teardownTestDb() {
  if (readDb) { try { readDb.close(); } catch {} readDb = null; }
  try { brain.closeDb(); } catch {}
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

function callApi(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); },
      write(chunk) { if (chunk) chunks.push(Buffer.from(String(chunk))); },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); }
        catch (err) { reject(err); }
      },
    };
    try { api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost')); }
    catch (err) { reject(err); }
  });
}

// insertMemory computes `occurred_at_ms` with `Date.parse(timestamp)` — the very
// expression migration 89's backfill uses — so an RFC-2822 or ISO timestamp here
// lands exactly as the backfill would have left it.
function insertMemory({ timestamp, source = 'slack', content = 'fixture memory' }) {
  sourceSeq += 1;
  return brain.insertMemory({
    source,
    source_id: `fixture-${sourceSeq}`,
    memory_type: 'message',
    content,
    timestamp,
  });
}

function knowledgeRow(id) {
  return brain.getDb().prepare('SELECT * FROM knowledge WHERE id = ?').get(id);
}

function questionRow(id) {
  return brain.getDb().prepare('SELECT * FROM pending_questions WHERE id = ?').get(id);
}

function pendingContradictionCount() {
  return brain.getDb().prepare(
    "SELECT count(*) AS c FROM pending_questions WHERE status = 'pending' AND question_type = 'contradiction'"
  ).get().c;
}

// One old/new pair plus the contradiction question extraction/consolidation.js
// `_conflictQuestion` writes for it: the context names the OLD row's id and the
// new entry's exact triple (never the new row's id).
function seedContradiction({ subject = 'project-x', predicate = 'uses', oldObject, newObject }) {
  const oldRow = brain.insertKnowledge({ category: 'work', subject, predicate, object: oldObject });
  const newRow = brain.insertKnowledge({ category: 'work', subject, predicate, object: newObject });
  const question = brain.insertQuestion({
    question_type: 'contradiction',
    question: `New fact '${subject} ${predicate} ${newObject}' conflicts with existing '${subject} ${predicate} ${oldObject}'; keep which?`,
    context: JSON.stringify({ old_id: oldRow.id, new_entry: { subject, predicate, object: newObject } }),
  });
  return { oldId: oldRow.id, newId: newRow.id, questionId: question.id };
}

// ── Memory timeline ──────────────────────────────────────────────────────────
describe('memory timeline', () => {
  // RFC-2822 is what the backfill had to survive, so it leads the fixture.
  const RFC_TS = new Date(NOW - 30 * DAY_MS).toUTCString();
  const ISO_TS = new Date(NOW - 2 * DAY_MS).toISOString();
  const FUTURE_TS = new Date(NOW + 40 * DAY_MS).toISOString();
  const NEAR_TS = new Date(NOW + 12 * HOUR_MS).toISOString();
  const UNPARSEABLE_TS = 'sometime last tuesday';
  const rows = {};

  before(() => {
    setupTestDb('timeline');
    rows.rfc = insertMemory({ timestamp: RFC_TS, content: 'rfc-2822 past row' });
    rows.iso = insertMemory({ timestamp: ISO_TS, content: 'iso past row' });
    rows.future = insertMemory({ timestamp: FUTURE_TS, content: 'future row' });
    rows.near = insertMemory({ timestamp: NEAR_TS, content: 'inside the upcoming horizon' });
    rows.bad = insertMemory({ timestamp: UNPARSEABLE_TS, content: 'unparseable timestamp row' });
  });
  after(teardownTestDb);

  function occurredAt(id) {
    return brain.getDb().prepare('SELECT occurred_at_ms FROM memories WHERE id = ?').get(id).occurred_at_ms;
  }

  it('stores occurred_at_ms exactly as Date.parse would, and NULL for the unparseable row', () => {
    // Both string shapes survive; the unparseable one is deliberately invisible
    // to the timeline rather than being invented a position.
    assert.equal(occurredAt(rows.rfc.id), Date.parse(RFC_TS));
    assert.equal(occurredAt(rows.iso.id), Date.parse(ISO_TS));
    assert.equal(occurredAt(rows.bad.id), null);
  });

  it('orders past rows newest-first and returns only the far future as upcoming', async () => {
    const page = await callApi('GET', '/api/memda/memory/timeline?limit=100');
    assert.equal(page.status, 200);
    const ids = page.body.rows.map((r) => r.id);
    assert.deepEqual(ids, [rows.near.id, rows.iso.id, rows.rfc.id],
      'newest occurred_at_ms first; the 12h-out row is still inside the past window');
    assert.equal(ids.includes(rows.bad.id), false, 'a NULL occurred_at_ms row has no position on the timeline');
    assert.deepEqual(page.body.upcoming.map((r) => r.id), [rows.future.id],
      '40 days out is upcoming; 12 hours out is not');
    assert.equal(page.body.rows[0].occurred_at_ms, Date.parse(NEAR_TS));
    assert.equal(page.body.upcoming[0].occurred_at_ms, Date.parse(FUTURE_TS));
    assert.equal(page.body.next_before_ms, null, 'a short page has no next cursor');
    assert.deepEqual(Object.keys(page.body.rows[0]).sort(),
      ['content', 'id', 'occurred_at_ms', 'source', 'timestamp']);
  });

  it('pages with the before_ms cursor with no overlap and no gap', async () => {
    // A fourth past row, so a limit=2 walk is exactly two full pages and then a
    // short one — that is what makes the "full page yields a cursor / short page
    // yields null" branch observable.
    rows.extra = insertMemory({ timestamp: new Date(NOW - 10 * DAY_MS).toISOString(), content: 'extra past row' });

    const all = await callApi('GET', '/api/memda/memory/timeline?limit=100');
    const expected = all.body.rows.map((r) => r.id);
    assert.equal(expected.length, 4);

    const first = await callApi('GET', '/api/memda/memory/timeline?limit=2');
    assert.equal(first.body.rows.length, 2);
    assert.equal(first.body.next_before_ms, first.body.rows[1].occurred_at_ms);
    assert.deepEqual(first.body.upcoming.map((r) => r.id), [rows.future.id], 'upcoming rides the first page only');

    const second = await callApi('GET', `/api/memda/memory/timeline?limit=2&before_ms=${first.body.next_before_ms}`);
    assert.equal(second.body.rows.length, 2, 'a full page advances the cursor');
    assert.equal(second.body.next_before_ms, second.body.rows[1].occurred_at_ms);
    assert.deepEqual(second.body.upcoming, [], 'no upcoming on a cursor page');

    const walked = [...first.body.rows, ...second.body.rows].map((r) => r.id);
    assert.deepEqual(walked, expected, 'the walk reproduces the full page exactly once');
    assert.equal(new Set(walked).size, walked.length, 'no overlap');

    // The cursor is EXCLUSIVE: putting it at the oldest row returns nothing,
    // not that row again.
    const oldest = expected[expected.length - 1];
    const emptied = await callApi('GET', `/api/memda/memory/timeline?limit=100&before_ms=${Date.parse(RFC_TS)}`);
    assert.deepEqual(emptied.body.rows, [], 'the row AT the cursor is not re-returned');
    assert.equal(emptied.body.next_before_ms, null);
    assert.deepEqual(emptied.body.upcoming, [], 'upcoming is first-page-only, cursor or not');
    assert.equal(oldest, rows.rfc.id, 'the fixture is ordered oldest-last');
  });

  it('filters by source and truncates content server-side', async () => {
    const emailRow = insertMemory({ timestamp: ISO_TS, source: 'email', content: 'z'.repeat(600) });
    const filtered = await callApi('GET', '/api/memda/memory/timeline?source=email');
    assert.deepEqual(filtered.body.rows.map((r) => r.id), [emailRow.id]);
    assert.equal(filtered.body.rows[0].content.length, 500);
    assert.equal(filtered.body.upcoming.length, 0, 'the upcoming row is a slack memory');
    assert.equal(filtered.body.rows[0].timestamp, ISO_TS, 'the raw TEXT timestamp still rides along');
  });

  it('clamps limit at the store boundary instead of trusting the client', () => {
    // Five past rows by now (rfc/iso/near + the paging extra + the source-filter
    // email) and one future row; the store clamps 100_000 to 200 and takes all 5.
    const store = brain.getMemoryTimeline({ now: Date.now(), limit: 100_000 });
    assert.equal(store.rows.length, 5, 'clamped, not rejected');
    assert.equal(store.upcoming.length, 1);
    assert.equal(brain.getMemoryTimeline({ now: Date.now() }).rows.length, 5, 'the default limit is a superset here');
  });
});


// ── Bulk conflict resolve ────────────────────────────────────────────────────
describe('bulk conflict resolve', () => {
  before(() => {
    setupTestDb('conflicts');
    brain.setOwner('name', 'Test User');
  });
  after(teardownTestDb);

  it('lists pending contradictions with both knowledge rows joined', async () => {
    const seeded = seedContradiction({ oldObject: 'Node.js', newObject: 'Rust' });
    const list = await callApi('GET', '/api/memda/memory/conflicts?limit=100');
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 1);
    const row = list.body.rows[0];
    assert.equal(row.id, seeded.questionId);
    assert.equal(row.old.id, seeded.oldId);
    assert.equal(row.old.object, 'Node.js');
    assert.equal(row.new.id, seeded.newId, 'the new row is found by its exact triple');
    assert.equal(row.new.object, 'Rust');
    assert.equal(row.old.status, 'active');
    assert.equal(typeof row.created_at, 'string');
    assert.equal(row.old.created_at, knowledgeRow(seeded.oldId).first_seen);
  });

  it('keep_newer supersedes the old row with superseded_by = the new row', async () => {
    const seeded = seedContradiction({ oldObject: 'Postgres', newObject: 'SQLite' });
    const res = await callApi('POST', '/api/memda/memory/conflicts', {
      ids: [seeded.questionId],
      resolution: 'keep_newer',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { resolved: 1, skipped: 0 });

    const old = knowledgeRow(seeded.oldId);
    const fresh = knowledgeRow(seeded.newId);
    assert.equal(old.status, 'superseded');
    assert.equal(old.superseded_by, seeded.newId);
    assert.notEqual(old.valid_to, null);
    assert.equal(fresh.status, 'active');

    const question = questionRow(seeded.questionId);
    assert.equal(question.status, 'answered');
    assert.equal(question.resolution_type, 'answered');
    assert.match(question.answer, /^keep_newer: /);
  });

  it('keep_older retracts the new row and leaves the old one active', async () => {
    const seeded = seedContradiction({ oldObject: 'Vim', newObject: 'Emacs' });
    const res = await callApi('POST', '/api/memda/memory/conflicts', {
      ids: [seeded.questionId],
      resolution: 'keep_older',
    });
    assert.deepEqual(res.body, { resolved: 1, skipped: 0 });
    assert.equal(knowledgeRow(seeded.oldId).status, 'active');
    assert.equal(knowledgeRow(seeded.newId).status, 'retracted');
    const question = questionRow(seeded.questionId);
    assert.equal(question.status, 'answered');
    assert.match(question.answer, /^keep_older: /);
  });

  it('dismiss leaves the knowledge graph untouched', async () => {
    const seeded = seedContradiction({ oldObject: 'tabs', newObject: 'spaces' });
    const before = { old: knowledgeRow(seeded.oldId).status, next: knowledgeRow(seeded.newId).status };
    const res = await callApi('POST', '/api/memda/memory/conflicts', {
      ids: [seeded.questionId],
      resolution: 'dismiss',
    });
    assert.deepEqual(res.body, { resolved: 1, skipped: 0 });
    assert.deepEqual({ old: knowledgeRow(seeded.oldId).status, next: knowledgeRow(seeded.newId).status }, before);
    const question = questionRow(seeded.questionId);
    assert.equal(question.status, 'dismissed');
    assert.equal(question.resolution_type, 'dismissed');
  });

  it('a stale question (old row already superseded) is skipped and dismissed', async () => {
    const seeded = seedContradiction({ oldObject: 'yarn', newObject: 'pnpm' });
    // Someone else already decided this pair: the old row is no longer active, so
    // there is nothing left to keep or retract.
    brain.supersedeKnowledge(seeded.oldId, seeded.newId);

    const res = await callApi('POST', '/api/memda/memory/conflicts', {
      ids: [seeded.questionId],
      resolution: 'keep_newer',
    });
    assert.deepEqual(res.body, { resolved: 0, skipped: 1 });
    const question = questionRow(seeded.questionId);
    assert.equal(question.status, 'dismissed');
    assert.match(question.answer, /^stale: /);
    assert.equal(knowledgeRow(seeded.newId).status, 'active', 'the stale verdict moved nothing');
  });

  it('resolves a 3-question batch in one request', async () => {
    const batch = [
      seedContradiction({ subject: 'a1', oldObject: 'x', newObject: 'y' }),
      seedContradiction({ subject: 'a2', oldObject: 'x', newObject: 'y' }),
      seedContradiction({ subject: 'a3', oldObject: 'x', newObject: 'y' }),
    ];
    const res = await callApi('POST', '/api/memda/memory/conflicts', {
      ids: batch.map((b) => b.questionId),
      resolution: 'keep_newer',
    });
    assert.deepEqual(res.body, { resolved: 3, skipped: 0 });
    for (const seeded of batch) {
      assert.equal(knowledgeRow(seeded.oldId).status, 'superseded');
      assert.equal(knowledgeRow(seeded.oldId).superseded_by, seeded.newId);
      assert.equal(questionRow(seeded.questionId).status, 'answered');
    }
  });

  it('all:true resolves every remaining pending contradiction', async () => {
    const remaining = pendingContradictionCount();
    assert.equal(remaining > 0, true, 'the fixture left pending questions behind');
    const res = await callApi('POST', '/api/memda/memory/conflicts', {
      all: true,
      resolution: 'dismiss',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.resolved + res.body.skipped, remaining);
    assert.equal(pendingContradictionCount(), 0);
  });

  it('all:true is idempotent on an empty backlog', async () => {
    const res = await callApi('POST', '/api/memda/memory/conflicts', { all: true, resolution: 'dismiss' });
    assert.deepEqual(res.body, { resolved: 0, skipped: 0 });
  });

  it('400s on a bad resolution and on neither ids nor all', async () => {
    const bad = await callApi('POST', '/api/memda/memory/conflicts', { ids: ['nope'], resolution: 'keep_both' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /resolution must be one of/);

    const empty = await callApi('POST', '/api/memda/memory/conflicts', { resolution: 'dismiss' });
    assert.equal(empty.status, 400);
    assert.match(empty.body.error, /ids\[\] or all:true/);

    const noIds = await callApi('POST', '/api/memda/memory/conflicts', { ids: [], resolution: 'dismiss' });
    assert.equal(noIds.status, 400);
  });

  it('a non-contradiction question is never resolved by the conflicts surface', async () => {
    const other = brain.insertQuestion({ question_type: 'clarification', question: 'Which editor?' });
    const res = await callApi('POST', '/api/memda/memory/conflicts', {
      ids: [other.id],
      resolution: 'dismiss',
    });
    assert.deepEqual(res.body, { resolved: 0, skipped: 1 });
    assert.equal(questionRow(other.id).status, 'pending');
    assert.equal(pendingContradictionCount(), 0);
  });
});
