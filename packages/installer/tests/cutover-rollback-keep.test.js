'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The no-data-loss rollback: a rollback SETS THE NEW HOME ASIDE, never deletes it, keeps a changed
// agent-config file beside a restore, and copies memory files the new checkout wrote afterwards back
// to the legacy dirs. Deleting a set-aside folder is a separate, explicit act
// (`switch --rollback --delete-rolled-back <path>`).
//
// lib/cutover/rollback-keep.js is the module; lib/migrate/rollback.js and lib/cutover/switch.js are the
// two callers exercised here. Every fixture lives under os.tmpdir() (asserted before the first write);
// no service is stopped or started, no real HOME is read, no command is spawned and no port is bound.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { spawnSync } = require('node:child_process');

const { runMigrate } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const SW = require('../lib/cutover/switch');
const AR = require('../lib/cutover/agent-repoint');
const { LEGACY, CURRENT, renameSpelling } = require('../lib/brand');
const KEEP = require('../lib/cutover/rollback-keep');
const { tmpDir } = require('./helpers');

// brand.js CURRENT as the oss export rewrites it: inside this tools tree CURRENT == LEGACY, so an
// apply of the re-point is refused as a no-op and nothing would be exercised (cutover-agent-repoint
// uses the same synthetic pair).
const EXPORT_SPELLINGS = Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']);
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const BRAND = Object.freeze({
  legacy: LEGACY,
  current: Object.freeze({
    ...LEGACY,
    homeDirName: '.memda',
    spellings: EXPORT_SPELLINGS,
    mcpServerName: cur(LEGACY.mcpServerName),
    mcpToolNames: Object.freeze(LEGACY.mcpToolNames.map(cur)),
    routingMarkers: Object.freeze(LEGACY.routingMarkers.map(cur)),
  }),
});

const BIN = require.resolve('../bin/create-memda.js');
const STAMP = '2026-06-01T00:00:00.000Z';
const STAMP_DIR = KEEP.rollbackStamp(STAMP);
const APPLIED_AT = '2026-01-01T00:00:00.000Z';
// The mtimes the "written since the switch" count compares: before / after the journal's start.
const BEFORE_MS = Date.parse('2025-01-01T00:00:00.000Z');
const AFTER_MS = Date.parse('2026-03-01T00:00:00.000Z');

function write(file, content, mode = 0o644, mtimeMs = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  if (Number.isInteger(mtimeMs)) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Listing + content hashes under `root`, so "nothing was deleted" is a comparison, not a promise. */
function treeState(root, skip = []) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const entry = rel ? `${rel}/${name}` : name;
      if (skip.includes(entry)) continue;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${entry} D`);
        walk(full, entry);
      } else {
        out.push(`${entry} F ${sha256(full)}`);
      }
    }
  };
  walk(root, '');
  return out;
}

// A synthetic target data home: the migrated copy a rollback has to keep. `startedAt` is the migrate
// journal's apply time, so a file's mtime decides whether it counts as "written since the switch".
function targetFixture(t, { startedAt = APPLIED_AT, journal = null } = {}) {
  const home = tmpDir(t, 'rollback-keep-');
  assert.equal(path.dirname(home), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const targetRoot = path.join(home, CURRENT.homeDirName);
  write(path.join(targetRoot, 'sessions', 's1.json'), '{"session":"one"}\n', 0o600, BEFORE_MS);
  write(path.join(targetRoot, 'sessions', 's2.json'), '{"session":"two"}\n', 0o600, AFTER_MS);
  write(path.join(targetRoot, 'settings.json'), '{"theme":"new"}\n', 0o644, AFTER_MS);
  write(path.join(targetRoot, 'memories', 'm1.md'), 'a memory the new build wrote\n', 0o600, AFTER_MS);
  return { home, targetRoot, startedAt, journal };
}

/** Write `rows` rows into `file` as a real SQLite database (closed before returning). */
function seedDb(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, body TEXT)');
    const insert = db.prepare('INSERT INTO memories (id, body) VALUES (?, ?)');
    for (let i = 1; i <= rows; i += 1) insert.run(i, `memory ${i}`);
  } finally {
    db.close();
  }
  return file;
}

/** A migrate journal that a rollback can read: schema 1, one done step, the run's own start. */
function seedMigrateJournal(f, extra = {}) {
  Journal.writeJournal(f.targetRoot, {
    schema: Journal.JOURNAL_SCHEMA,
    from: path.join(f.home, 'legacy', LEGACY.homeDirName),
    home: f.home,
    pathAliases: [],
    startedAt: f.startedAt,
    lock: null,
    steps: [{ name: 'done', state: 'done', at: f.startedAt, postcondition: 'applied' }],
    ...extra,
  });
}

// The rollback's own fakes: no service, no real integrations, a recorded exec.
const rollbackRun = (f, extra = {}) => ({
  from: path.join(f.home, 'legacy', LEGACY.homeDirName),
  home: f.home,
  homedir: f.home,
  verb: 'rollback',
  platform: 'linux',
  now: () => STAMP,
  integrations: { planIntegrations: () => ({ items: [], refusals: [] }), rollbackIntegrations: () => ({ restored: [] }) },
  service: { stopService: async () => ({ stopped: true }) },
  exec: () => ({ status: 0 }),
  log: () => {},
  ...extra,
});

// ---- 1. the new home is set aside, never deleted -----------------------------------------------

test('1. a rollback sets the migrated home aside and reports what it kept', async (t) => {
  const f = targetFixture(t);
  seedMigrateJournal(f);
  seedDb(path.join(f.targetRoot, 'data', 'brain.db'), 3);
  const before = treeState(f.targetRoot, ['migrate']);

  const result = await runMigrate(rollbackRun(f));

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.rollback.removed, [], 'nothing is reported removed');
  const kept = result.rollback.keptNew;
  assert.equal(kept.to, path.join(f.home, `${CURRENT.homeDirName}-cutover`, 'rolled-back', STAMP_DIR), 'the stamped folder is the driver\'s own cutover dir');
  assert.equal(path.dirname(kept.to), KEEP.keptParentFor(f.targetRoot));
  assert.equal(fs.statSync(path.dirname(kept.to)).mode & 0o777, 0o700, 'rolled-back/ is 0700');

  // Every written file is reachable under the set-aside folder, byte for byte, with its mode.
  for (const entry of before.filter((line) => line.endsWith('F') || line.includes(' F '))) {
    const rel = entry.split(' F ')[0];
    const from = path.join(f.targetRoot, rel);
    const to = path.join(kept.to, rel);
    assert.equal(fs.existsSync(to), true, `${rel} is under the set-aside folder`);
    assert.equal(sha256(to), sha256(fs.existsSync(from) ? from : to), `${rel} kept its bytes`);
  }
  assert.equal(sha256(path.join(kept.to, 'sessions', 's1.json')), crypto.createHash('sha256').update('{"session":"one"}\n').digest('hex'));
  assert.equal(fs.statSync(path.join(kept.to, 'sessions', 's1.json')).mode & 0o777, 0o600, 'the mode came with the rename');
  assert.equal(fs.readFileSync(path.join(kept.to, 'settings.json'), 'utf8'), '{"theme":"new"}\n');

  // The report counts: files/bytes moved, and the ones written after the journal's apply time.
  assert.equal(kept.files, 5, 'five files moved (four entries + the database)');
  assert.equal(kept.bytes > 0, true);
  assert.equal(kept.writtenSinceSwitch.files, 4, 'the three entries + the db written after the apply time');
  assert.equal(kept.writtenSinceSwitch.baseline, 'none', 'the journal records no per-table baseline');
  assert.deepEqual(kept.writtenSinceSwitch.tables, { 'data/brain.db': { memories: 3 } }, 'counts and names only');

  // The target root keeps only the migrator's own journal dir (the rollback record lives there).
  assert.deepEqual(fs.readdirSync(f.targetRoot), ['migrate']);
  const journal = Journal.readJournal(f.targetRoot);
  assert.equal(journal.state, 'rolled-back');
  assert.equal(journal.rollback.keptNew.to, kept.to);
  assert.equal(journal.rollback.at, STAMP);

  // ...and the source home the run was given is untouched (it never existed here, so nothing was made).
  assert.equal(fs.existsSync(path.join(f.home, 'legacy')), false, 'the rollback writes nothing outside the HOME and the target');
});

test('2. a second rollback is a no-op with one clear line, exit 0', async (t) => {
  const f = targetFixture(t);
  seedMigrateJournal(f);
  const first = await runMigrate(rollbackRun(f));
  assert.equal(first.exitCode, 0, JSON.stringify(first.refusals));
  const keptAt = first.rollback.keptNew.to;
  const afterFirst = treeState(keptAt);

  const lines = [];
  const second = await runMigrate(rollbackRun(f, { log: (line) => lines.push(line) }));
  assert.equal(second.exitCode, 0);
  assert.equal(second.rollback.alreadyRolledBack, true, 'the no-op is reported as such');
  assert.equal(second.rollback.keptNew.to, keptAt, 'and names the folder the new home went to');
  assert.deepEqual(treeState(keptAt), afterFirst, 'nothing was moved a second time');
  assert.deepEqual(fs.readdirSync(f.targetRoot), ['migrate']);
  assert.ok(lines.some((line) => line === `already rolled back at ${STAMP}; the new home was set aside at ${keptAt}; nothing to do`), `the one clear line: ${JSON.stringify(lines)}`);
});

test('3. a stamped name that is taken refuses, and nothing is moved', async (t) => {
  const f = targetFixture(t);
  seedMigrateJournal(f);
  const taken = KEEP.keptRootFor(f.targetRoot, STAMP);
  write(path.join(taken, 'somebody.json'), '{}\n');
  const before = treeState(f.targetRoot, ['migrate']);

  const result = await runMigrate(rollbackRun(f));

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.match(result.refusals.join('\n'), /already exists/);
  assert.match(result.refusals.join('\n'), /nothing was moved/);
  assert.deepEqual(treeState(f.targetRoot, ['migrate']), before, 'the new home is exactly where it was');
  assert.equal(fs.existsSync(path.join(taken, 'somebody.json')), true, 'and the directory that was there is untouched');
  assert.equal(Journal.readJournal(f.targetRoot).state, undefined, 'the journal is not marked rolled back');
});

// ---- 4. a pre-existing set-aside target still comes back, and the new home is kept --------------

test('4. a rollback with a pre-existing set-aside target restores it AND keeps the new home', async (t) => {
  const f = targetFixture(t);
  // A target created by a run that moved a pre-existing tree aside: the record, the manifest, and the
  // set-aside tree itself.
  const aside = `${f.targetRoot}.pre-migrate-2026-01-01T00-00-00-000Z`;
  write(path.join(aside, 'keep.json'), '{"from":"the old attempt"}\n', 0o600);
  write(path.join(aside, 'data', 'old.txt'), 'operator notes\n');
  const manifest = { schema: 1, at: APPLIED_AT, entries: [] };
  const { treeManifest } = require('../lib/migrate/set-aside');
  const takenManifest = treeManifest({ root: aside, at: APPLIED_AT, fs: () => { throw new Error('no'); } });
  void manifest;
  // Build the manifest from the tree as it is (read-only), then write it where the rollback reads it.
  const realManifest = require('../lib/migrate/set-aside').treeManifest({ root: aside, at: APPLIED_AT });
  void takenManifest;
  Journal.writeJournal(f.targetRoot, {
    schema: Journal.JOURNAL_SCHEMA,
    from: path.join(f.home, 'legacy', LEGACY.homeDirName),
    home: f.home,
    pathAliases: [],
    startedAt: f.startedAt,
    lock: null,
    steps: [{ name: 'set-aside', state: 'done', at: APPLIED_AT, postcondition: `moved aside to ${aside}` }, { name: 'done', state: 'done', at: APPLIED_AT }],
    setAside: { from: f.targetRoot, to: aside, at: APPLIED_AT, files: 2, manifest: 'migrate/set-aside-manifest.json' },
  });
  fs.writeFileSync(path.join(f.targetRoot, 'migrate', 'set-aside-manifest.json'), `${JSON.stringify(realManifest, null, 2)}\n`);
  seedDb(path.join(f.targetRoot, 'data', 'brain.db'), 2);

  const result = await runMigrate(rollbackRun(f));

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rollback.setAside.to, aside, 'the pre-existing tree was renamed back');
  assert.equal(fs.existsSync(aside), false, 'the set-aside name is gone');
  assert.equal(fs.readFileSync(path.join(f.targetRoot, 'keep.json'), 'utf8'), '{"from":"the old attempt"}\n', 'byte for byte');
  // ...and the migrated copy the rollback moved out of the way is still on disk.
  const kept = result.rollback.keptNew;
  assert.equal(kept.to, KEEP.keptRootFor(f.targetRoot, STAMP));
  assert.equal(fs.existsSync(path.join(kept.to, 'data', 'brain.db')), true, 'the migrated database is kept, not deleted');
  assert.equal(fs.readFileSync(path.join(kept.to, 'settings.json'), 'utf8'), '{"theme":"new"}\n');
  assert.equal(kept.writtenSinceSwitch.tables['data/brain.db'].memories, 2);
  assert.deepEqual(fs.readdirSync(f.targetRoot).sort(), ['data', 'keep.json', 'migrate'].sort(), 'the restored tree plus the migrator\'s journal');
  assert.equal(Journal.readJournal(f.targetRoot).rollback.restoredTo, aside);
});

// ---- 5/6. the switch: agent-config drift, --delete-rolled-back, dry run -------------------------

// A sandbox HOME the switch may act inside: the marker, a checkout, a legacy checkout, and a target
// data home with files plus the migrator's own journal.
function switchWorld(t, { rollbackKept = null } = {}) {
  const home = tmpDir(t, 'rollback-keep-switch-');
  fs.writeFileSync(path.join(home, SW.SANDBOX_MARKER), '');
  const checkout = path.join(home, 'new-co');
  write(path.join(checkout, 'README.md'), 'new checkout\n');
  const legacySource = path.join(home, 'legacy-co');
  write(path.join(legacySource, '.env'), 'CTM_PORT=3456\n');
  const targetRoot = path.join(home, CURRENT.homeDirName);
  write(path.join(targetRoot, 'sessions', 's1.json'), '{"session":"one"}\n', 0o600, AFTER_MS);
  seedDb(path.join(targetRoot, 'data', 'core.db'), 1);
  Journal.writeJournal(targetRoot, {
    schema: Journal.JOURNAL_SCHEMA, from: path.join(home, 'legacy', LEGACY.homeDirName), home,
    pathAliases: [], startedAt: APPLIED_AT, lock: null, steps: [{ name: 'done', state: 'done', at: APPLIED_AT }],
  });
  const agentConfigDir = path.join(SW.cutoverDir(home), 'agent-config');
  const settings = path.join(home, '.claude', 'settings.json');
  write(settings, '{"hooks":"before-the-switch"}\n', 0o640);
  write(path.join(agentConfigDir, '.claude', 'settings.json'), '{"hooks":"before-the-switch"}\n', 0o600);
  const journal = {
    schema: 1, home, checkout, legacySource, startedAt: APPLIED_AT,
    steps: [
      {
        name: 'start', state: 'done', at: APPLIED_AT, postcondition: 'started ctm',
        undo: { stop: true, port: 3456, manifestPath: path.join(SW.cutoverDir(home), 'service.json'), agentConfig: { dir: agentConfigDir, files: [{ rel: '.claude/settings.json', existed: true, mode: 0o640 }] } },
      },
      { name: 'migrate', state: 'done', at: APPLIED_AT, postcondition: 'migrated', undo: { migratorRollback: true } },
      ...(rollbackKept ? [{ name: 'verify', state: 'done', at: APPLIED_AT, undo: null }] : []),
    ],
    ...(rollbackKept ? { rolledBackKept: rollbackKept } : {}),
  };
  fs.mkdirSync(path.dirname(SW.journalFile(home)), { recursive: true });
  fs.writeFileSync(SW.journalFile(home), `${JSON.stringify(journal, null, 2)}\n`);
  return { home, checkout, legacySource, targetRoot, settings, agentConfigDir, journal };
}

function switchFakes(overrides = {}) {
  const execCalls = [];
  const deps = {
    fs,
    platform: 'linux',
    env: {},
    run: () => ({ status: 0, stdout: '' }),
    exec: (file, args = []) => { execCalls.push([file, ...args]); return { status: 0, stdout: '', stderr: '' }; },
    httpGet: async () => 200,
    isPortFree: async () => true,
    sleep: async () => {},
    now: () => STAMP,
    log: () => {},
    nodeBin: process.execPath,
    listProcesses: () => [],
    ...overrides,
  };
  return { deps, execCalls };
}

test('5. a changed agent-config file is kept beside before the snapshot is restored', async (t) => {
  const w = switchWorld(t);
  // The new service's first boot rewrote it after the snapshot.
  fs.writeFileSync(w.settings, '{"hooks":"the-new-boot"}\n');
  const rolled = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });

  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.deepEqual(rolled.agentConfigRestored, [path.join('.claude', 'settings.json')]);
  assert.equal(fs.readFileSync(w.settings, 'utf8'), '{"hooks":"before-the-switch"}\n', 'the snapshot is back');
  assert.equal(fs.statSync(w.settings).mode & 0o777, 0o640, 'at its original mode');
  const kept = rolled.agentConfigKept;
  assert.equal(kept.length, 1, `the changed file is kept beside: ${JSON.stringify(kept)}`);
  assert.equal(kept[0], `${w.settings}.rolled-back-${STAMP_DIR}`);
  assert.equal(fs.readFileSync(kept[0], 'utf8'), '{"hooks":"the-new-boot"}\n', 'byte for byte -- nothing the boot wrote was lost');

  // The rollback also kept the new data home, and recorded where, for --delete-rolled-back.
  const keptHome = rolled.migrateRollback.keptNew;
  assert.equal(fs.existsSync(path.join(keptHome.to, 'sessions', 's1.json')), true, 'the migrated copy is kept');
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.equal(journal.rolledBackKept.to, keptHome.to, 'the switch journal records the folder');
  assert.equal(journal.state, 'rolled-back');
});

test('6. --delete-rolled-back: refused without --rollback, refused for a prefix, exact path works', async (t) => {
  const w = switchWorld(t);
  const rolled = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  const recorded = rolled.migrateRollback.keptNew.to;
  assert.equal(fs.existsSync(recorded), true, 'the folder is on disk');

  // Without the flag, nothing is deleted -- the whole point of the change.
  const again = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });
  assert.equal(again.exitCode, 0, JSON.stringify(again.refusals));
  assert.equal(fs.existsSync(recorded), true, 'a rollback never deletes');

  // Without --rollback: a usage problem (exit 2), nothing written.
  const noVerb = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'apply', deleteRolledBack: recorded });
  assert.equal(noVerb.exitCode, 2);
  assert.match(noVerb.refusals.join('\n'), /only for `switch --rollback`/);
  assert.equal(fs.existsSync(recorded), true, 'nothing was deleted');

  // A prefix of a recorded path is not the recorded path: refused, and nothing is deleted.
  const prefix = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback', deleteRolledBack: path.dirname(recorded) });
  assert.equal(prefix.exitCode, 1);
  assert.match(prefix.refusals.join('\n'), /not a set-aside folder this HOME's journals record/);
  assert.equal(fs.existsSync(recorded), true, 'nothing was deleted');

  // A path no journal recorded is refused too, even when it exists.
  const stray = write(path.join(w.home, 'stray'), 'not ours\n');
  const wrong = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback', deleteRolledBack: stray });
  assert.equal(wrong.exitCode, 1);
  assert.equal(fs.existsSync(stray), true);

  // The exact recorded path: deleted, and reported with its file count.
  const gone = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback', deleteRolledBack: recorded });
  assert.equal(gone.exitCode, 0, JSON.stringify(gone.refusals));
  assert.equal(fs.existsSync(recorded), false, 'the exact folder was deleted');
  // 3, not 2: the rollback now moves the migrator's leftover `migrate/` dir into the same
  // set-aside folder, so its journal.json rides along with the two migrated files.
  assert.deepEqual(gone.deleteRolledBack, { path: recorded, files: 3, deleted: true });
  // The rollback already ran: the delete must not replay the undos (their port wait would meet the
  // legacy service on a real machine).
  assert.equal(gone.alreadyRolledBack, true);
  assert.equal(gone.exitCode, 0);
  assert.ok(gone.notes.some((line) => line.includes(recorded)), 'and it is reported');
});

test('7. switch --rollback --dry-run plans and writes nothing', async (t) => {
  const w = switchWorld(t);
  const before = treeState(w.home);
  const rolled = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback', dryRun: true });

  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.equal(rolled.dryRun, true);
  assert.deepEqual(treeState(w.home), before, 'no byte under HOME changed');
  assert.equal(fs.existsSync(path.join(w.home, `${CURRENT.homeDirName}-cutover`, 'rolled-back')), false, 'no rolled-back dir was created');
  const planned = rolled.migrateRollback.plannedKeep;
  assert.equal(planned.files, 2, 'the plan names the files it would set aside (the db included)');
  assert.equal(planned.writtenSinceSwitch.files, 2, 'and how many were written since the switch');
  assert.equal(planned.writtenSinceSwitch.tables, null, 'a dry run reads no database');
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.equal(journal.state, undefined, 'the journal was not rewritten');
  assert.ok(rolled.notes.some((line) => line.includes('would be set aside as')), `the plan is printed: ${JSON.stringify(rolled.notes)}`);
});

// ---- 8. the agent re-point: kept-beside config, memory copy-back -------------------------------

// The repoint world: a sandbox HOME with two checkouts, the legacy project memory dir, and the files
// the four parts touch.
function repointWorld(t) {
  const home = tmpDir(t, 'rollback-keep-repoint-');
  const legacyCheckout = path.join(home, 'co-legacy');
  const checkout = path.join(home, 'co-new');
  fs.mkdirSync(legacyCheckout, { recursive: true });
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(home, '.cutover-sandbox'), '');
  const projects = path.join(home, '.claude', 'projects');
  const dirs = {
    legacy: path.join(projects, AR.encodeClaudeProjectDir(legacyCheckout, fs), 'memory'),
    next: path.join(projects, AR.encodeClaudeProjectDir(checkout, fs), 'memory'),
  };
  write(path.join(dirs.legacy, 'MEMORY.md'), '# memory\n\nlegacy memory\n');
  const files = {
    settings: path.join(home, '.claude', 'settings.json'),
    claudeMd: path.join(home, '.claude', 'CLAUDE.md'),
    claudeJson: path.join(home, '.claude.json'),
    codexToml: path.join(home, '.codex', 'config.toml'),
    agentsMd: path.join(home, '.codex', 'AGENTS.md'),
  };
  write(files.settings, `${JSON.stringify({ permissions: { allow: [`mcp__${LEGACY.mcpServerName}__*`], deny: [], ask: [] } }, null, 2)}\n`);
  // Both instruction blocks: the part only removes the legacy one once the current one is there.
  const instruction = () => [
    '# notes', '', 'Prose.', '',
    LEGACY.routingMarkers[0], 'legacy block', LEGACY.routingMarkers[1], '',
    BRAND.current.routingMarkers[0], 'current block', BRAND.current.routingMarkers[1], '', '',
  ].join('\n');
  write(files.claudeMd, instruction());
  write(files.agentsMd, instruction());
  return { home, checkout, legacyCheckout, dirs, files };
}

const repointOptions = (w, extra = {}) => ({
  home: w.home, checkout: w.checkout, legacyCheckout: w.legacyCheckout,
  brand: BRAND, env: {}, now: () => STAMP, log: () => {}, ...extra,
});

test('8. a changed instruction file is kept beside, and a new memory file is copied back', async (t) => {
  const w = repointWorld(t);
  const applied = await AR.runRepointAgents(repointOptions(w, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.equal(fs.existsSync(path.join(w.dirs.next, 'MEMORY.md')), true, 'the memory file was copied');

  // After the switch, the owner edits the instruction file and Claude writes a NEW memory file.
  const edited = '# notes\n\nEDITED BY HAND after the re-point\n';
  fs.writeFileSync(w.files.claudeMd, edited);
  const newMemory = path.join(w.dirs.next, 'NEW.md');
  write(newMemory, 'a memory Claude wrote after the switch\n');

  const back = await AR.runRepointAgents(repointOptions(w, { verb: 'rollback' }));
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));

  // The changed instruction file was kept beside before the pre-re-point bytes went back.
  assert.equal(back.agentConfigKept.length, 1, JSON.stringify(back.agentConfigKept));
  assert.equal(back.agentConfigKept[0], `${w.files.claudeMd}.rolled-back-${STAMP_DIR}`);
  assert.equal(fs.readFileSync(back.agentConfigKept[0], 'utf8'), edited, 'the edit is not lost');
  assert.equal(fs.readFileSync(w.files.claudeMd, 'utf8').includes('legacy block'), true, 'and the original is back');

  // The new memory file is copied back, whole, into the legacy dir the run copied FROM.
  assert.deepEqual(back.memoryCopiedBack, [path.join(w.dirs.legacy, 'NEW.md')]);
  assert.equal(fs.readFileSync(path.join(w.dirs.legacy, 'NEW.md'), 'utf8'), 'a memory Claude wrote after the switch\n');
  assert.deepEqual(back.memoryConflicts, [], 'no clash here');
  // ...and this run's own copy is gone (it was unchanged).
  assert.equal(fs.existsSync(path.join(w.dirs.next, 'MEMORY.md')), false);
});

test('9. a memory name clash is written beside, never overwritten', async (t) => {
  const w = repointWorld(t);
  // A name that is in BOTH dirs before the run: the run never copies it (it is kept-existing), so it
  // is not one of "the run's own files" -- and the rollback must not clobber the legacy one.
  const legacyNotes = write(path.join(w.dirs.legacy, 'NOTES.md'), 'legacy notes\n');
  write(path.join(w.dirs.next, 'NOTES.md'), 'pre-existing in the new dir\n');
  const applied = await AR.runRepointAgents(repointOptions(w, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.equal(applied.parts.claudeProjects.keptExisting, 1, 'the shared name was never copied');
  // The new build rewrites it in the new dir afterwards.
  const rewritten = 'REWRITTEN after the switch\n';
  fs.writeFileSync(path.join(w.dirs.next, 'NOTES.md'), rewritten);
  const legacyBefore = fs.readFileSync(legacyNotes, 'utf8');

  const back = await AR.runRepointAgents(repointOptions(w, { verb: 'rollback' }));
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));

  assert.equal(fs.readFileSync(legacyNotes, 'utf8'), legacyBefore, 'the legacy file is not overwritten');
  const beside = path.join(w.dirs.legacy, `NOTES.md.rolled-back-${STAMP_DIR}.md`);
  assert.equal(fs.existsSync(beside), true, `the clash landed beside: ${JSON.stringify(fs.readdirSync(w.dirs.legacy))}`);
  assert.equal(fs.readFileSync(beside, 'utf8'), rewritten, 'with its bytes');
  assert.deepEqual(back.memoryConflicts, [beside]);
  assert.deepEqual(back.memoryCopiedBack, [beside]);
});

test('10. the CLI lifts the two cut-over spellings (--delete-rolled-back, --rollback --dry-run)', async (t) => {
  const { main } = require('../bin/create-memda');
  const w = switchWorld(t);
  const deps = { fs, env: {}, log: () => {}, warn: () => {} };
  // Through the real CLI entry, in a child so its usage output is captured rather than dumped into
  // this run's TAP stream: every refusal is exit 2 and nothing is written.
  const refuse = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  assert.equal(refuse(['install', '--delete-rolled-back', '/x']).status, 2, 'outside `switch`');
  assert.equal(refuse(['switch', '--checkout', w.checkout, '--apply', '--delete-rolled-back', '/x']).status, 2, 'without --rollback');
  assert.equal(refuse(['switch', '--checkout', w.checkout, '--rollback', '--delete-rolled-back']).status, 2, 'without a value');

  // `switch --rollback --dry-run` (a pair args.js refuses on its own) is accepted, planned and written
  // by nothing; a path no journal recorded is still refused.
  const before = treeState(w.home);
  const lines = [];
  const code = await main([
    'switch', '--checkout', w.checkout, '--legacy-source', w.legacySource, '--home', w.home,
    '--port', '46531', '--rollback', '--dry-run', '--delete-rolled-back', path.join(w.home, 'nope'), '--json',
  ], { ...deps, log: (line) => lines.push(line) });
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(code, 1, 'an unrecorded folder is refused');
  assert.match(payload.refusals.join('\n'), /not a set-aside folder this HOME's journals record/);
  assert.equal(payload.dryRun, true);
  assert.equal(payload.migrateRollback.plannedKeep.files, 2, 'the plan still names what it would set aside');
  assert.deepEqual(treeState(w.home), before, 'and the run wrote nothing');

  // The re-point's own dry run rides the same lift.
  const repoint = repointWorld(t);
  const repointLines = [];
  const repointCode = await main([
    'repoint-agents', '--home', repoint.home, '--checkout', repoint.checkout, '--legacy-checkout', repoint.legacyCheckout,
    '--rollback', '--dry-run', '--json',
  ], { ...deps, log: (line) => repointLines.push(line) });
  assert.equal(repointCode, 0, repointLines.join('\n'));
  assert.equal(JSON.parse(repointLines[repointLines.length - 1]).dryRun, true);
});

test('11. repoint-agents --rollback --dry-run prints the plan and writes nothing', async (t) => {
  const w = repointWorld(t);
  assert.equal((await AR.runRepointAgents(repointOptions(w, { verb: 'apply' }))).exitCode, 0);
  const before = treeState(w.home);
  const notes = [];
  const planned = await AR.runRepointAgents(repointOptions(w, { verb: 'rollback', dryRun: true, log: (line) => notes.push(line) }));

  assert.equal(planned.exitCode, 0, JSON.stringify(planned.refusals));
  assert.deepEqual(treeState(w.home), before, 'no byte under HOME changed');
  assert.ok(notes.some((line) => line.includes('would remove')), `the plan is printed: ${JSON.stringify(notes)}`);
  assert.ok(notes.some((line) => line.includes('would restore')), 'and names the files it would restore');
});

// The rollback leftovers. The migrator's own rollback leaves its `migrate/` dir (journal,
// files manifest, integration backups) on the target path, so with no pre-existing target to rename back
// the "new home" still existed and the next switch found one. The switch's rollback now moves that
// residue into the SAME set-aside folder and drops the no-respawn sentinel the uninstall wrote there.
test('8: a rollback moves the leftover migrate/ dir aside, drops the sentinel, and frees the preflight', async (t) => {
  const w = switchWorld(t);
  const newHome = path.join(w.home, CURRENT.homeDirName);
  // Who writes `.ctm-no-respawn`: service-unit.js `sentinelPath` (via planServiceUninstall -> applyUninstall,
  // darwin only), honoured by packages/ctm/lib/launchd-recovery.js. Seed one so the rollback's
  // carry-and-drop is exercised even on this linux host.
  write(path.join(newHome, 'logs', '.ctm-no-respawn'), '');
  assert.equal(fs.existsSync(path.join(newHome, 'migrate', 'journal.json')), true, 'the migrator journal is on the target path');

  // A dry run, so this never runs the real migrator against a synthetic world; the seam only guards the
  // migrate step, the preflight this test is about reads the filesystem directly.
  const migrateStub = async () => ({ ok: true, exitCode: 0, refusals: [] });
  const dryRun = () => SW.runSwitch({
    ...switchFakes().deps, migrate: migrateStub,
    home: w.home, checkout: w.checkout, legacySource: w.legacySource, dryRun: true,
  });

  // BEFORE: the switch's preflight sees the leftover new home.
  const before = await dryRun();
  assert.equal(before.target.state, 'populated', 'the leftover new home is seen as an existing target');

  const rolled = await SW.runSwitch({ ...switchFakes().deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));

  assert.equal(fs.existsSync(newHome), false, 'the new home is GONE after the rollback');
  const kept = rolled.migrateRollback.keptNew.to;
  assert.equal(rolled.rollbackResidue.moved, true, 'the residue was moved');
  assert.equal(fs.existsSync(path.join(kept, 'migrate', 'journal.json')), true, 'the migrator journal moved into the set-aside folder (moved, never deleted)');
  assert.equal(fs.existsSync(path.join(kept, 'logs', '.ctm-no-respawn')), false, 'no stale no-respawn sentinel rides along');

  // AFTER: a second switch passes the "new home exists" preflight -- the target is reported absent, and
  // the preflight step (which the old residue made see a populated home) runs without refusing.
  const again = await dryRun();
  assert.equal(again.target.state, 'absent', 'the preflight sees no new home');
  const preflightStep = again.steps.find((step) => step.name === 'preflight');
  assert.ok(preflightStep, 'preflight ran');
  assert.notEqual(preflightStep.failed, true, 'preflight did not refuse');
  assert.equal(again.refusals.some((line) => /already exists|not empty|new home/i.test(line)), false, `no residue refusal: ${again.refusals.join(' | ')}`);
});

// A target that still holds something OTHER than `migrate/` is a RESTORED pre-existing tree (or data this
// function must not touch): finishRollbackKeep leaves it exactly as it is.
test('8b: finishRollbackKeep only moves a lone migrate/ dir, never a restored tree', async (t) => {
  const root = tmpDir(t, 'rollback-residue-');
  const to = path.join(tmpDir(t, 'rollback-aside-'), 'stamp');
  // Two entries: nothing is moved, and the reason names what stayed.
  write(path.join(root, 'migrate', 'journal.json'), '{}\n');
  write(path.join(root, 'keep.json'), '{}\n');
  const nonLone = KEEP.finishRollbackKeep({ targetRoot: root, to });
  assert.equal(nonLone.moved, false);
  assert.match(nonLone.reason, /keep\.json/);
  assert.equal(fs.existsSync(path.join(root, 'migrate', 'journal.json')), true, 'nothing moved');
  // A lone `migrate/` moves and the now-empty dir is dropped.
  fs.rmSync(path.join(root, 'keep.json'));
  const lone = KEEP.finishRollbackKeep({ targetRoot: root, to });
  assert.equal(lone.moved, true);
  assert.equal(fs.existsSync(root), false, 'the now-empty new home is gone');
  assert.equal(fs.existsSync(path.join(to, 'migrate', 'journal.json')), true, 'its contents are under the set-aside dir');
});
