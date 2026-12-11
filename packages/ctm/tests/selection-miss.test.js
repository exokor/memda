'use strict';
// @test-inputs: ../lib/landing/selection-miss.js ../lib/landing/failure-identity.js
// Part 2 of the pre-commit-miss record: `lib/landing/selection-miss.js`.
//
// Tier: unit. `buildSelectionMisses` is pure-ish — the repository is reached only through the injected
// `listCommits`/`treeOf`/`readRecordByTree` — so every verdict case (selected / not selected / deferred
// / no record / phase identity / culprit known vs unknown / truncation) runs on in-memory fakes, and the
// writer's fs edge runs against a TEMP dir. Nothing here touches the real repository, a real git dir, a
// gate or a queue, and every id is a made-up fixture.
//
// The verdicts are pinned name by name against `selection-miss.js#VERDICTS` so a renamed verdict fails
// here rather than silently changing what a reader of past records sees.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const selectionMiss = require('../lib/landing/selection-miss');
const failureIdentity = require('../lib/landing/failure-identity');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const PHASES = ['ctm-lint', 'memda-lint', 'stabilization-lint'];

// ── fixtures (made-up ids only) ─────────────────────────────────────────────────────────────────

const sha = (char) => char.repeat(40);
const testKey = (file) => failureIdentity.identityKey({ kind: 'test', phase: '', key: file });
const lintKey = (phase, cmd) => failureIdentity.identityKey({ kind: 'lint', phase, key: cmd });
const phaseKey = (phase) => failureIdentity.identityKey({ kind: 'phase', phase, key: phase });

// The project directory comes from the layout table, never spelled literally
// (lint/layout-literal-lint.js): the export renames `packages/ctm/` to `packages/ctm/`, so a
// literal fixture path (or one asserted against a literal) would go stale in the destination.
const CTM_DIR = projectDirs().ctm;
const FILE_A = `${CTM_DIR}/tests/fixture-a.test.js`;
const FILE_B = `${CTM_DIR}/tests/fixture-b.test.js`;

function precommitRecord({ tree, selected = [], deferred = [], failed = [], deferredTruncated, deferredCount }) {
  const record = { contract: 1, event: 'precommit_run', tree, selected, deferred, failed };
  if (deferredTruncated !== undefined) record.deferredTruncated = deferredTruncated;
  if (deferredCount !== undefined) record.deferredCount = deferredCount;
  return record;
}

/** Injected repository readers over in-memory maps: `trees[commit] = tree`, `records[tree] = record`. */
function readers({ commits = [], trees = {}, records = {} } = {}) {
  return {
    listCommits: () => commits,
    treeOf: (commit) => trees[commit] || null,
    readRecordByTree: (tree) => records[tree] || null,
    phases: PHASES,
  };
}

function build(input) {
  const misses = selectionMiss.buildSelectionMisses(input);
  return misses;
}

function verdictOf(input) {
  const misses = build(input);
  return misses.length ? misses[0].verdict : null;
}

// ── the verdict rules ───────────────────────────────────────────────────────────────────────────

test('a member whose pre-commit SELECTED the file is selected_but_passed', () => {
  const commit = sha('1');
  const tree = sha('a');
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_A] }) } }),
  }), 'selected_but_passed');
});

test('a member whose pre-commit DEFERRED the file is deferred_over_budget', () => {
  const commit = sha('1');
  const tree = sha('a');
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, deferred: [FILE_A] }) } }),
  }), 'deferred_over_budget');
});

test('a member with a record that never named the file is not_selected', () => {
  const commit = sha('1');
  const tree = sha('a');
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_B] }) } }),
  }), 'not_selected');
});

test('a member whose tree has no record at all is no_precommit_record', () => {
  const commit = sha('1');
  const tree = sha('a');
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: {} }),
  }), 'no_precommit_record');
});

// ── the capped `deferred` list (tools/fast-precommit.js#DEFERRED_RECORD_CAP) ───────────────────────
//
// A new record caps `deferred` at 200 and sets `deferredTruncated`: a file missing from a TRUNCATED
// list is not proof of "not deferred", so its member deferral is UNKNOWN (null), and the verdict is
// `unknown` rather than a wrong `not_selected`. Records without the flag are the complete list.

test('a truncated record with the file beyond the cap (neither selected nor listed) is unknown', () => {
  const commit = sha('1');
  const tree = sha('a');
  const miss = build({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({
      commits: [commit], trees: { [commit]: tree },
      records: { [tree]: precommitRecord({ tree, selected: [], deferred: [FILE_B], deferredTruncated: true, deferredCount: 3000 }) },
    }),
  })[0];
  assert.equal(miss.members[0].deferred, null, 'absence from a truncated list proves nothing');
  assert.equal(miss.verdict, 'unknown');
});

test('a truncated record with the file WITHIN the cap is still deferred_over_budget', () => {
  const commit = sha('1');
  const tree = sha('a');
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({
      commits: [commit], trees: { [commit]: tree },
      records: { [tree]: precommitRecord({ tree, selected: [], deferred: [FILE_A], deferredTruncated: true, deferredCount: 3000 }) },
    }),
  }), 'deferred_over_budget');
});

test('a truncated record that SELECTED the file is selected_but_passed', () => {
  const commit = sha('1');
  const tree = sha('a');
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({
      commits: [commit], trees: { [commit]: tree },
      records: { [tree]: precommitRecord({ tree, selected: [FILE_A], deferred: [], deferredTruncated: true, deferredCount: 3000 }) },
    }),
  }), 'selected_but_passed');
});

test('an old record (no deferredTruncated) with the file absent is still not_selected', () => {
  const commit = sha('1');
  const tree = sha('a');
  const miss = build({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_B] }) } }),
  })[0];
  assert.equal(miss.members[0].deferred, false, 'an untruncated list is complete: absence is false');
  assert.equal(miss.verdict, 'not_selected');
});

test('no landed members at all is unknown', () => {
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [] }),
  }), 'unknown');
});

test('a phase the fast pre-commit never runs is phase_not_in_precommit, whatever the members say', () => {
  const commit = sha('1');
  const tree = sha('a');
  const verdict = verdictOf({
    base: sha('b'), tip: sha('c'), identities: [phaseKey('ctm-render')],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_A] }) } }),
  });
  assert.equal(verdict, 'phase_not_in_precommit');
});

test('a lint identity whose phase the fast pre-commit DOES run is selected_but_passed', () => {
  const commit = sha('1');
  const tree = sha('a');
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [lintKey('ctm-lint', 'node tools/lint-parallel.js --config lint/lint-chain.json')],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree }) } }),
  }), 'selected_but_passed');
});

test('a lint phase the fast pre-commit never runs is phase_not_in_precommit even when a record exists', () => {
  const commit = sha('1');
  const tree = sha('a');
  const cmd = 'node bin/other-lint.js';
  // 'oss-lint' is the ROOT lint chain, which the fast pre-commit does not run: the phase rule is
  // checked FIRST, so a record for the member cannot turn this into selected_but_passed.
  assert.equal(verdictOf({
    base: sha('b'), tip: sha('c'), identities: [lintKey('oss-lint', cmd)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, failed: [cmd] }) } }),
  }), 'phase_not_in_precommit');
});

// ── the culprit scope ───────────────────────────────────────────────────────────────────────────

test('a known culprit narrows the verdict to that member; unknown looks at every member', () => {
  const [older, newer] = [sha('1'), sha('2')];
  const [treeOld, treeNew] = [sha('a'), sha('b')];
  const shared = {
    base: sha('c'), tip: sha('d'), identities: [testKey(FILE_A)],
    ...readers({
      commits: [older, newer],
      trees: { [older]: treeOld, [newer]: treeNew },
      // The OLDER member selected the file; the newer one did not.
      records: {
        [treeOld]: precommitRecord({ tree: treeOld, selected: [FILE_A] }),
        [treeNew]: precommitRecord({ tree: treeNew, selected: [FILE_B] }),
      },
    }),
  };
  const known = build({ ...shared, culprit: { commit: newer, jobId: 'job-2', source: 'advisory' } })[0];
  assert.equal(known.verdict, 'not_selected', 'the culprit member did not select the file');
  assert.equal(known.culprit.source, 'advisory');
  const unknown = build({ ...shared, culprit: null })[0];
  assert.equal(unknown.verdict, 'selected_but_passed', 'any member that selected it wins when no culprit is known');
});

test('a one-member range names its own culprit, source single_member', () => {
  const commit = sha('1');
  const tree = sha('a');
  const miss = build({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_A] }) } }),
  })[0];
  assert.deepEqual(miss.culprit, { commit, jobId: null, source: 'single_member' });
});

test('a caller-supplied culprit is normalised (a missing jobId is null, never undefined)', () => {
  const commit = sha('1');
  const miss = build({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    culprit: { commit, source: 'fix_request' },
    ...readers({ commits: [commit], trees: { [commit]: sha('a') }, records: {} }),
  })[0];
  assert.deepEqual(miss.culprit, { commit, jobId: null, source: 'fix_request' });
});

// ── the shape of the record ─────────────────────────────────────────────────────────────────────

test('every record carries the identity triple and the per-member facts', () => {
  const commit = sha('1');
  const tree = sha('a');
  const miss = build({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_A], failed: [FILE_A] }) } }),
  })[0];
  assert.deepEqual(miss.identity, { kind: 'test', phase: '', file: FILE_A });
  assert.equal(miss.truncated, false);
  assert.equal(miss.members.length, 1);
  assert.deepEqual(miss.members[0], { commit, tree, record: 'found', selected: true, deferred: false, ranAndFailed: true });
  assert.ok(selectionMiss.VERDICTS.includes(miss.verdict));
});

test('a member with no record reports selected: null and record: missing', () => {
  const commit = sha('1');
  const miss = build({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits: [commit], trees: {}, records: {} }),
  })[0];
  assert.deepEqual(miss.members[0], { commit, tree: null, record: 'missing', selected: null, deferred: false, ranAndFailed: false });
});

test('a range longer than the cap is truncated, and says so', () => {
  const commits = Array.from({ length: 51 }, (_, index) => sha(String(index % 10)));
  const miss = build({
    base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
    ...readers({ commits }),
  })[0];
  assert.equal(miss.truncated, true);
  assert.equal(miss.members.length, selectionMiss.MAX_MEMBERS);
});

test('an unparseable identity is skipped, never guessed at', () => {
  const misses = build({
    base: sha('b'), tip: sha('c'), identities: ['not-an-identity', '', null],
    ...readers({ commits: [] }),
  });
  assert.deepEqual(misses, []);
});

// ── the writer ──────────────────────────────────────────────────────────────────────────────────

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'selection-miss-test.'));
}

test('recordSelectionMisses writes one line per identity under <root>/selection-misses', async () => {
  const root = tempRoot();
  try {
    const misses = await selectionMiss.recordSelectionMisses({ root }, {
      base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A), testKey(FILE_B)],
      deps: readers({ commits: [] }),
    });
    assert.equal(misses.length, 2);
    const dir = path.join(root, 'selection-misses');
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    const lines = fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].contract, 1);
    assert.equal(lines[0].event, 'selection_miss');
    assert.equal(lines[0].verifyTip, sha('c'));
    assert.equal(lines[0].verifyBase, sha('b'));
    assert.equal(lines[0].identity.file, FILE_A);
    assert.ok(typeof lines[0].at === 'string' && lines[0].at.endsWith('Z'));
    assert.equal(files[0], `${lines[0].at.slice(0, 10)}.jsonl`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recordSelectionMisses correlates a landed commit to its pre-commit record by TREE', async () => {
  const root = tempRoot();
  try {
    const commit = sha('1');
    const tree = sha('a');
    const runsDir = path.join(root, 'precommit-runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, '2026-11-22.jsonl'), `${JSON.stringify(precommitRecord({ tree, selected: [FILE_A] }))}\n`);
    const misses = await selectionMiss.recordSelectionMisses({ root }, {
      base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)],
      // The record file's own date is inside the RECORD_WINDOW_DAYS window ONLY relative to that date;
      // pin `nowMs` so the correlation is deterministic and does not fall off the 14-day window as the
      // calendar advances (the writer test exercises the REAL readRecordIndex, so it needs a fixed now).
      deps: { listCommits: () => [commit], treeOf: () => tree, phases: PHASES, nowMs: Date.parse('2026-11-22T12:00:00Z') },
    });
    assert.equal(misses[0].verdict, 'selected_but_passed');
    assert.equal(misses[0].members[0].record, 'found');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recordSelectionMisses writes nothing (and no file) when there is no identity', async () => {
  const root = tempRoot();
  try {
    const misses = await selectionMiss.recordSelectionMisses({ root }, { base: sha('b'), tip: sha('c'), identities: [], deps: readers() });
    assert.deepEqual(misses, []);
    assert.equal(fs.existsSync(path.join(root, 'selection-misses')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recordSelectionMisses never throws into the verifier and warns once on an fs failure', async () => {
  const root = tempRoot();
  try {
    // A FILE where the directory must go: mkdirSync throws, the catch REPORTs, and [] comes back.
    fs.writeFileSync(path.join(root, 'selection-misses'), 'not a directory');
    const chunks = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); return write(chunk, ...rest); };
    let misses;
    try {
      misses = await selectionMiss.recordSelectionMisses({ root }, {
        base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)], deps: readers(),
      });
    } finally {
      process.stderr.write = write;
    }
    assert.deepEqual(misses, []);
    assert.match(chunks.join(''), /\[selection-miss\] record not written:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recordSelectionMisses with no ctx.root is a no-op', async () => {
  assert.deepEqual(await selectionMiss.recordSelectionMisses(null, { base: sha('b'), tip: sha('c'), identities: [testKey(FILE_A)] }), []);
});

// ── the export-layout relays, and the classified-new narrowing ──────────────────────────────────
//
// The `export-layout` phase judges files in the EXPORTED tree, so its reds never carry a runner row
// (`- <file>.test.js: …`) — it prints ONE opener per file it ran instead
// (`export-layout: <tools-file> fails in the export layout as <mapped> (…)`,
// the export-layout runner's default run). A run whose own identity list carries
// `phase\0export-layout\0export-layout` alone must still get a row naming the tools-side FILE, because
// that file is what `members[].selected` is judged against.
//
// The second case is the miss itself: the caller used to hand the recorder the CLASSIFIED-NEW
// list alone whenever the base classification answered, and that list is an EMPTY array on an
// `advance_no_new`/debt FAIL (`fence-decision.js:77-78`) — truthy, so the recorder wrote nothing at all
// (it named `tests-integration/migrate-export-e2e.test.js`; no row exists).

const EXPORT_FILE = `${CTM_DIR}/tests-integration/export-layout-fixture.test.js`;
// The opener's second spelling is the EXPORTED tree's path, and the recorder never reads it (the
// identity carries the first, tools-side file). That spelling would be this repository's layout in the
// other tree, which layout-literal-lint forbids a test literal to spell, so the mapped side is a
// layout-free stand-in -- the line's two-spelling shape is what matters here.
const EXPORT_MAPPED = 're-mapped/tests-integration/export-layout-fixture.test.js';
const exportKey = (file) => failureIdentity.identityKey({ kind: 'test', phase: 'export-layout', key: file });

/** One `export-layout` phase transcript, opener first (the gate's own line order). */
function exportLayoutLog(...extra) {
  return [
    '[test-gate] >>> export-layout',
    `export-layout: ${EXPORT_FILE} fails in the export layout as ${EXPORT_MAPPED} (pass 0, fail 1; counts from footer; exit 1; tap complete)`,
    'export-layout:   not ok 1 - the exported tree migrates a legacy home',
    ...extra,
    '[test-gate] FAIL  export-layout (exit 1, 171s wall, 0.70 cores, idle@start 0.1, foreign-test-procs 22)',
    '',
  ].join('\n');
}

test('exportLayoutIdentities names the tools file from the phase opener line', () => {
  assert.deepEqual(selectionMiss.exportLayoutIdentities(exportLayoutLog()), [exportKey(EXPORT_FILE)]);
});

test('exportLayoutIdentities drops a file the phase itself excused', () => {
  const log = exportLayoutLog(`export-layout: quarantined: ${EXPORT_FILE} :: (file) (tools/export/quarantine/oss/quarantine.json); not counted as a failure`);
  assert.deepEqual(selectionMiss.exportLayoutIdentities(log), [], 'an excused file is not a failure the run named');
});

test('exportLayoutIdentities ignores the INCONCLUSIVE and not-run spellings (they name no failure)', () => {
  const log = [
    `export-layout: INCONCLUSIVE (runner rc 3): ${EXPORT_FILE} in the export layout as ${EXPORT_MAPPED} was not judged`,
    `export-layout: not run: ${EXPORT_FILE} -- helper/fixture under a tests dir; not run directly (no test entry)`,
  ].join('\n');
  assert.deepEqual(selectionMiss.exportLayoutIdentities(log), []);
});

test('exportLayoutIdentities ignores a nested TAP relay that quotes an opener, and a missing log', () => {
  const quoted = `# export-layout: ${EXPORT_FILE} fails in the export layout as ${EXPORT_MAPPED} (pass 0, fail 1)`;
  assert.deepEqual(selectionMiss.exportLayoutIdentities(quoted), [], 'a #-relay is a nested test\'s own stdout');
  assert.deepEqual(selectionMiss.exportLayoutIdentities(null), []);
  assert.deepEqual(selectionMiss.exportLayoutIdentities(undefined), []);
});

test('recordIdentities unions the run\'s own list, the classified-new list and the export-layout openers', () => {
  const keys = selectionMiss.recordIdentities({
    identities: [testKey(FILE_A), phaseKey('export-layout')],
    introduced: [testKey(FILE_A), testKey(FILE_B)],
    logText: exportLayoutLog(),
  });
  assert.deepEqual(keys, [testKey(FILE_A), phaseKey('export-layout'), testKey(FILE_B), exportKey(EXPORT_FILE)], 'order-preserving, deduplicated');
});

test('every row carries newInRange: true for a classified-new key, false for one the classification lacks, null when it did not answer', async () => {
  const root = tempRoot();
  try {
    const commit = sha('1');
    const tree = sha('a');
    const deps = readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_A] }) } });
    const write = (extra) => selectionMiss.recordSelectionMisses({ root }, { base: sha('b'), tip: sha('c'), deps, ...extra });
    const row = (misses, file) => misses.find((miss) => miss.identity.file === file);
    // The classification answered WITH this identity: the row is a new-in-range red.
    const fresh = await write({ identities: [testKey(FILE_A)], introduced: [testKey(FILE_A)] });
    assert.equal(row(fresh, FILE_A).newInRange, true);
    // The classification answered without it (it is base-red, or a log-derived opener): false, never null.
    const other = await write({ identities: [testKey(FILE_A)], introduced: [testKey(FILE_B)] });
    assert.equal(row(other, FILE_A).newInRange, false);
    assert.equal(row(other, FILE_B).newInRange, true, 'the classified-new identity is labelled from the same list');
    // An EMPTY new set is still an ANSWER: every row is false, including an opener the classification never named.
    const empty = await write({ identities: [testKey(FILE_A)], introduced: [], logText: exportLayoutLog() });
    assert.equal(row(empty, FILE_A).newInRange, false);
    assert.equal(row(empty, EXPORT_FILE).newInRange, false);
    // No classification at all: unknowable, so null -- the opener is null for the same reason.
    const unclassified = await write({ identities: [testKey(FILE_A)], introduced: null, logText: exportLayoutLog() });
    assert.equal(row(unclassified, FILE_A).newInRange, null);
    assert.equal(row(unclassified, EXPORT_FILE).newInRange, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a FAIL with an EMPTY classified-new list records the run\'s own identities (advance_no_new)', async () => {
  const root = tempRoot();
  try {
    const commit = sha('1');
    const tree = sha('a');
    const misses = await selectionMiss.recordSelectionMisses({ root }, {
      base: sha('b'), tip: sha('c'),
      // `fence-decision.js` answers `advance_no_new` exactly when the classification answered with NO
      // new identity: an empty array, which the old call site read as "record these" and recorded none.
      identities: [testKey(FILE_A)],
      introduced: [],
      deps: readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_B] }) } }),
    });
    assert.equal(misses.length, 1);
    assert.equal(misses[0].identity.file, FILE_A);
    assert.equal(misses[0].verdict, 'not_selected');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an export-layout FAIL whose run named only the phase still gets a row naming the tools file', async () => {
  const root = tempRoot();
  try {
    const commit = sha('1');
    const tree = sha('a');
    const misses = await selectionMiss.recordSelectionMisses({ root }, {
      base: sha('b'), tip: sha('c'),
      identities: [phaseKey('export-layout')],
      logText: exportLayoutLog(),
      // The member's pre-commit record SELECTED the tools-side file: the verdict must say so.
      deps: readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [EXPORT_FILE] }) } }),
    });
    const miss = misses.find((entry) => entry.identity.file === EXPORT_FILE);
    assert.ok(miss, 'the tools test file is named');
    assert.deepEqual(miss.identity, { kind: 'test', phase: 'export-layout', file: EXPORT_FILE });
    assert.equal(miss.verdict, 'selected_but_passed', "members[].selected is judged against THIS file");
    assert.equal(miss.members[0].selected, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an export-layout red the member did NOT select is not_selected, judged against the tools file', async () => {
  const root = tempRoot();
  try {
    const commit = sha('1');
    const tree = sha('a');
    const misses = await selectionMiss.recordSelectionMisses({ root }, {
      base: sha('b'), tip: sha('c'),
      identities: [phaseKey('export-layout')],
      logText: exportLayoutLog(),
      deps: readers({ commits: [commit], trees: { [commit]: tree }, records: { [tree]: precommitRecord({ tree, selected: [FILE_B] }) } }),
    });
    const miss = misses.find((entry) => entry.identity.file === EXPORT_FILE);
    assert.equal(miss.verdict, 'not_selected');
    assert.equal(miss.members[0].selected, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── readRecordIndex ─────────────────────────────────────────────────────────────────────────────

test('readRecordIndex keys records by tree and ignores files outside the window', async () => {
  const root = tempRoot();
  try {
    const runsDir = path.join(root, 'precommit-runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, '2026-11-22.jsonl'), `${JSON.stringify(precommitRecord({ tree: sha('a') }))}\n`);
    fs.writeFileSync(path.join(runsDir, '2020-01-01.jsonl'), `${JSON.stringify(precommitRecord({ tree: sha('z') }))}\n`);
    const index = await selectionMiss.readRecordIndex(root, { nowMs: Date.parse('2026-11-22T12:00:00Z') });
    assert.equal(index.has(sha('a')), true);
    assert.equal(index.has(sha('z')), false, 'the 2020 file is outside the 14-day window');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readRecordIndex skips a torn line instead of failing the read', async () => {
  const root = tempRoot();
  try {
    const runsDir = path.join(root, 'precommit-runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, '2026-11-22.jsonl'), `{"torn":\n${JSON.stringify(precommitRecord({ tree: sha('a') }))}\n`);
    const index = await selectionMiss.readRecordIndex(root, { nowMs: Date.parse('2026-11-22T12:00:00Z') });
    assert.equal(index.get(sha('a')).event, 'precommit_run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readRecordIndex on a missing dir is an empty map, never a throw', async () => {
  const root = tempRoot();
  try {
    assert.equal((await selectionMiss.readRecordIndex(root)).size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── the phase list comes from the members' own pre-commit records ─────────────────────────────

test('precommitPhases(members) is the union of the records\' checkPhases, null without any', () => {
  const members = [
    { record: { checkPhases: ['memda-lint', 'ctm-lint'] } },
    { record: { checkPhases: ['ctm-lint', 'file-size-lint'] } },
    { record: null },
    { record: { selected: [] } },
  ];
  assert.deepEqual(selectionMiss.precommitPhases(members), ['ctm-lint', 'file-size-lint', 'memda-lint']);
  assert.equal(selectionMiss.precommitPhases([{ record: null }]), null);
  assert.equal(selectionMiss.precommitPhases([]), null);
});
