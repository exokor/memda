'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');
// @test-inputs: ../lib/migrate/boot-marker.js

// The clean-shutdown marker a migrated target's FIRST boot reads (boot-marker.js). CTM deletes the
// marker at boot and writes a fresh one on every graceful exit, so an ABSENT marker means the previous
// exit was not graceful: the boot logs `prev=unclean` and ledgers a launchd-respawn entry. A migration
// requires a STOPPED source, so after a verified migration the migrator writes the marker itself, and
// the new install's first boot reads `prev=migrate (exitCode=0)` instead.
//
// These tests build fake installs in a temp dir (never a real ~/.memda, an existing home, or a real
// data dir) and run the write BOTH through the whole migrator and through the module's own pairs. The
// export brand pair is injected the way tests/migrate-agent-config.test.js and
// tests/migrate-pinned-defaults.test.js do, so the run is exercised in tools as well as after the
// export renamed this file's text (the marker name and reason are brand-free, so both pairs agree).
//
// The RECORD SHAPE is CTM's (`writeCleanShutdownMarker`, packages/ctm/lib/restart-ledger.js),
// and the installer must not require CTM's lib to write it, so the shape is mirrored in boot-marker.js
// and pinned here: the first test requires CTM's module FROM THE TEST ONLY and compares the two
// records. A drift in either direction fails that test instead of reaching a boot.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const {
  MARKER_NAME, MARKER_REASON, cleanShutdownRecord, writeCleanShutdownMarker, readCleanShutdownMarker,
} = require('../lib/migrate/boot-marker');
const { CURRENT, LEGACY } = require('../lib/brand');
// CTM's own marker writer and reader, required from the TEST only (boot-marker.js mirrors the shape and
// never requires the CTM package): the sync test compares the two records, and the run tests read
// what the migrator wrote with the exact function the next boot calls.
const {
  writeCleanShutdownMarker: ctmWriteCleanShutdownMarker,
  readAndDeleteCleanShutdownMarker: ctmReadAndDeleteCleanShutdownMarker,
} = require('@memda/ctm/lib/restart-ledger');
const { tmpDir } = require('./helpers');

// brand.js CURRENT as the oss export leaves it, each spelling in its LEGACY.spellings position -- the
// same injected pair the sibling migrate tests use.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

const PAIRS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// A fake legacy install: <base>/alice/.memda (home entries + data/) and <base>/bob as the new HOME.
// Only entries file-classes.json classifies are written, so the file step never refuses the fixture.
// `db` adds an empty `core.db` (classified `db` by the manifest, so the run migrates and VERIFIES one
// database); `sourceMarker` writes the legacy install's own clean-shutdown marker into its data dir.
function fixture(t, { db = false, sourceMarker = null } = {}) {
  const base = tmpDir(t, 'migrate-clean-shutdown-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });
  write(path.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(dataDir, 'config.json'), '{\n  "port": 3456\n}\n');
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  if (db) new DatabaseSync(path.join(dataDir, 'core.db')).close();
  if (sourceMarker !== null) write(path.join(dataDir, MARKER_NAME), `${JSON.stringify(sourceMarker)}\n`);
  return { base, from: sourceRoot, home: toHome, sourceRoot, dataDir };
}

const targetRootOf = (home, brand) => path.join(home, brand.current.homeDirName);
const targetDataDirOf = (home, brand) => path.join(targetRootOf(home, brand), 'data');
const markerOf = (home, brand) => path.join(targetDataDirOf(home, brand), MARKER_NAME);
const readMarker = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The module writes into an existing target data dir; tmpDir() gives one with nothing else in it.
const dataDirIn = (t) => tmpDir(t, 'migrate-boot-marker-');

test('the record stays in sync with CTM\'s own writeCleanShutdownMarker: same fields, same values', (t) => {
  const dir = dataDirIn(t);
  const at = '2026-01-02T03:04:05.678Z';
  // CTM's writer, handed the values a stopped-source migration means, into a path of its own.
  const ctmFile = path.join(dir, 'ctm.marker');
  assert.equal(ctmWriteCleanShutdownMarker({ at, exitCode: 0, reason: MARKER_REASON }, { filePath: ctmFile }), true);
  // ... and the installer's own writer, for the same values.
  const written = writeCleanShutdownMarker({ targetDataDir: dir, at, exitCode: 0, reason: MARKER_REASON });
  assert.equal(written.written, true, written.reason);
  assert.equal(written.path, path.join(dir, MARKER_NAME));

  const ctmRecord = JSON.parse(fs.readFileSync(ctmFile, 'utf8'));
  const ours = readMarker(written.path);
  assert.deepEqual(ours, ctmRecord, 'the two records must be the same bytes-for-bytes shape');
  assert.deepEqual(Object.keys(ours), Object.keys(ctmRecord));
  assert.deepEqual(ours, cleanShutdownRecord({ at, exitCode: 0, reason: MARKER_REASON }));
  // The values the boot line reads: `prev=migrate (exitCode=0)`, and no restart receipt is faked
  // (`restartId` is falsy -- CTM only writes receipt stages when it is truthy).
  assert.equal(ours.reason, 'migrate');
  assert.equal(ours.exitCode, 0);
  assert.equal(ours.db_close, 'unknown');
  assert.equal(Boolean(ours.restartId), false);
  // Owner-only, like the receipt.
  assert.equal(fs.statSync(written.path).mode & 0o777, 0o600);
  // CTM's reader parses it (and consumes the file -- it is the boot path's own read).
  assert.deepEqual(ctmReadAndDeleteCleanShutdownMarker({ filePath: written.path }), ctmRecord);
  assert.equal(fs.existsSync(written.path), false, 'the reader deletes what it read');
});

test('writeCleanShutdownMarker never overwrites: an existing marker wins and is reported', (t) => {
  const dir = dataDirIn(t);
  const sentinel = `${JSON.stringify(cleanShutdownRecord({ at: '1999-01-01T00:00:00.000Z', reason: 'sentinel' }))}\n`;
  write(path.join(dir, MARKER_NAME), sentinel);

  const kept = writeCleanShutdownMarker({ targetDataDir: dir, at: '2026-01-02T03:04:05.678Z' });
  assert.equal(kept.written, false);
  assert.equal(kept.path, path.join(dir, MARKER_NAME));
  assert.match(kept.reason, /^kept existing/);
  assert.equal(fs.readFileSync(kept.path, 'utf8'), sentinel);

  // The read-only view agrees, and an absent marker is reported as absent (never as written).
  assert.equal(readCleanShutdownMarker({ targetDataDir: dir }).written, false);
  assert.match(readCleanShutdownMarker({ targetDataDir: dir }).reason, /^kept existing/);
  assert.match(readCleanShutdownMarker({ targetDataDir: dataDirIn(t) }).reason, /^not present/);
});

for (const { label, brand } of PAIRS) {
  test(`[${label}] a verified migration leaves a fresh clean-shutdown marker the next boot reads`, async (t) => {
    const home = fixture(t);
    const result = await runMigrate({ from: home.from, home: home.home, brand, log: () => {} });

    assert.equal(result.exitCode, 0, result.refusals.join('; '));
    assert.equal(result.verify.ok, true);
    const file = markerOf(home.home, brand);
    assert.equal(fs.existsSync(file), true);
    assert.deepEqual(result.cleanShutdownMarker, { written: true, path: file, reason: 'written' });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // The next boot's own read: a record, not null, naming the migration as the reason for the exit.
    const record = ctmReadAndDeleteCleanShutdownMarker({ filePath: file });
    assert.notEqual(record, null);
    assert.equal(record.reason, MARKER_REASON);
    assert.equal(record.exitCode, 0);
    assert.equal(Number.isFinite(Date.parse(record.at)), true, `at is an ISO timestamp: ${record.at}`);
    assert.equal(fs.existsSync(file), false, 'the boot read consumes the marker');

    assert.match(formatMigrate(result), new RegExp(`clean shutdown marker: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\[written\\]`));
  });

  test(`[${label}] the source's own marker is NOT copied: the target gets the migrator's fresh record`, async (t) => {
    // The legacy install's marker describes ITS exit -- a signal-stop of the old process, a restart id
    // the target never had. Copying it would make the new install claim an exit it never performed.
    const stale = { at: '1999-01-01T00:00:00.000Z', exitCode: null, reason: 'dev-stop', restartId: 'old-main', oldPid: 11, request: null, trace: null, db_close: 'clean' };
    const home = fixture(t, { sourceMarker: stale });
    const result = await runMigrate({ from: home.from, home: home.home, brand, log: () => {} });
    assert.equal(result.exitCode, 0, result.refusals.join('; '));

    // The source is untouched and the target holds a fresh record, not the source's bytes.
    assert.deepEqual(readMarker(path.join(home.dataDir, MARKER_NAME)), stale);
    const ours = readMarker(markerOf(home.home, brand));
    assert.notDeepEqual(ours, stale);
    assert.equal(ours.reason, MARKER_REASON);
    assert.equal(ours.restartId, '');
    assert.equal(ours.db_close, 'unknown');
    assert.notEqual(ours.at, stale.at);
  });

  test(`[${label}] a dry run writes no marker`, async (t) => {
    const home = fixture(t);
    const result = await runMigrate({ from: home.from, home: home.home, brand, dryRun: true, log: () => {} });

    assert.equal(result.exitCode, 0);
    assert.equal(fs.existsSync(targetRootOf(home.home, brand)), false, 'nothing under --home, not even the target root');
    assert.equal(result.cleanShutdownMarker, null);
    assert.match(formatMigrate(result), /clean shutdown marker: .*\[dry run: not written\]/);
  });

  test(`[${label}] an existing target marker is not overwritten by a writing run`, async (t) => {
    const home = fixture(t);
    const first = await runMigrate({ from: home.from, home: home.home, brand, log: () => {} });
    assert.equal(first.exitCode, 0, first.refusals.join('; '));
    const file = markerOf(home.home, brand);

    // A marker the target already had (from an earlier migration, or a hand-written one) wins, whatever
    // the run would have written: replace it with a sentinel and rewind the journal so a later run runs
    // the file step again.
    const sentinel = `${JSON.stringify(cleanShutdownRecord({ at: '2001-02-03T04:05:06.000Z', reason: 'sentinel' }))}\n`;
    write(file, sentinel);
    const targetRoot = targetRootOf(home.home, brand);
    Journal.writeJournal(targetRoot, {
      schema: 1,
      from: home.sourceRoot,
      home: home.home,
      pathAliases: [],
      startedAt: 'rewound',
      steps: [
        { name: 'snapshot', state: 'done', at: 'rewound', postcondition: 'x' },
        { name: 'transform-dbs', state: 'done', at: 'rewound', postcondition: 'x' },
        { name: 'verify-dbs', state: 'done', at: 'rewound', postcondition: 'x' },
        { name: 'transform-files', state: 'started', at: 'rewound' },
      ],
    });

    const again = await runMigrate({ from: home.from, home: home.home, brand, log: () => {} });
    assert.equal(again.exitCode, 0, again.refusals.join('; '));
    assert.equal(fs.readFileSync(file, 'utf8'), sentinel);
    assert.equal(again.cleanShutdownMarker.written, false);
    assert.equal(again.cleanShutdownMarker.path, file);
    assert.match(again.cleanShutdownMarker.reason, /^kept existing/);
    assert.match(formatMigrate(again), /clean shutdown marker: .*\[kept existing/);
  });

  test(`[${label}] a run whose verify fails writes no marker`, async (t) => {
    const home = fixture(t, { db: true });
    // The verified set is exactly the migrated set, so the fixture migrates one database and verify has
    // something to fail on: the crash seam removes the migrated DB at the transform-dbs boundary, which
    // is before verify-dbs runs.
    const result = await runMigrate({
      from: home.from,
      home: home.home,
      brand,
      log: () => {},
      crash: (name) => {
        if (name === 'transform-dbs') fs.rmSync(path.join(targetDataDirOf(home.home, brand), 'core.db'));
      },
    });

    assert.equal(result.exitCode, 1, `verify must fail the run: ${JSON.stringify(result.verify)}`);
    assert.equal(result.verify.ok, false);
    assert.ok(result.refusals.some((r) => /verify/.test(r)), result.refusals.join(' | '));
    assert.equal(result.cleanShutdownMarker, null);
    assert.equal(fs.existsSync(markerOf(home.home, brand)), false, 'an unverified run leaves no marker');
  });

  test(`[${label}] a resumed run (file step already done) does not rewrite the marker`, async (t) => {
    const home = fixture(t);
    // Run 1 dies at the transform-files boundary, so the step is journaled done and the marker exists.
    const crashed = await runMigrate({
      from: home.from,
      home: home.home,
      brand,
      log: () => {},
      crash: (name) => { if (name === 'transform-files') throw new Error('injected crash after transform-files'); },
    });
    assert.equal(crashed.exitCode, 3, 'a crash is an internal error, not a refusal');
    const file = markerOf(home.home, brand);
    const before = readMarker(file);
    assert.equal(before.reason, MARKER_REASON);
    // The journal's own stamp for the step: a re-run would overwrite it with a new `at`.
    const stepAt = Journal.readJournal(targetRootOf(home.home, brand)).steps.find((step) => step.name === 'transform-files').at;
    assert.equal(Journal.isStepDone(Journal.readJournal(targetRootOf(home.home, brand)), 'transform-files'), true);

    // Run 2 resumes: transform-files is skipped, so the marker is read back, never rewritten.
    const resumed = await runMigrate({ from: home.from, home: home.home, brand, log: () => {} });
    assert.equal(resumed.exitCode, 0, resumed.refusals.join('; '));
    assert.equal(Journal.readJournal(targetRootOf(home.home, brand)).steps.find((step) => step.name === 'transform-files').at, stepAt);
    assert.equal(resumed.cleanShutdownMarker.written, false);
    assert.match(resumed.cleanShutdownMarker.reason, /^kept existing/);
    assert.deepEqual(readMarker(file), before, 'the marker is byte-identical after the resume');
    assert.equal(readMarker(file).at, before.at, 'the resume did not stamp a new `at`');
  });
}
