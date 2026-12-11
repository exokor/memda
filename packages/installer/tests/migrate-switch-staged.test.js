'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The SEALED stage door on the staged switch.
//
// `create-memda switch --stage <dir>` runs the migrator's staged-target apply (`--apply --from-staged
// <dir>`) instead of a full one -- but ONLY when the stage's state.json is SEALED: a green
// `checks: 'full'` sync pass, with no age limit, whose `baseId` equals the base directory's own id
// (sync/state.js `sealStatus`). Anything else refuses `stage_not_sealed`, exit 1, nothing written and
// nothing renamed.
//
// A `--apply --from-staged` run in a sandbox on a sealed stage migrates EVERY database through
// the page path (the run's own per-database page record: a Map of candidate rowids, `inPlace: false`),
// which the stage's own run receipt corroborates per database (`mode: 'incremental'`, `page.mode:
// 'page'`) -- the switch day reads the source stopped and in place, never a plain open.
//
// The switch half runs against a temp HOME with injected exec/run/httpGet/migrate (no systemctl, no
// real service, no real port), exactly like cutover-switch.test.js. The apply half is the real
// `runMigrate`, in a sandbox, over a SYNTHETIC home built under os.tmpdir(); nothing opens, lists or
// writes a real data home or state/cache dir. Brand spellings come from ../lib/brand.js, never a
// literal, because this file is published and the oss export renames the CURRENT brand.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { CURRENT, LEGACY } = require('../lib/brand');
const SW = require('../lib/cutover/switch');
const { runMigrate } = require('../lib/migrate');
const { writeState, writeBaseId } = require('../lib/migrate/sync/state');
const { currentMigrator, writeReceiptFile } = require('../lib/migrate/receipt');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { tmpDir, stoppedCheckout } = require('./helpers');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');

const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

// ---- the switch half: a temp HOME with every seam injected ----------------------------------------

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-staged-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.mkdirSync(path.join(checkout, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { home, checkout, legacySource };
}

// A green rehearsal receipt, written by the production writer: the switch's gate reads it through
// the production `checkReceipt`, so a fixture has to satisfy the production rule rather than a stub.
function greenReceipt(t) {
  const dir = tmpHome(t);
  return writeReceiptFile({
    scratchDir: dir,
    receipt: {
      schema: 1, at: '2026-11-21T00:00:00.000Z', migrator: currentMigrator(),
      source: { root: '.', brain: { path: null, resolvedFrom: null, carried: [] } },
      counts: {}, go: true, failed: [], sourceChanged: [], sourceChangedTotal: 0,
    },
  }).file;
}

function fakes(t, overrides = {}) {
  const migrateCalls = [];
  const deps = {
    fs,
    platform: 'linux',
    env: {},
    run: () => ({ status: 0, stdout: '' }),
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    httpGet: async () => 200,
    isPortFree: async () => true,
    listProcesses: () => [], // the fake machine runs no processes (see cutover-switch.test.js)
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    migrate: async (options) => { migrateCalls.push(options); return { ok: true, exitCode: 0, refusals: [] }; },
    realHome: true,
    receipt: greenReceipt(t),
    ...overrides,
  };
  return { deps, migrateCalls };
}

// A stage whose state.json (and base directory id) are written exactly the way a sync run writes them.
// `dbs` is the stage's per-database record -- a real sync run writes the brain's own `baseSnap` there
// (its source-relative path), which is the brain choice a staged switch reads back.
function sealedStage(home, { sealed = null, baseId = '1-T0', baseOnDisk = baseId, dbs = {} } = {}) {
  const stage = path.join(home, 'stage');
  const state = { schema: 1, baseId, runs: 1, dbs, files: {}, pinnedCommit: null, at: 'T0' };
  if (sealed) state.sealed = { at: sealed, baseId };
  writeState(stage, state);
  writeBaseId(stage, baseOnDisk);
  return stage;
}

const agoHours = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

test('a stage with no sealed pass refuses stage_not_sealed and runs no migrator', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: null });
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 1);
  assert.ok(result.refusals.some((line) => line.includes('stage_not_sealed')), JSON.stringify(result.refusals));
  assert.ok(result.refusals.some((line) => line.includes('no sealed pass')), JSON.stringify(result.refusals));
  assert.equal(migrateCalls.length, 0, 'the migrator never ran, so nothing was written or renamed');
  assert.equal(result.migrate, undefined, 'the migrate step recorded no migrator outcome');
});

test('the refusal is the same on a dry run (the real path is never reached)', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: null });
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, stage, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 1);
  assert.ok(result.refusals.some((line) => line.includes('stage_not_sealed')), JSON.stringify(result.refusals));
  assert.equal(migrateCalls.length, 0, 'a dry run with an unsealed stage plans no migrator run either');
});

test('a seal has no age limit: a 30-day-old seal is not refused', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: agoHours(30 * 24) });
  const { deps } = fakes(t);
  const result = await SW.runSwitch({ ...deps, stage, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.ok(!(result.refusals || []).some((line) => line.includes('stage_not_sealed')), JSON.stringify(result.refusals));
  assert.ok(!(result.refusals || []).some((line) => /h old/.test(line)), JSON.stringify(result.refusals));
});

test('a sealed pass whose baseId disagrees with the base directory refuses stage_not_sealed', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: agoHours(1), baseId: '1-T0', baseOnDisk: '2-other' });
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 1);
  assert.ok(result.refusals.some((line) => line.includes('stage_not_sealed')), JSON.stringify(result.refusals));
  assert.ok(result.refusals.some((line) => line.includes('does not match')), JSON.stringify(result.refusals));
  assert.equal(migrateCalls.length, 0, 'a mismatched seal runs no migrator');
});

test('a fresh sealed stage runs the migrator as `--apply --from-staged <stage>`', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: agoHours(1) });
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(migrateCalls.length, 1, 'exactly one migrator run');
  assert.equal(migrateCalls[0].verb, 'apply');
  assert.equal(migrateCalls[0].fromStaged, stage, 'the seal lets the staged-target apply through');
  // runMigrator passes `sandbox: !realHome`: this fake declares itself the real home, so the migrator
  // runs as the real apply (the switch half's own sandbox flag is proven in cutover-switch.test.js).
  assert.equal(migrateCalls[0].sandbox, false);
});

// ---- A staged switch migrates the brain its stage recorded ---------------------------------
//
// The legacy install can hold two non-empty brains (a small stale one and the live one). `migrate --sync`
// recorded which brain it used: `state.json`'s `dbs[<brain file>].baseSnap` is that brain's path relative
// to `--from` (see `packages/installer/lib/migrate/sync/run.js`, the `nextState` writer). A staged switch reads that
// choice back, so it never migrates a different brain than its stage did -- and it refuses a `--brain-source`
// that names the other one.

test('a staged switch migrates the brain its stage recorded, with no --brain-source', async (t) => {
  const w = world(t);
  const from = path.join(w.home, 'legacy-home');
  fs.mkdirSync(path.join(from, 'live-data'), { recursive: true });
  fs.writeFileSync(path.join(from, 'live-data', LEGACY.brainDbFile), 'live brain\n');
  const stage = sealedStage(w.home, {
    sealed: agoHours(1),
    dbs: { [LEGACY.brainDbFile]: { schemaSig: null, baseSnap: `live-data/${LEGACY.brainDbFile}`, mode: 'full' } },
  });
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, stage, from, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(migrateCalls.length, 1, 'exactly one migrator run');
  assert.equal(migrateCalls[0].verb, 'apply');
  assert.equal(migrateCalls[0].brainSource, path.join(from, 'live-data', LEGACY.brainDbFile),
    'the stage-recorded brain, resolved against --from, rides the migrator verb');
});

test('a staged switch refuses a --brain-source that disagrees with the brain its stage recorded, writing nothing', async (t) => {
  const w = world(t);
  const from = path.join(w.home, 'legacy-home');
  fs.mkdirSync(path.join(from, 'data'), { recursive: true });
  fs.mkdirSync(path.join(from, 'live-data'), { recursive: true });
  const stagedBrain = path.join(from, 'live-data', LEGACY.brainDbFile);
  const flaggedBrain = path.join(from, 'data', LEGACY.brainDbFile);
  fs.writeFileSync(stagedBrain, 'live brain\n');
  fs.writeFileSync(flaggedBrain, 'stale brain\n');
  const stage = sealedStage(w.home, {
    sealed: agoHours(1),
    dbs: { [LEGACY.brainDbFile]: { schemaSig: null, baseSnap: `live-data/${LEGACY.brainDbFile}`, mode: 'full' } },
  });
  const before = snapshotFiles(w.home);
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({
    ...deps, stage, from, brainSource: flaggedBrain, home: w.home, checkout: w.checkout, legacySource: w.legacySource,
  });

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const text = result.refusals.join('\n');
  assert.match(text, /--brain-source names/);
  assert.match(text, /recorded the brain/);
  assert.ok(text.includes(flaggedBrain), 'the refusal names the flag path');
  assert.ok(text.includes(stagedBrain), 'the refusal names the stage path');
  assert.equal(migrateCalls.length, 0, 'nothing was migrated');
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'no journal was written');
  assert.deepEqual(snapshotFiles(w.home), before, 'nothing under the home changed');
});

// ---- A staged switch rests on the SEALED STAGE only (no receipt, no in-window re-rehearse) ---
//
// The rule: the evidence for a staged switch is the stage's seal plus the staged apply's
// own window verify, never a second full copy of the source. So `--stage <dir>` is admitted by the
// seal, a `--receipt` is not needed (one given alongside is ignored), and the STEPS[2] `rehearse` step
// never runs. `runMigrator(ctx, 'rehearse', ...)` must never be called on this path.

// Every file under `dir` with its sha256: the proof that a refused switch wrote nothing.
function snapshotFiles(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(path.relative(dir, full), crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// A LIVE receipt (the shape the window suite uses): honoured, it would force an in-window rehearsal.
// Used to prove `--stage` ignores a `--receipt` given alongside.
function liveReceipt(t) {
  return writeReceiptFile({
    scratchDir: tmpHome(t),
    receipt: {
      schema: 1, at: '2026-11-21T00:00:00.000Z', migrator: currentMigrator(),
      source: { root: '.', brain: { path: null, resolvedFrom: null, carried: [] } },
      counts: { refusals: 1 }, go: false, failed: ['refusals', 'sourceUnchanged'],
      sourceChanged: ['live-data/state.json'], sourceChangedTotal: 1,
      sourceChangedByClass: { sqlite: 1 }, sourceChangedUnexplained: [],
      liveWritesOnly: true, apply: { ok: true, exitCode: 0 }, verify: { ok: true, mismatches: 0, dbs: 1 },
    },
  }).file;
}

test('a sealed stage with NO --receipt passes the gate; rehearse is skipped, only apply + fromStaged runs', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: agoHours(1) });
  const { deps, migrateCalls } = fakes(t, { receipt: undefined });
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.backing, 'sealed-stage');
  assert.equal(result.receipt.file, null, 'no receipt backs a staged switch');
  assert.equal(result.receipt.stage, path.resolve(stage));
  assert.equal(result.receipt.baseId, '1-T0');
  assert.equal(typeof result.receipt.sealedAt, 'string');
  const rehearse = result.steps.find((step) => step.name === 'rehearse');
  assert.equal(rehearse.state, 'skipped', 'the in-window step never runs for a sealed stage');
  assert.match(rehearse.postcondition, /a sealed stage needs no in-window rehearsal/);
  assert.deepEqual(migrateCalls.map((call) => call.verb), ['apply'], 'the migrator is never asked to rehearse');
  assert.equal(migrateCalls[0].fromStaged, stage);
});

test('an unsealed stage with --apply refuses stage_not_sealed before preflight, writing nothing', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: null });
  const before = snapshotFiles(w.home);
  const { deps, migrateCalls } = fakes(t, { receipt: undefined });
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(result.refusals[0].startsWith('stage_not_sealed'), JSON.stringify(result.refusals));
  assert.equal(result.steps.length, 0, 'the gate refuses before preflight');
  assert.equal(migrateCalls.length, 0);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'no journal was written');
  assert.deepEqual(snapshotFiles(w.home), before, 'nothing was written under the home');
});

test('a seal older than the old 6 h limit is honoured: the staged apply runs', async (t) => {
  const w = world(t);
  // 30 days old: far past the old 6 h seal limit, which no longer exists.
  const stage = sealedStage(w.home, { sealed: agoHours(30 * 24) });
  const { deps, migrateCalls } = fakes(t, { receipt: undefined });
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(!(result.refusals || []).some((line) => line.includes('stage_not_sealed')), JSON.stringify(result.refusals));
  assert.ok(!(result.refusals || []).some((line) => /h old/.test(line)), JSON.stringify(result.refusals));
  assert.equal(migrateCalls.length, 1, 'an old seal still lets exactly one staged apply through');
  assert.equal(migrateCalls[0].verb, 'apply');
  assert.equal(migrateCalls[0].fromStaged, stage);
});

test('--stage plus a live-evidence --receipt ignores the receipt (a note says so) and never rehearses', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: agoHours(1) });
  const receipt = liveReceipt(t);
  const { deps, migrateCalls } = fakes(t, { receipt });
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.backing, 'sealed-stage', 'the stage is the backing, not the receipt');
  assert.equal(result.receipt.file, null);
  assert.ok(result.notes.some((line) => line.includes('is ignored')), JSON.stringify(result.notes));
  assert.deepEqual(migrateCalls.map((call) => call.verb), ['apply'], 'a live receipt would have forced a rehearse; the stage path never does');
  assert.equal(result.steps.find((step) => step.name === 'rehearse').state, 'skipped');
});

test('--dry-run --stage <unsealed> notes the refusal and writes nothing (like the dry-run receipt path)', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: null });
  const before = snapshotFiles(w.home);
  const { deps, migrateCalls } = fakes(t, { receipt: undefined });
  const result = await SW.runSwitch({ ...deps, stage, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.ok(result.notes.some((line) => line.includes('stage_not_sealed')), JSON.stringify(result.notes));
  assert.ok(result.notes.some((line) => line.includes('would refuse')), JSON.stringify(result.notes));
  // The GATE only notes on a dry run (as for a receipt); the migrate step's own seal re-check then
  // refuses (requirement 3: a seal can expire between the gate and the migrate), so exit is 1 --
  // exactly today's dry-run unsealed behaviour.
  assert.equal(result.exitCode, 1);
  assert.equal(result.receipt.backing, null);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'a dry run writes no journal');
  assert.deepEqual(snapshotFiles(w.home), before, 'a dry run writes nothing');
  assert.equal(migrateCalls.some((call) => call.verb === 'rehearse'), false, 'a dry run never rehearses either');
});

test('--dry-run --stage <sealed> reports the seal backing and refuses nothing', async (t) => {
  const w = world(t);
  const stage = sealedStage(w.home, { sealed: agoHours(1) });
  const before = snapshotFiles(w.home);
  const { deps } = fakes(t, { receipt: undefined });
  const result = await SW.runSwitch({ ...deps, stage, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.backing, 'sealed-stage');
  assert.ok(result.notes.some((line) => line.includes('is sealed')), JSON.stringify(result.notes));
  assert.deepEqual(snapshotFiles(w.home), before, 'a dry run writes nothing');
});

// ---- The real staged apply, page mode for every database ----------------------------------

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

function syncOpts(f, stage, extra = {}) {
  return { verb: 'sync', from: f.srcRoot, stage, homedir: f.toHome, platform: 'linux', sandbox: true, log: () => {}, minFreeGb: 0, ...extra };
}

function applyOptions(f, stage, extra = {}) {
  return {
    from: f.srcRoot, home: f.toHome, verb: 'apply', homedir: f.toHome, fromStaged: stage,
    platform: 'linux', sandbox: true,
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

test('--apply --from-staged on a sealed stage migrates every database via the page path', async (t) => {
  const root = tmpDir(t, 'sw-staged-apply-');
  const f = buildRealShapedHome({ base: root });
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  // Run 0 (full) and run 1 (delta, against the base artifacts run 0 wrote): the base is sealed by the
  // green full pass and the seal is re-stamped onto the base run 1 promoted.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  const r1 = await runMigrate(syncOpts(f, stage));
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.refusals));
  const state = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  assert.ok(state.sealed && state.sealed.at, 'the stage is sealed');
  assert.equal(state.sealed.baseId, state.baseId, 'the seal names the current base');

  // Every staged database's last run was incremental through the page path (the receipt the switch day
  // reads when it decides to trust the stage).
  const receipt = JSON.parse(fs.readFileSync(path.join(stage, 'runs', r1.sync.run, 'receipt.json'), 'utf8'));
  assert.ok(receipt.dbs.length >= 2, `the receipt names every database: ${JSON.stringify(receipt.dbs.map((d) => d.file))}`);
  for (const db of receipt.dbs) {
    assert.equal(db.mode, 'incremental', `${db.file} migrated incrementally (${db.mode}/${db.reason})`);
    assert.equal(db.page.mode, 'page', `${db.file} took the page path`);
  }

  // The staged-target apply: the run's own per-database page record rides the result.
  const applied = await runMigrate(applyOptions(f, stage));
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.ok(applied.dbs.length >= 2, JSON.stringify(applied.dbs.map((d) => d.file)));
  for (const db of applied.dbs) {
    assert.ok(db.page, `${db.file} carries the page block`);
    assert.ok(db.page.keys instanceof Map, `${db.file} carries a Map of verify keys`);
    assert.equal(db.page.inPlace, false, `${db.file} reads the STOPPED source (immutable), never this run's own snapshot`);
  }
  // The page block is non-enumerable: the result is the `--json` payload, and the Map holds BigInt
  // rowids that JSON.stringify cannot serialize.
  assert.doesNotThrow(() => JSON.stringify(applied));
  assert.equal(Object.keys(applied.dbs.find((d) => d.page)).includes('page'), false, 'the page block never serializes');
});
