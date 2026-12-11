'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The migrate command: one
// non-interactive run of lib/migrate/index.js -- resolve a legacy home, plan read-only, refuse on
// anything unclassified, apply, verify, write migrated-from.json. Fake HOMEs live in a temp dir and
// the export brand pair is injected through createMaps so the memda -> memda maps are exercised
// without an export run (in tools the real pair is the identity).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate, verifyMigrated } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const BIN = path.join(__dirname, '..', 'bin', 'create-memda.js');
const COLUMN_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));

// brand.js CURRENT as the oss export rewrites it (position-aligned with LEGACY.spellings, so
// LEGACY.spellings[i] maps to CURRENT.spellings[i]): the injected pair of the memda -> memda run.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// export: keep-begin
// The legacy spelling of the one manifest column whose NAME carries the brand. The source fixture
// builds its table with this name, so the legacy -> current column rename is exercised in both trees;
// a bare literal would be renamed to the current brand and the source would already read as
// current-spelled and the rename would prove nothing. Built from LEGACY (the export's rename leaves a
// legacy value alone), so this file spells no brand itself.
const LEGACY_URL_COLUMN = `${LEGACY.spellings[11]}_url`;
// export: keep-end

// A functional tag value that spells the brand (memories.source = 'memda-coding'). Built from
// LEGACY so it reads the same in tools and after the export renames this file's text.
const TAG = `${LEGACY.identityPrefix}coding`;

// True in tools, where brand.js CURRENT equals LEGACY and every map is the identity; false in the oss
// export, where CURRENT is renamed and the same call is the memda -> memda map.
const SAME_BRAND = CURRENT.homeDirName === LEGACY.homeDirName;

// The manifest's brand-spelled URL column (the brand-free `url` column is a different one).
const isBrandUrlColumn = (name) => name.endsWith('_url') && name !== 'url';

// brand.js's own pair, with no injection: the identity in tools, memda -> memda in the oss export.
const realMaps = () => createMaps();

// A machine URL (TEST-NET-1, so no real host appears here). It is the value of core.db.machines.url
// and of the one manifest column whose NAME spells the brand, `memda_url` -> `memda_url`.
const MACHINE_URL = 'http://192.0.2.10:4100/mcp';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SPELL_RE = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
const SPELL_MAP = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_CURRENT.spellings[i]]));

// The manifests as the export leaves them. index.js consumes the committed manifest exactly as read
// (it no consumer maps names itself), so an export-pair test cannot hand it the tools manifest:
// it builds the export-shaped one the way the export does -- by renaming the committed file's TEXT
// through the same spelling map. Real cross-brand coverage lives in tests-integration/migrate-export-e2e.test.js,
// which runs the migrator the export actually produced.
function exportManifests() {
  const rename = (file) => JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, file), 'utf8').replace(SPELL_RE, (m) => SPELL_MAP.get(m)));
  return { columns: rename('column-classes.json'), files: rename('file-classes.json') };
}

const INTEGER_COLUMNS = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);
const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The fresh-schema shape of one manifest table: exactly the manifest's columns, and nothing else, so
// a column the manifest lacks is the only thing that can be unclassified.
function createTable(db, table, columns, { pk = null } = {}) {
  const defs = Object.keys(columns).map((column) => `${qi(column)} ${INTEGER_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}${column === pk ? ' PRIMARY KEY' : ''}`);
  db.exec(`CREATE TABLE ${qi(table)} (${defs.join(', ')})`);
}

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${qi(table)} (${columns.map(qi).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => row[c]));
}

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// A fake legacy install: <base>/alice/.memda (home entries + data/) and <base>/bob as the new HOME.
// `machines` adds core.db's machines table, whose `memda_url` column name spells the brand.
function fixture(t, { extraColumn = null, unclassifiedEntry = false, machines = false } = {}) {
  const base = tmpDir(t, 'migrate-cli-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });

  // core.db: the real worker_sessions shape (packages/ctm/db.js:6190) built from the manifest.
  const corePath = path.join(dataDir, 'core.db');
  fs.mkdirSync(dataDir, { recursive: true });
  // The legacy .env states both default-changed settings explicitly, so a real --apply is a
  // reading, not an assumed default (which the pinned-defaults verify rule refuses). Brand-free names:
  // CTM_TELEMETRY=0 always wins, CTM_FEEDBACK_URL is read as is.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  const core = new DatabaseSync(corePath);
  createTable(core, 'worker_sessions', COLUMN_CLASSES.dbs['core.db'].tables.worker_sessions, { pk: 'ctm_session_id' });
  if (extraColumn) core.exec(`ALTER TABLE worker_sessions ADD COLUMN ${qi(extraColumn)} TEXT`);
  insertRow(core, 'worker_sessions', {
    ctm_session_id: 's1',
    parent_ctm_session_id: '',
    parent_input: 'do the thing',
    agent: 'claude',
    route_alias: 'default',
    model: '',
    report_path: `${sourceRoot}/data/worker-reports/r1.md`,
    created_at: '2026-01-01T00:00:00Z',
    terminal_at: '',
    terminal_status: '',
    failure_json: '',
    consumed_at: '',
    acknowledged_at: '',
    hidden_at: '',
    launch_json: JSON.stringify({
      briefPath: `${sourceRoot}/data/brief.md`,
      originalBriefPath: `${sourceRoot}/data/brief.orig.md`,
      renderedBriefPath: `${sourceRoot}/data/brief.rendered.md`,
      cwd: `${sourceRoot}/work`,
      ownedPaths: [`${sourceRoot}/work/a.js`],
      mcpServerNames: [LEGACY.spellings[11], 'other'],
    }),
    runtime_json: JSON.stringify({ touched_paths: [`${sourceRoot}/work/b.js`], progress: [] }),
    generation: 1,
    hide_at: '',
  });
  if (machines) {
    // Exactly the manifest's columns, so no column can be unclassified, and no `plain` column holds
    // the brand (census refuses those). The manifest names its brand-spelled column on the CURRENT
    // side, so a manifest-built table would already read as current in the export and the column
    // rename would be vacuous; the source column is spelled the LEGACY way instead, while the run is
    // handed the export's CURRENT-keyed manifest, which classes it `semantic` (the value is data).
    const sourceMachines = Object.fromEntries(Object.entries(COLUMN_CLASSES.dbs['core.db'].tables.machines)
      .map(([name, cls]) => [isBrandUrlColumn(name) ? LEGACY_URL_COLUMN : name, cls]));
    createTable(core, 'machines', sourceMachines, { pk: 'instance_id' });
    insertRow(core, 'machines', {
      instance_id: 'box-ab12',
      display_name: 'box',
      url: MACHINE_URL,
      [LEGACY_URL_COLUMN]: MACHINE_URL,
      enabled: 1,
      last_seen_at: '2026-01-01T00:00:00Z',
      health: 'ok',
      health_detail: '',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      urls_json: JSON.stringify([MACHINE_URL]),
    });
  }
  core.close();

  // The brain DB: memories (the file name carries the brand, so the map renames it).
  const brainPath = path.join(dataDir, LEGACY.brainDbFile);
  const brain = new DatabaseSync(brainPath);
  createTable(brain, 'memories', COLUMN_CLASSES.dbs[CURRENT.brainDbFile].tables.memories, { pk: 'id' });
  insertRow(brain, 'memories', {
    id: 'm1',
    source: TAG,
    source_id: 'x',
    source_channel: '',
    memory_type: 'note',
    direction: '',
    participants: '',
    subject: '',
    content: 'a diary entry about the thing',
    content_raw: '',
    metadata: JSON.stringify({ cwd: `${sourceRoot}/work`, note: 'kept' }),
    importance: 1,
    timestamp: '2026-01-01T00:00:00Z',
    ingested_at: '2026-01-01T00:00:01Z',
    consolidated_at: '',
    archived_at: '',
    extraction_status: 'done',
    domain: '',
    topic: '',
    last_accessed: '',
    access_count: 0,
    dedup_group: '',
    trigger_hint: '',
    embed_failed_count: 0,
    occurred_at_ms: 1,
    extraction_attempts: 0,
  });
  brain.close();

  write(path.join(dataDir, LEGACY.brainIdentityFile), `${JSON.stringify({ instanceId: `${LEGACY.identityPrefix}box-ab12`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  write(path.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(dataDir, 'config.json'), `${JSON.stringify({ memdaToken: 'token', dataDir: `${sourceRoot}/data` })}\n`);
  write(path.join(dataDir, 'usage-journals', '2026.jsonl'), '{"t":1}\n');
  // A stale pid file the migrator skips. The pid must never be a live process: runningSourcePids checks
  // it with the real isAlive (these runs inject none), so a plausible pid (4242) made 25 tests refuse
  // "stop the legacy server first" whenever a real process happened to hold it. 2147483646 is above
  // every pid_max (Linux 2^22, macOS 99999), so kill(pid, 0) answers ESRCH.
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  write(path.join(dataDir, 'logs', 'memda.log'), 'skip me\n');
  write(path.join(dataDir, 'agent-bundles', 'a.js'), 'rebuild me\n');
  if (unclassifiedEntry) write(path.join(dataDir, 'weird-thing.bin'), 'nobody classified me\n');

  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  write(path.join(sourceRoot, 'mcp-gateway.json'), `${JSON.stringify({ mcpServers: { [LEGACY.spellings[11]]: { command: 'node', cwd: `${sourceRoot}/bin` } } })}\n`);
  write(path.join(sourceRoot, 'logs', 'ctm.log'), 'skip me too\n');
  write(path.join(sourceRoot, 'notarized-node', 'node'), 'rebuild me too\n');

  return { base, fromHome, toHome, sourceRoot, dataDir, from: sourceRoot, home: toHome };
}

// Every path under root with its sha256 and mode: the proof that the source was not touched.
function treeState(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${path.relative(root, full)}/ ${stat.mode & 0o777}`);
        walk(full);
      } else {
        out.push(`${path.relative(root, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.mode & 0o777}`);
      }
    }
  };
  walk(root);
  return out;
}

const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
const openRo = (file) => new DatabaseSync(file, { readOnly: true });

test('a dry run plans a clean run, writes nothing under --home and names every raw state', async (t) => {
  const f = fixture(t);
  const logs = [];
  const result = await runMigrate({ from: f.from, home: f.home, dryRun: true, log: (line) => logs.push(line) });

  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.source.root, f.sourceRoot);
  assert.equal(result.target.root, path.join(f.toHome, CURRENT.homeDirName));
  assert.deepEqual(result.refusals, []);
  assert.equal(result.census.ok, true);
  assert.equal(result.census.unclassified, 0);
  assert.ok(result.files.entries > 0);
  assert.equal(result.files.unclassified, 0);
  assert.deepEqual(result.dbs.map((d) => [d.file, d.target]).sort(), [['core.db', 'core.db'], [LEGACY.brainDbFile, CURRENT.brainDbFile]]);
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing was created under --home');
  assert.equal(result.partial, false);
  assert.equal(result.verify, undefined, 'a dry run does not verify');
  assert.match(logs.join('\n'), /dry run ok/);
});

test('a full run writes the databases, the files and migrated-from.json, verifies, and leaves the source byte-identical', async (t) => {
  const f = fixture(t);
  const before = treeState(f.sourceRoot);
  const result = await runMigrate({ from: f.from, home: f.home, log: () => {} });

  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.verify.ok, true);
  assert.equal(result.partial, false);
  for (const db of result.dbs) assert.deepEqual(db.verify, { ok: true, mismatches: 0 });
  assert.ok(result.dbs.every((db) => db.migrated.tables === 1 && db.migrated.rows === 1));

  const targetRoot = path.join(f.toHome, CURRENT.homeDirName);
  const targetData = path.join(targetRoot, 'data');
  assert.equal(fs.statSync(targetRoot).mode & 0o777, 0o700, 'the target root is 0700');
  for (const file of ['core.db', CURRENT.brainDbFile, 'vapid.json', 'config.json']) {
    assert.equal(fs.existsSync(path.join(targetData, file)), true, `${file} was written`);
  }
  assert.equal(fs.existsSync(path.join(targetData, 'usage-journals', '2026.jsonl')), true);
  assert.equal(fs.existsSync(path.join(targetData, 'memda.pid')), false, 'skip entries are not copied');
  assert.equal(fs.existsSync(path.join(targetData, 'logs')), false);
  assert.equal(fs.existsSync(path.join(targetRoot, 'live-data', 'state.json')), true);
  assert.equal(fs.existsSync(path.join(targetRoot, 'mcp-gateway.json')), true);
  assert.equal(fs.existsSync(path.join(targetRoot, 'notarized-node')), false, 'rebuild entries are not copied');

  const receiptPath = path.join(targetRoot, 'migrated-from.json');
  assert.equal(fs.statSync(receiptPath).mode & 0o777, 0o600, 'the receipt is 0600');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.schema, 1);
  assert.equal(receipt.from, f.sourceRoot);
  assert.match(receipt.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof receipt.installerVersion, 'string');
  assert.deepEqual(receipt.dbs.map((d) => [d.file, d.target, d.rows]).sort(), [['core.db', 'core.db', 1], [LEGACY.brainDbFile, CURRENT.brainDbFile, 1]]);
  assert.equal(receipt.files.skipped >= 1, true);
  assert.deepEqual([...receipt.files.rebuild].sort(), ['notarized-node']);

  // In tools the brand pair is the identity, so the row survives unchanged; the export renames it.
  const db = openRo(path.join(targetData, CURRENT.brainDbFile));
  assert.equal(db.prepare('SELECT source FROM memories').get().source, SAME_BRAND ? TAG : realMaps().mapValue(TAG));
  db.close();

  assert.deepEqual(treeState(f.sourceRoot), before, 'the source install is untouched');
});

test('the real binary prints one JSON line for --dry-run --json and creates nothing', (t) => {
  const f = fixture(t);
  const run = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--dry-run', '--json'], {
    env: { ...process.env, HOME: f.home },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim().includes('\n'), false, 'exactly one line of JSON');
  const result = JSON.parse(run.stdout);
  assert.equal(result.exitCode, 0);
  assert.equal(result.dryRun, true);
  assert.equal(result.target.root, path.join(f.toHome, CURRENT.homeDirName));
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing was created under --home');
});

test('a --from that is the data dir resolves to its home root', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: path.join(f.sourceRoot, 'data'), home: f.home, dryRun: true, log: () => {} });
  assert.equal(result.exitCode, 0);
  assert.equal(result.source.root, f.sourceRoot);
});

test('an unclassified column refuses: exit 1, the column named, nothing written', async (t) => {
  const f = fixture(t, { extraColumn: 'mystery' });
  const result = await runMigrate({ from: f.from, home: f.home, log: () => {} });

  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.census.ok, false);
  assert.equal(result.census.unclassified, 1);
  assert.equal(result.refusals.some((line) => line.includes('worker_sessions.mystery')), true, result.refusals.join('\n'));
  assert.equal(listDir(path.join(f.toHome, CURRENT.homeDirName)), null, 'nothing was created under --home');
  assert.equal(result.partial, false);
});

test('an unclassified data-dir entry refuses: exit 1, nothing written', async (t) => {
  const f = fixture(t, { unclassifiedEntry: true });
  const result = await runMigrate({ from: f.from, home: f.home, log: () => {} });

  assert.equal(result.exitCode, 1);
  assert.equal(result.files.unclassified, 1);
  assert.equal(result.refusals.some((line) => line.includes('weird-thing.bin')), true, result.refusals.join('\n'));
  assert.equal(listDir(path.join(f.toHome, CURRENT.homeDirName)), null);
});

test('safety problems exit 2 before anything is written', async (t) => {
  const f = fixture(t);
  const clean = [];
  const before = treeState(f.sourceRoot);

  // a non-empty target
  write(path.join(f.toHome, CURRENT.homeDirName, 'already-here.txt'), 'do not touch\n');
  const occupied = await runMigrate({ from: f.from, home: f.home, log: () => {} });
  assert.equal(occupied.exitCode, 2);
  assert.match(occupied.refusals.join('\n'), /not empty/);
  assert.deepEqual(listDir(path.join(f.toHome, CURRENT.homeDirName)), ['already-here.txt']);
  fs.rmSync(path.join(f.toHome, CURRENT.homeDirName), { recursive: true, force: true });

  // a missing --home
  const noHome = await runMigrate({ from: f.from, log: (line) => clean.push(line) });
  assert.equal(noHome.exitCode, 2);
  assert.match(noHome.refusals.join('\n'), /--home is required/);

  // a missing --from
  assert.equal((await runMigrate({ home: f.home })).exitCode, 2);

  // --from is a directory, but not a legacy home
  const wrong = await runMigrate({ from: f.fromHome, home: f.home });
  assert.equal(wrong.exitCode, 2);
  assert.match(wrong.refusals.join('\n'), new RegExp(`"${LEGACY.homeDirName}" install home`));

  // --from is a file
  const notADir = await runMigrate({ from: path.join(f.dataDir, 'vapid.json'), home: f.home });
  assert.equal(notADir.exitCode, 2);
  assert.match(notADir.refusals.join('\n'), /not a directory/);

  // a home that does not exist
  assert.match((await runMigrate({ from: path.join(f.base, 'nobody', 'x'), home: f.home })).refusals.join('\n'), /does not exist/);

  // --home is the source home: in a same-brand tree (tools) the target resolves to the very install
  // being migrated, so it refuses. In the export the target is <fromHome>/<current home>, a sibling,
  // so the same call is a clean run -- and the source install is still untouched either way (below).
  const sameHome = await runMigrate({ from: f.from, home: f.fromHome });
  const sameHomeTarget = path.join(f.fromHome, CURRENT.homeDirName);
  if (sameHomeTarget === f.sourceRoot) {
    assert.equal(sameHome.exitCode, 2);
    assert.match(sameHome.refusals.join('\n'), /source home/);
  } else {
    assert.equal(sameHome.exitCode, 0, JSON.stringify(sameHome.refusals));
    assert.equal(fs.existsSync(path.join(sameHomeTarget, 'migrated-from.json')), true, 'the sibling target was migrated');
  }

  assert.deepEqual(treeState(f.sourceRoot), before, 'the source install is untouched');
  assert.deepEqual(listDir(f.toHome), [], 'nothing was created under --home');
  assert.match(clean.join('\n'), /usage problem/);
});

test('the CLI reports a usage problem with exit 2', async (t) => {
  const f = fixture(t);
  const run = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--json'], {
    env: { ...process.env, HOME: f.home },
    encoding: 'utf8',
  });
  assert.equal(run.status, 2, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.exitCode, 2);
  assert.match(result.refusals.join('\n'), /--home is required/);
  assert.deepEqual(fs.readdirSync(f.home), []);

  // the human summary of a usage problem goes to stderr
  const human = spawnSync(process.execPath, [BIN, 'migrate', '--home', f.home], {
    env: { ...process.env, HOME: f.home },
    encoding: 'utf8',
  });
  assert.equal(human.status, 2);
  assert.equal(human.stdout, '');
  assert.match(human.stderr, /--from is required/);
});

test('an injected export brand pair renames the target root, the brain DB and the tag value', async (t) => {
  const f = fixture(t);
  const brand = { legacy: LEGACY, current: EXPORT_CURRENT };
  const maps = createMaps({ legacy: LEGACY, current: EXPORT_CURRENT });
  // The manifests an export build ships: CURRENT (memda) keys, built the way the export builds them.
  const result = await runMigrate({ from: f.from, home: f.home, brand, manifests: exportManifests(), log: () => {} });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.verify.ok, true);
  assert.equal(result.target.root, path.join(f.toHome, '.memda'));
  const targetData = path.join(f.toHome, '.memda', 'data');
  assert.equal(fs.existsSync(path.join(targetData, 'memda-brain.db')), true);
  assert.equal(fs.existsSync(path.join(targetData, LEGACY.brainDbFile)), false);
  assert.equal(fs.existsSync(path.join(targetData, 'memda-brain-identity.json')), true);
  assert.equal(fs.existsSync(path.join(f.toHome, '.memda', 'mcp-gateway.json')), true);

  const db = openRo(path.join(targetData, 'memda-brain.db'));
  assert.equal(db.prepare('SELECT source FROM memories').get().source, maps.mapValue(TAG));
  assert.equal(db.prepare('SELECT source FROM memories').get().source, 'memda-coding');
  db.close();

  const core = openRo(path.join(targetData, 'core.db'));
  const row = core.prepare('SELECT report_path, launch_json FROM worker_sessions').get();
  assert.equal(row.report_path, path.join(f.toHome, '.memda', 'data', 'worker-reports', 'r1.md'));
  assert.deepEqual(JSON.parse(row.launch_json).mcpServerNames, ['memda', 'other']);
  core.close();

  const identity = JSON.parse(fs.readFileSync(path.join(targetData, 'memda-brain-identity.json'), 'utf8'));
  assert.equal(identity.instanceId, 'memda-box-ab12');
});

test('an export-pair run renames a branded COLUMN name, keeps its value, and verifies every migrated DB', async (t) => {
  const f = fixture(t, { machines: true });
  const brand = { legacy: LEGACY, current: EXPORT_CURRENT };
  const result = await runMigrate({ from: f.from, home: f.home, brand, manifests: exportManifests(), log: () => {} });
  const targetData = path.join(f.toHome, '.memda', 'data');

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.refusals, []);
  // The verify covered EVERY migrated DB, by name -- a DB that was migrated but not verified is a
  // refusal, so the two lists must agree.
  assert.deepEqual(result.verify, { ok: true, mismatches: 0, dbs: ['core.db', 'memda-brain.db'] });
  assert.deepEqual(result.verify.dbs, result.dbs.map((db) => db.target));

  // The column NAME carries the brand: the migrated core.db has memda_url, the value is unchanged.
  const core = openRo(path.join(targetData, 'core.db'));
  const columns = core.prepare("SELECT name FROM pragma_table_info('machines')").all().map((c) => c.name);
  assert.equal(columns.includes('memda_url'), true, columns.join(','));
  assert.equal(columns.includes(LEGACY_URL_COLUMN), false, columns.join(','));
  assert.equal(core.prepare('SELECT memda_url FROM machines').get().memda_url, MACHINE_URL);
  core.close();

  const brain = openRo(path.join(targetData, 'memda-brain.db'));
  assert.equal(brain.prepare('SELECT source FROM memories').get().source, 'memda-coding');
  brain.close();

  // A skipped DB cannot pass silently: corrupt one migrated cell, then re-run the verify step through
  // the exported helper and require it to be reported (by table and column, never by value).
  const corrupt = new DatabaseSync(path.join(targetData, 'memda-brain.db'));
  corrupt.exec("UPDATE memories SET content = 'edited after the run'");
  corrupt.close();
  const again = verifyMigrated({
    items: result.dbs.map((db) => ({ file: db.file, target: db.target })),
    fromDataDir: f.dataDir,
    toDataDir: targetData,
    brand,
    fromHome: f.fromHome,
    toHome: f.toHome,
    classes: exportManifests().columns,
  });
  assert.equal(again.ok, false);
  assert.deepEqual(again.dbs.map((db) => db.target), ['core.db', 'memda-brain.db']);
  assert.equal(again.dbs[0].result.ok, true, 'the untouched DB still verifies');
  assert.equal(again.dbs[1].result.mismatches.length, 1);
  assert.deepEqual({ ...again.dbs[1].result.mismatches[0] }, { table: 'memories', pk: 'm1', column: 'content', kind: 'value' });

  // A migrated DB the verifier cannot open fails the step, naming the DB, instead of being dropped
  // from it; runMigrate turns that into the same exit-1 refusal (`verify failed: <db>: ...`).
  fs.rmSync(path.join(targetData, 'memda-brain.db'));
  assert.throws(() => verifyMigrated({
    items: [{ file: LEGACY.brainDbFile, target: 'memda-brain.db' }],
    fromDataDir: f.dataDir,
    toDataDir: targetData,
    brand,
    fromHome: f.fromHome,
    toHome: f.toHome,
    classes: exportManifests().columns,
  }), /^Error: memda-brain\.db: /);
});

// ---------------------------------------------------------------------------------------------
// An unreadable SOURCE database is a NAMED refusal -- exit 1 with
// the file's path -- so a caller can tell an operator problem from a bug; exit 3 stays for real crashes
// (the next test).
// ---------------------------------------------------------------------------------------------

// The fault: `core.db` is not a SQLite database (a truncated or clobbered file). Opening it fails
// inside the read-only plan, before anything is written.
function corruptCoreDb(f) {
  fs.writeFileSync(path.join(f.dataDir, 'core.db'), 'this is not a sqlite database\n');
}

test('an unreadable source database is exit 1, with the file named, no error block and no stack', async (t) => {
  const f = fixture(t);
  const bad = path.join(f.dataDir, 'core.db');
  corruptCoreDb(f);
  const result = await runMigrate({ from: f.from, home: f.home, log: () => {} });

  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.error, undefined, 'a refusal is not an internal error');
  assert.match(result.refusals.join('; '), /not a database/);
  assert.ok(result.refusals.join('; ').includes(bad), 'the file is named');
  assert.equal(result.partial, false, 'the plan refused before anything was written');
  assert.equal(result.verify, undefined);
  assert.equal(listDir(path.join(f.toHome, CURRENT.homeDirName)), null, 'nothing was written');
  assert.equal(result.dryRun, false);

  // The result is the --json payload: no stack, no source text, no frame.
  const json = JSON.stringify(result);
  assert.equal(json.includes('stack'), false, json);
  assert.equal(json.includes('.js:'), false, json);
  assert.equal(json.includes('migrateInto'), false, json);
  assert.match(formatMigrate(result), /refused \(exit 1\)/);
});

test('the CLI exits 1 on an unreadable source with one JSON line and no stack anywhere', (t) => {
  const f = fixture(t);
  const bad = path.join(f.dataDir, 'core.db');
  corruptCoreDb(f);
  const env = { ...process.env, HOME: f.home };

  const json = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--json'], { env, encoding: 'utf8' });
  assert.equal(json.status, 1, json.stderr);
  assert.equal(json.stdout.trim().includes('\n'), false, 'exactly one line of JSON');
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.error, undefined, 'a refusal is not an internal error');
  assert.ok(parsed.refusals.join('; ').includes(bad), 'the file is named');
  assert.equal(parsed.partial, false);
  assert.equal(json.stdout.includes('.js:'), false, 'no stack in the JSON line');
  assert.equal(json.stderr.includes('    at '), false, 'no stack on stderr');
  assert.deepEqual(fs.readdirSync(f.home), [], 'nothing was created under --home');

  const debug = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--json'], { env: { ...env, CREATE_MEMDA_DEBUG: '1' }, encoding: 'utf8' });
  assert.equal(debug.status, 1);
  assert.equal(JSON.parse(debug.stdout).exitCode, 1);
  assert.equal(debug.stdout.trim().includes('\n'), false, 'the --json line stays one line');

  const human = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home], { env, encoding: 'utf8' });
  assert.equal(human.status, 1);
  assert.match(human.stdout, /refused \(exit 1\)/);
});

test('a crash after the writes start is exit 3 with partial: true, keeping what was written', async (t) => {
  const f = fixture(t);
  const unreadable = path.join(f.dataDir, 'usage-journals', '2026.jsonl');
  // The file turns unreadable only AFTER the plan stage (which now refuses an unreadable source path
  // before any write): at the verify-dbs boundary, so the file copy throws mid-apply, after the DBs.
  const crash = (name) => { if (name === 'verify-dbs') fs.chmodSync(unreadable, 0o000); };
  try {
    const result = await runMigrate({ from: f.from, home: f.home, crash, log: () => {} });

    assert.equal(result.exitCode, 3);
    assert.equal(result.error.name, 'Error');
    assert.equal(result.partial, true);
    assert.deepEqual(result.dbs.map((db) => [db.file, db.migrated.tables, db.migrated.rows]), [['core.db', 1, 1], [LEGACY.brainDbFile, 1, 1]]);
    assert.equal(fs.existsSync(path.join(f.toHome, CURRENT.homeDirName, 'data', 'core.db')), true, 'the DBs were already migrated');
    assert.equal(result.files.applied, undefined, 'the DBs are done; the file copy is what threw');
    // CHANGE (diagnosability): an internal error now RECORDS its stack in the result, so a run is
    // diagnosable from its own --json line even when it is a --sync pass whose inner apply result is the
    // only carrier. The stack names source FRAMES; no cell value is added to it (see the test below).
    assert.equal(typeof result.error.stack, 'string', 'an internal error records its stack');
    assert.match(result.error.stack, /\.js:/, 'the recorded stack carries source frames');
  } finally {
    fs.chmodSync(unreadable, 0o644);
  }
});

// The published-alone rule lives in migrate-cli-published-alone.test.js.

test('an internal error records the error\'s own stack in the result (diagnosable from the run alone)', async (t) => {
  const f = fixture(t);
  const boom = new Error('synthetic internal failure');
  // The crash seam is the migrator's own step boundary; throwing there reaches runMigrate's catch, the
  // same path a real bug takes to exit 3.
  const result = await runMigrate({ from: f.from, home: f.home, log: () => {}, crash: (name) => { if (name === 'verify-dbs') throw boom; } });

  assert.equal(result.exitCode, 3);
  assert.equal(result.ok, false);
  assert.equal(result.error.name, 'Error');
  assert.equal(result.error.message, 'synthetic internal failure');
  // VERBATIM: the migrator records the thrown error's own stack and adds nothing to it (so a stack can
  // never smuggle a cell value the error did not already carry in its message).
  assert.equal(result.error.stack, boom.stack, 'the thrown error\'s own stack is recorded unchanged');
  assert.match(result.error.stack, /migrate-cli\.test\.js:/, 'the stack carries the frame that threw');
  assert.ok(result.refusals.some((line) => line.includes('internal error: Error: synthetic internal failure')), result.refusals.join('; '));
});

test('formatMigrate names counts only', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: f.from, home: f.home, dryRun: true, log: () => {} });
  const text = formatMigrate(result);
  assert.match(text, /dry run ok -- 2 database\(s\), 0 file\(s\)/);
  assert.match(text, new RegExp(f.sourceRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

// ---------------------------------------------------------------------------------------------
// `--path-alias <old>=<new>`.
//
// A rehearsal runs on a COPY of a real home whose cells still hold absolute paths under the ORIGINAL
// home: the alias is what makes those cells reach the copy's own brand home map (the chain the maps
// and verify tests pin in isolation, here end to end through the real CLI and the real migrator).
// ---------------------------------------------------------------------------------------------

// The rehearsal pair: the copy of `sourceRoot` lives under the fixture's own temp base, and the alias
// is exactly `<original home>/.memda=<copy home>/.memda`.
function rehearsal(t) {
  const f = fixture(t);
  const copyHome = path.join(f.base, 'copy');
  const copyRoot = path.join(copyHome, LEGACY.homeDirName);
  fs.cpSync(f.sourceRoot, copyRoot, { recursive: true });
  return { ...f, copyHome, copyRoot, alias: `${f.sourceRoot}=${copyRoot}` };
}

test('--path-alias chains a copied home\'s original paths into the brand map, end to end', async (t) => {
  const f = rehearsal(t);
  const brand = { legacy: LEGACY, current: EXPORT_CURRENT };
  const before = treeState(f.copyRoot);

  // The counterfactual, on the same copy: with no alias the plan rewrites no path cell at all, so the
  // migrated copy would keep absolute paths into the ORIGINAL home (this is the bug the flag fixes).
  const plain = await runMigrate({ from: f.copyRoot, home: f.home, dryRun: true, brand, manifests: exportManifests(), log: () => {} });
  assert.equal(plain.exitCode, 0, JSON.stringify(plain.refusals));
  assert.deepEqual(plain.pathAliases, []);
  assert.deepEqual(plain.dbs.map((db) => db.plan.aliasRewrites), [0, 0]);

  const result = await runMigrate({
    from: f.copyRoot,
    home: f.home,
    brand,
    manifests: exportManifests(),
    pathAliases: [f.alias],
    log: () => {},
  });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.verify.ok, true);
  assert.deepEqual(result.pathAliases, [{ from: f.sourceRoot, to: f.copyRoot }]);
  const targetRoot = path.join(f.toHome, '.memda');
  assert.equal(result.target.root, targetRoot);

  // Every path cell (and json path leaf) that named the ORIGINAL home now names the new home.
  const core = openRo(path.join(targetRoot, 'data', 'core.db'));
  const row = core.prepare('SELECT report_path, launch_json, runtime_json FROM worker_sessions').get();
  assert.equal(row.report_path, path.join(targetRoot, 'data', 'worker-reports', 'r1.md'));
  assert.equal(JSON.parse(row.launch_json).cwd, path.join(targetRoot, 'work'));
  assert.equal(JSON.parse(row.launch_json).ownedPaths[0], path.join(targetRoot, 'work', 'a.js'));
  assert.equal(JSON.parse(row.runtime_json).touched_paths[0], path.join(targetRoot, 'work', 'b.js'));
  core.close();
  const brain = openRo(path.join(targetRoot, 'data', 'memda-brain.db'));
  assert.equal(JSON.parse(brain.prepare('SELECT metadata FROM memories').get().metadata).cwd, path.join(targetRoot, 'work'));
  brain.close();
  // The transformed files carry the chained path too (the alias rides the same mapPath).
  const gateway = JSON.parse(fs.readFileSync(path.join(targetRoot, 'mcp-gateway.json'), 'utf8'));
  // The bin directory name comes from the brand table, the way packages/installer/lib/service-unit.js spells
  // `<home>/<homeDirName>/<binDirName>` -- and the way layout-literal-lint's own remedy asks a test
  // fixture to spell a layout name.
  assert.equal(gateway.mcpServers.memda.cwd, path.join(targetRoot, CURRENT.binDirName));

  // The --json result names the aliases and the per-db alias rewrite counts, next to plan.changes.
  const corePlan = result.dbs.find((db) => db.file === 'core.db');
  assert.ok(corePlan.plan.aliasRewrites >= 4, `core.db alias rewrites: ${corePlan.plan.aliasRewrites}`);
  assert.ok(Object.keys(corePlan.plan.changes).length >= 1, JSON.stringify(corePlan.plan));

  // The alias rewrites VALUES; the copy the run read is byte-identical afterwards.
  assert.deepEqual(treeState(f.copyRoot), before, 'the source copy is untouched');
});

test('the --json payload carries pathAliases, and a dry run still writes nothing', (t) => {
  const f = rehearsal(t);
  const run = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.copyRoot, '--home', f.home, '--path-alias', f.alias, '--dry-run', '--json'], {
    env: { ...process.env, HOME: f.home },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.pathAliases, [{ from: f.sourceRoot, to: f.copyRoot }]);
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing was created under --home');
});

test('the CLI rejects a malformed --path-alias with exit 2 and a usage message', (t) => {
  const f = fixture(t);
  const env = { ...process.env, HOME: f.home };
  const bad = ['nope', '=/x', `${f.sourceRoot}=`, 'relative=/x', `${f.sourceRoot}=relative`, '~/.memda=/x'];
  for (const value of bad) {
    const run = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--path-alias', value, '--json'], { env, encoding: 'utf8' });
    assert.equal(run.status, 2, `${value}: ${run.stderr}`);
    assert.equal(run.stdout, '', `${value} writes nothing on stdout`);
    assert.match(run.stderr, /--path-alias/, value);
  }
  assert.deepEqual(fs.readdirSync(f.home), [], 'nothing was created under --home');
});

test('a malformed alias handed straight to runMigrate is the same exit-2 usage problem', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: f.from, home: f.home, pathAliases: ['nope'], log: () => {} });
  assert.equal(result.exitCode, 2);
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /--path-alias/);
  assert.equal(listDir(path.join(f.toHome, CURRENT.homeDirName)), null, 'nothing was created under --home');
});

// ---------------------------------------------------------------------------------------------
// The verbs (--apply/--status/--rollback/--finalize), the journal, the lock, resume,
// rollback and finalize.
//
// The end-to-end runs -- the crash/resume pair, the lock, rollback, finalize, --status and --port --
// live in the integration tier (tests-integration/migrate-cli-crash-resume.test.js): each one runs two
// or more full migrator applies, which no longer fits this file's 60 s unit budget. What stays here is
// the read-only plan and the seam fakes it needs.
// ---------------------------------------------------------------------------------------------

// The legacy service label the integrations worker adds to brand.js. Built out of LEGACY.spellings so this file
// carries no brand literal (the export renames the text of everything outside the keep blocks).
const LEGACY_LABEL = ['com', LEGACY.spellings[11], 'server'].join('.');
const SERVICE_BRAND = Object.freeze({
  legacy: Object.freeze({ ...LEGACY, serviceLabel: LEGACY_LABEL, serviceUnit: `${LEGACY_LABEL}.service` }),
  current: CURRENT,
});

const targetRootOf = (f) => path.join(f.toHome, CURRENT.homeDirName);

test('a plan (--dry-run) leaves the source and the target byte-identical, with no journal', async (t) => {
  const f = fixture(t);
  const sourceBefore = treeState(f.sourceRoot);
  const homeBefore = treeState(f.toHome);
  const result = await runMigrate({ from: f.from, home: f.home, dryRun: true, brand: SERVICE_BRAND, log: () => {} });

  assert.equal(result.exitCode, 0);
  assert.equal(result.verb, 'dry-run');
  assert.deepEqual(result.steps.map((step) => step.name), ['preflight', 'census']);
  assert.deepEqual(treeState(f.sourceRoot), sourceBefore, 'the source is untouched');
  assert.deepEqual(treeState(f.toHome), homeBefore, 'nothing under --home, not even migrate/');
  assert.equal(fs.existsSync(Journal.migrateDir(targetRootOf(f))), false);
});

// ── the identity report at the CLI ───────────────────────────────────────────────

// A client config with a legacy-home reference under a key the migrator does NOT own. `--dry-run`
// reports it in the payload and in the summary; a real `--apply` refuses on it, before the
// first write.
function seedUnadoptedKey(f) {
  const file = path.join(f.toHome, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({
    statusLine: { type: 'command', command: `node ${path.join(f.home, LEGACY.homeDirName, 'bin', 'statusline.js')}` },
  }, null, 2)}\n`);
  return file;
}

test('--dry-run --json carries the identity report, and prints the unadopted item', (t) => {
  const f = fixture(t);
  const file = seedUnadoptedKey(f);
  const env = { ...process.env, HOME: f.home };

  const run = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--dry-run', '--json'], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const payload = JSON.parse(run.stdout);
  assert.deepEqual(payload.identity.unadopted, [{ item: '/statusLine/command', path: file, action: 'unadopted' }]);
  assert.equal(payload.identity.planned.length, 0, 'this fixture HOME has no client binding to adopt');

  const text = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /identity: 0 planned, 1 unadopted/);
  assert.match(text.stdout, /! unadopted: \/statusLine\/command \(/);
  assert.equal(text.stdout.includes('statusline.js'), false, 'the summary names the key, never the value');
});

test('a real --apply refuses an unadopted item, and --sandbox does not', (t) => {
  const f = fixture(t);
  seedUnadoptedKey(f);
  const env = { ...process.env, HOME: f.home };
  const targetRoot = targetRootOf(f);

  const refused = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--apply'], { env, encoding: 'utf8' });
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  assert.match(refused.stdout, /identity unadopted: \/statusLine\/command \(.*settings\.json\) names the legacy home and has no planned action/);
  assert.equal(fs.existsSync(path.join(targetRoot, 'migrate')), false, 'the refusal is at the plan stage');

  const sandboxed = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--apply', '--sandbox', '--json'], { env, encoding: 'utf8' });
  assert.notEqual(sandboxed.status, 1, sandboxed.stderr || sandboxed.stdout);
  assert.deepEqual(JSON.parse(sandboxed.stdout).identity.unadopted.length, 1);
});

test('the migrate verbs are CLI flags: at most one, migrate-only, never with --dry-run', () => {
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  // One spawn per command: the status and the stderr read the same run, so a re-run only re-pays the
  // process start.
  const twoVerbs = run('migrate', '--apply', '--status');
  assert.equal(twoVerbs.status, 2);
  assert.match(twoVerbs.stderr, /at most one of/);
  const dryApply = run('migrate', '--dry-run', '--apply');
  assert.equal(dryApply.status, 2);
  assert.match(dryApply.stderr, /--dry-run plans and stops/);
  assert.equal(run('start', '--apply').status, 2);
  assert.equal(run('start', '--sandbox').status, 2);
  assert.equal(run('migrate', '--status', '--home', '/tmp/nothing-here').status, 1, 'a status on an unknown target refuses');
});
