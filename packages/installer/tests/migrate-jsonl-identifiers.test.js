// @test-inputs: ../lib/migrate/files.js ../lib/migrate/file-classes.json ../lib/migrate/maps.js ../lib/brand.js
'use strict';

// The JSONL identifier fields in a migrated home (the review's items 2, 3 and 11b row 1).
//
// Two writers put brand-spelled IDENTIFIERS into a home's JSONL, and each is read back by name:
//
//   * the session transcripts (`<sessions dir>/<id>.jsonl`):
//     packages/ctm/lib/memda-transcript.js:262 `session_meta` and :359 `memda_part`, and
//     packages/agent/coding/transcript-writer.js:8,40 -- every record carries the version tag
//     `<slug>-jsonl-v1` and the provider tag `<slug>`. Read by
//     packages/agent/runtime/evaluation/session-transcripts.js:39 (`evt?.provider === '<legacy>'`) and
//     packages/ctm/lib/transcript-archiver.js:820.
//   * the session FILES (`<dataDir>/sessions/<projectSlug>/<id>.jsonl`):
//     packages/agent/session-files.js:110-119 writes them and :233 gives every record the brand OBJECT key
//     `<slug>` holding `{ schema: '<legacy>-session-v1', ... }`. Read by
//     packages/agent/runtime/evaluation/session-transcripts.js:38 (`evt?.memda?.schema === ...`).
//
// And one directory name that is brand-spelled and re-derived by the reader: the sessions tree's
// project-entry directory `__<slug>__` (packages/ctm/lib/memda-transcript.js:12,
// session-file-resolver.js:249), and the transcript archive's per-provider directory
// (`<data>/transcript-archive/<provider>`, packages/ctm/lib/transcript-archiver.js:172), whose
// name the archiver re-derives from a `provider` column the engine rewrites to the current tag.
//
// What the tests pin:
//   * the CLASS: every such JSONL file becomes its own `transform` entry (excluded from the parent's
//     byte copy), whatever depth it sits at (`sessions/*.jsonl`, `live-data/sessions/*.jsonl`,
//     `data/sessions/*.jsonl`, `data/sessions/*/*.jsonl`), while every other file of those trees
//     rides the copy untouched;
//   * the REWRITE: exactly the brand object KEY, that object's `schema` tag, and a top-level
//     `version`/`provider` TAG -- proven with the export brand pair;
//   * the REFUSAL to touch anything else: prose in a `provider` field, an application version, a
//     non-matching line, every other byte -- byte-equal; a non-JSON line is counted, never parsed;
//   * the DIRECTORIES: `__<legacy slug>__/` and `<legacy slug>/` move with the brand, their contents
//     carried exactly as they are;
//   * the RUN: a real runMigrate over the tree, its counts in the step result, and verify-files
//     passing afterwards.
//
// Every name and value is DERIVED from brand.js (LEGACY.stateDirId, LEGACY.spellings, renameSpelling),
// so no brand literal appears here and the same file is true in the oss export.
//
// Safety: every fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home, no real sessions dir, no service and no network.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { planFiles, applyFiles, runTransformer, formatJsonlIdentifiers, formatBrandDirs } = require('../lib/migrate/files');
const { readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// The NON-identity brand pair (the export's): the tools brand's spellings renamed the way the export
// renames source text. In the exported tree this equals the tree's own CURRENT; in tools it is what
// proves the rename.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const exportMaps = (fromHome, toHome) => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome, toHome });
const identityMaps = (fromHome, toHome) => createMaps({ legacy: LEGACY, current: { ...CURRENT, spellings: LEGACY.spellings }, fromHome, toHome });

// The brand identifiers, derived -- never literals.
const LEGACY_SLUG = LEGACY.stateDirId;                        // 'memda'
const CURRENT_SLUG = cur(LEGACY_SLUG);                        // 'memda' in the export
const LEGACY_VERSION = `${LEGACY_SLUG}-jsonl-v1`;             // 'memda-jsonl-v1'
const CURRENT_VERSION = cur(LEGACY_VERSION);
// 'memda-session-v1' (packages/agent/session-files.js:19): the legacy spelling at the index the export
// renames to the current brand's own.
const LEGACY_SCHEMA = `${LEGACY.spellings[8]}-session-v1`;
const CURRENT_SCHEMA = cur(LEGACY_SCHEMA);
const PROJECT_ENTRY = `__${LEGACY_SLUG}__`;                   // '__memda__'
const CURRENT_PROJECT_ENTRY = `__${CURRENT_SLUG}__`;
const APP_VERSION = '9.9.9-not-a-jsonl-tag';

// A transcript record: the version and provider TAGS (packages/agent/coding/transcript-writer.js:8,40).
const transcriptMeta = (sessionId, extra = {}) => JSON.stringify({
  type: 'session_meta', provider: LEGACY_SLUG, version: LEGACY_VERSION, sessionId, agentKind: '', uuid: `u-${sessionId}`, ...extra,
});
// A session-file record: the brand OBJECT KEY, the schema tag inside it, and an APPLICATION version
// (packages/agent/session-files.js:227-236) -- which must never be mistaken for a JSONL version tag.
const sessionFileRecord = (sessionId) => JSON.stringify({
  type: 'user', sessionId, version: APP_VERSION, uuid: `s-${sessionId}`,
  [LEGACY_SLUG]: { schema: LEGACY_SCHEMA, channel: 'ctm', projectSlug: 'example-project' },
});
// A line the format does not claim: prose holding the very same brand spelling (never rewritten).
const proseLine = (sessionId, text) => JSON.stringify({
  type: 'user_message', sessionId, uuid: `p-${sessionId}`, message: { role: 'user', content: [{ type: 'text', text }] },
});

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-jsonl-identifiers-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): the fixture root is under os.tmpdir() before the first write.
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const toHome = path.join(base, 'example-target');
  const fromHome = path.join(base, 'example-home');
  const srcRoot = path.join(fromHome, LEGACY.homeDirName);
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(path.join(srcRoot, 'data'), { recursive: true });
  const write = (rel, content) => {
    const file = path.join(srcRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  return { base, fromHome, toHome, srcRoot, write };
}

// ── the transformer ──────────────────────────────────────────────────────────────────────────────

test('the transform rewrites the identifier fields only, at their known positions', () => {
  const lines = [
    transcriptMeta('s1'),
    sessionFileRecord('s2'),
    proseLine('s3', `the word ${LEGACY_SLUG} in prose is not an identifier`),
    transcriptMeta('s4', { provider: `not-${LEGACY_SLUG}-prose here`, version: APP_VERSION }),
    '{ this line is not JSON at all',
    transcriptMeta('s5'),
    '',
  ];
  const source = `${lines.join('\n')}\n`;
  const out = runTransformer('session-meta-jsonl', source, exportMaps());
  assert.equal(out.meta.lines, 6, 'six non-empty lines were examined');
  assert.equal(out.meta.rewritten, 3, 'the two transcript headers and the session-file record');
  assert.equal(out.meta.unparsed, 1, 'the non-JSON line is counted and carried');

  const after = out.text.split('\n');
  assert.equal(after.length, lines.length + 1, 'no line is added or dropped');
  assert.ok(out.text.endsWith('\n'), 'the trailing newline is kept');

  // (1) the transcript header: both tags move, everything else stays where it was.
  const header = JSON.parse(after[0]);
  assert.equal(header.provider, CURRENT_SLUG);
  assert.equal(header.version, CURRENT_VERSION);
  assert.equal(header.sessionId, 's1');
  assert.equal(after[0].startsWith('{"type":"session_meta","provider"'), true, 'the key order is kept');

  // (2) the session file: the brand OBJECT key, its schema tag -- and NOT the application version.
  const sessionFile = JSON.parse(after[1]);
  assert.equal(Object.prototype.hasOwnProperty.call(sessionFile, CURRENT_SLUG), true, 'the brand key was renamed');
  assert.equal(Object.prototype.hasOwnProperty.call(sessionFile, LEGACY_SLUG), false);
  assert.equal(sessionFile[CURRENT_SLUG].schema, CURRENT_SCHEMA);
  assert.equal(sessionFile[CURRENT_SLUG].channel, 'ctm', 'the rest of the object is carried');
  assert.equal(sessionFile.version, APP_VERSION, 'an application version is not a JSONL version tag');
  assert.deepEqual(Object.keys(sessionFile), ['type', 'sessionId', 'version', 'uuid', CURRENT_SLUG], 'key positions are kept');

  // (3) prose and non-JSON lines: byte-identical.
  assert.equal(after[2], lines[2], 'a prose line keeps the brand spelling it came with');
  assert.equal(JSON.parse(after[3]).provider, `not-${LEGACY_SLUG}-prose here`, 'whitespace means prose');
  assert.equal(after[4], lines[4], 'a non-JSON line is carried byte-identical');

  // The identity pair (what tools' own brand pair is) rewrites nothing at all.
  const identity = runTransformer('session-meta-jsonl', source, identityMaps());
  assert.equal(identity.text, source, 'an identity brand pair leaves every byte alone');
  assert.equal(identity.meta.rewritten, 0);
  assert.equal(identity.meta.unparsed, 1);
  assert.equal(identity.meta.lines, 6);
});

// ── the class, at every depth the sessions trees put a JSONL ─────────────────────────────────────

test('every sessions-tree JSONL is its own transform entry, at any depth', (t) => {
  const f = fixture(t);
  f.write('sessions/a.jsonl', `${transcriptMeta('a')}\n`);
  f.write('sessions/notes.txt', 'carried, never parsed\n');
  f.write('live-data/sessions/b.jsonl', `${transcriptMeta('b')}\n`);
  f.write(path.join('data', 'sessions', 'c.jsonl'), `${transcriptMeta('c')}\n`);
  f.write(path.join('data', 'sessions', 'example-slug', 'd.jsonl'), `${sessionFileRecord('d')}\n`);
  f.write(path.join('live-data', 'sessions', 'example-slug', 'e.jsonl'), `${sessionFileRecord('e')}\n`);

  // The manifest declares the four globs (and their reasons).
  for (const key of ['sessions/*.jsonl', 'live-data/sessions/*.jsonl', 'data/sessions/*.jsonl', 'data/sessions/*/*.jsonl']) {
    assert.deepEqual(FILE_CLASSES.nested[key], { transform: 'session-meta-jsonl' }, key);
  }

  const maps = exportMaps(f.fromHome, f.toHome);
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: FILE_CLASSES, maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  const planned = plan.entries.filter((entry) => entry.action && entry.action.transform === 'session-meta-jsonl').map((entry) => entry.nested).sort();
  assert.deepEqual(planned, [
    'data/sessions/c.jsonl',
    'data/sessions/example-slug/d.jsonl',
    'live-data/sessions/b.jsonl',
    'live-data/sessions/example-slug/e.jsonl',
    'sessions/a.jsonl',
  ].sort());
  for (const entry of plan.entries.filter((e) => e.action && e.action.transform === 'session-meta-jsonl')) {
    assert.equal(plan.excludes.has(path.resolve(entry.src)), true, `${entry.nested} is excluded from the parent copy`);
  }
  // A file the globs do not claim stays in the directory copy: not an entry, not an exclusion.
  assert.equal(plan.excludes.has(path.resolve(f.srcRoot, 'sessions', 'notes.txt')), false);
});

// ── the run ─────────────────────────────────────────────────────────────────────────────────────

test('the run rewrites every identifier, counts it, and verify-files passes', async (t) => {
  const f = fixture(t);
  f.write('sessions/a.jsonl', `${transcriptMeta('a')}\n${proseLine('a', 'hello')}\n`);
  f.write(path.join('data', 'sessions', 'example-slug', 'd.jsonl'), `${sessionFileRecord('d')}\n`);
  f.write('sessions/readme.txt', 'carried\n');

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, brand: { legacy: LEGACY, current: EXPORT_CURRENT }, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.filesVerify && result.filesVerify.ok, true, JSON.stringify(result.filesVerify));

  // The count line: two files, three non-empty lines, two rewritten (the transcript header and the
  // session-file record), none unparsed.
  assert.deepEqual(result.files.applied.jsonlIdentifiers, { files: 2, lines: 3, rewritten: 2, unparsed: 0 });
  assert.deepEqual(formatJsonlIdentifiers(result), ['  jsonl_identifiers files=2 lines=3 rewritten=2 unparsed=0']);

  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  const migrated = fs.readFileSync(path.join(dstRoot, 'sessions', 'a.jsonl'), 'utf8').split('\n');
  const header = JSON.parse(migrated[0]);
  assert.equal(header.provider, CURRENT_SLUG);
  assert.equal(header.version, CURRENT_VERSION);
  assert.equal(migrated[1], proseLine('a', 'hello'), 'the prose line is byte-equal');
  const migratedSessionFile = JSON.parse(fs.readFileSync(path.join(dstRoot, 'sessions', 'example-slug', 'd.jsonl'), 'utf8'));
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'sessions', 'example-slug', 'd.jsonl')), false, 'consolidated, not left under data/sessions');
  assert.equal(migratedSessionFile[CURRENT_SLUG].schema, CURRENT_SCHEMA);
  assert.equal(fs.readFileSync(path.join(dstRoot, 'sessions', 'readme.txt'), 'utf8'), 'carried\n');

  // verify-files re-derives the transform from the SOURCE bytes, so it passes; a truncated target is
  // the mismatch it exists to catch.
  const manifest = readManifest(dstRoot);
  for (const rel of ['sessions/a.jsonl', 'sessions/example-slug/d.jsonl']) {
    const entry = manifest.entries.find((item) => item.rel === rel);
    assert.ok(entry, `${rel} is in the manifest: ${manifest.entries.map((i) => i.rel).join(', ')}`);
    assert.equal(entry.action, 'transform');
    assert.equal(entry.transform, 'session-meta-jsonl');
  }
  const verifyArgs = { targetRoot: dstRoot, srcRoot: f.srcRoot, manifest, maps: exportMaps(f.fromHome, f.toHome), transform: runTransformer };
  assert.deepEqual(verifyFiles(verifyArgs).mismatches, [], 'the run left a re-derivable target');
  fs.truncateSync(path.join(dstRoot, 'sessions', 'a.jsonl'), 10);
  const after = verifyFiles(verifyArgs);
  assert.equal(after.ok, false, 'a truncated transcript must fail verify-files');
  assert.ok(after.mismatches.some((line) => line.startsWith('sessions/a.jsonl:')), after.mismatches.join('\n'));
});

// ── the session-id FIELDS: carried, whatever their name (the carried-id decision) ────────────────

test('the transform rewrites no session-id field, under any of its names', async (t) => {
  // The transcript writers' session-id-carrying fields: packages/ctm/lib/memda-transcript.js
  // writes `sessionId` (:298, :320, :365, :400) and `chatSessionId` (:299, :321); packages/agent/session-files.js
  // writes `sessionId` (:158, :227) and `runId` (:271); the snake_case spelling is what a hand-imported
  // transcript carries. NONE of them is an identifier FIELD of this transform, so the list of what the
  // transform owns is exact: (1) the brand object KEY and the `schema` inside it, (2) a top-level
  // `version` that matches `<brand>-jsonl-v<n>`, (3) a top-level `provider` that is one token, (4) a
  // `session_meta` record's `agentKind` when it is a legacy enum value -- and nothing else.
  const PREFIX = LEGACY.identityPrefix;
  const UUID = '00000000-0000-4000-8000-000000000001';
  const ID = `${PREFIX}${UUID}`;
  const record = JSON.stringify({
    type: 'session_meta',
    provider: LEGACY_SLUG,
    version: LEGACY_VERSION,
    sessionId: ID,
    session_id: ID,
    parentSessionId: ID,
    chatSessionId: `${PREFIX}${UUID}`,
    runId: ID,
    agentKind: '',
    uuid: 'u-1',
    [LEGACY_SLUG]: { schema: LEGACY_SCHEMA, channel: 'ctm', projectSlug: 'example-project' },
  });
  const out = runTransformer('session-meta-jsonl', `${record}\n`, exportMaps());
  assert.equal(out.meta.rewritten, 1, 'the structural tags moved, so the line was re-serialised');
  const after = JSON.parse(out.text.split('\n')[0]);
  // The id fields are carried BYTE FOR BYTE, under every spelling the product writes.
  for (const field of ['sessionId', 'session_id', 'parentSessionId', 'chatSessionId', 'runId']) {
    assert.equal(after[field], ID, `${field} is an identity, never a brand token`);
  }
  // ... while the fields the transform OWNS did move.
  assert.equal(after.provider, CURRENT_SLUG);
  assert.equal(after.version, CURRENT_VERSION);
  assert.equal(after[CURRENT_SLUG].schema, CURRENT_SCHEMA);
  assert.equal(Object.prototype.hasOwnProperty.call(after, LEGACY_SLUG), false);

  // And through a REAL run: the file name carries the id, the fields inside it keep it.
  const f = fixture(t);
  f.write(path.join('sessions', `${ID}.jsonl`), `${record}\n`);
  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, brand: { legacy: LEGACY, current: EXPORT_CURRENT }, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  const migrated = JSON.parse(fs.readFileSync(path.join(dstRoot, 'sessions', `${ID}.jsonl`), 'utf8').split('\n')[0]);
  for (const field of ['sessionId', 'session_id', 'parentSessionId', 'chatSessionId', 'runId']) {
    assert.equal(migrated[field], ID, `${field} survives the move unchanged`);
  }
  assert.equal(migrated.provider, CURRENT_SLUG);
  assert.equal(fs.existsSync(path.join(dstRoot, 'sessions', `${ID}.jsonl`)), true, 'the transcript kept its name');
});

// ── the brand-spelled directory names (11b row 1) ───────────────────────────────────────────────

test('a brand-spelled directory under the sessions tree moves with the brand, its contents carried', async (t) => {
  const f = fixture(t);
  // The sessions tree's project-entry directory (packages/ctm/lib/memda-transcript.js:12) and
  // the transcript archive's per-provider directory (packages/ctm/lib/transcript-archiver.js:172).
  f.write(path.join('sessions', PROJECT_ENTRY, 'one.jsonl'), `${transcriptMeta('one')}\n`);
  f.write(path.join('data', 'transcript-archive', LEGACY_SLUG, 'blob.zst'), 'compressed-bytes\n');
  // A file, not a directory, may carry the same name: it is owner data and never renamed.
  f.write('sessions/' + LEGACY_SLUG, 'a file the owner named that way\n');

  const maps = exportMaps(f.fromHome, f.toHome);
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: FILE_CLASSES, maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  const stats = applyFiles(plan, { maps });
  assert.equal(stats.brandDirsRenamed, 2, 'both brand-spelled directories were renamed');
  assert.deepEqual(formatBrandDirs({ files: { applied: stats } }), ['  brand_dirs renamed=2']);
  assert.deepEqual(formatBrandDirs({ files: { applied: { brandDirsRenamed: 0 } } }), [], 'nothing to report');

  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'sessions', CURRENT_PROJECT_ENTRY, 'one.jsonl')), true, 'the project-entry directory moved');
  assert.equal(fs.existsSync(path.join(dstRoot, 'sessions', PROJECT_ENTRY)), false, 'and the legacy name is gone');
  assert.equal(fs.readFileSync(path.join(dstRoot, 'data', 'transcript-archive', CURRENT_SLUG, 'blob.zst'), 'utf8'), 'compressed-bytes\n');
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'transcript-archive', LEGACY_SLUG)), false);
  assert.equal(fs.readFileSync(path.join(dstRoot, 'sessions', LEGACY_SLUG), 'utf8'), 'a file the owner named that way\n', 'a file is never renamed');
});

test('the identity pair (tools) renames no directory', (t) => {
  const f = fixture(t);
  f.write(path.join('sessions', PROJECT_ENTRY, 'one.jsonl'), `${transcriptMeta('one')}\n`);
  const maps = identityMaps(f.fromHome, f.toHome);
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: FILE_CLASSES, maps });
  applyFiles(plan, { maps });
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'sessions', PROJECT_ENTRY, 'one.jsonl')), true);
  assert.equal(fs.readFileSync(path.join(dstRoot, 'sessions', PROJECT_ENTRY, 'one.jsonl'), 'utf8').includes(LEGACY_VERSION), true, 'nothing is rewritten');
});
