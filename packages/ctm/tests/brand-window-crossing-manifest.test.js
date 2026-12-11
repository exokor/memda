'use strict';

// The CROSSING MANIFEST (`lint/brand-window-crossing.json`) and its regeneration test.
//
// WHY IT EXISTS. The brand-window translator cannot read the migrator's class manifest
// (`packages/installer/lib/migrate/column-classes.json` is not a contained payload file of the public runtime
// closure), so `lib/brand-window.js#translateRow` takes a row's class DECLARATION FROM THE CALLER.
// This manifest is that declaration: for every sync channel C1..C7 and every brand-classed column
// that crosses on it, the class the migrator assigns and one of three dispositions --
// `translate` (on the translator's allow-list), `verbatim` (declared carried unchanged) or `fenced`
// (must not cross at all). Until it exists every non-inert row refuses `column_not_declared`, which
// is why it had to land before any channel was wired to the translator.
//
// WHAT THIS TEST PROVES. The manifest is REGENERATED here from its two sources and compared exactly:
//   * CLASSES come from the class source (`packages/installer/lib/migrate/column-classes.json`) -- never
//     restated from a prose channel inventory. A prose class column drifts: the key inventory was once
//     found incomplete, and two entries below record a class the class source and the prose inventory
//     disagree about (in a `note`, never by silently picking one).
//   * COLUMNS come from each channel's own READ-SET, derived from that channel's code -- the
//     replicated-table list, the SELECTs the transport runs, the table list the schema module
//     freezes. Source files are read as TEXT through layout-derived paths (`resolveAgentDir()`),
//     never through a literal layout spelling, so the OSS export's tree resolves its own names.
// A new brand-classed column in a crossing table, or a class reassignment, fails the diff.
//
// WHAT IT DELIBERATELY DOES NOT DO. It does not gate on the manifest being COMPLETE (that is a
// live-schema probe's job): it gates on DECLARED. A disagreement between the prose inventory and the
// class source is recorded, not resolved.
//
// THE THREE DISPOSITION RULES (derived; the reasons are prose and are compared too):
//   translate -- the class is on the translator's ALLOW-LIST (`translationClasses()`): the migrator's
//                lossless set;
//   verbatim  -- carried unchanged and declared: a brand-bearing class OFF the allow-list (tag
//                prose, paths, mcp tokens, keys), a column the class source does not class as
//                brand-bearing at all (named as crossing; the translator copies it), or an
//                allow-listed class this manifest deliberately HOLDS BACK (DECLARED_VERBATIM);
//   fenced    -- the channel copies the whole brain file (C7) or carries nothing
//                brand-classed at all (C4).
//
// BOTH CROSS-CHECKS RUN AGAINST `lib/brand-window.js` ITSELF, never against a copy of its rules:
//   * brand-BEARINGNESS is decided BY THE TRANSLATOR -- a class is brand-classed iff the translator
//     refuses a probe row of it with `brand_class_not_translatable` or lists it on its allow-list --
//     so this manifest cannot invent a class the translator does not know, nor miss one it denies;
//   * every `translate` entry is driven through `translateRow()` and must be rewritten, every
//     `verbatim` entry must come back byte-identical once its column is declared in `carry`, and a
//     `fenced` deny-listed column must be refused (a `kv-key` column even WITH `carry`).
//
// THE REGEN RULE. The manifest is a ratchet: it may be regenerated only by
// `bash tools/regen-golden.sh <target>` in its own isolated commit, never hand-edited alongside a
// feature change. This test is the generator of record; `tools/regen-golden.sh` still needs a target
// for it (and `tools/check-isolated-commit.js`'s GOLDEN_FILES list an entry).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveAgentDir, resolveLayoutDir } = require('@memda/shared/repo-root.js');
const { stripComments } = require('../../../tools/lib/lint-mask');
const windowApi = require('../lib/brand-window');

const CTM_DIR = path.join(__dirname, '..');
const REPO_DIR = path.join(CTM_DIR, '../..');
const AGENT_DIR = resolveAgentDir(__dirname);
const MANIFEST_FILE = path.join(CTM_DIR, 'lint', 'brand-window-crossing.json');
const MANIFEST_REL = path.relative(REPO_DIR, MANIFEST_FILE);
// The class source's path AS THIS TREE SPELLS IT, derived from the tree's own layout rather than written
// out: an export can re-spell a package directory, and a literal naming either
// spelling is the layout-literal lint's own failure mode.
//
// It is NOT the module resolver's answer. `require.resolve` resolves through `node_modules`, and a harness
// that BORROWS this tree's install links that directory to the ORIGIN checkout -- a deflake snapshot does
// (tools/deflake-source-snapshot.js:560-572 symlinks every installation's `node_modules` to the origin),
// and a landing-verify worktree does the same -- so the resolved path is the ORIGIN's and
// `path.relative(REPO_DIR, resolved)` climbs out of the tree with `../..`. The manifest then gets compared
// against a name no tree spells, and the test is red in every borrowed-install environment while green in
// a checkout with its own `node_modules`. `resolveLayoutDir` probes THIS tree's root for the directory the
// export renames, so the name (and the bytes) come from this tree wherever `node_modules` really points.
const CLASS_SOURCE_FILE = path.join(
  resolveLayoutDir('installer', __dirname, { root: REPO_DIR }), 'lib', 'migrate', 'column-classes.json',
);
// READ, not required: the path is layout-derived (resolveLayoutDir), so a static require is impossible
// and a computed require is exactly the dynamic site the lint refuses. The file is pure JSON data, so
// JSON.parse over the resolved bytes is its content.
const CLASS_SOURCE = JSON.parse(fs.readFileSync(CLASS_SOURCE_FILE, 'utf8'));
const CLASS_SOURCE_REL = path.relative(REPO_DIR, CLASS_SOURCE_FILE);

// The class source's database key for the brain file C7 copies whole. A data-file
// name, not a directory, so the OSS export's brand rename does not move it.
const BRAIN_DB = 'memda-brain.db';

// The two brand literals every probe below uses: this build's brand as the source tree spells it, and
// the spelling the OSS export renames it to (both of the STORAGE_BRAND shape -- no trailing dash, the
// trap the brand table refuses). Both are read from the brand table's KEEP block, which the export does not
// rename: a literal written here would be rewritten in the destination tree, the pair would collapse
// to `fromBrand === toBrand`, and every probe below would be judged under the INERT case -- under
// which the translator returns `copy` for every class, so `classOf()` could not resolve a column the
// class source declares two ways and this manifest would derive nothing at all.
const brandTable = require('create-memda/lib/brand');

const FROM_BRAND = brandTable.LEGACY.stateDirId;
const TO_BRAND = brandTable.renameSpelling(FROM_BRAND, brandTable.LEGACY.spellings, brandTable.LEGACY.ossBrandSpellings);
const LOW_ENTROPY_ID = '11111111-1111-1111-1111-111111111111';

// ─────────────────────────────────────────────────────────────────────────────
// The channel sources -- read-set derivations
// ─────────────────────────────────────────────────────────────────────────────

const SRC = Object.freeze({
  brainSyncStore: path.join(AGENT_DIR, 'brain', 'brain-sync-store.js'),
  brainSyncSchema: path.join(AGENT_DIR, 'brain', 'brain-sync-v2-schema.js'),
  brainSyncV2: path.join(AGENT_DIR, 'brain', 'brain-sync-v2.js'),
  vectorSync: path.join(AGENT_DIR, 'embeddings', 'vector-sync.js'),
  conversationSync: path.join(CTM_DIR, 'lib', 'conversation-sync.js'),
  populationHistorySchema: path.join(CTM_DIR, 'lib', 'migrations', 'population-history.js'),
});

const sourceCache = new Map();

/** One source file, comment-stripped so prose in a comment never becomes a derived table name. */
function sourceOf(file) {
  if (!sourceCache.has(file)) sourceCache.set(file, stripComments(fs.readFileSync(file, 'utf8')));
  return sourceCache.get(file);
}

/** The quoted members of `<name> = Object.freeze([...])` in one source file. */
function frozenArray(file, name) {
  const block = new RegExp(`const ${name} = Object\\.freeze\\(\\[([\\s\\S]*?)\\]\\)`).exec(sourceOf(file));
  assert.ok(block, `${name}: declaration not found in ${path.basename(file)}`);
  return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

/** The one string literal a `<name> = '<value>'` constant carries. */
function stringConstant(file, name) {
  const match = new RegExp(`const ${name} = '([^']+)'`).exec(sourceOf(file));
  assert.ok(match, `${name}: declaration not found in ${path.basename(file)}`);
  return match[1];
}

/** Every table an `INSERT INTO` / `FROM` / `UPDATE` / `CREATE TABLE` in one file names, filtered. */
function namedTables(file, pattern) {
  const found = new Set();
  const re = /\b(?:INSERT INTO|INSERT OR REPLACE INTO|INSERT OR IGNORE INTO|FROM|UPDATE|CREATE TABLE IF NOT EXISTS)\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
  for (const match of sourceOf(file).matchAll(re)) {
    if (pattern.test(match[1])) found.add(match[1]);
  }
  return [...found].sort();
}

/** C1 -- the brain member plane: the replicated set plus the clock / version-vector bookkeeping
 *  tables the C1 transport writes. `brain_outbox` (retired with the v1 transport) and
 *  `brain_sync_conflicts` (host-local) are deliberately not part of it. */
const C1_BOOKKEEPING = /^brain_(?:local_seq|row_clock|vv|member_vv)$/;

function c1Tables() {
  const replicated = frozenArray(SRC.brainSyncStore, 'REPLICATED_TABLES');
  return [...new Set([
    ...replicated,
    ...namedTables(SRC.brainSyncSchema, C1_BOOKKEEPING),
    ...namedTables(SRC.brainSyncV2, C1_BOOKKEEPING),
  ])].sort();
}

/** C2 -- conversation sync: the tables the leg's own SELECTs name. */
const C2_TABLE = /^conversation_/;

function c2Tables() {
  return namedTables(SRC.conversationSync, C2_TABLE);
}

/** C3 -- population own-origin upload: the same whole brain rows as C1, carried as entries,
 *  so its read-set is C1's, derived once. The upload envelope's own `originInstanceId` is
 *  not a table column and is pinned below. */
function c3Tables() {
  return c1Tables();
}

/** C4 -- population history / linear fanout: the table list the schema module freezes. */
function c4Tables() {
  return [...frozenArray(SRC.populationHistorySchema, 'POPULATION_HISTORY_TABLES')].sort();
}

/** C5 -- embeddings (v2 feed half): the key table the feed payload reads (`EMBEDDING_KEYS_TABLE`). */
function c5Tables() {
  return [stringConstant(SRC.vectorSync, 'EMBEDDING_KEYS_TABLE')];
}

/** C6 -- tombstones / watermarks / version vectors: the bookkeeping tables C1 and C2 carry. */
const C6_BOOKKEEPING = /^(?:brain_(?:row_clock|vv|member_vv)|conversation_vv)$/;

function c6Tables() {
  return [...new Set([
    ...namedTables(SRC.brainSyncSchema, C6_BOOKKEEPING),
    ...namedTables(SRC.brainSyncV2, C6_BOOKKEEPING),
    ...namedTables(SRC.conversationSync, C6_BOOKKEEPING),
  ])].sort();
}

/** C7 -- join / member transfer: the whole brain file, i.e. every table the class source
 *  inventories per column for the brain database. The class source's whole-table entries (the FTS /
 *  shadow tables, no column inventory) are asserted non-brand-classed by their own test below. */
function c7Tables() {
  const payload = CLASS_SOURCE.dbs[BRAIN_DB];
  assert.ok(payload && payload.tables, `the class source carries no ${BRAIN_DB} inventory`);
  return Object.entries(payload.tables)
    .filter(([, columns]) => columns && typeof columns === 'object')
    .map(([table]) => table)
    .sort();
}

// ─────────────────────────────────────────────────────────────────────────────
// The class source
// ─────────────────────────────────────────────────────────────────────────────

// table -> column -> { classes: Set, paths: Set }, merged across databases exactly as the translator
// merges its declaration (`manifestColumns`), because a table name is not unique to one database.
const CLASS_BY_TABLE = (() => {
  const byTable = new Map();
  for (const payload of Object.values(CLASS_SOURCE.dbs)) {
    for (const [table, columns] of Object.entries((payload && payload.tables) || {})) {
      if (!columns || typeof columns !== 'object') continue;
      if (!byTable.has(table)) byTable.set(table, new Map());
      const target = byTable.get(table);
      for (const [column, entry] of Object.entries(columns)) {
        if (column.startsWith('$')) continue; // $regenerable-style metadata, never a column
        const klass = typeof entry === 'string' ? entry : (entry && typeof entry === 'object' ? entry.class : null);
        const paths = entry && typeof entry === 'object' && entry.paths ? Object.values(entry.paths) : [];
        if (!target.has(column)) target.set(column, { classes: new Set(), paths: new Set() });
        const record = target.get(column);
        record.classes.add(klass);
        for (const sub of paths) record.paths.add(sub);
      }
    }
  }
  return byTable;
})();

/** Tables the class source declares as ONE class for the whole table (a string entry rather than a
 *  per-column map) -- the FTS/shadow tables. They have no column inventory to walk, so they are not
 *  part of a read-set here; `wholeTableClasses()` below asserts none of them is brand-classed, so a
 *  brand-classed whole-table entry can never hide outside the manifest. */
const WHOLE_TABLE_CLASSES = (() => {
  const found = new Map();
  for (const payload of Object.values(CLASS_SOURCE.dbs)) {
    for (const [table, columns] of Object.entries((payload && payload.tables) || {})) {
      if (typeof columns === 'string') found.set(table, columns);
    }
  }
  return found;
})();

/** The class source's declaration for one column. Throws when it is missing or contradictory --
 *  a derivation that silently skipped a column would be the zero-read-set failure mode, not a clean pass.
 *
 *  A column declared differently in two databases (13 `usage_*` tables class a column `semantic` in
 *  one file and `tag` in the other) is resolved the way the TRANSLATOR resolves it -- exactly one
 *  brand-bearing declaration wins -- rather than by a rule invented here. */
function classOf(table, column) {
  const columns = CLASS_BY_TABLE.get(table);
  if (!columns) throw new Error(`class source has no table ${table}`);
  const record = columns.get(column);
  if (!record) throw new Error(`class source has no column ${table}.${column}`);
  const declared = [...record.classes].filter((klass) => typeof klass === 'string');
  let klass = declared[0];
  if (declared.length !== 1) {
    const brandBearing = declared.filter((candidate) => (
      translatorVerdict(table, column, candidate, probeManifestFor(table, column, candidate)) !== 'copy'
    ));
    if (brandBearing.length !== 1) {
      throw new Error(`class source classes ${table}.${column} as ${declared.join(' / ')} and no single declaration wins`);
    }
    [klass] = brandBearing;
  }
  return { klass, paths: [...record.paths] };
}

// ─────────────────────────────────────────────────────────────────────────────
// Brand-bearingness, decided by the translator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the translator does with one declared class, over a probe row:
 *   'translate'     -- the class is on the allow-list (the migrator's lossless set),
 *   'brand-bearing' -- the class is brand-bearing and REFUSED (off the allow-list: the carried
 *                      verbatim classes and the key class),
 *   'copy'          -- the class is not brand-bearing at all: the translator copies the cell.
 * Anything else is a refusal this manifest has no disposition for, and is raised rather than read.
 */
function translatorVerdict(table, column, klass, manifest = CLASS_SOURCE) {
  if (windowApi.translationClasses(manifest).includes(klass)) return 'translate';
  const result = windowApi.translateRow('outbound', table, { [column]: probeFor(klass) }, {
    fromBrand: FROM_BRAND, toBrand: TO_BRAND, manifest,
  });
  if (result.ok) return 'copy';
  if (result.code === 'brand_class_not_translatable') return 'brand-bearing';
  throw new Error(`${table}.${column} (${klass}): unexpected translator refusal ${result.code}:${result.reason}`);
}

/** A manifest that declares ONE probe column of `klass` on `table` and NOTHING else -- the translator
 *  merges declarations by table NAME across databases, so a probe has to replace the inventory rather
 *  than be added to it, or a column two databases disagree about could never be asked about singly. */
function probeManifestFor(table, column, klass) {
  return { schema: 1, dbs: { '__probe__': { tables: { [table]: { [column]: klass } } } } };
}

function wholeTableClasses() {
  return [...WHOLE_TABLE_CLASSES].map(([table, klass]) => ({ table, klass })).sort((a, b) => a.table.localeCompare(b.table));
}

/** Tables carrying a provisional unique-index key column (`memories.source` / `.source_id`). The
 *  translator refuses any declaration that marks one of those translatable, so the class source stops being a
 *  LEGAL declaration for these tables -- the realistic one is the crossing manifest, which holds the
 *  pair back. Their columns are therefore asked about singly, with the one-column probe below. */
const C1_KEY_TABLES = Object.freeze(new Set(['memories']));

/** The declaration to drive the translator with: the class source when it declares this very column,
 *  and a one-column probe manifest otherwise -- for a pinned value the source does not carry at all
 *  (C3's upload envelope is not a table), and for every column of a key table (see C1_KEY_TABLES). */
function declarationManifestFor(table, column, klass) {
  const columns = CLASS_BY_TABLE.get(table);
  if (!columns || !columns.has(column)) return probeManifestFor(table, column, klass);
  return C1_KEY_TABLES.has(table) ? probeManifestFor(table, column, klass) : CLASS_SOURCE;
}

/** A brand-shaped probe for one class -- the shapes the translator's test corpus generates, kept small here. */
const PROBES = Object.freeze({
  identity: () => `${FROM_BRAND}-${LOW_ENTROPY_ID}`,
  'slug-prefix': () => `${FROM_BRAND}:${LOW_ENTROPY_ID}`,
  'slug-label': () => `__${FROM_BRAND}__`,
  'legacy-title': () => null,
  'ddl-literal': () => null,
});

function probeFor(klass) {
  const probe = PROBES[klass] ? PROBES[klass]() : `${FROM_BRAND}-${LOW_ENTROPY_ID}`;
  if (probe === null) throw new Error(`no probe is defined for the allow-listed class ${klass}`);
  return probe;
}

/** A class is brand-classed when the translator translates or refuses it, or when the class source
 *  nests a brand-classed class under it (the `json` envelope's `paths` map, on C1). Each class is
 *  asked of the translator ALONE, through a probe manifest -- the column's own declaration would
 *  otherwise answer for its sub-classes too. */
function isBrandClassed(table, column, declaration, depth = 0) {
  if (depth > 2) return false;
  const verdict = translatorVerdict(table, column, declaration.klass, probeManifestFor(table, column, declaration.klass));
  if (verdict === 'translate' || verdict === 'brand-bearing') return true;
  return declaration.paths.some((sub) => isBrandClassed(table, column, { klass: sub, paths: [] }, depth + 1));
}

// ─────────────────────────────────────────────────────────────────────────────
// The declarations -- dispositions and reasons
// ─────────────────────────────────────────────────────────────────────────────

/** Allow-listed classes this manifest HOLDS BACK. A declaration, reviewed in the manifest's own
 *  diff -- not a derivation, because no source states it. */
const DECLARED_VERBATIM = new Map([
  ['memories.source_id', 'provisional unique-index key pair'],
  ['conversation_ingest_cursor_v2.source_id', 'synthesized cursor id, byte-identical through the leg'],
]);

/** Values the prose channel inventory names as crossing that do NOT fall out of a read-set above. Each
 *  is declared with the class the CLASS SOURCE assigns -- never a class restated from prose -- and
 *  carries a `note` recording what the inventory and the class source say where they differ. `table.column` (or the envelope
 *  pseudo-table) -> the class source lookup the class is read from. */
const NAMED_CROSSINGS = new Map([
  // C2's ingest cursor: a real class-source column (`slug-prefix`), written by the store
  // (conversation-store-v2.js:480) rather than by the transport whose SELECTs the read-set parses, so
  // it is pinned -- and it is where the synthesized source id lands.
  ['conversation_ingest_cursor_v2.source_id', { klassFrom: ['conversation_ingest_cursor_v2', 'source_id'] }],
  ['conversation_item_clock.origin_instance_id', { klassFrom: ['conversation_item_clock', 'origin_instance_id'] }],
  ['embedding_keys.origin_instance_id', { klassFrom: ['embedding_keys', 'origin_instance_id'] }],
  // C3's upload envelope is not a table at all: the field carries the sender's own brain origin id,
  // whose stored column is the identity-classed one (lib/population-data.js _ownUpload →
  // native.ownUploadBody({ originInstanceId: ownOriginId, ... })). Pinned, with the class read from
  // the class source for the column it mirrors.
  ['envelope.originInstanceId', { klassFrom: ['brain_local_identity', 'instance_id'] }],
]);

const CHANNEL_DECLARATIONS = Object.freeze([
  {
    id: 'C1',
    name: 'brain member plane',
    derivedFrom: [
      'brain-sync-store.js REPLICATED_TABLES',
      'brain-sync-v2-schema.js capture-trigger INSERT targets',
      'brain-sync-v2.js brain_member_vv writer',
    ],
    tables: c1Tables,
    pinned: [],
    fenced: null,
  },
  {
    id: 'C2',
    name: 'conversation sync',
    derivedFrom: ['conversation-sync.js SELECT statements'],
    tables: c2Tables,
    // The leg's cursor (where the synthesized source id lands) is written by the store, so it cannot
    // fall out of this file's SELECT read-set: pinned, with its class read from the class source and
    // its own per-entry reason.
    pinned: ['conversation_ingest_cursor_v2.source_id', 'conversation_item_clock.origin_instance_id'],
    fenced: null,
  },
  {
    id: 'C3',
    name: 'population own-origin upload + replica feed',
    derivedFrom: ['population-data.js _ownUpload carries the same whole brain rows as C1'],
    tables: c3Tables,
    pinned: ['envelope.originInstanceId'],
    fenced: null,
  },
  {
    id: 'C4',
    name: 'population history / linear fanout',
    derivedFrom: ['migrations/population-history.js POPULATION_HISTORY_TABLES'],
    tables: c4Tables,
    pinned: [],
    fenced: {
      reason: 'C4: these tables are 100% semantic/plain -- the only brand-spelled '
        + 'things the leg moves are session ids and carried absolute paths INSIDE entry_json (itself '
        + 'classed semantic) -- so the leg is fenced by the brand guard alone and needs no translation.',
    },
  },
  {
    id: 'C5',
    name: 'embeddings (v2 feed half)',
    derivedFrom: ['embeddings/vector-sync.js EMBEDDING_KEYS_TABLE + readKeyEntryPayload'],
    tables: c5Tables,
    pinned: ['embedding_keys.origin_instance_id'],
    fenced: null,
  },
  {
    id: 'C6',
    name: 'tombstones / watermarks / version vectors',
    derivedFrom: ['the brain_*_vv / brain_row_clock / conversation_vv tables C1 and C2 carry'],
    tables: c6Tables,
    pinned: [],
    fenced: null,
  },
  {
    id: 'C7',
    name: 'join / member transfer',
    derivedFrom: ['the whole brain file, i.e. every table the class source inventories'],
    tables: c7Tables,
    pinned: [],
    fenced: {
      reason: FENCE_JOIN_REASON(),
    },
  },
]);

function FENCE_JOIN_REASON() {
  return 'The join / member-transfer channel copies the whole brain file un-translated '
    + '(brain-join.js:513 INSERT OR REPLACE on the clock row, :620 INSERT OR IGNORE on content rows, '
    + ':627 vectors merged by _mergeVector, called :741), so EVERY class above crosses, '
    + 'including kv_store.key (kv-key), which the allow-list does not cover and for which the window '
    + 'offers no resolution. The channel is refused on both sides with a named code while a '
    + 'window is open; per-column reconciliation with the translator is possible only for its '
    + 'deny-listed classes (the allow-listed ones would be translated, which is exactly what the '
    + 'fence forbids).';
}

/** The reason one class carries when it is declared rather than translated. */
const CLASS_REASONS = Object.freeze({
  tag: '`tag` rewrites every legacy spelling anywhere in the cell outside a KEEP span '
    + '(maps.js:125-157) -- many-to-one, and it rewrites owner prose; carried verbatim, never translated.',
  path: '`path` aliases can alias (maps.js:225-253), so the rewrite is not lossless; '
    + 'carried verbatim (whether any reader acts on the value is still an open question).',
  'mcp-tokens': '`mcp-tokens` reports partial/url-or-path/bare-server-name '
    + '(maps.js:421-509) -- its own authors recorded that a cell already holding the target token is '
    + 'indistinguishable from a translated one; carried verbatim.',
  'kv-key': '`kv-key` IS a row key (kv_store.key, PRIMARY KEY): the window has no '
    + 'safe resolution to offer (kv-collision.js covers this class and only this class) and refuses '
    + 'it with no override at all.',
  json: 'The class source nests `path` sub-classes under this column (its `paths` map), so '
    + 'the envelope holds brand-classed VALUES; path aliases are not lossless, so the envelope is '
    + 'carried verbatim.',
  semantic: 'The prose inventory names this column as crossing, and the class source classes it `semantic` -- not '
    + 'brand-bearing, so the translator copies it. Declared so the crossing set is explicit rather '
    + 'than implied.',
  identity: 'Carried by this channel with its value translated (identity is on the allow-list).',
});

/** A per-entry reason, where the class reason would mislead (an allow-listed class held back, or a
 *  column the prose inventory and the class source disagree about). `channel|table.column`. */
const REASON_OVERRIDES = new Map([
  ['memories.source_id',
    'PROVISIONAL (open key-pair question): `slug-prefix` is on the allow-list, but this column sits in '
    + 'CREATE UNIQUE INDEX idx_memories_source_unique (brain.js:962,:1004) and is HELD BACK '
    + '(DECLARED_VERBATIM) until the key-pair question is resolved; the translator cannot express that '
    + 'hold-back itself, so no caller may hand this column to translateRow while the question is open.'],
  ['conversation_ingest_cursor_v2.source_id',
    'The value is the synthesized `peer-sync:<origin>:<session>` cursor id '
    + '(conversation-sync.js:59,:499). The `slug-prefix` rule matches only a LEADING '
    + '`<legacy-slug>:`; a real value does not start with the slug, so the rule is a no-op on it. '
    + 'Declared verbatim, and asserted byte-identical below -- a translator that assumed otherwise '
    + 'would pass while translating nothing.'],
  ['embedding_keys.origin_instance_id',
    'The prose inventory classes this identity; the CLASS SOURCE classes it `semantic`, so the translator '
    + 'copies it and this manifest may not declare a translation for it. Recorded rather than resolved: '
    + 'the origin must be translated before the localId comparison (vector-sync.js:468-480), '
    + 'which needs a class this entry does not have.'],
  ['conversation_item_clock.origin_instance_id',
    'The prose inventory classes this identity (and its own note says "no-op -- origins are ctm-*"); the class '
    + 'source classes it `semantic`. Recorded, not resolved: a ctm-* origin carries no brand token, '
    + 'which is why the two readings do not disagree in practice.'],
]);

// ─────────────────────────────────────────────────────────────────────────────
// Assembly
// ─────────────────────────────────────────────────────────────────────────────

const entryKey = (entry) => `${entry.channel}|${entry.table}.${entry.column}`;

function dispositionFor(channel, table, column, klass) {
  if (channel.fenced) return 'fenced';
  if (DECLARED_VERBATIM.has(`${table}.${column}`)) return 'verbatim';
  return translatorVerdict(table, column, klass) === 'translate' ? 'translate' : 'verbatim';
}

/** The reviewer's note for one entry, when the reason alone would hide something (a provisional key,
 *  a synthesized id, an unresolved class disagreement). */
const NOTES = new Map([
  ['memories.source',
    'PROVISIONAL pending the key-pair question: memories.source and memories.source_id sit in '
    + 'CREATE UNIQUE INDEX idx_memories_source_unique ON memories(source, source_id) '
    + '(brain.js:962,:1004), so the key invariant ("every brand-classed column in a key is on the allow-list") is '
    + 'violated by the brain member plane itself. Both are declared verbatim until the EM\'s '
    + 'reachability measurement lands; neither is declared translate.'],
  ['memories.source_id',
    'PROVISIONAL pending the key-pair question: this column and memories.source sit in '
    + 'CREATE UNIQUE INDEX idx_memories_source_unique (brain.js:962,:1004), so the key invariant ("every '
    + 'brand-classed column in a key is on the allow-list") is violated by the brain member plane, and '
    + 'the window cannot open for C1 until the EM\'s reachability measurement lands.'],
  ['conversation_ingest_cursor_v2.source_id',
    'The synthesized id must be byte-identical through the leg, and the '
    + '`slug-prefix` rule is a no-op on it, so a translator that assumed otherwise would pass while '
    + 'translating nothing.'],
  ['conversation_item_clock.origin_instance_id',
    'The prose inventory classes this identity and notes it is a no-op (origins are ctm-*); the class source classes '
    + 'it `semantic`. The two readings agree in practice -- a ctm-* origin carries no brand token -- so '
    + 'the disagreement is recorded, not resolved.'],
  ['embedding_keys.origin_instance_id',
    'The prose inventory classes this identity; the class source classes it `semantic`, so the translator '
    + 'copies it and this manifest may not declare a translation for it. Recorded rather than resolved: '
    + 'the origin must be translated before the localId comparison (vector-sync.js:468-480), '
    + 'which needs a class this entry does not have.'],
  ['envelope.originInstanceId',
    'C3 sends `originInstanceId` in the upload envelope (population-data.js _ownUpload → '
    + 'native.ownUploadBody), the sender\'s own brain origin id -- the identity-classed value one step '
    + 'removed from its stored column. An envelope field, not a table column.'],
]);

function reasonFor(channel, table, column, klass, disposition) {
  if (disposition === 'fenced') return channel.fenced.reason;
  const override = REASON_OVERRIDES.get(`${table}.${column}`);
  if (override) return override;
  const reason = CLASS_REASONS[klass];
  if (!reason) throw new Error(`${channel.id} ${table}.${column}: no declared reason for class ${klass}`);
  return reason;
}

function noteFor(table, column) {
  return NOTES.get(`${table}.${column}`);
}

/** One manifest entry, or null when the column is brand-classed by neither the translator nor a
 *  nested class-source declaration. */
function entryFor(channel, table, column) {
  const declaration = classOf(table, column);
  if (!isBrandClassed(table, column, declaration)) return null;
  const disposition = dispositionFor(channel, table, column, declaration.klass);
  const entry = {
    channel: channel.id,
    table,
    column,
    klass: declaration.klass,
    disposition,
    reason: reasonFor(channel, table, column, declaration.klass, disposition),
  };
  const note = noteFor(table, column);
  if (note !== undefined) entry.note = note;
  return entry;
}

/** One pinned entry: the prose inventory names the value as crossing, so it is declared even where the class source
 *  does not class it brand-bearing. */
function pinnedEntry(channel, id) {
  const [table, column] = id.split('.');
  const pin = NAMED_CROSSINGS.get(id);
  assert.ok(pin, `${id} is pinned but carries no NAMED_CROSSINGS entry saying where its class comes from`);
  const declaration = classOf(...pin.klassFrom);
  const disposition = dispositionFor(channel, table, column, declaration.klass);
  const note = noteFor(table, column);
  assert.ok(note, `${id}: a pinned entry must say why it is declared (the prose inventory versus the class source)`);
  return {
    channel: channel.id,
    table,
    column,
    klass: declaration.klass,
    disposition,
    reason: reasonFor(channel, table, column, declaration.klass, disposition),
    note,
  };
}

/** The manifest, exactly as it is checked in. */
function deriveManifest() {
  const channels = [];
  const columns = [];
  for (const channel of CHANNEL_DECLARATIONS) {
    channels.push({
      id: channel.id,
      name: channel.name,
      derivedFrom: [...channel.derivedFrom],
      fenced: channel.fenced ? { reason: channel.fenced.reason } : null,
    });
    const emitted = new Set();
    for (const table of channel.tables()) {
      for (const column of [...(CLASS_BY_TABLE.get(table) || new Map()).keys()].sort()) {
        const entry = entryFor(channel, table, column);
        if (!entry) continue;
        emitted.add(`${entry.table}.${entry.column}`);
        columns.push(entry);
      }
    }
    // A pinned id the table loop ALREADY derived is skipped. `pinned` exists for the crossings the loop
    // cannot reach; a class change can move one INTO the loop, and emitting it from both places puts a
    // duplicate row in the ratchet and desynchronises it from the file's own key set -- a state the
    // diff below (keyed by `channel|table.column`, so a Map) cannot even report.
    for (const id of channel.pinned) {
      if (emitted.has(id)) continue;
      columns.push(pinnedEntry(channel, id));
    }
  }
  return { schema: 1, classSource: CLASS_SOURCE_REL, channels, columns };
}

/** The channel's read-set, for the non-empty assertions below. */
function readSetFor(id) {
  const channel = CHANNEL_DECLARATIONS.find((candidate) => candidate.id === id);
  assert.ok(channel, `unknown channel ${id}`);
  return channel.tables();
}

// ─────────────────────────────────────────────────────────────────────────────
// The diff
// ─────────────────────────────────────────────────────────────────────────────

function diffList(expectedLabel, expected, actualLabel, actual) {
  const id = (item) => (item.channel ? `${item.channel}|${item.table}.${item.column}` : item.id);
  const want = new Map(expected.map((item) => [id(item), item]));
  const have = new Map(actual.map((item) => [id(item), item]));
  const lines = [];
  for (const [key, item] of want) {
    const got = have.get(key);
    if (!got) lines.push(`missing from the ${actualLabel}: ${key} (${JSON.stringify(item)})`);
    else if (JSON.stringify(got) !== JSON.stringify(item)) {
      lines.push(`differs in the ${actualLabel}: ${key}\n    derived : ${JSON.stringify(item)}\n    checked : ${JSON.stringify(got)}`);
    }
  }
  for (const key of have.keys()) {
    if (!want.has(key)) lines.push(`in the ${actualLabel} but derived by nothing: ${key}`);
  }
  if (lines.length) lines.unshift(`${expectedLabel} vs ${actualLabel}: ${lines.length} difference(s)`);
  return lines;
}

// ─────────────────────────────────────────────────────────────────────────────
// The tests
// ─────────────────────────────────────────────────────────────────────────────

test('the checked-in manifest is exactly what its two sources derive', () => {
  const derived = deriveManifest();
  const checkedIn = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
  const lines = [
    ...diffList('derivation', derived.columns, MANIFEST_REL, checkedIn.columns || []),
    ...diffList('derivation', derived.channels, MANIFEST_REL, checkedIn.channels || []),
  ];
  assert.equal(lines.length, 0, `the crossing manifest is stale -- regenerate it in its own isolated commit:\n${lines.join('\n')}`);
  assert.deepEqual(checkedIn, derived, `${MANIFEST_REL} must equal its derivation exactly`);
});

test('every channel resolves to a non-empty read-set, and to columns or a named fence', () => {
  const derived = deriveManifest();
  assert.equal(derived.channels.length, 7, 'C1..C7');
  for (const channel of derived.channels) {
    // A channel that derives zero tables is a DERIVATION BUG, not a clean channel.
    assert.ok(readSetFor(channel.id).length > 0, `${channel.id}: zero tables derived -- a derivation bug`);
    const columns = derived.columns.filter((entry) => entry.channel === channel.id);
    assert.ok(
      columns.length > 0 || channel.fenced,
      `${channel.id}: no crossing column declared and no fence -- a derivation bug`,
    );
    if (channel.fenced) assert.ok(channel.fenced.reason.length > 40, `${channel.id}: a fence needs a reason`);
  }
  // C4's "nothing brand-classed crosses" claim is CHECKED here, not asserted in prose -- the
  // read-set is walked column by column and must yield no brand-classed column at all.
  const c4 = derived.channels.find((channel) => channel.id === 'C4');
  assert.ok(c4.fenced, 'C4 is the brand-only fence');
  const brandClassed = [];
  for (const table of readSetFor('C4')) {
    for (const column of (CLASS_BY_TABLE.get(table) || new Map()).keys()) {
      const declaration = classOf(table, column);
      if (isBrandClassed(table, column, declaration)) brandClassed.push(`${table}.${column}`);
    }
  }
  assert.deepEqual(brandClassed, [], 'the C4 tables must stay clean -- the fence is by brand alone');
  assert.equal(derived.columns.filter((entry) => entry.channel === 'C4').length, 0, 'C4 declares no crossing column');
});

test('every derived table and column is declared by the class source', () => {
  for (const channel of CHANNEL_DECLARATIONS) {
    for (const table of channel.tables()) {
      const columns = CLASS_BY_TABLE.get(table);
      assert.ok(columns, `${channel.id}: ${table} is in the read-set but the class source does not inventory it`);
      assert.ok(columns.size > 0, `${channel.id}: ${table} has no declared column`);
    }
  }
  for (const id of CHANNEL_DECLARATIONS.flatMap((channel) => channel.pinned)) {
    const pin = NAMED_CROSSINGS.get(id);
    assert.ok(pin, `${id} is pinned but carries no NAMED_CROSSINGS entry saying where its class comes from`);
    // The pinned class is read from the class source, never restated from prose.
    assert.equal(pin.klassFrom.length, 2, `${id}: klassFrom must name <table>.<column>`);
    assert.ok(classOf(...pin.klassFrom).klass, `${id}: the pinned class must resolve in the class source`);
    assert.ok(NOTES.has(id), `${id}: a pinned entry must say why it is declared (the prose inventory versus the class source)`);
  }
});

test('a whole-table class entry is never brand-classed (nothing hides outside the manifest)', () => {
  const markers = wholeTableClasses();
  assert.ok(markers.length > 0, 'the class source carries whole-table entries (the FTS/shadow tables)');
  for (const { table, klass } of markers) {
    // Asked of the TRANSLATOR, through a manifest that declares one probe column of that class: the
    // column inventory never names these tables, so this is the only way to ask.
    const verdict = translatorVerdict(table, '__probe__', klass, probeManifestFor(table, '__probe__', klass));
    assert.equal(
      verdict,
      'copy',
      `${table}: the class source declares the whole table \`${klass}\` -- a brand-classed whole-table entry cannot be declared per column, so it must not classify as ${verdict}`,
    );
  }
});

test('one disposition per crossing column, cross-checked against the translator', () => {
  const derived = deriveManifest();
  const allowList = windowApi.translationClasses(CLASS_SOURCE);
  for (const entry of derived.columns) {
    const id = entryKey(entry);
    assert.ok(['translate', 'verbatim', 'fenced'].includes(entry.disposition), `${id}: unknown disposition`);
    assert.ok(entry.reason && entry.reason.length > 20, `${id}: a declared disposition needs a reason`);
    const probe = entry.klass === 'identity' || entry.klass === 'slug-prefix' ? probeFor(entry.klass) : `${FROM_BRAND}-${LOW_ENTROPY_ID}`;
    const row = { [entry.column]: probe };
    const options = {
      fromBrand: FROM_BRAND,
      toBrand: TO_BRAND,
      manifest: declarationManifestFor(entry.table, entry.column, entry.klass),
    };
    const verdict = translatorVerdict(entry.table, entry.column, entry.klass, options.manifest);

    if (entry.disposition === 'translate') {
      assert.ok(allowList.includes(entry.klass), `${id}: translate requires a class on the allow-list`);
      const result = windowApi.translateRow('outbound', entry.table, row, options);
      assert.ok(result.ok, `${id}: the translator must accept a declared translate column (${result.reason})`);
      assert.ok(result.applied.length > 0, `${id}: the translator must actually rewrite the probe`);
      assert.notEqual(result.row[entry.column], probe, `${id}: the probe must be rewritten`);
      continue;
    }

    if (entry.disposition === 'verbatim') {
      if (verdict === 'brand-bearing') {
        const refused = windowApi.translateRow('outbound', entry.table, row, options);
        assert.equal(refused.ok, false, `${id}: a brand-bearing class off the allow-list refuses undeclared`);
        assert.equal(refused.code, 'brand_class_not_translatable', `${id}: refusal carries a named code`);
        const carried = windowApi.translateRow('outbound', entry.table, row, { ...options, carry: [entry.column] });
        assert.ok(carried.ok, `${id}: a declared verbatim column is carried (${carried.reason})`);
        assert.equal(carried.row[entry.column], probe, `${id}: carried BYTE-IDENTICAL`);
        assert.deepEqual(carried.carried, [entry.klass], `${id}: the carry is reported`);
        continue;
      }
      if (verdict === 'copy') {
        const copied = windowApi.translateRow('outbound', entry.table, row, options);
        assert.ok(copied.ok, `${id}: a non-brand-bearing class is copied (${copied.reason})`);
        assert.equal(copied.row[entry.column], probe, `${id}: copied byte-identical`);
        continue;
      }
      // verdict === 'translate': an allow-listed class deliberately held back. Only DECLARED_VERBATIM
      // may do that -- the translator itself has no carry that overrides an allow-listed class.
      assert.ok(
        DECLARED_VERBATIM.has(`${entry.table}.${entry.column}`),
        `${id}: an allow-listed class may only be declared verbatim from DECLARED_VERBATIM`,
      );
      continue;
    }

    // fenced
    if (verdict === 'brand-bearing') {
      const refused = windowApi.translateRow('outbound', entry.table, row, options);
      assert.equal(refused.ok, false, `${id}: a fenced deny-listed class must be refused`);
      if (entry.klass === windowApi.KEY_CLASS) {
        const forced = windowApi.translateRow('outbound', entry.table, row, { ...options, carry: [entry.column] });
        assert.equal(forced.ok, false, `${id}: the key class is refused WITH NO OVERRIDE (a row key has no safe resolution)`);
        assert.equal(forced.reason, 'key_column_class_not_translatable', `${id}: named as the key class`);
      }
      continue;
    }
    // An allow-listed (or copy) class is fenced by the CHANNEL, never by the translator: the fence is
    // the join channel's, so the channel must carry it.
    const channel = derived.channels.find((candidate) => candidate.id === entry.channel);
    assert.ok(channel.fenced, `${id}: a non-deny class can only be fenced by its CHANNEL`);
  }
});

test('the provisional memories key pair is declared verbatim, never translate', () => {
  const derived = deriveManifest();
  for (const column of ['source', 'source_id']) {
    const entry = derived.columns.find((item) => item.channel === 'C1' && item.table === 'memories' && item.column === column);
    assert.ok(entry, `C1 memories.${column} must be declared`);
    assert.equal(entry.disposition, 'verbatim', `memories.${column} is provisional`);
    assert.notEqual(entry.disposition, 'translate', 'the key pair is not settled: never translate');
    // The checked-in note spells the open item as it was recorded; that literal and this match change together.
    assert.match(entry.note, /PROVISIONAL pending the key-pair question/, 'the entry must be honest about what is unsettled');
  }
  const sourceId = derived.columns.find((item) => item.channel === 'C1' && item.table === 'memories' && item.column === 'source_id');
  assert.equal(sourceId.klass, 'slug-prefix', 'the class still comes from the class source (not from prose)');
});

test('C7 -- every crossing column of the join channel is fenced', () => {
  const derived = deriveManifest();
  const c7 = derived.columns.filter((entry) => entry.channel === 'C7');
  assert.ok(c7.length > 0, 'C7 crosses the whole brain file: its columns must be enumerated');
  for (const entry of c7) assert.equal(entry.disposition, 'fenced', `${entry.table}.${entry.column}`);
  assert.ok(c7.some((entry) => entry.klass === windowApi.KEY_CLASS && entry.table === 'kv_store'), 'kv_store.key is the key-class violation the fence exists for');
  assert.ok(
    derived.channels.find((channel) => channel.id === 'C7').fenced,
    'the channel itself carries the fence, so join is refused while a window is open',
  );
});

module.exports = { deriveManifest, readSetFor, MANIFEST_FILE };
