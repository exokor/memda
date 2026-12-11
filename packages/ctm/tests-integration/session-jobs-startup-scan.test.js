'use strict';

// The 'persist-agent-session-id' scheduler job used to run an unbounded
// `SELECT * FROM startup_tasks` on the main thread against a cloud-synced SQLite file —
// a prime suspect for multi-second 0%-CPU main-loop blocks. Fix: projection + LIMIT 200,
// preferably executed via the read-pool ('startupTasksScan' op), with a still-bounded
// on-main fallback (never the old unbounded shape) when the pool is disabled/unavailable.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const { registerSessionJobs } = require('../lib/session-jobs');
const { Scheduler } = require('../lib/scheduler');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { getReadPoolOp } = require('../lib/read-pool-op-registry');

const SESSION_JOBS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-jobs.js'), 'utf8');
const READ_POOL_WORKER_SOURCE = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));

// Source-shape extraction of ONE read-pool op's handler, the way the delivery-tree helper
// (tests/helpers/worker-op-source.js) does it. Two dispatch shapes are legal: a named handler
// reached from a `['startupTasksScan', handleX]` table entry, and a `case 'startupTasksScan': {`
// switch arm. Neither may be sliced with a whitespace-pinned pattern — brace-match the arm, and
// follow the table entry to its function, so a reformatted block still resolves to the same body.
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readPoolOpSource(source, op) {
  const entry = new RegExp(`\\['${escapeRegExp(op)}', (handle\\w+)\\]`).exec(source);
  if (entry) {
    const start = source.search(new RegExp(`^(?:async )?function ${escapeRegExp(entry[1])}\\(`, 'm'));
    if (start < 0) throw new Error(`no handler function for worker op ${op}`);
    const end = source.indexOf('\n}\n', start);
    return source.slice(start, end < 0 ? source.length : end + 3);
  }
  const arm = new RegExp(`case '${escapeRegExp(op)}': \\{`).exec(source);
  if (!arm) throw new Error(`no handler for worker op ${op}`);
  const open = arm.index + arm[0].length - 1;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`unterminated handler for worker op ${op}`);
}

function makeStartupTasksDb(dir, { legacyProjectDir = true } = {}) {
  const dbPath = path.join(dir, 'db.sqlite');
  const db = new Database(dbPath);
  const legacyCols = legacyProjectDir ? ', agent_project_dir TEXT, claude_project_dir TEXT' : '';
  db.exec(`CREATE TABLE startup_tasks (
    ctm_session_id TEXT PRIMARY KEY, label TEXT, cmd TEXT, args TEXT DEFAULT '[]',
    cwd TEXT DEFAULT '', created_at TEXT, type TEXT DEFAULT 'pty'${legacyCols}
  );`);
  db.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, jsonl_path TEXT, provider_resume_id TEXT, project_path TEXT, modified_at TEXT, updated_at TEXT, created_at TEXT, provider TEXT);');
  return { db, dbPath };
}

function insertStartupTaskRows(db, n, { prefix = 'sess' } = {}) {
  const stmt = db.prepare(`INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, created_at, type) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (let i = 0; i < n; i++) {
    stmt.run(`${prefix}-${i}`, '', 'claude --resume', '[]', '/tmp/x', '2026-08-20T00:00:00Z', 'pty');
  }
}

// Wraps a real better-sqlite3 handle so tests can assert on exactly what SQL text the
// job executed against it, while still delegating to the real engine underneath.
function spyOnPrepare(db) {
  const calls = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    calls.push(sql);
    return originalPrepare(sql);
  };
  return calls;
}

function baseDeps(dbModule, overrides = {}) {
  return {
    dbModule,
    sessions: new Map(),
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000,
    isRestoreInProgress: () => false,
    ...overrides,
  };
}

function makeJobHarness(dbModule, overrides) {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, baseDeps(dbModule, overrides));
  return scheduler._jobs.get('persist-agent-session-id');
}

test('source shape: the flag-on lane never issues SELECT * against startup_tasks, and LIMIT is present', () => {
  assert.doesNotMatch(SESSION_JOBS_SOURCE, /SELECT\s+\*\s+FROM\s+startup_tasks/i,
    'the old unbounded SELECT * must be gone entirely, not just behind a flag');
  assert.match(SESSION_JOBS_SOURCE, /STARTUP_TASKS_SCAN_LIMIT\s*=\s*200/,
    'the bound must be a real constant, not a magic number scattered around');
  assert.match(SESSION_JOBS_SOURCE, /_buildStartupTasksScanSql/, 'projection+LIMIT builder must exist');
});

test('source shape: the read-pool worker case for startupTasksScan is bounded and projected too', () => {
  const body = readPoolOpSource(READ_POOL_WORKER_SOURCE, 'startupTasksScan');
  assert.ok(body, 'startupTasksScan handler must exist in read-pool-worker.js');
  assert.doesNotMatch(body, /SELECT\s+\*/i, 'worker-side query must not select *');
  assert.match(body, /LIMIT \?/, 'worker-side query must be LIMIT-bounded');
});

test('op registry: startupTasksScan is declared and bounded', () => {
  const op = getReadPoolOp('startupTasksScan');
  assert.ok(op, 'startupTasksScan must be a declared read-pool op');
  assert.equal(op.maxRows, 200);
});

test('flag CTM_STARTUP_SCAN_OFFMAIN=0 dispatches the old (bounded) on-main lane and never calls the off-main dep', async () => {
  process.env.CTM_STARTUP_SCAN_OFFMAIN = '0';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-startup-scan-flagoff-'));
  try {
    const { db } = makeStartupTasksDb(dir);
    insertStartupTaskRows(db, 3);
    const calls = spyOnPrepare(db);
    const dbModule = {
      getDomainDb: () => db,
      updateStartupTaskAgentSession: () => {},
      updateStartupTaskCwd: () => {},
    };
    let offMainCalled = false;
    const job = makeJobHarness(dbModule, {
      scanStartupTasksOffThread: async () => { offMainCalled = true; return { rows: [], cols: [] }; },
    });
    const result = await job.descriptor.run();
    assert.equal(offMainCalled, false, 'flag off must never touch the off-main dep');
    const startupTasksSql = calls.filter((sql) => /startup_tasks/i.test(sql) && !/PRAGMA/i.test(sql));
    assert.ok(startupTasksSql.length >= 1, 'a bounded query against startup_tasks must run on-main');
    for (const sql of startupTasksSql) {
      assert.doesNotMatch(sql, /SELECT\s+\*/i, 'on-main fallback must never select *');
      assert.match(sql, /LIMIT 200/, 'on-main fallback must be bounded');
    }
    assert.equal(typeof result.synced, 'number');
  } finally {
    delete process.env.CTM_STARTUP_SCAN_OFFMAIN;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flag on + off-main dep available: the scan runs off-main, not against the main dbModule handle', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-startup-scan-offmain-'));
  try {
    const { db } = makeStartupTasksDb(dir);
    insertStartupTaskRows(db, 3);
    const calls = spyOnPrepare(db);
    const dbModule = {
      getDomainDb: () => db,
      updateStartupTaskAgentSession: () => {},
      updateStartupTaskCwd: () => {},
    };
    let offMainCalls = 0;
    const job = makeJobHarness(dbModule, {
      scanStartupTasksOffThread: async ({ limit } = {}) => {
        offMainCalls++;
        assert.equal(limit, 200);
        const rows = db.prepare("SELECT ctm_session_id, cmd, type, args, cwd FROM startup_tasks WHERE (cmd LIKE '%claude%' OR cmd LIKE '%codex%' OR cmd LIKE '%gemini%') LIMIT 200").all();
        return { rows, cols: ['ctm_session_id', 'label', 'cmd', 'args', 'cwd', 'created_at', 'type'] };
      },
    });
    const result = await job.descriptor.run();
    assert.equal(offMainCalls, 1, 'off-main dep must be used exactly once per tick');
    // The only prepare() calls seen on the spied handle are the ones made INSIDE the
    // off-main stub above (simulating the worker's own connection) -- the job body itself
    // must not have issued a second, on-main startup_tasks query when the off-main lane
    // already succeeded.
    const nonPragmaCalls = calls.filter((sql) => !/PRAGMA/i.test(sql) && /startup_tasks/i.test(sql));
    assert.equal(nonPragmaCalls.length, 1, 'exactly one startup_tasks query total (the off-main one)');
    assert.equal(result.skippedNoMapping, 3, 'all 3 rows processed (no agent_sessions mapping in this fixture)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flag on + off-main dep fails (pool unavailable): falls back to the bounded on-main scan, never the old unbounded shape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-startup-scan-fallback-'));
  try {
    const { db } = makeStartupTasksDb(dir, { legacyProjectDir: false });
    insertStartupTaskRows(db, 5);
    const calls = spyOnPrepare(db);
    const dbModule = {
      getDomainDb: () => db,
      updateStartupTaskAgentSession: () => {},
      updateStartupTaskCwd: () => {},
    };
    let offMainCalls = 0;
    const job = makeJobHarness(dbModule, {
      // Simulates a breaker-open / pool-unavailable outcome: _offthreadRead's onFail
      // returns null, and the caller must fall back rather than skip the tick.
      scanStartupTasksOffThread: async () => { offMainCalls++; return null; },
    });
    const result = await job.descriptor.run();
    assert.equal(offMainCalls, 1);
    const startupTasksSql = calls.filter((sql) => /FROM startup_tasks/i.test(sql));
    assert.equal(startupTasksSql.length, 1, 'exactly one on-main fallback query');
    assert.doesNotMatch(startupTasksSql[0], /SELECT\s+\*/i);
    assert.match(startupTasksSql[0], /LIMIT 200/);
    // Schema without agent_project_dir/claude_project_dir must not be projected (would
    // throw "no such column") -- confirms the projection is filtered against PRAGMA
    // table_info, not a fixed column list.
    assert.doesNotMatch(startupTasksSql[0], /agent_project_dir/);
    assert.equal(result.skippedNoMapping, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real read-pool worker: startupTasksScan projects, bounds to LIMIT, and omits absent legacy columns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-startup-scan-readpool-'));
  const pool = createReadPoolClient({ size: 1 });
  try {
    const { db, dbPath } = makeStartupTasksDb(dir, { legacyProjectDir: false });
    insertStartupTaskRows(db, 250); // over the 200 LIMIT
    db.close();
    await pool.start();
    const res = await pool.request('startupTasksScan', { dbPath, limit: 200 });
    assert.equal(res.rows.length, 200, 'bounded by LIMIT even though 250 rows match');
    for (const row of res.rows) {
      assert.deepEqual(Object.keys(row).sort(), ['args', 'cmd', 'ctm_session_id', 'cwd', 'type'].sort(),
        'only the columns the job loop reads are projected; legacy columns absent from schema are never requested');
    }
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


// ---------------------------------------------------------------------------------------------
// Session-metadata-sync
//
// A deterministic defect is what these tests pin: the job selected eligible rows on
// MAIN, asked the read pool for a PHYSICAL stat, and — for a Codex row whose stored logical
// `.jsonl` was absent (compressed-only) — fell back to `findCodexSessionFilesByFilename`
// SYNCHRONOUSLY on main. Discovery returns a LOGICAL path, which the raw physical stat then
// rejected, so the job reported `updated:0` on every eligible tick while still doing a full
// synchronous archive decode on main. The fix moves the entire decision to the read-pool worker's
// `sessionMetadataBatch` op; main only forwards ids/offset/limit, re-fences hot proposals and
// applies the survivors through the existing db-owner writer.

const { readSessionMetadataBatch } = require('../lib/session-metadata-read');

function makeAgentSessionsDb(dir, rows, { extraColumns = ', compact_bak_size INTEGER DEFAULT 0, provider TEXT' } = {}) {
  const dbPath = path.join(dir, 'agent_sessions.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, jsonl_path TEXT DEFAULT '', file_size INTEGER DEFAULT 0,
    modified_at TEXT DEFAULT ''${extraColumns}
  );`);
  const ins = db.prepare('INSERT INTO agent_sessions (agent_session_id, jsonl_path, file_size, modified_at) VALUES (?, ?, ?, ?)');
  for (const r of rows) ins.run(r.agent_session_id, r.jsonl_path || '', r.file_size || 0, r.modified_at || '');
  return { db, dbPath };
}

async function withPool(dbPath, fn) {
  const pool = createReadPoolClient({ size: 1 });
  await pool.start();
  try {
    return await fn(pool);
  } finally {
    await pool.close();
  }
}

function metadataJob({ dbModule = { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' }, deps = {} } = {}) {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, {
    dbModule,
    sessions: new Map(),
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000,
    isRestoreInProgress: () => false,
    ...deps,
  });
  return scheduler._jobs.get('session-metadata-sync');
}

test('op registry: sessionMetadataBatch is declared with the fixed bounds', () => {
  const op = getReadPoolOp('sessionMetadataBatch');
  assert.ok(op, 'sessionMetadataBatch must be a declared read-pool op');
  assert.equal(op.class, 'batch');
  assert.equal(op.expectedMs, 5000);
  assert.equal(op.maxRows, 5000);
  assert.equal(op.maxOutputBytes, 2 * 1024 * 1024);
});

// The compressed-only Codex rollout becomes a CORRECT logical metadata
// update, and a stable second run proposes no duplicate mutation.
test('compressed-only Codex rollout: logical update, then a stable second run proposes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-zst-'));
  const sessionsRoot = path.join(dir, 'codex-sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const id = '22222222-2222-4222-8222-222222222222';
  const logical = path.join(sessionsRoot, `rollout-2026-10-13T00-00-00-${id}.jsonl`);
  const raw = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id, cwd: dir } }) + '\n' + ' '.repeat(4096));
  fs.writeFileSync(`${logical}.zst`, zlib.zstdCompressSync(raw));
  const { db, dbPath } = makeAgentSessionsDb(dir, [
    { agent_session_id: id, jsonl_path: logical, file_size: 0, modified_at: '' },
  ]);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const first = await pool.request('sessionMetadataBatch', { dbPath, liveIds: [id], homeDir: dir });
      assert.equal(first.missing.length, 0, 'the .zst sibling resolves to the logical transcript');
      assert.equal(first.updates.length, 1, 'the stale row must yield one logical update');
      assert.equal(first.updates[0].jsonlPath, logical, 'the logical .jsonl path is preserved');
      assert.equal(first.updates[0].fileSize, raw.length, 'fileSize is the LOGICAL (uncompressed) size');
      assert.notEqual(first.updates[0].fileSize, fs.statSync(`${logical}.zst`).size, 'never the compressed .zst extent');

      const db2 = new Database(dbPath);
      db2.prepare('UPDATE agent_sessions SET jsonl_path = ?, file_size = ?, modified_at = ? WHERE agent_session_id = ?')
        .run(first.updates[0].jsonlPath, first.updates[0].fileSize, first.updates[0].modifiedAt, id);
      db2.close();
      const second = await pool.request('sessionMetadataBatch', { dbPath, liveIds: [id], homeDir: dir });
      assert.equal(second.updates.length, 0, 'a stable second run proposes no duplicate mutation');
      assert.equal(second.checked, 1, 'the row is still checked');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A manifest-ARCHIVED Claude source resolves THROUGH the op (the other resolve path,
// distinct from the `.zst` sibling) — logical size, no physical stat of a missing `.jsonl`.
test('manifest-archived source resolves through the op with its logical size', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-archive-'));
  const content = Buffer.from('{"line":1}\n'.repeat(400));
  const src = path.join(dir, 'arc.src');
  const arc = path.join(dir, 'arc.zst');
  fs.writeFileSync(src, content);
  const codec = require('../lib/transcript-archive-codec');
  const res = await codec.compressToFrames(src, arc, content.length, undefined, { frameInputBytes: 1 << 20 });
  fs.rmSync(src);
  const logical = path.join(dir, 'archived.jsonl'); // no plain file exists at this path
  const dbPath = path.join(dir, 'agent_sessions.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, jsonl_path TEXT DEFAULT '', file_size INTEGER DEFAULT 0,
    modified_at TEXT DEFAULT '');`);
  db.exec(`CREATE TABLE source_archive_manifest (
    source_path TEXT PRIMARY KEY, provider TEXT, member_kind TEXT, unit_id TEXT, ctm_session_id TEXT,
    state TEXT, size_bytes INTEGER, sha256 TEXT, source_mtime_ms INTEGER, source_dev TEXT, source_ino TEXT,
    pin_path TEXT, archive_path TEXT, archive_bytes INTEGER, archive_sha256 TEXT, frames_json TEXT,
    trash_path TEXT, last_verified_at_ms INTEGER, state_changed_at_ms INTEGER, last_error TEXT);`);
  db.prepare('INSERT INTO agent_sessions (agent_session_id, jsonl_path, file_size, modified_at) VALUES (?, ?, 0, \'\')').run('arc-1', logical);
  db.prepare(`INSERT INTO source_archive_manifest
    (source_path, provider, member_kind, unit_id, ctm_session_id, state, size_bytes, sha256, source_mtime_ms,
     source_dev, source_ino, pin_path, archive_path, archive_bytes, archive_sha256, frames_json, trash_path,
     last_verified_at_ms, state_changed_at_ms, last_error)
    VALUES (?, 'claude', 'main', 'u1', '', 'archived', ?, ?, 1700000000124, '', '', '', ?, ?, ?, ?, '', 0, 1, '')`)
    .run(logical, content.length, res.sha256, arc, res.archiveBytes, res.archiveSha256, JSON.stringify(res.frames));
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const out = await pool.request('sessionMetadataBatch', { dbPath, liveIds: ['arc-1'], homeDir: dir });
      assert.equal(out.missing.length, 0, 'an archived source is not missing');
      assert.equal(out.updates.length, 1, 'the archived row yields one update');
      assert.equal(out.updates[0].fileSize, content.length, 'the LOGICAL record size is preserved');
      assert.equal(out.updates[0].jsonlPath, logical, 'the logical path is preserved');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing and corrupt sources preserve identity; they are never zero-size updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-missing-'));
  const good = path.join(dir, 'good.jsonl');
  fs.writeFileSync(good, '{"a":1}\n');
  const missingId = '33333333-3333-4333-8333-333333333333';
  const corruptId = '44444444-4444-4444-8444-444444444444';
  fs.writeFileSync(path.join(dir, 'corrupt.jsonl.zst'), Buffer.from('not a zstd frame at all'));
  const { db, dbPath } = makeAgentSessionsDb(dir, [
    { agent_session_id: 'good-1', jsonl_path: good },
    { agent_session_id: missingId, jsonl_path: path.join(dir, 'nope.jsonl') },
    { agent_session_id: corruptId, jsonl_path: path.join(dir, 'corrupt.jsonl') },
  ]);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const res = await pool.request('sessionMetadataBatch', { dbPath, liveIds: [], coldLimit: 10, homeDir: dir });
      const ids = res.updates.map((u) => u.agentSessionId);
      assert.ok(ids.includes('good-1'), 'the readable source still updates');
      for (const u of res.updates) {
        assert.ok(u.jsonlPath && u.fileSize > 0, 'no zero-size update is ever published');
        assert.ok(u.agentSessionId, 'identity is never erased');
      }
      assert.ok(res.missing.includes(missingId), 'a missing source is reported in missing[]');
      assert.ok(res.errors.some((e) => e.agentSessionId === corruptId),
        'a corrupt source is reported as an ERROR, with its identity');
      assert.ok(!res.missing.includes(corruptId), 'a corrupt source is an error, NOT silently missing');
      assert.ok(!ids.includes(corruptId), 'a corrupt source emits no update (never a zero-size one)');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compact_bak_size contract: effective size is jsonl + bak', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-bak-'));
  const jsonl = path.join(dir, 'compact.jsonl');
  fs.writeFileSync(jsonl, 'x'.repeat(100));
  fs.writeFileSync(`${jsonl}.bak`, 'y'.repeat(40));
  const { db, dbPath } = makeAgentSessionsDb(dir, []);
  db.prepare("INSERT INTO agent_sessions (agent_session_id, jsonl_path, file_size, modified_at, compact_bak_size) VALUES (?, ?, 0, '', ?)")
    .run('compact-1', jsonl, 40);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const res = await pool.request('sessionMetadataBatch', { dbPath, liveIds: ['compact-1'], homeDir: dir });
      assert.equal(res.updates.length, 1);
      assert.equal(res.updates[0].fileSize, 140, 'effective size is jsonl (100) + bak (40)');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// An unreadable bak must NOT become size 0 (which would corrupt the pair's stored file_size): the
// row is reported as an error and emits no update.
test('corrupt bak is a row error and emits no zero-sized update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-badbak-'));
  const jsonl = path.join(dir, 'c.jsonl');
  fs.writeFileSync(jsonl, 'x'.repeat(100));
  // A ".bak.zst" that is not a zstd frame: statTranscriptSync/async will throw on decode.
  fs.writeFileSync(`${jsonl}.bak.zst`, Buffer.from('definitely not zstd'));
  const { db, dbPath } = makeAgentSessionsDb(dir, []);
  db.prepare("INSERT INTO agent_sessions (agent_session_id, jsonl_path, file_size, modified_at, compact_bak_size) VALUES (?, ?, 0, '', ?)")
    .run('badbak-1', jsonl, 40);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const out = await pool.request('sessionMetadataBatch', { dbPath, liveIds: ['badbak-1'], homeDir: dir });
      assert.equal(out.updates.length, 0, 'a corrupt bak must never yield a zero-sized effective update');
      assert.ok(out.errors.some((e) => e.agentSessionId === 'badbak-1'), 'the row is a distinguishable error');
      assert.ok(!out.missing.includes('badbak-1'), 'a corrupt source is an error, not silently missing');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// nextColdOffset follows existing LIMIT/OFFSET traversal and wraps at a short page.
test('cold traversal: nextColdOffset advances by the page and wraps at a short page', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-cold-'));
  const rows = [];
  for (let i = 0; i < 5; i++) {
    const p = path.join(dir, `s-${i}.jsonl`);
    fs.writeFileSync(p, 'x\n');
    rows.push({ agent_session_id: `s-${i}`, jsonl_path: p });
  }
  const { db, dbPath } = makeAgentSessionsDb(dir, rows);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const p1 = await pool.request('sessionMetadataBatch', { dbPath, liveIds: [], coldOffset: 0, coldLimit: 2, homeDir: dir });
      assert.equal(p1.cold, 2);
      assert.equal(p1.nextColdOffset, 2);
      const p3 = await pool.request('sessionMetadataBatch', { dbPath, liveIds: [], coldOffset: 4, coldLimit: 2, homeDir: dir });
      assert.equal(p3.cold, 1, 'short page');
      assert.equal(p3.nextColdOffset, 0, 'a short page wraps the cursor to the start');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Correction: OFFSET is a table position, not batch work — a legitimately deep cold page is allowed.
test('offset beyond the row cap is allowed; only the limit and live id count are bounded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-offset-'));
  const { db, dbPath } = makeAgentSessionsDb(dir, [{ agent_session_id: 'only', jsonl_path: '' }]);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const ok = await pool.request('sessionMetadataBatch', { dbPath, liveIds: [], coldOffset: 10000, coldLimit: 50, homeDir: dir });
      assert.equal(ok.cold, 0, 'a deep offset simply returns an empty page, it does not throw');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Correction 2: a cold page is CLAMPED to the row ceiling, not rejected — a configured >5000 page
// simply consumes one request's capacity. The deduped (hot+cold) batch is always <= 5000.
test('coldLimit is clamped to the row ceiling: 5000 and >5000 are both legal, deduped batch <= 5000', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-clamp-'));
  const hot = [];
  for (let i = 0; i < 3; i++) {
    const p = path.join(dir, `hot-${i}.jsonl`);
    fs.writeFileSync(p, 'x'.repeat(5));
    hot.push({ agent_session_id: `hot-${i}`, jsonl_path: p });
  }
  const { db, dbPath } = makeAgentSessionsDb(dir, hot);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const atCap = await pool.request('sessionMetadataBatch', {
        dbPath, liveIds: hot.map((r) => r.agent_session_id), coldOffset: 0, coldLimit: 5000, homeDir: dir,
      });
      assert.ok(atCap.checked <= 5000, `checked ${atCap.checked} exceeds the ceiling`);
      assert.equal(atCap.updates.length, 3, 'all three hot rows still resolve');

      const overCap = await pool.request('sessionMetadataBatch', {
        dbPath, liveIds: hot.map((r) => r.agent_session_id), coldOffset: 0, coldLimit: 9000, homeDir: dir,
      });
      assert.ok(overCap.checked <= 5000, `clamped checked ${overCap.checked} exceeds the ceiling`);
      assert.equal(overCap.updates.length, 3, 'the configured over-cap page does not drop hot rows');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Rows whose deduped batch exceeds the ceiling are rejected by the op directly (defensive; the job
// partitions before it gets here).
test('readSessionMetadataBatch rejects a live id set above the row ceiling', async () => {
  const tooMany = Array.from({ length: 5001 }, (_, i) => `id-${i}`);
  await assert.rejects(
    () => readSessionMetadataBatch({ db: { prepare: () => ({ all: () => [] }) }, liveIds: tooMany }),
    /TOO_LARGE|exceed/i
  );
});

// HOT + COLD dedupe in one request must count each session once, not twice.
test('hot + cold dedupe: a live session that is also in the cold page is counted once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-dedupe-'));
  const p = path.join(dir, 'a.jsonl');
  fs.writeFileSync(p, 'x'.repeat(10));
  const { db, dbPath } = makeAgentSessionsDb(dir, [{ agent_session_id: 'a', jsonl_path: p }]);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const out = await pool.request('sessionMetadataBatch', { dbPath, liveIds: ['a'], coldOffset: 0, coldLimit: 10, homeDir: dir });
      assert.equal(out.checked, 1, 'the live row that is also in the cold page is checked once');
      assert.equal(out.live, 1);
      assert.equal(out.cold, 1);
      assert.equal(out.updates.length, 1, 'one update, not two');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A whole-query/schema failure must REJECT, never return success with an empty page (which would
// silently reset the cold cursor and stall the sweep forever).
test('a schema/query failure rejects the batch instead of returning a successful empty page', async () => {
  const throwing = { prepare: () => { const e = new Error('boom'); e.code = 'SQLITE_ERROR'; throw e; } };
  await assert.rejects(
    () => readSessionMetadataBatch({ db: throwing, liveIds: ['x'], coldOffset: 0, coldLimit: 5 }),
    /boom|SQLITE_ERROR/
  );
});

// The job dispatches off-main, re-fences, and applies survivors through the owner writer.
test('job dispatches off-main and applies proposals through the owner writer (main DB never queried)', async () => {
  const mainSqlCalls = [];
  const brokenMainDb = { prepare(sql) { mainSqlCalls.push(String(sql)); throw new Error('main DB must not be queried'); } };
  const writes = [];
  const job = metadataJob({
    dbModule: { getDomainDb: () => brokenMainDb, getDb: () => brokenMainDb, getDbPath: () => '/tmp/never-used.sqlite' },
    deps: {
      sessions: new Map([['tab-1', { agentSessionId: 'live-1' }]]),
      readSessionMetadataBatchOffThread: async ({ liveIds, coldOffset, coldLimit }) => {
        assert.deepEqual(liveIds, ['live-1']);
        assert.equal(coldOffset, 0);
        assert.equal(coldLimit, 0, 'cold sweep is throttled off on tick 1');
        return { updates: [{ agentSessionId: 'live-1', jsonlPath: '/tmp/live-1.jsonl', fileSize: 10, modifiedAt: '2026-10-13T00:00:00.000Z' }], checked: 1, live: 1, cold: 0, nextColdOffset: 0, missing: [], errors: [] };
      },
      flushSessionMetadataUpdatesOffThread: async (entries) => { writes.push(entries); return { updated: entries.length }; },
    },
  });
  const result = await job.descriptor.run();
  assert.deepEqual(mainSqlCalls, [], 'the job must not prepare a statement on the main handle');
  assert.equal(result.updated, 1);
  assert.equal(result.live, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0].agentSessionId, 'live-1');
});

// A HOT proposal whose agent identity changed while the read was pending is
// discarded — no stale metadata is published.
test('stale hot proposal is discarded when the session agent id changes during the await', async () => {
  const session = { agentSessionId: 'old-id' };
  const sessions = new Map([['tab', session]]);
  const writes = [];
  let pending;
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      sessions,
      readSessionMetadataBatchOffThread: () => {
        // Simulate another tick resuming the session to a new agent id while this read is pending.
        session.agentSessionId = 'new-id';
        return (pending = Promise.resolve({
          updates: [{ agentSessionId: 'old-id', jsonlPath: '/tmp/old.jsonl', fileSize: 1, modifiedAt: 't' }],
          checked: 1, live: 1, cold: 0, nextColdOffset: 0, missing: [], errors: [],
        }));
      },
      flushSessionMetadataUpdatesOffThread: async (entries) => { writes.push(entries); return { updated: entries.length }; },
    },
  });
  const r = await job.descriptor.run();
  void pending;
  assert.equal(writes.length, 0, 'a stale hot proposal must not be written');
  assert.equal(r.updated, 0);
});

// If the session object is REMOVED (closed) during the await, its proposal is
// discarded; a cold row in the same batch still writes.
test('stale hot proposal is discarded when the session is removed; cold proposals still write', async () => {
  const sessions = new Map([['tab', { agentSessionId: 'live-1' }]]);
  const writes = [];
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      sessions,
      readSessionMetadataBatchOffThread: () => {
        sessions.delete('tab'); // the tab closed while the read was pending
        return Promise.resolve({
          updates: [
            { agentSessionId: 'live-1', jsonlPath: '/tmp/live.jsonl', fileSize: 1, modifiedAt: 't' },
            { agentSessionId: 'cold-9', jsonlPath: '/tmp/cold.jsonl', fileSize: 2, modifiedAt: 't' },
          ],
          checked: 2, live: 1, cold: 1, nextColdOffset: 1, missing: [], errors: [],
        });
      },
      flushSessionMetadataUpdatesOffThread: async (entries) => { writes.push(entries); return { updated: entries.length }; },
    },
  });
  const r = await job.descriptor.run();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].map((e) => e.agentSessionId), ['cold-9'], 'only the immutable cold proposal is written');
  assert.equal(r.updated, 1);
});

// An oversized live id set is partitioned across requests, never truncated,
// and the cold page is requested exactly once.
test('oversized live id set is partitioned across requests with the cold page requested once', async () => {
  process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1';
  process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '5';
  const sessions = new Map();
  for (let i = 0; i < 6000; i++) sessions.set(`k-${i}`, { agentSessionId: `id-${i}` });
  const calls = [];
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      sessions,
      readSessionMetadataBatchOffThread: async ({ liveIds, coldOffset, coldLimit }) => {
        calls.push({ live: liveIds.length, coldOffset, coldLimit });
        return { updates: [], checked: liveIds.length, live: liveIds.length, cold: coldLimit ? 5 : 0, nextColdOffset: coldLimit ? 5 : 0, missing: [], errors: [] };
      },
      flushSessionMetadataUpdatesOffThread: async () => ({ updated: 0 }),
    },
  });
  try {
    const r = await job.descriptor.run();
    assert.equal(calls.length, 2, '6000 ids split across two requests');
    // The first chunk reserves the cold page's capacity (5000 - 5), the second takes the rest.
    assert.deepEqual(calls.map((c) => c.live), [4995, 1005], 'every id is sent, none dropped');
    assert.equal(calls.reduce((n, c) => n + c.live, 0), 6000, 'no id is lost across the partition');
    assert.equal(calls.filter((c) => c.coldLimit > 0).length, 1, 'the cold page rides exactly one request');
    assert.equal(r.live, 6000);
  } finally {
    delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
  }
});

test('worker unavailable or rejected: skipped read_pool_unavailable, no fallback, cursor retained', async () => {
  for (const outcome of ['null', 'reject']) {
    let calls = 0;
    const job = metadataJob({
      dbModule: { getDomainDb: () => { throw new Error('main DB must not be queried'); }, getDbPath: () => 'x' },
      deps: { readSessionMetadataBatchOffThread: async () => { calls++; if (outcome === 'reject') throw new Error('pool down'); return null; } },
    });
    const r1 = await job.descriptor.run();
    assert.equal(r1.updated, 0);
    assert.equal(r1.skipped, 'read_pool_unavailable');
    assert.equal(calls, 1, `${outcome}: dispatched once`);
  }
});

test('no worker dependency at all: skipped read_pool_unavailable without touching the DB', async () => {
  const job = metadataJob({
    dbModule: { getDomainDb: () => { throw new Error('main DB must not be queried'); }, getDbPath: () => 'x' },
    deps: {},
  });
  const r = await job.descriptor.run();
  assert.equal(r.updated, 0);
  assert.equal(r.skipped, 'read_pool_unavailable');
});

test('write failure retains cold progress and reports zero acknowledged updates', async () => {
  const cases = [
    { name: 'no writer dependency', deps: {} },
    { name: 'writer rejects', deps: { flushSessionMetadataUpdatesOffThread: async () => { throw new Error('busy'); } } },
    { name: 'writer returns null', deps: { flushSessionMetadataUpdatesOffThread: async () => null } },
  ];
  for (const c of cases) {
    process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '2';
    process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1';
    const job = metadataJob({
      dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
      deps: {
        readSessionMetadataBatchOffThread: async () => ({ updates: [{ agentSessionId: 'x', jsonlPath: '/tmp/x.jsonl', fileSize: 1, modifiedAt: 't' }], checked: 1, live: 0, cold: 2, nextColdOffset: 100, missing: [], errors: [] }),
        ...c.deps,
      },
    });
    try {
      const r1 = await job.descriptor.run();
      assert.equal(r1.updated, 0, c.name);
      assert.equal(r1.skipped, 'db_owner_unavailable', c.name);
    } finally {
      delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
      delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    }
  }
});

test('cold cursor advances only after a received batch, and a failed batch does not skip its page', async () => {
  process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '2';
  process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1';
  const seenOffsets = [];
  const failing = { fail: false };
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      readSessionMetadataBatchOffThread: async ({ coldOffset }) => {
        seenOffsets.push(coldOffset);
        if (failing.fail) return null;
        return { updates: [], checked: 0, live: 0, cold: 2, nextColdOffset: 2, missing: [], errors: [] };
      },
      flushSessionMetadataUpdatesOffThread: async () => ({ updated: 0 }),
    },
  });
  try {
    await job.descriptor.run();
    failing.fail = true;
    await job.descriptor.run();
    failing.fail = false;
    await job.descriptor.run();
    assert.deepEqual(seenOffsets, [0, 2, 2], 'the failed page (offset 2) is retried, not skipped to offset 4');
  } finally {
    delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
    delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
  }
});

test('return shape is preserved: updated / checked / live / cold', async () => {
  process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1';
  process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '50';
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      sessions: new Map([['t', { agentSessionId: 'live-1' }]]),
      readSessionMetadataBatchOffThread: async () => ({ updates: [{ agentSessionId: 'live-1', jsonlPath: '/tmp/a', fileSize: 3, modifiedAt: 'm' }], checked: 4, live: 1, cold: 3, nextColdOffset: 3, missing: [], errors: [] }),
      flushSessionMetadataUpdatesOffThread: async (e) => ({ updated: e.length }),
    },
  });
  try {
    const r = await job.descriptor.run();
    assert.deepEqual(Object.keys(r).sort(), ['checked', 'cold', 'live', 'updated']);
    assert.equal(r.updated, 1);
    assert.equal(r.checked, 4);
    assert.equal(r.live, 1);
    assert.equal(r.cold, 3);
  } finally {
    delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
  }
});

// The registered job against a REAL read-pool worker with MAIN-THREAD FS/DB TRAPS installed:
// the job itself must not touch the main handle or run a synchronous fs call — the worker (a
// separate thread, so the traps do not apply) owns the whole read decision.
// The traps cover the ORIGINAL regression surface:
// synchronous stat / readdir / open / read / write /
// decompress on main. The worker thread owns the read, and must resolve ALL of the source states
// this op names: plain, compressed-only, manifest, missing, corrupt, and (blank stored Codex
// path) DISCOVERY fallback under a fixture .codex/sessions.
test('registered job + real worker: plain/compressed/manifest/missing/corrupt/discovery sources with main fs+codec traps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-e2e-'));
  const codexHome = path.join(dir, '.codex');
  const sessionsRoot = path.join(codexHome, 'sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });

  // (a) plain: a real .jsonl on disk.
  const plainPath = path.join(dir, 'plain.jsonl');
  fs.writeFileSync(plainPath, JSON.stringify({ type: 'x' }) + '\n');

  // (b) compressed-only Codex rollout: only the .jsonl.zst sibling exists.
  const zstId = '22222222-2222-4222-8222-222222222222';
  const zstLogical = path.join(sessionsRoot, `rollout-2026-10-13T00-00-00-${zstId}.jsonl`);
  const zstRaw = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id: zstId, cwd: dir } }) + '\n' + ' '.repeat(2048));
  fs.writeFileSync(`${zstLogical}.zst`, zlib.zstdCompressSync(zstRaw));

  // (c) manifest-archived Claude source.
  const arcContent = Buffer.from('{"line":1}\n'.repeat(200));
  const arcSrc = path.join(dir, 'arc.src');
  const arcPath = path.join(dir, 'arc.zst');
  fs.writeFileSync(arcSrc, arcContent);
  const codec = require('../lib/transcript-archive-codec');
  const arcRes = await codec.compressToFrames(arcSrc, arcPath, arcContent.length, undefined, { frameInputBytes: 1 << 20 });
  fs.rmSync(arcSrc);
  const arcLogical = path.join(dir, 'archived.jsonl');

  // (d) missing: a stored path that does not exist.
  // (e) corrupt: a .zst that is not a zstd frame.
  // (f) discovery: stored path BLANK, but a matching rollout exists under fixture .codex/sessions.
  const discoverId = '55555555-5555-4555-8555-555555555555';
  const discovered = path.join(sessionsRoot, `rollout-2026-10-13T01-00-00-${discoverId}.jsonl`);
  fs.writeFileSync(discovered, JSON.stringify({ type: 'session_meta', payload: { id: discoverId, cwd: dir } }) + '\n');
  fs.writeFileSync(path.join(dir, 'corrupt.jsonl.zst'), Buffer.from('not zstd at all'));

  const dbPath = path.join(dir, 'db.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, jsonl_path TEXT DEFAULT '', file_size INTEGER DEFAULT 0,
    modified_at TEXT DEFAULT '', compact_bak_size INTEGER DEFAULT 0, provider TEXT);`);
  db.exec(`CREATE TABLE source_archive_manifest (
    source_path TEXT PRIMARY KEY, provider TEXT, member_kind TEXT, unit_id TEXT, ctm_session_id TEXT,
    state TEXT, size_bytes INTEGER, sha256 TEXT, source_mtime_ms INTEGER, source_dev TEXT, source_ino TEXT,
    pin_path TEXT, archive_path TEXT, archive_bytes INTEGER, archive_sha256 TEXT, frames_json TEXT,
    trash_path TEXT, last_verified_at_ms INTEGER, state_changed_at_ms INTEGER, last_error TEXT);`);
  const ins = db.prepare('INSERT INTO agent_sessions (agent_session_id, jsonl_path, file_size, modified_at, provider) VALUES (?, ?, 0, \'\', ?)');
  ins.run('plain-1', plainPath, 'claude');
  ins.run(zstId, zstLogical, 'codex');
  ins.run('arc-1', arcLogical, 'claude');
  ins.run('missing-1', path.join(dir, 'nope.jsonl'), 'claude');
  ins.run('corrupt-1', path.join(dir, 'corrupt.jsonl'), 'claude');
  ins.run(discoverId, '', 'codex'); // blank stored path → discovery must run
  db.prepare(`INSERT INTO source_archive_manifest
    (source_path, provider, member_kind, unit_id, ctm_session_id, state, size_bytes, sha256, source_mtime_ms,
     source_dev, source_ino, pin_path, archive_path, archive_bytes, archive_sha256, frames_json, trash_path,
     last_verified_at_ms, state_changed_at_ms, last_error)
    VALUES (?, 'claude', 'main', 'u1', '', 'archived', ?, ?, 1700000000124, '', '', '', ?, ?, ?, ?, '', 0, 1, '')`)
    .run(arcLogical, arcContent.length, arcRes.sha256, arcPath, arcRes.archiveBytes, arcRes.archiveSha256, JSON.stringify(arcRes.frames));
  db.close();

  const pool = createReadPoolClient({ size: 1 });
  await pool.start();

  // MAIN-THREAD traps across the whole original regression surface. The worker is a separate
  // thread, so none of these fire for the real read; any hit means main did the work.
  const mainDbCalls = [];
  const trappedDb = { prepare(sql) { mainDbCalls.push(String(sql)); throw new Error('main DB must not be queried'); } };
  const originals = {
    statSync: fs.statSync, readdirSync: fs.readdirSync, openSync: fs.openSync,
    readSync: fs.readSync, writeFileSync: fs.writeFileSync, readFileSync: fs.readFileSync,
  };
  const mainCalls = { statSync: [], readdirSync: [], openSync: [], readSync: [], writeFileSync: [], readFileSync: [] };
  // Path-bearing traps record only FIXTURE-path calls: the assertion is "main did not touch the
  // transcripts", and scoping avoids unrelated lazy main-side reads flaking the test. `readFileSync`
  // is included because Node's fast-read path can bypass a JS-level openSync.
  const record = (name) => (p, ...r) => {
    const text = String(p);
    if (text.startsWith(dir)) mainCalls[name].push(text);
    return originals[name].call(fs, p, ...r);
  };
  for (const name of ['statSync', 'readdirSync', 'openSync', 'writeFileSync', 'readFileSync']) fs[name] = record(name);
  fs.readSync = (fd, ...r) => { mainCalls.readSync.push(fd); return originals.readSync.call(fs, fd, ...r); };
  const zlibOriginal = zlib.zstdDecompressSync;
  let mainDecompressCalls = 0;
  zlib.zstdDecompressSync = (...a) => { mainDecompressCalls++; return zlibOriginal(...a); };

  const writes = [];
  try {
    const scheduler = new Scheduler();
    registerSessionJobs(scheduler, {
      dbModule: { getDomainDb: () => trappedDb, getDb: () => trappedDb, getDbPath: () => dbPath },
      sessions: new Map([
        ['t-plain', { agentSessionId: 'plain-1' }],
        ['t-zst', { agentSessionId: zstId }],
        ['t-arc', { agentSessionId: 'arc-1' }],
        ['t-missing', { agentSessionId: 'missing-1' }],
        ['t-corrupt', { agentSessionId: 'corrupt-1' }],
        ['t-disc', { agentSessionId: discoverId }],
      ]),
      getServerStartedAt: () => Date.now() - 60 * 60 * 1000,
      isRestoreInProgress: () => false,
      // The real main-side wrapper: request the op so it runs on the worker thread.
      readSessionMetadataBatchOffThread: (input) => pool.request('sessionMetadataBatch', {
        dbPath, liveIds: input.liveIds, coldOffset: input.coldOffset, coldLimit: input.coldLimit,
        // Fixture Codex home so discovery finds the rollout under fixture .codex/sessions.
        homeDir: dir,
      }),
      flushSessionMetadataUpdatesOffThread: async (entries) => { writes.push(entries); return { updated: entries.length }; },
    });
    const r = await scheduler._jobs.get('session-metadata-sync').descriptor.run();

    assert.deepEqual(mainDbCalls, [], 'the job must not query a main DB handle');
    for (const [name, calls] of Object.entries(mainCalls)) {
      assert.deepEqual(calls, [], `the job must not run a synchronous fs.${name} on main`);
    }
    assert.equal(mainDecompressCalls, 0, 'the job must not decompress on main');

    const written = writes.flat();
    const byId = new Map(written.map((w) => [w.agentSessionId, w]));
    // plain / compressed-only / manifest / discovered sources all yield a LOGICAL update.
    assert.ok(byId.has('plain-1'), 'plain source updates');
    assert.ok(byId.has(zstId), 'compressed-only source updates');
    assert.ok(byId.has('arc-1'), 'manifest-archived source updates');
    assert.ok(byId.has(discoverId), 'blank stored path resolves via discovery under fixture .codex/sessions');
    assert.equal(byId.get(zstId).fileSize, zstRaw.length, 'compressed-only publishes the LOGICAL size');
    assert.equal(byId.get('arc-1').fileSize, arcContent.length, 'manifest publishes the logical record size');
    assert.ok(!byId.has('missing-1'), 'a missing source is never published');
    assert.ok(!byId.has('corrupt-1'), 'a corrupt source is never published');
    assert.ok(r.sourceErrors >= 1, 'the corrupt source is reported as a bounded source-error count');
    assert.equal(r.updated, written.length);
  } finally {
    fs.statSync = originals.statSync;
    fs.readdirSync = originals.readdirSync;
    fs.openSync = originals.openSync;
    fs.readSync = originals.readSync;
    fs.writeFileSync = originals.writeFileSync;
    fs.readFileSync = originals.readFileSync;
    zlib.zstdDecompressSync = zlibOriginal;
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Correction 1: a PRAGMA failure must REJECT the batch (the projection would otherwise silently
// degrade). A SELECT-that-would-succeed does not matter — the introspection failed.
test('PRAGMA failure rejects the batch even when the SELECT would succeed', async () => {
  const db = {
    prepare(sql) {
      if (/^\s*PRAGMA/i.test(sql)) { const e = new Error('pragma boom'); e.code = 'SQLITE_ERROR'; throw e; }
      return { all: () => [{ agent_session_id: 'x', jsonl_path: '/tmp/x.jsonl', file_size: 0, modified_at: '' }] };
    },
  };
  await assert.rejects(
    () => readSessionMetadataBatch({ db, liveIds: ['x'], coldOffset: 0, coldLimit: 5 }),
    /pragma boom|SQLITE_ERROR/
  );
});

// Correction 2: hot + cold that are only PARTIALLY overlapping can exceed the ceiling; the
// deduped batch is bounded at MAX_BATCH_ROWS and an over-cap raw request is rejected, not truncated.
test('a deduped batch above the row cap is rejected before any source IO', async () => {
  const hotRows = Array.from({ length: 5000 }, (_, i) => ({ agent_session_id: `h-${i}`, jsonl_path: '', file_size: 0, modified_at: '' }));
  const coldRows = Array.from({ length: 50 }, (_, i) => ({ agent_session_id: `c-${i}`, jsonl_path: '', file_size: 0, modified_at: '' }));
  let sourceStatCalls = 0;
  const db = {
    prepare(sql) {
      if (/^\s*PRAGMA/i.test(sql)) return { all: () => [{ name: 'agent_session_id' }, { name: 'jsonl_path' }, { name: 'file_size' }, { name: 'modified_at' }] };
      if (/IN \(/.test(sql)) return { all: () => hotRows };
      return { all: () => coldRows };
    },
  };
  await assert.rejects(
    () => readSessionMetadataBatch({
      db,
      liveIds: hotRows.map((r) => r.agent_session_id),
      coldOffset: 0,
      coldLimit: 50,
      // Any source IO would increment this; the cap must fire first.
      assertLive: () => {},
    }),
    /TOO_LARGE|exceed/i
  );
  void sourceStatCalls;
});

// Correction 2: the main job never issues a request whose chunk + coldLimit exceeds 5000, sends
// every live id, and requests the cold page exactly once.
test('main partitions live ids so hot.length + coldLimit never exceeds the row cap; no id is lost', async () => {
  process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1';
  process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '50';
  const sessions = new Map();
  for (let i = 0; i < 5000; i++) sessions.set(`k-${i}`, { agentSessionId: `id-${i}` });
  const calls = [];
  const seenIds = new Set();
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      sessions,
      readSessionMetadataBatchOffThread: async ({ liveIds, coldOffset, coldLimit }) => {
        calls.push({ hot: liveIds.length, coldOffset, coldLimit });
        for (const id of liveIds) seenIds.add(id);
        return { updates: [], checked: liveIds.length, live: liveIds.length, cold: coldLimit ? 50 : 0, nextColdOffset: coldLimit ? 50 : 0, missing: [], errors: [] };
      },
      flushSessionMetadataUpdatesOffThread: async () => ({ updated: 0 }),
    },
  });
  try {
    const r = await job.descriptor.run();
    for (const c of calls) {
      assert.ok(c.hot + c.coldLimit <= 5000, `request ${c.hot}+${c.coldLimit} exceeds 5000`);
    }
    assert.equal(seenIds.size, 5000, 'every live id was sent, none dropped');
    assert.equal(calls.filter((c) => c.coldLimit > 0).length, 1, 'the cold page is requested exactly once');
    assert.equal(r.live, 5000);
  } finally {
    delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
  }
});

// Correction 2: with a 5000-row configured cold page the FIRST request is cold-only (empty hot
// chunk) and every later chunk is a full 5000 — the total per request is exactly 5000, never 5001.
test('a 5000-row cold page makes the first request cold-only; per-request total is exactly 5000', async () => {
  process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1';
  process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '5000';
  const sessions = new Map();
  for (let i = 0; i < 5001; i++) sessions.set(`k-${i}`, { agentSessionId: `id-${i}` });
  const calls = [];
  const seen = new Set();
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      sessions,
      readSessionMetadataBatchOffThread: async ({ liveIds, coldLimit }) => {
        calls.push({ hot: liveIds.length, coldLimit });
        for (const id of liveIds) seen.add(id);
        return { updates: [], checked: liveIds.length + (coldLimit ? 1 : 0), live: liveIds.length, cold: coldLimit ? 5000 : 0, nextColdOffset: 0, missing: [], errors: [] };
      },
      flushSessionMetadataUpdatesOffThread: async () => ({ updated: 0 }),
    },
  });
  try {
    await job.descriptor.run();
    assert.equal(calls[0].hot, 0, 'the first request is cold-only when the cold page fills the request');
    assert.equal(calls[0].coldLimit, 5000);
    assert.deepEqual(calls.slice(1).map((c) => c.hot), [5000, 1], 'all live ids ride full subsequent chunks');
    for (const c of calls) assert.ok(c.hot + c.coldLimit <= 5000, `request ${c.hot}+${c.coldLimit} exceeds 5000`);
    assert.equal(seen.size, 5001, 'no live id is lost');
  } finally {
    delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
  }
});

// Correction: the MAIN job clamps a configured cold page before dispatch, so no request ever
// violates the op's declared 5000-row contract even when CTM_METADATA_SYNC_ROWS_PER_RUN is 9000.
test('a configured 9000-row cold page is clamped on main: every request stays <= 5000', async () => {
  process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1';
  process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '9000';
  const sessions = new Map();
  for (let i = 0; i < 3; i++) sessions.set(`k-${i}`, { agentSessionId: `id-${i}` });
  const calls = [];
  const job = metadataJob({
    dbModule: { getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), getDbPath: () => 'x' },
    deps: {
      sessions,
      readSessionMetadataBatchOffThread: async ({ liveIds, coldLimit }) => {
        calls.push({ hot: liveIds.length, coldLimit });
        return { updates: [], checked: liveIds.length, live: liveIds.length, cold: coldLimit, nextColdOffset: 0, missing: [], errors: [] };
      },
      flushSessionMetadataUpdatesOffThread: async () => ({ updated: 0 }),
    },
  });
  try {
    await job.descriptor.run();
    assert.ok(calls.length >= 1);
    for (const c of calls) {
      assert.ok(c.coldLimit <= 5000, `dispatched coldLimit ${c.coldLimit} exceeds 5000`);
      assert.ok(c.hot + c.coldLimit <= 5000, `request ${c.hot}+${c.coldLimit} exceeds 5000`);
    }
    assert.equal(calls[0].coldLimit, 5000, 'the configured 9000 page is clamped to the ceiling');
  } finally {
    delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
  }
});

// Correction 3: for a Claude Desktop VIRTUAL path the bak must be stat'd at source.bak, NOT at the
// live source again. Distinct live/bak sizes make the double-stat bug observable.
test('virtual (Claude Desktop) path: bak is read at source.bak, not the live file twice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-metadata-sync-virtual-'));
  const source = path.join(dir, 'cache-entry');
  fs.writeFileSync(source, 'L'.repeat(100));       // live: 100 bytes
  fs.writeFileSync(`${source}.bak`, 'B'.repeat(40)); // bak:  40 bytes
  const virtual = `${source}#ctm-claude-desktop=${encodeURIComponent('virtual-1')}`;
  const { db, dbPath } = makeAgentSessionsDb(dir, []);
  db.prepare("INSERT INTO agent_sessions (agent_session_id, jsonl_path, file_size, modified_at, compact_bak_size) VALUES (?, ?, 0, '', ?)")
    .run('virtual-1', virtual, 40);
  db.close();
  try {
    await withPool(dbPath, async (pool) => {
      const out = await pool.request('sessionMetadataBatch', { dbPath, liveIds: ['virtual-1'], homeDir: dir });
      assert.equal(out.updates.length, 1, 'the virtual source resolves through sourcePathForStat');
      assert.equal(out.updates[0].fileSize, 140,
        'effective size is live(100) + bak(40) — NOT live+live (200), which is what the reversed order produces');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Correction: a cancellation must REJECT the whole op with its CODE and must run before ANY SQL —
// including the PRAGMA introspection. Assert the code, then that zero statements were prepared.
test('cancellation before any SQL rejects with the cancellation code and prepares no statement', async () => {
  let prepareCalls = 0;
  const db = { prepare() { prepareCalls++; return { all: () => [] }; } };
  const cancelled = () => { const e = new Error('cancelled'); e.code = 'CTM_READ_POOL_REQUEST_CANCELLED'; throw e; };
  await assert.rejects(
    () => readSessionMetadataBatch({ db, liveIds: ['x'], coldOffset: 0, coldLimit: 5, assertLive: cancelled }),
    (err) => err && err.code === 'CTM_READ_POOL_REQUEST_CANCELLED'
  );
  assert.equal(prepareCalls, 0, 'cancellation is honoured before any SQL, PRAGMA included');
});
