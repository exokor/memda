'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The two brand-spelled history hashes of the CTM database -- the SOURCE FINGERPRINT and the
// VISIBLE DIGEST (the product modules the layout table below resolves) -- are copied as written by the
// migration, while the oss export renames the label both are computed over. The migrated home then
// fails its own compatibility check (`activeCompatible`, memda-history-migrator-v2.js:252-258) and
// starts a fresh import generation from byte 0, which collides on conversation_projection_v2
// UNIQUE(session_id, position_key): a first-boot failure.
//
//   * the fix re-derives each stored hash under the CURRENT brand's label -- on the TARGET copy only,
//     and only after the LEGACY-label value recomputed from the ORIGINAL source file has matched the
//     stored one (the proof that nothing about the source changed). A mismatch is a count, not a
//     refusal: the product's own re-import logic handles it, exactly as before the switch.
//   * both labels are BUILT from ../lib/brand.js fields (stateDirId), never spelled: the export
//     renames the current side, so a literal would collapse the two labels into one.
//
// Driven the way tests/migrate-provider-keys.test.js drives the migrator: a real `runMigrate` over a
// SYNTHETIC home with the NON-identity brand pair the oss export produces, so the rename is observable
// (in tools the pair is the identity and every row would read `alreadyCurrent`). The source home is
// built twice: FLAT (everything under data/) and SPLIT (a 0-byte brain leftover under data/, the real
// brain under live-data/). The transcripts live both INSIDE the migrated home (the migrated copy is a
// NEW inode, so the re-derivation must read the copy) and OUTSIDE it (the same file the legacy build
// hashed).
//
// The product's own code is what judges the result: the fingerprint module is loaded with its label
// literal swapped to the export's label (`Module._compile`, as the provider-key test does), and the
// cutover module likewise (its private `_visibleDigest` is re-exported on the compiled copy).
//
// Safety: the fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there before
// the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/ctm-memda*),
// no real transcript (~/.claude/projects, ~/.codex/sessions), no service manager, no port and no
// network is touched. No test prints or asserts on a transcript's path or content.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { JOURNAL_SCHEMA } = require('../lib/migrate/journal');
const { readoptDataDir } = require('../lib/migrate/readopt');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const {
  sourceSchemeLabel, cutoverDigestLabel, sourceFingerprintDigest, visibleDigest, TABLES,
} = require('../lib/migrate/history-fingerprints');
const { tmpDir } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8');
const FILE_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8');

// The NON-identity brand pair (the export's), built as tests/migrate-provider-keys.test.js builds it:
// the export renames CURRENT, never LEGACY.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = {
  ...CURRENT,
  homeDirName: exportSpelling(CURRENT.homeDirName),
  stateDirId: exportSpelling(CURRENT.stateDirId),
  spellings: EXPORT_SPELLINGS,
  brainDbFile: exportSpelling(CURRENT.brainDbFile),
  brainIdentityFile: exportSpelling(CURRENT.brainIdentityFile),
};
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

// The two labels, per side, as this module's own builders spell them (the pair the MIGRATOR is given).
const LEGACY_SCHEME = sourceSchemeLabel(BRAND, 'legacy');
const CURRENT_SCHEME = sourceSchemeLabel(BRAND, 'current');
const LEGACY_DIGEST_LABEL = cutoverDigestLabel(BRAND, 'legacy');
const CURRENT_DIGEST_LABEL = cutoverDigestLabel(BRAND, 'current');
assert.notEqual(LEGACY_SCHEME, CURRENT_SCHEME, 'the export pair must not collapse the two labels');

// The committed manifests as the export leaves them: the TEXT renamed through the same spelling map
// (index.js consumes the manifest exactly as read).
function exportManifests() {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
  const map = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_SPELLINGS[i]]));
  return {
    columns: JSON.parse(COLUMN_TEXT.replace(re, (m) => map.get(m))),
    files: JSON.parse(FILE_TEXT.replace(re, (m) => map.get(m))),
  };
}
const MANIFESTS = exportManifests();

// The CTM database's file name carries no brand spelling, so the export never renames it.
const CTM_DB = 'task-manager.db';

// The synthetic session ids and the invented transcript bodies (never a real one).
const SESSIONS = {
  inside: { sessionId: 's-inside', sourceId: 'example:inside' },
  outside: { sessionId: 's-outside', sourceId: 'example:outside' },
  changed: { sessionId: 's-changed', sourceId: 'example:changed' },
  missing: { sessionId: 's-missing', sourceId: 'example:missing' },
};
const TRANSCRIPTS = {
  inside: '{"type":"example","text":"inside fixture line one"}\n',
  outside: '{"type":"example","text":"outside fixture line two"}\n',
  changed: '{"type":"example","text":"changed fixture line three"}\n',
  changedAfter: '{"type":"example","text":"the file was rewritten AFTER the fingerprint was taken"}\n',
};

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// The journal the run that produced a copy left behind: the migrator's own schema, plus the one field
// readopt reads the ORIGINAL home out of (`from`).
const writeJournal = (root, f) => write(path.join(root, 'migrate', 'journal.json'),
  `${JSON.stringify({ schema: JOURNAL_SCHEMA, steps: [], from: f.sourceRoot, home: f.home })}\n`);

// One manifest-declared table, created with exactly the manifest's columns (a column the manifest lacks
// is the only thing that can be unclassified), every column TEXT so a BLOB rides through as bytes.
function manifestTable(db, dbFile, table) {
  const columns = Object.keys(MANIFESTS.columns.dbs[dbFile].tables[table]);
  db.exec(`CREATE TABLE ${table} (${columns.map((name) => `"${name}" TEXT`).join(', ')})`);
  return columns;
}

function insert(db, table, values) {
  const columns = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
    .run(...columns.map((c) => values[c]));
}

// The columns of one table, filled with NULLs and then overridden: the manifest has too many columns
// for a positional list, and every NOT NULL column of the fixture's DDL is a plain TEXT one.
function row(dbFile, table, values) {
  const columns = Object.keys(MANIFESTS.columns.dbs[dbFile].tables[table]);
  return { ...Object.fromEntries(columns.map((name) => [name, null])), ...values };
}

// The stage rows a visible digest is taken over: two rows, in the product's own (position_key,
// stable_key) order, with byte content hashes.
function stageRowsFor(sessionId, generation) {
  return [
    { session_id: sessionId, import_generation: generation, stable_key: 'k-a', position_key: 'p-1', content_hash: Buffer.from('fixture-hash-a', 'utf8') },
    { session_id: sessionId, import_generation: generation, stable_key: 'k-b', position_key: 'p-2', content_hash: Buffer.from('fixture-hash-b', 'utf8') },
  ];
}

// A synthetic legacy home in one of the two real layouts, with a CTM database whose cutover rows carry
// fingerprints/digests computed the LEGACY way from synthetic files:
//
//   inside   a transcript INSIDE the home (the migration copies it; the copy is a new inode)
//   outside  a transcript outside the home (the migration leaves it where it is)
//   changed  a transcript rewritten AFTER its fingerprint was taken
//   missing  a path that never existed
function fixture(t, { layout = 'flat' } = {}) {
  const base = tmpDir(t, 'migrate-history-fingerprints-');
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const brainDir = layout === 'split' ? path.join(sourceRoot, 'live-data') : dataDir;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  // The synthetic transcripts. Every path is under the fixture root (asserted above), never a real one.
  const files = {
    inside: path.join(sourceRoot, 'sessions', 'inside.jsonl'),
    outside: path.join(base, 'outside', 'transcripts', 'outside.jsonl'),
    changed: path.join(sourceRoot, 'sessions', 'changed.jsonl'),
    missing: path.join(base, 'gone', 'transcripts', 'gone.jsonl'),
  };
  write(files.inside, TRANSCRIPTS.inside);
  write(files.outside, TRANSCRIPTS.outside);
  write(files.changed, TRANSCRIPTS.changed);

  // The brain: non-empty (a 0-byte file is not a brain), with one manifest-declared table.
  const brainPath = path.join(brainDir, LEGACY.brainDbFile);
  if (layout === 'split') fs.writeFileSync(path.join(dataDir, LEGACY.brainDbFile), '');
  const brain = new DatabaseSync(brainPath);
  // The manifest is keyed by CURRENT names (the exported ones); the FILE on disk keeps the legacy name.
  manifestTable(brain, EXPORT_CURRENT.brainDbFile, 'memories');
  insert(brain, 'memories', { id: 'm1', source: 'example-source', subject: 'note', content: 'a plain note' });
  brain.close();
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');

  // The CTM database, in the walked data dir for BOTH layouts (the split layout only moves the brain).
  const ctm = new DatabaseSync(path.join(dataDir, CTM_DB));
  for (const table of [TABLES.cutover, TABLES.stage, TABLES.cursor, TABLES.generation]) manifestTable(ctm, CTM_DB, table);
  const legacy = (file) => sourceFingerprintDigest(LEGACY_SCHEME, file, fs);
  const cutover = {
    inside: row(CTM_DB, TABLES.cutover, {
      session_id: SESSIONS.inside.sessionId, source_id: SESSIONS.inside.sourceId, state: 'active',
      import_generation: 1, import_source_fingerprint: legacy(files.inside), verified_source_fingerprint: legacy(files.inside),
      verified_visible_digest: visibleDigest(LEGACY_DIGEST_LABEL, stageRowsFor(SESSIONS.inside.sessionId, 1)),
      source_path: files.inside, updated_at_ms: 1,
    }),
    outside: row(CTM_DB, TABLES.cutover, {
      session_id: SESSIONS.outside.sessionId, source_id: SESSIONS.outside.sourceId, state: 'active',
      import_generation: 1, import_source_fingerprint: legacy(files.outside), verified_source_fingerprint: legacy(files.outside),
      // A digest no generation can produce: the repair must leave it and count it unmatched.
      verified_visible_digest: crypto.createHash('sha256').update('not-a-visible-digest').digest('hex'),
      source_path: files.outside, updated_at_ms: 1,
    }),
    // The file was rewritten after the fingerprint was taken: the legacy recompute no longer matches.
    changed: row(CTM_DB, TABLES.cutover, {
      session_id: SESSIONS.changed.sessionId, source_id: SESSIONS.changed.sourceId, state: 'active',
      import_generation: 1, import_source_fingerprint: legacy(files.changed), verified_source_fingerprint: legacy(files.changed),
      source_path: files.changed, updated_at_ms: 1,
    }),
    missing: row(CTM_DB, TABLES.cutover, {
      session_id: SESSIONS.missing.sessionId, source_id: SESSIONS.missing.sourceId, state: 'active',
      import_generation: 1, import_source_fingerprint: crypto.createHash('sha256').update('a-fingerprint-of-a-file-that-is-gone').digest('hex'),
      verified_source_fingerprint: crypto.createHash('sha256').update('a-fingerprint-of-a-file-that-is-gone').digest('hex'),
      source_path: files.missing, updated_at_ms: 1,
    }),
  };
  for (const values of Object.values(cutover)) insert(ctm, TABLES.cutover, values);
  for (const stageRow of stageRowsFor(SESSIONS.inside.sessionId, 1)) insert(ctm, TABLES.stage, row(CTM_DB, TABLES.stage, stageRow));
  // The cursor (keyed by source_id) and the session's generation row: the same observed fingerprint.
  insert(ctm, TABLES.cursor, row(CTM_DB, TABLES.cursor, {
    source_id: SESSIONS.inside.sourceId, provider: 'example', source_fingerprint: cutover.inside.import_source_fingerprint,
    byte_offset: 0, source_size: 0, parser_version: 1, accepted_digest: Buffer.from('fixture-accepted', 'utf8'), updated_at_ms: 1,
  }));
  insert(ctm, TABLES.generation, row(CTM_DB, TABLES.generation, {
    session_id: SESSIONS.inside.sessionId, generation: 2, source_id: SESSIONS.inside.sourceId,
    source_fingerprint: cutover.inside.import_source_fingerprint, parser_version: 1, updated_at_ms: 1,
  }));
  ctm.close();

  // Only NOW is the changed transcript rewritten: the fingerprint above is of the file as it was.
  write(files.changed, TRANSCRIPTS.changedAfter);

  return { base, fromHome, toHome, sourceRoot, dataDir, brainDir, files, from: sourceRoot, home: toHome };
}

const targetRoot = (f) => path.join(f.toHome, EXPORT_CURRENT.homeDirName);
const targetDataDir = (f) => path.join(targetRoot(f), 'data');
// The migrated copy of an in-home transcript: the same relative path under the target install root,
// with the CURRENT brand's home dir name.
const migratedCopy = (f, file) => path.join(targetRoot(f), path.relative(f.sourceRoot, file));

function readRows(file, sql, params = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

// The PRODUCT's own modules, with their brand-spelled label literals swapped to the export's current
// label -- the thing the exported build really computes with. The files are found through the repo's
// own layout table (tools/lib-repo-layout.js: `packages/ctm` in the export, the tools directory name
// here), never through a spelled-out project path, and read + compiled by name (the dynamic-require
// lint rejects a specifier that is not a literal).
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');
const PRODUCT_LIB = path.join(REPO_ROOT, projectDirs(REPO_ROOT).ctm, 'lib');
const FINGERPRINT_MODULE = path.join(PRODUCT_LIB, 'memda-history-source-fingerprint.js');
const CUTOVER_MODULE = path.join(PRODUCT_LIB, 'memda-history-cutover-v2.js');

// The label literal the PRODUCT module in THIS tree spells: the export renames the product source as it
// renames everything else, so the module carries the tree's OWN CURRENT brand label. Read from brand.js
// (`CURRENT.stateDirId`, never a literal) and swapped to the label under test.
const productLabel = (suffix) => `${CURRENT.stateDirId}${suffix}`;

function productFingerprints() {
  const file = FINGERPRINT_MODULE;
  const source = fs.readFileSync(file, 'utf8');
  const productLiteral = productLabel('-history-source-v3');
  assert.ok(source.includes(productLiteral), 'the product module must spell this tree\'s current label literal');
  const mod = new Module(file, null);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(source.split(productLiteral).join(CURRENT_SCHEME), file);
  return mod.exports;
}

function productCutoverDigest() {
  const file = CUTOVER_MODULE;
  const source = fs.readFileSync(file, 'utf8');
  const productLiteral = productLabel('-history-cutover-v2');
  assert.ok(source.includes(productLiteral), 'the product module must spell this tree\'s current digest literal');
  // `_visibleDigest` is module-private; the compiled copy re-exports it, so the digest under test is
  // computed by the product's own code and not by a second implementation in this file.
  const swapped = source.split(productLiteral).join(CURRENT_DIGEST_LABEL)
    + '\nmodule.exports.__visibleDigest = _visibleDigest;\n';
  const mod = new Module(file, null);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(swapped, file);
  assert.equal(typeof mod.exports.__visibleDigest, 'function');
  return mod.exports.__visibleDigest;
}

// The product's fingerprint module with its literal swapped to the LEGACY label: what the legacy build
// stored (used to build the fixture's own expectations independently of ../lib/migrate).
async function productFingerprintWithLabel(file, label) {
  const moduleFile = FINGERPRINT_MODULE;
  const source = fs.readFileSync(moduleFile, 'utf8');
  const productLiteral = productLabel('-history-source-v3');
  const mod = new Module(moduleFile, null);
  mod.filename = moduleFile;
  mod.paths = Module._nodeModulePaths(path.dirname(moduleFile));
  mod._compile(source.split(productLiteral).join(label), moduleFile);
  return mod.exports.fingerprintMemdaHistorySourceV2(file);
}

// ---- the module's own contract ---------------------------------------------------------------------

test('the two labels are built from brand.js fields, differ under the export pair, and no literal is pinned', () => {
  assert.equal(LEGACY_SCHEME, `${LEGACY.stateDirId}${'-history-source-v3'}`);
  assert.equal(CURRENT_SCHEME, `${EXPORT_CURRENT.stateDirId}${'-history-source-v3'}`);
  assert.equal(cutoverDigestLabel(BRAND, 'legacy'), `${LEGACY.stateDirId}${'-history-cutover-v2'}`);
  assert.equal(cutoverDigestLabel(BRAND, 'current'), `${EXPORT_CURRENT.stateDirId}${'-history-cutover-v2'}`);
  // The two labels collapse into one under an IDENTITY brand pair (legacy and current the same side),
  // which is why a same-brand run reads `alreadyCurrent`. The pair is built here FROM the map rather
  // than read off the layout: this tree ships the identity, the export ships the non-identity pair, and
  // the assertion has to hold in both.
  const identity = { legacy: LEGACY, current: LEGACY };
  assert.equal(sourceSchemeLabel(identity, 'legacy'), sourceSchemeLabel(identity, 'current'));
  assert.equal(cutoverDigestLabel(identity, 'legacy'), cutoverDigestLabel(identity, 'current'));

  // No brand-spelled label spelled as a string/template LITERAL in either module: the export would
  // rename it and the legacy label would stop matching what the legacy build stored. (A comment naming
  // the product's own module file is not a label.)
  for (const name of ['history-fingerprints.js', 'target-repairs.js']) {
    const source = fs.readFileSync(path.join(MIGRATE_DIR, name), 'utf8');
    for (const slug of [LEGACY.stateDirId, EXPORT_CURRENT.stateDirId]) {
      for (const suffix of ['-history-source-v3', '-history-cutover-v2']) {
        const literal = new RegExp(`['"\`]${slug}${suffix}['"\`]`);
        assert.equal(literal.test(source), false, `${name} pins the literal label "${slug}${suffix}"`);
      }
    }
  }
});

test('the re-derived source fingerprint is the product’s own, byte for byte', async () => {
  const file = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-hf-digest-'))), 'example.jsonl');
  fs.writeFileSync(file, `${TRANSCRIPTS.inside}${'x'.repeat(70 * 1024)}`);
  try {
    for (const [label, scheme] of [['legacy', LEGACY_SCHEME], ['current', CURRENT_SCHEME]]) {
      const mine = sourceFingerprintDigest(scheme, file, fs);
      const theirs = await productFingerprintWithLabel(file, label === 'legacy' ? LEGACY_SCHEME : CURRENT_SCHEME);
      assert.equal(mine, theirs.fingerprint, `the ${label}-label fingerprint must be the product's own`);
    }
    // The label really is part of the hash: the same file, two labels, two values.
    assert.notEqual(sourceFingerprintDigest(LEGACY_SCHEME, file, fs), sourceFingerprintDigest(CURRENT_SCHEME, file, fs));
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

// ---- the apply path, both layouts ------------------------------------------------------------------

for (const layout of ['flat', 'split']) {
  test(`${layout} layout: the stored hashes are re-derived under the current label, and the product agrees`, async (t) => {
    const f = fixture(t, { layout });
    const logs = [];
    const result = await runMigrate({ from: f.from, home: f.home, brand: BRAND, manifests: MANIFESTS, log: (line) => logs.push(line) });

    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    assert.equal(result.verify.ok, true, 'verify-dbs still passes: the repair runs after it');

    // (a) the counts: four cutover cells for the two healthy transcripts, their cursor/generation twins,
    // the changed source and the missing one; the in-home transcript's digest was re-derived, the
    // outside one's stored digest matches no generation.
    assert.deepEqual(result.historyFingerprints, {
      rows: 10, recomputed: 6, alreadyCurrent: 0, sourceChanged: 2, sourceMissing: 2,
      visible: { rows: 2, recomputed: 1, alreadyCurrent: 0, unmatched: 1 },
    });
    assert.deepEqual(result.journal.historyFingerprints, result.historyFingerprints);
    assert.equal(logs.join('\n').includes('history_fingerprints rows=10 recomputed=6 alreadyCurrent=0 sourceChanged=2 sourceMissing=2'), true);
    assert.equal(logs.join('\n').includes('visible_digests rows=2 recomputed=1 alreadyCurrent=0 unmatched=1'), true);

    // (b) the product's own check on the TARGET copy says compatible: the fingerprint of the file the
    // migrated build reads equals the stored value, for the copy of the in-home transcript (a NEW inode)
    // and for the outside transcript (the very same file).
    const product = productFingerprints();
    const targetCtm = path.join(targetDataDir(f), CTM_DB);
    const rows = new Map(readRows(targetCtm, `SELECT session_id, import_source_fingerprint, verified_source_fingerprint, verified_visible_digest FROM ${TABLES.cutover}`)
      .map((r) => [r.session_id, r]));
    for (const [name, file] of [['inside', migratedCopy(f, f.files.inside)], ['outside', f.files.outside]]) {
      const observed = await product.fingerprintMemdaHistorySourceV2(file);
      const row = rows.get(SESSIONS[name].sessionId);
      assert.equal(row.import_source_fingerprint, observed.fingerprint, `${name}: import_source_fingerprint is current`);
      assert.equal(row.verified_source_fingerprint, observed.fingerprint, `${name}: verified_source_fingerprint is current`);
    }
    const cursor = readRows(targetCtm, `SELECT source_fingerprint FROM ${TABLES.cursor} WHERE source_id = ?`, [SESSIONS.inside.sourceId]);
    assert.equal(cursor.length, 1);
    assert.equal(cursor[0].source_fingerprint, (await product.fingerprintMemdaHistorySourceV2(migratedCopy(f, f.files.inside))).fingerprint);
    const generation = readRows(targetCtm, `SELECT source_fingerprint FROM ${TABLES.generation} WHERE session_id = ?`, [SESSIONS.inside.sessionId]);
    assert.equal(generation.length, 1);
    assert.equal(generation[0].source_fingerprint, cursor[0].source_fingerprint);

    // ... and the copy really is a different inode, so the value could not have been copied from the
    // original file's fingerprint.
    assert.notEqual(fs.statSync(migratedCopy(f, f.files.inside)).ino, fs.statSync(f.files.inside).ino);
    assert.notEqual(rows.get(SESSIONS.inside.sessionId).import_source_fingerprint, sourceFingerprintDigest(LEGACY_SCHEME, f.files.inside, fs));

    // (c) the visible digest, through the product's own `_visibleDigest` over the migrated stage rows.
    const productDigest = productCutoverDigest();
    const stage = readRows(targetCtm, `SELECT stable_key,content_hash,position_key FROM ${TABLES.stage} WHERE session_id = ? ORDER BY position_key,stable_key`, [SESSIONS.inside.sessionId]);
    assert.equal(stage.length, 2, 'the staged generation rode through the migration');
    assert.equal(rows.get(SESSIONS.inside.sessionId).verified_visible_digest, productDigest(stage));

    // (d) the two rows whose source the legacy build can no longer confirm are byte-identical, and the
    // unmatched digest too: a mismatch is data, never a rewrite.
    const sourceRows = new Map(readRows(path.join(f.dataDir, CTM_DB), `SELECT session_id, import_source_fingerprint, verified_source_fingerprint, verified_visible_digest FROM ${TABLES.cutover}`)
      .map((r) => [r.session_id, r]));
    for (const name of ['changed', 'missing']) {
      const before = sourceRows.get(SESSIONS[name].sessionId);
      const after = rows.get(SESSIONS[name].sessionId);
      assert.equal(after.import_source_fingerprint, before.import_source_fingerprint, `${name}: left byte-identical`);
      assert.equal(after.verified_source_fingerprint, before.verified_source_fingerprint, `${name}: left byte-identical`);
    }
    assert.equal(rows.get(SESSIONS.outside.sessionId).verified_visible_digest, sourceRows.get(SESSIONS.outside.sessionId).verified_visible_digest);

    // (e) nothing that reports carries a transcript path or a transcript's bytes.
    const reported = `${logs.join('\n')}\n${fs.readFileSync(path.join(targetRoot(f), 'migrate', 'journal.json'), 'utf8')}\n${JSON.stringify(result)}`;
    for (const file of Object.values(f.files)) assert.equal(reported.includes(file), false, 'a report must never carry a transcript path');
    for (const body of [TRANSCRIPTS.inside, TRANSCRIPTS.outside, TRANSCRIPTS.changedAfter]) {
      assert.equal(reported.includes(body.trim()), false, 'a report must never carry a transcript line');
    }
  });
}

// ---- what the repair does with a home that has nothing to repair ------------------------------------

test('a home whose database has no fingerprint row at all is nothing to do, not a refusal', async (t) => {
  const f = fixture(t);
  const db = new DatabaseSync(path.join(f.dataDir, CTM_DB));
  db.exec(`DELETE FROM ${TABLES.cutover}; DELETE FROM ${TABLES.cursor}; DELETE FROM ${TABLES.generation}; DELETE FROM ${TABLES.stage};`);
  db.close();
  const result = await runMigrate({ from: f.from, home: f.home, brand: BRAND, manifests: MANIFESTS, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.historyFingerprints, {
    rows: 0, recomputed: 0, alreadyCurrent: 0, sourceChanged: 0, sourceMissing: 0,
    visible: { rows: 0, recomputed: 0, alreadyCurrent: 0, unmatched: 0 },
  });
});

// ---- readopt (the in-place repair) ------------------------------------------------------------------

test('readopt re-derives the same hashes in place, and a second run is a no-op', async (t) => {
  const f = fixture(t);
  // An already-migrated copy: the CURRENT names, cells still computed under the LEGACY label, and the
  // journal the run that produced it left behind (which is where the ORIGINAL home is read from).
  const root = targetRoot(f);
  const dataDir = targetDataDir(f);
  fs.mkdirSync(dataDir, { recursive: true });
  const ctm = new DatabaseSync(path.join(dataDir, CTM_DB));
  for (const table of [TABLES.cutover, TABLES.stage, TABLES.cursor, TABLES.generation]) manifestTable(ctm, CTM_DB, table);
  const legacyInside = sourceFingerprintDigest(LEGACY_SCHEME, f.files.inside, fs);
  insert(ctm, TABLES.cutover, row(CTM_DB, TABLES.cutover, {
    session_id: SESSIONS.inside.sessionId, source_id: SESSIONS.inside.sourceId, state: 'active', import_generation: 1,
    import_source_fingerprint: legacyInside, verified_source_fingerprint: legacyInside,
    verified_visible_digest: visibleDigest(LEGACY_DIGEST_LABEL, stageRowsFor(SESSIONS.inside.sessionId, 1)),
    source_path: migratedCopy(f, f.files.inside), updated_at_ms: 1,
  }));
  for (const stageRow of stageRowsFor(SESSIONS.inside.sessionId, 1)) insert(ctm, TABLES.stage, row(CTM_DB, TABLES.stage, stageRow));
  insert(ctm, TABLES.cursor, row(CTM_DB, TABLES.cursor, {
    source_id: SESSIONS.inside.sourceId, provider: 'example', source_fingerprint: legacyInside,
    byte_offset: 0, source_size: 0, parser_version: 1, accepted_digest: Buffer.from('fixture-accepted', 'utf8'), updated_at_ms: 1,
  }));
  ctm.close();
  // The migrated copy of the transcript, and the journal that records the home it came from.
  write(migratedCopy(f, f.files.inside), TRANSCRIPTS.inside);
  writeJournal(root, f);

  const first = await readoptDataDir({ dataDir, brand: BRAND, fs });
  assert.equal(first.exitCode, 0, first.refusals.join('\n'));
  assert.deepEqual(first.historyFingerprints, {
    rows: 3, recomputed: 3, alreadyCurrent: 0, sourceChanged: 0, sourceMissing: 0,
    visible: { rows: 1, recomputed: 1, alreadyCurrent: 0, unmatched: 0 },
  });
  const afterFirst = fs.readFileSync(path.join(dataDir, CTM_DB));
  const rows = new Map(readRows(path.join(dataDir, CTM_DB), `SELECT session_id, import_source_fingerprint, verified_source_fingerprint, verified_visible_digest FROM ${TABLES.cutover}`)
    .map((r) => [r.session_id, r]));
  const product = productFingerprints();
  const observed = await product.fingerprintMemdaHistorySourceV2(migratedCopy(f, f.files.inside));
  assert.equal(rows.get(SESSIONS.inside.sessionId).import_source_fingerprint, observed.fingerprint);
  const stage = readRows(path.join(dataDir, CTM_DB), `SELECT stable_key,content_hash,position_key FROM ${TABLES.stage} WHERE session_id = ? ORDER BY position_key,stable_key`, [SESSIONS.inside.sessionId]);
  assert.equal(rows.get(SESSIONS.inside.sessionId).verified_visible_digest, productCutoverDigest()(stage));

  // A second run recomputes the same values and finds every cell already current: nothing is written.
  const second = await readoptDataDir({ dataDir, brand: BRAND, fs });
  assert.equal(second.exitCode, 0, second.refusals.join('\n'));
  assert.deepEqual(second.historyFingerprints, {
    rows: 3, recomputed: 0, alreadyCurrent: 3, sourceChanged: 0, sourceMissing: 0,
    visible: { rows: 1, recomputed: 0, alreadyCurrent: 1, unmatched: 0 },
  });
  assert.equal(fs.readFileSync(path.join(dataDir, CTM_DB)).equals(afterFirst), true, 'a second run rewrites nothing');
});

test('readopt without a journal leaves every row alone and reports it, writing nothing on a dry run', async (t) => {
  const f = fixture(t);
  const dataDir = targetDataDir(f);
  fs.mkdirSync(dataDir, { recursive: true });
  const ctm = new DatabaseSync(path.join(dataDir, CTM_DB));
  for (const table of [TABLES.cutover, TABLES.stage, TABLES.cursor, TABLES.generation]) manifestTable(ctm, CTM_DB, table);
  insert(ctm, TABLES.cutover, row(CTM_DB, TABLES.cutover, {
    session_id: SESSIONS.inside.sessionId, source_id: SESSIONS.inside.sourceId, state: 'active', import_generation: 1,
    import_source_fingerprint: sourceFingerprintDigest(LEGACY_SCHEME, f.files.inside, fs),
    verified_source_fingerprint: sourceFingerprintDigest(LEGACY_SCHEME, f.files.inside, fs),
    source_path: migratedCopy(f, f.files.inside), updated_at_ms: 1,
  }));
  ctm.close();
  write(migratedCopy(f, f.files.inside), TRANSCRIPTS.inside);
  const before = fs.readFileSync(path.join(dataDir, CTM_DB));

  // No journal: the ORIGINAL file cannot be resolved, so nothing may be rewritten on a guess.
  const result = await readoptDataDir({ dataDir, brand: BRAND, fs });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.historyFingerprints, {
    rows: 2, recomputed: 0, alreadyCurrent: 0, sourceChanged: 0, sourceMissing: 2,
    visible: { rows: 0, recomputed: 0, alreadyCurrent: 0, unmatched: 0 },
  });
  assert.equal(fs.readFileSync(path.join(dataDir, CTM_DB)).equals(before), true, 'an unprovable row is never rewritten');

  // A dry run reports the same counts and writes nothing either.
  writeJournal(targetRoot(f), f);
  const dry = await readoptDataDir({ dataDir, brand: BRAND, fs, dryRun: true });
  assert.equal(dry.exitCode, 0, dry.refusals.join('\n'));
  assert.deepEqual(dry.historyFingerprints, {
    rows: 2, recomputed: 2, alreadyCurrent: 0, sourceChanged: 0, sourceMissing: 0,
    visible: { rows: 0, recomputed: 0, alreadyCurrent: 0, unmatched: 0 },
  });
  assert.equal(fs.readFileSync(path.join(dataDir, CTM_DB)).equals(before), true, 'a dry run writes nothing');
});

