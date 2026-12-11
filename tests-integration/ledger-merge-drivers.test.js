'use strict';
// @test-inputs: ../tools/ledger-merge.js ../tools/closure-policy-rebind.js ../.gitattributes ../packages/ctm/lint/browser-test-timing-baseline.json ../packages/ctm/lint/file-size-baseline.json ../packages/ctm/lint/test-file-count-baseline.json ../packages/ctm/lint/test-timing-baseline.json ../packages/ctm/lib/main-thread-lint-exemptions.json ../packages/agent/lint/file-size-baseline.json ../packages/agent/lint/test-file-count-baseline.json
// The local landing-queue multi-session integration: the ledger merge
// drivers registered by tools/install-hooks.sh and declared in .gitattributes. Each case here is a
// hand-written (base, ours, theirs) triple driven through the real CLI — the same contract git
// invokes — so the assertions cover the exit code AND that %A is left untouched on a refusal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');

const REPO_ROOT = path.join(__dirname, '..');
const DRIVER = path.join(REPO_ROOT, 'tools', 'ledger-merge.js');
const REBIND = path.join(REPO_ROOT, 'tools', 'closure-policy-rebind.js');

// Keep every scratch write OUT of the tree (test hygiene) and clean up in `after`.
const scratchDirs = [];
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-merge-drivers-'));
  scratchDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

// Runs the driver exactly as git would: `node tools/ledger-merge.js <kind> %O %A %B`. Returns the
// result plus the bytes %A held afterwards (the driver must only ever write it on success).
function runDriverText(kind, baseText, oursText, theirsText) {
  const dir = scratch();
  const basePath = path.join(dir, 'base.json');
  const oursPath = path.join(dir, 'ours.json');
  const theirsPath = path.join(dir, 'theirs.json');
  fs.writeFileSync(basePath, baseText);
  fs.writeFileSync(oursPath, oursText);
  fs.writeFileSync(theirsPath, theirsText);
  const oursBefore = fs.readFileSync(oursPath, 'utf8');
  const result = spawnSync(process.execPath, [DRIVER, kind, basePath, oursPath, theirsPath], {
    env: sanitizedGitEnv(),
    encoding: 'utf8',
  });
  return { ...result, oursBefore, oursAfter: fs.readFileSync(oursPath, 'utf8') };
}

function runDriver(kind, base, ours, theirs) {
  const text = (value) => (value === null ? '' : `${JSON.stringify(value, null, 2)}\n`);
  return runDriverText(kind, text(base), text(ours), text(theirs));
}

function merged(result) {
  assert.equal(result.status, 0, `driver exited ${result.status}: ${result.stderr}`);
  return JSON.parse(result.oursAfter);
}

test('freeze guard accepts an unchanged merge-parent ledger but refuses a new increase', () => {
  const { freezeLedgerRaises } = require('../tools/check-isolated-commit');
  const dir = scratch();
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.com']);
  const ledger = 'lint/file-size-freeze.json';
  const ledgerPath = path.join(dir, ledger);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  writeJson(ledgerPath, { version: 1, files: { 'bin/large.js': 100 } });
  git(['add', '.']); git(['commit', '-qm', 'base']);
  git(['checkout', '-qb', 'feature']);
  git(['commit', '--allow-empty', '-qm', 'feature']);
  git(['checkout', '-q', 'main']);
  writeJson(ledgerPath, { version: 1, files: { 'bin/large/part.js': 90 } });
  git(['add', ledger]); git(['commit', '-qm', 'already-reviewed relocation']);
  git(['checkout', '-q', 'feature']);
  git(['merge', '--no-commit', '--no-ff', 'main']);
  assert.deepEqual(freezeLedgerRaises(dir, [ledger], { mergeCommit: true }), []);
  assert.deepEqual(freezeLedgerRaises(dir, [ledger], { mergeCommit: false }), [ledger],
    'ordinary commits cannot use parent inheritance');
  writeJson(ledgerPath, { version: 1, files: { 'bin/large/part.js': 91 } });
  git(['add', ledger]);
  assert.deepEqual(freezeLedgerRaises(dir, [ledger], { mergeCommit: true }), [ledger],
    'a merge-edited ledger still needs the existing lowering or relocation proof');
});

test('count: two branches that each added test files sum their counters', () => {
  const base = { ceilings: { tests: 100, 'tests-integration': 50 }, glob: '*.test.js', 'reason-old': 'x' };
  const ours = {
    ceilings: { tests: 112, 'tests-integration': 50 },
    glob: '*.test.js',
    'reason-old': 'x',
    'reason-ours': 'added by ours',
  };
  const theirs = {
    ceilings: { tests: 100, 'tests-integration': 54 },
    glob: '*.test.js',
    'reason-old': 'x',
    'reason-theirs': 'added by theirs',
  };
  assert.deepEqual(merged(runDriver('count', base, ours, theirs)), {
    ceilings: { tests: 112, 'tests-integration': 54 },
    glob: '*.test.js',
    'reason-old': 'x',
    'reason-ours': 'added by ours',
    'reason-theirs': 'added by theirs',
  });
});

test('count: a counter absent from base counts as zero and two additions add up', () => {
  const base = { ceilings: {} };
  const ours = { ceilings: { tests: 6 } };
  const theirs = { ceilings: { tests: 4 } };
  assert.deepEqual(merged(runDriver('count', base, ours, theirs)), { ceilings: { tests: 10 } });
});

// With git resolving identical blobs itself (merge-ort trivial merge), two
// sides that both write the same number got there by two independent raises -- each one counts, so
// the result is ours + theirs - base, never the shared value.
// A landing-throughput count document meets main's `$.ceilings.*` counter scope: a
// FLAT count document (the timing baselines, no `ceilings` object) is counters all the way down, so
// two branches that each bumped the SAME timing key sum their bumps instead of conflicting.
test('count: a flat timing baseline bumped on both sides sums both bumps', () => {
  const base = { 'TM-1': 9, 'TM-2': 3 };
  const ours = { 'TM-1': 9, 'TM-2': 4 };
  const theirs = { 'TM-1': 10, 'TM-2': 4 };
  assert.deepEqual(merged(runDriver('count', base, ours, theirs)), { 'TM-1': 10, 'TM-2': 5 });
});

test('count: both sides raising by the same amount from one base add up', () => {
  const base = { ceilings: { tests: 100 } };
  const ours = { ceilings: { tests: 130 } };
  const theirs = { ceilings: { tests: 130 } };
  assert.deepEqual(merged(runDriver('count', base, ours, theirs)), { ceilings: { tests: 160 } });
});

// The three real CTM ledgers from the incident lineage, replayed as
// fixtures -- the failing merge itself becomes the regression test. Each side also carries its own
// `reason-*` string key, so the two blobs really do differ and git cannot resolve them as a trivial
// merge: the numbers below come from the driver, exactly as in the failing train.
const CTM_REPLAY_TRIPLES = [
  {
    name: 'both sides added one test file and one integration test file from 1360/700',
    base: { ceilings: { tests: 1360, 'tests-integration': 700 } },
    ours: { ceilings: { tests: 1361, 'tests-integration': 701 }, 'reason-ours': 'added tests/x.test.js' },
    theirs: { ceilings: { tests: 1361, 'tests-integration': 701 }, 'reason-theirs': 'added tests/y.test.js' },
    expected: {
      ceilings: { tests: 1362, 'tests-integration': 702 },
      'reason-ours': 'added tests/x.test.js',
      'reason-theirs': 'added tests/y.test.js',
    },
  },
  {
    name: 'ours +2/+1, theirs +1/+1 from 1361/704',
    base: { ceilings: { tests: 1361, 'tests-integration': 704 } },
    ours: { ceilings: { tests: 1363, 'tests-integration': 705 }, 'reason-ours': 'added two test files' },
    theirs: { ceilings: { tests: 1362, 'tests-integration': 705 }, 'reason-theirs': 'added one test file' },
    expected: {
      ceilings: { tests: 1364, 'tests-integration': 706 },
      'reason-ours': 'added two test files',
      'reason-theirs': 'added one test file',
    },
  },
  {
    name: 'both sides added one test file and one integration test file from 1361/704',
    base: { ceilings: { tests: 1361, 'tests-integration': 704 } },
    ours: { ceilings: { tests: 1362, 'tests-integration': 705 }, 'reason-ours': 'added tests/x.test.js' },
    theirs: { ceilings: { tests: 1362, 'tests-integration': 705 }, 'reason-theirs': 'added tests/y.test.js' },
    expected: {
      ceilings: { tests: 1363, 'tests-integration': 706 },
      'reason-ours': 'added tests/x.test.js',
      'reason-theirs': 'added tests/y.test.js',
    },
  },
];

for (const { name, base, ours, theirs, expected } of CTM_REPLAY_TRIPLES) {
  test(`count replay (CTM ledger): ${name}`, () => {
    assert.deepEqual(merged(runDriver('count', base, ours, theirs)), expected);
  });
}

// In a `count` document only `$.ceilings.<tier>` numbers are counters.
// `headroom` is an ordinary leaf: one side moving it wins, both sides landing the same value is
// that value (never the sum), and two different values is a real conflict that leaves %A untouched.
test('count: headroom changed on one side only takes that side', () => {
  const base = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 0 } };
  const ours = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 40 } };
  const theirs = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 0 } };
  assert.deepEqual(merged(runDriver('count', base, ours, theirs)), {
    ceilings: { tests: 10 },
    glob: '*.test.js',
    headroom: { tests: 40 },
  });
});

test('count: headroom changed to the same value on both sides is that value, not the sum', () => {
  const base = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 0 } };
  const ours = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 40 } };
  const theirs = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 40 } };
  assert.deepEqual(merged(runDriver('count', base, ours, theirs)), {
    ceilings: { tests: 10 },
    glob: '*.test.js',
    headroom: { tests: 40 },
  });
});

test('count: headroom changed to different values on both sides refuses and leaves %A untouched', () => {
  const base = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 0 } };
  const ours = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 20 } };
  const theirs = { ceilings: { tests: 10 }, glob: '*.test.js', headroom: { tests: 40 } };
  const result = runDriver('count', base, ours, theirs);
  assert.notEqual(result.status, 0);
  assert.equal(result.oursAfter, result.oursBefore);
  assert.deepEqual(JSON.parse(result.oursAfter), ours);
});

test('count: a non-numeric field both sides changed differently refuses and leaves %A untouched', () => {
  const base = { ceilings: { tests: 10 }, glob: '*.test.js' };
  const ours = { ceilings: { tests: 10 }, glob: '*.js' };
  const theirs = { ceilings: { tests: 10 }, glob: '*.spec.js' };
  const result = runDriver('count', base, ours, theirs);
  assert.notEqual(result.status, 0);
  assert.equal(result.oursAfter, result.oursBefore);
  assert.deepEqual(JSON.parse(result.oursAfter), ours);
});

// A frozen size moves DOWN on one side, and two independent
// SHRINKS take the tighter of the two — but two branches that each GREW the same file compose as
// ours + theirs - base, which is the merged file's measured size when their hunks are disjoint. The
// earlier rule returned min() for the both-grew case, which turned every concurrent growth into a
// train failure: the
// `c.js` expectation below was 310 under that rule and is 330 now.
test('ceiling: two shrinks take the tighter value, one moved side is taken, two growths compose as ours + theirs - base', () => {
  const base = { version: 1, files: { 'a.js': 100, 'b.js': 200, 'c.js': 300 }, functions: {} };
  const ours = { version: 1, files: { 'a.js': 90, 'b.js': 260, 'c.js': 320 }, functions: {} };
  const theirs = { version: 1, files: { 'a.js': 95, 'b.js': 200, 'c.js': 310 }, functions: {} };
  assert.deepEqual(merged(runDriver('ceiling', base, ours, theirs)), {
    version: 1,
    files: { 'a.js': 90, 'b.js': 260, 'c.js': 330 },
    functions: {},
  });
});

// The four ceiling triples, one per branch of mergeCeiling: concurrent growth (ours + theirs - base),
// concurrent shrink (min), one side grew while the other did not move, and one side moved DOWN while
// the other did not move.
test('ceiling: the triples — 100/110/115 sums, 100/90/95 tightens, 100/100/115 and 100/110/100 take the moved side', () => {
  const at = (n) => ({ files: { 'x.js': n } });
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(110), at(115))), at(125), '110 and 115 on top of 100 compose to 125');
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(90), at(95))), at(90), 'two independent shrinks take the tighter value');
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(100), at(115))), at(115), 'only one side moved: that side wins');
  assert.deepEqual(merged(runDriver('ceiling', at(100), at(110), at(100))), at(110), 'only one side moved: that side wins');
});

// The file-size cap and mechanical splitter: two branches that each
// LOWERED a different freeze entry (each split a different oversized file) merge through
// `merge=ledger-ceiling` to the tighter value of each, with no conflict — the driver's
// both-sides-at-or-below-base branch. The input is the freeze ledger's own shape.
test('ceiling: two branches each lowering a different file-size freeze entry merge to the tighter values', () => {
  const base = { version: 1, files: { 'packages/ctm/server.js': 2000, 'packages/ctm/public/index.html': 1800 }, };
  const ours = { version: 1, files: { 'packages/ctm/server.js': 1900, 'packages/ctm/public/index.html': 1800 } };
  const theirs = { version: 1, files: { 'packages/ctm/server.js': 2000, 'packages/ctm/public/index.html': 1700 } };
  assert.deepEqual(merged(runDriver('ceiling', base, ours, theirs)), {
    version: 1,
    files: { 'packages/ctm/server.js': 1900, 'packages/ctm/public/index.html': 1700 },
  });
});

// End to end: the real `.gitattributes` row (`packages/ctm/lint/file-size-freeze.json
// merge=ledger-ceiling`) resolved by a real `git merge-tree` between two branches that each lowered a
// different entry. Same shape as the count driver's merge-tree case above: the driver is registered in
// the fixture's own config (git never reads a driver command out of the tree), then two branches are
// built from a shared base and merged.
test('ceiling: git runs the registered driver for the declared freeze-ledger path and takes the tighter values', () => {
  const dir = scratch();
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  const freeze = 'packages/ctm/lint/file-size-freeze.json';
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'merge.ledger-ceiling.driver', `"${process.execPath}" "${DRIVER}" ceiling %O %A %B`]);
  fs.writeFileSync(path.join(dir, '.gitattributes'), `${freeze} merge=ledger-ceiling\n`);
  fs.mkdirSync(path.join(dir, path.dirname(freeze)), { recursive: true });
  writeJson(path.join(dir, freeze), { version: 1, files: { 'server.js': 2000, 'public/index.html': 1800 } });
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);

  git(['checkout', '-q', '-b', 'ours']);
  writeJson(path.join(dir, freeze), { version: 1, files: { 'server.js': 1900, 'public/index.html': 1800 } });
  git(['add', '.']);
  git(['commit', '-q', '-m', 'ours split server.js']);

  git(['checkout', '-q', 'main']);
  git(['checkout', '-q', '-b', 'theirs']);
  writeJson(path.join(dir, freeze), { version: 1, files: { 'server.js': 2000, 'public/index.html': 1700 } });
  git(['add', '.']);
  git(['commit', '-q', '-m', 'theirs split public/index.html']);

  const tree = git(['merge-tree', '--write-tree', 'ours', 'theirs']).trim().split('\n')[0];
  assert.deepEqual(JSON.parse(git(['show', `${tree}:${freeze}`])), {
    version: 1,
    files: { 'server.js': 1900, 'public/index.html': 1700 },
  });
});

// A repair scenario: a ceiling the BASE carries that
// exactly one side DROPS is a DELETION, not a shrink to zero. An absent side used to be read as 0, so
// the dropped entry came back — as `0` when the survivor had not moved, and as `ours + theirs - base`
// when it had — and the resurrected entry then failed the freeze lint on every landing. The rules
// mirror the union driver's rules: an unmodified survivor composes as the deletion, a modified
// survivor is a real delete-vs-edit conflict that leaves %A untouched. A key ABSENT from the base is
// an addition, zero included.
test('ceiling: a one-sided deletion of an untouched entry is not resurrected (both orientations)', () => {
  const base = { version: 1, files: { 'a.js': 100, 'b.js': 200 } };
  const drops = { version: 1, files: { 'b.js': 200 } };
  const keeps = { version: 1, files: { 'a.js': 100, 'b.js': 200 } };
  const expected = { version: 1, files: { 'b.js': 200 } };
  assert.deepEqual(merged(runDriver('ceiling', base, drops, keeps)), expected, 'ours deleted a.js');
  assert.deepEqual(merged(runDriver('ceiling', base, keeps, drops)), expected, 'theirs deleted a.js');
});

// Both sides dropping the same entry is an agreed deletion: the key is omitted, never written as 0.
test('ceiling: a deletion both sides made omits the entry', () => {
  const base = { version: 1, files: { 'a.js': 100, 'b.js': 200 } };
  const both = { version: 1, files: { 'b.js': 200 } };
  assert.deepEqual(merged(runDriver('ceiling', base, both, both)), { version: 1, files: { 'b.js': 200 } });
});

// The ceiling driver: a deletion on one side opposing a MODIFICATION of the same entry on the
// other (the survivor lowered it OR raised it) is a real conflict — non-zero exit, %A untouched.
test('ceiling: delete on one side plus a lowered or raised survivor refuses and leaves %A untouched (both orientations)', () => {
  const base = { version: 1, files: { 'x.js': 100 } };
  const dropped = { version: 1, files: {} };
  const lowered = { version: 1, files: { 'x.js': 90 } };
  const raised = { version: 1, files: { 'x.js': 130 } };
  const zeroed = { version: 1, files: { 'x.js': 0 } };
  for (const [label, ours, theirs] of [
    ['ours deleted, theirs lowered', dropped, lowered],
    ['theirs deleted, ours lowered', lowered, dropped],
    ['ours deleted, theirs raised', dropped, raised],
    ['theirs deleted, ours raised', raised, dropped],
    ['ours deleted, theirs zeroed', dropped, zeroed],
    ['theirs deleted, ours zeroed', zeroed, dropped],
  ]) {
    const result = runDriver('ceiling', base, ours, theirs);
    assert.notEqual(result.status, 0, `${label}: a delete-vs-edit merge must refuse`);
    assert.match(result.stderr, /^\[ledger-merge\] ceiling: .*; leaving the path conflicted$/m, label);
    assert.equal(result.oursAfter, result.oursBefore, `${label}: %A is untouched`);
    assert.deepEqual(JSON.parse(result.oursAfter), ours, `${label}: %A still holds ours`);
  }
});

// Zero is a VALUE, not an absence: dropping a zero-valued entry is still a deletion, and a key the
// base does not carry whose added value is 0 is still an addition.
test('ceiling: zero-valued entries — an old 0 is a deletion, a new 0 is an addition', () => {
  const base = { version: 1, files: { 'z.js': 0, 'k.js': 50 } };
  const droppedZero = { version: 1, files: { 'k.js': 50 } };
  const expectKept = { version: 1, files: { 'k.js': 50 } };
  assert.deepEqual(merged(runDriver('ceiling', base, droppedZero, base)), expectKept, 'ours dropped the old 0');
  assert.deepEqual(merged(runDriver('ceiling', base, base, droppedZero)), expectKept, 'theirs dropped the old 0');

  const noZero = { version: 1, files: { 'k.js': 50 } };
  const addedZero = { version: 1, files: { 'k.js': 50, 'n.js': 0 } };
  const expectAdded = { version: 1, files: { 'k.js': 50, 'n.js': 0 } };
  assert.deepEqual(merged(runDriver('ceiling', noZero, addedZero, noZero)), expectAdded, 'ours added the new 0');
  assert.deepEqual(merged(runDriver('ceiling', noZero, noZero, addedZero)), expectAdded, 'theirs added the new 0');
});

// The mechanical splitter removes a file's original freeze entry when it splits that file, so two
// branches that each split four different files delete eight DISJOINT entries. Both orientations must
// compose to the same ledger: every original entry gone, every fragment entry present.
const SPLIT_NAMES = ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js', 'f6.js', 'f7.js', 'f8.js'];
function splitFreezeLedger(splitNames) {
  const untouched = SPLIT_NAMES.filter((name) => !splitNames.includes(name));
  return {
    version: 1,
    files: {
      ...Object.fromEntries(untouched.map((name) => [name, 400])),
      ...Object.fromEntries(splitNames.flatMap((name) => [[`${name}.part-a`, 200], [`${name}.part-b`, 200]])),
    },
  };
}
const SPLIT_FREEZE_EXPECTED = {
  version: 1,
  files: Object.fromEntries(SPLIT_NAMES.flatMap((name) => [[`${name}.part-a`, 200], [`${name}.part-b`, 200]])),
};

test('ceiling: eight independent split deletions compose in both orientations', () => {
  const base = { version: 1, files: Object.fromEntries(SPLIT_NAMES.map((name) => [name, 400])) };
  const ours = splitFreezeLedger(SPLIT_NAMES.slice(0, 4));
  const theirs = splitFreezeLedger(SPLIT_NAMES.slice(4));
  assert.deepEqual(merged(runDriver('ceiling', base, ours, theirs)), SPLIT_FREEZE_EXPECTED, 'ours split f1-f4');
  assert.deepEqual(merged(runDriver('ceiling', base, theirs, ours)), SPLIT_FREEZE_EXPECTED, 'theirs split f1-f4');
});

// The same eight split deletions through the real path: a real `git merge-tree` with the driver
// registered in the fixture's own config (git never reads a driver command out of the tree). Neither
// orientation may resurrect a split file's original entry.
test('ceiling: git runs the registered driver — eight split deletions stay deleted (real merge-tree)', () => {
  const dir = scratch();
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  const freeze = 'packages/ctm/lint/file-size-freeze.json';
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'merge.ledger-ceiling.driver', `"${process.execPath}" "${DRIVER}" ceiling %O %A %B`]);
  fs.writeFileSync(path.join(dir, '.gitattributes'), `${freeze} merge=ledger-ceiling\n`);
  fs.mkdirSync(path.join(dir, path.dirname(freeze)), { recursive: true });
  writeJson(path.join(dir, freeze), { version: 1, files: Object.fromEntries(SPLIT_NAMES.map((name) => [name, 400])) });
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);

  git(['checkout', '-q', '-b', 'ours']);
  writeJson(path.join(dir, freeze), splitFreezeLedger(SPLIT_NAMES.slice(0, 4)));
  git(['add', freeze]);
  git(['commit', '-q', '-m', 'ours splits f1-f4']);

  git(['checkout', '-q', 'main']);
  git(['checkout', '-q', '-b', 'theirs']);
  writeJson(path.join(dir, freeze), splitFreezeLedger(SPLIT_NAMES.slice(4)));
  git(['add', freeze]);
  git(['commit', '-q', '-m', 'theirs splits f5-f8']);

  for (const [left, right] of [['ours', 'theirs'], ['theirs', 'ours']]) {
    const tree = git(['merge-tree', '--write-tree', left, right]).trim().split('\n')[0];
    assert.deepEqual(JSON.parse(git(['show', `${tree}:${freeze}`])), SPLIT_FREEZE_EXPECTED, `${left} vs ${right}`);
  }
});

// The two timing baselines are flat counter objects, so two branches that each added a timing
// SITE compose additively through the count driver — no markers, no "both modified" block. Driven
// directly here (registering `merge=ledger-count` in the shared .git/config is tools/install-hooks.sh);
// the input is a copy of the real checked-in baseline, so the shape is the ledger's own.
//
// Two branches that each bump the SAME counter from N to N+1 still resolve to N+1, not N+2: that is
// the count driver's `o === t` short-circuit (tools/ledger-merge.js mergeCounter), fixed on
// design/test-count-headroom and explicitly out of scope — see the report.
test('count: two branches that each added a timing site to a copy of the real baseline compose, with no markers', () => {
  const original = fs.readFileSync(path.join(REPO_ROOT, 'packages/ctm/lint/test-timing-baseline.json'), 'utf8');
  const base = JSON.parse(original);
  const ours = { ...base, 'TM-2': base['TM-2'] + 1 };   // branch A adds one TM-2 site
  const theirs = { ...base, 'TM-5': base['TM-5'] + 1 }; // branch B adds one TM-5 site
  const result = runDriverText('count', original, `${JSON.stringify(ours, null, 2)}\n`, `${JSON.stringify(theirs, null, 2)}\n`);
  assert.strictEqual(result.status, 0, `the driver must resolve, not conflict: ${result.stderr}`);
  assert.ok(!result.oursAfter.includes('<<<<<<<'), 'a driver-resolved merge carries no conflict markers');
  assert.deepEqual(JSON.parse(result.oursAfter), { ...base, 'TM-2': base['TM-2'] + 1, 'TM-5': base['TM-5'] + 1 });
  // ...and a genuinely new site on each side keeps both, which is the timing ledger's normal growth.
  assert.deepEqual(
    merged(runDriver('count', { 'TM-1': 9 }, { 'TM-1': 9, 'TM-2': 4 }, { 'TM-1': 9, 'TM-3': 6 })),
    { 'TM-1': 9, 'TM-2': 4, 'TM-3': 6 },
  );
});

test('union: de-duplicates entries and keeps them in the file order when both sides are sorted', () => {
  const shape = { version: 1, description: 'exemptions' };
  const base = { ...shape, entries: [{ key: 'a', justification: 'A' }] };
  const ours = { ...shape, entries: [{ key: 'a', justification: 'A' }, { key: 'b', justification: 'B' }] };
  const theirs = { ...shape, entries: [{ key: 'a', justification: 'A' }, { key: 'c', justification: 'C' }] };
  assert.deepEqual(merged(runDriver('union', base, ours, theirs)), {
    ...shape,
    entries: [
      { key: 'a', justification: 'A' },
      { key: 'b', justification: 'B' },
      { key: 'c', justification: 'C' },
    ],
  });
});

test('union: preserves an unsorted file order instead of reordering it', () => {
  const base = { entries: [{ key: 'z' }, { key: 'a' }] };
  const ours = { entries: [{ key: 'z' }, { key: 'a' }] };
  const theirs = { entries: [{ key: 'z' }, { key: 'a' }, { key: 'm' }] };
  assert.deepEqual(merged(runDriver('union', base, ours, theirs)), {
    entries: [{ key: 'z' }, { key: 'a' }, { key: 'm' }],
  });
});

test('union: one side re-justifying an entry wins over the untouched side', () => {
  const base = { entries: [{ key: 'x', justification: 'base' }] };
  const ours = { entries: [{ key: 'x', justification: 'ours' }] };
  const theirs = { entries: [{ key: 'x', justification: 'base' }] };
  assert.deepEqual(merged(runDriver('union', base, ours, theirs)), {
    entries: [{ key: 'x', justification: 'ours' }],
  });
});

test('union: both sides rewriting the same entry differently refuses and leaves %A untouched', () => {
  const base = { entries: [{ key: 'x', justification: 'base' }] };
  const ours = { entries: [{ key: 'x', justification: 'ours' }] };
  const theirs = { entries: [{ key: 'x', justification: 'theirs' }] };
  const result = runDriver('union', base, ours, theirs);
  assert.notEqual(result.status, 0);
  assert.equal(result.oursAfter, result.oursBefore);
  assert.deepEqual(JSON.parse(result.oursAfter), ours);
});

// The ledger-union merge driver honours deletions: a set union never drops an entry, so an entry
// one branch DELETED came back on every merge. Real damage seen once: a main-thread-lint exemption
// whose key changed was resurrected by the merge, and the merged file then failed the stale-exemption
// lint on every landing. An entry the base carries and exactly one side dropped is a DELETION.
test('union: an entry deleted on one side is not resurrected', () => {
  const base = { entries: [{ key: 'a' }, { key: 'old' }] };
  const ours = { entries: [{ key: 'a' }, { key: 'new' }] };
  const theirs = { entries: [{ key: 'a' }, { key: 'old' }, { key: 'b' }] };
  assert.deepEqual(merged(runDriver('union', base, ours, theirs)), {
    entries: [{ key: 'a' }, { key: 'new' }, { key: 'b' }],
  });
});

// The surviving side left the entry byte-for-byte as the base had it, so the one-sided deletion
// stands — in either direction.
test('union: a one-sided deletion wins when the other side left the entry untouched (both directions)', () => {
  const base = { entries: [{ key: 'gone', v: 1 }, { key: 'keep', v: 1 }] };
  const keeps = { entries: [{ key: 'gone', v: 1 }, { key: 'keep', v: 1 }] };
  const drops = { entries: [{ key: 'keep', v: 1 }] };
  assert.deepEqual(merged(runDriver('union', base, drops, keeps)), { entries: [{ key: 'keep', v: 1 }] }, 'ours deleted');
  assert.deepEqual(merged(runDriver('union', base, keeps, drops)), { entries: [{ key: 'keep', v: 1 }] }, 'theirs deleted');
});

// A deletion on one side opposing a MODIFICATION on the other is a real conflict. The
// driver exits non-zero and leaves %A exactly as it found it (git keeps the path conflicted).
test('union: delete on one side plus a modification on the other refuses and leaves %A untouched (both directions)', () => {
  const base = { entries: [{ key: 'x', v: 1 }] };
  const dropped = { entries: [] };
  const modified = { entries: [{ key: 'x', v: 2 }] };
  for (const [label, ours, theirs] of [
    ['ours deleted, theirs modified', dropped, modified],
    ['theirs deleted, ours modified', modified, dropped],
  ]) {
    const result = runDriver('union', base, ours, theirs);
    assert.notEqual(result.status, 0, `${label}: a delete-vs-modify merge must refuse`);
    // The union conflict path keeps the driver's existing refusal contract: a non-zero exit, %A
    // untouched, and an explanatory line on stderr (the entry conflict returns the same `{ conflict }`
    // shape the both-present disagreement does, so main's generic reason line is what is printed).
    assert.match(result.stderr, /^\[ledger-merge\] union: .*; leaving the path conflicted$/m);
    assert.equal(result.oursAfter, result.oursBefore, `${label}: %A is untouched`);
    assert.deepEqual(JSON.parse(result.oursAfter), ours, `${label}: %A still holds ours`);
  }
});

// The real git path. Base carries key K; branch A REPLACES K with K2, branch B adds
// an unrelated key U. git must run the registered ledger-union driver, compose K2 + U, and never
// resurrect K (the same shape, with a key-change fixture instead of a lint exemption).
test('union: git runs the registered driver — a replaced key stays replaced (real merge-tree)', () => {
  const dir = scratch();
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'merge.ledger-union.driver', `"${process.execPath}" "${DRIVER}" union %O %A %B`]);
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'ledger.json merge=ledger-union\n');
  writeJson(path.join(dir, 'ledger.json'), { entries: [{ key: 'K', v: 1 }] });
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);

  git(['checkout', '-q', '-b', 'ours']);
  writeJson(path.join(dir, 'ledger.json'), { entries: [{ key: 'K2', v: 1 }] });
  git(['add', 'ledger.json']);
  git(['commit', '-q', '-m', 'ours replaces K with K2']);

  git(['checkout', '-q', 'main']);
  git(['checkout', '-q', '-b', 'theirs']);
  writeJson(path.join(dir, 'ledger.json'), { entries: [{ key: 'K', v: 1 }, { key: 'U', v: 2 }] });
  git(['add', 'ledger.json']);
  git(['commit', '-q', '-m', 'theirs adds an unrelated key U']);

  const tree = git(['merge-tree', '--write-tree', 'ours', 'theirs']).trim().split('\n')[0];
  const blob = JSON.parse(git(['show', `${tree}:ledger.json`]));
  assert.deepEqual(blob.entries, [{ key: 'K2', v: 1 }, { key: 'U', v: 2 }], 'K2 + U survived, K did not');
});

// The closure policy's `sourceBindings` leaves are sha256 digests of
// OTHER files — derived data. A per-path driver only ever sees %O/%A/%B of the policy file itself
// (.gitattributes), so it cannot recompute a digest from the merged tree; two branches that both
// edited a bound source disagree BY CONSTRUCTION (server.js is in 12 of 25 live branches). In `union`
// kind a both-sides change to such a leaf therefore keeps OURS and exits 0, and the landing refresh
// pass (tools/closure-policy-rebind.js, .ctm.json landing.refresh) rewrites the digests from the train
// tree. Blocked landing jobs died on this conflict and never reached the
// refresh. Only the TOP-LEVEL key is derived; the cases below pin the rule's edges.
const DERIVED_A = 'a'.repeat(64);
const DERIVED_B = 'b'.repeat(64);
const DERIVED_C = 'c'.repeat(64);

test('union: a derived $.sourceBindings leaf changed on both sides keeps ours, exits 0 and names the path', () => {
  const base = { schemaVersion: 1, sourceBindings: { 'packages/ctm/server.js': DERIVED_A } };
  const ours = { schemaVersion: 1, sourceBindings: { 'packages/ctm/server.js': DERIVED_B } };
  const theirs = { schemaVersion: 1, sourceBindings: { 'packages/ctm/server.js': DERIVED_C } };
  const result = runDriver('union', base, ours, theirs);
  assert.equal(result.status, 0, `driver exited ${result.status}: ${result.stderr}`);
  assert.deepEqual(JSON.parse(result.oursAfter), ours, "%A holds ours' digest");
  assert.match(
    result.stderr,
    /^\[ledger-merge\] union: \$\.sourceBindings\.packages\/ctm\/server\.js is derived; kept ours \(landing refresh recomputes it\)$/m,
    'the driver names the derived path it kept ours for',
  );
});

// The derived rule is exactly one path shape. A scalar outside it — top-level `version` here —
// is still an ordinary both-moved-differently conflict, and %A must be left untouched.
test('union: a non-derived scalar changed on both sides still refuses and leaves %A untouched', () => {
  const base = { version: 1, sourceBindings: { 'packages/ctm/server.js': DERIVED_A } };
  const ours = { version: 2, sourceBindings: { 'packages/ctm/server.js': DERIVED_A } };
  const theirs = { version: 3, sourceBindings: { 'packages/ctm/server.js': DERIVED_A } };
  const result = runDriver('union', base, ours, theirs);
  assert.notEqual(result.status, 0);
  assert.equal(result.oursAfter, result.oursBefore);
  assert.deepEqual(JSON.parse(result.oursAfter), ours);
});

// Only the TOP-LEVEL key is derived. A `sourceBindings` nested below it (`$.other.sourceBindings.x`)
// is an ordinary leaf and keeps the conflict rule — the rule must not widen by key name.
test('union: a scalar named sourceBindings nested below the top level still refuses', () => {
  const base = { other: { sourceBindings: { 'x.js': DERIVED_A } } };
  const ours = { other: { sourceBindings: { 'x.js': DERIVED_B } } };
  const theirs = { other: { sourceBindings: { 'x.js': DERIVED_C } } };
  const result = runDriver('union', base, ours, theirs);
  assert.notEqual(result.status, 0);
  assert.equal(result.oursAfter, result.oursBefore);
  assert.deepEqual(JSON.parse(result.oursAfter), ours);
});

// ...and the derived rule is `union`-only: the same both-sides change under `count`/`ceiling` is
// unaffected (those kinds have no derived keys at all).
test('count: a both-sides change to a top-level sourceBindings leaf is not derived', () => {
  const base = { ceilings: { tests: 10 }, sourceBindings: { 'x.js': DERIVED_A } };
  const ours = { ceilings: { tests: 10 }, sourceBindings: { 'x.js': DERIVED_B } };
  const theirs = { ceilings: { tests: 10 }, sourceBindings: { 'x.js': DERIVED_C } };
  const result = runDriver('count', base, ours, theirs);
  assert.notEqual(result.status, 0);
  assert.equal(result.oursAfter, result.oursBefore);
});

test('an empty base (git hands the driver /dev/null) parses as "no base"', () => {
  const ours = { ceilings: { tests: 3 } };
  const theirs = { ceilings: { tests: 4 } };
  assert.deepEqual(merged(runDriver('count', null, ours, theirs)), { ceilings: { tests: 7 } });
});

// The output must be formatted exactly how the repository writes these files (2-space indent,
// trailing newline). A no-op merge (base = ours = theirs) therefore has to reproduce the checked-in
// bytes EXACTLY — this is the assertion that catches a formatter drift the fixture cases above
// cannot see.
const REAL_LEDGERS = [
  ['count', 'packages/ctm/lint/test-file-count-baseline.json'],
  ['count', 'packages/agent/lint/test-file-count-baseline.json'],
  // The two timing baselines are the count driver's other two files — flat
  // `{ "TM-1": 9, ... }` counter objects, declared `merge=ledger-count` in .gitattributes.
  ['count', 'packages/ctm/lint/test-timing-baseline.json'],
  ['count', 'packages/ctm/lint/browser-test-timing-baseline.json'],
  ['ceiling', 'packages/ctm/lint/file-size-baseline.json'],
  ['ceiling', 'packages/agent/lint/file-size-baseline.json'],
  ['union', 'packages/ctm/lib/main-thread-lint-exemptions.json'],
  ['union', 'packages/installer/lib/runtime-closure-policy.json'],
];

for (const [kind, relPath] of REAL_LEDGERS) {
  // A ledger routed to another repository (the open-source export does not ship packages/installer/) is
  // not in this tree: skip it there with the reason, never read a file that is not present.
  const absent = !fs.existsSync(path.join(REPO_ROOT, relPath));
  test(`no-op merge (${kind}) reproduces ${relPath} byte-for-byte`, { skip: absent && `${relPath} is not in this tree` }, () => {
    // The real bytes, not a re-serialization: the point is that the driver's own formatter
    // reproduces what the repository writes (packages/agent/lint/file-size-baseline.json is one-space
    // indented, every other ledger is two).
    const original = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    const result = runDriverText(kind, original, original, original);
    assert.equal(result.status, 0, `driver exited ${result.status}: ${result.stderr}`);
    assert.equal(result.oursAfter, original);
  });
}

// The real git path: the driver has to be what git actually calls, not merely a
// function that sums. Register it in a throwaway repo exactly as tools/install-hooks.sh does, name the
// driver through .gitattributes, then let `git merge-tree --write-tree` merge two branches that each
// raised `tests` 10 -> 11 with a different reason key. The composed blob must say 12, and the merge
// must succeed (exit 0) rather than conflict.
test('count: git runs the registered driver and composes two equal raises (real merge-tree)', () => {
  const dir = scratch();
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.com']);
  // Same shape install-hooks.sh registers (`node "<path>" <kind> %O %A %B`), with the running
  // interpreter instead of a bare `node` so the test does not depend on PATH.
  git(['config', 'merge.ledger-count.driver', `"${process.execPath}" "${DRIVER}" count %O %A %B`]);
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'ledger.json merge=ledger-count\n');
  writeJson(path.join(dir, 'ledger.json'), { ceilings: { tests: 10 } });
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);

  git(['checkout', '-q', '-b', 'ours']);
  writeJson(path.join(dir, 'ledger.json'), { ceilings: { tests: 11 }, 'reason-a': 'added tests/a.test.js' });
  git(['add', 'ledger.json']);
  git(['commit', '-q', '-m', 'ours keeps one new test file']);

  git(['checkout', '-q', 'main']);
  git(['checkout', '-q', '-b', 'theirs']);
  writeJson(path.join(dir, 'ledger.json'), { ceilings: { tests: 11 }, 'reason-b': 'added tests/b.test.js' });
  git(['add', 'ledger.json']);
  git(['commit', '-q', '-m', 'theirs keeps one new test file']);

  const tree = git(['merge-tree', '--write-tree', 'ours', 'theirs']).trim().split('\n')[0];
  const blob = JSON.parse(git(['show', `${tree}:ledger.json`]));
  assert.equal(blob.ceilings.tests, 12);
  assert.equal(blob['reason-a'], 'added tests/a.test.js');
  assert.equal(blob['reason-b'], 'added tests/b.test.js');
});

test('usage: an unknown kind exits non-zero without touching a file', () => {
  const dir = scratch();
  const ours = writeJson(path.join(dir, 'ours.json'), { a: 1 });
  const result = spawnSync(process.execPath, [DRIVER, 'bogus', ours, ours, ours], { env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(ours, 'utf8'), `${JSON.stringify({ a: 1 }, null, 2)}\n`);
});

// --- tools/closure-policy-rebind.js --------------------------------
//
// The closure policy pins a SHA-256 digest per bound source, so two branches that touch the same
// bound file conflict on the policy BY CONSTRUCTION.
// A digest is tree-derived, so it is REGENERATED from the tree the script runs in — never merged.

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// A scratch root shaped like the real policy: a `sourceBindings` object whose keys are repo-relative
// source paths pinned to the digest of the bytes next to it.
function rebindWorld() {
  const dir = scratch();
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lib', 'a.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'lib', 'b.js'), 'const b = 2;\n');
  fs.writeFileSync(path.join(dir, 'policy.json'), `${JSON.stringify({
    schemaVersion: 1,
    sourceBindings: { 'lib/a.js': sha256(path.join(dir, 'lib', 'a.js')), 'lib/b.js': sha256(path.join(dir, 'lib', 'b.js')) },
  }, null, 2)}\n`);
  return { dir, policyPath: path.join(dir, 'policy.json') };
}

function runRebind(world, args) {
  return spawnSync(process.execPath, [REBIND, '--root', world.dir, '--policy', 'policy.json', ...args], {
    env: sanitizedGitEnv(), encoding: 'utf8',
  });
}

test('rebind: --check on an untouched tree exits 0 and prints nothing', () => {
  const world = rebindWorld();
  const before = fs.readFileSync(world.policyPath, 'utf8');
  const result = runRebind(world, ['--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'an up-to-date policy is silent');
  assert.equal(fs.readFileSync(world.policyPath, 'utf8'), before, '--check never writes');
});

test('rebind: --check names the key after a one-byte edit, and the plain run rewrites it in place', () => {
  const world = rebindWorld();
  const original = fs.readFileSync(world.policyPath, 'utf8');
  const oldDigest = JSON.parse(original).sourceBindings['lib/a.js'];
  fs.writeFileSync(path.join(world.dir, 'lib', 'a.js'), 'const a = 2;\n');
  const newDigest = sha256(path.join(world.dir, 'lib', 'a.js'));

  const checked = runRebind(world, ['--check']);
  assert.equal(checked.status, 1, 'a stale digest is a non-zero --check');
  assert.match(checked.stdout, new RegExp(`^rebind: lib/a\\.js ${oldDigest.slice(0, 12)} -> ${newDigest.slice(0, 12)}$`, 'm'));
  assert.equal(fs.readFileSync(world.policyPath, 'utf8'), original, '--check writes nothing');

  const rewritten = runRebind(world, []);
  assert.equal(rewritten.status, 0, rewritten.stderr);
  assert.match(rewritten.stdout, /^rebind: lib\/a\.js [0-9a-f]{12} -> [0-9a-f]{12}$/m);
  // Only the stale VALUE changed: key order, the other binding and the file's serialization
  // (two-space JSON + trailing newline) are all preserved — what check-public-runtime-closure.js
  // validates (its `sourceBindings` keys must stay canonical relative paths and its values sha256).
  const after = fs.readFileSync(world.policyPath, 'utf8');
  assert.equal(after, `${JSON.stringify({
    schemaVersion: 1,
    sourceBindings: { 'lib/a.js': newDigest, 'lib/b.js': sha256(path.join(world.dir, 'lib', 'b.js')) },
  }, null, 2)}\n`);
  assert.deepEqual(Object.keys(JSON.parse(after).sourceBindings), ['lib/a.js', 'lib/b.js']);
  assert.equal(runRebind(world, ['--check']).status, 0, 'the rewrite settles --check');
});

test('rebind: a missing bound source exits 2 and names the key', () => {
  const world = rebindWorld();
  fs.rmSync(path.join(world.dir, 'lib', 'b.js'));
  for (const args of [[], ['--check']]) {
    const result = runRebind(world, args);
    assert.equal(result.status, 2, `rebind ${args.join(' ') || '(plain)'} must refuse a broken tree`);
    assert.match(result.stderr, /lib\/b\.js: bound source file is missing/);
  }
});
