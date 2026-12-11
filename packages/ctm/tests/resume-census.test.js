'use strict';

// meta-test for the read-only bin/resume-census.js. Seeds a fixture telemetry.db with the four rows
// the incident wrote — a NEW-style block (the `dialog` field on the record), an OLD-style block that
// only has the screen, a non-dialog block, and one row outside the window — then drives the script's
// own `main(argv)` (the function the CLI entrypoint calls) and asserts on what it printed, on
// `--json`, and on the refusal to create or write anything.
//
// Unit tier by construction: the fixture is `node:sqlite` over a temp file under os.tmpdir() — no
// child process, no better-sqlite3, no repository layout literal (tools/classify-test-tier.js
// classifies any of those as integration, and the child-process/prefer-integration shape of this
// exact script lives in tests-integration/freeze-census.test.js).
//
// Every fixture DB is a SYNTHETIC temp file (mkdtemp) — never the real CTM data dir, and never a
// bare db.initDb() (project CLAUDE.md hard rule). The CREATE TABLE below is copied verbatim from the
// session_diagnostics schema (`lib/storage/session-diagnostic-store.js` writes session_id / event /
// details_json / created_at) so the fixture matches the real table.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const census = require('../bin/resume-census');

const SESSION_DIAGNOSTICS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS session_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_session_diagnostics_session_created
    ON session_diagnostics(session_id, created_at DESC, id DESC);
`;

const ADD_DIR_SCREEN = [
  'Adding a new directory: /Users/example-user/.memda/data/agent-bundles/trees/2feed57c/claude',
  "This session hasn't worked here before. Is this a directory you created or one you trust?",
].join('\n');

function ts(offsetSec) {
  return new Date(Date.now() + offsetSec * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function makeFixtureDb({ rows }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-census-test-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SESSION_DIAGNOSTICS_SCHEMA_SQL);
  const insert = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)');
  for (const row of rows) insert.run(row.sessionId, row.event, JSON.stringify(row.details), row.createdAt);
  db.close();
  return { dir, dbPath };
}

// The incident's own rows: one `resume-blocked-set` (code, and the dialog) plus one
// `resume-blocked` (the screen) per block.
function incidentRows() {
  return [
    // new-style: the dialog field is ON the set row
    { sessionId: 'sess-new', event: 'resume-blocked-set', details: { site: 'lifecycle-terminate', code: 'resume_no_frame', dialog: 'add_dir_trust' }, createdAt: ts(-60) },
    { sessionId: 'sess-new', event: 'resume-blocked', details: { code: 'resume_no_frame', dialog: 'add_dir_trust', detail: ADD_DIR_SCREEN }, createdAt: ts(-60) },
    // old-style: no dialog field anywhere — the census must classify the recorded screen
    { sessionId: 'sess-old', event: 'resume-blocked-set', details: { site: 'attempt-block', code: 'resume_no_frame' }, createdAt: ts(-120) },
    { sessionId: 'sess-old', event: 'resume-blocked', details: { code: 'resume_no_frame', detail: ADD_DIR_SCREEN }, createdAt: ts(-120) },
    // a block that is genuinely not a dialog
    { sessionId: 'sess-missing', event: 'resume-blocked-set', details: { site: 'preflight', code: 'missing_codex_rollout', deterministic: true }, createdAt: ts(-180) },
    { sessionId: 'sess-missing', event: 'resume-blocked', details: { code: 'missing_codex_rollout', detail: '' }, createdAt: ts(-180) },
    // outside the 24 h window
    { sessionId: 'sess-stale', event: 'resume-blocked-set', details: { site: 'preflight', code: 'resume_no_frame', dialog: 'login' }, createdAt: ts(-5 * 24 * 3600) },
  ];
}

// What the CLI prints: `main` renders to `write` (the CLI entrypoint passes nothing and it writes to
// stdout, exactly as `node bin/resume-census.js …` does).
function censusOutput(args) {
  const chunks = [];
  const report = census.main(args, { write: (text) => chunks.push(String(text)) });
  return { out: chunks.join(''), report };
}

test('groups blocks by code × dialog and prints the startup-dialog line', () => {
  const { dbPath } = makeFixtureDb({ rows: incidentRows() });
  const { out } = censusOutput(['--db', dbPath, '--since-hours', '24']);
  const lines = out.trim().split('\n');

  assert.match(lines[0], /^resume census — db=.*window=24h$/);
  assert.ok(lines.includes('resume blocks (last 24h): 3 block(s) from 6 session_diagnostics row(s)'), out);
  assert.ok(lines.includes('  resume_no_frame · add_dir_trust: 2'), out);
  assert.ok(lines.includes('  missing_codex_rollout · none: 1'), out);
  assert.equal(lines[lines.length - 1], 'startup-dialog blocks (last 24h): 2');
  // The old-style row is classified from its screen, not dropped and not double-counted.
  assert.equal(lines.filter((line) => line.includes('add_dir_trust')).length, 1);
});

test('--since-hours widens the window and --json parses', () => {
  const { dbPath } = makeFixtureDb({ rows: incidentRows() });
  const narrow = JSON.parse(censusOutput(['--db', dbPath, '--since-hours', '24', '--json']).out);
  assert.equal(narrow.blocks, 3);
  assert.equal(narrow.rows, 6);
  assert.equal(narrow.startupDialogBlocks, 2);
  assert.equal(narrow.sinceHours, 24);
  assert.equal(narrow.error, '');
  assert.deepEqual(narrow.groups.find((group) => group.code === 'resume_no_frame'), { code: 'resume_no_frame', dialog: 'add_dir_trust', count: 2 });
  assert.deepEqual(narrow.groups.find((group) => group.code === 'missing_codex_rollout'), { code: 'missing_codex_rollout', dialog: null, count: 1 });

  const wide = JSON.parse(censusOutput(['--db', dbPath, '--since-hours', '240', '--json']).out);
  assert.equal(wide.blocks, 4, 'the 5-day-old row is in the wider window');
  assert.equal(wide.startupDialogBlocks, 3);
});

test('a missing db prints an error line, creates nothing and still exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-census-missing-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const { out } = censusOutput(['--db', dbPath]);
  assert.match(out, /resume-census: no telemetry db at /);
  assert.match(out, /startup-dialog blocks \(last 24h\): 0/);
  assert.equal(fs.existsSync(dbPath), false, 'a read-only census must never create the db');

  // Same via --json: the failure is data, not an exception.
  const parsed = JSON.parse(censusOutput(['--db', dbPath, '--json']).out);
  assert.match(parsed.error, /no telemetry db at /);
  assert.equal(parsed.blocks, 0);
});

test('an unreadable db (not sqlite) reports and leaves the file untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-census-garbage-'));
  const dbPath = path.join(dir, 'telemetry.db');
  fs.writeFileSync(dbPath, 'not a database');
  const { out } = censusOutput(['--db', dbPath]);
  assert.match(out, /resume-census: could not read /);
  assert.match(out, /startup-dialog blocks \(last 24h\): 0/);
  assert.equal(fs.readFileSync(dbPath, 'utf8'), 'not a database', 'the refusal leaves the file untouched');
});

test('a db without the table reports rather than throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-census-empty-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
  db.close();
  const parsed = JSON.parse(censusOutput(['--db', dbPath, '--json']).out);
  assert.match(parsed.error, /no session_diagnostics table in /);
});

test('the read-only URI is the documented shape and never creates a db', () => {
  assert.equal(census.readOnlyUri('/tmp/ctm/telemetry.db'), 'file:/tmp/ctm/telemetry.db?mode=ro');
  assert.equal(census.readOnlyUri('/tmp/a b/telemetry.db'), 'file:/tmp/a%20b/telemetry.db?mode=ro');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-census-uri-'));
  const dbPath = path.join(dir, 'telemetry.db');
  assert.throws(() => census.openReadOnly(dbPath));
  assert.equal(fs.existsSync(dbPath), false);
});

test('args and the per-row dialog rule are the documented ones', () => {
  const opts = census.parseArgs(['--since-hours', '6', '--json', '--db', '/tmp/x/telemetry.db']);
  assert.equal(opts.sinceHours, 6);
  assert.equal(opts.json, true);
  assert.equal(opts.dbPath, '/tmp/x/telemetry.db');
  assert.deepEqual(census.parseArgs([]), { json: false, dbPath: '', sinceHours: 24 });
  assert.equal(census.parseArgs(['--since-hours', 'nonsense']).sinceHours, 24);
  assert.equal(census.parseArgs(['--since-hours=48']).sinceHours, 48);

  // A recorded dialog wins; otherwise the screen is classified with the server's own matcher.
  assert.equal(census.dialogOf({ dialog: 'login', detail: ADD_DIR_SCREEN }), 'login');
  assert.equal(census.dialogOf({ detail: ADD_DIR_SCREEN }), 'add_dir_trust');
  assert.equal(census.dialogOf({ detail: 'ready ❯ ' }), null);
  assert.equal(census.dialogOf({}), null);
});
