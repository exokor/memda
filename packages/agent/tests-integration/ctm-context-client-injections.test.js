'use strict';

// The Memda side of
// the injection ledger — `listInjections` / `getInjectionTurn` in
// memory/ctm-context-client/parts/01-get-conversation.js.
//
// Both functions hit CTM's two read paths on a REAL HTTP server bound to an ephemeral loopback
// port (never 3456/3457, never a stubbed `global.fetch`), and CTM's structured 404/409 bodies come back
// as `{ error: <code> }` VALUES — a refusal is never thrown at the judge.
//
// The same file also
// pins the JUDGE's read of this ledger end to end — rows present with an empty page must FAIL, page 2
// must resume from the page-1 cursor, and CTM's `503 ledger_unavailable` must make `runMemoryJudge`
// reject with a bounded message that names the cause (reason + ledger basename). In production the
// judge could read the ledger yet judged 0 injections; its own
// rule forbids reading "could not read the ledger" as "nothing to judge".
//
// The judge cases serve the two routes' DOCUMENTED wire shape from a local handler over a real sqlite
// ledger (`injectionsResponder`) — deliberately NOT by importing
// `packages/ctm/lib/api/agent-memory-injections.js`: a cross-package path literal is a
// layout-literal violation and a cross-package edge inflates CTM's test-reach hubs. CTM's own route is
// pinned inside CTM, in packages/ctm/tests-integration/agent-memory-injections-routes.test.js.
//
// NOTE ON THE IMPORT PATH. The two functions are exported by the part file, which is the module the
// aggregate ctm-context-client.js assembles (`init/01.js` re-lists every part export by hand). The
// aggregate wiring for these two names is a 2-line follow-up recorded in this worker's report; the part
// is required here so the transport itself is what is under test.
//
// Hygiene: the base URL travels in the per-call `options.env`, so this file never mutates
// `process.env`; the server is closed in `after()`; the client's shared failure cooldown
// (`S.apiFailureUntil`) is cleared in `beforeEach()` so one test cannot silence the next.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const client = require('../memory/ctm-context-client/parts/01-get-conversation');
const judge = require('../memory/memory-judge');
const S = require('../memory/ctm-context-client/state');

let server = null;
let baseUrl = '';
let requests = [];
let responder = null;
let clientEnv = null;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: raw ? JSON.parse(raw) : undefined,
      });
      const plan = typeof responder === 'function' ? responder(req) : responder;
      const payload = JSON.stringify((plan && plan.body) || {});
      // `Connection: close`: no keep-alive socket outlives a response. The judge cases seed a ledger
      // between requests; on a loaded host that pause reached the server's 5 s keepAliveTimeout and
      // the next fetch landed on a socket the server was closing (ECONNRESET -> api_request_failed).
      res.writeHead((plan && plan.status) || 200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Connection: 'close',
      });
      res.end(payload);
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  clientEnv = { CTM_API_BASE_URL: baseUrl, CTM_TOKEN: 'injections-test-token' };
});

after(async () => {
  if (server) await new Promise((resolve) => { server.close(resolve); });
});

beforeEach(() => {
  requests = [];
  responder = { status: 200, body: { rows: [], next_cursor: null } };
  S.apiFailureUntil = 0;
  S.lastApiFailure = null;
});

const opts = () => ({ env: clientEnv, cooldownMs: 0 });

// ── listInjections ───────────────────────────────────────────────────────────────────────────────
test('listInjections GETs /api/agent-memory/injections and returns { rows, next_cursor }', async () => {
  responder = { status: 200, body: { rows: [{ receipt_id: 'r1', at_ms: 7 }], next_cursor: 'c2' } };
  const result = await client.listInjections({}, opts());

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, '/api/agent-memory/injections?since_ms=0&limit=100');
  assert.equal(requests[0].auth, 'Bearer injections-test-token');
  assert.deepEqual(result.rows, [{ receipt_id: 'r1', at_ms: 7 }]);
  assert.equal(result.next_cursor, 'c2');
});

test('listInjections puts since_ms, limit and cursor on the query string', async () => {
  await client.listInjections({ sinceMs: 500, cursor: 'abc/def', limit: 25 }, opts());
  assert.equal(requests[0].url, '/api/agent-memory/injections?since_ms=500&limit=25&cursor=abc%2Fdef');

  // A null/empty cursor is OMITTED, not sent as the literal string "null".
  await client.listInjections({ sinceMs: 0, cursor: null }, opts());
  assert.equal(requests[1].url, '/api/agent-memory/injections?since_ms=0&limit=100');
});

test('listInjections reports an HTTP refusal as an error value, never a throw', async () => {
  responder = { status: 500, body: { error: 'ledger_read_failed' } };
  const result = await client.listInjections({}, opts());
  assert.equal(result.error, 'ledger_read_failed');
  assert.deepEqual(result.rows, []);
  assert.equal(result.next_cursor, null);
});

// ── getInjectionTurn ─────────────────────────────────────────────────────────────────────────────
test('getInjectionTurn GETs /api/agent-memory/injections/<receipt>/turn and returns the 200 body', async () => {
  const turn = {
    receipt_id: 'rcpt', session_id: 's1', prompt_id: 'A',
    prompt_text: 'P1', reply_text: 'R1', next_prompt_text: 'P2',
    truncated: { prompt: false, reply: false, next_prompt: false },
  };
  responder = { status: 200, body: turn };
  const result = await client.getInjectionTurn({ receiptId: 'rcpt' }, opts());

  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, '/api/agent-memory/injections/rcpt/turn');
  assert.deepEqual(result, turn);
});

test('the receipt id is percent-encoded in the path', async () => {
  responder = { status: 200, body: { receipt_id: 'x' } };
  await client.getInjectionTurn({ receiptId: 'rc pt/1?&=' }, opts());
  assert.equal(requests[0].url, '/api/agent-memory/injections/rc%20pt%2F1%3F%26%3D/turn');
});

test('every documented 4xx code comes back as { error } and never throws', async () => {
  const codes = [
    [404, 'injection_not_found'],
    [409, 'unjoinable'],
    [404, 'transcript_unavailable'],
    [404, 'turn_not_found'],
  ];
  for (const [status, error] of codes) {
    responder = { status, body: { error } };
    const result = await client.getInjectionTurn({ receiptId: 'rcpt' }, opts());
    assert.deepEqual(result, { error }, `${status} ${error}`);
  }
  assert.equal(requests.length, codes.length);
});

test('an unreachable CTM yields { error } rather than a rejection', async () => {
  // Port 1 on loopback: nothing is listening, so fetch fails at the transport layer.
  const env = { CTM_API_BASE_URL: 'http://127.0.0.1:1' };
  const result = await client.getInjectionTurn({ receiptId: 'rcpt' }, { env, cooldownMs: 0 });
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
  // The cooldown the failure started is cleared by the next beforeEach.
  assert.ok(S.apiFailureUntil > 0, 'a transport failure starts the shared cooldown');
});

test('an unreachable CTM on the list read yields an empty page plus an error', async () => {
  const env = { CTM_API_BASE_URL: 'http://127.0.0.1:1' };
  const result = await client.listInjections({}, { env, cooldownMs: 0 });
  assert.deepEqual(result.rows, []);
  assert.equal(result.next_cursor, null);
  assert.equal(typeof result.error, 'string');
});

// ── The judge's read of this ledger ────────────────────────────────────────────────────────

const PAGE_LIMIT = 200;
// > PAGE_LIMIT so the first page ends with a real `next_cursor` — a real checkpoint cursor value.
const SEEDED_ROWS = 205;
const NOTE_IDS = ['note-1', 'note-2'];
const ROW_COLUMNS = `receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
        note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms`;
const TURN = Object.freeze({
  prompt_text: 'P1', reply_text: 'R1', next_prompt_text: 'P2',
  truncated: { prompt: false, reply: false, next_prompt: false },
});

const parseArray = (raw) => {
  try {
    const parsed = JSON.parse(String(raw == null ? '[]' : raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // expected: a truncated JSON column reads as "no notes recorded here"
    return [];
  }
};

/** One ledger row in the documented wire shape (the columns the store writes). */
function toWireRow(row) {
  return {
    receipt_id: String(row.receipt_id || ''),
    session_id: String(row.session_id || ''),
    prompt_id: String(row.prompt_id || ''),
    client: String(row.client || ''),
    arm: String(row.arm || ''),
    outcome: String(row.outcome || ''),
    carrier_stage: String(row.carrier_stage || ''),
    job_kind: row.job_kind == null ? null : String(row.job_kind),
    note_ids: parseArray(row.note_ids_json),
    ranks: parseArray(row.ranks_json),
    scores: parseArray(row.scores_json),
    notice_chars: Number(row.notice_chars) || 0,
    elapsed_ms: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    holdout_u: row.holdout_u == null ? null : Number(row.holdout_u),
    at_ms: Number(row.at_ms) || 0,
    updated_at_ms: Number(row.updated_at_ms) || 0,
  };
}

/** The store's opaque (at_ms, receipt_id) cursor — the same pair, one encoding. */
function encodeCursor(atMs, receiptId) {
  return Buffer.from(JSON.stringify([atMs, receiptId]), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    return Array.isArray(parsed) && parsed.length === 2 ? { atMs: Number(parsed[0]), receiptId: String(parsed[1]) } : null;
  } catch {
    // expected: an unreadable cursor is a malformed cursor, never a silent head-of-ledger re-read
    return null;
  }
}

/** The two read routes' documented wire shape, over a real sqlite ledger — no CTM import. */
function injectionsResponder(db) {
  return (req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/agent-memory/injections') {
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 100, 1), PAGE_LIMIT);
      const rawSince = Number(url.searchParams.get('since_ms'));
      const since = Number.isInteger(rawSince) && rawSince >= 0 ? rawSince : 0;
      const position = decodeCursor(url.searchParams.get('cursor'));
      const rows = position
        ? db.prepare(`SELECT ${ROW_COLUMNS} FROM memory_injections WHERE at_ms >= ? AND (at_ms > ? OR (at_ms = ? AND receipt_id > ?)) ORDER BY at_ms ASC, receipt_id ASC LIMIT ?`)
          .all(since, position.atMs, position.atMs, position.receiptId, limit)
        : db.prepare(`SELECT ${ROW_COLUMNS} FROM memory_injections WHERE at_ms >= ? ORDER BY at_ms ASC, receipt_id ASC LIMIT ?`)
          .all(since, limit);
      const mapped = rows.map(toWireRow);
      const last = mapped.length === limit ? mapped[mapped.length - 1] : null;
      return { status: 200, body: { rows: mapped, next_cursor: last ? encodeCursor(last.at_ms, last.receipt_id) : null } };
    }
    const turn = /^\/api\/agent-memory\/injections\/([^/]+)\/turn$/.exec(url.pathname);
    if (turn) {
      const row = db.prepare('SELECT * FROM memory_injections WHERE receipt_id = ? LIMIT 1').get(decodeURIComponent(turn[1]));
      if (!row) return { status: 404, body: { error: 'injection_not_found' } };
      return { status: 200, body: { receipt_id: String(row.receipt_id), session_id: String(row.session_id), prompt_id: String(row.prompt_id), ...TURN } };
    }
    return { status: 404, body: { error: 'Not found' } };
  };
}

/** A real sqlite ledger + brain on a temp dir, torn down whatever the body did (H-7: outside the tree). */
async function withJudgeWorld(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-judge-read-'));
  const db = new DatabaseSync(path.join(dir, 'ledger.db'));
  const brain = new DatabaseSync(path.join(dir, 'brain.db'));
  try {
    db.exec(`CREATE TABLE memory_injections (
      receipt_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, client TEXT NOT NULL,
      arm TEXT NOT NULL, outcome TEXT NOT NULL, carrier_stage TEXT, job_kind TEXT, note_ids_json TEXT,
      ranks_json TEXT, scores_json TEXT, notice_chars INTEGER, elapsed_ms INTEGER, holdout_u REAL,
      at_ms INTEGER NOT NULL, updated_at_ms INTEGER
    )`);
    brain.exec(`CREATE TABLE memory_judgments (
      receipt_id TEXT NOT NULL, note_id TEXT NOT NULL, judge TEXT NOT NULL,
      relevance TEXT, usage TEXT, needed TEXT, owner_correction TEXT,
      rank INTEGER, score REAL, PRIMARY KEY (receipt_id, note_id, judge)
    )`);
    brain.exec(`CREATE TABLE loop_checkpoints (
      loop_name TEXT PRIMARY KEY, last_run_at TEXT NOT NULL, last_memory_at TEXT, metadata TEXT, updated_at TEXT
    )`);
    brain.exec('CREATE TABLE knowledge (id TEXT PRIMARY KEY, subject TEXT, predicate TEXT, object TEXT, metadata_json TEXT)');
    return await fn({ db, brain });
  } finally {
    db.close();
    brain.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Seed `count` settled delivered injections; returns the settled timestamp they share. */
function seedLedger(db, count) {
  const insert = db.prepare(`INSERT INTO memory_injections (${ROW_COLUMNS.replace(/\s+/g, ' ')})
    VALUES (?, 'sess-1', 'prompt-1', 'claude', 'inject', 'delivered', 'final', 'claude',
            ?, '[1,2]', '[0.9,0.4]', 120, 12, NULL, ?, ?)`);
  const settledAt = Date.now() - 2 * judge.MIN_AGE_MS;
  // One transaction: 205 autocommit inserts are 205 fsyncs, seconds on a loaded host.
  db.exec('BEGIN');
  try {
    for (let index = 0; index < count; index += 1) insert.run(`rcpt-${index}`, JSON.stringify(NOTE_IDS), settledAt, settledAt);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return settledAt;
}

/** The brain seam the judge reads through (the review CLI's read-only shape). */
function brainHandle(brain) {
  return {
    getDb: () => brain,
    getCheckpoint: (name) => brain.prepare('SELECT * FROM loop_checkpoints WHERE loop_name = ?').get(name) || null,
    getKnowledge: (id) => brain.prepare('SELECT * FROM knowledge WHERE id = ?').get(String(id)) || null,
  };
}

/** The REAL client, pointed at this file's loopback server (the base URL travels per call — no env mutation). */
const ctmSeam = () => ({
  listInjections: (args) => client.listInjections(args, { env: { CTM_API_BASE_URL: baseUrl }, cooldownMs: 0 }),
  getInjectionTurn: (args) => client.getInjectionTurn(args, { env: { CTM_API_BASE_URL: baseUrl }, cooldownMs: 0 }),
});

test('the ledger has rows, so the judge reads them (an empty page fails here)', async () => {
  await withJudgeWorld(async ({ db, brain }) => {
    seedLedger(db, SEEDED_ROWS);
    for (const noteId of NOTE_IDS) {
      brain.prepare('INSERT INTO knowledge (id, subject, predicate, object, metadata_json) VALUES (?, ?, ?, ?, ?)')
        .run(noteId, 'subject', 'predicate', 'object', null);
    }
    responder = injectionsResponder(db);

    const writes = [];
    const cursors = [];
    const result = await judge.runMemoryJudge({ agentic: { enabled: false },
      brain: brainHandle(brain),
      ctm: {
        listInjections: (args) => { cursors.push(args.cursor); return ctmSeam().listInjections(args); },
        getInjectionTurn: (args) => ctmSeam().getInjectionTurn(args),
      },
      // A turn makes TWO calls — the pooled notes card and the note-free need card — and
      // this stub answers both, keyed off the system prompt the way memory-judge.test.js inspects it.
      complete: async (args) => (args.system === judge.NEED_RUBRIC
        ? JSON.stringify({ needed: 'yes' })
        : JSON.stringify({ needed: 'yes', notes: NOTE_IDS.map((id) => ({ id, relevance: 'relevant', usage: 'used' })) })),
      write: async (payload) => { writes.push(payload); },
      now: Date.now(),
      // The daily cap is OFF by default; this case pins it at one page's worth. The cap
      // now bounds judged TURNS and the whole seeded ledger is ONE turn (one session, one prompt), so it is
      // never reached — see the assertion below.
      dailyCap: PAGE_LIMIT,
    });

    // The seeded ledger is 205 rows and they are all settled — an empty page is a failure.
    assert.equal(result.scanned, SEEDED_ROWS, 'every seeded injection must be scanned, not silently dropped');
    assert.ok(result.judged >= 1, `at least one sampled injection must be judged (skipped=${JSON.stringify(result.skipped)})`);
    // The read still walks the ledger page by page over HTTP — every page is fetched BEFORE any
    // judging, starting from the head (`cursor: null`) and resuming from the page-1 store cursor — so
    // `scanned` above really is the whole window and not just the first page.
    assert.equal(cursors.length, 2, 'the whole window is read page by page over HTTP');
    assert.equal(cursors[0], null, 'the read starts from the head, never from a stored cursor');
    assert.ok(cursors[1], 'page 2 must resume from the page-1 cursor');
    // No read cursor is kept for the next run — the per-receipt `alreadyJudged` guard is the
    // idempotence rule now (the checkpoint keeps only the UTC-day counter).
    assert.equal(result.cursor, null, 'the run stores no resumption cursor');
    // The cap bounds judged TURNS (checked before each turn). Every seeded receipt is the SAME
    // turn, so that one turn is judged whole and the cap never fires — which is exactly why the old
    // "the cap stops the walk on page 2" assertion no longer holds.
    assert.equal(result.skipped.cap, 0, 'one turn: the daily cap is never reached');
    assert.equal(result.skipped.turn_unavailable, 0);
    assert.equal(result.skipped.notes_unavailable, 0);

    const rows = writes.flatMap((payload) => payload.rows || []);
    assert.ok(rows.length >= 1, 'the verdict batch reaches the brain write seam');
    assert.ok(rows.every((row) => row.judge === 'model'));
    assert.ok(rows.some((row) => row.note_id === ''));
  });
});

test('the page itself carries the seeded rows over HTTP', async () => {
  await withJudgeWorld(async ({ db }) => {
    seedLedger(db, SEEDED_ROWS);
    responder = injectionsResponder(db);

    const page = await client.listInjections({ sinceMs: 0, limit: PAGE_LIMIT }, opts());
    assert.equal(page.error, undefined);
    assert.equal(page.rows.length, PAGE_LIMIT);
    assert.ok(page.next_cursor, 'a full page must carry the store cursor');
    assert.equal(page.rows[0].receipt_id, 'rcpt-0');

    // The resume cursor really walks: the second page starts after the first one ended.
    const second = await client.listInjections({ sinceMs: 0, cursor: page.next_cursor, limit: PAGE_LIMIT }, opts());
    assert.equal(second.rows.length, SEEDED_ROWS - PAGE_LIMIT);
    assert.equal(second.next_cursor, null);
    const seen = new Set([...page.rows, ...second.rows].map((row) => row.receipt_id));
    assert.equal(seen.size, SEEDED_ROWS);
  });
});

test('the judge reports a CTM refusal as an error, never as a quiet zero-row day', async () => {
  // Port 1 on loopback: nothing is listening, so the read fails at the transport layer. A
  // ledger that cannot be read must not look like "nothing to judge".
  await withJudgeWorld(async ({ brain }) => {
    await assert.rejects(
      () => judge.runMemoryJudge({ agentic: { enabled: false },
        brain: brainHandle(brain),
        complete: async () => '{}',
        write: async () => {},
        now: Date.now(),
        ctm: {
          listInjections: () => client.listInjections({ sinceMs: 0, limit: PAGE_LIMIT }, { env: { CTM_API_BASE_URL: 'http://127.0.0.1:1' }, cooldownMs: 0 }),
          getInjectionTurn: client.getInjectionTurn,
        },
      }),
      (err) => err.code === 'MEMDA_MEMORY_JUDGE_CTM_UNAVAILABLE',
    );
  });
});

test('a 503 ledger_unavailable makes the judge reject naming the cause', async () => {
  await withJudgeWorld(async ({ brain }) => {
    // CTM's answer for an unreadable ledger: the judge must NOT read it as an empty ledger.
    responder = { status: 503, body: { error: 'ledger_unavailable', reason: 'no_table', db_file: 'ledger-a.db' } };
    const ctm503 = ctmSeam();

    // The REAL client carries CTM's typed fields through, bounded — the judge can only name the cause
    // because `listInjections` forwards them off the 503 body.
    const page = await client.listInjections({ sinceMs: 0, limit: PAGE_LIMIT }, opts());
    assert.equal(page.error, 'ledger_unavailable');
    assert.equal(page.reason, 'no_table');
    assert.equal(page.db_file, 'ledger-a.db');
    assert.deepEqual(page.rows, []);

    // A hostile/oversized field is CLIPPED at 64 chars — the client never forwards an unbounded string.
    const longReason = 'x'.repeat(200);
    responder = { status: 503, body: { error: 'ledger_unavailable', reason: longReason, db_file: longReason, rows: [], next_cursor: null } };
    const bounded = await client.listInjections({ sinceMs: 0, limit: PAGE_LIMIT }, opts());
    assert.equal(bounded.reason.length, 64);
    assert.equal(bounded.db_file.length, 64);

    responder = { status: 503, body: { error: 'ledger_unavailable', reason: 'no_table', db_file: 'ledger-a.db' } };
    await assert.rejects(
      () => judge.runMemoryJudge({ agentic: { enabled: false }, brain: brainHandle(brain), ctm: ctm503, complete: async () => '{}', write: async () => {}, now: Date.now() }),
      (err) => {
        assert.equal(err.code, 'MEMDA_MEMORY_JUDGE_CTM_UNAVAILABLE');
        assert.match(err.message, /ledger_unavailable no_table ledger-a\.db/, 'the scheduler last_error must name the cause end to end');
        assert.ok(err.message.length <= 120, `the message stays bounded (got ${err.message.length})`);
        return true;
      },
    );

    // The `getInjectionTurn` refusal carries the same two fields (and stays `{ error }` when the body
    // has none, which the deep-equals above pin).
    responder = { status: 503, body: { error: 'ledger_unavailable', reason: 'read_failed', db_file: 'ledger-a.db' } };
    const turn = await client.getInjectionTurn({ receiptId: 'rcpt-1' }, opts());
    assert.equal(turn.error, 'ledger_unavailable');
    assert.equal(turn.reason, 'read_failed');
    assert.equal(turn.db_file, 'ledger-a.db');

    // And the injected-stub seam: reason / db_file ride into the same bounded message.
    await assert.rejects(
      () => judge.runMemoryJudge({ agentic: { enabled: false },
        brain: brainHandle(brain),
        ctm: { listInjections: async () => ({ rows: [], next_cursor: null, error: 'ledger_unavailable', reason: 'no_table', db_file: 'ledger-a.db' }), getInjectionTurn: client.getInjectionTurn },
        complete: async () => '{}',
        write: async () => {},
        now: Date.now(),
      }),
      (err) => {
        assert.match(err.message, /ledger_unavailable no_table ledger-a\.db/);
        return true;
      },
    );
  });
});
