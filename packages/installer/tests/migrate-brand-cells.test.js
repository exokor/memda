'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Brand-valued CELLS in the migrated databases (column-classes.json, tools/migrate-column-classes.js):
//
//   (b) the session AGENT identifier (`*.agent`, `*.agent_type`) is a stored enum the code writes and
//       matches -- the brand's coding/chat kinds and the other agent names -- never prose, so it is
//       classed `tag`: its brand spelling is renamed exactly as code is renamed, and its other values
//       are untouched by that same rename.
//   (c) the generated default session TITLE is brand-spelled too (brand.js LEGACY.generatedSessionTitle:
//       packages/ctm/lib/session-create/transcript.js:21 and :85,
//       packages/agent/coding/session-index.js:127), so it gets its own exact-value class, `legacy-title`: a
//       cell EXACTLY equal to the legacy default becomes this build's spelling of the same title, and
//       every real, owner-written title is copied verbatim.
//
// Both are proven the way the migrator really runs them: a synthetic core.db through a real
// `runMigrate`, once with the tree's OWN brand pair (what a normal run uses -- the identity in tools)
// and once with a NON-identity pair the way tests/migrate-env-adoption.test.js builds the export's,
// which is what proves the rename. Nothing prose is fuzzed: memories.content and every other semantic
// text column keep the classes they had, and the assertions below name only what this change classes.
//
// Every value and key is DERIVED from brand.js (LEGACY.sessionAgentKinds, LEGACY.generatedSessionTitle,
// CURRENT.brainDbFile, renameSpelling), so no tools-tree brand literal is pinned here and the oss
// export's renamed twin runs the same assertions.
//
// Safety: the fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home (~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no service and no network is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const REASONS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.reasons.json'), 'utf8'));

// The NON-identity brand pair (the export's, built as tests/migrate-env-adoption.test.js:234 builds it).
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);

// The enum columns this change classes `tag`, and the exact-value columns it classes `legacy-title`.
const TAG_COLUMNS = [
  'core.db/worker_sessions.agent',
  'core.db/session_lead_effort.agent',
  'core.db/session_lead_route.agent',
  'core.db/session_lead_token.agent',
  'core.db/session_lead_token_staging.agent',
  'core.db/session_lead_model.agent',
  'core.db/session_subagent_pick_launch.agent',
  'core.db/delegate_pref_mirror.agent',
  'core.db/scrollback_identity.agent_type',
  'core.db/session_model_preferences.agent_type',
  'core.db/session_surface_preferences.agent_type',
  'core.db/coding_session_model_state.agent_type',
];
const TITLE_COLUMNS = ['core.db/ctm_sessions.title', 'core.db/agent_sessions.title'];

function manifestClass(key) {
  const [db, rest] = key.split('/');
  const dot = rest.lastIndexOf('.');
  return COLUMNS.dbs[db].tables[rest.slice(0, dot)][rest.slice(dot + 1)];
}

// The bare lowercase brand spelling (the value a bare name column holds), taken from the brand data.
const BARE_BRAND = LEGACY.spellings.find((spelling) => /^[a-z]+$/.test(spelling));
// Two agent names no brand pair renames, as the control values.
const OTHER_AGENTS = ['codex', 'claude'];

// The tables whose cells this change rewrites: the manifest's OWN primary-key column plus the one column
// under test, so a hand-built fixture stays honest without re-typing a whole production schema (a
// manifest column the source lacks is REPORTED by the plan, never a refusal -- engine.js).
const FIXTURE_TABLES = {
  ctm_sessions: {
    key: 'id', column: 'title', klass: 'legacy-title',
    rows: [
      ['s1', LEGACY.generatedSessionTitle],
      ['s2', `${LEGACY.generatedSessionTitle} about the example project`],
      ['s3', 'Owner-written title'],
    ],
  },
  agent_sessions: {
    key: 'agent_session_id', column: 'title', klass: 'legacy-title',
    rows: [['a1', LEGACY.generatedSessionTitle], ['a2', 'Agent-written title']],
  },
  worker_sessions: {
    key: 'ctm_session_id', column: 'agent', klass: 'tag',
    rows: [['w1', LEGACY.sessionAgentKinds[0]], ['w2', OTHER_AGENTS[0]], ['w3', OTHER_AGENTS[1]]],
  },
  delegate_pref_mirror: { key: 'scope_key', column: 'agent', klass: 'tag', rows: [['d1', BARE_BRAND]] },
  scrollback_identity: { key: 'ctm_session_id', column: 'agent_type', klass: 'tag', rows: [['r1', LEGACY.sessionAgentKinds[0]]] },
};

// What one cell becomes under a brand pair: the class's own map, taken from the maps object the run
// uses, so the expectation is derived rather than restated.
const expectedCell = (maps, klass, value) => (klass === 'legacy-title' ? maps.mapLegacyTitle(value) : maps.mapValue(value));

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-brand-cells-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  for (const [table, spec] of Object.entries(FIXTURE_TABLES)) {
    db.exec(`CREATE TABLE "${table}" ("${spec.key}" TEXT PRIMARY KEY, "${spec.column}" TEXT DEFAULT '')`);
    const insert = db.prepare(`INSERT INTO "${table}" ("${spec.key}", "${spec.column}") VALUES (?, ?)`);
    for (const [key, value] of spec.rows) insert.run(key, value);
  }
  db.close();
  return { base, sourceHome, sourceRoot, toHome };
}

// Every fixture row of one table as a Map of primary key -> currently stored value.
function readRows(dbPath, table) {
  const spec = FIXTURE_TABLES[table];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return new Map(db.prepare(`SELECT "${spec.key}" AS k, "${spec.column}" AS v FROM "${table}"`).all().map((row) => [row.k, row.v]));
  } finally {
    db.close();
  }
}

const targetDb = (toHome) => path.join(toHome, CURRENT.homeDirName, 'data', 'core.db');

test('the manifest classes the agent enum columns `tag` and the generated title `legacy-title`, with a reason each', () => {
  for (const key of TAG_COLUMNS) {
    assert.equal(manifestClass(key), 'tag', `${key} must be classed tag (a stored enum identifier)`);
    assert.equal(typeof REASONS[key], 'string', `${key} has no reason row`);
    assert.ok(REASONS[key].length > 0, `${key} reason is empty`);
  }
  for (const key of TITLE_COLUMNS) {
    assert.equal(manifestClass(key), 'legacy-title', `${key} must be classed legacy-title`);
    assert.equal(typeof REASONS[key], 'string', `${key} has no reason row`);
  }
  // The legacy `sessions` table inherits its successor's class for the columns they share, and the
  // shared column here is exactly this title (tools/migrate-column-classes.js LEGACY_TABLES mirror).
  assert.equal(manifestClass('core.db/sessions.title'), 'legacy-title');
  // Nothing prose was touched: memories.content keeps the exact-token class it had, and the
  // legacy-default relay class is where it was.
  assert.equal(manifestClass(`${CURRENT.brainDbFile}/memories.content`), 'mcp-tokens');
  assert.equal(manifestClass('task-manager.db/ctm_remote_instances.relay_url'), 'legacy-default');
});

test('a real runMigrate (this tree\'s own brand pair) maps every cell the way that pair maps it', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  // The tree's own pair: in tools every map is the identity (so this asserts "unchanged", and the
  // generated title is CURRENT.generatedSessionTitle); in the exported tree the same assertions hold
  // for the renamed values, because the expectation is the pair's own map output.
  const maps = createMaps();
  const dst = targetDb(f.toHome);
  for (const [table, spec] of Object.entries(FIXTURE_TABLES)) {
    for (const [key, value] of spec.rows) {
      assert.equal(readRows(dst, table).get(key), expectedCell(maps, spec.klass, value), `${table}.${spec.column} ${key}`);
    }
  }
  assert.equal(readRows(dst, 'ctm_sessions').get('s1'), maps.mapLegacyTitle(LEGACY.generatedSessionTitle));
  assert.equal(readRows(dst, 'agent_sessions').get('a1'), maps.mapLegacyTitle(LEGACY.generatedSessionTitle));
  // A title that merely CONTAINS the default is owner content in every brand.
  assert.equal(readRows(dst, 'ctm_sessions').get('s2'), `${LEGACY.generatedSessionTitle} about the example project`);
  for (const name of OTHER_AGENTS) {
    assert.ok([...readRows(dst, 'worker_sessions').values()].includes(name), `${name} is not a brand spelling and is copied as is`);
  }
});

test('a real runMigrate (the export brand pair) renames the tag cells and exactly the generated title', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, brand: { legacy: LEGACY, current: EXPORT_CURRENT }, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const dst = targetDb(f.toHome);

  // (c) exactly the generated default title, in both tables; every real title verbatim.
  const newTitle = exportSpelling(LEGACY.generatedSessionTitle);
  const ctm = readRows(dst, 'ctm_sessions');
  assert.equal(ctm.get('s1'), newTitle, 'the generated default became this pair\'s spelling');
  assert.equal(ctm.get('s2'), `${LEGACY.generatedSessionTitle} about the example project`,
    'a title that merely CONTAINS the default is owner content and is not rewritten');
  assert.equal(ctm.get('s3'), 'Owner-written title');
  assert.equal(readRows(dst, 'agent_sessions').get('a1'), newTitle);
  assert.equal(readRows(dst, 'agent_sessions').get('a2'), 'Agent-written title');

  // (b) the agent enum: the brand spelling is renamed exactly as code is renamed; the other values are
  // untouched by that same map.
  const workers = readRows(dst, 'worker_sessions');
  assert.equal(workers.get('w1'), exportSpelling(LEGACY.sessionAgentKinds[0]));
  assert.equal(workers.get('w2'), OTHER_AGENTS[0]);
  assert.equal(workers.get('w3'), OTHER_AGENTS[1]);
  assert.equal(readRows(dst, 'delegate_pref_mirror').get('d1'), exportSpelling(BARE_BRAND));
  assert.equal(readRows(dst, 'scrollback_identity').get('r1'), exportSpelling(LEGACY.sessionAgentKinds[0]));
});
