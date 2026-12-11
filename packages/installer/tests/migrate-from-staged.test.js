'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// `migrate --apply --from-staged <stage>` -- promoting the staged target (the incremental sync).
// The real `--apply` runs in a sandbox with an injected HOME; its transform-dbs/transform-files
// steps are the final sync pass into `<stage>/target`, and after verify-dbs/verify-files pass (and
// before the integrations step) `<stage>/target/<home>` is renamed onto `<HOME>/<home>` in one
// rename(2). Every refusal writes and renames NOTHING.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { CURRENT } = require('../lib/brand');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { tmpDir, stoppedCheckout } = require('./helpers');

function writeCoreDb(dataDir, rows) {
  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id INTEGER PRIMARY KEY, cwd TEXT, project_path TEXT, title TEXT, provider TEXT)');
    db.exec('DELETE FROM ctm_sessions');
    const ins = db.prepare('INSERT INTO ctm_sessions (id, cwd, project_path, title, provider) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.id, r.cwd, r.cwd, r.title, 'example');
  } finally {
    db.close();
  }
}

function readCore(pathToDb) {
  const db = new DatabaseSync(pathToDb, { readOnly: true });
  try {
    return db.prepare('SELECT id, cwd, title FROM ctm_sessions ORDER BY id').all().map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

// minFreeGb: 0 -- the sync's low-disk floor (default 150 GiB) reads the live statfs; these cases
// test the switch's refusals, not the floor, so a host near 150 GB free must not red them.
function syncOpts(f, stage, extra = {}) {
  return { verb: 'sync', from: f.srcRoot, stage, homedir: f.toHome, platform: 'linux', sandbox: true, minFreeGb: 0, log: () => {}, ...extra };
}

function applyOptions(f, stage, extra = {}) {
  return {
    from: f.srcRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    fromStaged: stage,
    platform: 'linux',
    sandbox: true,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
    ...extra,
  };
}

// An fs whose `statSync` reports a different `st_dev` for ONE directory (the stage), so the
// same-filesystem guard can be exercised without a second mount. Every other call is the real fs.
function devFs(realFs, { dir, dev }) {
  return new Proxy(realFs, {
    get(obj, prop) {
      if (prop === 'statSync') {
        return (p, ...rest) => {
          const st = obj.statSync(p, ...rest);
          if (path.resolve(String(p)) === path.resolve(dir) && rest.length === 0) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev });
          }
          return st;
        };
      }
      const value = obj[prop];
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
}

const realTarget = (f) => path.join(f.toHome, CURRENT.homeDirName);
const stagedTarget = (stage) => path.join(stage, 'target', CURRENT.homeDirName);

// A stage with one good sync run behind it: state.json, base/ and target/ all present.
async function setupStage(t, prefix) {
  const root = tmpDir(t, prefix);
  const f = buildRealShapedHome({ base: root });
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(fs.existsSync(stagedTarget(stage)), true, 'the sync run staged a target');
  assert.equal(fs.existsSync(realTarget(f)), false, 'a sync run never writes to the real home');
  return { root, f, stage };
}

function assertNothingRenamed(f, stage) {
  assert.equal(fs.existsSync(realTarget(f)), false, 'the real target must not exist after a refusal');
  assert.equal(fs.existsSync(stagedTarget(stage)), true, 'the staged target is untouched by a refusal');
}

test('a staged target is renamed into the injected HOME and the journal records the switch', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-ok-');
  const state = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  const before = readCore(path.join(stagedTarget(stage), 'data', 'core.db'));
  assert.equal(before.length, 1);

  const r = await runMigrate(applyOptions(f, stage));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(r.ok, true);

  // The rename happened: the home now holds the applied tree, the stage's target is gone.
  assert.equal(fs.existsSync(realTarget(f)), true, 'the staged target was renamed into the home');
  assert.equal(fs.existsSync(stagedTarget(stage)), false, 'the staged target is no longer under the stage');
  assert.equal(fs.existsSync(path.join(realTarget(f), 'data', 'core.db')), true);

  // The journal moved with the tree and records the switch, naming the base it came from.
  const journal = JSON.parse(fs.readFileSync(path.join(realTarget(f), 'migrate', 'journal.json'), 'utf8'));
  assert.ok(journal.fromStaged, 'the journal at the real target records fromStaged');
  assert.equal(journal.fromStaged.stage, stage);
  assert.equal(journal.fromStaged.baseId, state.baseId);
  assert.equal(journal.fromStaged.target, realTarget(f));

  // The path cells name the injected HOME's home dir, never the stage.
  for (const row of readCore(path.join(realTarget(f), 'data', 'core.db'))) {
    assert.ok(row.cwd.startsWith(realTarget(f)), `cwd names HOME: ${row.cwd}`);
    assert.ok(!row.cwd.includes(stage), `cwd must not name the stage: ${row.cwd}`);
  }
});

test('--from-staged refuses when the real target already exists', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-exists-');
  fs.mkdirSync(realTarget(f), { recursive: true });
  fs.writeFileSync(path.join(realTarget(f), 'mine.txt'), 'not mine to touch\n');
  const r = await runMigrate(applyOptions(f, stage));
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /already exists/);
  assert.equal(fs.readFileSync(path.join(realTarget(f), 'mine.txt'), 'utf8'), 'not mine to touch\n');
  assert.equal(fs.existsSync(stagedTarget(stage)), true, 'the staged target is still there');
});

test('--from-staged refuses when state.json baseId and the base directory disagree', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-baseid-');
  const stateFile = path.join(stage, 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.baseId = 'not-the-base-on-disk';
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  const r = await runMigrate(applyOptions(f, stage));
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /baseId/);
  assertNothingRenamed(f, stage);

  // ... and a stage whose base directory is gone is refused too.
  const { f: f2, stage: stage2 } = await setupStage(t, 'from-staged-nobase-');
  fs.rmSync(path.join(stage2, 'base'), { recursive: true, force: true });
  const r2 = await runMigrate(applyOptions(f2, stage2));
  assert.equal(r2.exitCode, 1);
  assert.match(r2.refusals.join(' '), /base snapshot|baseId/);
  assertNothingRenamed(f2, stage2);
});

test('--from-staged refuses while a sync holds the stage lock', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-lock-');
  fs.writeFileSync(path.join(stage, 'sync.lock'), `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
  const r = await runMigrate(applyOptions(f, stage));
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /a sync is live/);
  assertNothingRenamed(f, stage);
});

test('--from-staged refuses when the stage and HOME are on different filesystems', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-dev-');
  const injected = devFs(fs, { dir: stage, dev: fs.statSync(f.toHome).dev + 1 });
  const r = await runMigrate(applyOptions(f, stage, { fs: injected }));
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /different filesystems/);
  assertNothingRenamed(f, stage);
});

test('--from-staged refuses when the stage records un-replayed targetAhead', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-ahead-');
  // The residue lives in its own file, never in state.json (which a failed run leaves byte-identical).
  fs.writeFileSync(path.join(stage, 'target-ahead.json'), `${JSON.stringify({
    schema: 1, dbs: ['core.db'], lastRun: { id: '1-x', at: new Date().toISOString(), failed: true }, at: new Date().toISOString(),
  }, null, 2)}\n`);
  const r = await runMigrate(applyOptions(f, stage));
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /targetAhead core\.db/);
  assertNothingRenamed(f, stage);
});

test('--from-staged refuses when --home is not this machine HOME (it changes a real home)', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-home-');
  // `home` is some other directory: the switch is a real-machine action, never a rehearsal.
  const r = await runMigrate(applyOptions(f, stage, { home: f.srcRoot }));
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /must be your HOME/);
  assert.equal(fs.existsSync(stagedTarget(stage)), true, 'the staged target is untouched');
  assert.equal(fs.existsSync(path.join(f.srcRoot, CURRENT.homeDirName)), false);
});

test('--rollback still works on a home that arrived by the staged rename', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-rollback-');
  const applied = await runMigrate(applyOptions(f, stage));
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  const root = realTarget(f);
  // Something the new build wrote AFTER the switch: the rollback must keep it, never delete it.
  fs.writeFileSync(path.join(root, 'data', 'after-switch.json'), '{"n":1}\n');

  const rolled = await runMigrate({
    from: f.srcRoot, home: f.toHome, verb: 'rollback', homedir: f.toHome, platform: 'linux', sandbox: true,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { stopService: async () => ({ stopped: true }) },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
  });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));

  // The migrated tree (the one the rename brought in) is SET ASIDE, never deleted; the path is left
  // free (this run had no pre-existing target to put back, so nothing is renamed onto it).
  const kept = rolled.rollback.keptNew;
  assert.ok(kept && kept.to, `the rollback reports where the switched-in home went: ${JSON.stringify(kept)}`);
  assert.equal(path.dirname(kept.to), `${root}-cutover/rolled-back`);
  assert.equal(fs.readFileSync(path.join(kept.to, 'data', 'after-switch.json'), 'utf8'), '{"n":1}\n', 'nothing written after the switch is lost');
  assert.equal(fs.existsSync(path.join(kept.to, 'data', 'core.db')), true, 'the switched-in data moved out intact');
  assert.equal(fs.existsSync(path.join(root, 'data')), false, 'the home is free again');

  // The journal moved in with the tree and now records the rollback.
  const journal = JSON.parse(fs.readFileSync(path.join(root, 'migrate', 'journal.json'), 'utf8'));
  assert.equal(journal.state, 'rolled-back');
  assert.ok(journal.fromStaged, 'the switch record is still in the journal');
});
