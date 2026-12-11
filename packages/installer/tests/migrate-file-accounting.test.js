'use strict';

// Files seen vs files reached vs files carried (after the real-home finding that an unreadable
// directory was silently not carried while the rehearsal said go). The file step records every regular
// source file it decided anything about; an independent walk of the source is compared with it, and a
// file nobody reached fails verify-files and the receipt's `go`.
//
// SYNTHETIC only: a real-shaped fixture and small trees under os.tmpdir(). No real home, no service.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { accountFiles } = require('../lib/migrate/files');
const { runVerifyFilesStep } = require('../lib/migrate/files-manifest');
const { COUNT_KEYS } = require('../lib/migrate/receipt');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { tmpDir } = require('./helpers');

test('a clean rehearsal reaches every source file: the receipt says seen = reached, 0 unaccounted', async (t) => {
  const base = tmpDir(t, 'accounting-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const f = buildRealShapedHome({ base });
  const result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch: path.join(base, 'scratch'), homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const { files, counts, go } = result.rehearse.receipt;
  assert.ok(files.seen > 10, `the walk saw the fixture's files (${files.seen})`);
  assert.equal(files.reached, files.seen);
  assert.equal(files.unaccounted, 0);
  assert.ok(files.carried > 0 && files.carried <= files.seen, JSON.stringify(files));
  assert.equal(counts.filesUnaccounted, 0);
  assert.ok(COUNT_KEYS.includes('filesUnaccounted'), 'the count is one of the go gate\'s counts');
  assert.equal(go, true);
});

test('accountFiles: a source file the copy never reached is counted and named', (t) => {
  const root = tmpDir(t, 'accounting-tree-');
  for (const rel of ['a.txt', 'data/b.txt', 'data/deep/c.txt']) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), rel);
  }
  fs.symlinkSync('a.txt', path.join(root, 'link'));
  const reached = new Set([path.join(root, 'a.txt'), path.join(root, 'data', 'b.txt')].map((p) => path.resolve(p)));
  const applied = {};
  Object.defineProperty(applied, 'reached', { value: reached, enumerable: false });
  assert.deepEqual(accountFiles({ srcRoot: root }, applied), {
    seen: 3, reached: 2, unaccounted: 1, unaccountedNames: ['data/deep/c.txt'],
  }, 'a symlink is not a carried file; the unreached one is named relative to the source root');
});

test('verify-files fails on an unaccounted file, naming it, and passes without one', (t) => {
  const root = tmpDir(t, 'accounting-verify-');
  const targetRoot = path.join(root, 'target');
  fs.mkdirSync(path.join(targetRoot, 'migrate'), { recursive: true });
  const maps = { mapPath: (p) => p, mapName: (n) => n };
  // An empty manifest: nothing carried, nothing to mismatch -- only the accounting can fail it.
  fs.writeFileSync(path.join(targetRoot, 'migrate', 'files-manifest.json'), JSON.stringify({ schema: 1, entries: [] }));
  const clean = runVerifyFilesStep({ targetRoot, srcRoot: root, maps, accounting: { seen: 2, reached: 2, unaccounted: 0, unaccountedNames: [] } });
  const dropped = runVerifyFilesStep({ targetRoot, srcRoot: root, maps, accounting: { seen: 2, reached: 1, unaccounted: 1, unaccountedNames: ['data/x.bin'] } });
  assert.equal(dropped.ok, false);
  assert.match(dropped.mismatches.join('\n'), /1 of 2 source file\(s\) were never reached by the copy \(unaccounted\): data\/x\.bin/);
  assert.equal(clean.mismatches.some((m) => /unaccounted/.test(m)), false, JSON.stringify(clean.mismatches));
});

test('receipt paths: a home-relative display path stays as written, never resolved against the cwd', () => {
  const { sourceRelative } = require('../lib/migrate/receipt');
  assert.equal(sourceRelative({ root: '/h/example/.legacy', home: '/h/example', file: '~/.cache/example' }), '~/.cache/example');
  assert.equal(sourceRelative({ root: '/h/example/.legacy', home: '/h/example', file: '/h/example/.legacy/data/x.db' }), 'data/x.db');
  assert.equal(sourceRelative({ root: '/h/example/.legacy', home: '/h/example', file: '/h/example/.state/y' }), '~/.state/y');
});
