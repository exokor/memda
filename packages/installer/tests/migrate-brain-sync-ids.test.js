'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Every brain-origin id the migrator carries gets ONE spelling.
//
// Two id spaces live side by side in a brain:
//   * the brain ORIGIN id, `<brand>-<host>-<6hex>` (packages/agent/lib/brain-host-identity.js:33-40;
//     `packages/shared/host-identity.js` for CTM). It IS brand-led, so a brand migration moves it;
//   * the CTM INSTANCE id, `ctm-<host>-<port>[-<6hex>]` (packages/shared/host-identity.js:52-63). Its prefix is
//     the fixed literal `ctm-`, so no brand map touches it — `semantic` is correct for it.
//
// The migrator's `identity` class (`maps.mapIdentity`) rewrites the leading brand token of a cell. Four
// columns carried it; two more hold the SAME value kind and were left on classifyColumn's TEXT default
// (`semantic`, a byte copy), so one migration left a brain holding both spellings of its own id:
//
//   1. `embedding_keys.origin_instance_id` — COMPARED, not display-only: the capture trigger fires only
//      while the new key belongs to this host (`AND NEW.origin_instance_id = <local id>`,
//      packages/agent/embeddings/vector-sync.js:69) and `seedEmbeddingKeysClock` walks the keys this box
//      computed with `WHERE k.origin_instance_id = ?` (:234). Left behind, a migrated brain's
//      pre-existing key rows match no row in that walk, never get a clock row, and their vectors are
//      never addressable to a peer.
//   2. `brain_sync_conflicts.origin_instance_id` — the same value kind, display-only today (the only
//      production occurrence is the INSERT, packages/agent/brain/brain-sync-v2.js:637-644); classed for
//      consistency with the row-clock/vv siblings.
//
// And two kv_store VALUES hold the HUB's origin id inside JSON, which no column class could reach:
// `brain_sync.membership.homeInstanceId` and `brain_sync.join.homeInstanceId`
// (packages/agent/brain/brain-sync-v2.js:956-980,1035-1054, packages/agent/brain/brain-join.js:48-49,201-206; read
// back by packages/agent/brain/brain-sync-membership.js:15-22 and compared by `assertMemoryHome`). They are
// declared as manifest DATA — `kvValueJson`, a kv key -> JSON pointer -> class map — and applied by the
// engine (and re-derived by the verifier) exactly like the `json` column class, except that
// the ROW is selected by its own kv key.
//
// What this file pins, per machine: exactly ONE spelling across every column and leaf above, the CTM
// member id untouched, provenance (`brain_instance_clone_lineage`) untouched, every other value
// byte-equal, verify ok, and `readopt` a no-op on the migrated brain. The same fixture under the TOOLS
// brand pair (whose identity map is the identity) must come out byte-identical.
//
// Safety: the fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write; no real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/
// ctm-memda*), no service, no port, no network. Host names, ids and ports are invented.
//
// The fixture DDL is written here from the manifest's own column list (the same list the migrator
// requires, so an unclassified source column cannot hide in the fixture) rather than by calling the
// product's schema helpers: `applyBrainSyncSchemaV2` needs the v1 brain schema plus the four replicated
// tables and installs the 12 capture triggers, which would make this fixture a whole brain instead of
// the tables this contract is about. The one product call the fixture is checked WITH is
// `packages/agent/brain/brain-sync-store.js` `localBrainInstanceId` — the reader the capture trigger's
// comparison resolves to — so "the fixture holds a legacy id" is proven by product code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { readoptDataDir } = require('../lib/migrate/readopt');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');
// The product's own reader of the local origin id (what the capture trigger compares against).
const { REPO_ROOT, projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout.js');
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];
const { localBrainInstanceId } = require(path.join(REPO_ROOT, AGENT_DIR, 'brain', 'brain-sync-store'));

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const REASONS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.reasons.json'), 'utf8'));

// The NON-identity brand pair (the export's), built as tests/migrate-identity-switch.test.js builds it:
// the export renames CURRENT, never LEGACY, and it renames the identity PREFIX and the brain file name
// too — which is the point here, because with the tools pair every id already reads current.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = {
  ...CURRENT,
  spellings: EXPORT_SPELLINGS,
  stateDirId: exportSpelling(CURRENT.stateDirId),
  identityPrefix: exportSpelling(CURRENT.identityPrefix),
  brainDbFile: exportSpelling(CURRENT.brainDbFile),
  brainIdentityFile: exportSpelling(CURRENT.brainIdentityFile),
};
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };
// THIS TREE'S own pair (`brand.js`). In tools both sides are the same brand, so every class map is the
// identity: that is the "same fixture, nothing changes" case. In the exported tree `CURRENT` is the new
// brand, so the same test states the same property against the run's own map instead — a legacy-spelled
// fixture cannot be a no-op there, because the manifest is keyed by the exported brand. This file runs
// in both trees (the export layout suite), so both cases are written, not one.
const OWN_BRAND = { legacy: LEGACY, current: CURRENT };
const isIdentityPair = CURRENT.identityPrefix === LEGACY.identityPrefix;

// The committed manifest as the EXPORT leaves it: the FILE'S TEXT renamed through the spelling map
// (position-aligned, longest first), because index.js consumes the manifest exactly as read.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function renameManifestText(text, from, to) {
  const re = new RegExp(from.map(escapeRe).join('|'), 'g');
  const map = new Map(from.map((s, i) => [s, to[i]]));
  return JSON.parse(text.replace(re, (m) => map.get(m)));
}
const committed = (name) => fs.readFileSync(path.join(MIGRATE_DIR, name), 'utf8');
const EXPORT_MANIFESTS = {
  columns: renameManifestText(committed('column-classes.json'), LEGACY.spellings, EXPORT_SPELLINGS),
  files: renameManifestText(committed('file-classes.json'), LEGACY.spellings, EXPORT_SPELLINGS),
};
const OWN_MANIFESTS = {
  columns: JSON.parse(committed('column-classes.json')),
  files: JSON.parse(committed('file-classes.json')),
};

// The current-name manifest class of one `<db>/<table>.<column>` key.
function manifestClass(key) {
  const [db, rest] = key.split('/');
  const dot = rest.lastIndexOf('.');
  return COLUMNS.dbs[db].tables[rest.slice(0, dot)][rest.slice(dot + 1)];
}

const HOST_A = 'host-a';
const HOST_B = 'host-b';
const TS = '2026-01-01T00:00:00.000Z';

// The ids one machine's brain holds, spelled with the SOURCE brand's own identity prefix — never a
// literal: the export renames every brand spelling outside a keep block, so a spelled-out id would
// arrive in the exported copy of this file already carrying another prefix and the migration under test
// would collapse into a no-op (the same rule migrate-identity-switch.test.js states).
function idsOf(brand) {
  return {
    self: `${brand.identityPrefix}${HOST_A}-${'1a2b3c'}`,
    peer: `${brand.identityPrefix}${HOST_B}-${'4d5e6f'}`,
    // A CTM instance id: the fixed `ctm-` literal, a host and a port — no brand token, so no map may
    // touch it (`brain_member_vv.member_instance_id`).
    member: `ctm-${HOST_B}-4599`,
    // A third machine's origin id, held by a kv row the kvValueJson declaration does NOT name: it must
    // come out untouched, which is what proves the rule is keyed by the row's own kv key.
    other: `${brand.identityPrefix}host-c-999999`,
  };
}

const BRAIN = CURRENT.brainDbFile;

// The tables this contract spans. Every column list comes from the manifest (so the fixture can never
// hold a column the migrator does not classify); `ints` names the columns that must be INTEGER (the
// rowid alias `embedding_keys.rowid` is `INTEGER PRIMARY KEY` in the product's own DDL,
// packages/agent/embeddings/vector-store.js:174).
const FIXTURE = {
  brain_local_identity: { pk: 'PRIMARY KEY (id)' },
  brain_row_clock: { pk: 'PRIMARY KEY (table_name, row_id)' },
  brain_vv: { pk: 'PRIMARY KEY (origin_instance_id)' },
  brain_member_vv: { pk: 'PRIMARY KEY (member_instance_id, origin_instance_id)' },
  embedding_keys: { pk: 'PRIMARY KEY (rowid)', ints: ['rowid'] },
  brain_sync_conflicts: { pk: 'PRIMARY KEY (id)' },
  kv_store: { pk: 'PRIMARY KEY (key)' },
  // Present but empty: `localBrainInstanceId`'s SQL coalesces the kv identity row, then this table
  // (packages/agent/brain/brain-sync-store.js:47). No row here means no second id for a machine to disagree on.
  owner: { pk: 'PRIMARY KEY (key)' },
};

function fixtureDdl(table) {
  const columns = Object.keys(COLUMNS.dbs[BRAIN].tables[table]);
  const ints = FIXTURE[table].ints || [];
  const decls = columns.map((name) => `"${name}" ${ints.includes(name) ? 'INTEGER' : 'TEXT'}`);
  return `CREATE TABLE "${table}" (${decls.join(', ')}, ${FIXTURE[table].pk})`;
}

// The id-bearing rows, in MANIFEST COLUMN ORDER, with the index of the column this contract is about.
function idRows(ids) {
  return {
    brain_local_identity: { idIndex: 1, rows: [[1, ids.self]] },
    brain_row_clock: {
      idIndex: 3,
      rows: [
        ['memories', 'm1', TS, ids.self, 3, 0],
        ['knowledge', 'k2', TS, ids.peer, 5, 0],
      ],
    },
    brain_vv: { idIndex: 0, rows: [[ids.self, 3], [ids.peer, 5]] },
    brain_member_vv: {
      idIndex: 1,
      rows: [
        [ids.member, ids.self, 3, TS],
        [ids.member, ids.peer, 5, TS],
      ],
    },
    embedding_keys: {
      idIndex: 3,
      rows: [
        [1, 'model-a', 'aa11', ids.self, TS],
        [2, 'model-b', 'bb22', ids.peer, TS],
      ],
    },
    brain_sync_conflicts: {
      idIndex: 5,
      rows: [
        [1, TS, 'lww_lost', 'memories', 'm1', ids.self, 3, ''],
        [2, TS, 'apply_entry_rejected', 'knowledge', 'k2', ids.peer, 5, 'detail'],
      ],
    },
  };
}

const idColumnOf = (table, rows) => Object.keys(COLUMNS.dbs[BRAIN].tables[table])[rows[table].idIndex];

// The kv rows. `membership`/`join` hold the HUB's origin id in a JSON leaf; `brain_instance_identity` is
// the boot's identity row (re-stamped by identity-carry.js, the one non-column mechanism) and
// `brain_instance_clone_lineage` is PROVENANCE — the record of an id change that already happened, read
// for diagnosis only — so both ids in it must stay byte-equal. The last three are controls: a non-JSON
// value, a JSON value without the leaf, and the leaf under a key the declaration does not name.
function kvRows(ids, sourceBrand) {
  return [
    ['brain_sync.membership', JSON.stringify({ role: 'member', homeInstanceId: ids.peer, since: TS })],
    ['brain_sync.join', JSON.stringify({
      joinId: 'join-1',
      path: path.join('/tmp', 'sync-snapshot.db'),
      sha256: 'ff',
      homeInstanceId: ids.peer,
      state: 'done',
      table: null,
      after: 0,
      imported: {},
      rekeyed: 0,
      linksDropped: 0,
      embeddings: 'skipped',
      error: null,
    })],
    ['brain_instance_identity', JSON.stringify({
      instanceId: ids.self,
      createdAt: TS,
      hostFingerprint: 'a'.repeat(24),
      source: 'generated',
      identityFilePath: path.join('/tmp', 'source-home', sourceBrand.homeDirName, 'data', sourceBrand.brainIdentityFile),
      cloneDetected: false,
      priorInstanceId: '',
      cloneReason: '',
      updatedAt: TS,
    })],
    ['brain_instance_clone_lineage', JSON.stringify({ priorInstanceId: ids.self, newInstanceId: ids.peer, reason: 'clone_detected', detectedAt: TS })],
    ['example.plain', 'not json at all'],
    ['example.no-leaf', JSON.stringify({ role: 'member', since: TS })],
    ['example.other-home', JSON.stringify({ homeInstanceId: ids.other })],
  ];
}

// The kv rows the kvValueJson declaration names, with the id their `homeInstanceId` leaf holds. Both
// hold the HUB's id (the peer), never the local one: a rule that only moved the local machine's own
// spelling would pass a self-only assertion and still leave a member's marker naming the hub's legacy id.
const kvDeclared = (ids) => new Map([['brain_sync.membership', ids.peer], ['brain_sync.join', ids.peer]]);

// A synthetic home holding one brain database, spelled in `sourceBrand` (the LEGACY brand for the
// export-pair run, this build's own brand for the identity run).
function fixture(t, { sourceBrand = LEGACY } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-brain-sync-ids-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const ids = idsOf(sourceBrand);
  const rows = idRows(ids);
  const kv = new Map(kvRows(ids, sourceBrand));
  const sourceHome = path.join(base, 'source-home');
  const sourceRoot = path.join(sourceHome, sourceBrand.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const targetHome = path.join(base, 'target-home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(targetHome, { recursive: true });
  // The legacy default-changed settings, stated explicitly: an --apply refuses an assumed default.
  // These are read-only inputs to the run under test.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const dbPath = path.join(dataDir, sourceBrand.brainDbFile);
  const db = new DatabaseSync(dbPath);
  for (const table of Object.keys(FIXTURE)) db.exec(fixtureDdl(table));
  for (const [table, spec] of Object.entries(rows)) {
    const names = Object.keys(COLUMNS.dbs[BRAIN].tables[table]);
    const insert = db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
    for (const row of spec.rows) insert.run(...row);
  }
  const kvInsert = db.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)');
  for (const [key, value] of kv) kvInsert.run(key, value, TS);
  db.close();

  return { base, ids, rows, kv, sourceBrand, sourceHome, sourceRoot, dataDir, dbPath, targetHome };
}
// A full apply with every system seam faked, and the manifest/brand pair the caller names.
function applyOptions(f, brand, manifests, extra = {}) {
  return {
    from: f.sourceRoot,
    home: f.targetHome,
    verb: 'apply',
    homedir: f.targetHome,
    brand,
    manifests,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    // The quiesce step's down-check reads the supervisor through the same exec seam, on the HOST's
    // platform: `systemctl --user is-active` on linux, `launchctl print` on macOS (exit 113: no such job).
    exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' }
      : args[0] === 'print' ? { status: 113, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(path.dirname(f.targetHome)),
    ...extra,
  };
}

const runMaps = (brand) => createMaps({ legacy: brand.legacy, current: brand.current });
const targetDataDir = (f, brand) => path.join(f.targetHome, brand.current.homeDirName, 'data');
const targetDb = (f, brand) => path.join(targetDataDir(f, brand), runMaps(brand).mapName(f.sourceBrand.brainDbFile));

function readColumn(dbPath, table, column) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT "${column}" AS v FROM "${table}"`).all().map((row) => row.v);
  } finally {
    db.close();
  }
}

function readKv(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return new Map(db.prepare('SELECT key AS k, value AS v FROM kv_store').all().map((row) => [row.k, row.v]));
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// The manifest declarations
// ---------------------------------------------------------------------------------------------

test('the manifest classes both origin columns `identity` and declares the two kv JSON leaves', () => {
  for (const key of [`${BRAIN}/embedding_keys.origin_instance_id`, `${BRAIN}/brain_sync_conflicts.origin_instance_id`]) {
    assert.equal(manifestClass(key), 'identity', `${key} must be classed identity`);
    assert.equal(typeof REASONS[key], 'string', `${key} has no reason row`);
    assert.match(REASONS[key], /\.js:\d+/, `${key} reason must cite a file:line`);
    // The reader the class exists for is named in the reason (the defect was a semantic byte copy).
    assert.match(REASONS[key], /vector-sync\.js:\d+|brain-sync-v2\.js:\d+/, `${key} reason must cite the reader`);
  }
  // The four columns that already carried it are unchanged.
  for (const column of ['brain_local_identity.instance_id', 'brain_row_clock.origin_instance_id', 'brain_vv.origin_instance_id', 'brain_member_vv.origin_instance_id']) {
    assert.equal(manifestClass(`${BRAIN}/${column}`), 'identity', `${column} must stay identity`);
  }
  // The kv value column itself is still a byte copy: the declaration is a ROW rule, not a column class.
  assert.equal(manifestClass(`${BRAIN}/kv_store.value`), 'semantic');

  const decl = COLUMNS.kvValueJson[`${BRAIN}/kv_store.value`];
  assert.ok(decl, 'kvValueJson has no declaration for kv_store.value');
  assert.equal(decl.keyColumn, 'key', 'the row discriminator is the kv-key-classed column');
  assert.deepEqual(Object.keys(decl.keys).sort(), ['brain_sync.join', 'brain_sync.membership']);
  for (const [kvKey, paths] of Object.entries(decl.keys)) {
    assert.deepEqual(paths, { '$.homeInstanceId': 'identity' }, `${kvKey} must map only homeInstanceId`);
  }
  assert.equal(typeof REASONS[`kvValueJson/${BRAIN}/kv_store.value`], 'string', 'the kvValueJson declaration has no reason row');
  assert.match(REASONS[`kvValueJson/${BRAIN}/kv_store.value`], /\.js:\d+/, 'the kvValueJson reason must cite the writer/reader');

  // A member_instance_id is a CTM instance id (no brand token): its class must stay a byte copy.
  assert.equal(manifestClass(`${BRAIN}/brain_member_vv.member_instance_id`), 'semantic');
});

// ---------------------------------------------------------------------------------------------
// The fixture itself
// ---------------------------------------------------------------------------------------------

test('the fixture holds the legacy spelling the export moves (checked with the product reader)', (t) => {
  const f = fixture(t);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    // `localBrainInstanceId` is the reader the capture trigger's comparison resolves to
    // (packages/agent/embeddings/vector-sync.js:63,69): the fixture's own kv row is what it reads back.
    assert.equal(localBrainInstanceId(db), f.ids.self);
  } finally {
    db.close();
  }
  assert.notEqual(exportSpelling(f.ids.self), f.ids.self, 'the export pair must actually move an id');
  assert.ok(f.ids.self.startsWith(LEGACY.identityPrefix), 'the fixture id is brand-led');
  assert.ok(f.ids.member.startsWith('ctm-'), 'a CTM instance id starts with the fixed literal');
});

// ---------------------------------------------------------------------------------------------
// The migration
// ---------------------------------------------------------------------------------------------

// One spelling per machine, over every id column and kv leaf, against a real `--apply`.
function assertCurrentSpellingOnly(result, dbPath, f) {
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.verify.mismatches, 0);

  for (const table of Object.keys(f.rows)) {
    const column = idColumnOf(table, f.rows);
    const spec = f.rows[table];
    const expected = spec.rows.map((row) => exportSpelling(row[spec.idIndex]));
    const got = readColumn(dbPath, table, column);
    assert.equal(got.length, expected.length, `${table} lost or gained rows`);
    assert.deepEqual(got.slice().sort(), expected.slice().sort(), `${table}.${column} must hold the CURRENT spelling of every origin, and nothing else`);
    // Both machines are represented wherever the column holds two origins, so a run that moved only
    // the self id cannot pass.
    if (new Set(expected).size > 1) {
      assert.deepEqual(new Set(got), new Set([exportSpelling(f.ids.self), exportSpelling(f.ids.peer)]), `${table}.${column} must hold both machines' current ids`);
    }
  }
  // Nothing anywhere in the database still spells the legacy prefix in an id-shaped cell.
  assert.deepEqual(readColumn(dbPath, 'brain_local_identity', 'instance_id'), [exportSpelling(f.ids.self)]);

  // The CTM member id is untouched (no brand token in it).
  assert.deepEqual([...new Set(readColumn(dbPath, 'brain_member_vv', 'member_instance_id'))], [f.ids.member], 'the CTM member id must not be rewritten');

  const kv = readKv(dbPath);
  // The declared leaves hold the CURRENT hub id, and the rest of the JSON is byte-equal.
  for (const [kvKey, sourceId] of kvDeclared(f.ids)) {
    const parsed = JSON.parse(kv.get(kvKey));
    assert.equal(parsed.homeInstanceId, exportSpelling(sourceId), `${kvKey}.homeInstanceId must hold the current id`);
    assert.equal(
      kv.get(kvKey),
      f.kv.get(kvKey).replace(sourceId, exportSpelling(sourceId)),
      `${kvKey} must differ from its source by the id leaf alone`,
    );
  }
  const marker = JSON.parse(kv.get('brain_sync.membership'));
  assert.deepEqual(Object.keys(marker).sort(), ['homeInstanceId', 'role', 'since'], 'the membership marker keeps its shape');
  assert.equal(marker.role, 'member');
  assert.equal(marker.since, TS);

  // The boot's identity row: re-stamped by identity-carry.js (the one non-column mechanism), so it
  // holds the CURRENT self id and no legacy one.
  const identity = JSON.parse(kv.get('brain_instance_identity'));
  assert.equal(identity.instanceId, exportSpelling(f.ids.self), 'the identity row must hold the current self id');
  assert.equal(identity.createdAt, TS, 'the identity row keeps its other fields');

  // Provenance: the clone-lineage row is byte-identical, both ids included (it records an id change that
  // already happened; rewriting it would falsify the record).
  assert.equal(kv.get('brain_instance_clone_lineage'), f.kv.get('brain_instance_clone_lineage'));
  // Controls: a non-JSON value, a JSON value without the leaf, and the leaf under an undeclared key.
  for (const key of ['example.plain', 'example.no-leaf', 'example.other-home']) {
    assert.equal(kv.get(key), f.kv.get(key), `${key} must be carried byte for byte`);
  }
  assert.ok(kv.get('example.other-home').includes(f.ids.other), 'an undeclared key\'s id is left alone');
}

test('export apply: one spelling per machine across every id column and kv leaf', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f, BRAND, EXPORT_MANIFESTS));
  assertCurrentSpellingOnly(result, targetDb(f, BRAND), f);
});

test('this tree\'s own brand pair: every cell holds exactly the id that pair maps to', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f, OWN_BRAND, OWN_MANIFESTS));
  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

  // In tools the map is the identity, so this IS "nothing changes"; the premise is pinned rather than
  // assumed, so the same assertions stay honest in the exported tree (where the map is the rename).
  const maps = runMaps(OWN_BRAND);
  assert.equal(maps.mapIdentity(f.ids.self) === f.ids.self, isIdentityPair, 'the tree pair is the identity exactly when both sides spell the brand the same');

  const dbPath = targetDb(f, OWN_BRAND);
  for (const table of Object.keys(f.rows)) {
    const column = idColumnOf(table, f.rows);
    const expected = f.rows[table].rows.map((row) => maps.mapIdentity(row[f.rows[table].idIndex]));
    assert.deepEqual(readColumn(dbPath, table, column).sort(), expected.slice().sort(), `${table}.${column} must hold exactly the mapped id`);
  }
  const kv = readKv(dbPath);
  for (const [kvKey, sourceId] of kvDeclared(f.ids)) {
    assert.equal(JSON.parse(kv.get(kvKey)).homeInstanceId, maps.mapIdentity(sourceId), `${kvKey}.homeInstanceId must hold exactly the mapped id`);
    assert.equal(kv.get(kvKey), f.kv.get(kvKey).replace(sourceId, maps.mapIdentity(sourceId)), `${kvKey} must differ from its source by the id leaf alone`);
  }
  // The rows neither declaration touches are byte-identical whatever the pair is.
  for (const key of ['brain_instance_clone_lineage', 'example.plain', 'example.no-leaf', 'example.other-home']) {
    assert.equal(kv.get(key), f.kv.get(key), `${key} must be carried byte for byte`);
  }
  // The boot's identity row is re-stamped by identity-carry.js (the one non-column mechanism), so only
  // its OTHER fields move; its id moves exactly like the id columns beside it.
  const identity = JSON.parse(kv.get('brain_instance_identity'));
  assert.equal(identity.instanceId, maps.mapIdentity(f.ids.self), 'the identity row holds the mapped self id');
  assert.equal(identity.createdAt, TS, 'the identity row keeps its other fields');
});

test('readopt over the migrated brain is a no-op', async (t) => {
  const f = fixture(t);
  const applied = await runMigrate(applyOptions(f, BRAND, EXPORT_MANIFESTS));
  assert.equal(applied.exitCode, 0, applied.refusals.join('\n'));

  const readopt = await readoptDataDir({
    dataDir: targetDataDir(f, BRAND),
    brand: BRAND,
    classes: EXPORT_MANIFESTS.columns,
    dryRun: false,
    isAlive: () => false,
    log: () => {},
    fs,
  });

  assert.equal(readopt.ok, true, JSON.stringify(readopt.refusals));
  assert.equal(readopt.exitCode, 0, JSON.stringify(readopt.refusals));
  assert.ok(readopt.dbs.length >= 1, JSON.stringify(readopt.dbs.map((db) => db.file)));
  for (const db of readopt.dbs) {
    assert.equal(db.unchanged, true, `${db.file} was not a no-op: ${JSON.stringify(db.cellsByColumn)}`);
    assert.equal(db.cells, 0, `${db.file} rewrote ${db.cells} cell(s)`);
  }
});
