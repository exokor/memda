'use strict';
// @test-inputs: ../lib/native/legacy-cell-reader.c ../tests/helpers/legacy-cell-native-harness.c

// The streaming byte-bound guard (lib/read-pool-output-bound.js) and its use in
// lib/session-messages-page.js getMessagesArray. Proves the bound is enforced WHILE building
// the result — bailing before the full row set is materialized — instead of the old
// materialize-everything-then-check-serialized-size path (workers/read-pool-worker.js _pump()).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createStreamingByteBound, outputTooLargeError } = require('../lib/read-pool-output-bound');
const smp = require('../lib/session-messages-page');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { readAllSessionsPaged } = require('../lib/all-sessions-paged');

test('createStreamingByteBound: charges accumulate and throw the typed error at the bound', () => {
  const bound = createStreamingByteBound('someOp', 100);
  assert.equal(bound.enabled, true);
  bound.charge({ a: 1 }); // small, should not throw
  assert.throws(() => {
    for (let i = 0; i < 50; i++) bound.charge({ big: 'x'.repeat(50) });
  }, (err) => {
    assert.equal(err.code, 'CTM_READ_POOL_OUTPUT_TOO_LARGE');
    assert.match(err.message, /exceeds declared byte bound: someOp/);
    return true;
  });
});

test('createStreamingByteBound: bytes is monotonic and matches outputTooLargeError shape', () => {
  const bound = createStreamingByteBound('op', 1000);
  let lastBytes = bound.bytes;
  for (let i = 0; i < 5; i++) {
    bound.charge({ i, text: 'y'.repeat(10) });
    assert.ok(bound.bytes >= lastBytes, 'running byte count must never decrease');
    lastBytes = bound.bytes;
  }
  const err = outputTooLargeError('xyz');
  assert.equal(err.code, 'CTM_READ_POOL_OUTPUT_TOO_LARGE');
});

test('createStreamingByteBound: a zero/undefined bound never charges or throws (disabled)', () => {
  const bound = createStreamingByteBound('op', 0);
  assert.equal(bound.enabled, false);
  for (let i = 0; i < 1000; i++) bound.charge({ big: 'z'.repeat(10_000) });
  assert.equal(bound.bytes, 2);
});

test('createStreamingByteBound: CTM_READPOOL_STREAM_BOUNDS=0 disables charging entirely', () => {
  const prev = process.env.CTM_READPOOL_STREAM_BOUNDS;
  process.env.CTM_READPOOL_STREAM_BOUNDS = '0';
  delete require.cache[require.resolve('../lib/read-pool-output-bound')];
  const { createStreamingByteBound: createDisabled } = require('../lib/read-pool-output-bound');
  try {
    const bound = createDisabled('op', 10);
    assert.equal(bound.enabled, false);
    for (let i = 0; i < 100; i++) bound.charge({ big: 'z'.repeat(1000) });
  } finally {
    if (prev === undefined) delete process.env.CTM_READPOOL_STREAM_BOUNDS;
    else process.env.CTM_READPOOL_STREAM_BOUNDS = prev;
    delete require.cache[require.resolve('../lib/read-pool-output-bound')];
  }
});

// Conversation-view: the legacy `session_message_rows` table this fixture
// used to build is retired (v23 dropped it; db.js refuses its DDL) -- getMessagesArray reads
// v2 only now. Building v2 rows here instead of legacy ones surfaces a real behavior change
// the tests below now pin: the v2 branch (lib/session-messages-page.js getMessagesArray)
// reads with one `.all()` call, not the legacy branch's `.iterate()` streaming loop, so the
// byte bound can no longer bail the SQL scan early -- it can only bail the per-row `charge()`
// pass AFTER the full row set is already in memory. That is a real, narrower guarantee than
// before (documented, not silently lost -- see the rewritten "bails" test below).
function _makeMessagesDb(rowCount, textSize) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-outbound-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  ensureConversationStoreV2(db);
  const items = Array.from({ length: rowCount }, (_, i) => ({
    stableKey: `sess-a:${i}`,
    sessionId: 'sess-a',
    turnId: `turn-${i}`,
    kind: 'assistant_final',
    provenance: '',
    text: 'x'.repeat(textSize),
    provider: 'memda',
    model: null,
    createdAtMs: 1_700_000_000_000 + i,
    positionKey: `pos-${String(i).padStart(8, '0')}`,
  }));
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: 'memda:sess-a', provider: 'memda', sourceFingerprint: 'fp-sess-a',
      byteOffset: rowCount, sourceSize: rowCount, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: 'sess-a',
    nowMs: 1_700_000_000_000 + rowCount,
  });
  return { db, tmpDir };
}

test('getMessagesArray: without maxOutputBytes, behaves exactly as before (no bound)', () => {
  const { db, tmpDir } = _makeMessagesDb(20, 100);
  try {
    const messages = smp.getMessagesArray(db, { sessionId: 'sess-a' });
    assert.equal(messages.length, 20);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Conversation-view: the legacy branch's per-row `.iterate()` SQL-level early bail (the
// original point of this test) is gone along with the legacy row store -- the v2 branch reads
// with one `.all()` call (see lib/session-messages-page.js getMessagesArray), so there is no
// SQL scan left to bail out of early any more. What survives, and what this now pins, is that
// the byte bound still trips (throws the same typed error, tagged for the v2 op name) during
// the row->message `charge()` pass over the already-fetched v2 rows -- `Array.prototype.map`
// stops calling its callback the instant one throws, so a bound far smaller than the full
// content (500 rows x ~1KB vs a 5KB bound) provably cannot charge every row before it trips.
test('getMessagesArray: the byte bound still trips over v2 rows (charge-time bail, not a SQL-scan bail any more)', () => {
  const ROW_COUNT = 500;
  const { db, tmpDir } = _makeMessagesDb(ROW_COUNT, 1000);
  try {
    assert.throws(() => {
      smp.getMessagesArray(db, { sessionId: 'sess-a', maxOutputBytes: 5000 });
    }, (err) => {
      assert.equal(err.code, 'CTM_READ_POOL_OUTPUT_TOO_LARGE');
      assert.match(err.message, /getSessionMessagesArrayV2/);
      return true;
    });
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getMessagesArray: a generous bound still returns the full array unmodified', () => {
  const { db, tmpDir } = _makeMessagesDb(50, 200);
  try {
    const withoutBound = smp.getMessagesArray(db, { sessionId: 'sess-a' });
    const withBound = smp.getMessagesArray(db, { sessionId: 'sess-a', maxOutputBytes: 10 * 1024 * 1024 });
    assert.deepEqual(withBound, withoutBound);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Whole-catalog getAllSessionsData output cap
//
// The whole-catalog getAllSessionsData reply is exactly the shape the incident
// carried past 64 MiB; the op now declares maxOutputBytes = 24 MiB (one 16 MiB keyset page +
// slack). Through a REAL read-pool client/worker:
//   1. an over-cap UNPAGED reply is refused with CTM_READ_POOL_OUTPUT_TOO_LARGE, and
//   2. readAllSessionsPaged assembles the same catalog from keyset pages, each page far below
//      the declared bound.
// The fixture is ~33 MiB of catalog content, so the unpaged reply is genuinely over 24 MiB —
// no bound override anywhere in the test. It builds the catalog's own column set inline (the
// same shape tests-integration/recent-session-catalog-response.test.js already uses for this op)
// rather than cloning through tests/helpers/temp-db.js: that helper's require closure reaches
// lib/db-owner-failure-rollup.js, which sits exactly at the test-reach lint's hubFilesOver25Pct
// ceiling (151), so a NEW test file reached through it would breach the ratchet.
// ---------------------------------------------------------------------------
const OP_OUTPUT_CAP = 24 * 1024 * 1024; // lib/read-pool-op-registry.js: getAllSessionsData
const BIG_CATALOG_SESSIONS = 1200;
const PAGE_ROWS = 200;
const PAGE_BYTES = 16 * 1024 * 1024;
const PAD_2000 = `${'L'.repeat(1994)}END0`; // exactly 2000 chars

// The columns lib/all-sessions-query.js actually reads. ctm_sessions/agent_sessions are
// flip-aware core tables (lib/db-domains.js); pre-flip the base file is authoritative, so the
// worker's routed read handle resolves them right here.
const CATALOG_SCHEMA_SQL = `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT, user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0,
    project_path TEXT, cwd TEXT, created_at TEXT, updated_at TEXT
  );
  CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, provider_resume_id TEXT,
    project_path TEXT, jsonl_path TEXT, first_message TEXT, last_user_content TEXT,
    first_assistant_text TEXT, rename_name TEXT, git_branch TEXT, user_msg_count INTEGER,
    file_size INTEGER, modified_at TEXT, hostname TEXT, model TEXT, model_provider TEXT,
    model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT,
    slug TEXT, thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT,
    agent_role TEXT, created_at TEXT, updated_at TEXT
  );
`;

function seedBigCatalog(db) {
  const insertSession = db.prepare(
    'INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred) VALUES (?, ?, ?, ?, ?, 0)'
  );
  const insertAgent = db.prepare(`INSERT INTO agent_sessions (
    agent_session_id, ctm_session_id, provider, first_message, last_user_content,
    first_assistant_text, modified_at, updated_at, created_at, model, user_msg_count, file_size
  ) VALUES (?, ?, 'claude', ?, ?, ?, '', ?, ?, 'sonnet', 3, ?)`);
  db.transaction(() => {
    for (let i = 0; i < BIG_CATALOG_SESSIONS; i += 1) {
      const id = `big-${String(i).padStart(5, '0')}`;
      insertSession.run(id, `/p/${i}`, `/p/${i}`, `title ${i}`, '2026-01-01T00:00:00Z');
      for (let a = 0; a < 3; a += 1) {
        const stamp = `2026-01-0${1 + a}T0${a}:00:00Z`;
        insertAgent.run(`${id}-a${a}`, id, PAD_2000, PAD_2000, `${PAD_2000}#${i}-${a}`, stamp, stamp, 1000 + i);
      }
    }
  })();
}

test('a real worker refuses the >24 MiB unpaged catalog reply, and readAllSessionsPaged returns every row under the bound', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-catalog-page-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const seed = new Database(dbPath);
  try {
    seed.exec(CATALOG_SCHEMA_SQL);
    seedBigCatalog(seed);
  } finally {
    seed.close();
  }

  const pool = createReadPoolClient({ size: 1 });
  await pool.start();
  try {
    const run = (op, payload, options) => pool.request(op, payload, options);

    // 1. The unpaged reply exceeds the op's declared 24 MiB cap → the worker refuses it.
    await assert.rejects(
      run('getAllSessionsData', { dbPath }),
      (error) => {
        assert.equal(error?.code, 'CTM_READ_POOL_OUTPUT_TOO_LARGE');
        return true;
      }
    );

    // 2. Each keyset page stays under the cap and the walk covers every session once.
    const pages = [];
    let afterRowid = 0;
    let hasMore = true;
    while (hasMore) {
      const page = await run('getAllSessionsData', { dbPath, afterRowid, pageRows: PAGE_ROWS, pageBytes: PAGE_BYTES });
      assert.ok(page.pageBytes < OP_OUTPUT_CAP, `page ${pages.length + 1} carried ${page.pageBytes} bytes`);
      assert.ok(page.rows.length >= 1, 'a page carries rows while hasMore');
      pages.push(page);
      hasMore = page.hasMore;
      if (hasMore) {
        assert.ok(page.nextAfterRowid > afterRowid, `cursor advances ${afterRowid} -> ${page.nextAfterRowid}`);
        afterRowid = page.nextAfterRowid;
      }
    }
    assert.ok(pages.length > 1, `a >24 MiB catalog must be split across pages, got ${pages.length}`);
    const walked = pages.flatMap((page) => page.rows);
    assert.equal(walked.length, BIG_CATALOG_SESSIONS);
    assert.equal(new Set(walked.map((row) => row.id)).size, BIG_CATALOG_SESSIONS);

    // 3. The main-thread assembler returns the same catalog and reports the pages it walked.
    const assembled = await readAllSessionsPaged(
      run,
      { dbPath, pageRows: PAGE_ROWS, pageBytes: PAGE_BYTES }
    );
    assert.equal(assembled.rows.length, BIG_CATALOG_SESSIONS);
    assert.equal(assembled.pages, pages.length);
    assert.ok(assembled.totalBytes > OP_OUTPUT_CAP, 'the assembled catalog is genuinely over one reply cap');
    assert.deepEqual(assembled.rows.map((row) => row.id), walked.map((row) => row.id));
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const native = require('../tests/helpers/legacy-cell-native');
const { execFileSync, spawnSync } = require('node:child_process');
const v8 = require('node:v8');
const { createHash } = require('node:crypto');
test('native legacy cell: isolated public API and bounded raw byte windows', t => {
  const build = native.buildNative(t);
  assert.match(execFileSync(build.harness, [], { encoding: 'utf8' }), /mechanism PASS/);
  const db = new Database(':memory:');
  try {
    native.schema(db);
    db.loadExtension(build.library);
    console.log(JSON.stringify({ sqlite: db.prepare('SELECT sqlite_version() version, sqlite_source_id() sourceId').get() }));
    const length = db.prepare('SELECT ctm_legacy_cell(?,?,?) value');
    const chunk = db.prepare('SELECT ctm_legacy_cell(?,?,?,?,?) value');
    db.prepare('INSERT INTO prompts(content) VALUES (?)').run('unrelated private fixture');
    assert.throws(() => length.get('prompts', 'content', 1), /invalid selector/);
    const bytes = Buffer.from('A🙂é\u0000Z');
    db.prepare('INSERT INTO images(rowid,filename,mime_type,file_path,annotations,created_at) VALUES (?,?,?,?,?,?)').run(9007199254740993n, bytes.toString(), bytes, '', null, 12);
    assert.equal(length.get('images', 'filename', 9007199254740993n).value, bytes.length);
    for (let offset = 0; offset <= bytes.length; offset++) assert.deepEqual(chunk.get('images', 'filename', 9007199254740993n, offset, 2).value, bytes.subarray(offset, offset + 2));
    assert.deepEqual(chunk.get('images', 'mime_type', 9007199254740993n, 0, 999999999999999999n).value, bytes);
    assert.deepEqual(chunk.get('images', 'file_path', 9007199254740993n, 0, 5).value, Buffer.alloc(0));
    assert.deepEqual(chunk.get('images', 'filename', 9007199254740993n, 0, 0).value, Buffer.alloc(0));
    native.seedWhitelisted(db);
    for (const [table, names] of Object.entries(native.columns)) {
      for (const col of names) {
        assert.equal(length.get(table, col, 7).value, 2);
        assert.deepEqual(chunk.get(table, col, 7, 0, 2).value, Buffer.from('Ω'));
      }
    }
    for (const args of [['images', 'annotations', 9007199254740993n], ['images', 'filename', 999], ['IMAGES', 'filename', 7], ['images\0', 'filename', 7], ['images', 'filename\0', 7], ['images', 'bogus', 7], ['images', 'filename', '7'], ['images', 'filename', null], ['images', 'filename', 1.5], ['images', 'filename', 9007199254740992]]) assert.throws(() => length.get(...args));
    for (const pair of [[-1, 1], [bytes.length + 1, 1], [0, -1], [0, 1.5], [null, 1], ['0', 1], [0, 9007199254740992]]) assert.throws(() => chunk.get('images', 'filename', 9007199254740993n, ...pair));
    assert.throws(() => db.prepare('SELECT ctm_legacy_cell(1)').get());
    db.exec("CREATE VIEW forbidden AS SELECT ctm_legacy_cell('images','filename',7)");
    assert.throws(() => db.prepare('SELECT * FROM forbidden').get(), /unsafe use/);
    const size = 20 * 1024 * 1024;
    db.prepare("INSERT INTO images(rowid,filename,file_path) VALUES (8,zeroblob(?),'')").run(size);
    assert.equal(length.get('images', 'filename', 8).value, size);
    const actual = createHash('sha256'), expected = createHash('sha256');
    const zeros = Buffer.alloc(65536);
    let total = 0;
    while (total < size) {
      const value = chunk.get('images', 'filename', 8, total, 9223372036854775807n).value;
      assert.equal(value.length, Math.min(65536, size - total));
      actual.update(value); expected.update(zeros.subarray(0, value.length)); total += value.length;
    }
    assert.equal(total, size); assert.equal(actual.digest('hex'), expected.digest('hex'));
    assert.equal(db.prepare('SELECT filename FROM images WHERE rowid=?').get(9007199254740993n).filename, bytes.toString());
  } finally { db.close(); }
  const unsupported = new Database(':memory:');
  try {
    unsupported.loadExtension(build.library);
    unsupported.exec('CREATE TABLE images(filename); INSERT INTO images VALUES (12),(1.25),(NULL)');
    const stmt = unsupported.prepare("SELECT ctm_legacy_cell('images','filename',?)");
    for (const id of [1, 2, 3]) assert.throws(() => stmt.get(id));
    assert.throws(() => unsupported.prepare("SELECT ctm_legacy_cell('images','mime_type',1)").get());
    unsupported.exec('DROP TABLE images; CREATE TABLE images(filename TEXT PRIMARY KEY) WITHOUT ROWID');
    assert.throws(() => stmt.get(1));
  } finally { unsupported.close(); }
});

test('native legacy cell: readonly, UTF16 raw encoding and caller owned WAL snapshot', t => {
  const build = native.buildNative(t);
  for (const encoding of ['UTF-16le', 'UTF-16be']) {
    const file = path.join(build.root, `${encoding}.db`);
    const writer = new Database(file);
    try {
      writer.exec(`PRAGMA encoding='${encoding}'`); native.schema(writer);
      writer.prepare("INSERT INTO images(filename,file_path) VALUES (?,'')").run('A🙂é');
      native.seedWhitelisted(writer);
    } finally { writer.close(); }
    const before = fs.readFileSync(file);
    const reader = new Database(file, { readonly: true });
    try {
      reader.loadExtension(build.library);
      const expected = Buffer.from('A🙂é', 'utf16le');
      if (encoding === 'UTF-16be') expected.swap16();
      assert.match(reader.pragma('encoding', { simple: true }), /UTF-16/);
      assert.deepEqual(reader.prepare("SELECT ctm_legacy_cell('images','filename',1,0,99) value").get().value, expected);
      const keyBytes = Buffer.from('Ω', 'utf16le');
      if (encoding === 'UTF-16be') keyBytes.swap16();
      for (const [table, column] of [['media_upload_requests', 'request_id'], ['terminal_draft_images', 'attachment_id'], ['terminal_draft_image_revisions', 'attachment_id']]) {
        assert.deepEqual(reader.prepare('SELECT ctm_legacy_cell(?,?,7,0,99) value').get(table, column).value, keyBytes);
      }
      assert.throws(() => reader.prepare("SELECT ctm_legacy_cell('images','filename',2)").get());
    } finally { reader.close(); }
    assert.deepEqual(fs.readFileSync(file), before);
  }
  const file = path.join(build.root, 'snapshot.db');
  const writer = new Database(file), reader = new Database(file);
  try {
    writer.pragma('journal_mode = WAL'); native.schema(writer);
    writer.prepare("INSERT INTO images(filename,file_path) VALUES (?,'')").run('old-value');
    reader.loadExtension(build.library); reader.exec('BEGIN');
    const stmt = reader.prepare("SELECT ctm_legacy_cell('images','filename',1,?,?) value");
    assert.deepEqual(stmt.get(0, 3).value, Buffer.from('old'));
    writer.prepare('UPDATE images SET filename=? WHERE rowid=1').run('new-value');
    assert.deepEqual(stmt.get(3, 99).value, Buffer.from('-value'));
    assert.deepEqual(stmt.get(0, 99).value, Buffer.from('old-value'));
    reader.exec('ROLLBACK');
    assert.deepEqual(stmt.get(0, 99).value, Buffer.from('new-value'));
  } finally { reader.close(); writer.close(); }
});

// ---- heap-OOM pins: queryAllSessionsDataWithinBudget / buildRecentCatalogVariants ----
//
// lib/all-sessions-query.js runs its two big queries with `.iterate()` and charges each row
// against min(declared output bound, working-set budget sized to THIS isolate's heap), so an
// oversize catalog throws CTM_READ_POOL_OUTPUT_TOO_LARGE while the result is still small instead
// of building every row with a native, uninterruptible better-sqlite3 `.all()` that can abort the
// whole process (FATAL: Reached heap limit) at a worker's heap cap.


// Pin: the PROCESS-SAFETY check. The REAL read-pool worker op runs in a CHILD process (so a
// regression that aborts the isolate kills only the child, never the test runner) under a 64 MB
// worker heap over a ~119 MB synthetic payload. `buildRecentCatalogVariants` declares NO output
// bound over this read (its result is projected small), so its working-set budget must still stop
// the read: the child exits 0 with the typed bound error — never ERR_WORKER_OUT_OF_MEMORY, never
// SIGABRT and never FATAL heap text.
const PIN_CHILD_SCRIPT = `
  const { Worker } = require('node:worker_threads');
  const repo = process.argv[1];
  const dbPath = process.argv[2];
  const oldMb = Number(process.argv[3]);
  const bound = Number(process.argv[4]);
  const op = process.argv[5] || 'getAllSessionsData';
  const worker = new Worker(repo + '/workers/read-pool-worker.js', {
    resourceLimits: { maxOldGenerationSizeMb: oldMb, maxYoungGenerationSizeMb: 16 },
  });
  let settled = false;
  const finish = (obj) => {
    if (settled) return; settled = true;
    process.stdout.write('PINRESULT ' + JSON.stringify(obj) + '\\n');
    worker.terminate().then(() => process.exit(0)).catch(() => process.exit(0));
  };
  worker.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      const request = { type: 'request', requestId: 'pin', op, payload: { dbPath } };
      // bound 0 means: send NO maxOutputBytes, so the op's own working-set budget is the only bound.
      if (bound > 0) request.maxOutputBytes = bound;
      worker.postMessage(request);
      return;
    }
    if (msg.type === 'response') {
      finish({ code: (msg.error && msg.error.code) || '', message: (msg.error && msg.error.message) || '', hasResult: !!msg.result });
    }
  });
  worker.on('error', (e) => finish({ workerError: (e && e.code) || '', message: (e && e.message) || String(e) }));
`;

// The exact column set lib/all-sessions-query.js reads, on a private synthetic file-backed DB.
function buildOversizeSessionsDb(dbPath, sessions) {
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, provider TEXT, project_path TEXT, cwd TEXT, title TEXT,
      created_at TEXT, updated_at TEXT)`);
    db.exec(`CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT,
      provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT, first_message TEXT,
      file_size INTEGER, modified_at TEXT, hostname TEXT, model TEXT, git_branch TEXT,
      user_msg_count INTEGER, slug TEXT, thread_source TEXT, parent_agent_session_id TEXT,
      agent_nickname TEXT, agent_role TEXT, created_at TEXT, updated_at TEXT,
      last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT)`);
    const big = 'x'.repeat(2000);
    const insS = db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?,?,?,?)');
    const insA = db.prepare('INSERT INTO agent_sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    db.transaction(() => {
      for (let i = 0; i < sessions; i += 1) {
        const c = `ctm-pin-${i}`;
        insS.run(c, 'claude', '/p', '/p', 'T', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
        for (const suffix of ['a', 'b']) {
          insA.run(`agent-pin-${i}-${suffix}`, c, 'claude', '', '', '', 0, '', '', '', '', big, 0, '',
            '', '', '', 0, '', '', '', '', '', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', big, big, '');
        }
      }
    })();
  } finally {
    db.close();
  }
}

// Runs PIN_CHILD_SCRIPT in its own child process against a fresh synthetic DB and returns the
// parsed PINRESULT plus the child's own exit facts. `boundBytes === 0` sends NO maxOutputBytes.
function runPinChild({ op, boundBytes, sessions = 6000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-asq-pin-'));
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    buildOversizeSessionsDb(dbPath, sessions);
    const child = spawnSync(
      process.execPath,
      ['-e', PIN_CHILD_SCRIPT, path.resolve(__dirname, '..'), dbPath, '64', String(boundBytes), op],
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, CTM_READPOOL_STREAM_BOUNDS: '1' } },
    );
    return { child, dir };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

// Shared process-safety assertions: the child must exit 0, never on a signal, with no V8 fatal
// heap text, and must report the typed bound error rather than an out-of-memory worker death.
function assertBoundRefusal(child, op) {
  assert.equal(child.signal, null, `${op}: child killed by signal ${child.signal}; stderr=${child.stderr}`);
  assert.equal(child.status, 0, `${op}: child exit=${child.status}; stderr=${child.stderr}`);
  assert.doesNotMatch(String(child.stderr || ''), /FATAL ERROR|Reached heap limit|heap out of memory/i);
  const match = String(child.stdout || '').match(/PINRESULT (\{.*\})/);
  assert.ok(match, `${op}: child did not report a pin result; stdout=${child.stdout} stderr=${child.stderr}`);
  const result = JSON.parse(match[1]);
  assert.equal(result.code, 'CTM_READ_POOL_OUTPUT_TOO_LARGE', `${op}: ${JSON.stringify(result)}`);
  assert.equal(result.hasResult, false, `${op}: the bound must refuse the result, not return one`);
  return result;
}

// (a) the working-set budget is a real, positive byte count derived from THIS
// isolate's heap limit, and a smaller --max-old-space-size yields a strictly smaller budget —
// i.e. it tracks the heap, it is not a constant that happens to be non-zero.
test('workingSetBudgetBytes is positive and scales with the heap limit', () => {
  const { workingSetBudgetBytes, WORKING_SET_RATIO } = require('../lib/read-pool-output-bound');
  const mine = workingSetBudgetBytes();
  assert.ok(mine > 0, `budget must be positive, got ${mine}`);
  assert.equal(mine, Math.floor(v8.getHeapStatistics().heap_size_limit * 0.35 / WORKING_SET_RATIO));

  const probe = "const v8=require('node:v8');const {workingSetBudgetBytes}=require(process.argv[1]);"
    + 'process.stdout.write(JSON.stringify({limit:v8.getHeapStatistics().heap_size_limit,budget:workingSetBudgetBytes()}));';
  const libPath = path.resolve(__dirname, '..', 'lib', 'read-pool-output-bound.js');
  const under = (mb) => JSON.parse(spawnSync(
    process.execPath, [`--max-old-space-size=${mb}`, '-e', probe, libPath], { encoding: 'utf8' },
  ).stdout);
  const small = under(64);
  const large = under(1024);
  assert.ok(small.budget > 0 && large.budget > 0, `budgets must be positive: ${JSON.stringify({ small, large })}`);
  assert.ok(small.limit < large.limit, `small heap limit ${small.limit} must be < large ${large.limit}`);
  assert.ok(small.budget < large.budget, `small budget ${small.budget} must be < large ${large.budget}`);
});

// (b) buildRecentCatalogVariants reads the WHOLE catalog through queryAllSessionsData
// and projects it down, so its declared output bound is the wrong guard for the intermediate. With
// NO maxOutputBytes supplied, the op's working-set budget must still stop the read: the child exits
// 0 with CTM_READ_POOL_OUTPUT_TOO_LARGE — never ERR_WORKER_OUT_OF_MEMORY, never SIGABRT.
test('buildRecentCatalogVariants with no declared bound stops on its working-set budget, never OOM', () => {
  const { child, dir } = runPinChild({ op: 'buildRecentCatalogVariants', boundBytes: 0 });
  try {
    const result = assertBoundRefusal(child, 'buildRecentCatalogVariants');
    assert.doesNotMatch(JSON.stringify(result), /ERR_WORKER_OUT_OF_MEMORY/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
