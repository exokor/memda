'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
const legacyBrandFixture = require('./helpers/legacy-brand-fixture');

// The sha256 manifest of every byte the file step carried, and `verify-files`.
//
//   Truncating one copied file in the target fails verify-files with exit 1, naming it.
//   A transform entry is re-derived from the SOURCE bytes -- so a target the transform cannot
//          reproduce is caught. A source that MOVED after the transform ran (a live CTM rewrites
//          recent-sessions-cache.json up to once every 30 s) is not re-derived: the recorded target is
//          checked instead, and the entry is counted in `sourceChangedSinceTransform`.
//   A resume after a kill inside transform-files re-verifies, and nothing already recorded done
//          is hashed a second time by the copy pass.
//
// The manifest is `<target>/migrate/files-manifest.json`, schema 1, in backup.js's manifest shape:
// `{ schema, at, entries: [{ rel, action: copy|archive|transform, bytes, sha256, mode }] }`.
//
// Safety: fixtures under os.tmpdir() only (asserted before the first write), data-only runs (no service
// is reached), and a counting fs PROXY (`Object.create(nodeFs)`) rather than any real home.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const files = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { createManifestWriter, readManifest, verifyFiles, runVerifyFilesStep, writeReceipt, rotatingArchiveSourceRels, MANIFEST_NAME, RECEIPT_NAME } = require('../lib/migrate/files-manifest');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function write(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
}

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-manifest-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const sourceHome = path.join(base, 'alice');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  write(path.join(dataDir, 'vapid.json'), '{"publicKey":"k"}\n', 0o600); // copy
  write(path.join(dataDir, 'scrollback', 'deep', 's1.txt'), 'scroll\n'); // copy, nested
  write(path.join(dataDir, 'config.json'), '{\n  "dataDir": null,\n  "keep": 1\n}\n'); // transform
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const machineHome = path.join(base, 'bob');
  fs.mkdirSync(machineHome, { recursive: true });
  return { base, sourceHome, sourceRoot, dataDir, machineHome, targetRoot: path.join(machineHome, CURRENT.homeDirName) };
}

const dataRun = (f, extra = {}) => ({
  from: f.sourceRoot,
  home: f.machineHome,
  log: () => {},
  ...extra,
});

const manifestOf = (f) => JSON.parse(fs.readFileSync(path.join(f.targetRoot, 'migrate', MANIFEST_NAME), 'utf8'));
const entryOf = (manifest, rel) => manifest.entries.find((entry) => entry.rel === rel);

test('the file step writes schema 1 with a copy entry and a re-derivable transform entry', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(dataRun(f));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  // `carriedPaths` is the CARRIED-PATH guard's count line (`carried-paths.js`): this fixture has no
  // database and no session-id file name, so every count is 0 -- and the run still reports the line.
  assert.deepEqual(result.filesVerify, { ok: true, checked: manifestOf(f).entries.length, mismatches: 0, carriedPaths: { checked: 0, foreign: 0, missing: 0, absentInSource: 0, skippedInPlan: 0 }, vanished: { count: 0, sample: [] } });
  // The run result carries the same count on the file step (`result.files.applied.vanished`), which is
  // what `writeReceipt` reads -- so a `--sync` pass and a full run report a vanished source identically.
  assert.deepEqual(result.files.applied.vanished, { count: 0, sample: [] });

  const manifest = manifestOf(f);
  assert.equal(manifest.schema, 1);
  assert.equal(result.files.manifest.file, path.join(f.targetRoot, 'migrate', MANIFEST_NAME));

  const vapid = entryOf(manifest, 'data/vapid.json');
  assert.equal(vapid.action, 'copy');
  assert.equal(vapid.bytes, fs.statSync(path.join(f.dataDir, 'vapid.json')).size);
  assert.equal(vapid.sha256, sha(fs.readFileSync(path.join(f.dataDir, 'vapid.json'))), 'a copy entry carries the SOURCE bytes hash');
  assert.equal(vapid.mode & 0o777, 0o600);
  assert.equal(entryOf(manifest, 'data/scrollback/deep/s1.txt').action, 'copy', 'a file inside a copied directory is listed too');

  const config = entryOf(manifest, 'data/config.json');
  assert.equal(config.action, 'transform');
  assert.equal(config.transform, 'config-json');
  assert.equal(config.src, 'data/config.json');
  assert.equal(config.sha256, sha(fs.readFileSync(path.join(f.targetRoot, 'data', 'config.json'))), 'the transform entry hashes what the transform WROTE');
  assert.equal(config.sourceSha256, sha(fs.readFileSync(path.join(f.dataDir, 'config.json'))), 'and records what it read');
  // `.env` is written by the transform and then appended to by the pinned defaults: the entry is
  // re-recorded from the target, and says who wrote it last.
  const env = entryOf(manifest, 'data/.env');
  assert.equal(env.modified, 'pinned-defaults');
  assert.equal(env.sha256, sha(fs.readFileSync(path.join(f.targetRoot, 'data', '.env'))));
});

test('truncating one copied file in the target fails verify-files with exit 1, naming it', async (t) => {
  const f = fixture(t);
  // Crash at the file-step boundary, so the step is durable, the manifest is on disk, and this write
  // attempt cannot repair anything.
  const crashed = await runMigrate(dataRun(f, { crash: (name) => { if (name === 'transform-files') throw new Error('injected crash'); } }));
  assert.equal(crashed.exitCode, 3);

  const target = path.join(f.targetRoot, 'data', 'vapid.json');
  fs.writeFileSync(target, '{"publicKey":'); // truncated
  const resumed = await runMigrate(dataRun(f));

  assert.equal(resumed.exitCode, 1, resumed.refusals.join('; '));
  assert.equal(resumed.ok, false);
  assert.equal(resumed.partial, true);
  assert.equal(resumed.filesVerify.ok, false);
  assert.match(resumed.refusals.join('\n'), /verify-files: data\/vapid\.json:/);
  assert.match(resumed.refusals.join('\n'), /byte\(s\) in the target, the manifest says/);
  assert.equal(resumed.verify.ok, true, 'the databases still verify: this is the FILE manifest check');
});

test('a transform entry is re-derived from the SOURCE bytes, so a target the re-derivation cannot reproduce is caught', async (t) => {
  const f = fixture(t);
  const crashed = await runMigrate(dataRun(f, { crash: (name) => { if (name === 'transform-files') throw new Error('injected crash'); } }));
  assert.equal(crashed.exitCode, 3);
  const target = path.join(f.targetRoot, 'data', 'config.json');

  // The TARGET is corrupted under a run whose SOURCE still matches what the write recorded. The source
  // did not move, so verify-files RE-DERIVES, and the re-derivation is what catches the wrong target.
  // (A source that MOVED is a different case -- see "a source that moved after the transform ran".)
  fs.writeFileSync(target, '{\n  "dataDir": "/somewhere/else",\n  "keep": 1\n}\n');

  const resumed = await runMigrate(dataRun(f));
  assert.equal(resumed.exitCode, 1, resumed.refusals.join('; '));
  assert.match(resumed.refusals.join('\n'), /verify-files: data\/config\.json: the re-derived transform differs from the target/);

  // And the module itself: the re-derivation is the rule when the source did not move.
  const direct = verifyFiles({
    targetRoot: f.targetRoot,
    srcRoot: f.sourceRoot,
    manifest: readManifest(f.targetRoot),
    maps: createMaps(),
    transform: files.runTransformer,
    fs,
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.mismatches.some((line) => line.includes('data/config.json')), true, direct.mismatches.join('; '));
  assert.equal(direct.sourceChangedSinceTransform, 0, 'an unchanged source is never counted');
});

// A source home carrying ONE transform-class file in the shape a live CTM rewrites
// (`data/recent-sessions-cache.json`, `{ at, sessions: [...] }`), applied exactly as the file step
// applies it: the target and the manifest entry (`sourceSha256` included) are what a real write leaves.
// The transform runs on the source so `mapPathLeaves` sees the same shape it does in production; the
// synthetic `/opt/...` values are not under the source home, so they are carried verbatim.
function transformFixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-verify-srcmove-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const sourceHome = path.join(base, 'alice');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const src = write(path.join(dataDir, 'recent-sessions-cache.json'), cacheJson('2026-01-01T00:00:00.000Z'));

  const machineHome = path.join(base, 'bob');
  fs.mkdirSync(machineHome, { recursive: true });
  const targetRoot = path.join(machineHome, CURRENT.homeDirName);
  const target = path.join(targetRoot, 'data', 'recent-sessions-cache.json');

  const maps = createMaps({ fromHome: sourceHome, toHome: machineHome });
  const classes = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json'), 'utf8'));
  const plan = files.planFiles({ fromHome: sourceHome, toHome: machineHome, classes, maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  const writer = createManifestWriter({ targetRoot, fs });
  files.applyFiles(plan, { maps, manifest: writer });
  writer.flush({ force: true });
  return { base, sourceHome, sourceRoot, dataDir, machineHome, targetRoot, target, src, maps, plan };
}

// The `{ at, sessions: [...] }` shape (`recent-session-catalog-response.js:30`); `cwd` is path-like, so
// the transformer is the whole producer of the target bytes, not a pass-through.
const cacheJson = (at) => `${JSON.stringify({ at, sessions: [{ id: 's1', cwd: '/opt/projects/alpha' }] }, null, 2)}\n`;

const verifyArgsFor = (f) => ({ targetRoot: f.targetRoot, srcRoot: f.plan.srcRoot, manifest: readManifest(f.targetRoot), maps: f.maps, transform: files.runTransformer, fs });

test('a source that moved after the transform ran is verified against the recorded target, and counted', (t) => {
  const f = transformFixture(t);
  const targetBefore = fs.readFileSync(f.target);

  // The LIVE source moved (different valid content, same `{ at, sessions }` shape). The write recorded
  // `sourceSha256`, so verify-files can tell "the source moved" from "the transform is wrong": it does
  // NOT re-derive, it checks the recorded target hash and size, and counts the entry.
  write(f.src, cacheJson('2026-02-02T00:00:00.000Z'));

  const outcome = verifyFiles(verifyArgsFor(f));
  assert.equal(outcome.ok, true, outcome.mismatches.join('; '));
  assert.equal(outcome.sourceChangedSinceTransform, 1, 'the moved source is counted exactly once');
  assert.deepEqual(fs.readFileSync(f.target), targetBefore, 'verify-files is read-only');
});

test('a source that moved after the transform ran does not excuse a corrupted target', (t) => {
  const f = transformFixture(t);

  // Source moved AND the target is corrupted: the recorded target hash is the rule, so this is still a
  // mismatch -- the same wording the copy branch uses.
  write(f.src, cacheJson('2026-02-02T00:00:00.000Z'));
  const entry = readManifest(f.targetRoot).entries[0];

  // Same length, different bytes: the recorded sha256 is what catches it.
  const sameLength = Buffer.alloc(entry.bytes, 0x41);
  fs.writeFileSync(f.target, sameLength);
  const byHash = verifyFiles(verifyArgsFor(f));
  assert.equal(byHash.ok, false, 'a corrupted target is a mismatch even when the source moved');
  assert.equal(byHash.sourceChangedSinceTransform, 1, 'the moved source is still counted');
  assert.deepEqual(byHash.mismatches, ['data/recent-sessions-cache.json: sha256 does not match the manifest']);

  // A different length is caught by the recorded size, with the copy branch's own wording.
  fs.writeFileSync(f.target, `${JSON.stringify({ at: 'corrupt', sessions: [] })}\n`);
  const bySize = verifyFiles(verifyArgsFor(f));
  assert.equal(bySize.ok, false);
  assert.deepEqual(bySize.mismatches, [`data/recent-sessions-cache.json: ${fs.statSync(f.target).size} byte(s) in the target, the manifest says ${entry.bytes}`]);
});

test('an unchanged source with a corrupted target is still "the re-derived transform differs"', (t) => {
  const f = transformFixture(t);

  // The SOURCE is untouched, so the entry is re-derived -- and the re-derivation is what catches it.
  fs.writeFileSync(f.target, `${JSON.stringify({ at: 'corrupt', sessions: [] })}\n`);

  const outcome = verifyFiles(verifyArgsFor(f));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.sourceChangedSinceTransform, 0, 'the source did not move, so nothing is counted');
  assert.deepEqual(outcome.mismatches, ['data/recent-sessions-cache.json: the re-derived transform differs from the target']);
});

test('a manifest entry with no sourceSha256 keeps today\'s re-derivation rule', (t) => {
  const f = transformFixture(t);

  // An OLDER manifest (written before `sourceSha256` existed) has no hash to compare, so a moved source
  // cannot be detected: the re-derivation rule is kept, and the moved source is caught, not excused.
  write(f.src, cacheJson('2026-02-02T00:00:00.000Z'));
  const manifest = readManifest(f.targetRoot);
  for (const entry of manifest.entries) delete entry.sourceSha256;

  const outcome = verifyFiles({ ...verifyArgsFor(f), manifest });
  assert.equal(outcome.sourceChangedSinceTransform, 0, 'with no recorded hash there is nothing to compare');
  assert.deepEqual(outcome.mismatches, ['data/recent-sessions-cache.json: the re-derived transform differs from the target']);
});

test('a resume after a kill inside the file step re-verifies, and the target matches one clean run', async (t) => {
  const f = fixture(t);
  // The crash seam fires once the step's own record is durable: the manifest and the target are exactly
  // what a kill at that point leaves behind.
  const killed = await runMigrate(dataRun(f, { crash: (name) => { if (name === 'transform-files') throw new Error('injected crash'); } }));
  assert.equal(killed.exitCode, 3, killed.refusals.join('; '));
  assert.ok(readManifest(f.targetRoot), 'the manifest the killed attempt had written is still there');

  const resumed = await runMigrate(dataRun(f));
  assert.equal(resumed.exitCode, 0, resumed.refusals.join('; '));
  assert.equal(resumed.filesVerify.ok, true, 'the resume re-verifies the whole manifest');
  assert.equal(resumed.filesVerify.checked, manifestOf(f).entries.length);
  // The journal's own record: the file step was left done by the killed attempt, so this run did not
  // perform it again (its own counts come back out of the journal) -- and verify-files still ran, over
  // the whole manifest.
  const steps = Journal.readJournal(f.targetRoot).steps.map((step) => step.name);
  assert.ok(steps.includes('transform-files'), `the file step is still recorded: ${steps.join(', ')}`);
  assert.ok(steps.indexOf('verify-files') > steps.indexOf('transform-files'), 'verify-files follows it');

  // The resumed target is byte-identical to a run that was never interrupted. The clean-shutdown marker
  // carries the run's own timestamp, so it is excluded by construction.
  const cleanHome = path.join(f.base, 'carol');
  fs.mkdirSync(cleanHome, { recursive: true });
  const clean = await runMigrate({ from: f.sourceRoot, home: cleanHome, log: () => {} });
  assert.equal(clean.exitCode, 0, clean.refusals.join('; '));
  const walk = (root, dir) => fs.readdirSync(dir).sort().filter((name) => name !== 'clean-shutdown.marker').flatMap((name) => {
    const full = path.join(dir, name);
    const entry = path.relative(root, full);
    return fs.lstatSync(full).isDirectory() ? walk(root, full) : [`${entry} ${sha(fs.readFileSync(full))}`];
  });
  const cleanRoot = path.join(cleanHome, CURRENT.homeDirName);
  assert.deepEqual(walk(f.targetRoot, path.join(f.targetRoot, 'data')), walk(cleanRoot, path.join(cleanRoot, 'data')));
});

test('a short file from a killed attempt is re-copied, not trusted', async (t) => {
  const f = fixture(t);
  await runMigrate(dataRun(f));
  const target = path.join(f.targetRoot, 'data', 'vapid.json');
  const expected = fs.readFileSync(path.join(f.dataDir, 'vapid.json'));
  fs.truncateSync(target, 4);
  // Rewind the journal the way a kill inside the file step leaves it: the step is `started`, so the
  // next run performs it again (its own cleanup runs too).
  const journal = JSON.parse(fs.readFileSync(path.join(f.targetRoot, 'migrate', 'journal.json'), 'utf8'));
  journal.steps = journal.steps.filter((step) => !['transform-files', 'verify-files', 'integrations', 'service', 'done'].includes(step.name));
  journal.steps.push({ name: 'transform-files', state: 'started', at: 'rewound' });
  fs.writeFileSync(path.join(f.targetRoot, 'migrate', 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`);

  const resumed = await runMigrate(dataRun(f));
  assert.equal(resumed.exitCode, 0, resumed.refusals.join('; '));
  assert.deepEqual(fs.readFileSync(target), expected, 'the short file was re-copied from the source');
  assert.equal(resumed.filesVerify.ok, true, 'and the whole manifest verifies afterwards');
});

test('a file already recorded done is neither copied nor read a second time', async (t) => {
  const f = fixture(t);
  const first = await runMigrate(dataRun(f));
  assert.equal(first.exitCode, 0, first.refusals.join('; '));
  const before = manifestOf(f);

  // The same plan, a fresh writer seeded from that manifest, and an fs that records every open of a
  // source file and FAILS any read at all: the copy pass must not read (or hash) a file it already
  // recorded as done.
  const opened = [];
  const counting = Object.create(fs);
  counting.openSync = (file, ...rest) => {
    opened.push(String(file));
    return fs.openSync(file, ...rest);
  };
  counting.readSync = () => {
    throw new Error('a file the manifest already records was read again');
  };
  const maps = createMaps({ fromHome: f.sourceHome, toHome: f.machineHome });
  const classes = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json'), 'utf8'));
  const plan = files.planFiles({ fromHome: f.sourceHome, toHome: f.machineHome, classes, maps });
  const writer = createManifestWriter({ targetRoot: f.targetRoot, fs: counting });
  files.applyFiles(plan, { maps, manifest: writer });

  assert.deepEqual(opened.filter((file) => file.startsWith(f.sourceRoot)), [], 'no source file was opened');
  assert.deepEqual(writer.entries(), before.entries, 'the manifest is unchanged');
  assert.deepEqual(readManifest(f.targetRoot).entries, before.entries, 'and so is the file on disk');
});

test('a missing manifest is a refusal, never a silent pass', async (t) => {
  const f = fixture(t);
  await runMigrate(dataRun(f));
  fs.rmSync(path.join(f.targetRoot, 'migrate', MANIFEST_NAME));
  const outcome = verifyFiles({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, manifest: readManifest(f.targetRoot), maps: createMaps(), transform: files.runTransformer, fs });
  assert.equal(outcome.ok, false);
  assert.match(outcome.mismatches[0], /no files-manifest\.json/);
  // The refusal keeps the same return SHAPE as a pass: `sourceChangedSinceTransform` is present (0) even
  // when there is no manifest to read.
  assert.equal(outcome.sourceChangedSinceTransform, 0);
});

// A copy entry that records its SOURCE rel, whose source vanished under the pass, is reported by
// the verify-files STEP as a COUNT (`vanished`), never a refusal -- while a genuine loss is still named.
// The return SHAPE of `verifyFiles` itself is unchanged (a sink, not a fifth key), so a caller comparing
// it exactly is unaffected.
test('the verify-files step counts a vanished-source entry as `vanished`, and still refuses a real loss', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.targetRoot, 'migrate'), { recursive: true });
  // A target that IS there (its source is present too), and one whose target and source have both gone.
  write(path.join(f.targetRoot, 'data', 'vapid.json'), '{"publicKey":"k"}\n', 0o600);
  const here = fs.readFileSync(path.join(f.targetRoot, 'data', 'vapid.json'));
  const writer = createManifestWriter({ targetRoot: f.targetRoot });
  writer.record({ rel: 'data/vapid.json', action: 'copy', bytes: here.length, sha256: sha(here), mode: 0o600, src: 'data/vapid.json' });
  writer.record({ rel: 'data/gone.jsonl', action: 'copy', bytes: 3, sha256: sha(Buffer.from('abc')), mode: 0o644, src: 'data/gone.jsonl' });
  writer.flush({ force: true });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.deepEqual(step.mismatches, []);
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, ['data/gone.jsonl']);
  // The raw verifier keeps EXACTLY its four-key shape: the tolerance is reported through the sink, and
  // so the two callers that compare `verifyFiles`'s return value exactly do not see a new key.
  assert.deepEqual(Object.keys(verifyFiles({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, manifest: readManifest(f.targetRoot), maps: createMaps() })), ['ok', 'checked', 'mismatches', 'sourceChangedSinceTransform']);
});

// The receipt's `files.vanished` line comes from `applied.vanished` (files-manifest.js `writeReceipt`),
// which a full run fills in `applyFiles` and a `--sync` pass fills in `syncApplied` -- so both paths report
// a vanished source the same way. The run result is asserted at the top of this file; this pins the receipt.
test('the receipt names a vanished source in its `files.vanished` count', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(dataRun(f));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));

  const synthetic = {
    ...result,
    files: { ...result.files, applied: { ...result.files.applied, vanished: { count: 2, sample: ['data/a.jsonl', 'data/b.jsonl'] } } },
  };
  const written = writeReceipt({ targetRoot: f.targetRoot, sourceRoot: f.sourceRoot, result: synthetic, fs });
  assert.match(written.postcondition, /written/);
  const receipt = JSON.parse(fs.readFileSync(path.join(f.targetRoot, RECEIPT_NAME), 'utf8'));
  assert.deepEqual(receipt.files.vanished, { count: 2, sample: ['data/a.jsonl', 'data/b.jsonl'] });

  // A run with nothing vanished reports the zero shape, never a missing key.
  writeReceipt({ targetRoot: f.targetRoot, sourceRoot: f.sourceRoot, result, fs });
  const clean = JSON.parse(fs.readFileSync(path.join(f.targetRoot, RECEIPT_NAME), 'utf8'));
  assert.deepEqual(clean.files.vanished, { count: 0, sample: [] });
});

// ── the rotating-store copy entry (defect 2) ─────────────────────────────────────────────────────────
//
// A from-scratch COPY entry records only its target-relative `rel` (files.js `recordCopy`), never a `src`.
// Under a store the live source ROTATES -- it unlinks a file and writes its successor while the pass runs
// -- the target is gone and so is its same-named source: the SAME non-event the recorded-`src` rule
// tolerates, so it must not be refused. The rule is scoped to the stores the source is known to rotate
// (`ROTATING_COPY_PREFIXES`); a copy entry anywhere else, and a copy entry whose source is STILL there,
// both keep the honest refusal. Every rel below is a made-up path under os.tmpdir().

// A writer seeded with ONE entry, so the manifest is a whole file the step reads back.
function manifestWith(f, entry) {
  fs.mkdirSync(path.join(f.targetRoot, 'migrate'), { recursive: true });
  const writer = createManifestWriter({ targetRoot: f.targetRoot });
  writer.record(entry);
  writer.flush({ force: true });
}

test('defect 2: a copy entry under a rotating store whose source AND target both vanished is not a refusal', (t) => {
  const f = fixture(t);
  const rel = 'data/scrollback-archive/hour-01.rows.jsonl';
  manifestWith(f, { rel, action: 'copy', bytes: 5, sha256: sha(Buffer.from('rows\n')), mode: 0o644 }); // no src

  // Neither side exists: the source sealed the plain part to `.gz` and unlinked it under the pass. The
  // raw verifier tolerates it and the step counts it -- never a `missing from the target` refusal.
  const direct = verifyFiles({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, manifest: readManifest(f.targetRoot), maps: createMaps() });
  assert.equal(direct.ok, true, JSON.stringify(direct.mismatches));
  assert.deepEqual(direct.mismatches, []);

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.deepEqual(step.mismatches, []);
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, [rel]);
});

test('defect 2: the SAME rule covers the top-level session store', (t) => {
  const f = fixture(t);
  const rel = 'sessions/old-run/transcript.txt';
  manifestWith(f, { rel, action: 'copy', bytes: 3, sha256: sha(Buffer.from('abc')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, [rel]);
});

test('defect 2: a rotating-store copy entry missing from the target while its source is STILL there stays a refusal', (t) => {
  const f = fixture(t);
  const rel = 'data/scrollback-archive/hour-02.rows.jsonl';
  // The SOURCE is on disk; only the target is gone. Nothing rotated -- this is a genuine loss.
  write(path.join(f.sourceRoot, ...rel.split('/')), 'rows\n');
  manifestWith(f, { rel, action: 'copy', bytes: 5, sha256: sha(Buffer.from('rows\n')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, false);
  assert.deepEqual(step.mismatches, [`${rel}: missing from the target`]);
  assert.equal(step.vanished.count, 0, 'a source that is still there is never counted vanished');
});

test('defect 2: a copy entry OUTSIDE the rotating stores keeps the honest refusal when both sides vanish', (t) => {
  const f = fixture(t);
  // `data/config.json` is not a rotating store; this copy entry records no `src`, so nothing can be told
  // from a real loss -- the pre-existing rule, unchanged (the sync suite's test pins the same boundary).
  const rel = 'data/config.json';
  manifestWith(f, { rel, action: 'copy', bytes: 3, sha256: sha(Buffer.from('{}\n')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, false);
  assert.deepEqual(step.mismatches, [`${rel}: missing from the target`]);
  assert.equal(step.vanished.count, 0);
});

test('defect 2: an ARCHIVE entry names no src, and its `legacy-archive/` rel is not a store prefix, so it is not excused', (t) => {
  const f = fixture(t);
  // An archive rel carries the `legacy-archive/` prefix, so `srcRoot + rel` is never the source: the rule
  // must NOT fire for it (its source, if any, is resolved elsewhere).
  const rel = 'legacy-archive/sessions/old-run/transcript.txt';
  manifestWith(f, { rel, action: 'archive', bytes: 3, sha256: sha(Buffer.from('abc')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, false);
  assert.deepEqual(step.mismatches, [`${rel}: missing from the target`]);
  assert.equal(step.vanished.count, 0);
});

test('defect 2: an entry that DOES record `src` keeps the recorded-src rule (a rotating rel is not needed)', (t) => {
  const f = fixture(t);
  // A sync-style copy entry: rel is a plain path (not a rotating store), but it records `src`, whose file
  // has vanished -- tolerated by the pre-existing rule, proving the fix is additive.
  const rel = 'data/lane-reports/r1.json';
  write(path.join(f.sourceRoot, ...rel.split('/')), '{"r":1}\n'); // the source is HERE at record time...
  manifestWith(f, { rel, action: 'copy', bytes: 7, sha256: sha(Buffer.from('{"r":1}\n')), mode: 0o644, src: rel });
  fs.rmSync(path.join(f.sourceRoot, ...rel.split('/'))); // ...and rotates away before verify
  fs.rmSync(path.join(f.targetRoot, ...rel.split('/')), { force: true });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, [rel]);
});

// ── the rotating ARCHIVE store (defect 3) ────────────────────────────────────────────────────────────
//
// A legacy home's `live-data/backups/` holds daily brain backups that ROTATE: a new one is written and
// the oldest is unlinked. They are ARCHIVE entries -- rel `legacy-archive/live-data/backups/<name>`, no
// `src`. files.js's `archiveDst` maps EVERY segment through `maps.mapName`, so an archived brand-carrying
// name is stored in the CURRENT brand while the file on disk may still carry the LEGACY one. Stripping
// `legacy-archive/` and checking that path alone (the operator hand patch) would read the still-present
// legacy-brand source as "gone"; the rule therefore probes the stored spelling AND its reverse-spelling
// (brand.js `renameSpelling`, never a hard-coded brand) and tolerates only when EVERY candidate is absent.
//
// The brand comes from ../lib/brand, so the names hold in tools and in an oss export (where the pair is
// renamed). Every rel/name below is made up.

const legacyBrand = LEGACY.spellings[0];
// A backup name in the LEGACY brand (what the live source on disk carries) and the same name as the
// archive stores it -- reverse-mapped from legacy to current through the brand helper.
const legacyBackup = `${legacyBrand}-brain-2026-01-01.db`;
const archivedBackup = renameSpelling(legacyBackup, LEGACY.spellings, CURRENT.spellings);
const archiveRel = (name) => `legacy-archive/live-data/backups/${name}`;

test('defect 3: a brand-renamed backup archive whose source rotated away is not a refusal', (t) => {
  const f = fixture(t);
  const rel = archiveRel(archivedBackup);
  manifestWith(f, { rel, action: 'archive', bytes: 7, sha256: sha(Buffer.from('backup\n')), mode: 0o644 });

  // Neither the stored spelling nor its legacy reverse is on disk: the backup rotated out under the pass.
  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.deepEqual(step.mismatches, []);
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, [rel]);
});

test('defect 3: the same backup whose LEGACY-spelled source is still there stays a refusal', (t) => {
  const f = fixture(t);
  const rel = archiveRel(archivedBackup);
  // The source is here under its LEGACY brand -- the spelling the bare stripped rel would NOT find. If
  // the reverse-spelled candidate were not probed, this still-present source would be excused.
  write(path.join(f.sourceRoot, 'live-data', 'backups', legacyBackup), 'backup\n');
  manifestWith(f, { rel, action: 'archive', bytes: 7, sha256: sha(Buffer.from('backup\n')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, false, 'a source that still exists is never excused');
  assert.deepEqual(step.mismatches, [`${rel}: missing from the target`]);
  assert.equal(step.vanished.count, 0);
});

test('defect 3: the same backup is ALSO a refusal when only the STORED spelling is on disk', (t) => {
  const f = fixture(t);
  const rel = archiveRel(archivedBackup);
  // The other candidate: a source already carrying the current brand (a store mid-relabel). Any candidate
  // present keeps the refusal, so neither spelling alone may excuse the loss.
  write(path.join(f.sourceRoot, 'live-data', 'backups', archivedBackup), 'backup\n');
  manifestWith(f, { rel, action: 'archive', bytes: 7, sha256: sha(Buffer.from('backup\n')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, false, 'the stored spelling is probed too');
  assert.deepEqual(step.mismatches, [`${rel}: missing from the target`]);
  assert.equal(step.vanished.count, 0);
});

test('defect 3: an unbranded backup name that rotated away is not a refusal', (t) => {
  const f = fixture(t);
  const rel = archiveRel('pre-relabel-backfill-2026-02-02.db');
  manifestWith(f, { rel, action: 'archive', bytes: 3, sha256: sha(Buffer.from('bk\n')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, [rel]);
});

test('defect 3: an archive under live-data/ but OUTSIDE backups/ keeps the honest refusal', (t) => {
  const f = fixture(t);
  // Under the archive dir and under live-data/, but not the rotating backup store: the rel does not
  // resolve to a source, so a missing target stays a refusal (the pre-existing rule, unchanged).
  const rel = 'legacy-archive/live-data/sessions/old-run/transcript.txt';
  manifestWith(f, { rel, action: 'archive', bytes: 3, sha256: sha(Buffer.from('abc')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, false);
  assert.deepEqual(step.mismatches, [`${rel}: missing from the target`]);
  assert.equal(step.vanished.count, 0);
});

// ── defect 3b: the forward rename is many-to-one ─────────────────────────────────────────────────────
//
// Once the brands differ, several legacy spellings (hyphenated, underscored, camel, bare) forward-rename to
// the SAME current word, so a stored backup name cannot be reversed to one spelling. The brain writes its
// daily backups in the HYPHENATED spelling, so that one is pinned here (the fixture brand's spellings).
const hyphenatedLegacy = `${legacyBrandFixture.stem}-${legacyBrandFixture.final}`;
const bareLegacy = legacyBrandFixture.bare;

test('defect 3b: a still-present daily backup in the hyphenated legacy spelling is verified, never excused', (t) => {
  const f = fixture(t);
  const onDisk = `${hyphenatedLegacy}-brain-2026-01-03T00-00-00-daily.db`;
  const rel = archiveRel(renameSpelling(onDisk, LEGACY.spellings, CURRENT.spellings));
  write(path.join(f.sourceRoot, 'live-data', 'backups', onDisk), 'backup\n');
  manifestWith(f, { rel, action: 'archive', bytes: 7, sha256: sha(Buffer.from('backup\n')), mode: 0o644 });

  const step = runVerifyFilesStep({ targetRoot: f.targetRoot, srcRoot: f.sourceRoot, maps: createMaps() });
  assert.equal(step.ok, false, 'a backup that still exists under any legacy spelling is never excused');
  assert.deepEqual(step.mismatches, [`${rel}: missing from the target`]);
  assert.equal(step.vanished.count, 0);
});

test('defect 3b: with UNEQUAL brands (pinned in the tools layout too) every legacy spelling of a stored name is probed', () => {
  // A brand pair shaped like the exported one: each legacy spelling maps to a current word by case only,
  // so the lower-case legacy spellings collide. Made-up word; no real brand is involved.
  const current = LEGACY.spellings.map((s) => (s === s.toUpperCase() ? 'ZEPHO' : s[0] === s[0].toUpperCase() ? 'Zepho' : 'zepho'));
  const brand = { legacy: LEGACY.spellings, current };
  const stored = 'live-data/backups/zepho-brain-2026-01-03.db';
  const rels = rotatingArchiveSourceRels(`legacy-archive/${stored}`, brand);
  assert.equal(rels[0], stored, 'the stored spelling is probed first');
  for (const legacy of [hyphenatedLegacy, bareLegacy]) {
    assert.ok(rels.includes(`live-data/backups/${legacy}-brain-2026-01-03.db`), `${legacy} is probed: ${JSON.stringify(rels)}`);
  }
  for (const r of rels.slice(1)) {
    assert.equal(renameSpelling(r, brand.legacy, brand.current), stored, `${r} forward-renames to the stored name`);
  }
  // With EQUAL brands (the tools checkout) the same rel collapses to the stored name alone.
  assert.deepEqual(rotatingArchiveSourceRels(`legacy-archive/${stored}`, { legacy: LEGACY.spellings, current: LEGACY.spellings }), [stored]);
});

