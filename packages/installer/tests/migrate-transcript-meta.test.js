'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The session-kind enum in the legacy home's transcripts (file-classes.json `nested` entry
// `sessions/*.jsonl`, transformer `session-meta-jsonl`; brand.js LEGACY.sessionAgentKinds).
//
// A Memda transcript is append-only JSONL under the legacy home's `sessions/` dir
// (packages/shared/memda-sessions-dir.js), one record per line; the FIRST line is the `session_meta` record
// packages/ctm/lib/memda-transcript.js:262 writes (read back by readSessionMeta, ~:467) and
// its `agentKind` is a stored enum: the older builds wrote one of the legacy spellings below, the current
// ones the bare one (packages/ctm/lib/memda/turn/parts/02-handle-memda.js:153 writes, :158
// matches). The migrator rewrites that one field, and only when it holds one of the four legacy
// spellings, so a migrated transcript stays readable by this build's matcher.
//
// What the tests pin:
//   * the class: the DIRECTORY stays `copy` (every other file in it rides the copy untouched) and only
//     the `*.jsonl` transcripts become their own `transform` entries -- one per file;
//   * the rewrite: each legacy spelling becomes this build's spelling of the same value, proven with a
//     NON-identity brand pair the way tests/migrate-env-adoption.test.js builds one for the export;
//   * the refusal to touch anything else: a non-`session_meta` line carrying the very same string, a
//     line that is not JSON at all, and every untouched line are byte-equal, and the non-JSON line is
//     counted (`sessionMetaUnparsed`);
//   * the run: a real runMigrate over the tree, its own verify-files passing, and a TRUNCATED target
//     file failing verify-files afterwards.
//
// Every value is DERIVED from brand.js -- LEGACY.sessionAgentKinds for the enum, renameSpelling for the
// spelling a pair produces, CURRENT.homeDirName for the path -- so the file holds no brand literal of
// the tools tree and the oss export's renamed twin exercises the same code.
//
// Safety: every fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no service, no network and no real transcript is opened or written.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { planFiles, runTransformer } = require('../lib/migrate/files');
const { readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// The NON-identity brand pair: the tools brand's spellings renamed the way the oss export renames source
// text (the same array tests/migrate-env-adoption.test.js:234 injects). In the exported tree this equals
// the tree's own CURRENT, so the file stays true there too; in tools it is what proves the rename.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const exportMaps = () => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT });
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);

// The IDENTITY pair (the tools case, made explicit rather than assumed from the tree): a brand pair whose
// two spelling lists are the same, so every brand map is the identity and nothing may be rewritten.
const identityMaps = () => createMaps({ legacy: LEGACY, current: { ...CURRENT, spellings: LEGACY.spellings } });

// The legacy enum spellings, read from brand.js's keep-blocked LEGACY (never re-typed here).
const LEGACY_KINDS = [...LEGACY.sessionAgentKinds];

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function fixture(t, files) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-transcript-meta-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const toHome = path.join(base, 'example-target');
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const sessionsDir = path.join(sourceRoot, 'sessions');
  fs.mkdirSync(path.join(sourceRoot, 'data'), { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  for (const [name, content] of Object.entries(files || {})) write(path.join(sessionsDir, name), content);
  return { base, sourceHome, sourceRoot, sessionsDir, toHome };
}

const meta = (agentKind, sessionId) => JSON.stringify({
  type: 'session_meta', provider: 'example-provider', sessionId, chatSessionId: '', cwd: '', label: '',
  modelId: '', modelProvider: '', agentMode: '', agentKind, taskType: '', gitBranch: '',
  hostname: 'example-host', uuid: `uuid-${sessionId}`, timestamp: '2026-01-02T03:04:05Z',
});
const userLine = (sessionId, text) => JSON.stringify({
  type: 'user_message', provider: 'example-provider', sessionId, uuid: `u-${sessionId}`,
  message: { role: 'user', content: [{ type: 'text', text }] },
});

test('the class: sessions/ stays copy, and every *.jsonl transcript at any depth is transformed', (t) => {
  const f = fixture(t, {
    'a.jsonl': `${meta(LEGACY_KINDS[0], 's1')}\n`,
    'b.jsonl': `${meta(LEGACY_KINDS[2], 's2')}\n`,
    'notes.txt': 'not a transcript\n',
    'sub/c.jsonl': `${meta(LEGACY_KINDS[3], 's3')}\n`,
  });
  assert.equal(FILE_CLASSES.home.sessions, 'copy', 'the directory itself stays a byte copy');
  assert.deepEqual(FILE_CLASSES.nested['sessions/*.jsonl'], { transform: 'session-meta-jsonl' });

  const plan = planFiles({ fromHome: f.sourceHome, toHome: f.toHome, classes: FILE_CLASSES, maps: createMaps() });
  const planned = plan.entries.filter((entry) => typeof entry.nested === 'string' && entry.nested.startsWith('sessions/'));
  const rel = (entry) => entry.nested.slice('sessions/'.length);
  assert.deepEqual(planned.map(rel).sort(), ['a.jsonl', 'b.jsonl', 'sub/c.jsonl'], 'one transform entry per *.jsonl: the nested glob claims the top level, sessions-consolidate.js the deeper ones');
  for (const entry of planned) {
    assert.equal(entry.action.transform, 'session-meta-jsonl', `${rel(entry)} is transformed`);
    assert.equal(entry.dst, path.join(f.toHome, CURRENT.homeDirName, 'sessions', rel(entry)), 'the target keeps the directory');
    assert.equal(plan.excludes.has(path.resolve(entry.src)), true, `${rel(entry)} is excluded from the directory copy`);
  }
  // The files the glob does not claim stay in the directory copy -- not entries, not exclusions.
  assert.equal(plan.excludes.has(path.resolve(f.sessionsDir, 'notes.txt')), false);
  assert.equal(plan.excludes.has(path.resolve(f.sessionsDir, 'sub')), false);
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
});

test('the transform: only a session_meta agentKind in the legacy enum is rewritten; every other byte is equal', () => {
  // Four legacy spellings (both brands of both values), a non-meta line carrying the SAME string, a
  // line that is not JSON at all, and a line already spelled this build's way.
  const lines = [
    meta(LEGACY_KINDS[0], 's1'),
    userLine('s1', `the word ${LEGACY_KINDS[0]} in prose is not an enum`),
    meta(LEGACY_KINDS[1], 's2'),
    meta(LEGACY_KINDS[2], 's3'),
    '{ this line is not JSON at all',
    meta(LEGACY_KINDS[3], 's4'),
    meta(exportSpelling(LEGACY_KINDS[1]), 's5'),
    '',
  ];
  const source = `${lines.join('\n')}\n`;

  const out = runTransformer('session-meta-jsonl', source, exportMaps());
  assert.equal(out.meta.rewritten, 4, 'the four legacy spellings are rewritten');
  assert.equal(out.meta.unparsed, 1, 'the non-JSON line is carried verbatim and counted');

  const before = source.split('\n');
  const after = out.text.split('\n');
  assert.equal(after.length, before.length, 'no line is added or dropped');
  const kindOf = (line) => (line.trim().startsWith('{') ? JSON.parse(line).agentKind : null);
  // The four legacy spellings become this pair's spelling of the SAME value.
  assert.equal(kindOf(after[0]), exportSpelling(LEGACY_KINDS[0]));
  assert.equal(kindOf(after[2]), exportSpelling(LEGACY_KINDS[1]));
  assert.equal(kindOf(after[3]), exportSpelling(LEGACY_KINDS[2]));
  assert.equal(kindOf(after[5]), exportSpelling(LEGACY_KINDS[3]));
  // Untouched, byte for byte: the prose line, the non-JSON line, and the already-current value.
  for (const index of [1, 4, 6]) {
    assert.equal(after[index], before[index], `line ${index + 1} must be byte-equal`);
  }
  // Prose is never rewritten: the non-meta line still carries the legacy spelling it came with.
  assert.ok(after[1].includes(LEGACY_KINDS[0]), 'a non-meta line keeps the string it holds');

  // The identity pair (what tools' own brand pair is) rewrites nothing at all, and says so.
  const identity = runTransformer('session-meta-jsonl', source, identityMaps());
  assert.equal(identity.text, source, 'an identity brand pair leaves every byte alone');
  assert.equal(identity.meta.rewritten, 0);
  assert.equal(identity.meta.unparsed, 1, 'the non-JSON line is still counted');
});

test('the run: a real runMigrate rewrites the enum, verify-files passes, and a truncated target fails', async (t) => {
  const f = fixture(t, {
    'one.jsonl': [meta(LEGACY_KINDS[0], 's1'), userLine('s1', 'hello'), meta(LEGACY_KINDS[3], 's2'), ''].join('\n') + '\n',
    'two.jsonl': `${'{ not json }\n'}${meta(LEGACY_KINDS[0], 's3')}\n`,
    'readme.txt': 'carried, never parsed\n',
  });
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, brand: { legacy: LEGACY, current: EXPORT_CURRENT }, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.filesVerify && result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
  assert.equal(result.files.applied.sessionMetaRewritten, 3, 'three session_meta lines carried a legacy kind');
  assert.equal(result.files.applied.sessionMetaUnparsed, 1, 'the non-JSON line is counted, not rewritten');

  const dstSessions = path.join(f.toHome, CURRENT.homeDirName, 'sessions');
  const migratedLines = fs.readFileSync(path.join(dstSessions, 'one.jsonl'), 'utf8').split('\n');
  assert.equal(JSON.parse(migratedLines[0]).agentKind, exportSpelling(LEGACY_KINDS[0]), 'the legacy kind became this pair\'s spelling');
  assert.equal(JSON.parse(migratedLines[2]).agentKind, exportSpelling(LEGACY_KINDS[3]));
  assert.equal(migratedLines[1], userLine('s1', 'hello'), 'the non-meta line is byte-equal');
  assert.equal(fs.readFileSync(path.join(dstSessions, 'readme.txt'), 'utf8'), 'carried, never parsed\n');

  // verify-files (the run's own step, re-run here over the manifest) re-derives the transform from the
  // SOURCE bytes, so it passes; a truncated target is the mismatch it exists to catch.
  const dstRoot = path.join(f.toHome, CURRENT.homeDirName);
  const manifest = readManifest(dstRoot);
  const entry = manifest.entries.find((item) => item.rel === 'sessions/one.jsonl');
  assert.ok(entry, `sessions/one.jsonl is in the manifest: ${manifest.entries.map((i) => i.rel).join(', ')}`);
  assert.equal(entry.action, 'transform');
  assert.equal(entry.transform, 'session-meta-jsonl');
  assert.equal(entry.src, 'sessions/one.jsonl');
  const verifyArgs = { targetRoot: dstRoot, srcRoot: f.sourceRoot, manifest, maps: exportMaps(), transform: runTransformer };
  assert.deepEqual(verifyFiles(verifyArgs).mismatches, [], 'the run left a re-derivable target');
  fs.truncateSync(path.join(dstSessions, 'one.jsonl'), 12);
  const after = verifyFiles(verifyArgs);
  assert.equal(after.ok, false, 'a truncated transcript must fail verify-files');
  assert.ok(after.mismatches.some((line) => line.startsWith('sessions/one.jsonl:')), after.mismatches.join('\n'));
});
