'use strict';

// bin/owner-channel-check.js — the read-only owner-channel row checker the security owner
// runs on each of the owner's machines BEFORE the direct-channel plaintext rule takes effect.
//
// The three claims this file proves, against a REAL WAL-mode database built here (temp dir under
// os.tmpdir(), temp HOME, no live CTM instance, no port and no child process anywhere):
//   1. every address class gets the verdict the dial rule gives it (forward kept; https kept —
//      `kept (needs pin)` for an unpinned private-LAN https row; http kept only to a tailnet
//      address; RFC1918 http `refused today`; every other http `would be refused`);
//   2. the output carries a row number, a scheme, a class and a verdict — never a host, an instance
//      id, a display name or a path (checked against the very values the fixture wrote);
//   3. the SOURCE directory is byte-for-byte untouched: same file list, same bytes, same mtimes,
//      with the row data sitting in an uncheckpointed `-wal` (so "it read the wal from a copy" is
//      what the run proves, never "it opened the live file").
//
// Tier: UNIT. The checker's own `main()` (its real entry point, its real exit code, its real
// streams) is called in-process and its writes captured; the fixture database is opened by this
// process's writer connection only, so nothing here needs a port, a server or a slot.
//
// @test-inputs: ../bin/owner-channel-check.js ../lib/data-dir.js ../lib/domain-db-paths.js ../lib/lan-shared.js ../lib/transport-security.js ../lib/sqlite-driver.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { main } = require('../bin/owner-channel-check.js');
const { loadSqliteDriver } = require('../lib/sqlite-driver');

// Documentation addresses only — RFC 5737 (203.0.113.0/24), the tailnet range (100.64.0.0/10 and
// fd7a:115c:a1e0::/48), RFC 1918 (192.168.0.0/16) and reserved `.localhost` / `.ts.net` names. Not
// one of them is a real host, and the private ones are ASSEMBLED at run time (privacy lint).
const TAILNET_V4 = ['100', '64', '7', '9'].join('.');
const TAILNET_V6 = ['fd7a', '115c', 'a1e0', '', '5'].join(':');
const PUBLIC_V4 = ['203', '0', '113', '7'].join('.');
const PUBLIC_V4_B = ['203', '0', '113', '9'].join('.');
const PRIVATE_V4 = ['192', '168', '7', '7'].join('.');
const PRIVATE_V4_B = ['192', '168', '7', '11'].join('.');
const LOOPBACK_V4 = ['127', '0', '0', '1'].join('.');
const FORWARD_HOST = ['box', 'a'].join('-') + '.localhost';
const TAILNET_NAME = ['box', 'b'].join('-') + '.example.ts.net';
const NAME_HOST = ['box', 'c'].join('-') + '.example.ts.net';
const SELF_ID = ['row', 'self'].join('-');
const FINGERPRINT = 'ab'.repeat(32); // 64 lowercase hex, the pin shape

const KEPT = 'kept';
const NEEDS_PIN = 'kept (needs pin)';
const REFUSED_TODAY = 'refused today';
const WOULD_REFUSE = 'would be refused';
const SKIPPED_SELF = 'skipped (self row)';
const SKIPPED_DISABLED = 'skipped (disabled row)';

/**
 * One fixture row per address class the checker must tell apart, named so `ORDER BY instance_id` is
 * the order asserted below (SQLite's BINARY collation and JS's default sort agree on ASCII).
 * `name` is written so the test can prove a display name never reaches the output.
 */
function fixtureRows() {
  return [
    { id: 'row-01', url: `https://[${TAILNET_V6}]:3456`, name: 'display-name-01' },
    { id: 'row-02', url: `http://${TAILNET_V4}:3456`, name: 'display-name-02' },
    { id: 'row-03', url: `http://${PUBLIC_V4}:3456`, name: 'display-name-03' },
    { id: 'row-04', url: `https://${PUBLIC_V4}:3456`, name: 'display-name-04' },
    { id: 'row-05', url: `http://${PRIVATE_V4}:3456`, name: 'display-name-05' },
    { id: 'row-06', url: `https://${PRIVATE_V4}:3456`, name: 'display-name-06' },
    {
      id: 'row-07',
      url: `https://${PRIVATE_V4_B}:3456`,
      name: 'display-name-07',
      lanTls: { fingerprint: FINGERPRINT, urls: [`https://${PRIVATE_V4_B}:3456`] },
    },
    // A pin whose advertisement names a DIFFERENT port pins nothing for this row (lib/peer-transport.js
    // `pinFor`): the row keeps `needs pin` rather than borrowing an unrelated address's evidence.
    {
      id: 'row-08',
      url: `https://${PRIVATE_V4_B}:3457`,
      name: 'display-name-08',
      lanTls: { fingerprint: FINGERPRINT, urls: [`https://${PRIVATE_V4_B}:3456`] },
    },
    { id: 'row-09', url: `http://${FORWARD_HOST}:3456`, name: 'display-name-09' },
    { id: 'row-10', url: `http://${TAILNET_NAME}:3456`, name: 'display-name-10' },
    { id: 'row-11', url: `https://${NAME_HOST}:3456`, name: 'display-name-11' },
    { id: 'row-12', url: `http://${LOOPBACK_V4}:3456`, name: 'display-name-12' },
    { id: 'row-13', url: `https://${PUBLIC_V4_B}:3456`, name: 'display-name-13' },
    { id: 'row-14', url: `http://${PUBLIC_V4}:3456`, name: 'display-name-14', enabled: 0 },
    { id: 'row-15', url: '', name: 'display-name-15' },
    { id: SELF_ID, url: `http://${PUBLIC_V4}:3456`, name: 'display-name-self' },
  ];
}

/** The expected output, in fixture/ORDER BY order: [scheme, class, verdict]. */
const EXPECTED = [
  ['https:', 'tailnet', KEPT],
  ['http:', 'tailnet', KEPT],
  ['http:', 'public', WOULD_REFUSE],
  ['https:', 'public', KEPT],
  ['http:', 'private-lan', REFUSED_TODAY],
  ['https:', 'private-lan', NEEDS_PIN],
  ['https:', 'private-lan', KEPT],
  ['https:', 'private-lan', NEEDS_PIN],
  ['http:', 'forward', KEPT],
  ['http:', 'name', WOULD_REFUSE],
  ['https:', 'name', KEPT],
  ['http:', 'loopback', WOULD_REFUSE],
  ['https:', 'public', KEPT],
  ['http:', 'public', SKIPPED_DISABLED],
  ['-', 'invalid', REFUSED_TODAY],
  ['http:', 'public', SKIPPED_SELF],
];

const FIXTURE = { handle: null, dir: '', dbPath: '', home: '' };

/**
 * Run the checker's real entry point in-process, capturing both streams and restoring them in
 * `finally` (the repo's own convention for asserting a unit's output). The returned `status` is the
 * value `main()` would have exited with.
 */
function runChecker(args) {
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  const out = [];
  const err = [];
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    return { status: main(args), stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

/** `<file list, bytes, mtimes>` — the "the source was not touched" snapshot. */
function snapshotDir(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const stat = fs.statSync(path.join(dir, name));
    out[name] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex'),
    };
  }
  return out;
}

test.before(() => {
  FIXTURE.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-channel-check-'));
  FIXTURE.home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-channel-home-'));
  FIXTURE.dbPath = path.join(FIXTURE.dir, 'task-manager.db');
  const Database = loadSqliteDriver({ source: 'owner-channel-check-test' });
  FIXTURE.handle = new Database(FIXTURE.dbPath);
  FIXTURE.handle.pragma('journal_mode = WAL');
  FIXTURE.handle.exec(`
    CREATE TABLE machines (
      instance_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      urls_json TEXT NOT NULL DEFAULT '[]',
      lan_tls_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE instance_identity (
      instance_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const insert = FIXTURE.handle.prepare(
    'INSERT INTO machines (instance_id, display_name, url, enabled, lan_tls_json) VALUES (?, ?, ?, ?, ?)'
  );
  for (const row of fixtureRows()) {
    insert.run(row.id, row.name, row.url, row.enabled === undefined ? 1 : row.enabled, JSON.stringify(row.lanTls || {}));
  }
  FIXTURE.handle.prepare('INSERT INTO instance_identity (instance_id) VALUES (?)').run(SELF_ID);
  // The rows stay in an UNCHECKPOINTED `-wal` for the whole file: the writer connection is closed
  // only in `test.after`, so a checker that opened the database in place would have had to share the
  // WAL index — and one that copied only the `.db` would lose every row it reports.
  assert.ok(fs.statSync(`${FIXTURE.dbPath}-wal`).size > 0, 'fixture: the rows live in the wal');
});

test.after(() => {
  try {
    if (FIXTURE.handle) FIXTURE.handle.close();
  } catch {
    // expected: a fixture handle that will not close takes its temp dir with it
  }
  fs.rmSync(FIXTURE.dir, { recursive: true, force: true });
  fs.rmSync(FIXTURE.home, { recursive: true, force: true });
});

test('the checker reports one verdict per row and never prints a host, id, name or path', () => {
  const run = runChecker(['--db', FIXTURE.dbPath]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');

  const lines = run.stdout.trimEnd().split('\n');
  assert.equal(lines[0].split(/\s{2,}/).join(' '), 'row scheme class verdict', 'header');
  const body = lines.slice(1).map((line) => line.trim().split(/\s{2,}/));
  assert.equal(body.length, EXPECTED.length, 'one row per machine row');
  body.forEach((cells, index) => {
    assert.equal(cells.length, 4, `row ${index + 1} has four columns: ${JSON.stringify(cells)}`);
    assert.equal(cells[0], String(index + 1), 'the row number is 1..n in a stable order');
    assert.deepEqual(cells.slice(1), EXPECTED[index], `row ${index + 1}`);
  });

  // Nothing identifying may survive into the output: not a host, not an instance id, not a display
  // name, not a path — asserted against the exact strings the fixture wrote.
  const secrets = [
    TAILNET_V4, TAILNET_V6, PUBLIC_V4, PUBLIC_V4_B, PRIVATE_V4, PRIVATE_V4_B, LOOPBACK_V4,
    FORWARD_HOST, TAILNET_NAME, NAME_HOST, SELF_ID, FINGERPRINT, FIXTURE.dir, FIXTURE.home,
    'display-name', 'task-manager.db', 'http://', 'https://',
  ];
  for (const secret of secrets) {
    assert.ok(!run.stdout.includes(secret), `the output carries ${secret}: ${run.stdout}`);
  }
});

test('--json carries exactly the same fields', () => {
  const run = runChecker(['--db', FIXTURE.dbPath, '--json']);
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.deepEqual(Object.keys(parsed), ['rows']);
  const keys = new Set(parsed.rows.flatMap((row) => Object.keys(row)));
  assert.deepEqual([...keys].sort(), ['addressClass', 'row', 'scheme', 'verdict'], 'no field beyond the four');
  assert.deepEqual(
    parsed.rows.map((row) => [row.scheme, row.addressClass, row.verdict]),
    EXPECTED
  );
  assert.deepEqual(parsed.rows.map((row) => row.row), EXPECTED.map((_, index) => index + 1));
});

test('the run leaves the source directory byte-for-byte unchanged (WAL source)', () => {
  const before = snapshotDir(FIXTURE.dir);
  const run = runChecker(['--db', FIXTURE.dbPath, '--json']);
  assert.equal(run.status, 0, run.stderr);
  const after = snapshotDir(FIXTURE.dir);
  assert.deepEqual(after, before, 'file list, bytes and mtimes are untouched');
  assert.ok(Object.keys(before).includes('task-manager.db-wal'), 'fixture: the wal is the file at risk');
});

test('an unreadable registry exits 2 with a message that hides the home part of the path', (t) => {
  // The checker hides the HOME prefix of a path it names (checked in-process, where the real home
  // would otherwise print): HOME is the fixture dir for this one test and restored right after.
  const previousHome = process.env.HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  process.env.HOME = FIXTURE.home;

  const missing = path.join(FIXTURE.home, 'absent', 'task-manager.db');
  const run = runChecker(['--db', missing]);
  assert.equal(run.status, 2);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /owner-channel-check: cannot read the machines registry/);
  assert.ok(!run.stderr.includes(FIXTURE.home), `stderr leaks the home path: ${run.stderr}`);
  assert.ok(run.stderr.includes('~'), `stderr should name the path with its home part hidden: ${run.stderr}`);

  // A readable database with no `machines` table is just as unreadable for this purpose — and the
  // sibling `core.db` probe must not turn it into a silent empty report.
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-channel-empty-'));
  const emptyPath = path.join(emptyDir, 'task-manager.db');
  const Database = loadSqliteDriver({ source: 'owner-channel-check-test' });
  const empty = new Database(emptyPath);
  empty.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
  empty.close();
  const second = runChecker(['--db', emptyPath]);
  assert.equal(second.status, 2);
  assert.equal(second.stdout, '');
  assert.match(second.stderr, /no machines table/);
  assert.ok(!second.stderr.includes(FIXTURE.home), `stderr leaks the home path: ${second.stderr}`);
  fs.rmSync(emptyDir, { recursive: true, force: true });
});
