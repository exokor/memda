'use strict';

// Drives tools/fs-event-census.js's pure classifier and aggregator
// with synthetic paths, so the category table is pinned without watching a real filesystem.
// Nothing here spawns a process, opens a path or watches anything.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const census = require('../tools/fs-event-census.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');

// The CTM project's directory as THIS tree spells it, taken from the layout table so the fixtures
// carry no literal layout name (and stay true in the export tree).
const CTM_DIR = projectDirs().ctm;

// A synthetic non-temp path under the CTM project: classified 'other', with no family.
const PROJECT_SERVER = `/Users/example-alice/src/project/${CTM_DIR}/server.js`;

// The temp-dir rule is prefix-based (`/\/T\/|\/private\/tmp\/|\/tmp\//`), and the census
// always feeds absolute paths (`path.join(root, name)`), so the fixture snippets are fed here
// with the temp prefix they carry on this host. The ~/.memda/data prefix is a literal, not
// os.homedir(): under the hermetic runner HOME lives inside $TMPDIR, which the temp-dir rule
// would (correctly) claim.
const TMP = '/private/var/folders/zz/abc123/T';
const DATA = '/Users/example/.memda/data';

// One path per category (plus the two lock-file shapes), exactly the
// fixture snippets carrying their host prefix.
const FIXTURES = [
  ['sqlite write-lock claim files', `${TMP}/ctm-queue-engine-v5ZBGj/.core.db.write-lock.35166.0.1792812992100.848b1edc.tmp`],
  ['sqlite write-lock claim files', `${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock`],
  ['test-slot broker', `${TMP}/ctm-memda-test-slots/.claim-uP7h6D/owner.json`],
  ['test-slot broker', `${TMP}/ctm-memda-test-slots/.admission-queue.json`],
  ['transcript archive cache', `${DATA}/transcript-archive-cache/3f9c1a/3.bin`],
  ['other test temp dirs', `${TMP}/raf-site-lint-tree-5jdQ4I/${CTM_DIR}/public`],
  ['other test temp dirs', '/private/tmp/ctm-park-journal-run-ab12/deadbeef.json'],
  ['git objects/refs', '/Users/example-alice/src/project/.git/objects/ab/cdef'],
  ['tool session traces', '/Users/example-alice/.example-tool/trace/session.jsonl'],
  ['macOS apps (Library)', '/Users/example-alice/Library/Application Support/Codex/cache.bin'],
  ['other', PROJECT_SERVER],
  ['other', `${DATA}/brain.db`],
];

test('classifyPath names the category of each fixture path', () => {
  for (const [expected, p] of FIXTURES) {
    assert.equal(census.classifyPath(p), expected, p);
  }
});

test('classifyPath tolerates a missing or empty name as unclassified', () => {
  assert.equal(census.classifyPath(null), 'other');
  assert.equal(census.classifyPath(undefined), 'other');
  assert.equal(census.classifyPath(''), 'other');
});

test('specific rules win over the temp-dir catch-all (table order is the contract)', () => {
 // A lock claim file and a broker file both live under $TMPDIR, and a cached archive could
 // be copied into a test temp dir: the specific rule must win in each case.
  assert.equal(census.classifyPath(`${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock`), 'sqlite write-lock claim files');
  assert.equal(census.classifyPath(`${TMP}/ctm-memda-test-slots/.claim-uP7h6D/owner.json`), 'test-slot broker');
  assert.equal(census.classifyPath(`${TMP}/ctm-render-copy/transcript-archive-cache/ab/1.bin`), 'transcript archive cache');
 // And the .write-lock.mutex lock DB is a lock-file event too.
  assert.equal(census.classifyPath('/Users/example-alice/.memda/data/brain.db.write-lock.mutex'), 'sqlite write-lock claim files');
});

test('CATEGORY_NAMES lists every category with "other" last', () => {
  assert.equal(census.CATEGORY_NAMES.at(-1), 'other');
  for (const name of [
    'sqlite write-lock claim files',
    'test-slot broker',
    'transcript archive cache',
    'other test temp dirs',
    'git objects/refs',
    'tool session traces',
    'macOS apps (Library)',
    'other',
  ]) {
    assert.ok(census.CATEGORY_NAMES.includes(name), name);
  }
  assert.equal(new Set(census.CATEGORY_NAMES).size, census.CATEGORY_NAMES.length);
});

test('aggregator counts each path into its category and reports sorted shares summing to 1', () => {
  const aggregator = census.createAggregator();
  for (const [, p] of FIXTURES) aggregator.record(p);
  assert.equal(aggregator.total, FIXTURES.length);

  const report = aggregator.report(3);
  assert.deepEqual(Object.keys(report), ['total', 'perSecond', 'categories'], 'exactly the expected JSON shape');
  assert.equal(report.total, FIXTURES.length);
  assert.equal(report.perSecond, Math.round((FIXTURES.length / 3) * 100) / 100);

  const byName = new Map(report.categories.map((c) => [c.name, c.count]));
  assert.equal(byName.get('sqlite write-lock claim files'), 2);
  assert.equal(byName.get('test-slot broker'), 2);
  assert.equal(byName.get('transcript archive cache'), 1);
  assert.equal(byName.get('other test temp dirs'), 2);
  assert.equal(byName.get('git objects/refs'), 1);
  assert.equal(byName.get('tool session traces'), 1);
  assert.equal(byName.get('macOS apps (Library)'), 1);
  assert.equal(byName.get('other'), 2);

  const sum = report.categories.reduce((acc, c) => acc + c.share, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `shares sum to ${sum}`);

  const counts = report.categories.map((c) => c.count);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a), 'categories sorted by count desc');
});

test('aggregator on an empty sample reports zeroes, not NaN', () => {
  const report = census.createAggregator().report(5);
  assert.deepEqual(Object.keys(report), ['total', 'perSecond', 'categories']);
  assert.equal(report.total, 0);
  assert.equal(report.perSecond, 0);
  for (const category of report.categories) {
    assert.equal(category.count, 0);
    assert.equal(category.share, 0);
  }
  assert.equal(report.categories.length, census.CATEGORY_NAMES.length);
});

test('parseArgs takes --seconds, repeated --root and --json', () => {
  assert.deepEqual(census.parseArgs(['--seconds', '30', '--json']), { seconds: 30, roots: [], json: true });
  assert.deepEqual(census.parseArgs(['--seconds', '3', '--root', '/a', '--root', '/b']), { seconds: 3, roots: ['/a', '/b'], json: false });
});

test('parseArgs rejects a missing or malformed window and unknown arguments', () => {
  assert.throws(() => census.parseArgs([]), census.UsageError);
  assert.throws(() => census.parseArgs(['--seconds', '0']), census.UsageError);
  assert.throws(() => census.parseArgs(['--seconds', 'nope']), census.UsageError);
  assert.throws(() => census.parseArgs(['--seconds', '3', '--root']), census.UsageError);
  assert.throws(() => census.parseArgs(['--seconds', '3', '--nope']), census.UsageError);
});

test('runCensus refuses a non-positive window before it watches anything', () => {
 // No watcher is ever created for these calls, so this stays hermetic.
  assert.throws(() => census.runCensus({ seconds: 0 }), census.UsageError);
  assert.throws(() => census.runCensus({ seconds: undefined }), census.UsageError);
});

test('default roots are $TMPDIR and ~/.memda/data', () => {
  assert.deepEqual(census.defaultRoots(), [os.tmpdir(), path.join(os.homedir(), '.memda', 'data')]);
});

test('formatTable prints a count/share line per category', () => {
  const aggregator = census.createAggregator();
  aggregator.record(`${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock`);
  aggregator.record(PROJECT_SERVER);
  const table = census.formatTable(aggregator.report(2), 2);
  const lines = table.split('\n');
  assert.match(lines[0], /^total 2 events over 2s \(1\/s\)$/);
  assert.ok(lines.includes('       1  50.0%  sqlite write-lock claim files'), table);
  assert.ok(lines.includes('       1  50.0%  other'), table);
  assert.equal(lines.length, 2 + census.CATEGORY_NAMES.length);
});

// ---------------------------------------------------------------------------
// New unique paths per category, the 200,000 cap, and --families.
// Event counts cannot see the difference between one hot name and 10,000 distinct ones,
// which is the difference fseventsd's memory responds to.
// ---------------------------------------------------------------------------
test('every category row carries newUnique (distinct paths) beside count (events)', () => {
  const aggregator = census.createAggregator();
  const hot = `${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock`;
  for (let i = 0; i < 5; i += 1) aggregator.record(hot);
  for (let i = 0; i < 3; i += 1) aggregator.record(`${TMP}/ctm-staging-run-${i}/core.db.write-lock`);

  const report = aggregator.report(1);
  assert.deepEqual(Object.keys(report), ['total', 'perSecond', 'categories'], 'the top-level shape is unchanged');
  const lock = report.categories.find((c) => c.name === 'sqlite write-lock claim files');
  assert.equal(lock.count, 8, 'events still count every write');
  assert.equal(lock.newUnique, 4, 'one hot name + three staged names');
  assert.equal(lock.capped, false);
 // Categories with nothing delivered report 0 new unique, never undefined.
  const other = report.categories.find((c) => c.name === 'tool session traces');
  assert.equal(other.count, 0);
  assert.equal(other.newUnique, 0);
  assert.equal(other.capped, false);
});

test('newUnique stops at the cap and flips capped:true only on a further distinct path', () => {
  const aggregator = census.createAggregator({ newUniqueCap: 3 });
  for (const n of ['aaaaaa', 'bbbbbb', 'cccccc', 'dddddd', 'eeeeee']) {
    aggregator.record(`${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock.${n}`);
  }

  const locked = aggregator.report(1).categories.find((c) => c.name === 'sqlite write-lock claim files');
  assert.equal(locked.count, 5);
  assert.equal(locked.newUnique, 3, 'counted distinct paths stop at the cap');
  assert.equal(locked.capped, true);

 // A repeat of an already-counted path is not a cap event.
  const quiet = census.createAggregator({ newUniqueCap: 2 });
  quiet.record(`${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock.aaaaaa`);
  quiet.record(`${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock.aaaaaa`);
  const quietRow = quiet.report(1).categories.find((c) => c.name === 'sqlite write-lock claim files');
  assert.equal(quietRow.count, 2);
  assert.equal(quietRow.newUnique, 1);
  assert.equal(quietRow.capped, false, 'a hot repeat of one name never trips the cap');
});

test('familyOf names the producer under the TMPDIR root and strips its random suffix', () => {
  assert.equal(census.familyOf(`${TMP}/ctm-queue-engine-v5ZBGj/${CTM_DIR}/public`), 'ctm-queue-engine');
  assert.equal(census.familyOf('/private/tmp/ctm-park-journal-run-ab12/deadbeef.json'), 'ctm-park-journal-run-ab');
  assert.equal(census.familyOf('/tmp/root-node-test-wrapper-artifacts-9fQ2Lm/x'), 'root-node-test-wrapper-artifacts');
 // The broker dir is one family whatever its staging children are called.
  assert.equal(census.familyOf(`${TMP}/ctm-memda-test-slots/.claim-1234/owner.json`), 'ctm-memda-test-slots');
  assert.equal(census.familyOf(`${TMP}/ctm-memda-test-slots/owner.json`), 'ctm-memda-test-slots');
 // Not under a TMPDIR root → no family.
  assert.equal(census.familyOf(PROJECT_SERVER), null);
  assert.equal(census.familyOf(''), null);
  assert.equal(census.familyOf(null), null);
});

test('the report carries top families by newUnique only when asked', () => {
  const aggregator = census.createAggregator();
  for (let i = 0; i < 4; i += 1) aggregator.record(`${TMP}/ctm-queue-engine-v5ZBGj/core.db.write-lock`);
  aggregator.record(`${TMP}/ctm-memda-test-slots/.claim-1/owner.json`);
  aggregator.record(PROJECT_SERVER);

  assert.equal('families' in aggregator.report(1), false, 'callers see no new key');
  const withFamilies = aggregator.report(1, { families: true });
  assert.deepEqual(Object.keys(withFamilies), ['total', 'perSecond', 'categories', 'families']);
  assert.deepEqual(withFamilies.families.map((f) => [f.name, f.newUnique, f.count]), [
    ['ctm-queue-engine', 1, 4],
    ['ctm-memda-test-slots', 1, 1],
  ]);
  assert.equal(withFamilies.total, 6, 'the non-temp path counts in total but in no family');
});

test('families are capped at the top N by newUnique', () => {
  const aggregator = census.createAggregator();
  const total = census.FAMILY_TOP_N + 5;
  for (let i = 0; i < total; i += 1) {
 // A family name that the suffix strippers leave alone (no digit run, no 6+ alnum tail),
 // holding i+1 distinct paths, so family i's newUnique is exactly i+1.
    const family = `ctm-run-${String.fromCharCode(97 + i)}`;
    for (let j = 0; j <= i; j += 1) aggregator.record(`${TMP}/${family}/file-${j}`);
  }
  const families = aggregator.report(1, { families: true }).families;
  assert.equal(families.length, census.FAMILY_TOP_N, 'the tail beyond the top N is not reported');
  assert.deepEqual(families.map((f) => f.newUnique), [...families.map((f) => f.newUnique)].sort((a, b) => b - a), 'sorted by newUnique');
  assert.equal(families[0].newUnique, total, 'the busiest producer leads');
});

test('parseArgs takes --families and keeps the pinned key set when it is absent', () => {
  assert.deepEqual(census.parseArgs(['--seconds', '30', '--json']), { seconds: 30, roots: [], json: true });
  assert.deepEqual(census.parseArgs(['--seconds', '30', '--families']), { seconds: 30, roots: [], json: false, families: true });
});

test('runCensus refuses a non-positive window before it watches anything (with families)', () => {
  assert.throws(() => census.runCensus({ seconds: 0, families: true }), census.UsageError);
});
