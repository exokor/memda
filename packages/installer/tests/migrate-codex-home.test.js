'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// THE CODEX HOME a dev/oss install keeps inside its data dir (`CODEX_HOME=<data dir>/codex`), and the
// classification rule for it: carry the history (sessions/, archived_sessions/, state_5.sqlite, memories/,
// memories_v2/, history.jsonl) and the user-authored
// skills, NEVER the two credential files, skip the caches and logs.
//
// What this file pins, per rule:
//   * the carry kinds are planned (`file-classes.json` nested entries) and land BYTE-IDENTICAL at the
//     target, in BOTH data-dir layouts (flat `<home>/data/codex` and split `<home>/live-data/codex`,
//     layout-source.js) and BOTH brand pairs (the source tree's identity pair and the export's) — the
//     first two parametrised tests;
//   * `auth.json` and `config.toml` are NEVER planned and NEVER copied, by a hard rule that NAMES them
//     (packages/installer/lib/migrate/codex-home.js SECRET_FILE_NAMES), and a broader `copy` on the whole codex
//     directory — or on `live-data`, which the manifest classes `copy` already — cannot override it;
//   * the skipped kinds (version.json, log/**, tmp/, shell_snapshots/, .codex-global-state) are absent
//     at the target, and are not planned entries either;
//   * the thread index is carried UNCHANGED and its old-home path cells are COUNTED (never rewritten,
//     never printed): n cells under the old home and m elsewhere report n, on the run summary line;
//   * skills: a directory carrying CTM's own `.ctm-managed` marker is CTM's (re-provisioned by the
//     install, skipped); everything else is the owner's and is carried — a directory CTM never
//     installed is never dropped silently;
//   * the CARRIED-PATH guard resolves a stored rollout path to the migrated copy (checked), where
//     before this change the same cell was counted `skipped_in_plan by_dir: codex=1`.
//
// Every fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there before
// the first write; every id is invented. No real data home (~/.memda, ~/.codex, ~/.local/state/ctm-*),
// no service, no port, no network, no env var set at module top level.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { planFiles, applyFiles, accountFiles } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { createManifestWriter, readManifest, readManifest: readTargetManifest, runVerifyFilesStep } = require('../lib/migrate/files-manifest');
const { formatCodexHome } = require('../lib/migrate/codex-home');
const { checkCarriedPaths } = require('../lib/migrate/carried-paths');
const {
  planCodexHome, countStateDbPathCells, isCodexSecretPath,
  SECRET_FILE_NAMES, SKIPPED_ENTRY_NAMES, CARRIED_DIR_NAMES, CARRIED_FILE_NAMES, STATE_DB_NAME, MANAGED_SKILL_MARKER,
} = require('../lib/migrate/codex-home');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));

// The NON-identity brand pair (the export's), built the way tests/migrate-env-adoption.test.js builds it.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRAND_PAIRS = [
  { name: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { name: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

// The two data-dir layouts: the flat install and the split one whose service env points the data
// dir at `<home>/live-data`.
const LAYOUTS = ['data', 'live-data'];

// The manifest as the export renames it (the export rewrites the file's own text): the
// codex keys carry no brand token, so the rename is the identity for them -- this helper keeps the test
// true in both trees rather than assuming it.
function renamedFiles(m) {
  const rename = (names) => Object.fromEntries(Object.entries(names || {}).map(([name, action]) => [m.mapName(name), action]));
  const nested = Object.fromEntries(Object.entries(FILE_CLASSES.nested || {}).map(([rel, action]) => [
    rel.split('/').map((segment) => m.mapName(segment)).join('/'), action,
  ]));
  return {
    schema: FILE_CLASSES.schema,
    home: rename(FILE_CLASSES.home),
    data: rename(FILE_CLASSES.data),
    nested,
    patterns: (FILE_CLASSES.patterns || []).map((pattern) => ({ ...pattern, match: m.mapName(pattern.match) })),
  };
}

function mkTmp(t, prefix) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  return base;
}

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
};

// The invented ids and names this fixture writes: an owner-authored skill CTM never shipped, a managed
// one (a marker CTM wrote), and two rollout ids.
const OWNER_SKILL = 'example-owner-skill';
const MANAGED_SKILL = 'example-managed-skill';
// A log sitting at the top level of the codex home (the `*.log` family kept skipped).
const TOP_LEVEL_LOG = 'example-cli.log';
const ROLLOUT_ID = 'rollout-2026-01-02T00-00-00-example0001';
const ARCHIVED_ID = 'rollout-2026-01-01T00-00-00-example0002';
// A path that is deliberately NOT under the fixture's own home (the count must ignore it).
const FOREIGN_ROLLOUT = '/example/other-home/sessions/rollout-example0003.jsonl';

const rolloutLine = (id) => `${JSON.stringify({ type: 'session_meta', id, cwd: '/example/project' })}\n`;

// The `<data dir>/codex` contents: every carry kind, both secrets, every skip kind,
// one owner-authored skill and one CTM-managed one.
function buildCodexHome(codexDir) {
  const root = path.resolve(codexDir);
  write(path.join(root, 'sessions', '2026', '01', '02', `${ROLLOUT_ID}.jsonl`), rolloutLine(ROLLOUT_ID));
  write(path.join(root, 'sessions', 'flat-example.jsonl'), rolloutLine('flat-example'));
  write(path.join(root, 'archived_sessions', `${ARCHIVED_ID}.jsonl`), rolloutLine(ARCHIVED_ID));
  write(path.join(root, 'memories', 'example.json'), '{"memory":"example"}\n');
  write(path.join(root, 'memories_v2', 'example.json'), '{"memory":"example-v2"}\n');
  write(path.join(root, 'history.jsonl'), '{"prompt":"example prompt"}\n');
  // The thread index, with the two rows the apply test reads back. `cwd` deliberately does NOT sit under
  // the source home, so the count test below counts only the cells it means to count.
  writeStateDb({
    file: path.join(root, STATE_DB_NAME),
    home: path.dirname(root),
    underHome: ['example0001', 'example0002'],
    foreign: [],
    cwd: '/example/project',
  });
  // The two secrets: an OBVIOUS placeholder, never real key material (this fixture is synthetic).
  write(path.join(root, SECRET_FILE_NAMES[0]), '{"placeholder":true}\n', 0o600);
  write(path.join(root, SECRET_FILE_NAMES[1]), '# placeholder config\n', 0o600);
  // CTM's own managed copy carries its marker; the owner's does not.
  write(path.join(root, 'skills', OWNER_SKILL, 'SKILL.md'), '# example owner skill\n');
  write(path.join(root, 'skills', MANAGED_SKILL, MANAGED_SKILL_MARKER), '{"schema":2,"name":"example-managed-skill"}\n');
  write(path.join(root, 'skills', MANAGED_SKILL, 'SKILL.md'), '# example managed skill\n');
  // The skipped kinds.
  write(path.join(root, 'version.json'), '{"latest":"1.2.3"}\n');
  write(path.join(root, 'log', 'codex.log'), 'example log line\n');
  // A log OUTSIDE `log/`: the `*.log` family is skipped wherever it sits (the manifest's nested glob).
  write(path.join(root, TOP_LEVEL_LOG), 'example top-level log line\n');
  write(path.join(root, 'tmp', 'scratch'), 'example scratch\n');
  write(path.join(root, 'shell_snapshots', 'snap'), 'example snapshot\n');
  write(path.join(root, '.codex-global-state'), 'example global state\n');
  return root;
}

// The thread index: `threads(id, rollout_path, cwd, ...)` exactly as the sandbox seeds it.
// `underHome` rows name rollout paths under `home`; `foreign` rows
// name paths elsewhere -- the count must report only the first group.
function writeStateDb({ file, home, underHome, foreign, cwd = '/example/project', fresh = false }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fresh) fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER, title TEXT, archived INTEGER DEFAULT 0)');
    const put = db.prepare('INSERT OR REPLACE INTO threads (id, rollout_path, cwd, created_at, updated_at, title) VALUES (?, ?, ?, ?, ?, ?)');
    underHome.forEach((id, index) => put.run(`example-${index}`, path.join(home, 'data', 'codex', 'sessions', `${id}.jsonl`), cwd, 1, 2, id));
    foreign.forEach((value, index) => put.run(`foreign-${index}`, value, cwd, 1, 2, 'foreign'));
  } finally {
    db.close();
  }
  return file;
}

// One synthetic legacy install. `area` picks the data-dir layout; `withCodex: false` gives the plain
// home the negative-control test needs.
function fixture(t, { area = 'data', withCodex = true, patchClasses = null, brand = { legacy: LEGACY, current: CURRENT } } = {}) {
  const base = mkTmp(t, 'migrate-codex-home-');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, area);
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const maps = createMaps({ legacy: brand.legacy, current: brand.current, fromHome, toHome });
  const codexDir = withCodex ? buildCodexHome(path.join(dataDir, 'codex')) : path.join(dataDir, 'codex');
  const classes = renamedFiles(maps);
  if (patchClasses) patchClasses(classes);
  return { base, fromHome, toHome, sourceRoot, dataDir, codexDir, maps, brand, classes, targetRoot: path.join(toHome, brand.current.homeDirName) };
}

const entryNames = (plan) => plan.entries.map((entry) => path.relative(plan.srcRoot, entry.src).split(path.sep).join('/'));
// The entries that would CARRY a credential file (a `skip` entry merely names it, and keeps a stored
// cell naming it counted rather than refused).
const CARRYING = new Set(['copy', 'rename', 'archive', 'transform', 'db']);
const kindOf = (entry) => (typeof entry.action === 'string' ? entry.action : Object.keys(entry.action)[0]);
const carryingSecretEntries = (plan) => plan.entries.filter((entry) => isCodexSecretPath(entry.src) && CARRYING.has(kindOf(entry)));
const target = (f, ...segments) => path.join(f.targetRoot, ...segments);
const readManifestEntries = (root) => readManifest(root).entries;

// ── (1) the plan: the carry kinds, the skip kinds and the secrets, in both layouts and both brands ──

for (const { name: pairName, brand } of BRAND_PAIRS) {
  for (const area of LAYOUTS) {
    test(`the plan carries the owner's codex history and never the credential files (${pairName} brand, ${area} layout)`, (t) => {
      const f = fixture(t, { area, brand });
      // The manifest declares the kinds this test asserts on (never a literal borrowed from the code).
      for (const dir of CARRIED_DIR_NAMES) {
        assert.equal(FILE_CLASSES.nested[`data/codex/${dir}`], 'copy', `data/codex/${dir} must be a nested copy entry`);
        assert.equal(FILE_CLASSES.nested[`live-data/codex/${dir}`], 'copy', `live-data/codex/${dir} must be a nested copy entry`);
      }
      for (const file of CARRIED_FILE_NAMES) {
        assert.equal(FILE_CLASSES.nested[`data/codex/${file}`], 'copy', `data/codex/${file} must be a nested copy entry`);
      }
      // The directory ITSELF stays skip, and is planned CHILD BY CHILD -- never as one entry (a skip
      // entry over the directory would make the guard count a carried rollout path as skipped).
      assert.equal(FILE_CLASSES.data.codex, 'skip', 'the codex directory itself must stay skip');

      const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: f.classes, maps: f.maps });
      assert.equal(plan.ok, true, `the plan must classify every codex entry: ${JSON.stringify(plan.unclassified)}`);
      assert.deepEqual(plan.unclassified, []);

      const planned = entryNames(plan);
      assert.equal(planned.includes(area === 'data' ? 'data/codex' : 'live-data/codex'), false, 'the codex directory is never planned as one entry');
      for (const dir of CARRIED_DIR_NAMES) {
        assert.ok(planned.includes(`${area}/codex/${dir}`), `${area}/codex/${dir} must be planned: ${planned.join(', ')}`);
      }
      for (const file of CARRIED_FILE_NAMES) {
        assert.ok(planned.includes(`${area}/codex/${file}`), `${area}/codex/${file} must be planned: ${planned.join(', ')}`);
      }
      // The two credential files are named as skips (so a stored cell naming one is counted, never
      // refused) and NEVER carried. The rule is a path predicate, so it holds whatever a class table says.
      for (const secret of SECRET_FILE_NAMES) {
        assert.equal(isCodexSecretPath(path.join(f.codexDir, secret)), true, `${secret} must be named by the rule`);
        assert.equal(planned.includes(`${area}/codex/${secret}`), true, `${secret} must be planned as a skip`);
        assert.equal(plan.entries.find((entry) => path.basename(entry.src) === secret).action, 'skip', `${secret} must be a skip entry`);
      }
      assert.deepEqual(carryingSecretEntries(plan), [], 'no plan entry may CARRY a codex credential file');
      // The skipped kinds are planned as skips (the manifest names them) and excluded from every walk.
      for (const skipped of [...SKIPPED_ENTRY_NAMES, TOP_LEVEL_LOG]) {
        const entry = plan.entries.find((item) => item.src === path.join(f.codexDir, skipped));
        assert.ok(entry, `${skipped} must be planned as its own entry`);
        assert.equal(entry.action, 'skip', `${skipped} must be planned as a skip`);
        assert.equal(plan.excludes.has(path.resolve(path.join(f.codexDir, skipped))), true, `${skipped} must be excluded from any walk`);
      }
      // DEFAULT-DENY: a file the manifest does not name at all is skipped by code, never carried.
      const tomorrow = write(path.join(f.codexDir, 'a-file-codex-added-tomorrow.json'), '{}\n');
      const laterPlan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: f.classes, maps: f.maps });
      const laterEntry = laterPlan.entries.find((item) => item.src === tomorrow);
      assert.ok(laterEntry, 'an unnamed direct child is planned by default-deny, not dropped');
      assert.equal(laterEntry.action, 'skip');
      assert.equal(laterPlan.excludes.has(path.resolve(tomorrow)), true);
      // A plan that carries nothing under codex is exactly what a production install gets (`~/.codex`
      // is outside the install home): the same manifest, no codex directory at all.
      const none = fixture(t, { area, brand, withCodex: false });
      const emptyPlan = planFiles({ fromHome: none.fromHome, toHome: none.toHome, classes: none.classes, maps: none.maps });
      assert.equal(emptyPlan.ok, true);
      assert.equal(entryNames(emptyPlan).some((rel) => rel.includes('codex')), false, 'a home with no codex directory plans nothing for it');
    });
  }
}

// ── (2) the apply: every carry kind lands byte-identical, the secrets and the skips do not ──────────

test('the file step carries the history byte-identical and leaves the credential files behind', (t) => {
  const f = fixture(t, { area: 'data' });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: f.classes, maps: f.maps });
  const manifest = createManifestWriter({ targetRoot: f.targetRoot });
  const applied = applyFiles(plan, { maps: f.maps, manifest });
  manifest.flush({ force: true });
  assert.equal(applied.copied > 0, true);
  // Nothing under the codex home is an unaccounted drop: every child is either carried or a skip entry.
  const accounting = accountFiles(plan, applied);
  assert.equal(accounting.unaccounted, 0, `unaccounted: ${accounting.unaccountedNames.join(', ')}`);

  // (a) the carried kinds, byte for byte, with their modes.
  const carriedRelative = [
    `data/codex/sessions/2026/01/02/${ROLLOUT_ID}.jsonl`,
    'data/codex/sessions/flat-example.jsonl',
    `data/codex/archived_sessions/${ARCHIVED_ID}.jsonl`,
    'data/codex/memories/example.json',
    'data/codex/memories_v2/example.json',
    'data/codex/history.jsonl',
  ];
  for (const rel of carriedRelative) {
    const src = path.join(f.sourceRoot, ...rel.split('/'));
    const dst = target(f, ...rel.split('/'));
    assert.equal(fs.readFileSync(dst).equals(fs.readFileSync(src)), true, `${rel} must be byte-identical`);
    assert.equal(fs.lstatSync(dst).mode & 0o7777, fs.lstatSync(src).mode & 0o7777, `${rel} keeps its mode`);
  }
  // (b) the thread index: carried as a CONSISTENT snapshot (a SQLite file is never byte-copied), with
  // the same rows, and no `-wal`/`-shm` beside it.
  const stateDst = target(f, 'data', 'codex', STATE_DB_NAME);
  assert.equal(fs.existsSync(stateDst), true, 'the thread index must be carried');
  assert.equal(fs.existsSync(`${stateDst}-wal`), false, 'no -wal may be carried beside the snapshot');
  assert.equal(fs.existsSync(`${stateDst}-shm`), false, 'no -shm may be carried beside the snapshot');
  const rows = (file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('SELECT id FROM threads ORDER BY id').all().map((row) => row.id); } finally { db.close(); }
  };
  assert.deepEqual(rows(stateDst), rows(path.join(f.codexDir, STATE_DB_NAME)), 'the snapshot holds the same rows');
  const record = readManifest(f.targetRoot).entries.find((entry) => entry.rel === 'data/codex/state_5.sqlite');
  assert.equal(record.action, 'snapshot', 'the manifest records the snapshot, not a byte copy');
  assert.ok(record.tables && record.tables.threads === 2, 'the manifest records the table row counts');

  // (c) the credentials: nowhere under the target, whatever the manifest says.
  for (const secret of SECRET_FILE_NAMES) {
    assert.equal(fs.existsSync(target(f, 'data', 'codex', secret)), false, `${secret} must never land in the target`);
    assert.equal(readManifest(f.targetRoot).entries.some((entry) => entry.rel.endsWith(secret)), false, `${secret} must never be recorded`);
  }
  // (d) the skipped kinds: absent at the target (the `*.log` family included).
  for (const skipped of [...SKIPPED_ENTRY_NAMES, TOP_LEVEL_LOG]) {
    assert.equal(fs.existsSync(target(f, 'data', 'codex', skipped)), false, `${skipped} must not be carried`);
  }
  // (e) verify-files accepts the carried set (the snapshot's own rule, not a byte comparison).
  const verify = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: f.maps });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
});

test('skills: the owner-authored directory is carried, CTM\'s own managed copy is not', (t) => {
  const f = fixture(t, { area: 'data' });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: f.classes, maps: f.maps });
  const manifest = createManifestWriter({ targetRoot: f.targetRoot });
  applyFiles(plan, { maps: f.maps, manifest });
  manifest.flush({ force: true });

  assert.equal(fs.existsSync(target(f, 'data', 'codex', 'skills', OWNER_SKILL, 'SKILL.md')), true, 'the owner-authored skill must be carried');
  assert.equal(fs.readFileSync(target(f, 'data', 'codex', 'skills', OWNER_SKILL, 'SKILL.md'), 'utf8'), '# example owner skill\n');
  assert.equal(fs.existsSync(target(f, 'data', 'codex', 'skills', MANAGED_SKILL)), false, 'a CTM-managed copy is re-provisioned, never carried');
  // The plan excludes the managed DIRECTORY (its bytes are never read), and the marker is what decides.
  assert.equal([...plan.excludes].some((file) => file === path.resolve(path.join(f.codexDir, 'skills', MANAGED_SKILL))), true);
  assert.equal([...plan.excludes].some((file) => file === path.resolve(path.join(f.codexDir, 'skills', OWNER_SKILL))), false);

  // The report names what it carried and what it skipped (counts and DIRECTORY names only).
  const home = planCodexHome({ sourceRoot: f.sourceRoot, fromDataDir: f.dataDir, fs });
  assert.deepEqual(home.skills, { carried: [OWNER_SKILL], managed: [MANAGED_SKILL] });
  assert.deepEqual(home.carried, ['sessions', 'archived_sessions', 'memories', 'memories_v2', 'skills', STATE_DB_NAME, 'history.jsonl']);
  const lines = formatCodexHome({ codexHome: home });
  assert.deepEqual(lines.slice(0, 2), [
    '  codex_home carried=sessions,archived_sessions,memories,memories_v2,skills,state_5.sqlite,history.jsonl',
    `  codex_home skills: 1 owner-authored carried [${OWNER_SKILL}]; 1 CTM-managed skipped (the install re-provisions them)`,
  ]);
});

// ── (3) the hard rule cannot be overridden by a broader `copy` ────────────────────────────────────

test('a broader copy class on the codex directory still never carries the credential files', (t) => {
  // The whole directory re-classed `copy` -- the case the classification rule names -- AND the manifest entry
  // for each credential file re-classed `copy` as well. Nothing may override the rule.
  const f = fixture(t, {
    area: 'data',
    patchClasses: (classes) => {
      classes.data.codex = 'copy';
      for (const secret of SECRET_FILE_NAMES) classes.nested[`data/codex/${secret}`] = 'copy';
    },
  });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: f.classes, maps: f.maps });
  assert.equal(plan.ok, true);
  assert.deepEqual(carryingSecretEntries(plan), [], 'no entry may CARRY a credential file, however the directory is classed');
  // Whatever the directory's class, a codex home the run carries something out of is planned child by
  // child: no single entry can carry the directory (and its credentials) as a whole.
  assert.equal(plan.entries.some((entry) => path.resolve(entry.src) === path.resolve(f.codexDir)), false, 'the directory is never one entry');
  // The dropped entry is replaced by the code rule's own `skip` entry, so a stored cell naming it is
  // counted rather than refused.
  for (const secret of SECRET_FILE_NAMES) {
    assert.equal(plan.entries.some((entry) => entry.src === path.join(f.codexDir, secret) && entry.action === 'skip'), true, `${secret} must still be planned as a skip`);
  }

  const manifest = createManifestWriter({ targetRoot: f.targetRoot });
  const applied = applyFiles(plan, { maps: f.maps, manifest });
  manifest.flush({ force: true });
  // The broad copy carries the directory and the owner's history (the nested entries still do) -- and
  // still not the credential files, nor the skipped kinds.
  assert.equal(fs.existsSync(target(f, 'data', 'codex', 'sessions', 'flat-example.jsonl')), true);
  for (const secret of [...SECRET_FILE_NAMES, 'version.json']) {
    assert.equal(fs.existsSync(target(f, 'data', 'codex', secret)), false, `${secret} must never land, even under a broad copy`);
  }
  assert.equal(readManifestEntries(f.targetRoot).some((entry) => entry.rel.endsWith(SECRET_FILE_NAMES[0])), false);
  const accounting = accountFiles(plan, applied);
  assert.equal(accounting.unaccounted, 0, `unaccounted: ${accounting.unaccountedNames.join(', ')}`);
});

test('the live-data copy class (a split install) never carries a codex credential file either', (t) => {
  // `data.live-data` is `copy` in the manifest, so a codex home under it is walked by an UNMODIFIED
  // manifest: this is the latent leak the hard rule closes.
  const f = fixture(t, { area: 'live-data' });
  assert.equal(FILE_CLASSES.data['live-data'], 'copy', 'live-data must be a copy-class entry');
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: f.classes, maps: f.maps });
  const manifest = createManifestWriter({ targetRoot: f.targetRoot });
  applyFiles(plan, { maps: f.maps, manifest });
  manifest.flush({ force: true });
  for (const secret of SECRET_FILE_NAMES) {
    assert.equal(fs.existsSync(target(f, 'live-data', 'codex', secret)), false, `${secret} must never land under the copied live-data tree`);
    assert.equal(readManifest(f.targetRoot).entries.some((entry) => entry.rel.endsWith(secret)), false);
  }
  // The owner's history under the same tree IS carried (the nested entries cover both spellings).
  assert.equal(fs.existsSync(target(f, 'live-data', 'codex', 'sessions', 'flat-example.jsonl')), true);
});

// ── (4) the thread index's old-home path cells: counted, never rewritten ───────────────────────────

test('the thread index count reports only the cells under the OLD home, and the line names no value', (t) => {
  const f = fixture(t, { area: 'data' });
  const state = path.join(f.codexDir, STATE_DB_NAME);
  writeStateDb({ file: state, home: f.sourceRoot, underHome: ['a', 'b', 'c'], foreign: [FOREIGN_ROLLOUT, '~/example-home/sessions/other.jsonl'], fresh: true });

  // Through a PRIVATE staged copy: the count never opens the source in place (and the staged copy is
  // removed however the call ends), so nothing is written under `--from`.
  const before = fs.readdirSync(f.codexDir).sort();
  const counted = countStateDbPathCells({ dbPath: state, srcRoot: f.sourceRoot });
  assert.deepEqual(counted, { measured: true, count: 3, reason: null }, 'three cells start with the old home; the two foreign ones do not count');
  assert.deepEqual(fs.readdirSync(f.codexDir).sort(), before, 'the count writes nothing beside the source');

  const home = planCodexHome({ sourceRoot: f.sourceRoot, fromDataDir: f.dataDir, fs });
  assert.equal(home.pathCells.count, 3);
  const lines = formatCodexHome({ codexHome: home });
  const warning = '  ! codex thread index: carried unchanged; 3 path cell(s) point under the old home — resume-by-thread may not work for them';
  assert.deepEqual(lines, [`  codex_home carried=sessions,archived_sessions,memories,memories_v2,skills,state_5.sqlite,history.jsonl`, `  codex_home skills: 1 owner-authored carried [${OWNER_SKILL}]; 1 CTM-managed skipped (the install re-provisions them)`, warning]);
  // COUNTS ONLY: no cell value, no table/column name, no path reaches the line.
  assert.equal(lines.join('\n').includes(ROLLOUT_ID), false);
  assert.equal(lines.join('\n').includes('threads'), false);
  assert.equal(lines.join('\n').includes(f.sourceRoot), false);

  // A database this run cannot read is `not measured`, never a silent zero -- the pending-work rule.
  const broken = countStateDbPathCells({ dbPath: path.join(f.codexDir, 'no-such-state.sqlite'), srcRoot: f.sourceRoot });
  assert.equal(broken.measured, false);
  assert.equal(broken.count, null);
  assert.match(broken.reason, /no readable state_5\.sqlite/);
  assert.deepEqual(formatCodexHome({ codexHome: { present: true, carried: ['sessions'], skills: { carried: [], managed: [] }, pathCells: broken } }), [
    '  codex_home carried=sessions',
    `  ! codex thread index: not measured (${broken.reason}); the count is not zero, it is unknown`,
  ]);
  // A run with no codex home at all (a production install) prints nothing.
  assert.deepEqual(formatCodexHome({ codexHome: { present: false, carried: [] } }), []);
  assert.deepEqual(formatCodexHome({}), []);
});

// ── (5) the run summary (wiring) and the log/GREP surface ─────────────────────────────────────────

test('a dry run prints the codex home lines and the thread-index warning on the run summary', async (t) => {
  const f = fixture(t, { area: 'data' });
  writeStateDb({ file: path.join(f.codexDir, STATE_DB_NAME), home: f.sourceRoot, underHome: ['a', 'b'], foreign: [FOREIGN_ROLLOUT], fresh: true });
  // An --apply/dry-run refuses an ASSUMED default, so the fixture carries the values it pins.
  write(path.join(f.dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const result = await runMigrate({
    from: f.sourceRoot,
    home: f.toHome,
    dryRun: true,
    homedir: f.toHome,
    brand: f.brand,
    manifests: { columns: COLUMNS, files: renamedFiles(f.maps) },
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
  });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const summary = formatMigrate(result);
  assert.match(summary, /codex_home carried=sessions,archived_sessions,memories,memories_v2,skills,state_5\.sqlite,history\.jsonl/);
  assert.match(summary, /codex_home skills: 1 owner-authored carried \[example-owner-skill\]; 1 CTM-managed skipped/);
  assert.match(summary, /! codex thread index: carried unchanged; 2 path cell\(s\) point under the old home/);
  // The dry run planned exactly what `planFiles` plans -- and nothing it plans carries a credential file.
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: renamedFiles(f.maps), maps: f.maps });
  assert.equal(result.files.entries, plan.entries.length, 'the dry run is the plan');
  assert.deepEqual(carryingSecretEntries(plan), []);
  // Never a credential name anywhere in what a dry run prints.
  assert.equal(summary.includes(SECRET_FILE_NAMES[0]), false);
  assert.equal(summary.includes(SECRET_FILE_NAMES[1]), false);
});

// ── (6) the carried-path guard resolves a stored rollout path ──────────────────────────────────────

// The column manifest the guard reads the fixture cell through: one `path` column, the shape
// migrate-carried-paths.test.js builds.
const PATH_CLASSES = { dbs: { 'core.db': { tables: { agent_sessions: { agent_session_id: 'semantic', jsonl_path: 'path' } } } } };

function targetCellDb(file, values) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE "agent_sessions" ("agent_session_id" TEXT PRIMARY KEY, "jsonl_path" TEXT)');
    const insert = db.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "jsonl_path") VALUES (?, ?)');
    values.forEach((value, index) => insert.run(`example-${index}`, value));
  } finally {
    db.close();
  }
  return file;
}

test('a stored rollout path resolves to the migrated copy: checked, never missing, never skipped_in_plan', (t) => {
  const f = fixture(t, { area: 'data' });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: f.classes, maps: f.maps });
  // The carried transcripts have to BE at the target for the guard to resolve them (`mode`/`mtime`
  // aside, this is the file step the run performs).
  applyFiles(plan, { maps: f.maps, manifest: createManifestWriter({ targetRoot: f.targetRoot }) }).reached;
  // The TARGET-side spelling the engine writes: the home dir part moves, the codex sub-path does not.
  const value = target(f, 'data', 'codex', 'sessions', '2026', '01', '02', `${ROLLOUT_ID}.jsonl`);
  assert.equal(fs.existsSync(value), true, 'the carried rollout is at the migrated path');
  const dstPath = targetCellDb(path.join(f.base, 'guard-core.db'), [value]);
  const outcome = checkCarriedPaths({
    fromHome: f.fromHome,
    toHome: f.toHome,
    brand: f.brand,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath }],
    fileEntries: plan.entries,
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.refusals));
  assert.deepEqual(outcome.counts, { checked: 1, foreign: 0, missing: 0, absentInSource: 0, skippedInPlan: 0 });
  // No `by_dir` breakdown rides a clean count, exactly as before this change.
  assert.equal(Object.prototype.hasOwnProperty.call(outcome.counts, 'skippedByDir'), false);

  // THE NEGATIVE CONTROL: the plan as it was BEFORE this change -- the codex directory itself was one
  // `skip` entry, so every stored path under it counted `skipped_in_plan by_dir: codex=1`, however
  // carried the transcript was. This is the reading this change removes.
  const prior = checkCarriedPaths({
    fromHome: f.fromHome,
    toHome: f.toHome,
    brand: f.brand,
    classes: PATH_CLASSES,
    dbs: [{ file: 'core.db', target: 'core.db', dstPath }],
    fileEntries: [{ src: path.join(f.sourceRoot, 'data', 'codex'), action: 'skip' }],
  });
  assert.equal(prior.ok, true);
  assert.deepEqual(prior.counts.skippedByDir, { codex: 1, '(uncovered)': 0, '(link)': 0 });
  assert.equal(prior.counts.skippedInPlan, 1);
  assert.equal(prior.counts.checked, 0);
});
