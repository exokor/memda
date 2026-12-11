'use strict';

/**
 * This file pins the
 * `store_health` and `injection_cost` sections of the memory-usage report, both implemented in the
 * sibling module lib/memory-report-health.js.
 *
 *   On a fixture brain, EVERY `store_health` number equals a value hand-computed here:
 *          never-returned (count + pct), top-10 share, each staleness bucket, superseded share, a
 *          supersede chain of length 3, open contradictions, and untrusted-only — including a
 *          mixed-source row that must NOT be counted.
 *   Against a fake CTM HTTP server on an EPHEMERAL port serving TWO pages, `injection_cost`
 *          counts (by arm × outcome × client, unjoinable, unconfirmed) and p50/p95 percentiles equal
 *          hand-computed values, the token figures carry `estimate: true`, and with nothing listening
 *          the section is `{unavailable: …}` — never zeros.
 *   The report opens no write handle: the fixture is byte-identical after a run, its handle is
 *          `{readonly:true}`, and a write through it is refused. (The existing
 *          memory-usage-report.test.js keeps its own read-only assertions unchanged.)
 *
 * Everything runs against temp databases under os.tmpdir() and a loopback HTTP server on an ephemeral
 * port; NOTHING here opens or writes a live ~/.memda database, and no test binds 3456/3457.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { buildReport, renderText, openReadonly } = require('../bin/memory-usage-report');
const { readInjectionCost, storeHealthSection, percentile, indexHygieneSection } = require('../lib/memory-report-health');
const { checkIndex, readIndexAndTopics } = require('../bin/memory-index-hygiene');

/**
 * A loopback port that is PROVABLY refused right now — nothing is listening on it.
 *
 * `pickPortNumber()` (tests/helpers/reserved-ports.js) prefers a LEASE from the shared
 * CTM_TEST_RESERVED_PORTS pool and hands it out with NO bind probe (its first tier). A lease is not a
 * promise that nothing listens: under load a foreign process can hold the number. When that happens,
 * the case dials the "dead" url, a stranger answers HTTP, and the section
 * comes back `http_error` where the case requires `unreachable`. Binding an OS ephemeral port,
 * reading its number and closing it guarantees no listener at the moment `readInjectionCost` dials (the
 * connect is refused). A FIXED low port is not an option here: `fetch` rejects ports on the WHATWG
 * blocked-port list (`1`, `7`, `9`, …) with a "bad port" TypeError before it ever dials, so the case
 * would pass for the wrong reason instead of proving the connect-refused path.
 */
async function deadLoopbackPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

const SINCE = '2026-11-10';
// A fixed "report time" so every staleness age is exact: 2026-11-19T00:00:00Z.
const NOW_MS = Date.UTC(2026, 10, 19, 0, 0, 0);
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mrh-'));

// The minimal brain the two sections read: knowledge (+ its `superseded_by` self-reference and
// `source_memory_ids`), memories (with `memory_type`), pending_questions and memory_note_exposure.
const BRAIN_DDL = `
  CREATE TABLE memories (
    id TEXT PRIMARY KEY, source TEXT, memory_type TEXT, content TEXT, timestamp TEXT);
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT, subject TEXT, predicate TEXT, object TEXT,
    first_seen TEXT, last_confirmed TEXT, status TEXT, extraction_method TEXT,
    source_memory_ids TEXT, superseded_by TEXT, metadata_json TEXT);
  CREATE TABLE pending_questions (
    id TEXT PRIMARY KEY, question_type TEXT NOT NULL, question TEXT NOT NULL,
    status TEXT DEFAULT 'pending', created_at TEXT);
  CREATE TABLE memory_note_exposure (
    day TEXT NOT NULL, surface TEXT NOT NULL, note_id TEXT NOT NULL, proof TEXT NOT NULL,
    returned INTEGER NOT NULL DEFAULT 0, repeat_returned INTEGER NOT NULL DEFAULT 0,
    last_returned_at TEXT NOT NULL,
    PRIMARY KEY (day, surface, note_id, proof)) WITHOUT ROWID;
`;

function insertKnowledge(db, rows) {
  const stmt = db.prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, first_seen, last_confirmed, status,
     extraction_method, source_memory_ids, superseded_by)
    VALUES (?, 'c', 's', 'p', 'o', '2026-10-01', ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    stmt.run(row.id, row.last_confirmed, row.status, row.extraction_method,
      row.source_memory_ids ?? null, row.superseded_by ?? null);
  }
}

/**
 * The store-health fixture. Every number the test asserts is computed by hand from these rows:
 *   eligible (active, recall corpus)            = k1 k2 k3 k4 k5                -> 5
 *   returned inside the window (exposure ids)   = k1 k2 (+ n1..n10)              -> never returned 3
 *   top-10 exposure share                       = 55 / 57                        -> 96.5 %
 *   staleness (ages at NOW)                     = 1d 18d 40d 141d 1d              -> 2/1/1/1
 *   superseded share                            = 3 / (5 + 3)                    -> 37.5 %
 *   max supersede chain                         = s1 -> s2 -> s3                  -> 3
 *   open contradictions                         = 2 pending, 1 answered, 1 other -> 2
 *   untrusted_only                              = u1 (only)                      -> 1
 */
function createHealthBrain(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL);

  insertKnowledge(db, [
    // Active eligible notes with exact `last_confirmed` ages relative to NOW_MS.
    { id: 'k1', last_confirmed: '2026-11-18T00:00:00Z', status: 'active', extraction_method: 'memory-file' },
    { id: 'k2', last_confirmed: '2026-11-01T00:00:00Z', status: 'active', extraction_method: 'agent-memory' },
    { id: 'k3', last_confirmed: '2026-10-10T00:00:00Z', status: 'active', extraction_method: 'memory-file' },
    { id: 'k4', last_confirmed: '2026-07-01T00:00:00Z', status: 'active', extraction_method: 'agent-memory' },
    // A SQLite space-separated stamp with no zone: parsed as UTC, still 1 d old.
    { id: 'k5', last_confirmed: '2026-11-18 00:00:00', status: 'active', extraction_method: 'memory-file' },
    // A supersede chain of length 3.
    { id: 's1', last_confirmed: '2026-11-12T00:00:00Z', status: 'superseded', extraction_method: 'memory-file', superseded_by: 's2' },
    { id: 's2', last_confirmed: '2026-11-12T00:00:00Z', status: 'superseded', extraction_method: 'memory-file', superseded_by: 's3' },
    { id: 's3', last_confirmed: '2026-11-12T00:00:00Z', status: 'superseded', extraction_method: 'memory-file' },
    // Rows OUTSIDE the recall corpus: must not move the eligible/superseded counts.
    { id: 'l1', last_confirmed: '2026-11-12T00:00:00Z', status: 'active', extraction_method: 'llm' },
    { id: 'l2', last_confirmed: '2026-11-12T00:00:00Z', status: 'superseded', extraction_method: 'llm' },
    // A cycle: the walk must terminate (chain length 2) and never raise the max above 3.
    { id: 'c1', last_confirmed: '2026-11-12T00:00:00Z', status: 'active', extraction_method: 'llm', superseded_by: 'c2' },
    { id: 'c2', last_confirmed: '2026-11-12T00:00:00Z', status: 'active', extraction_method: 'llm', superseded_by: 'c1' },
    // The untrusted-only probes (all `llm`, so they cannot perturb the recall corpus above).
    { id: 'u1', last_confirmed: '2026-11-15T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: JSON.stringify(['mm1', 'mm2']) },
    { id: 'u2', last_confirmed: '2026-11-15T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: JSON.stringify(['mm1', 'mm3']) },
    { id: 'u3', last_confirmed: '2026-11-15T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: JSON.stringify(['mm5']) },
    { id: 'u4', last_confirmed: '2026-11-15T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: JSON.stringify(['mm9']) },
    { id: 'u5', last_confirmed: '2026-11-15T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: JSON.stringify([]) },
    { id: 'u6', last_confirmed: '2026-11-15T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: JSON.stringify(['mm4']) },
    { id: 'u7', last_confirmed: '2026-11-01T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: JSON.stringify(['mm1']) },
    { id: 'u8', last_confirmed: '2026-11-15T00:00:00Z', status: 'active', extraction_method: 'llm', source_memory_ids: null },
  ]);

  const memory = db.prepare('INSERT INTO memories (id, source, memory_type, content, timestamp) VALUES (?,?,?,?,?)');
  memory.run('mm1', 'slack', 'message_received', 'body', '2026-11-15');
  memory.run('mm2', 'email', 'email_received', 'body', '2026-11-15');
  memory.run('mm3', 'slack', 'message_sent', 'body', '2026-11-15'); // owner-sent: NOT untrusted
  memory.run('mm4', 'imessage', 'message_sent', 'body', '2026-11-15'); // owner-sent: NOT untrusted
  memory.run('mm5', 'claude-code', 'observation', 'body', '2026-11-15'); // not an untrusted source

  const question = db.prepare('INSERT INTO pending_questions (id, question_type, question, status, created_at) VALUES (?,?,?,?,?)');
  question.run('q1', 'contradiction', 'which?', 'pending', '2026-11-15');
  question.run('q2', 'contradiction', 'which?', 'pending', '2026-11-15');
  question.run('q3', 'contradiction', 'which?', 'answered', '2026-11-15');
  question.run('q4', 'clarification', 'what?', 'pending', '2026-11-15');

  // 12 exposed notes -> 57 returns; the ten busiest account for 55 -> 96.5 %.
  const exposure = db.prepare(`INSERT INTO memory_note_exposure
    (day, surface, note_id, proof, returned, repeat_returned, last_returned_at) VALUES (?,?,?,?,?,?,?)`);
  const returned = { k1: 10, k2: 9, n1: 8, n2: 7, n3: 6, n4: 5, n5: 4, n6: 3, n7: 2, n8: 1, n9: 1, n10: 1 };
  for (const [noteId, count] of Object.entries(returned)) {
    exposure.run('2026-11-15', 'automatic', noteId, 'policy', count, 0, '2026-11-15T10:00:00Z');
  }
  db.close();
  return file;
}

/**
 * The memory dir: an over-limit MEMORY.md (210 entries, the last 11 dated 12-04 → after the cut)
 * plus one topic file whose newest body line is `12-03`, named by an index line that lacks `12-03`.
 */
function createMemoryDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['# Memory', ''];
  for (let i = 0; i < 210; i += 1) {
    const date = i >= 199 ? '12-04' : '10-01';
    lines.push(`- [t${i}](t${i}.md) — ${'z'.repeat(120)} ${date}`);
  }
  lines.push('- [Drifted](drifted.md) — plan from 11-29'); // no 12-03 → stale
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'drifted.md'), '---\ndescription: "11-29 plan"\n---\nBody.\nUpdate 12-03: x\n');
  return dir;
}

// A brain with no `knowledge` table at all: the whole store_health section degrades, nothing throws.
function createKnowledgeLessBrain(file) {
  const db = new Database(file);
  db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, memory_type TEXT);');
  db.close();
  return file;
}

// --- A fake CTM serving two pages on an ephemeral port --------------------------------

const PAGE_ONE = [
  {
    receipt_id: 'r1', session_id: 's1', prompt_id: 'p1', client: 'claude', arm: 'treatment',
    outcome: 'delivered', carrier_stage: 'post', job_kind: null,
    note_ids: ['a', 'b', 'c'], ranks: [1, 2, 3], scores: [0.9, 0.8, 0.7],
    notice_chars: 400, elapsed_ms: 100, at_ms: NOW_MS - 600000, updated_at_ms: NOW_MS - 600000,
  },
  {
    receipt_id: 'r2', session_id: 's2', prompt_id: '', client: 'claude', arm: 'treatment',
    outcome: 'delivered', carrier_stage: 'post', job_kind: null,
    note_ids: ['a'], ranks: [1], scores: [0.9],
    notice_chars: 100, elapsed_ms: 300, at_ms: NOW_MS - 600000, updated_at_ms: NOW_MS - 600000,
  },
];
const PAGE_TWO = [
  {
    receipt_id: 'r3', session_id: 's3', prompt_id: 'p3', client: 'codex', arm: 'control',
    outcome: 'selected', carrier_stage: 'pre', job_kind: null,
    note_ids: [], ranks: [], scores: [],
    notice_chars: 200, elapsed_ms: 200, at_ms: NOW_MS - 20 * 60 * 1000, updated_at_ms: NOW_MS - 20 * 60 * 1000,
  },
  {
    receipt_id: 'r4', session_id: 's4', prompt_id: 'p4', client: 'claude', arm: 'control',
    outcome: 'delivered', carrier_stage: 'post', job_kind: null,
    note_ids: ['a', 'b'], ranks: [1, 2], scores: [0.9, 0.8],
    notice_chars: 300, elapsed_ms: 400, at_ms: NOW_MS - 600000, updated_at_ms: NOW_MS - 600000,
  },
];

const EXPECTED_INJECTION_COST = {
  source: 'ctm:/api/agent-memory/injections',
  rows_total: 4,
  pages: 2,
  truncated: false,
  rows_by: {
    rows: [
      { arm: 'treatment', outcome: 'delivered', client: 'claude', count: 2 },
      { arm: 'control', outcome: 'delivered', client: 'claude', count: 1 },
      { arm: 'control', outcome: 'selected', client: 'codex', count: 1 },
    ],
    total: 4,
  },
  unjoinable: 1, // r2 (no prompt_id) only; r3's codex client now has a turn reader
  unconfirmed: 1, // r3, still 'selected' 20 min after at_ms
  notice_chars: { p50: 200, p95: 400 }, // sorted 100,200,300,400
  est_tokens: { p50: 50, p95: 100, estimate: true },
  elapsed_ms: { p50: 200, p95: 400 }, // sorted 100,200,300,400
  notes_per_injection: { p50: 1, p95: 3 }, // sorted 0,1,2,3
};

const fixturePaths = {};
let server = null;
let serverBase = null;
const served = [];

before(async () => {
  fixturePaths.brain = createHealthBrain(path.join(TMP_ROOT, 'brain.db'));
  fixturePaths.knowledgeLess = createKnowledgeLessBrain(path.join(TMP_ROOT, 'no-knowledge.db'));
  fixturePaths.memoryDir = createMemoryDir(path.join(TMP_ROOT, 'memory'));

  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    served.push({
      path: url.pathname,
      since_ms: url.searchParams.get('since_ms'),
      limit: url.searchParams.get('limit'),
      cursor: url.searchParams.get('cursor'),
    });
    const page = url.searchParams.get('cursor') ? { rows: PAGE_TWO, next_cursor: null } : { rows: PAGE_ONE, next_cursor: 'c1' };
    const body = JSON.stringify(page);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverBase = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('store_health on a fixture brain', () => {
  it('every number equals its hand-computed value', () => {
    const report = buildReport({
      brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW_MS),
    });
    assert.deepEqual(report.store_health, {
      source: 'brain',
      since: SINCE,
      eligible: 5,
      never_returned: 3,
      never_returned_pct: 60,
      top10_share: 96.5,
      staleness: { column: 'last_confirmed', lt_7d: 2, d7_30: 1, d30_90: 1, gt_90d: 1, unparsable: 0 },
      counts: { active: 5, superseded: 3 },
      superseded_share: 37.5,
      max_supersede_chain: 3,
      open_contradictions: 2,
      untrusted_only: 1,
    });
  });

  it('renderText prints the store-health block in the section order', () => {
    const report = buildReport({ brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW_MS) });
    const text = renderText(report);
    assert.match(text, /^\s+never_returned: 3 \(60%\)$/m);
    assert.match(text, /^\s+top 10 share: 96\.5%$/m);
    assert.match(text, /^\s+staleness by last_confirmed: lt_7d=2 d7_30=1 d30_90=1 gt_90d=1 unparsable=0$/m);
    assert.match(text, /^\s+supersession: share=37\.5% \(active=5 superseded=3\) max_chain=3$/m);
    assert.match(text, /^\s+open contradictions: 2$/m);
    assert.match(text, /^\s+untrusted_only: 1$/m);
  });

  it('a brain with no knowledge table degrades the whole section, never throws', () => {
    const report = buildReport({ brainDb: fixturePaths.knowledgeLess, since: SINCE, generatedAt: new Date(NOW_MS) });
    assert.deepEqual(report.store_health, { unavailable: 'table_missing' });
    assert.doesNotThrow(() => renderText(report));
  });

  it('percentile is nearest-rank and an empty set is null, never 0', () => {
    assert.equal(percentile([100, 200, 300, 400], 50), 200);
    assert.equal(percentile([100, 200, 300, 400], 95), 400);
    assert.equal(percentile([], 95), null);
  });
});

describe('injection_cost against a two-page CTM', () => {
  it('pages through both pages and equals the hand-computed summary', async () => {
    const section = await readInjectionCost({ baseUrl: serverBase, sinceMs: Date.parse(`${SINCE}T00:00:00Z`), nowMs: NOW_MS });
    assert.deepEqual(section, EXPECTED_INJECTION_COST);

    // Exactly two GETs, the ledger's own query shape, the second resuming the first's cursor.
    const pages = served.filter((entry) => entry.path === '/api/agent-memory/injections');
    assert.equal(pages.length, 2);
    assert.deepEqual(pages.map((entry) => entry.cursor), [null, 'c1']);
    for (const entry of pages) {
      assert.equal(entry.since_ms, String(Date.parse(`${SINCE}T00:00:00Z`)));
      assert.equal(entry.limit, '200');
    }
  });

  it('the section reaches the report and renders with the estimate label', async () => {
    const section = await readInjectionCost({ baseUrl: serverBase, sinceMs: Date.parse(`${SINCE}T00:00:00Z`), nowMs: NOW_MS });
    const report = buildReport({
      brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW_MS), injectionCost: section,
    });
    assert.equal(report.injection_cost, section);
    assert.equal(report.injection_cost.est_tokens.estimate, true);
    const text = renderText(report);
    assert.match(text, /^## injection_cost$/m);
    assert.match(text, /^\s+unjoinable: 1 unconfirmed: 1$/m);
    assert.match(text, /^\s+notice_chars p50\/p95: 200\/400$/m);
    assert.match(text, /^\s+est_tokens p50\/p95: 50\/100 \(estimate: true\)$/m);
    assert.match(text, /^\s+elapsed_ms p50\/p95: 200\/400$/m);
    assert.match(text, /^\s+notes_per_injection p50\/p95: 1\/3$/m);
  });

  it('an unreachable CTM is {unavailable: …}, never zeros', async () => {
    const dead = `http://127.0.0.1:${await deadLoopbackPort()}`;
    assert.deepEqual(await readInjectionCost({ baseUrl: dead, sinceMs: 0, nowMs: NOW_MS }), { unavailable: 'unreachable' });
    assert.deepEqual(await readInjectionCost({ baseUrl: null }), { unavailable: 'missing' });
    assert.deepEqual(await readInjectionCost({
      baseUrl: 'http://ctm.invalid:9', fetchImpl: async () => ({ status: 500, text: async () => 'boom' }),
    }), { unavailable: 'http_error' });
    assert.deepEqual(await readInjectionCost({
      baseUrl: 'http://ctm.invalid:9', fetchImpl: async () => ({ status: 200, text: async () => 'not json' }),
    }), { unavailable: 'bad_body' });

    // The report degrades the section the same way when no read happened at all.
    const report = buildReport({ brainDb: fixturePaths.brain, since: SINCE });
    assert.deepEqual(report.injection_cost, { unavailable: 'missing' });
    assert.doesNotThrow(() => renderText(report));
  });
});

describe('the report still opens no write handle', () => {
  it('the health read leaves the fixture byte-identical, and its handle is read-only', () => {
    const before = fs.statSync(fixturePaths.brain);
    buildReport({ brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW_MS) });
    const after = fs.statSync(fixturePaths.brain);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);

    const db = openReadonly(fixturePaths.brain);
    try {
      assert.equal(db.readonly, true);
      // The health section runs on whatever runnable handle it is given; a storeHealthSection call over
      // the read-only handle must also be able to answer.
      assert.equal(typeof storeHealthSection(db, SINCE, {
        tableExists: (handle, name) => Boolean(handle.prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(name)),
        eligibleNotes: () => ({ active: 5, never_returned: 3, never_returned_pct: 60 }),
        pctOf: (part, whole) => (whole > 0 ? Math.round((part * 1000) / whole) / 10 : 0),
        nowMs: NOW_MS,
      }).eligible, 'number');
      let refused = null;
      try {
        db.prepare("INSERT INTO pending_questions (id, question_type, question) VALUES ('evil','x','x')").run();
      } catch (error) {
        refused = error;
      }
      assert.ok(refused, 'a write through the report handle must be refused');
      assert.match(String(refused.code || refused.message), /SQLITE_READONLY/);
    } finally {
      db.close();
    }
  });
});

describe('the index_hygiene finding', () => {
  // The checker `indexHygieneSection` injects: exactly the wiring bin/memory-usage-report.js does — the
  // tool owns the logic, the caller only joins its two pure exports.
  const check = (dir, { now } = {}) => checkIndex({ ...readIndexAndTopics(dir), now });

  it('indexHygieneSection returns the three counts on a fixture dir', () => {
    const section = indexHygieneSection(fixturePaths.memoryDir, { now: '2026-12-04', check });
    const pure = checkIndex({
      indexText: fs.readFileSync(path.join(fixturePaths.memoryDir, 'MEMORY.md'), 'utf8'),
      topics: new Map([['drifted', { description: '11-29 plan', body: 'Body.\nUpdate 12-03: x\n' }]]),
      now: '2026-12-04',
    });
    assert.deepEqual(section, {
      index_over_read_limit: true,
      recent_entries_after_cut: pure.recentAfterCut.length,
      stale_index_lines: 1,
    });
    assert.ok(section.recent_entries_after_cut >= 1, 'the recent entries after the cut must be counted');
  });

  it('a missing dir / index is {unavailable}, never zeros', () => {
    assert.deepEqual(indexHygieneSection(null), { unavailable: 'no memory dir' });
    assert.deepEqual(indexHygieneSection(''), { unavailable: 'no memory dir' });
    assert.deepEqual(
      indexHygieneSection(path.join(TMP_ROOT, 'does-not-exist'), { now: '2026-12-04', check }),
      { unavailable: 'index_missing' },
    );
  });

  it('no injected checker is {unavailable: no checker}; a bad stub is {unavailable: bad_check_output}', () => {
    assert.deepEqual(
      indexHygieneSection(fixturePaths.memoryDir, { now: '2026-12-04' }),
      { unavailable: 'no checker' },
    );
    assert.deepEqual(indexHygieneSection(fixturePaths.memoryDir, { check: () => null }), { unavailable: 'bad_check_output' });
  });

  it('the report carries the section and renderText prints it', () => {
    const report = buildReport({
      brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW_MS), memoryDir: fixturePaths.memoryDir,
    });
    assert.equal(report.index_hygiene.index_over_read_limit, true);
    assert.equal(report.index_hygiene.stale_index_lines, 1);
    const text = renderText(report);
    assert.match(text, /^## index_hygiene$/m);
    assert.match(text, /^\s+index over read limit: true$/m);
    assert.match(text, /^\s+recent entries after cut: \d+$/m);
    assert.match(text, /^\s+stale index lines: 1$/m);

    // No memory dir: the section degrades, never zeros.
    const none = buildReport({ brainDb: fixturePaths.brain, since: SINCE });
    assert.deepEqual(none.index_hygiene, { unavailable: 'no memory dir' });
    assert.match(renderText(none), /^\s+unavailable: no memory dir$/m);
  });
});
