'use strict';

// the boot step that makes the PRIMARY mark its live data dirs and install the shared preload,
// and the primary/dev discrimination that keeps every other process from writing anything.
//
// Nothing here touches a real ~/.memda: every data dir, checkout dir and bin dir is an explicit
// mkdtemp under os.tmpdir(), passed as an option (never via the environment).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

// Literal module specifiers only (dynamic-require-lint) and no spelled layout segments in a
// path.join/resolve argument (layout-literal-lint): the export rewrites `..`-relative requires and
// module specifiers, but not a computed specifier or a literal layout name.
const SHARED_DIR = path.dirname(require.resolve('@memda/shared/live-data-guard.js'));
const { LIVE_MARKER } = require('@memda/shared/live-data-guard.js');
const { ensureLiveDataProtection, liveDataStatus } = require('../lib/live-data-boot.js');

// --- fixtures ---------------------------------------------------------------

let fixtureSeq = 0;

/**
 * A disposable world: `<root>` holds the CTM/Memda data dirs and the shield bin dir, and
 * `<checkout>` is a separate mkdtemp (no `.git` above it, so isPrimaryProcess sees a plain
 * checkout, never a linked worktree).
 */
function makeFixture({ withCtm = true, withMemda = true } = {}) {
  fixtureSeq += 1;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `live-data-boot-${process.pid}-${fixtureSeq}-`));
  const checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), `live-data-boot-checkout-${process.pid}-${fixtureSeq}-`));
  const ctmDataDir = path.join(root, 'ctm-data');
  const memdaDataDir = path.join(root, 'memda-data');
  const binDir = path.join(root, 'installed-shield');
  if (withCtm) fs.mkdirSync(ctmDataDir, { recursive: true });
  if (withMemda) fs.mkdirSync(memdaDataDir, { recursive: true });
  return { root, checkoutDir, ctmDataDir, memdaDataDir, binDir };
}

/**
 * Remove a tree that may carry markers. The marker files come out first: the guard's rule (b)
 * refuses a recursive delete of a directory whose child is a marked dir, so this stays correct
 * even if a shielded runner (loads the preload into the hermetic env) executes it.
 */
function removeTree(dir) {
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch { /* expected: the tree is already gone -- nothing left to unlink */ return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === LIVE_MARKER) fs.unlinkSync(full);
    }
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function cleanup(fx) {
  try {
    removeTree(fx.root);
  } finally {
    removeTree(fx.checkoutDir);
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readMarker(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, LIVE_MARKER), 'utf8'));
}

/** The boot-step options for a fixture, with the caller's env/overrides applied. */
function bootOptions(fx, overrides = {}) {
  return {
    ctmDataDir: fx.ctmDataDir,
    memdaDataDir: fx.memdaDataDir,
    instanceId: 'primary-instance-1',
    binDir: fx.binDir,
    checkoutDir: fx.checkoutDir,
    ...overrides,
  };
}

// --- Not the primary -> no writes at all ---------------------

for (const [label, env] of [
  ['CTM_DEV_INSTANCE marks a dev instance', { CTM_DEV_INSTANCE: '1' }],
  ['CTM_TEST_CHILD_DATA_DIR marks a test server', { CTM_TEST_CHILD_DATA_DIR: '/nowhere/test-child' }],
]) {
  test(`${label} -> no marker, no shield`, (t) => {
    const fx = makeFixture();
    t.after(() => cleanup(fx));

    const result = ensureLiveDataProtection(bootOptions(fx, { env }));

    assert.equal(result.primary, false, 'a non-primary process must not claim to be primary');
    assert.deepEqual(result.markers, { ctm: false, memda: false });
    assert.deepEqual(result.shield, { path: null, changed: false });
    assert.equal(fs.existsSync(path.join(fx.ctmDataDir, LIVE_MARKER)), false, 'no CTM marker');
    assert.equal(fs.existsSync(path.join(fx.memdaDataDir, LIVE_MARKER)), false, 'no Memda marker');
    assert.equal(fs.existsSync(fx.binDir), false, 'the shield bin dir must not even be created');
    assert.deepEqual(
      liveDataStatus({ ctmDataDir: fx.ctmDataDir, memdaDataDir: fx.memdaDataDir }),
      { ctm: false, memda: false },
    );
  });
}

// --- The primary marks both dirs; a second boot rewrites nothing -----

test('the primary writes both markers with valid JSON and does not rewrite them', (t) => {
  const fx = makeFixture();
  t.after(() => cleanup(fx));

  const first = ensureLiveDataProtection(bootOptions(fx, { env: {} }));
  assert.equal(first.primary, true);
  assert.deepEqual(first.markers, { ctm: true, memda: true });
  assert.equal(first.shield.path, path.join(fx.binDir, 'live-data-shield.cjs'));
  assert.equal(first.shield.changed, true, 'the first install must copy the shield');
  assert.deepEqual(
    liveDataStatus({ ctmDataDir: fx.ctmDataDir, memdaDataDir: fx.memdaDataDir }),
    { ctm: true, memda: true },
  );

  const ctmMarker = readMarker(fx.ctmDataDir);
  assert.equal(ctmMarker.version, 1);
  assert.equal(ctmMarker.role, 'ctm-data');
  assert.equal(ctmMarker.instanceId, 'primary-instance-1');
  assert.ok(Number.isFinite(Date.parse(ctmMarker.writtenAt)), 'writtenAt must be an ISO timestamp');

  const memdaMarker = readMarker(fx.memdaDataDir);
  assert.equal(memdaMarker.version, 1);
  assert.equal(memdaMarker.role, 'memda-data');
  assert.equal(memdaMarker.instanceId, 'primary-instance-1');

  // Age both markers so "was it rewritten?" is deterministic rather than mtime-granularity luck:
  // `writeLiveMarker` returns false (and does no rename) when the content already matches.
  const aged = new Date(Date.now() - 60_000);
  const ctmPath = path.join(fx.ctmDataDir, LIVE_MARKER);
  const memdaPath = path.join(fx.memdaDataDir, LIVE_MARKER);
  fs.utimesSync(ctmPath, aged, aged);
  fs.utimesSync(memdaPath, aged, aged);

  const second = ensureLiveDataProtection(bootOptions(fx, { env: {} }));
  assert.equal(second.primary, true);
  assert.deepEqual(second.markers, { ctm: true, memda: true });
  assert.equal(second.shield.changed, false, 'a current install must not be rewritten');
  assert.ok(fs.statSync(ctmPath).mtimeMs < Date.now() - 30_000, 'the CTM marker was rewritten');
  assert.ok(fs.statSync(memdaPath).mtimeMs < Date.now() - 30_000, 'the Memda marker was rewritten');
});

// --- The installed copy is byte-identical and refuses a raw node -----

test('the installed shield matches packages/shared/ by sha256 and refuses a marked DB from raw node', (t) => {
  const fx = makeFixture();
  t.after(() => cleanup(fx));

  const result = ensureLiveDataProtection(bootOptions(fx, { env: {} }));
  assert.equal(result.primary, true);

  for (const name of ['live-data-shield.cjs', 'live-data-guard.js', 'linked-worktree.js']) {
    assert.equal(
      sha256(path.join(fx.binDir, name)),
      sha256(path.join(SHARED_DIR, name)),
      `${name} must match the repo copy by sha256`,
    );
  }
  const shieldPath = path.join(fx.binDir, 'live-data-shield.cjs');

  // A marked dir with a database file -- the incident's exact target.
  const marked = fs.mkdtempSync(path.join(os.tmpdir(), `live-data-boot-marked-${process.pid}-${fixtureSeq}-`));
  fs.writeFileSync(path.join(marked, LIVE_MARKER), '{"version":1,"instanceId":"fixture","role":"memda-data"}\n');
  const dbPath = path.join(marked, 'memda-brain.db');
  fs.writeFileSync(dbPath, 'live data\n');
  t.after(() => removeTree(marked));

  const script = 'const fs=require("fs");'
    + `try{fs.rmSync(${JSON.stringify(dbPath)});}`
    + 'catch(error){process.stderr.write("code="+String(error&&error.code)+"\\n");process.exit(3);}'
    + 'process.stdout.write("deleted\\n");';
  const childEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

  const shielded = spawnSync(process.execPath, ['-e', script], {
    env: { ...childEnv, NODE_OPTIONS: `--require=${shieldPath}` },
    encoding: 'utf8',
  });
  assert.notEqual(shielded.status, 0, `the shield must refuse the delete; stdout=${shielded.stdout} stderr=${shielded.stderr}`);
  assert.match(shielded.stderr, /MEMDA_LIVE_DATA_PROTECTED/, `stderr was: ${shielded.stderr}`);
  assert.equal(fs.existsSync(dbPath), true, 'the guarded file must still exist');

  // Control: the same probe without the preload deletes the file -- the refusal above is the
  // shield, not an unrelated denial.
  const control = spawnSync(process.execPath, ['-e', script], { env: childEnv, encoding: 'utf8' });
  assert.equal(control.status, 0, `the control probe must delete the file; stderr=${control.stderr}`);
  assert.equal(fs.existsSync(dbPath), false, 'the control proves the path is deletable without the shield');
});

// --- A missing data dir is skipped -----------------------------------

test('a missing memdaDataDir is skipped, never created, and never throws', (t) => {
  const fx = makeFixture({ withMemda: false });
  t.after(() => cleanup(fx));

  const missing = fx.memdaDataDir;
  assert.equal(fs.existsSync(missing), false, 'fixture precondition: the Memda data dir does not exist');

  const result = ensureLiveDataProtection(bootOptions(fx, { env: {} }));
  assert.equal(result.primary, true);
  assert.deepEqual(result.markers, { ctm: true, memda: false });
  assert.equal(fs.existsSync(missing), false, 'the boot step must never create the data dir');
  assert.equal(fs.existsSync(path.join(missing, LIVE_MARKER)), false);
});

test('one shared data dir (MEMDA_DATA_DIR unset) is marked once, as ctm-data, and stays that way', (t) => {
  const fx = makeFixture({ withMemda: false });
  t.after(() => cleanup(fx));

  for (let boot = 0; boot < 2; boot += 1) {
    const result = ensureLiveDataProtection(bootOptions(fx, { env: {}, memdaDataDir: fx.ctmDataDir }));
    assert.deepEqual(result.markers, { ctm: true, memda: true }, `boot ${boot}: both report the one marked dir`);
    assert.equal(readMarker(fx.ctmDataDir).role, 'ctm-data', `boot ${boot}: the role never flips to memda-data`);
  }
});

// --- failure path: never throws, reports a fixed code -----------------------

test('a shield install failure is reported with a fixed code and does not block the markers', (t) => {
  const fx = makeFixture();
  t.after(() => cleanup(fx));

  const events = [];
  const result = ensureLiveDataProtection(bootOptions(fx, {
    env: {},
    sourceDir: path.join(fx.root, 'no-such-source'),
    report: (event, detail) => events.push({ event, detail }),
  }));

  assert.deepEqual(result.markers, { ctm: true, memda: true }, 'markers still get written');
  assert.equal(result.shield.changed, false);
  assert.equal(result.shield.path, path.join(fx.binDir, 'live-data-shield.cjs'));
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'live-data-protection-failed');
  assert.equal(events[0].detail.code, 'shield_install_failed');
});
