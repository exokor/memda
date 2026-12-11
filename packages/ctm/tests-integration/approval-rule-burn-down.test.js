'use strict';

// The owner-run burn-down for the approval-rule stores.
//
// Drive lib/migrations/approval-rule-burn-down.js against a fixture built
// by tests/helpers/temp-db.js#cloneDb (a REAL schema from db.js's own DDL, never a
// hand-rolled one and never a live database) — perm_rules/approval_rules rows are then
// inserted directly. CTM_DB_DOMAIN_SPLIT='0' keeps the fixture a single file, matching
// tests-integration/approval-rule-retirement-migration.test.js.
//
// Drives bin/approval-rule-burn-down.js as a child process (dry run, the live-dir
// refusal, and the redacted preview). The child's data dir is a temp dir, so no live
// path is ever read or written.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const tempDb = require('../tests/helpers/temp-db');
const { validatePermRule, validateLearnedPattern } = require('../lib/approval-rule-validity');
const { parseRule } = require('../lib/permission-match');
const { isSafeRegex } = require('../approval-agent');
const { planBurnDown, applyBurnDown } = require('../lib/migrations/approval-rule-burn-down');

// require.resolve, not path.join(__dirname, '..', 'bin', …): the OSS export rewrites module
// specifiers (and layout-literal-lint counts a join argument that spells the bin dir).
const CLI = require.resolve('../bin/approval-rule-burn-down.js');
const DEPS = Object.freeze({ validatePermRule, validateLearnedPattern, parseRule, isSafeRegex });
const CLIENT_ID = '1234567-abcdefghijklmnopqrstuvwx.apps.googleusercontent.com';
const SECRET_RULE = `Bash(CLIENT_ID="${CLIENT_ID}")`;

// Shapes: each of these fails validatePermRule for a different reason.
const FAILING_PERM = [
  { rule: 'Read(//tmp/**)', code: 'glob_never_matches' },
  { rule: 'WebFetch(domain:example.com)', code: 'domain_never_matches' },
  { rule: 'Bash(rm *)', code: 'bash_glob_never_matches' },
  { rule: 'Bash(echo hi\nrm -rf /)', code: 'multiline' },
  { rule: SECRET_RULE, code: 'secret_like' },
];
const PASSING_PERM = [
  { rule: 'Bash(git status:*)', list_type: 'allow', scope: 'global', project: '__global__', exceptions: null },
  { rule: 'Read(*)', list_type: 'allow', scope: 'global', project: '__global__', exceptions: null },
  // Session-scoped network grant with exceptions (the boot collapse that erased
  // these rows is gone; a retire tool must leave them alone).
  { rule: 'Network(x.example.test)', list_type: 'allow', scope: 'session', project: 'fixture-proj', exceptions: '["*.other.test"]' },
];

const REFUSED_LEARNED = [
  { pattern: 'bash command', code: 'matches_bare_header' },
  { pattern: ':', code: 'too_unspecific' },
  { pattern: 'Edit', code: 'matches_bare_header' },
  { pattern: 'ls\\s', code: 'too_unspecific' },
];
const SPECIFIC_LEARNED = [
  'network raw\\.githubusercontent\\.com',
  'git\\s+(status|log|diff|branch|show)',
];
const DISABLED_LEARNED = 'unknown';

function buildFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rule-burndown-'));
  const dbModule = require('../db');
  const savedSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  try {
    tempDb.cloneDb(dir, { dbModule });
  } finally {
    if (savedSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedSplit;
  }
  dbModule.closeDb();

  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  const insPerm = db.prepare(
    'INSERT INTO perm_rules (rule, list_type, scope, project, always_ask, exceptions) VALUES (?, ?, ?, ?, 0, ?)',
  );
  for (const row of FAILING_PERM) insPerm.run(row.rule, 'allow', 'global', '__global__', null);
  for (const row of PASSING_PERM) insPerm.run(row.rule, row.list_type, row.scope, row.project, row.exceptions);
  const insRule = db.prepare(
    `INSERT INTO approval_rules (pattern, label, description, category, risk_level, enabled, times_matched)
     VALUES (?, '', 'fixture', 'fixture', 'low', ?, 0)`,
  );
  for (const row of REFUSED_LEARNED) insRule.run(row.pattern, 1);
  for (const pattern of SPECIFIC_LEARNED) insRule.run(pattern, 1);
  insRule.run(DISABLED_LEARNED, 0);
  return { dir, dbPath, db };
}

function permRows(db) {
  return db.prepare('SELECT * FROM perm_rules ORDER BY id').all();
}

function digest(db) {
  const hash = crypto.createHash('sha256');
  for (const table of ['perm_rules', 'approval_rules', 'perm_rules_retired']) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (!exists) continue;
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()) hash.update(`${table}:${JSON.stringify(row)}\n`);
  }
  return hash.digest('hex');
}

// The runner rides tests/env-guard.js into every node child through NODE_OPTIONS
// --require; that guard DELETES an inherited CTM_DATA_DIR and mints a private per-child
// dir, so a bare spawnSync override never reaches the CLI. CTM_TEST_CHILD_DATA_DIR is the
// guard's own opt-in seam ("honored verbatim"), which is what lets this suite exercise the
// live-data-dir refusal against a temp dir instead of ~/.memda/data.
function runCli(args, { dataDir } = {}) {
  const env = { ...process.env };
  if (dataDir) {
    env.CTM_TEST_CHILD_DATA_DIR = dataDir;
    env.CTM_DATA_DIR = dataDir;
  }
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
}

describe('plan + apply against a cloneDb fixture', () => {
  let fixture;

  before(() => { fixture = buildFixture(); });
  after(() => {
    try { fixture.db.close(); } catch { /* expected: the handle may already be closed by a test */ }
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  });

  it('plans exactly the rows that fail their validator', () => {
    const plan = planBurnDown(fixture.db, DEPS);
    assert.deepEqual(plan.permRetire.map((r) => [r.rule, r.code]), FAILING_PERM.map((r) => [r.rule, r.code]));
    assert.deepEqual(plan.approvalDisable.map((r) => [r.pattern, r.code]), REFUSED_LEARNED.map((r) => [r.pattern, r.code]));
  });

  it('archives the failing perm rows with their original ids and a reason; the passing rows are untouched', () => {
    const before = permRows(fixture.db);
    const passingBefore = before.filter((r) => PASSING_PERM.some((p) => p.rule === r.rule));
    const result = applyBurnDown(fixture.db, planBurnDown(fixture.db, DEPS));
    assert.deepEqual(result, { permRetired: FAILING_PERM.length, approvalDisabled: REFUSED_LEARNED.length });

    const retired = fixture.db.prepare('SELECT * FROM perm_rules_retired ORDER BY id').all();
    assert.equal(retired.length, FAILING_PERM.length);
    for (const row of FAILING_PERM) {
      const archived = retired.find((r) => r.rule === row.rule);
      assert.ok(archived, `expected ${row.rule} in perm_rules_retired`);
      const original = before.find((r) => r.rule === row.rule);
      assert.equal(archived.id, original.id);
      assert.equal(archived.retire_reason, row.code);
      assert.ok(archived.retired_at, 'retired_at must be stamped');
    }
    const passingAfter = permRows(fixture.db);
    assert.deepEqual(passingAfter, passingBefore, 'passing rows must be byte-identical');
  });

  it('disables the refused learned rows and leaves the specific and already-disabled rows alone', () => {
    const rows = fixture.db.prepare('SELECT * FROM approval_rules ORDER BY id').all();
    assert.equal(rows.length, REFUSED_LEARNED.length + SPECIFIC_LEARNED.length + 1, 'no approval_rules row is deleted');
    for (const row of REFUSED_LEARNED) {
      const found = rows.find((r) => r.pattern === row.pattern);
      assert.equal(found.enabled, 0);
      assert.equal(found.description, `fixture [retired: ${row.code}]`);
    }
    for (const pattern of SPECIFIC_LEARNED) {
      const found = rows.find((r) => r.pattern === pattern);
      assert.equal(found.enabled, 1);
      assert.equal(found.description, 'fixture');
    }
    const disabled = rows.find((r) => r.pattern === DISABLED_LEARNED);
    assert.equal(disabled.enabled, 0);
    assert.equal(disabled.description, 'fixture');
  });

  it('a second plan + apply changes 0 rows', () => {
    const digestBefore = digest(fixture.db);
    assert.deepEqual(applyBurnDown(fixture.db, planBurnDown(fixture.db, DEPS)), { permRetired: 0, approvalDisabled: 0 });
    assert.equal(digest(fixture.db), digestBefore);
  });

  it('one INSERT ... SELECT restores a retired row with its original id', () => {
    const columns = fixture.db.prepare('PRAGMA table_info(perm_rules)').all().map((c) => `"${c.name}"`).join(', ');
    const archived = fixture.db.prepare('SELECT * FROM perm_rules_retired ORDER BY id LIMIT 1').get();
    fixture.db.exec(
      `INSERT INTO perm_rules (${columns}) SELECT ${columns} FROM perm_rules_retired WHERE id = ${archived.id}`,
    );
    const restored = fixture.db.prepare('SELECT * FROM perm_rules WHERE id = ?').get(archived.id);
    assert.ok(restored, 'the restored row is back in perm_rules');
    assert.equal(restored.rule, archived.rule);
    assert.equal(restored.scope, archived.scope);
    assert.equal(restored.exceptions, archived.exceptions);
  });
});

describe('the CLI', () => {
  let fixture;
  let dataDir;

  before(() => {
    fixture = buildFixture();
    fixture.db.close();
    // The CLI refuses --apply on a path under the live data dir. Point the child's data
    // dir at a temp dir containing the fixture, so the refusal is exercised for real
    // without ever naming ~/.memda/data.
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rule-burndown-data-'));
    fs.copyFileSync(fixture.dbPath, path.join(dataDir, 'task-manager.db'));
  });
  after(() => {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('a dry run prints the counts and leaves every row unchanged', () => {
    const db = new Database(fixture.dbPath, { readonly: true });
    let before;
    try { before = digest(db); } finally { db.close(); }

    const run = runCli(['--db', fixture.dbPath]);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.permRetire.count, FAILING_PERM.length);
    assert.deepEqual(report.permRetire.byCode, {
      glob_never_matches: 1, domain_never_matches: 1, bash_glob_never_matches: 1, multiline: 1, secret_like: 1,
    });
    assert.equal(report.approvalDisable.count, REFUSED_LEARNED.length);
    assert.equal(report.permRetire.rows.length, FAILING_PERM.length);

    const after = new Database(fixture.dbPath, { readonly: true });
    try {
      assert.equal(digest(after), before, 'a dry run must not change a single row');
      assert.equal(after.prepare('SELECT COUNT(*) AS n FROM perm_rules').get().n, FAILING_PERM.length + PASSING_PERM.length);
    } finally { after.close(); }
  });

  it('the redacted preview never carries the fixture client id', () => {
    const run = runCli(['--db', fixture.dbPath]);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(CLIENT_ID), 'the raw client id must never reach stdout');
    assert.ok(!/client_id/i.test(run.stdout), 'the secret-like literal must be masked');
    const report = JSON.parse(run.stdout);
    const secretRow = report.permRetire.rows.find((r) => r.preview.includes('[redacted]'));
    assert.ok(secretRow, 'the secret-bearing rule must be redacted in its preview');
    assert.ok(secretRow.preview.length <= 40);
    // Nothing after the keyword survives: a partial value tail is still a leak.
    assert.ok(secretRow.preview.endsWith('[redacted]'), secretRow.preview);
  });

  it('--apply under the live data dir exits 2 without --allow-live-db, and applies with it', () => {
    const dbInDataDir = path.join(dataDir, 'task-manager.db');
    const refused = runCli(['--db', dbInDataDir, '--apply'], { dataDir });
    assert.equal(refused.status, 2, `expected exit 2, got ${refused.status}: ${refused.stdout}`);
    assert.match(refused.stderr, /refusing --apply/);
    const check = new Database(dbInDataDir, { readonly: true });
    try { assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name = 'perm_rules_retired'").get(), undefined); } finally { check.close(); }

    const allowed = runCli(['--db', dbInDataDir, '--apply', '--allow-live-db'], { dataDir });
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.deepEqual(JSON.parse(allowed.stdout), { permRetired: FAILING_PERM.length, approvalDisabled: REFUSED_LEARNED.length });
  });

  it('requires --db', () => {
    const run = runCli([]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--db <path> is required/);
  });
});
