'use strict';

// Regression: R1's whole-file receipt arm demanded a receipt
// for a test file the change DELETED. A whole-file pass receipt can never exist for a file that is no
// longer in the tree, so the release was held forever (`queue-holds.js#releaseFenceHolds`): the fence
// said "produce a receipt" for a file there is nothing to run. The export arm already skips a row whose
// path the tree does not carry (`makeOssRouted`'s `carried`); years of readers assumed R1 did too.
//
// The rule R1 now applies, and this file pins:
//   * a released row whose FILE the release commit's tree does NOT hold (the test was deleted) yields
//     NO receipt finding -- nothing to prove, nothing to stay red;
//   * a released row whose file the tree STILL holds keeps the receipt requirement unchanged, so a
//     missing receipt still refuses.
//
// The presence reader is the one the guard already carries (`whole-file-pass-receipt.js#blobAt`, reached
// as `guard.receiptLib.blobAt`): it returns null exactly when the tree at the revision does not hold the
// path.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const guard = require('../tools/quarantine-release-guard');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const SHA = 'a'.repeat(40);
const LEDGER = 'tests/quarantine.json';
const ENTRY = { file: 'tests/probe.test.js', test: '(file)', owner: 'land-verifier', created: '2026-12-05' };
const TOOLS = ENTRY.file;

// A stand-in for the guard's own runner (`{status, stdout}`): `entries` maps one `git` invocation (its
// args joined by spaces) to a result; an unlisted call is a miss, exactly the shape `makeRunner` returns
// when git exits non-zero.
function fakeRun(entries = {}) {
  return (cwd, args) => entries[args.join(' ')] || { status: 1, stdout: '' };
}

function findingsFor(run, extra = {}) {
  // A whole-file receipt is no longer a tracked file -- it rides the release
  // commit MESSAGE as a `Whole-File-Pass-Receipt:` trailer, parsed by `receiptsFromMessage` (or, in the
  // sweep, read from the producer's store). `wholeFileReceiptFindings` now takes that map directly and
  // returns [] when it is null, so the direct drivers below pass an (empty) map: no receipt for the row.
  return guard.wholeFileReceiptFindings({
    run, cwd: path.resolve(__dirname, '..'), ledgerPath: LEDGER, removed: [ENTRY],
    receipts: new Map(), revSpec: `${SHA}:`, ossRouted: null, mainTip: SHA, rev: SHA, ...extra,
  });
}

// ── the R1 arm, driven directly ─────────────────────────────────────────────────────────────────

test('R1 skips a released row whose file the release commit deleted', () => {
  // `blobAt(<rev>:<file>)` resolves nothing: the file is absent from the release commit's tree.
  const findings = findingsFor(fakeRun({
    [`rev-parse --verify --quiet ${SHA}:${TOOLS}`]: { status: 1, stdout: '' },
  }));
  assert.deepEqual(findings, [], 'a deleted file must yield no receipt finding');
});

test('R1 still refuses a present file whose receipt is missing', () => {
  // The file IS in the release commit's tree, but no receipt rides it.
  const findings = findingsFor(fakeRun({
    [`rev-parse --verify --quiet ${SHA}:${TOOLS}`]: { status: 0, stdout: SHA },
  }));
  assert.equal(findings.length, 1, 'a present file with no receipt must still refuse');
  assert.equal(findings[0].layout, 'tools');
  assert.equal(findings[0].reason, 'missing');
  assert.equal(findings[0].tools, TOOLS);
  assert.equal(findings[0].entry, ENTRY);
});

test('R1 reads the staged index when there is no release commit (commit-msg phase)', () => {
  // Commit-msg passes `rev: null`, `revSpec: ':'`: presence is read from the index (an empty `rev` makes
  // `blobAt` ask for `:<file>`). A file the index does not carry is skipped; one it does is checked.
  const absent = findingsFor(fakeRun({
    [`rev-parse --verify --quiet :${TOOLS}`]: { status: 1, stdout: '' },
  }), { revSpec: ':', rev: null });
  assert.deepEqual(absent, [], 'an index that dropped the file must yield no receipt finding');

  const present = findingsFor(fakeRun({
    [`rev-parse --verify --quiet :${TOOLS}`]: { status: 0, stdout: SHA },
  }), { revSpec: ':', rev: null });
  assert.equal(present.length, 1, 'an index that still carries the file must still refuse');
  assert.equal(present[0].reason, 'missing');
});

// ── the whole range half, over a real throwaway repository ───────────────────────────────────────

const scratchDirs = [];
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function sh(cwd, args) {
  return execFileSync(args[0], args.slice(1), { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

// The guard's injectable runner, bound to the sanitized env so a leaked `GIT_DIR` cannot reach the real
// repository.
function gitRunner(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function ledgerText(entries) {
  return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
}

function commitAll(cwd, message) {
  sh(cwd, ['git', 'add', '-A']);
  sh(cwd, ['git', '-c', 'user.name=guard-test', '-c', 'user.email=guard-test@example.com', 'commit', '-q', '-m', message]);
  return sh(cwd, ['git', 'rev-parse', 'HEAD']).trim();
}

// A throwaway repo whose `tests/quarantine.json` quarantines `tests/probe.test.js` at its first commit.
// The release commit then either DELETES that file (deleted: true) or only drops the ledger row, and
// `refs/landing/validated/main` is advanced to it so the V arm passes and the R1 arm is what is under
// test. Returns `{dir, from, to}`.
function makeFixture({ deleted }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-release-guard-'));
  scratchDirs.push(dir);
  sh(dir, ['git', 'init', '-q']);
  // A global `commit.gpgsign` or `core.hooksPath` must not reach this fixture (the repo's own test
  // convention; see tests/lint-result-cache.test.js and tools/git-test-env.js).
  sh(dir, ['git', 'config', 'commit.gpgsign', 'false']);
  sh(dir, ['git', 'config', 'core.hooksPath', '/dev/null']);
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'quarantine.json'), ledgerText([ENTRY]));
  fs.writeFileSync(path.join(dir, 'tests', 'probe.test.js'), "'use strict';\n// a test\n");
  const from = commitAll(dir, 'quarantine the red');
  fs.writeFileSync(path.join(dir, 'tests', 'quarantine.json'), ledgerText([]));
  if (deleted) fs.rmSync(path.join(dir, 'tests', 'probe.test.js'));
  const to = commitAll(dir, 'release the row');
  sh(dir, ['git', 'update-ref', 'refs/landing/validated/main', to]);
  return { dir, from, to };
}

test('the range fence releases a row whose file the range deleted', () => {
  const { dir, from, to } = makeFixture({ deleted: true });
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from, to, git: gitRunner });
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual(res.receipts, undefined);
  assert.deepEqual(res.releases, []);
});

test('the range fence still refuses a present file with no receipt', () => {
  const { dir, from, to } = makeFixture({ deleted: false });
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from, to, git: gitRunner });
  assert.equal(res.ok, false, 'a present file with no receipt must still refuse');
  assert.equal(res.receipts.length, 1);
  assert.equal(res.receipts[0].layout, 'tools');
  assert.equal(res.receipts[0].reason, 'missing');
  assert.equal(res.receipts[0].tools, TOOLS);
});

// ── the range fence judges the NET range ─────────────────────────────────────────────────────────
//
// `checkQuarantineReleaseRange` walks `from..to` PER COMMIT (a quarantine AND its release can both sit
// inside the range). A drop-then-restore inside the range has an empty net ledger diff, but the drop
// commit's own diff still shows a removal, and the walk alone refused it
// (`quarantine_release_unvalidated` / a missing export-or-receipt proof) although the range releases
// nothing. The fix drops a removed row that is present again at `to`, by the (file, test) identity the
// guard already compares removals with. The three other shapes must keep refusing.

const MODIFIED = { ...ENTRY, owner: 'another-owner', expires: '2027-01-01', note: 'restored while edited' };

// A throwaway repo built commit by commit. `steps[i].entries` is the ledger state at commit i and
// `steps[i].probe` says whether the row's own file exists there (default true). `steps[i].ledger ===
// false` DELETES the ledger file at that commit (the failure path of the net filter's `git show
// <to>:<ledger>` read). Returns the dir and the commit shas in order; the caller advances
// `refs/landing/validated/main` to the V it means.
function makeWorld(steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-release-net-'));
  scratchDirs.push(dir);
  sh(dir, ['git', 'init', '-q']);
  sh(dir, ['git', 'config', 'commit.gpgsign', 'false']);
  sh(dir, ['git', 'config', 'core.hooksPath', '/dev/null']);
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  const shas = steps.map((step) => {
    const ledger = path.join(dir, 'tests', 'quarantine.json');
    if (step.ledger === false) fs.rmSync(ledger, { force: true });
    else fs.writeFileSync(ledger, ledgerText(step.entries));
    const probe = path.join(dir, 'tests', 'probe.test.js');
    if (step.probe === false) fs.rmSync(probe, { force: true });
    else fs.writeFileSync(probe, "'use strict';\n// a test\n");
    return commitAll(dir, step.message || 'step');
  });
  return { dir, shas };
}

function setValidated(dir, sha) {
  sh(dir, ['git', 'update-ref', 'refs/landing/validated/main', sha]);
}

test('r147h (a): a row dropped then restored inside the range is not a release (V before the quarantine)', () => {
  // c0 empty, c1 quarantines the row, c2 drops it, c3 restores it. V sits at c0 (BEFORE the add), so the
  // per-commit walk reads c2's drop as an unvalidated release -- but the row is back at `to` (c3).
  const { dir, shas } = makeWorld([
    { entries: [], message: 'start' },
    { entries: [ENTRY], message: 'quarantine the red' },
    { entries: [], message: 'drop the row' },
    { entries: [ENTRY], message: 'restore the row' },
  ]);
  setValidated(dir, shas[0]);
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from: shas[1], to: shas[3], git: gitRunner });
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual(res.releases, []);
});

test('r147h (a2): a row dropped then restored is not a release even when V is past the quarantine (the receipt arm)', () => {
  // V = c3 (past the add), so the V arm passes and only the whole-file receipt arm would refuse the
  // dropped row -- the net filter must drop it from that half too.
  const { dir, shas } = makeWorld([
    { entries: [], message: 'start' },
    { entries: [ENTRY], message: 'quarantine the red' },
    { entries: [], message: 'drop the row' },
    { entries: [ENTRY], message: 'restore the row' },
  ]);
  setValidated(dir, shas[3]);
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from: shas[1], to: shas[3], git: gitRunner });
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual(res.receipts, undefined);
});

test('r147h (b): a row added then dropped inside the range (absent at the tip) is still refused', () => {
  // c1 adds the row, c2 drops it -- a real release inside the range, and the row is gone at `to`.
  const { dir, shas } = makeWorld([
    { entries: [], message: 'start' },
    { entries: [ENTRY], message: 'quarantine the red' },
    { entries: [], message: 'release the row' },
  ]);
  setValidated(dir, shas[2]);
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from: shas[0], to: shas[2], git: gitRunner });
  assert.equal(res.ok, false, 'an add-then-drop inside the range releases a quarantined row');
});

test('r147h (c): a plain drop (never restored) is still refused', () => {
  const { dir, shas } = makeWorld([
    { entries: [ENTRY], message: 'quarantine the red' },
    { entries: [], message: 'release the row' },
  ]);
  setValidated(dir, shas[1]);
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from: shas[0], to: shas[1], git: gitRunner });
  assert.equal(res.ok, false, 'a row removed and never restored is a release');
});

test('r147h (d): a row dropped then restored with edited fields is the same quarantine (not a release)', () => {
  // Identity is (file, test), not bytes: the restored row differs in owner/expires/note and is still the
  // same quarantine, so the drop commit released nothing.
  const { dir, shas } = makeWorld([
    { entries: [], message: 'start' },
    { entries: [ENTRY], message: 'quarantine the red' },
    { entries: [], message: 'drop the row' },
    { entries: [MODIFIED], message: 'restore the row, edited' },
  ]);
  setValidated(dir, shas[0]);
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from: shas[1], to: shas[3], git: gitRunner });
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual(res.releases, []);
});

test('r147h (e): a range that DELETES the ledger at the tip keeps every removal (the tip read fails)', () => {
  // The net filter reads the ledger at `to` with `git show <to>:<ledger>`. Here the range tip no longer
  // carries the file at all (the whole ledger was deleted), so that read exits non-zero: the "present at
  // the tip" set must be EMPTY -- no row can be shown to be back -- and every removal is still judged.
  // V sits before the quarantine, so the unvalidated-release arm is the one that must fire.
  const { dir, shas } = makeWorld([
    { entries: [], message: 'start' },
    { entries: [ENTRY], message: 'quarantine the red' },
    { entries: [], ledger: false, message: 'delete the whole ledger' },
  ]);
  setValidated(dir, shas[0]);
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from: shas[1], to: shas[2], git: gitRunner });
  assert.equal(res.ok, false, 'an unreadable ledger at the tip must never excuse a removal');
  assert.equal(res.releases.length, 1, `the removal must survive the net filter: ${JSON.stringify(res)}`);
  assert.deepEqual(res.releases[0].entry, ENTRY, 'and it is the row the deleted ledger carried');
});

// The row was ADDED by a commit
// that also removed another "(file)" row -- the net count of "(file)" did not change, so a pickaxe on the
// test value alone cannot see that commit -- and a later commit added a SECOND copy of the same key. The add
// lookup used to stop at the first needle that returned anything ("(file)" -> only the duplicate's commit,
// which no add check accepts) and read "(not found in this branch history)" with V past both commits.
test('an add hidden from the "(file)" pickaxe (net-zero swap) is still found through the file needle, duplicates included', () => {
  const OTHER = { file: 'tests/other.test.js', test: '(file)', owner: 'land-verifier', created: '2026-12-01' };
  const COPY = { ...ENTRY, created: '2026-12-05', evidence: 'a second verifier red on the same file' };
  const { dir, shas } = makeWorld([
    { entries: [OTHER], message: 'quarantine another file' },
    { entries: [ENTRY], message: 'export: swap one (file) row for another' },
    { entries: [ENTRY, COPY], message: 'export: a duplicate row for the same key' },
    { entries: [], message: 'release' },
  ]);
  setValidated(dir, shas[2]);
  const res = guard.checkQuarantineReleaseRange({ cwd: dir, from: shas[2], to: shas[3], git: gitRunner });
  assert.deepEqual((res.releases || []).map((row) => row.add), [], res.reason);
  assert.doesNotMatch(String(res.reason || ''), /not found in this branch history/);
});
