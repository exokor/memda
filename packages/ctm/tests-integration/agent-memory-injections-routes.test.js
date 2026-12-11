'use strict';
// @test-inputs: ../lib/api/agent-memory-injections.js ../lib/memory-injection-turn.js ../lib/memory-injection-turn-codex.js ../lib/api-router.js ../lib/storage/memory-injections-store.js ../lib/memory-injections-read-op.js ../lib/migrations/v76-memory-injections.js ../lib/auth-rules/init/02.js ../lib/auth-rules.js ../lib/agent-memory-bootstrap.js ../tests/fixtures/codex-memory-turn/rollout-basic.jsonl ../tests/fixtures/codex-memory-turn/rollout-task-complete-only.jsonl

// The injection ledger's
// two READ routes.
// Obligations under test:
// the list route returns rows ordered by (at_ms, receipt_id), pages with next_cursor, clamps
// limit, honours since_ms, and separates a readable empty ledger (200) from an UNREADABLE one
// (503 ledger_unavailable): an absent table is `no_table`, no handle is `no_handle`, a
// query that throws is `read_failed`.
// on a fixture transcript the turn route returns prompt_text = P1, reply_text = the LAST
// assistant entry's text, next_prompt_text = P2.
// every documented error code, plus a >bound text that is CUT and flagged truncated.
// both routes are `read` scope and loopbackOnly: a peer bearer or a remote read token is refused.
// Everything runs against an isolated temp sqlite file and an isolated temp transcript: no live
// database is opened, no in-tree path is written, no port is bound, and every handle is closed in a
// `finally`.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const api = require('../lib/api/agent-memory-injections');
const { MEMORY_INJECTIONS_DDL } = require('../lib/migrations/v76-memory-injections');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const {
  readInjectionTurn, MAX_TRANSCRIPT_BYTES, SEARCH_CHUNK_BYTES, MAX_SEARCH_BYTES, MAX_LINE_CHARS,
} = require('../lib/memory-injection-turn');
// the Codex rollout reader, the client → reader registry the route dispatches on, and the
// fixtures it is exercised on.
const { readCodexInjectionTurn, READABLE_CLIENTS, TURN_READERS } = require('../lib/memory-injection-turn-codex');

afterEach(() => { api._resetForTest(); });

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────
/** One isolated directory per test; removed in the `finally`, whatever the body did. */
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-memory-injections-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A ledger-shaped database with the real DDL, closed by the caller's `finally`. */
function openLedger(dbPath) {
  const db = new Database(dbPath);
  db.exec(MEMORY_INJECTIONS_DDL);
  return db;
}

/** A ledger-shaped database WITHOUT the table (a pre-file). */
function openEmpty(dbPath) {
  return new Database(dbPath);
}

function insertRow(db, row = {}) {
  const at = row.at_ms === undefined ? 1000 : row.at_ms;
  db.prepare(`
    INSERT INTO memory_injections (
      receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
      note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.receipt_id || 'r1',
    row.session_id || 's1',
    row.prompt_id === undefined ? 'A' : row.prompt_id,
    row.client || 'claude',
    row.arm || 'inject',
    row.outcome || 'delivered',
    row.carrier_stage || 'delivered',
    row.job_kind === undefined ? 'code' : row.job_kind,
    JSON.stringify(row.note_ids || ['n1', 'n2']),
    JSON.stringify(row.ranks === undefined ? [1, 2] : row.ranks),
    JSON.stringify(row.scores === undefined ? [0.9, 0.5] : row.scores),
    row.notice_chars === undefined ? 42 : row.notice_chars,
    row.elapsed_ms === undefined ? 7 : row.elapsed_ms,
    row.holdout_u === undefined ? 0.25 : row.holdout_u,
    at,
    row.updated_at_ms === undefined ? at : row.updated_at_ms,
  );
}

/** The minimal req/res pair the two handlers read. */
function makeRes() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk) { if (chunk) this.body += chunk; this.writableEnded = true; },
  };
}

async function callList(query) {
  const res = makeRes();
  await api.handleListInjections({ method: 'GET' }, res, new URL(`http://localhost/api/agent-memory/injections?${query}`));
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

async function callTurn(receiptId, params) {
  const res = makeRes();
  await api.handleInjectionTurn({ method: 'GET' }, res, new URL(`http://localhost/api/agent-memory/injections/${receiptId}/turn`), params || { 1: receiptId });
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

/** Write a JSONL transcript (one JSON object per line) to `filePath`. */
function writeTranscript(filePath, entries) {
  fs.writeFileSync(filePath, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n', 'utf8');
}

// ── — the list route ───────────────────────────────────────────────────────────────────────
test('rows are ordered by (at_ms, receipt_id) and carry the documented wire shape', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rb', at_ms: 200, prompt_id: 'B' });
      insertRow(db, { receipt_id: 'ra', at_ms: 100, prompt_id: 'A' });
      insertRow(db, { receipt_id: 'raa', at_ms: 100, prompt_id: 'A' });
      api.configure({ getDb: () => db });

      const { status, body } = await callList('limit=10');
      assert.equal(status, 200);
      assert.deepEqual(body.rows.map((r) => r.receipt_id), ['ra', 'raa', 'rb']);
      assert.equal(body.next_cursor, null, 'a short page has no cursor');
      assert.deepEqual(body.rows[0], {
        receipt_id: 'ra', session_id: 's1', prompt_id: 'A', client: 'claude', arm: 'inject',
        outcome: 'delivered', carrier_stage: 'delivered', job_kind: 'code',
        note_ids: ['n1', 'n2'], ranks: [1, 2], scores: [0.9, 0.5],
        notice_chars: 42, elapsed_ms: 7, holdout_u: 0.25, at_ms: 100, updated_at_ms: 100,
        // this fixture is a PRE-v85 ledger (v76 DDL only), and the two plan fields
        // still list — as typed nulls, in fixed positions, from the op's PRAGMA probe. The same
        // holds for the v87 provenance column, which reads as an empty array here.
        plan_outcome: null, planner_ms: null, provenance: [],
      });
    } finally {
      db.close();
    }
  });
});

// The plan telemetry rides the SAME wire row on
// every schema version. A v85 ledger surfaces the stored values; a pre-v85 ledger (v76 DDL, no plan
// columns) surfaces them as nulls — never a missing key, never a 503 for the absent column.
// The v87 retrieval provenance rides the
// same row by the same rule — stored values on a v87 ledger, an empty array on an older one.
test('plan_outcome/planner_ms list from a v85 ledger and read null on a pre-v85 one', async () => {
  await withTempDir(async (dir) => {
    // v85 + v87: the plan columns and the provenance column exist and are written.
    const wide = openLedger(path.join(dir, 'task-manager.db'));
    try {
      wide.exec('ALTER TABLE memory_injections ADD COLUMN plan_outcome TEXT');
      wide.exec('ALTER TABLE memory_injections ADD COLUMN planner_ms INTEGER');
      wide.exec('ALTER TABLE memory_injections ADD COLUMN provenance_json TEXT');
      wide.prepare(`INSERT INTO memory_injections (
        receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
        note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, plan_outcome, planner_ms, provenance_json, at_ms, updated_at_ms
      ) VALUES ('r-plan', 's1', 'A', 'claude', 'inject', 'delivered', 'delivered', 'code',
        '["n1"]', '[1]', '[0.5]', 10, 3, 0.1, 'planned', 512,
        '[{"leg":"planned","query_index":1,"query_rank":3}]', 100, 100)`).run();
      api.configure({ getDb: () => wide });
      const { status, body } = await callList('limit=10');
      assert.equal(status, 200);
      assert.equal(body.rows[0].plan_outcome, 'planned');
      assert.equal(body.rows[0].planner_ms, 512);
      // The provenance is the store's own parallel array: one entry per note id, and NOTHING else.
      assert.deepEqual(body.rows[0].provenance, [{ leg: 'planned', query_index: 1, query_rank: 3 }]);
      assert.deepEqual(Object.keys(body.rows[0].provenance[0]).sort(), ['leg', 'query_index', 'query_rank']);
    } finally {
      api._resetForTest();
      wide.close();
    }

    // pre-v85: the columns are simply absent, and the row still lists with nulls.
    const narrow = openLedger(path.join(dir, 'task-manager-narrow.db'));
    try {
      insertRow(narrow, { receipt_id: 'r-legacy' });
      api.configure({ getDb: () => narrow });
      const { status, body } = await callList('limit=10');
      assert.equal(status, 200);
      assert.deepEqual(body.rows.map((r) => r.receipt_id), ['r-legacy']);
      assert.equal(body.rows[0].plan_outcome, null);
      assert.equal(body.rows[0].planner_ms, null);
      assert.ok('plan_outcome' in body.rows[0] && 'planner_ms' in body.rows[0], 'the keys are present, not omitted');
      assert.deepEqual(body.rows[0].provenance, [], 'the v87 column reads as an empty array, never a missing key');
    } finally {
      api._resetForTest();
      narrow.close();
    }
  });
});

test('pages with next_cursor; the cursor resumes exactly after the last row', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      for (const [i, id] of ['r1', 'r2', 'r3'].entries()) insertRow(db, { receipt_id: id, at_ms: 100 + i });
      api.configure({ getDb: () => db });

      const first = await callList('limit=2');
      assert.deepEqual(first.body.rows.map((r) => r.receipt_id), ['r1', 'r2']);
      assert.equal(typeof first.body.next_cursor, 'string');
      const second = await callList(`limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`);
      assert.deepEqual(second.body.rows.map((r) => r.receipt_id), ['r3']);
      assert.equal(second.body.next_cursor, null);
      // No row is repeated or skipped across the page boundary.
      assert.deepEqual([...first.body.rows, ...second.body.rows].map((r) => r.receipt_id), ['r1', 'r2', 'r3']);
    } finally {
      db.close();
    }
  });
});

test('limit is clamped to 1..200 (default 100) and since_ms is honoured', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      for (let i = 0; i < 5; i += 1) insertRow(db, { receipt_id: `r${i}`, at_ms: 1000 + i });
      api.configure({ getDb: () => db });

      // A non-positive limit clamps UP to 1 rather than returning everything.
      assert.equal((await callList('limit=0')).body.rows.length, 1);
      // A nonsense limit falls back to the default page size.
      assert.equal((await callList('limit=abc')).body.rows.length, 5);
      // since_ms drops rows strictly below it.
      assert.deepEqual((await callList('since_ms=1003')).body.rows.map((r) => r.receipt_id), ['r3', 'r4']);
      assert.equal(api.clampLimit('9999'), api.MAX_LIMIT);
      assert.equal(api.clampLimit(null), api.DEFAULT_LIMIT);
    } finally {
      db.close();
    }
  });
});

test('an absent table (or handle) is a 503 ledger_unavailable, never an empty page', async () => {
  await withTempDir(async (dir) => {
    const db = openEmpty(path.join(dir, 'task-manager.db'));
    try {
      api.configure({ getDb: () => db });
      assert.deepEqual(await callList(''), { status: 503, body: { error: 'ledger_unavailable', reason: 'no_table', db_file: 'task-manager.db' } });
    } finally {
      db.close();
    }
    api.configure({ getDb: () => null });
    assert.deepEqual(await callList(''), { status: 503, body: { error: 'ledger_unavailable', reason: 'no_handle', db_file: '' } });
  });
});

// ── an UNREADABLE ledger is an error, never an empty page ───────────────────────────
// `memory_injections` is created by migration v76 on the always-base-resident `firehose` handle, so
// "no handle" / "no such table" / "the SELECT threw" are FAULTS. They used to answer 200
// `{rows:[], next_cursor:null}` — indistinguishable from a genuinely empty ledger — which is how the
// Memda judge read zero injections. The readable-empty 200 case is the
// test above; these are the three unavailability reasons, and the 503 shape is closed.

/** A handle that cannot answer anything: the sqlite_master probe itself throws, which is `read_failed`. */
function brokenHandle(name) {
  return { name, prepare() { throw new Error('SQLITE_IOERR: disk image is malformed'); } };
}

/** A handle that answers the probe but throws on the SELECT — the `read_failed` fault. */
function readFailingHandle(name) {
  return {
    name,
    prepare(sql) {
      if (String(sql).includes('sqlite_master')) return { get: () => ({ 1: 1 }) };
      return { all() { throw new Error('SQLITE_BUSY: database is locked'); }, get() { throw new Error('SQLITE_BUSY: database is locked'); } };
    },
  };
}

test('no handle at all is 503 ledger_unavailable / no_handle on BOTH routes, never an empty page', async () => {
  api.configure({ getDb: () => null });
  assert.deepEqual(await callList(''), { status: 503, body: { error: 'ledger_unavailable', reason: 'no_handle', db_file: '' } });

  const turn = await callTurn('rcpt-1');
  assert.equal(turn.status, 503, 'the turn route must not answer 404 for an unreadable ledger');
  assert.deepEqual(turn.body, { error: 'ledger_unavailable', reason: 'no_handle', db_file: '' });
});

test('an unreadable handle is 503 / read_failed with the file BASENAME only', async () => {
  api.configure({ getDb: () => brokenHandle('/some/where/ledger-a.db') });
  const page = await callList('');
  assert.equal(page.status, 503);
  assert.deepEqual(page.body, { error: 'ledger_unavailable', reason: 'read_failed', db_file: 'ledger-a.db' });
  assert.ok(!page.body.db_file.includes('/'), 'db_file is a basename, never a directory');

  const turn = await callTurn('rcpt-1');
  assert.equal(turn.status, 503);
  assert.deepEqual(turn.body, { error: 'ledger_unavailable', reason: 'read_failed', db_file: 'ledger-a.db' });
});

test('a query that throws is 503 / read_failed, never an empty page and never SQL text', async () => {
  api.configure({ getDb: () => readFailingHandle('/some/where/ledger-a.db') });
  const page = await callList('since_ms=0&limit=200');
  assert.deepEqual(page, { status: 503, body: { error: 'ledger_unavailable', reason: 'read_failed', db_file: 'ledger-a.db' } });
  assert.ok(!JSON.stringify(page.body).includes('SELECT'), 'no SQL text leaves the route');

  const turn = await callTurn('rcpt-1');
  assert.equal(turn.status, 503);
  assert.equal(turn.body.reason, 'read_failed');
});

test('a READABLE ledger that names no such row is still 404, and an empty readable table is still 200', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      api.configure({ getDb: () => db });
      assert.deepEqual(await callList(''), { status: 200, body: { rows: [], next_cursor: null } });

      const turn = await callTurn('rcpt-missing');
      assert.equal(turn.status, 404);
      assert.deepEqual(turn.body, { error: 'injection_not_found' });
    } finally {
      db.close();
    }
  });
});

// ── — the turn join ────────────────────────────────────────────────────────────────────────
test('the turn route returns P1 / the LAST assistant text / P2', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'user', promptId: 'A', message: { role: 'user', content: 'P1' } },
      { type: 'user', promptId: 'A', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R1' }] } },
      { type: 'user', promptId: 'A', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'y' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R2' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R3' }] } },
      { type: 'user', promptId: 'B', message: { role: 'user', content: 'P2' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'AFTER' }] } },
    ]);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt', session_id: 'sess-1', prompt_id: 'A' });
      api.configure({
        getDb: () => db,
        getSession: (id) => (id === 'sess-1' ? { jsonlPath: transcriptPath } : null),
        resolveClaudeJsonlPath: (session) => (session ? session.jsonlPath : ''),
      });
      const { status, body } = await callTurn('rcpt');
      assert.equal(status, 200);
      assert.equal(body.prompt_text, 'P1');
      assert.equal(body.reply_text, 'R3', 'the LAST assistant entry before the boundary');
      assert.equal(body.next_prompt_text, 'P2');
      // the route forwards the reader's context_tail (always a string on the wire).
      assert.equal(typeof body.context_tail, 'string');
      assert.deepEqual(body.truncated, { prompt: false, reply: false, next_prompt: false });
      assert.equal(body.receipt_id, 'rcpt');
      assert.equal(body.session_id, 'sess-1');
      assert.equal(body.prompt_id, 'A');
    } finally {
      db.close();
    }
  });
});

test('malformed lines are skipped, and the last turn has next_prompt_text = ""', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeTranscript(transcriptPath, [
      '{ not json',
      { type: 'user', promptId: 'Z', message: { role: 'user', content: 'P0' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ZZ' }] } },
      { type: 'user', promptId: 'A', message: { role: 'user', content: 'P1' } },
      '["not","an","object"]',
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R1' }] } },
    ]);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt', session_id: 'sess-1', prompt_id: 'A' });
      api.configure({
        getDb: () => db,
        getSession: () => ({ jsonlPath: transcriptPath }),
        resolveClaudeJsonlPath: (s) => s.jsonlPath,
      });
      const { status, body } = await callTurn('rcpt');
      assert.equal(status, 200);
      assert.equal(body.prompt_text, 'P1');
      assert.equal(body.reply_text, 'R1');
      assert.equal(body.next_prompt_text, '');
    } finally {
      db.close();
    }
  });
});

// ── — error codes and truncation ───────────────────────────────────────────────────────────
test('404 injection_not_found for an unknown receipt', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      api.configure({ getDb: () => db });
      assert.deepEqual(await callTurn('nope'), { status: 404, body: { error: 'injection_not_found' } });
    } finally {
      db.close();
    }
  });
});

test('409 unjoinable for an empty prompt_id and for a client with no turn reader', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'no-prompt', prompt_id: '' });
      // `codex` gained a reader, so the "no reader" case is now an UNKNOWN client.
      insertRow(db, { receipt_id: 'cursor', prompt_id: 'A', client: 'cursor' });
      api.configure({ getDb: () => db });
      assert.deepEqual(await callTurn('no-prompt'), { status: 409, body: { error: 'unjoinable' } });
      assert.deepEqual(await callTurn('cursor'), { status: 409, body: { error: 'unjoinable' } });
    } finally {
      db.close();
    }
  });
});

test('404 transcript_unavailable when the session has no transcript', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt', session_id: 'gone', prompt_id: 'A' });
      api.configure({ getDb: () => db, getSession: () => null, resolveClaudeJsonlPath: () => '' });
      assert.deepEqual(await callTurn('rcpt'), { status: 404, body: { error: 'transcript_unavailable' } });
    } finally {
      db.close();
    }
  });
});

test('404 turn_not_found when no user entry carries that promptId', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'user', promptId: 'OTHER', message: { role: 'user', content: 'P0' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R0' }] } },
    ]);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt', session_id: 'sess-1', prompt_id: 'A' });
      api.configure({
        getDb: () => db,
        getSession: () => ({ jsonlPath: transcriptPath }),
        resolveClaudeJsonlPath: (s) => s.jsonlPath,
      });
      assert.deepEqual(await callTurn('rcpt'), { status: 404, body: { error: 'turn_not_found' } });
    } finally {
      db.close();
    }
  });
});

test('an over-bound text is CUT and flagged truncated', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'user', promptId: 'A', message: { role: 'user', content: 'P'.repeat(4500) } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R'.repeat(7000) }] } },
      { type: 'user', promptId: 'B', message: { role: 'user', content: 'N'.repeat(5000) } },
    ]);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt', session_id: 'sess-1', prompt_id: 'A' });
      api.configure({
        getDb: () => db,
        getSession: () => ({ jsonlPath: transcriptPath }),
        resolveClaudeJsonlPath: (s) => s.jsonlPath,
      });
      const { status, body } = await callTurn('rcpt');
      assert.equal(status, 200);
      assert.equal(body.prompt_text.length, 4000);
      assert.equal(body.reply_text.length, 6000);
      assert.equal(body.next_prompt_text.length, 4000);
      assert.deepEqual(body.truncated, { prompt: true, reply: true, next_prompt: true });
    } finally {
      db.close();
    }
  });
});

// ── — auth rules ───────────────────────────────────────────────────────────────────────────
test('both routes are read scope, no step-up, and NOT peerControl', () => {
  for (const request of [
    getHttpAuthRule('GET', '/api/agent-memory/injections'),
    getHttpAuthRule('GET', '/api/agent-memory/injections/receipt-123/turn'),
  ]) {
    assert.ok(request, 'the route must have an auth rule row');
    assert.equal(request.scope, 'read');
    assert.equal(request.mutation, false);
    assert.equal(request.stepUp, 'never');
    assert.equal(!!request.peerControl, false, 'these hand out prompt/reply text — no peer bearer');
  }
});

test('only a loopback read principal passes; a peer bearer or remote read token is refused', () => {
  // The pool/machine bearer the hub presents: peer-control + sync, never a plain read scope.
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['peer-control', 'sync']), stepUpFresh: false };
  // A remote device token holding plain `read`: the turn route hands out prompt/reply text, so the
  // rows are loopbackOnly and this caller is refused too.
  const remoteRead = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: true };
  const loopbackRead = { authenticated: true, isLoopback: true, scopes: new Set(['read']), stepUpFresh: true };
  for (const pathname of ['/api/agent-memory/injections', '/api/agent-memory/injections/receipt-123/turn']) {
    const rule = getHttpAuthRule('GET', pathname);
    assert.equal(rule.loopbackOnly, true, `GET ${pathname} is loopbackOnly`);
    for (const caller of [peer, remoteRead]) {
      const denied = authorize(caller, rule, { enforceStepUp: true });
      assert.equal(denied.ok, false, `GET ${pathname}`);
      assert.equal(denied.code, 'loopback_only', `GET ${pathname}`);
    }
    assert.equal(authorize(loopbackRead, rule, { enforceStepUp: true }).ok, true, `GET ${pathname} for the loopback read principal`);
  }
  // The regex row is anchored: a deeper or neighbouring path is answered by some OTHER row, never by
  // the turn row that hands out prompt/reply text.
  const turnRow = getHttpAuthRule('GET', '/api/agent-memory/injections/receipt-123/turn');
  assert.equal(turnRow.exact, false, 'the turn row is the regex row');
  assert.notEqual(
    getHttpAuthRule('GET', '/api/agent-memory/injections/receipt-123/turn/extra'),
    turnRow,
    'an anchored row must not answer a deeper path',
  );
});

// ── — the reader LOCATES the turn, then folds: a turn past the read cap ─────────────────────
// The reader used to stream from byte 0 and stop once more than MAX_TRANSCRIPT_BYTES (64 MiB) had
// been read; a judged turn sitting tens of MiB into a long-lived session's transcript was then
// answered `turn_not_found` although its entry exists.
// It now searches BACKWARD from EOF for the entry's `"promptId":"<id>"` needle and folds from that
// entry's line start, with the same read cap measured from there. These tests drive `readInjectionTurn`
// directly with small injected caps; the production constants stay the module defaults.
// Small injected caps, named once so no numeric literal is repeated. Every fixture is built
// LARGER than FOLD_CAP_BYTES so the reader must take the backward-search path.
const FOLD_CAP_BYTES = 2 * 1024;
const FOLD_CHUNK_BYTES = 64;
const FOLD_FILLER_CHARS = 1200;
const FOLD_MID_ASSIST_CHARS = 300;
// The length of the exact byte needle the reader searches for (`"promptId":"A"`, no JSON parse).
const FOLD_NEEDLE_LEN = Buffer.byteLength('"promptId":"A"', 'utf8');
const FOLD_SEARCH_OPTS = Object.freeze({ maxBytes: FOLD_CAP_BYTES, searchChunkBytes: FOLD_CHUNK_BYTES });

/** A user prompt entry (the shape the fold matches in its `search` phase). */
function wpUser(promptId, text) {
  return { type: 'user', promptId, message: { role: 'user', content: text } };
}
/** An assistant entry carrying one text block. */
function wpAssistant(text) {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } };
}
/** A tool_result entry naming the same turn key (the fold must skip it, never read it as the prompt). */
function wpToolResult(promptId) {
  return { type: 'user', promptId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'x' }] } };
}

test('the exported search constants are the documented production defaults', () => {
  assert.equal(Number.isInteger(SEARCH_CHUNK_BYTES) && SEARCH_CHUNK_BYTES > 0, true, 'SEARCH_CHUNK_BYTES is a positive constant');
  assert.ok(SEARCH_CHUNK_BYTES <= MAX_SEARCH_BYTES, 'one window is never larger than the whole search budget');
  assert.ok(MAX_SEARCH_BYTES >= MAX_TRANSCRIPT_BYTES, 'the search budget never truncates a transcript the fast path would read whole');
  assert.ok(MAX_SEARCH_BYTES >= MAX_LINE_CHARS, 'the search budget covers at least one bounded line window');
});

test('a turn sitting past the read cap is located backward and folded', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'long-session.jsonl');
    // Earlier turns fill well past FOLD_CAP_BYTES; the judged turn is the LAST one. Reading from byte
    // 0 under that cap never reaches it — the backward search does.
    writeTranscript(transcriptPath, [
      wpUser('F', 'F'.repeat(FOLD_FILLER_CHARS)),
      wpAssistant('A'.repeat(FOLD_FILLER_CHARS)),
      wpUser('A', 'P1'),
      wpAssistant('R1'),
      wpUser('B', 'P2'),
    ]);
    const result = await readInjectionTurn({ transcriptPath, promptId: 'A', ...FOLD_SEARCH_OPTS });
    assert.equal(result.ok, true, `a turn past the read cap must be found, got ${JSON.stringify(result)}`);
    assert.equal(result.prompt_text, 'P1');
    assert.equal(result.reply_text, 'R1');
    assert.equal(result.next_prompt_text, 'P2');
  });
});

test('the PROMPT entry wins over later tool_result entries across several search windows', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'tool-results.jsonl');
    // Filler turns push the file past FOLD_CAP_BYTES (so the search path runs) while the judged turn
    // itself stays inside one fold cap; the turn still spans many FOLD_CHUNK_BYTES search windows, and
    // its tool_result entries carry the SAME promptId — picking the latest occurrence would read a
    // tool_result's line, not the prompt's.
    const mid = 'z'.repeat(FOLD_MID_ASSIST_CHARS);
    writeTranscript(transcriptPath, [
      wpUser('F', 'F'.repeat(FOLD_FILLER_CHARS)),
      wpAssistant('F'.repeat(FOLD_FILLER_CHARS)),
      wpUser('A', 'P1'),
      wpAssistant(mid),
      wpToolResult('A'),
      wpAssistant(mid),
      wpToolResult('A'),
      wpAssistant('R1'),
      wpUser('B', 'P2'),
    ]);
    const result = await readInjectionTurn({ transcriptPath, promptId: 'A', ...FOLD_SEARCH_OPTS });
    assert.equal(result.ok, true, `got ${JSON.stringify(result)}`);
    assert.equal(result.prompt_text, 'P1', 'the PROMPT entry text, never a tool_result');
    assert.equal(result.reply_text, 'R1');
    assert.equal(result.next_prompt_text, 'P2');
  });
});

test('a needle split across a search-window boundary is still found', async () => {
  await withTempDir(async (dir) => {
    const filler = JSON.stringify(wpUser('F', 'F'.repeat(FOLD_FILLER_CHARS * 2)));
    const head = [
      JSON.stringify(wpUser('A', 'P1')),
      JSON.stringify(wpAssistant('R1')),
      JSON.stringify(wpUser('B', 'P2')),
    ];
    // Windows are read BACKWARD from EOF, so their boundaries sit at `size - k*FOLD_CHUNK_BYTES`.
    // Growing the trailing line by one byte per iteration walks the needle through every offset
    // relative to those boundaries, so every straddling offset is exercised.
    for (let pad = 0; pad < FOLD_CHUNK_BYTES; pad += 1) {
      const transcriptPath = path.join(dir, `straddle-${pad}.jsonl`);
      fs.writeFileSync(transcriptPath, [filler, ...head, JSON.stringify(wpAssistant('y'.repeat(pad)))].join('\n') + '\n', 'utf8');
      const result = await readInjectionTurn({ transcriptPath, promptId: 'A', ...FOLD_SEARCH_OPTS });
      assert.equal(result.ok, true, `pad=${pad}: the needle was not found: ${JSON.stringify(result)}`);
      assert.equal(result.prompt_text, 'P1', `pad=${pad}`);
    }
  });
});

test('an absent needle is turn_not_found; one beyond the search budget is turn_beyond_scan', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'absent.jsonl');
    writeTranscript(transcriptPath, [
      wpUser('X', 'X'.repeat(FOLD_FILLER_CHARS * 4)),
      wpAssistant('R0'),
    ]);
    // The whole file fits inside the budget: nothing is left unread, so the miss is honest `turn_not_found`.
    const fullySearched = await readInjectionTurn({
      transcriptPath, promptId: 'A', searchChunkBytes: FOLD_CHUNK_BYTES, maxBytes: FOLD_CAP_BYTES, maxSearchBytes: MAX_SEARCH_BYTES,
    });
    assert.deepEqual(fullySearched, { ok: false, reason: 'turn_not_found' });
    // A budget smaller than the file stops the scan with bytes still unread: a DISTINCT reason, never
    // `turn_not_found` (which would claim the turn is absent).
    const beyond = await readInjectionTurn({
      transcriptPath, promptId: 'A', searchChunkBytes: FOLD_CHUNK_BYTES, maxBytes: FOLD_CAP_BYTES, maxSearchBytes: FOLD_CHUNK_BYTES,
    });
    assert.deepEqual(beyond, { ok: false, reason: 'turn_beyond_scan' });
  });
});

test('the small-file fast path and the backward-search path agree exactly', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'both-paths.jsonl');
    writeTranscript(transcriptPath, [
      wpUser('F', 'F'.repeat(FOLD_FILLER_CHARS)),
      wpAssistant('F'.repeat(FOLD_FILLER_CHARS)),
      wpUser('A', 'P1'),
      wpAssistant('R1'),
      wpUser('B', 'P2'),
    ]);
    // Default cap: the file fits, so the reader folds from byte 0 (today's path). The injected small
    // cap forces the backward search on the SAME file: both must produce the identical result object.
    const fast = await readInjectionTurn({ transcriptPath, promptId: 'A' });
    const searched = await readInjectionTurn({ transcriptPath, promptId: 'A', ...FOLD_SEARCH_OPTS });
    assert.deepEqual(searched, fast, 'both read paths must return the same result');
    assert.equal(fast.prompt_text, 'P1');
    assert.equal(fast.reply_text, 'R1');
    assert.equal(fast.next_prompt_text, 'P2');
  });
});

test('no read buffer larger than a search window plus overlap is held', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'memory-bound.jsonl');
    // The needle sits in the FIRST line (so the bounded line-start read is tiny) while the file is
    // large from the lines AFTER it, so the backward search still walks many windows.
    writeTranscript(transcriptPath, [
      wpUser('A', 'P1'),
      wpAssistant('R'.repeat(FOLD_FILLER_CHARS * 8)),
      wpUser('B', 'P2'),
    ]);
    const source = require('../lib/transcript-source');
    let maxRange = 0;
    let maxChunk = 0;
    const result = await readInjectionTurn({
      transcriptPath, promptId: 'A', ...FOLD_SEARCH_OPTS,
      readRange: async (p, start, end, opts) => {
        const buf = await source.readTranscriptRange(p, start, end, opts);
        maxRange = Math.max(maxRange, buf.length);
        return buf;
      },
      openStream: (p, opts) => {
        const stream = source.createTranscriptReadStream(p, opts);
        stream.on('data', (chunk) => { maxChunk = Math.max(maxChunk, chunk.length); });
        return stream;
      },
    });
    assert.equal(result.ok, true, `got ${JSON.stringify(result)}`);
    // One window plus the boundary overlap, and (separately) the fold's own stream chunk, which the
    // reader clamps to the read cap.
    const rangeBound = FOLD_CHUNK_BYTES + (FOLD_NEEDLE_LEN - 1);
    assert.ok(maxRange <= rangeBound, `a range read held ${maxRange} bytes (> ${rangeBound})`);
    assert.ok(maxChunk <= FOLD_CAP_BYTES, `a stream chunk held ${maxChunk} bytes (> the read cap ${FOLD_CAP_BYTES})`);
  });
});

test('the turn route passes the reader reason through as the 404 error, turn_beyond_scan included', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'reason.jsonl');
    writeTranscript(transcriptPath, [wpUser('A', 'P1')]);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-reason', session_id: 'sess-reason', prompt_id: 'A' });
      // lib/api/agent-memory-injections.js:489 answers `{ error: turn.reason }`; the new distinct
      // reason must reach the judge UNCHANGED (no route change was needed for it).
      for (const reason of ['turn_beyond_scan', 'turn_not_found']) {
        api.configure({
          getDb: () => db,
          getSession: () => ({ jsonlPath: transcriptPath }),
          resolveClaudeJsonlPath: (s) => s.jsonlPath,
          readTurn: async () => ({ ok: false, reason }),
        });
        const { status, body } = await callTurn('rcpt-reason');
        assert.equal(status, 404, `reason ${reason} must answer 404`);
        assert.deepEqual(body, { error: reason }, "the reader's reason must reach the caller unchanged");
      }
    } finally {
      db.close();
    }
  });
});

// ── — Codex turns are joined too ─────────────────────────────────────────
// Several reader-side gates kept Codex receipts out of the join; this file's own gate was the turn
// route's `row.client !== 'claude' -> 409 unjoinable`, now `TURN_READERS[row.client]` — the row's
// CLIENT chooses the reader (never the transcript path). A Codex ledger row's `prompt_id` is Codex's
// `turn_id`, and the rollout carries it on `turn_context`, `task_started`, the turn's `response_item`
// messages and `task_complete`. The synthetic rollouts below are invented text only, with the record
// shapes of the existing synthetic fixtures (tests/fixtures/codex-rollout-records, ...tool-calls.jsonl).
const CODEX_FIXTURES = path.join(__dirname, '..', 'tests', 'fixtures', 'codex-memory-turn');
const CODEX_BASIC = path.join(CODEX_FIXTURES, 'rollout-basic.jsonl');
const CODEX_TASK_COMPLETE_ONLY = path.join(CODEX_FIXTURES, 'rollout-task-complete-only.jsonl');
// The three invented turn ids of rollout-basic.jsonl (turn 1 notice-inside, turn 2 notice-before, turn 3
// the last turn) and the one of rollout-task-complete-only.jsonl.
const CX_TURN_1 = 'c2222222-2222-4222-8222-222222222222';
const CX_TURN_2 = 'c3333333-3333-4333-8333-333333333333';
const CX_TURN_3 = 'c4444444-4444-4444-8444-444444444444';
const CX_TURN_SOLO = 'd2222222-2222-4222-8222-222222222222';
// The same small-cap seam the tests use, so the 64 MiB production cap is never written to disk.
const CX_CAP_BYTES = 2 * 1024;
const CX_CHUNK_BYTES = 64;
const CX_SEARCH_OPTS = Object.freeze({ maxBytes: CX_CAP_BYTES, searchChunkBytes: CX_CHUNK_BYTES });

test('the Codex reader returns each turn\'s prompt, reply and next prompt from the rollout', async () => {
  const expected = [
    [CX_TURN_1, 'first synthetic prompt', 'first synthetic reply', 'second synthetic prompt'],
    [CX_TURN_2, 'second synthetic prompt', 'second synthetic reply', 'third synthetic prompt'],
    // The last turn has no next prompt, and its reply comes only from `task_complete`.
    [CX_TURN_3, 'third synthetic prompt', 'third synthetic reply from task_complete', ''],
  ];
  for (const [turnId, prompt, reply, next] of expected) {
    const result = await readCodexInjectionTurn({ transcriptPath: CODEX_BASIC, turnId });
    assert.equal(result.ok, true, `${turnId}: ${JSON.stringify(result)}`);
    assert.equal(result.prompt_text, prompt, turnId);
    assert.equal(result.reply_text, reply, turnId);
    assert.equal(result.next_prompt_text, next, turnId);
    assert.deepEqual(result.truncated, { prompt: false, reply: false, next_prompt: false }, turnId);
  }
});

test('the environment context and the developer memory notice are never the prompt', async () => {
  // Turn 2's rollout carries an `<environment_context>` user record and, just before its first turn-id
  // record, the `<memda-memory …>` developer notice; turn 1 carries the notice INSIDE its records.
  const turn2 = await readCodexInjectionTurn({ transcriptPath: CODEX_BASIC, turnId: CX_TURN_2 });
  assert.equal(turn2.ok, true);
  assert.equal(turn2.prompt_text, 'second synthetic prompt');
  assert.ok(!turn2.prompt_text.includes('environment_context'), 'the environment context is not the prompt');
  const turn1 = await readCodexInjectionTurn({ transcriptPath: CODEX_BASIC, turnId: CX_TURN_1 });
  assert.equal(turn1.prompt_text, 'first synthetic prompt');
  assert.ok(!JSON.stringify(turn1).includes('memda-memory'), 'the developer notice is never returned');
});

test('a turn with no final_answer takes its reply from task_complete.last_agent_message', async () => {
  const result = await readCodexInjectionTurn({ transcriptPath: CODEX_TASK_COMPLETE_ONLY, turnId: CX_TURN_SOLO });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.prompt_text, 'synthetic prompt with no final answer');
  assert.equal(result.reply_text, 'synthetic reply carried only by task_complete');
  assert.equal(result.next_prompt_text, '');
});

test('an absent turn id is turn_not_found; a needle past the search budget is turn_beyond_scan', async () => {
  // A rollout the reader can read whole, naming no such turn.
  assert.deepEqual(
    await readCodexInjectionTurn({ transcriptPath: CODEX_BASIC, turnId: 'c9999999-9999-4999-8999-999999999999' }),
    { ok: false, reason: 'turn_not_found' });
  // A rollout LARGER than the read cap: the turn is located by the backward search, then folded.
  const located = await readCodexInjectionTurn({
    transcriptPath: CODEX_BASIC, turnId: CX_TURN_2, ...CX_SEARCH_OPTS, maxSearchBytes: MAX_SEARCH_BYTES,
  });
  assert.equal(located.ok, true, `a turn past the read cap must be found, got ${JSON.stringify(located)}`);
  assert.equal(located.prompt_text, 'second synthetic prompt');
  assert.equal(located.reply_text, 'second synthetic reply');
  // A search budget smaller than the file stops the scan with bytes still unread: a DISTINCT reason,
  // never `turn_not_found` (which would claim the turn is absent).
  const beyond = await readCodexInjectionTurn({
    transcriptPath: CODEX_BASIC, turnId: CX_TURN_2, ...CX_SEARCH_OPTS, maxSearchBytes: CX_CHUNK_BYTES,
  });
  assert.deepEqual(beyond, { ok: false, reason: 'turn_beyond_scan' });
  // An absent turn id in the SAME oversized file: the whole file is searched, so the miss is honest.
  const absentBeyondCap = await readCodexInjectionTurn({
    transcriptPath: CODEX_BASIC, turnId: 'c9999999-9999-4999-8999-999999999999', ...CX_SEARCH_OPTS, maxSearchBytes: MAX_SEARCH_BYTES,
  });
  assert.deepEqual(absentBeyondCap, { ok: false, reason: 'turn_not_found' });
});

test('an unreadable rollout is transcript_unavailable, never a throw', async () => {
  const result = await readCodexInjectionTurn({ transcriptPath: path.join(CODEX_FIXTURES, 'no-such-rollout.jsonl'), turnId: CX_TURN_1 });
  assert.deepEqual(result, { ok: false, reason: 'transcript_unavailable' });
});

test('the reader is chosen by the row\'s client, and an unknown client stays 409', async () => {
  await withTempDir(async (dir) => {
    // the CLIENT chooses the reader — never the transcript path. The Codex fixture is copied
    // to an arbitrary path (NOT under `.codex/sessions/`), so a path-marker rule could not pass this
    // test: the row's `client: 'codex'` is the only thing that selects readCodexInjectionTurn.
    const transcriptPath = path.join(dir, 'codex-rollout-anywhere.jsonl');
    fs.copyFileSync(CODEX_BASIC, transcriptPath);
    // A Claude row's transcript, in the same directory, read by the Claude reader.
    const claudePath = path.join(dir, 'claude-session.jsonl');
    writeTranscript(claudePath, [
      { type: 'user', promptId: 'A', message: { role: 'user', content: 'claude prompt' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'claude reply' }] } },
    ]);
    // The registry is the single source of truth: the readable set is exactly its keys.
    assert.deepEqual([...READABLE_CLIENTS], ['claude', 'codex']);
    assert.deepEqual(Object.keys(TURN_READERS), ['claude', 'codex']);

    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-codex', session_id: 'sess-codex', prompt_id: CX_TURN_2, client: 'codex' });
      insertRow(db, { receipt_id: 'rcpt-claude', session_id: 'sess-claude', prompt_id: 'A', client: 'claude' });
      insertRow(db, { receipt_id: 'rcpt-unknown', session_id: 'sess-codex', prompt_id: CX_TURN_2, client: 'cursor' });
      api.configure({
        getDb: () => db,
        getSession: (id) => (id === 'sess-codex' ? { jsonlPath: transcriptPath }
          : (id === 'sess-claude' ? { jsonlPath: claudePath } : null)),
        resolveClaudeJsonlPath: (s) => (s ? s.jsonlPath : ''),
      });
      const codex = await callTurn('rcpt-codex');
      assert.equal(codex.status, 200, JSON.stringify(codex.body));
      assert.equal(codex.body.prompt_text, 'second synthetic prompt');
      assert.equal(codex.body.reply_text, 'second synthetic reply');
      assert.equal(codex.body.next_prompt_text, 'third synthetic prompt');
      assert.equal(codex.body.prompt_id, CX_TURN_2);
      assert.deepEqual(codex.body.truncated, { prompt: false, reply: false, next_prompt: false });
      // A Claude row still reads through the Claude reader (its own transcript shape).
      const claude = await callTurn('rcpt-claude');
      assert.equal(claude.status, 200, JSON.stringify(claude.body));
      assert.equal(claude.body.prompt_text, 'claude prompt');
      assert.equal(claude.body.reply_text, 'claude reply');
      // The client with no reader is still refused — only the reader choice changed.
      assert.deepEqual(await callTurn('rcpt-unknown'), { status: 409, body: { error: 'unjoinable' } });
    } finally {
      db.close();
    }
  });
});

// ── — the in-context credit on the turn route ───────────────────────────────────────────
// (second block):
// the turn route answers `in_context_ids` — the note ids this session was ALREADY handed in its
// current, uncompacted context — computed from recorded facts only (the ledger and the session's
// newest compaction before the turn), never a model guess. The window is [c, t): c is the newest
// `context_compacted`/`compact_boundary` runtime event STRICTLY before the turn (0 when none) and t is
// the ledger row's own at_ms. Most recent first, deduped, capped at 10. A read failure answers
// `in_context_ids: []` plus a closed `in_context_error` — never a 5xx, never a failed turn.
// The set is computed INSIDE the turn's own off-thread ledger read (lib/memory-injections-read-op.js)
// from the SAME fixture database the rows live in: the op seeks the session's newest compaction in
// `ctm_runtime_events` and then the delivered inject ids of `[c, t)`. These tests therefore seed that
// table (or leave it ABSENT —) rather than injecting a reader: the production path is under test.
/** The real `ctm_runtime_events` shape (lib/domain-schema-init.js), minus the index the seek tolerates. */
function openRuntimeEvents(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_runtime_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ctm_session_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`);
}

function insertRuntimeEvent(db, sessionId, eventType, atMs) {
  db.prepare('INSERT INTO ctm_runtime_events (ctm_session_id, event_type, created_at_ms) VALUES (?, ?, ?)')
    .run(sessionId, eventType, atMs);
}

/**
 * One turn-route request against a fixture transcript + ledger. `runtimeEvents` names the compaction
 * history: an ARRAY creates the `ctm_runtime_events` table and inserts `[sessionId, eventType, atMs]`
 * tuples (an empty array is the table present but never compacted); OMITTED/`null` leaves the table
 * ABSENT, which is the unreadable-runtime-events fault exercised below.
 */
async function turnWithContext(dir, db, rows, runtimeEvents, turnReceipt) {
  const transcriptPath = path.join(dir, 'session.jsonl');
  writeTranscript(transcriptPath, [
    { type: 'user', promptId: 'A', message: { role: 'user', content: 'P1' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R1' }] } },
  ]);
  for (const row of rows) insertRow(db, row);
  if (Array.isArray(runtimeEvents)) {
    openRuntimeEvents(db);
    for (const [sessionId, eventType, atMs] of runtimeEvents) insertRuntimeEvent(db, sessionId, eventType, atMs);
  }
  api.configure({
    getDb: () => db,
    getSession: (id) => (id === 'sess-1' ? { jsonlPath: transcriptPath } : null),
    resolveClaudeJsonlPath: (s) => (s ? s.jsonlPath : ''),
  });
  return callTurn(turnReceipt || 'rturn');
}

test('in_context_ids = only the ids delivered AFTER the newest compaction before the turn', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      // t1 < c < t2 < t. The turn row is at t = 5000; the newest compaction before t is c = 2000.
      const { status, body } = await turnWithContext(dir, db, [
        { receipt_id: 'rt1', session_id: 'sess-1', prompt_id: 'A', at_ms: 1000, note_ids: ['n-t1'] },
        { receipt_id: 'rt2', session_id: 'sess-1', prompt_id: 'A', at_ms: 3000, note_ids: ['n-t2'] },
        { receipt_id: 'rturn', session_id: 'sess-1', prompt_id: 'A', at_ms: 5000, note_ids: ['n-turn'] },
      ], [['sess-1', 'context_compacted', 2000]]);
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(body.in_context_ids, ['n-t2'], 'only rows in [compaction, turn): n-t1 is before the compaction, the turn row itself is at t');
      assert.equal(body.in_context_error, null, 'a successful read carries no closed code');
    } finally {
      db.close();
    }
  });
});

test('with no compaction, every delivery before t is included, newest first, capped at 10', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      const rows = [];
      for (let i = 0; i < 12; i += 1) {
        rows.push({ receipt_id: `r${i}`, session_id: 'sess-1', prompt_id: 'A', at_ms: 100 + i * 100, note_ids: [`n-${i}`] });
      }
      // Excluded: a delivery AT t and one AFTER t, a shadow-arm row, a non-delivered row, and another
      // session's delivered row — none of them is in this session's uncompacted context.
      rows.push({ receipt_id: 'rturn', session_id: 'sess-1', prompt_id: 'A', at_ms: 5000, note_ids: ['n-turn'] });
      rows.push({ receipt_id: 'r-at-t', session_id: 'sess-1', prompt_id: 'A', at_ms: 5000, note_ids: ['n-at-t'] });
      rows.push({ receipt_id: 'r-after', session_id: 'sess-1', prompt_id: 'A', at_ms: 6000, note_ids: ['n-after'] });
      rows.push({ receipt_id: 'r-shadow', session_id: 'sess-1', prompt_id: 'A', arm: 'shadow', at_ms: 900, note_ids: ['n-shadow'] });
      rows.push({ receipt_id: 'r-selected', session_id: 'sess-1', prompt_id: 'A', outcome: 'selected', at_ms: 900, note_ids: ['n-selected'] });
      rows.push({ receipt_id: 'r-other', session_id: 'sess-2', prompt_id: 'A', at_ms: 900, note_ids: ['n-other'] });

      // The table exists but this session was never compacted -> c = 0 -> the whole [0, t) window.
      const { status, body } = await turnWithContext(dir, db, rows, []);
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(body.in_context_ids, ['n-11', 'n-10', 'n-9', 'n-8', 'n-7', 'n-6', 'n-5', 'n-4', 'n-3', 'n-2'],
        'no compaction -> every delivery before t, newest first, capped at 10');
      assert.equal(body.in_context_error, null);
    } finally {
      db.close();
    }
  });
});

test('an unreadable runtime-events read answers plus a closed in_context_error, status 200', async () => {
  await withTempDir(async (dir) => {
    // NO ctm_runtime_events table on this handle: the op's compaction seek throws (no such table), which
    // is the fault the turn reports as a closed code — the turn itself still serves.
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      const { status, body } = await turnWithContext(dir, db, [
        { receipt_id: 'rt2', session_id: 'sess-1', prompt_id: 'A', at_ms: 3000, note_ids: ['n-t2'] },
        { receipt_id: 'rturn', session_id: 'sess-1', prompt_id: 'A', at_ms: 5000, note_ids: ['n-turn'] },
      ], null);
      assert.equal(status, 200, 'a failed in-context read never fails the turn');
      assert.deepEqual(body.in_context_ids, []);
      assert.equal(body.in_context_error, 'runtime_events_unavailable', 'one closed code, never the SQL or the message');
    } finally {
      db.close();
    }
  });
});
