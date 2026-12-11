'use strict';

/*
 * Proves the base-resident stray repair (lib/domain-base-resident-sweep.js) and the
 * Gate 4 blindness it closes (lib/domain-split-boot-assertion.js).
 *
 * The defect these pin: a table that is BOTH domain-classified (e.g. 'core') and
 * base-resident could be copied into core.db by a migration enrolled before the
 * table joined BASE_RESIDENT_TABLES. Every reader routes to base via dbFor(), so
 * the copy is unreachable, never pruned, never revoked — and Gate 4 could not see
 * it, because domainForTable() says 'core' and core.db is allowed to hold 'core'.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { sweepBaseResidentStrays, isSweepEnabled } = require('../lib/domain-base-resident-sweep');
const { checkDomainFileOwnership } = require('../lib/domain-split-boot-assertion');
const { BASE_RESIDENT_TABLES } = require('../lib/db-domains');

// A table that is base-resident AND classified to the 'core' domain — the exact
// shape that made this invisible. Picked from the canonical set so the test
// tracks db-domains.js rather than hardcoding an assumption.
const STRAY_TABLE = 'ctm_device_tokens';

let tmpDir;
const openHandles = [];

function openDb(name) {
  const db = new Database(path.join(tmpDir, name));
  openHandles.push(db);
  return db;
}

test.before(() => {
  assert.ok(BASE_RESIDENT_TABLES.has(STRAY_TABLE), `${STRAY_TABLE} must be base-resident for this test to mean anything`);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sweep-'));
});

test.after(() => {
  for (const h of openHandles) { try { h.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('sweep drops a base-resident stray from the sibling file and leaves base untouched', () => {
  const base = openDb('base-1.db');
  const core = openDb('core-1.db');
  base.exec(`CREATE TABLE ${STRAY_TABLE} (id INTEGER PRIMARY KEY, tok TEXT)`);
  base.exec(`INSERT INTO ${STRAY_TABLE} (id, tok) VALUES (1,'live-a'), (2,'live-b')`);
  // The stray: a frozen copy with DIFFERENT contents, as a real stale snapshot would be.
  core.exec(`CREATE TABLE ${STRAY_TABLE} (id INTEGER PRIMARY KEY, tok TEXT)`);
  core.exec(`INSERT INTO ${STRAY_TABLE} (id, tok) VALUES (1,'revoked-a')`);
  core.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)'); // legitimate core-domain table

  const report = sweepBaseResidentStrays({ baseDb: base, siblingDb: core, domain: 'core', logger: { warn() {}, error() {} } });

  assert.deepStrictEqual(report.dropped, [{ table: STRAY_TABLE, rows: 1 }]);
  assert.strictEqual(report.refused.length, 0);
  assert.strictEqual(report.failed.length, 0);
  assert.strictEqual(report.ok, true);

  const stillInCore = core.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(STRAY_TABLE);
  assert.strictEqual(stillInCore, undefined, 'stray must be gone from the sibling file');
  assert.strictEqual(base.prepare(`SELECT COUNT(*) n FROM ${STRAY_TABLE}`).get().n, 2, 'base must be untouched');
  assert.ok(
    core.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get(),
    'a legitimate core-domain table must survive the sweep',
  );
});

test('sweep REFUSES to drop when the table is absent from base — never destroy the only copy', () => {
  const base = openDb('base-2.db');
  const core = openDb('core-2.db');
  core.exec(`CREATE TABLE ${STRAY_TABLE} (id INTEGER PRIMARY KEY, tok TEXT)`);
  core.exec(`INSERT INTO ${STRAY_TABLE} (id, tok) VALUES (1,'only-copy')`);

  const errors = [];
  const report = sweepBaseResidentStrays({
    baseDb: base, siblingDb: core, domain: 'core', logger: { warn() {}, error: (m) => errors.push(m) },
  });

  assert.strictEqual(report.dropped.length, 0);
  assert.strictEqual(report.refused.length, 1);
  assert.strictEqual(report.refused[0].table, STRAY_TABLE);
  assert.strictEqual(report.ok, false, 'a refusal must not report ok');
  assert.match(errors.join('\n'), /REFUSED to drop/);
  assert.strictEqual(
    core.prepare(`SELECT COUNT(*) n FROM ${STRAY_TABLE}`).get().n, 1,
    'the only copy must survive',
  );
});

test('sweep is idempotent — a clean install is a no-op', () => {
  const base = openDb('base-3.db');
  const core = openDb('core-3.db');
  base.exec(`CREATE TABLE ${STRAY_TABLE} (id INTEGER PRIMARY KEY)`);
  core.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');

  const first = sweepBaseResidentStrays({ baseDb: base, siblingDb: core, domain: 'core', logger: { warn() {}, error() {} } });
  const second = sweepBaseResidentStrays({ baseDb: base, siblingDb: core, domain: 'core', logger: { warn() {}, error() {} } });

  assert.deepStrictEqual(first.dropped, []);
  assert.deepStrictEqual(second.dropped, []);
  assert.strictEqual(second.ok, true);
});

test('Gate 4 now flags a base-resident stray in a sibling file (it used to pass)', () => {
  const base = openDb('base-4.db');
  const core = openDb('core-4.db');
  base.exec(`CREATE TABLE ${STRAY_TABLE} (id INTEGER PRIMARY KEY)`);
  base.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  core.exec(`CREATE TABLE ${STRAY_TABLE} (id INTEGER PRIMARY KEY)`);

  const check = checkDomainFileOwnership({
    firehose: base,
    core,
    routingFlags: { core: 'flipped' },
  });

  assert.strictEqual(check.ok, false, 'a base-resident copy in core.db must be a violation');
  const v = check.violations.find((x) => x.table === STRAY_TABLE && x.file === 'core');
  assert.ok(v, `expected a core-file violation for ${STRAY_TABLE}, got ${JSON.stringify(check.violations)}`);
  assert.match(v.reason, /base-resident/);
});

test('Gate 4 still accepts base-resident tables in the base file itself', () => {
  const base = openDb('base-5.db');
  base.exec(`CREATE TABLE ${STRAY_TABLE} (id INTEGER PRIMARY KEY)`);
  base.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');

  const check = checkDomainFileOwnership({ firehose: base, routingFlags: { core: 'flipped' } });

  const stray = check.violations.find((x) => x.table === STRAY_TABLE);
  assert.strictEqual(stray, undefined, 'base-resident tables are legitimate in the base file even when their domain is flipped');
});

test('sweep survives FK edges between strays regardless of creation order, and counts cascade victims accurately', () => {
  // Real shapes from the live schema: ctm_device_claims -> ctm_device_tokens is
  // NO ACTION; ctm_webauthn_credentials -> ctm_device_tokens is CASCADE. Both
  // referencing tables must be base-resident for this test to model reality.
  assert.ok(BASE_RESIDENT_TABLES.has('ctm_device_claims'));
  assert.ok(BASE_RESIDENT_TABLES.has('ctm_webauthn_credentials'));

  const base = openDb('base-6.db');
  const core = openDb('core-6.db');
  for (const db of [base, core]) {
    // Parent created FIRST so sqlite_master order would drop it first — under
    // foreign_keys=ON that ordering makes DROP TABLE fail on the NO ACTION
    // child (implicit DELETE FROM violates the FK), which is exactly the
    // order-dependent outage the FK-off sweep must be immune to.
    db.exec(`CREATE TABLE ${STRAY_TABLE} (id TEXT PRIMARY KEY)`);
    db.exec(`CREATE TABLE ctm_device_claims (id TEXT PRIMARY KEY, token_id TEXT REFERENCES ${STRAY_TABLE}(id))`);
    db.exec(`CREATE TABLE ctm_webauthn_credentials (id TEXT PRIMARY KEY, token_id TEXT NOT NULL REFERENCES ${STRAY_TABLE}(id) ON DELETE CASCADE)`);
  }
  core.exec(`INSERT INTO ${STRAY_TABLE} (id) VALUES ('tok1')`);
  core.exec("INSERT INTO ctm_device_claims (id, token_id) VALUES ('claim1','tok1')");
  core.exec("INSERT INTO ctm_webauthn_credentials (id, token_id) VALUES ('cred1','tok1'), ('cred2','tok1')");
  assert.strictEqual(core.pragma('foreign_keys', { simple: true }), 1, 'handle must start with FK enforcement ON for this test to prove anything');

  const report = sweepBaseResidentStrays({ baseDb: base, siblingDb: core, domain: 'core', logger: { warn() {}, error() {} } });

  assert.strictEqual(report.failed.length, 0, `no order-dependent DROP failures: ${JSON.stringify(report.failed)}`);
  assert.strictEqual(report.ok, true);
  const byTable = Object.fromEntries(report.dropped.map((d) => [d.table, d.rows]));
  assert.strictEqual(byTable[STRAY_TABLE], 1);
  assert.strictEqual(byTable.ctm_device_claims, 1);
  assert.strictEqual(byTable.ctm_webauthn_credentials, 2, 'cascade child must be counted before anything is dropped');
  assert.strictEqual(
    core.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN (?,?,?)")
      .get(STRAY_TABLE, 'ctm_device_claims', 'ctm_webauthn_credentials').n,
    0, 'all three strays must be gone',
  );
  assert.strictEqual(core.pragma('foreign_keys', { simple: true }), 1, 'FK enforcement must be restored after the sweep');
});

test('sweep is default-ON with an opt-out kill switch', () => {
  assert.strictEqual(isSweepEnabled({}), true, 'must default ON — a repair nobody enables repairs nothing');
  assert.strictEqual(isSweepEnabled({ CTM_DOMAIN_SPLIT_BASE_RESIDENT_SWEEP: '1' }), true);
  assert.strictEqual(isSweepEnabled({ CTM_DOMAIN_SPLIT_BASE_RESIDENT_SWEEP: '0' }), false);
});
