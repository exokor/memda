'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// `migrate --rehearse` must run its inner
// apply under the SAME brand pair it resolved the source and copy paths with. The inner apply used to fall
// back to the default (identity) pair, so a NON-identity brand -- the exported product's -- made the
// apply's `--from` shape check refuse the very copy the rehearsal had just built
// (`<copy>/<brand.legacy.homeDirName>`), and, once that was forwarded, the file step still looked for the
// source under a hardcoded `LEGACY.homeDirName` (files.js `planFiles` srcRoot) and its copyfile of the
// brain and every classified file hit ENOENT.
//
// Driven through the real entry points: `runRehearseVerb` (with a recording `apply`, so the brand the
// inner apply actually receives is observable) and `runMigrate({ verb: 'rehearse' })` end to end, whose
// fixture is built from the committed manifest so the census is clean by construction.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { runRehearseVerb } = require('../lib/migrate/rehearse');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

// A non-identity brand pair: the exported product's shape, in the one field the source/copy paths and the
// inner apply's `--from` check read. Inside this tools tree LEGACY === CURRENT in
// homeDirName, so a pair whose legacy home dir name differs is the only way to see the difference at all.
const BRAND = Object.freeze({
  legacy: Object.freeze({ ...LEGACY, homeDirName: `${LEGACY.homeDirName}-legacy` }),
  current: CURRENT,
});

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));

const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;
const INTEGER_COLUMNS = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// A synthetic legacy install home named for the brand's legacy home dir, whose every table/column comes
// from the committed manifest (so the census is clean by construction), plus an untouched "machine HOME".
// `unclassified` adds one entry the manifest does not know -- the migrator's exit-1 refusal.
function sourceHome(t, { unclassified = false } = {}) {
  const base = tmpDir(t, 'rehearse-brand-');
  const sourceRoot = path.join(base, 'alice', BRAND.legacy.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  const columns = COLUMN_CLASSES.dbs['core.db'].tables.worker_sessions;
  const defs = Object.keys(columns).map((column) => `${qi(column)} ${INTEGER_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}${column === 'ctm_session_id' ? ' PRIMARY KEY' : ''}`);
  core.exec(`CREATE TABLE ${qi('worker_sessions')} (${defs.join(', ')})`);
  const row = {
    ctm_session_id: 's1', parent_ctm_session_id: '', parent_input: 'do the thing', agent: 'claude',
    route_alias: 'default', model: '', report_path: `${sourceRoot}/data/worker-reports/r1.md`,
    created_at: '2026-01-01T00:00:00Z', terminal_at: '', terminal_status: '', failure_json: '',
    consumed_at: '', acknowledged_at: '', hidden_at: '',
    launch_json: JSON.stringify({ briefPath: `${sourceRoot}/data/brief.md`, cwd: `${sourceRoot}/work` }),
    runtime_json: JSON.stringify({ progress: [] }), generation: 1, hide_at: '',
  };
  const names = Object.keys(row);
  core.prepare(`INSERT INTO ${qi('worker_sessions')} (${names.map(qi).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
  core.close();

  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  write(path.join(sourceRoot, '.machine-id'), 'machine-1\n');
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  if (unclassified) write(path.join(dataDir, 'weird-thing.bin'), 'nobody classified me\n');
  return { base, sourceRoot, machineHome: path.join(base, 'bob'), scratch: path.join(base, 'scratch') };
}

test('runRehearseVerb forwards its brand pair to the inner apply', async (t) => {
  const f = sourceHome(t);
  const seen = [];
  const result = await runRehearseVerb({
    fsImpl: fs,
    log: () => {},
    now: () => 'T0',
    brand: BRAND,
    from: f.sourceRoot,
    scratch: f.scratch,
    keep: true,
    homedir: f.machineHome,
    platform: 'linux',
    pathAliases: [],
    result: { refusals: [], exitCode: 0, pathAliases: [], hostMaps: [] },
    apply: async (options) => {
      seen.push(options);
      return { ok: true, exitCode: 0, refusals: [], journal: { dbs: [{ file: 'core.db', target: 'core.db' }] } };
    },
    verify: () => ({ ok: true, mismatches: 0, dbs: [{ file: 'core.db', target: 'core.db', result: { ok: true, mismatches: [] } }] }),
  });

  assert.equal(seen.length, 1, `the inner apply ran once: ${JSON.stringify(result.refusals)}`);
  assert.deepEqual(seen[0].brand, BRAND,
    'the inner apply ran under the SAME brand pair the rehearsal resolved the source and copy paths with');
  assert.equal(seen[0].from, path.join(f.scratch, 'source', BRAND.legacy.homeDirName),
    'and reads the copy at the brand-legacy home dir name, so the brand pair is what its --from check needs');
  assert.equal(result.refusals.some((line) => /--from must be/.test(line)), false,
    `the rehearsal did not refuse for the brand: ${JSON.stringify(result.refusals)}`);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
});

test('the real --rehearse with a non-identity brand pair reaches a clean apply', async (t) => {
  const f = sourceHome(t);
  const result = await runMigrate({
    verb: 'rehearse',
    from: f.sourceRoot,
    scratch: f.scratch,
    keep: true,
    homedir: f.machineHome,
    brand: BRAND,
    log: () => {},
  });

  // The reported symptom: the inner apply's `--from` check refused the copy because its basename was not
  // the DEFAULT brand's legacy home dir name, and the file step then looked for the source under the wrong
  // root. Both are gone: the whole journaled sequence runs green.
  assert.equal(result.refusals.some((line) => /--from must be/.test(line)), false,
    `the inner apply no longer refuses the copy the brand built: ${JSON.stringify(result.refusals)}`);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.apply.ok, true, JSON.stringify(result.rehearse.apply));
  assert.equal(result.rehearse.apply.exitCode, 0, JSON.stringify(result.rehearse.apply.refusals || []));
  assert.equal(result.rehearse.apply.dbs, 1);
  assert.equal(result.rehearse.scratchKept, true);

  // The migrated copy exists at the brand-CURRENT home dir name, carrying the brand-legacy source.
  const copyRoot = path.join(f.scratch, 'source', BRAND.legacy.homeDirName);
  const targetRoot = path.join(f.scratch, 'home', CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(copyRoot, 'data', 'core.db')), true, 'the copy was read at the brand-legacy home dir');
  assert.equal(fs.existsSync(path.join(targetRoot, 'data', 'core.db')), true, 'and written under the brand-current home dir');
  // A clean rehearsal: go, and the receipt it wrote agrees.
  assert.equal(result.rehearse.receipt.go, true, JSON.stringify(result.rehearse.receipt.failed));
});
