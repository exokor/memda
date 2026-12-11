'use strict';

// The cleanliness census, driven as a CHILD PROCESS.
//
// Spawns `bin/brand-cleanliness-census.js`, so this file is an integration test by construction:
// the tier-placement lint classifies a child-process test as integration and refuses it in tests/.
//
// Every fixture is a throwaway database under a temp dir with a temp HOME and invented ids;
// no live data home, no pool machine, no port is ever touched. process.env is never mutated —
// the child gets an explicit, minimal environment.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const { stripComments } = require('../../../tools/lib/lint-mask.js');

// A relative module specifier: the export rewrites it, so no layout literal is spelled here.
const BIN = require.resolve('../bin/brand-cleanliness-census.js');
// The brand token this node must NOT hold. An invented literal: no real build family is spelled here.
const FOREIGN = 'zzq-invented-brand';
const FOREIGN_SPELLING = 'Zzq_Invented-brand'; // the same token, different case + separators
// A distinctive invented value for the leak check: it must appear nowhere in the output.
const SEEDED_VALUE = 'sentinel-9f3a47-invented-value';
const CLEAN_VALUE = 'routing-mode';

let root = null;
let dbPath = null;

function runCensus(args) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH || '', HOME: path.join(root, 'home') },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    if (typeof error.status !== 'number') throw error;
    return { status: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

/** A throwaway `task-manager.db` carrying one manifest-classed table, plus optional seeded rows. */
function makeDb(rows, { wal = false } = {}) {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(`${dbPath}${suffix}`, { force: true }); } catch { /* expected: absent */ }
  }
  const handle = new Database(dbPath);
  if (wal) handle.pragma('journal_mode = WAL');
  handle.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  const insert = handle.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of rows) insert.run(key, value);
  handle.close();
}

test.before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brand-census-'));
  fs.mkdirSync(path.join(root, 'home'));
  dbPath = path.join(root, 'task-manager.db');
});

test.after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('a clean database reports zero foreign rows and exits 0', () => {
  makeDb([['routing-mode', CLEAN_VALUE], ['theme', 'dark']]);
  const run = runCensus(['--db', dbPath, '--brand', FOREIGN, '--json']);
  assert.equal(run.status, 0, `clean db must exit 0, got ${run.status}: ${run.stderr}`);
  const report = JSON.parse(run.stdout);
  assert.equal(report.tool, 'brand-cleanliness-census');
  assert.equal(report.brand, FOREIGN);
  assert.equal(report.totals.foreign, 0);
  assert.equal(report.truncated, false);
  assert.ok(report.totals.scanned > 0, 'the census must actually scan rows');
  assert.ok(Array.isArray(report.columns) && report.columns.length > 0, 'columns must be derived from the manifest');
  assert.ok(report.columns.every((c) => typeof c.table === 'string' && typeof c.column === 'string'
    && typeof c.klass === 'string' && typeof c.foreign === 'number' && typeof c.total === 'number'));
  assert.ok(report.columns.some((c) => c.table === 'settings' && c.column === 'key' && c.klass === 'tag'),
    'settings.key is classed `tag` in the migrator manifest and must be in the derived column set');
});

test('the proof can FAIL — a seeded foreign-spelling row is counted and exits 3', () => {
  // Written in a different case and with separators: the brand token is one token either way.
  makeDb([['routing-mode', CLEAN_VALUE], [`${FOREIGN_SPELLING}-a`, 'x'], [`${FOREIGN_SPELLING}-b`, 'y']]);
  const run = runCensus(['--db', dbPath, '--brand', FOREIGN, '--json']);
  assert.equal(run.status, 3, `a foreign row is a finding (exit 3), not an error: ${run.status} ${run.stderr}`);
  const report = JSON.parse(run.stdout);
  assert.ok(report.totals.foreign > 0, 'a seeded foreign-spelling row must be counted');
  const entry = report.columns.find((c) => c.table === 'settings' && c.column === 'key');
  assert.ok(entry && entry.foreign === 2, `settings.key must carry both foreign rows, got ${JSON.stringify(entry)}`);
});

test('exit 1 on a usage error (no --brand) and on an unreadable database', () => {
  const noBrand = runCensus(['--db', dbPath]);
  assert.equal(noBrand.status, 1);
  const missing = runCensus(['--db', path.join(root, 'invented-absent.db'), '--brand', FOREIGN]);
  assert.equal(missing.status, 1);
  const unknown = runCensus(['--db', dbPath, '--brand', FOREIGN, '--limit', '0']);
  assert.equal(unknown.status, 1);
});

test('the scan is bounded by --limit and reports truncated instead of reading everything', () => {
  const rows = [];
  for (let i = 0; i < 25; i += 1) rows.push([`${FOREIGN}-row-${i}`, `value-${i}`]);
  makeDb(rows);
  const run = runCensus(['--db', dbPath, '--brand', FOREIGN, '--json', '--limit', '10']);
  assert.equal(run.status, 3);
  const report = JSON.parse(run.stdout);
  assert.equal(report.truncated, true, 'a column over the budget must set truncated');
  const entry = report.columns.find((c) => c.table === 'settings' && c.column === 'key');
  assert.equal(entry.total, 10, 'the reported total is the bounded scan, never the whole table');
  assert.equal(entry.foreign, 10);
});

test('the database is opened READ-ONLY — mtime and byte size are unchanged across a run', () => {
  makeDb([['routing-mode', CLEAN_VALUE], [FOREIGN, 'x']]);
  const before = fs.statSync(dbPath);
  const run = runCensus(['--db', dbPath, '--brand', FOREIGN, '--json']);
  assert.equal(run.status, 3);
  const after = fs.statSync(dbPath);
  assert.equal(after.size, before.size, 'the census must not write a byte');
  assert.equal(after.mtimeMs, before.mtimeMs, 'the census must not touch the file');
});

test('no journal_mode pragma exists on the census code path', () => {
  const source = stripComments(fs.readFileSync(BIN, 'utf8'));
  assert.equal(/journal_mode/i.test(source), false, 'the census must never issue journal_mode (SQLITE_BUSY on a readonly WAL db)');
  assert.match(source, /readOnly:\s*true/, 'the connection must be opened read-only');
});

test('no cell value ever reaches stdout — a seeded sentinel is nowhere in the output', () => {
  makeDb([['routing-mode', SEEDED_VALUE], [FOREIGN, SEEDED_VALUE]]);
  const run = runCensus(['--db', dbPath, '--brand', FOREIGN, '--json']);
  assert.equal(run.status, 3);
  assert.equal(run.stdout.includes(SEEDED_VALUE), false, 'a value must never be printed');
  assert.equal(run.stdout.includes(CLEAN_VALUE), false, 'a non-branded value must never be printed either');
  assert.equal(run.stderr.includes(SEEDED_VALUE), false);
  // And the human-readable rendering keeps the same promise.
  const text = runCensus(['--db', dbPath, '--brand', FOREIGN]);
  assert.equal(text.stdout.includes(SEEDED_VALUE), false);
});

test('no SQLITE_BUSY against a live WAL database with a concurrent writer', async () => {
  makeDb([['routing-mode', CLEAN_VALUE]], { wal: true });
  const writerPath = path.join(root, 'writer.js');
  fs.writeFileSync(writerPath, [
    "'use strict';",
    "const Database = require(process.argv[2]);",
    "const db = new Database(process.argv[3]);",
    "db.pragma('journal_mode = WAL');",
    "const insert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');",
    "const until = Date.now() + Number(process.argv[4]);",
    "let n = 0;",
    "while (Date.now() < until) { insert.run('writer-' + n, 'v'); n += 1; }",
    "db.close();",
    "process.stdout.write(String(n));",
  ].join('\n'), { mode: 0o600 });
  const writer = spawn(process.execPath, [writerPath, require.resolve('better-sqlite3'), dbPath, '1500'], {
    env: { PATH: process.env.PATH || '', HOME: path.join(root, 'home') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let writerErr = '';
  writer.stderr.on('data', (chunk) => { writerErr += String(chunk); });
  const runs = [];
  for (let i = 0; i < 3; i += 1) runs.push(runCensus(['--db', dbPath, '--brand', FOREIGN, '--json']));
  await new Promise((resolve) => { writer.on('exit', resolve); });
  for (const run of runs) {
    assert.ok(run.status === 0 || run.status === 3, `census must never fail under a writer: ${run.status} ${run.stderr}`);
    assert.equal(/SQLITE_BUSY/i.test(run.stderr), false, `no SQLITE_BUSY: ${run.stderr}`);
  }
  assert.equal(/SQLITE_BUSY/i.test(writerErr), false, `the writer must not be blocked either: ${writerErr}`);
});
