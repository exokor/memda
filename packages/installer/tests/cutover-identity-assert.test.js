'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// packages/installer/lib/cutover/identity-assert.js: reads the four stored fingerprints back and
// recomputes the boot's formulas for the final data dir. Gate 2's parity test lives here: the list of
// stored-fingerprint sites the assertion checks must equal the four named in the header of
// packages/installer/lib/migrate/identity-carry.js, and its own formulas must equal the boot's.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { assertIdentityForDataDir, STORED_FINGERPRINT_SITES, describeIdentityFailure } = require('../lib/cutover/identity-assert');
const { integrityStep } = require('../lib/cutover/integrity-step');
const { CURRENT } = require('../lib/brand');
const { tmpDir } = require('./helpers');
const { computeHostFingerprint } = require('@memda/shared/host-identity');

const HOST = os.hostname();
const PORT = 4599;

// Built with the BOOT's own formula (not identity-assert's), so a wrong formula there fails.
function build(t, { link = false } = {}) {
  const root = tmpDir(t, 'identity-assert-');
  const realData = path.join(root, 'real', CURRENT.homeDirName, 'data');
  fs.mkdirSync(realData, { recursive: true });
  let dataDir = realData;
  if (link) {
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
    dataDir = path.join(root, 'link', CURRENT.homeDirName, 'data');
  }
  const brainFp = computeHostFingerprint({ hostname: HOST, port: '', dbPath: path.join(fs.realpathSync(realData), CURRENT.brainDbFile) });
  const ctmFp = computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });
  const brain = new DatabaseSync(path.join(dataDir, CURRENT.brainDbFile));
  brain.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  brain.prepare('INSERT INTO kv_store VALUES (?, ?, ?)').run('brain_instance_identity', JSON.stringify({
    instanceId: 'x-1', hostFingerprint: brainFp, identityFilePath: path.join(fs.realpathSync(realData), CURRENT.brainIdentityFile),
  }), 't');
  brain.close();
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec('CREATE TABLE instance_identity (instance_id TEXT, host_fingerprint TEXT)');
  core.prepare('INSERT INTO instance_identity VALUES (?, ?)').run('c-1', ctmFp);
  core.close();
  fs.writeFileSync(path.join(dataDir, CURRENT.brainIdentityFile), JSON.stringify({ instanceId: 'x-1', hostFingerprint: brainFp }));
  fs.writeFileSync(path.join(dataDir, 'instance-id.json'), JSON.stringify({ instanceId: 'c-1', hostFingerprint: ctmFp }));
  return { dataDir, brainFp, ctmFp };
}

const run = (dataDir, extra = {}) => assertIdentityForDataDir({ dataDir, port: PORT, brainDbName: CURRENT.brainDbFile, ...extra });
const failedStores = (report) => report.checks.filter((c) => !c.ok).map((c) => c.store);

test('formulas match the boot for a plain and a symlinked data dir (brain realpath, CTM as spelled)', (t) => {
  for (const link of [false, true]) {
    const { dataDir } = build(t, { link });
    const report = run(dataDir);
    assert.deepEqual(failedStores(report), [], `link=${link}: ${describeIdentityFailure(report)}`);
    assert.equal(report.ok, true);
  }
});

test('each of the four stores fails on its own, naming only the store and a reason', (t) => {
  const mutate = {
    'brain-file': (d) => fs.writeFileSync(path.join(d, CURRENT.brainIdentityFile), JSON.stringify({ hostFingerprint: 'f'.repeat(24) })),
    'brain-kv': (d) => { const db = new DatabaseSync(path.join(d, CURRENT.brainDbFile)); db.prepare('UPDATE kv_store SET value = ?').run(JSON.stringify({ hostFingerprint: 'f'.repeat(24) })); db.close(); },
    'ctm-file': (d) => fs.writeFileSync(path.join(d, 'instance-id.json'), JSON.stringify({ hostFingerprint: 'f'.repeat(24) })),
    'ctm-row': (d) => { const db = new DatabaseSync(path.join(d, 'core.db')); db.prepare('UPDATE instance_identity SET host_fingerprint = ?').run('f'.repeat(24)); db.close(); },
  };
  for (const [store, change] of Object.entries(mutate)) {
    const { dataDir, brainFp, ctmFp } = build(t);
    change(dataDir);
    const report = run(dataDir);
    assert.equal(report.ok, false, store);
    assert.deepEqual(failedStores(report), [store], `only ${store} is wrong`);
    const text = JSON.stringify(report) + describeIdentityFailure(report);
    assert.equal(text.includes(brainFp) || text.includes(ctmFp) || text.includes('f'.repeat(24)), false, 'no fingerprint value in the report');
  }
});

test('the kv identityFilePath must name the final data dir', (t) => {
  const { dataDir, brainFp } = build(t);
  const db = new DatabaseSync(path.join(dataDir, CURRENT.brainDbFile));
  db.prepare('UPDATE kv_store SET value = ?').run(JSON.stringify({ hostFingerprint: brainFp, identityFilePath: '/elsewhere/x.json' }));
  db.close();
  assert.deepEqual(failedStores(run(dataDir)), ['brain-kv']);
});

test('an unresolved port is NOT ok: the CTM stores are reported, never skipped silently', (t) => {
  const { dataDir } = build(t);
  const report = assertIdentityForDataDir({ dataDir, port: undefined, brainDbName: CURRENT.brainDbFile });
  assert.equal(report.ok, false);
  assert.deepEqual(failedStores(report), ['ctm-file', 'ctm-row']);
});

test('an unreadable store fails; an absent store is reported absent (not a pass by omission)', (t) => {
  const { dataDir } = build(t);
  fs.writeFileSync(path.join(dataDir, 'instance-id.json'), '{ not json');
  assert.deepEqual(failedStores(run(dataDir)), ['ctm-file']);
  const empty = tmpDir(t, 'identity-assert-empty-');
  const report = run(empty);
  assert.equal(report.ok, true);
  assert.ok(report.checks.every((c) => /^absent/.test(c.reason)), 'every store says why it passed');
});

// ---- Gate 2: parity with the sites the boot compares, as named in identity-carry.js's header --------

function headerSites(text) {
  const start = text.indexOf('The four stored fingerprints');
  assert.ok(start > 0, 'identity-carry.js header names the stored fingerprints');
  const lines = text.slice(start).split('\n').slice(1);
  const sites = [];
  for (const line of lines) {
    if (/^\/\/\s*$/.test(line)) { if (sites.length) break; continue; }
    const m = /^\/\/   (\S.*?)\s{2,}\S/.exec(line);
    if (m) sites.push(m[1].trim().toLowerCase());
  }
  return sites;
}

test('Gate 2 parity: the stored-fingerprint sites equal the four named in identity-carry.js', () => {
  const header = headerSites(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'identity-carry.js'), 'utf8'));
  assert.equal(header.length, 4, `the header names four sites: ${header.join(' | ')}`);
  assert.deepEqual(STORED_FINGERPRINT_SITES.map((s) => s.label.toLowerCase()).sort(), [...header].sort());
  // ... and every site is actually checked by a run (a listed-but-unchecked site cannot hide).
  const { dataDir } = build({ after: (fn) => process.on('exit', fn) });
  assert.deepEqual(run(dataDir).checks.map((c) => c.store).sort(), STORED_FINGERPRINT_SITES.map((s) => s.store).sort());
  // the comparison is able to fail: a fifth header line is a difference
  assert.notDeepEqual([...header, 'a fifth site'].sort(), STORED_FINGERPRINT_SITES.map((s) => s.label.toLowerCase()).sort());
});

// ---- the integrity step reports the identity result separately, even with NO integrity targets -----

test('integrityTargets [] still runs the identity assertion and a wrong stamp fails the step', (t) => {
  const { dataDir } = build(t);
  const home = path.resolve(dataDir, '..', '..');
  const ctx = (extra = {}) => ({
    result: { migrate: { ok: true, fromStaged: { renamed: true, integrity: [] } }, refusals: [] },
    now: () => 'T0', note: () => {}, home, brand: { current: CURRENT }, port: PORT, fs, ...extra,
  });
  const good = ctx();
  const green = integrityStep(good);
  assert.equal(green.failed, undefined);
  assert.equal(good.result.integrity.ok, true);
  assert.equal(good.result.integrity.identity.ok, true);
  assert.deepEqual(good.result.integrity.dbs, [], 'DB integrity and identity are separate entries');

  fs.writeFileSync(path.join(dataDir, 'instance-id.json'), JSON.stringify({ hostFingerprint: 'f'.repeat(24) }));
  const bad = ctx();
  const red = integrityStep(bad);
  assert.equal(red.failed, true, 'ok = DB integrity AND identity');
  assert.equal(bad.result.integrity.ok, false);
  assert.deepEqual(failedStores(bad.result.integrity.identity), ['ctm-file']);
  assert.match(bad.result.refusals.join(' '), /integrity_failed: identity \(ctm-file: /);
});
