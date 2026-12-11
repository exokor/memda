'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The verifier's label-agnostic comparison of SEALED provider credentials (verify-sealed.js), the
// rehearsal-verify regression.
//
//   The migrator's target repair re-seals every legacy-sealed `model_providers.api_key_encrypted` row
//   under the TARGET brand's AAD label with a FRESH RANDOM IV. The apply's own verify-dbs step runs
//   BEFORE that repair, so it compares unchanged bytes; the `rehearse` verb re-runs the verifier AFTER
//   the whole apply, and a byte comparison then reads the SAME credential as a mismatch -- in the export
//   (non-identity brand pair) `1 mismatch(es)` for the resealed row.
//
//   verify-sealed.js opens each side with its OWN key under EITHER label and compares the PLAINTEXT by
//   digest, so a resealed row compares equal while a genuinely different credential (or one that opens
//   under neither label) still mismatches exactly as the byte comparison did. This file drives the
//   verifier DIRECTLY (never through a whole run) with the NON-identity brand pair the oss export
//   produces -- in tools the pair is the identity and every row reads alreadyCurrent, so the behavior
//   under test is invisible.
//
// Safety: the fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there before the
// first write. No real data home (~/.memda, ~/.memda), no service, no port, no network, no whole-repo
// gate. No test prints a key, a hash or a credential: the assertions compare counts, columns and booleans
// in memory only.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { verifyDb } = require('../lib/migrate/verify');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { sealLabel, sealValue, providerKeyPath } = require('../lib/migrate/provider-keys');
const { tmpDir } = require('./helpers');

// The NON-identity brand pair (the export's), built as tests/migrate-provider-keys.test.js builds it:
// the export renames CURRENT, never LEGACY, so the two AAD labels differ and the re-seal is observable.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = {
  ...CURRENT,
  stateDirId: exportSpelling(CURRENT.stateDirId),
  spellings: EXPORT_SPELLINGS,
  brainDbFile: exportSpelling(CURRENT.brainDbFile),
  brainIdentityFile: exportSpelling(CURRENT.brainIdentityFile),
};
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

// The manifest for the brain DB, keyed by the CURRENT (mapped) file name, exercising exactly the ONE
// table/column the opener reaches: `model_providers.api_key_encrypted`, class `secret` (the class whose
// old value was a byte comparison). The other columns are the plain/semantic shapes the brain schema has.
const MAPPED_BRAIN = EXPORT_CURRENT.brainDbFile;
const CLASSES = {
  schema: 1,
  dbs: {
    [MAPPED_BRAIN]: {
      tables: {
        model_providers: { id: 'plain', name: 'semantic', api_key_encrypted: 'secret' },
      },
    },
  },
};

// The scratch key every fixture is sealed with, and the invented credentials it protects. Neither is
// ever written to a report: the assertions compare them in memory only.
const KEY = crypto.randomBytes(32);
const PLAINTEXT_A = 'sk-example-alpha-000';
const PLAINTEXT_B = 'sk-example-bravo-111';

const writeKey = (brainDir) => {
  fs.mkdirSync(path.dirname(providerKeyPath(brainDir)), { recursive: true });
  fs.writeFileSync(providerKeyPath(brainDir), KEY, { mode: 0o600 });
};

// A hand-written brain with ONE `model_providers` row, its `api_key_encrypted` cell exactly `value`.
// The DDL names only the manifest's columns, so nothing is unclassified.
function writeBrain(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE model_providers (id TEXT PRIMARY KEY, name TEXT, api_key_encrypted TEXT)');
    db.prepare('INSERT INTO model_providers (id, name, api_key_encrypted) VALUES (?, ?, ?)').run('p1', 'provider-p1', value);
  } finally {
    db.close();
  }
}

// Verify directly with the non-identity pair. The source and target are DIFFERENT files; by default both
// sit in `dir`, so one key file (writeKey(dir)) is beside both. A caller may split them into separate
// directories through srcDir/dstDir and say which side carries a key file, so a scenario where only ONE
// side has its key (the migrator's pre-repair shape) is reachable.
function verify(dir, { srcDir = dir, dstDir = dir, srcKey = true, dstKey = true } = {}) {
  if (srcKey) writeKey(srcDir);
  if (dstKey) writeKey(dstDir);
  const srcPath = path.join(srcDir, LEGACY.brainDbFile);
  const dstPath = path.join(dstDir, MAPPED_BRAIN);
  return verifyDb({ srcPath, dstPath, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND, fromHome: srcDir, toHome: dstDir, stagingDir: dstDir });
}

test('a resealed credential (same plaintext, current label, fresh IV) verifies ok', (t) => {
  const dir = tmpDir(t, 'migrate-verify-sealed-');
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);
  const sealedSrc = sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXT_A, KEY);
  const sealedDst = sealValue(sealLabel(BRAND, 'current'), PLAINTEXT_A, KEY);

  writeBrain(path.join(dir, LEGACY.brainDbFile), sealedSrc);
  writeBrain(path.join(dir, MAPPED_BRAIN), sealedDst);
  // Precondition of the scenario: the two ciphertexts really differ (a fresh IV), so the byte
  // comparison would flag a mismatch and only the digest comparison can pass it.
  assert.notEqual(sealedSrc, sealedDst);

  const result = verify(dir);
  assert.deepEqual(result.mismatches, [], JSON.stringify(result.mismatches));
  assert.equal(result.ok, true);
  assert.equal(result.tables.model_providers.expectedRows, 1);
  assert.equal(result.tables.model_providers.actualRows, 1);
  assert.equal(result.tables.model_providers.bucketsMismatched, 0);
});

test('a credential resealed from a DIFFERENT plaintext is exactly one value mismatch, and reports no secret', (t) => {
  const dir = tmpDir(t, 'migrate-verify-sealed-');
  const sealedSrc = sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXT_A, KEY);
  const sealedDst = sealValue(sealLabel(BRAND, 'current'), PLAINTEXT_B, KEY);

  writeBrain(path.join(dir, LEGACY.brainDbFile), sealedSrc);
  writeBrain(path.join(dir, MAPPED_BRAIN), sealedDst);

  const result = verify(dir);
  assert.deepEqual(result.mismatches, [{ table: 'model_providers', pk: 'p1', column: 'api_key_encrypted', kind: 'value' }]);
  assert.equal(result.ok, false);

  // The report names the column and the row, and carries neither a plaintext, nor either ciphertext, nor
  // the key -- the digest lives only in memory.
  const printed = JSON.stringify(result);
  for (const secret of [PLAINTEXT_A, PLAINTEXT_B, sealedSrc, sealedDst, KEY.toString('hex'), KEY.toString('base64')]) {
    assert.equal(printed.includes(secret), false, 'a report must never carry a credential, a ciphertext or a key');
  }
});

test('with the target key file missing the resealed row mismatches (today\'s byte comparison, preserved)', (t) => {
  const dir = tmpDir(t, 'migrate-verify-sealed-');
  // The two brains in SEPARATE directories: the source home still carries its key, the target key has not
  // been carried yet. makeSealedOpener needs BOTH keys, so it returns null and the verifier compares bytes.
  const srcDir = path.join(dir, 'source');
  const dstDir = path.join(dir, 'target');
  const sealedSrc = sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXT_A, KEY);
  const sealedDst = sealValue(sealLabel(BRAND, 'current'), PLAINTEXT_A, KEY);

  writeBrain(path.join(srcDir, LEGACY.brainDbFile), sealedSrc);
  writeBrain(path.join(dstDir, MAPPED_BRAIN), sealedDst);
  // The scenario the name describes is real: the source side carries its key and the target side does not,
  // so makeSealedOpener (which needs BOTH keys) is null and the byte comparison reports the resealed row.
  const result = verify(dir, { srcDir, dstDir, dstKey: false });
  assert.equal(fs.existsSync(providerKeyPath(srcDir)), true, 'the source key file is present');
  assert.equal(fs.existsSync(providerKeyPath(dstDir)), false, 'the target key file is absent');
  assert.deepEqual(result.mismatches, [{ table: 'model_providers', pk: 'p1', column: 'api_key_encrypted', kind: 'value' }]);
  assert.equal(result.ok, false);
});

test('identical bytes on both sides with no key files verify ok (the apply\'s pre-repair shape)', (t) => {
  const dir = tmpDir(t, 'migrate-verify-sealed-');
  const sealed = sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXT_A, KEY);

  writeBrain(path.join(dir, LEGACY.brainDbFile), sealed);
  writeBrain(path.join(dir, MAPPED_BRAIN), sealed);

  const result = verify(dir, { srcKey: false, dstKey: false });
  assert.deepEqual(result.mismatches, []);
  assert.equal(result.ok, true);
  assert.equal(result.tables.model_providers.bucketsMismatched, 0);
});

test('verify-sealed.js loads no migrator module (AC-M3b independence)', () => {
  const modulePath = path.join(__dirname, '..', 'lib', 'migrate', 'verify-sealed.js');
  const script = `
const Module = require('node:module');
const loaded = new Set();
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  try {
    loaded.add(Module._resolveFilename(request, parent, isMain));
  } catch (error) {
    if (!(error instanceof Error)) throw error; /* expected: non-resolvable request */
  }
  return orig.apply(this, arguments);
};
require(process.argv[1]);
process.stdout.write(JSON.stringify([...loaded]));
`;
  const out = execFileSync(process.execPath, ['-e', script, modulePath], { encoding: 'utf8' });
  const loaded = JSON.parse(out);
  // No migrator module at all: not maps.js or engine.js and not provider-keys.js (the
  // module whose re-seal this verifier must not share code with), nor any other file under lib/migrate.
  const forbidden = loaded.filter((p) => /[\\/]migrate[\\/][^\\/]+\.js$/.test(p) && p !== modulePath);
  assert.deepEqual(forbidden, [], `verify-sealed.js must not load a migrator module: ${forbidden.join(', ')}`);
  assert.ok(loaded.some((p) => p === modulePath), 'the child must actually have loaded verify-sealed.js');
  assert.ok(loaded.some((p) => p.endsWith(path.join('lib', 'brand.js'))), 'verify-sealed.js takes its label data from brand.js');
});
