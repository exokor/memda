'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// "Set aside" a pre-existing target, and the rollback that puts it back.
//
// The rule this file pins: a non-empty target that holds no migrate journal is NEVER deleted and never
// merged into. Without `--set-aside-existing-target` the run refuses and the message names the flag
// With it the target is renamed -- one rename(2) inside its own parent directory -- to
// `<target>.pre-migrate-<UTC stamp>`, a sha256 manifest of what moved is written into the FRESH
// target's migrate/ dir, and the journal records the step and the new path. `--rollback`
// re-checks that manifest, removes the migrated copy and renames the directory back, byte for byte.
//
// Safety: every fixture lives under os.tmpdir() (asserted before the first write); no service is
// stopped or started, no real HOME is read and no command is spawned -- the run is a data-only one, and
// the rollback gets its own fakes.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const { CURRENT, LEGACY } = require('../lib/brand');

const FLAG = '--set-aside-existing-target';
const SET_ASIDE_MANIFEST = 'set-aside-manifest.json';

function write(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
}

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Listing + content hashes, so "nothing was deleted" and "restored byte for byte" are comparisons
// rather than promises. `skipMigrate` drops the run's own migrate/ dir (the journal and the manifests).
function treeState(root, { skipMigrate = false } = {}) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (skipMigrate && rel === '' && name === 'migrate') continue;
      const full = path.join(dir, name);
      const entry = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${entry} D`);
        walk(full, entry);
      } else {
        out.push(`${entry} F ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root, '');
  return out;
}

// A synthetic legacy install plus a target that ALREADY exists and holds files of its own: the exact
// situation this file is about (a leftover home from an earlier attempt).
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-set-aside-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const sourceHome = path.join(base, 'alice');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  write(path.join(dataDir, 'vapid.json'), '{"publicKey":"k"}\n', 0o600);
  write(path.join(dataDir, 'scrollback', 's1.txt'), 'scroll\n');
  write(path.join(sourceRoot, 'mcp-gateway.json'), '{"mcpServers":{}}\n');
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const machineHome = path.join(base, 'bob');
  const targetRoot = path.join(machineHome, CURRENT.homeDirName);
  // The pre-existing target: its own files, none of which this migrator ever wrote.
  write(path.join(targetRoot, 'keep.json'), '{"from":"the old attempt"}\n', 0o600);
  write(path.join(targetRoot, 'data', 'notes.txt'), 'operator notes\n');
  write(path.join(targetRoot, 'data', 'old-brain.db'), 'SQLite format 3\u0000old\n');
  return { base, sourceHome, sourceRoot, dataDir, machineHome, targetRoot };
}

const dataRun = (f, extra = {}) => ({
  from: f.sourceRoot,
  home: f.machineHome,
  log: () => {},
  ...extra,
});

const rollbackRun = (f, extra = {}) => ({
  from: f.sourceRoot,
  home: f.machineHome,
  verb: 'rollback',
  homedir: f.machineHome,
  platform: 'linux',
  integrations: {
    planIntegrations: () => ({ items: [], refusals: [] }),
    rollbackIntegrations: () => ({ restored: [] }),
  },
  service: { stopService: async () => ({ stopped: true }) },
  exec: () => ({ status: 0 }),
  log: () => {},
  ...extra,
});

test('without the flag the refusal names it, and the pre-existing target is untouched', async (t) => {
  const f = fixture(t);
  const before = treeState(f.targetRoot);

  const result = await runMigrate(dataRun(f));

  assert.equal(result.exitCode, 2, result.refusals.join('; '));
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /already exists and is not empty/);
  assert.ok(result.refusals.join('\n').includes(FLAG), `the refusal names ${FLAG}: ${result.refusals.join('; ')}`);
  assert.deepEqual(treeState(f.targetRoot), before, 'the pre-existing target is byte-identical');
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'migrate')), false, 'not even migrate/ was created');
  // The refusal is on the run itself (exit 2, nothing written) and records no step: it happens before
  // the preflight step is recorded.
  assert.deepEqual(result.steps.map((step) => step.name), []);
  assert.equal(result.setAside, null);
});

test('a --dry-run reports the set-aside it would perform and moves nothing', async (t) => {
  const f = fixture(t);
  const before = treeState(f.targetRoot);

  const result = await runMigrate(dataRun(f, { dryRun: true, setAsideExistingTarget: true }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.setAside.action, 'would-set-aside');
  assert.equal(result.setAside.from, f.targetRoot);
  assert.match(result.setAside.to, new RegExp(`${CURRENT.homeDirName.replace('.', '\\.')}\\.pre-migrate-`));
  assert.deepEqual(treeState(f.targetRoot), before, 'a dry run moved nothing');
  assert.equal(fs.existsSync(result.setAside.to), false, 'and created nothing under the set-aside name');
  assert.match(require('../lib/migrate').formatMigrate(result), /would be renamed to .* \(dry run: nothing was moved\)/);
});

test('the flag renames the target aside, journals the new path, and writes its manifest', async (t) => {
  const f = fixture(t);
  const before = treeState(f.targetRoot);

  const result = await runMigrate(dataRun(f, { setAsideExistingTarget: true }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.setAside.action, 'set-aside');
  assert.equal(result.setAside.files, 3, 'the three regular files of the pre-existing target were hashed');
  const to = result.setAside.to;
  assert.equal(path.dirname(to), path.dirname(f.targetRoot), 'the rename stays in the same parent directory');
  assert.match(path.basename(to), /\.pre-migrate-/);

  // The pre-existing bytes are all still there, under the set-aside name (nothing was deleted).
  assert.deepEqual(treeState(to), before, 'the set-aside directory holds exactly the old tree');
  // And the fresh target really is fresh: only what the run wrote.
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'keep.json')), false);
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'data', 'vapid.json')), true);

  // The journal records the step and the new path.
  const journal = Journal.readJournal(f.targetRoot);
  assert.equal(Journal.isStepDone(journal, 'set-aside'), true);
  assert.deepEqual(journal.setAside.to, to);
  assert.deepEqual(journal.setAside.from, f.targetRoot);
  assert.deepEqual(journal.steps.map((step) => step.name).slice(0, 2), ['set-aside', 'quiesce']);

  // The manifest lists every regular file of the moved tree with its sha256, in the same schema 1 shape
  // the file manifest uses.
  const manifest = JSON.parse(fs.readFileSync(path.join(f.targetRoot, 'migrate', SET_ASIDE_MANIFEST), 'utf8'));
  assert.equal(manifest.schema, 1);
  assert.deepEqual(manifest.entries.map((entry) => entry.rel), ['data/notes.txt', 'data/old-brain.db', 'keep.json']);
  for (const entry of manifest.entries) {
    assert.equal(entry.bytes, fs.statSync(path.join(to, entry.rel)).size);
    assert.equal(entry.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(to, entry.rel))).digest('hex'));
  }
});

test('--rollback renames it back, and the tree it restores is byte-identical', async (t) => {
  const f = fixture(t);
  // The digest of the pre-existing tree, taken before anything ran.
  const before = treeState(f.targetRoot);

  const applied = await runMigrate(dataRun(f, { setAsideExistingTarget: true }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  const aside = applied.setAside.to;
  assert.equal(fs.existsSync(aside), true);
  // What the NEW build wrote into the target home after the switch: the rollback must keep it too.
  const late = write(path.join(f.targetRoot, 'data', 'sessions', 's2.json'), '{"session":"two"}\n', 0o600);
  const lateBrain = write(path.join(f.targetRoot, 'data', 'late-brain.db'), 'SQLite format 3\u0000late\n', 0o600);
  const lateHash = sha256File(late);
  const lateBrainHash = sha256File(lateBrain);

  const rolled = await runMigrate(rollbackRun(f));

  assert.equal(rolled.exitCode, 0, rolled.refusals.join('; '));
  assert.equal(rolled.ok, true);
  assert.equal(rolled.rollback.setAside.to, aside);
  assert.equal(rolled.rollback.setAside.files, 3, 'three files were compared before and after the rename');
  // The migrated copy moved OUT of the target root, the old tree is back, byte for byte -- excluding
  // the run's own migrate/ dir, which the rollback records itself in (the journal must live somewhere).
  assert.deepEqual(treeState(f.targetRoot, { skipMigrate: true }), before, 'the pre-existing target came back byte for byte');
  assert.equal(fs.existsSync(aside), false, 'the set-aside name is gone: it was renamed, not copied');
  // Nothing the new build wrote under the target home is deleted: it is SET ASIDE, under the switch's
  // own cutover dir, and the rollback reports where.
  const kept = rolled.rollback.keptNew;
  assert.equal(path.dirname(kept.to), `${f.targetRoot}-cutover/rolled-back`, 'the moved copy is under <targetRoot>-cutover/rolled-back/<stamp>/');
  assert.match(path.basename(kept.to), /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/, 'the folder is stamped');
  const keptLate = path.join(kept.to, 'data', 'sessions', 's2.json');
  assert.equal(fs.existsSync(path.join(kept.to, 'data', 'vapid.json')), true, 'the migrated copy is kept, byte for byte');
  assert.equal(fs.readFileSync(path.join(kept.to, 'data', 'vapid.json'), 'utf8'), '{"publicKey":"k"}\n');
  // ...including the files the new build wrote there AFTER the switch.
  assert.equal(sha256File(keptLate), lateHash, 'the session file written after the switch is kept, byte for byte');
  assert.equal(fs.statSync(keptLate).mode & 0o777, 0o600, 'with its mode');
  assert.equal(sha256File(path.join(kept.to, 'data', 'late-brain.db')), lateBrainHash);
  assert.equal(kept.writtenSinceSwitch.baseline, 'none', 'counts and names only');
  assert.equal(kept.writtenSinceSwitch.files >= 2, true, `the report counts what was written after the apply: ${JSON.stringify(kept.writtenSinceSwitch)}`);
  assert.deepEqual(rolled.rollback.removed, [], 'nothing is reported removed');
  assert.equal(fs.existsSync(path.join(f.sourceRoot, 'data', 'vapid.json')), true, 'the source is untouched');

  const journal = Journal.readJournal(f.targetRoot);
  assert.equal(journal.state, 'rolled-back');
  assert.equal(journal.rollback.restoredTo, aside);
  assert.equal(journal.rollback.files, 3);
  assert.equal(journal.rollback.keptNew.to, kept.to, 'the journal records the folder too');
});

test('a rollback that cannot prove the set-aside tree refuses, and deletes nothing', async (t) => {
  const f = fixture(t);
  const applied = await runMigrate(dataRun(f, { setAsideExistingTarget: true }));
  const aside = applied.setAside.to;

  // Tamper with the set-aside tree the way a stray write would: the manifest no longer matches.
  fs.writeFileSync(path.join(aside, 'keep.json'), '{"from":"somebody else"}\n');

  const rolled = await runMigrate(rollbackRun(f));

  assert.equal(rolled.exitCode, 1);
  assert.match(rolled.refusals.join('\n'), /no longer matches its manifest/);
  assert.ok(rolled.refusals.join('\n').includes(aside), 'the refusal names the path');
  // Nothing was deleted: neither the set-aside tree, nor the migrated copy.
  assert.equal(fs.readFileSync(path.join(aside, 'keep.json'), 'utf8'), '{"from":"somebody else"}\n');
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'data', 'vapid.json')), true, 'the migrated copy is still there');
});

test('a rename that fails (EXDEV) refuses, names the path, and leaves the target where it was', async (t) => {
  const f = fixture(t);
  const before = treeState(f.targetRoot);

  // The one seam that can prove the "never copy-and-delete" rule: a filesystem whose rename() refuses.
  const wrapping = Object.create(fs);
  wrapping.renameSync = (from, to) => {
    if (String(to).includes('.pre-migrate-')) {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
    }
    return fs.renameSync(from, to);
  };

  const result = await runMigrate(dataRun(f, { setAsideExistingTarget: true, fs: wrapping }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.match(result.refusals.join('\n'), /cannot set aside the pre-existing target/);
  assert.match(result.refusals.join('\n'), /EXDEV/);
  assert.ok(result.refusals.join('\n').includes(f.targetRoot), 'the refusal names the target');
  assert.deepEqual(treeState(f.targetRoot), before, 'the target is exactly where it was');
  assert.equal(result.setAside.action, 'set-aside');
});

test('the set-aside record survives a kill right after the stage, and the resume finishes', async (t) => {
  const f = fixture(t);

  // The crash seam fires on a STEP BOUNDARY. `set-aside` is not one of them (the rename has to happen
  // before the journal exists), so the earliest point at which the set-aside record is on disk is the
  // next boundary this data-only run reaches -- snapshot -- which is what this test kills at.
  const crashed = await runMigrate(dataRun(f, {
    setAsideExistingTarget: true,
    crash: (name) => { if (name === 'snapshot') throw new Error('injected crash after snapshot'); },
  }));
  assert.equal(crashed.exitCode, 3, 'a crash is an internal error, not a refusal');

  const journal = Journal.readJournal(f.targetRoot);
  assert.equal(Journal.isStepDone(journal, 'set-aside'), true, 'the step record is durable');
  const aside = journal.setAside.to;
  assert.equal(fs.existsSync(aside), true, 'the pre-existing target is still on disk, under the set-aside name');

  const resumed = await runMigrate(dataRun(f, { setAsideExistingTarget: true }));
  assert.equal(resumed.exitCode, 0, resumed.refusals.join('; '));
  assert.equal(resumed.setAside, null, 'a resumed run does not set anything aside a second time');
  assert.equal(Journal.readJournal(f.targetRoot).setAside.to, aside, 'the record is kept as it was');
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'data', 'vapid.json')), true);
});

test('a set-aside name that is already taken is a refusal, not an overwrite', async (t) => {
  const f = fixture(t);
  const stamp = '2026-01-01T00-00-00-000Z';
  const taken = `${f.targetRoot}.pre-migrate-${stamp}`;
  write(path.join(taken, 'somebody.json'), '{}\n');
  const before = treeState(f.targetRoot);

  const result = await runMigrate(dataRun(f, { setAsideExistingTarget: true, now: () => '2026-01-01T00:00:00.000Z' }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.match(result.refusals.join('\n'), /already exists/);
  assert.equal(fs.existsSync(path.join(taken, 'somebody.json')), true, 'the directory that was there is untouched');
  assert.deepEqual(treeState(f.targetRoot), before, 'and so is the target');
});
