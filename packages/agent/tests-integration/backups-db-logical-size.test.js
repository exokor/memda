'use strict';

// GET /api/memda/backups used to report `db_size` as fs.stat(main brain DB file).size. The
// brain runs journal_mode=WAL, so while the daemon's connection is open the main file can be a
// single page with every row still in `-wal`, which makes the same data show up as a different
// size depending on when a checkpoint last ran. The route now reports the LOGICAL size
// (page_count * page_size, read over the connection brain.js already owns -- no checkpoint, no
// journal_mode change, no second connection) and says which basis it used via `db_size_basis`.
//
// Real better-sqlite3 brain (initDb) against a temp data dir; never ~/.memda/data, never ports
// 3456/3457. Run with CTM_PROCESS_ROLE unset (the test runner deletes it for every child --
// tools/lib-test-env.js) or brain.js's sqlite-owner guard refuses to load in-process.
//
// TIER: integration (tools/classify-test-tier.js: requires-heavy-module, the real brain DB), beside
// tests-integration/backup-retention-prune.test.js, the existing GET/PUT harness for this module.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { handleAdminApi } = require('../http/admin-api');
// The route's project segment is a BRAND WORD ('memda' here, 'memda' in the export), not the
// project's workspace DIRECTORY ('memda' here too by coincidence, but 'packages/agent' in the
// export) -- admin-api.js's own `/api/memda/backups` literal is itself plain text the export's
// mechanical brand-rename rewrites word-for-word (the export's brand-rename regex), the
// same way it rewrites `NAME_TO_PROJECT`'s own 'memda' project-id entries. `projectDirs()` answers
// a different question -- which workspace directory a project lives in -- and `${projectDirs()[...]}`
// would compose a multi-segment directory path (`packages/agent`) into a route that never contains
// one; `NAME_TO_PROJECT.get(...)` alone gives the project id itself, which IS the brand word.
const { NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const AGENT_PROJECT_ID = NAME_TO_PROJECT.get('@memda/agent');
const BACKUPS_ROUTE = `/api/${AGENT_PROJECT_ID}/backups`;

let brain = null;
let dataDir = '';
const scratchDirs = [];

function freshDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

// --- HTTP harness (mirrors tests-integration/backup-retention-prune.test.js). ---

function makeReq(method) {
  const r = new Readable({ read() {} });
  r.method = method;
  process.nextTick(() => r.push(null));
  return r;
}

function makeRes() {
  const res = {
    statusCode: null,
    headers: {},
    body: '',
    ended: false,
    setHeader(k, v) { res.headers[k] = v; },
    writeHead(status, headers) { res.statusCode = status; Object.assign(res.headers, headers || {}); },
    end(chunk) { res.body = chunk || ''; res.ended = true; },
  };
  res.done = new Promise((resolve) => {
    const origEnd = res.end;
    res.end = (chunk) => { origEnd(chunk); resolve(); };
  });
  res.json = () => JSON.parse(res.body || '{}');
  return res;
}

async function callBackups(deps) {
  const url = new URL(`http://localhost${BACKUPS_ROUTE}`);
  const res = makeRes();
  const handled = handleAdminApi(makeReq('GET'), res, url, deps);
  assert.equal(handled, true, 'the backups GET route must be handled by admin-api');
  await res.done;
  return res;
}

/** An uninitialised-brain stand-in: getDb() throws exactly as brain.js does before initDb(). */
function uninitialisedBrain(dbPath, backupDir) {
  return {
    getDbPath: () => dbPath,
    getDb() { throw new Error('Database not initialized. Call initDb() first.'); },
    BACKUP_DIR: backupDir,
  };
}

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-db-logical-size-'));
  process.env.MEMDA_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../brain')];
  brain = require('../brain');
  brain.initDb(path.join(dataDir, 'brain.db'));
  // Enough payload that the seeded rows cannot possibly fit in the main file's first page: they
  // live in -wal until a checkpoint, which is the state the route must report correctly.
  const payload = 'x'.repeat(4096);
  for (let i = 0; i < 100; i += 1) brain.setKv(`db-logical-size-probe-${i}`, payload);
});

after(() => {
  try { if (brain) brain.closeDb(true); } catch { /* expected: closeDb on an already-closed brain must not fail teardown */ }
  delete require.cache[require.resolve('../brain')];
  delete process.env.MEMDA_DATA_DIR;
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('db_size is page_count*page_size while the seeded rows still sit in -wal', async () => {
  const dbPath = brain.getDbPath();
  const d = brain.getDb();
  const pageSize = d.pragma('page_size', { simple: true });
  const pageCount = d.pragma('page_count', { simple: true });

  // Precondition (the WAL state the fix exists for): the main file is ONE page on disk and the
  // rest of the database is in -wal, so the old fs.stat(main) answer would have been pageSize.
  assert.equal(d.pragma('journal_mode', { simple: true }), 'wal', 'fixture sanity: the brain runs WAL');
  assert.equal(fs.statSync(dbPath).size, pageSize, 'fixture sanity: the main file holds a single page');
  assert.ok(fs.statSync(`${dbPath}-wal`).size > 0, 'fixture sanity: the seeded rows are in -wal');

  const logical = pageCount * pageSize;
  assert.ok(logical > pageSize, 'fixture sanity: the logical size is more than one page');

  const res = await callBackups({
    brain,
    ensureBrainInit: () => true,
    fsp: fs.promises,
    listBackupFiles: async () => [],
  });
  assert.equal(res.statusCode, 200);
  const { data } = res.json();
  assert.equal(data.db_size_basis, 'logical');
  // The assertion that fails on the old behaviour: fs.stat(main file).size is pageSize here.
  assert.equal(data.db_size, logical);
  assert.ok(data.db_size > pageSize, 'db_size must not be the main file single page');
  assert.equal(data.db_path, dbPath);
});

test('an uninitialised brain keeps the main-file fallback and says so', async () => {
  const dir = freshDir('memda-logical-size-fallback-');
  const dbPath = path.join(dir, 'brain.db');
  fs.writeFileSync(dbPath, Buffer.alloc(8192, 7));

  const res = await callBackups({
    brain: uninitialisedBrain(dbPath, path.join(dir, 'backups')),
    ensureBrainInit: () => true,
    fsp: fs.promises,
    listBackupFiles: async () => [],
  });
  assert.equal(res.statusCode, 200);
  const { data } = res.json();
  assert.equal(data.db_size_basis, 'file');
  assert.equal(data.db_size, 8192);
});

test('a missing main file keeps the ENOENT behaviour: db_size 0, basis "file"', async () => {
  const dir = freshDir('memda-logical-size-enoent-');
  const res = await callBackups({
    brain: uninitialisedBrain(path.join(dir, 'never-written.db'), path.join(dir, 'backups')),
    ensureBrainInit: () => true,
    fsp: fs.promises,
    listBackupFiles: async () => [],
  });
  assert.equal(res.statusCode, 200);
  const { data } = res.json();
  assert.equal(data.db_size_basis, 'file');
  assert.equal(data.db_size, 0);
});

test('no brain at all is still the unchanged 503', async () => {
  const res = await callBackups({ ensureBrainInit: () => true, fsp: fs.promises, listBackupFiles: async () => [] });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, 'Brain not available');
});
