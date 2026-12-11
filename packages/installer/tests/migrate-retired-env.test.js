// @test-inputs: ../lib/brand.js ../lib/migrate/maps.js ../lib/migrate/files.js ../lib/migrate/index.js
'use strict';
// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const { LEGACY, CURRENT } = require('../lib/brand');
const { createMaps } = require('../lib/migrate/maps');
const { transformers } = require('../lib/migrate/files');
const { formatMigrate, runMigrate } = require('../lib/migrate');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const retiredPrefix = LEGACY.spellings[7];
const canonicalPrefix = LEGACY.spellings[6];
const retired = (suffix) => `${retiredPrefix}_${suffix}`;
const canonical = (suffix) => `${canonicalPrefix}_${suffix}`;
const exportCurrent = { ...CURRENT, spellings: ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'] };

test('retired environment table contains all 50 env-var rows and both directions', () => {
  assert.equal(Object.keys(LEGACY.retiredEnvNames).length, 50);
  assert.ok(Object.isFrozen(LEGACY.retiredEnvNames));
  for (const suffix of ['DATA_DIR', 'PORT', 'API_TOKEN']) assert.equal(LEGACY.retiredEnvNames[retired(suffix)], canonical(suffix));
  for (const suffix of ['PROVIDER', 'PLUGINS']) assert.equal(LEGACY.retiredEnvNames[canonical(suffix)], retired(suffix));
});

for (const [label, current] of [['identity', { ...CURRENT, spellings: LEGACY.spellings }], ['export', exportCurrent]]) {
  const maps = createMaps({ legacy: LEGACY, current, fromHome: '/source', toHome: '/target' });
  const target = (suffix) => maps.mapName(canonical(suffix));
  test(`${label}: retired keys rename while prose and unrelated keys survive`, () => {
    // API_TOKEN and DB_PATH: two retired names whose spellings are NOT process-owned. The names this
    // test used before (PORT, DATA_DIR) are in the process-owned class, which the transformer now
    // DROPS instead of renaming (tests/migrate-env-switch.test.js pins that), so the rename rule this
    // test is about is exercised on names the class does not claim.
    const prose = `# ${retired('DB_PATH')}=3\nmentions ${retired('DB_PATH')}\nUNRELATED=ok\n`;
    const out = transformers.dotenv(`${retired('API_TOKEN')}=/x\n${retired('DB_PATH')}=1234\n${prose}`, maps);
    assert.equal(out.text, `${target('API_TOKEN')}=/x\n${target('DB_PATH')}=1234\n${prose}`);
    assert.deepEqual(out.meta.retiredEnvRenamed, ['API_TOKEN', 'DB_PATH'].map((suffix) => ({ from: retired(suffix), to: target(suffix) })));
  });
  for (const reverse of [false, true]) test(`${label}: canonical value wins in order ${reverse}`, () => {
    const lines = [`${retired('API_TOKEN')}=1`, `${canonical('API_TOKEN')}=2`];
    if (reverse) lines.reverse();
    const out = transformers.dotenv(lines.join('\r\n'), maps);
    const expected = [`# migrated: duplicate of ${target('API_TOKEN')}: ${retired('API_TOKEN')}=`, `${target('API_TOKEN')}=2`];
    if (reverse) expected.reverse();
    assert.equal(out.text, expected.join('\r\n'));
    assert.deepEqual(out.meta.duplicates, [{ kept: target('API_TOKEN'), droppedKey: retired('API_TOKEN'), retired: true }]);
    assert.deepEqual(out.meta.retiredEnvRenamed, [{ from: retired('API_TOKEN'), to: target('API_TOKEN'), collision: true }]);
    const summary = formatMigrate({ ok: true, dryRun: true, dbs: [], files: {}, source: { root: '/source' }, target: { root: '/target' }, refusals: [], retiredEnvRenamed: out.meta.retiredEnvRenamed.map((row) => ({ file: 'data/.env', ...row })) });
    assert.ok(summary.includes(`  ! retired env: data/.env: ${retired('API_TOKEN')} dropped, ${target('API_TOKEN')} kept`));
  });
  test(`${label}: ordinary duplicates still keep the first occurrence`, () => {
    const out = transformers.dotenv('OTHER=1\nOTHER=2\n', maps);
    assert.equal(out.text, 'OTHER=1\n# migrated: duplicate of OTHER: OTHER=\n');
    assert.deepEqual(out.meta.duplicates, [{ kept: 'OTHER', droppedKey: 'OTHER' }]);
  });
}

test('dry-run JSON and human summary report every collision with its source file', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-env-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const from = path.join(base, 'source', LEGACY.homeDirName);
  const data = path.join(from, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, '.env'), `${retired('API_TOKEN')}=1\n${canonical('API_TOKEN')}=2\n`);
  const logs = [];
  const current = { ...CURRENT, spellings: LEGACY.spellings, homeDirName: LEGACY.homeDirName };
  const result = await runMigrate({ from, home: path.join(base, 'target'), dryRun: true, sandbox: true,
    brand: { legacy: LEGACY, current }, log: (line) => logs.push(line) });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(JSON.parse(JSON.stringify(result)).retiredEnvRenamed,
    [{ file: 'data/.env', from: retired('API_TOKEN'), to: canonical('API_TOKEN'), collision: true }]);
  assert.ok(logs.join('\n').includes(`  ! retired env: data/.env: ${retired('API_TOKEN')} dropped, ${canonical('API_TOKEN')} kept`));
  assert.equal(fs.existsSync(path.join(base, 'target', current.homeDirName)), false);
});
