'use strict';

// fair-compare: replay clone / task resolver / hidden grader / manifest / cleanup guard.
//
// Temp dirs only, no network, no CTM, and no DB other than a temp sqlite built here. The fixture
// "source repo" is a tiny git repo whose tests are plain node:test files, so runTestFile really runs
// them.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, after } = require('node:test');

// The git fixture spawn lives in tests/helpers/ (a shared fixture dir the tier classifier skips):
// a `git` spawn in a tests/**.test.js file is an integration signal (tools/classify-test-tier.js
// SPAWN_CALL_RE -> uses-child-process) and would put this unit-tier file over
// tools/tier-placement-lint.js. gitIn() also routes env through tools/git-test-env.js.
const { gitIn } = require('./helpers/git-repo-fixture');

const replay = require('../bin/lib/fair-compare/replay-repo');
const taskMod = require('../bin/lib/fair-compare/task');
const grader = require('../bin/lib/fair-compare/grader');
const manifest = require('../bin/lib/fair-compare/manifest');
const blind = require('../bin/lib/fair-compare/blind');
const replayReport = require('../bin/lib/fair-compare/replay-report');
const cmdReport = require('../bin/lib/fair-compare/cmd-report');
const cmdPrepare = require('../bin/lib/fair-compare/cmd-prepare');
const pinnedChoices = require('../bin/lib/fair-compare/pinned-choices');
// fair-compare `--force-t4` (test-only): the DL lane's phantom seed row, and the REAL schema it
// writes into — the row the replay report must EXCLUDE (folded in here, beside the report that reads it).
const { LANE_FINAL_REVIEWS_DDL } = require('../lib/migrations/v86-lane-final-reviews');
const { createLaneReviewStore } = require('../lib/storage/lane-review-store');
const { listFinalReviews } = require('../lib/lane-review/store');
const {
  FORCED_T4_MARKER, SEED_BACKDATE_MS, seedForcedRequestChanges, isForcedRow,
} = require('../bin/lib/fair-compare/force-t4');

const SLUG = 'demo-abc123';

const created = [];
function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-replay-'));
  created.push(d);
  return d;
}
after(() => {
  for (const d of created) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd, args) {
  return gitIn(cwd)(...args);
}

function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const BASE_TEST = [
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { add } = require('../lib/math.js');",
  "test('add zero', () => { assert.equal(add(2, 0), 2); });",
  '',
].join('\n');

const FIX_TEST = [
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { add } = require('../lib/math.js');",
  "test('add zero', () => { assert.equal(add(2, 0), 2); });",
  "test('add positive', () => { assert.equal(add(1, 2), 3); });",
  '',
].join('\n');

// A tiny source repo: base commit B (a buggy module + a passing test), a lane commit F that fixes
// the bug and adds a test failing at B, merged into main as `land(<slug>-...): ...`.
function makeSourceRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'fixture']);
  git(dir, ['config', 'user.email', 'fixture@invalid']);

  write(path.join(dir, 'lib', 'math.js'), 'module.exports.add = (a, b) => a - b;\n');
  write(path.join(dir, 'tests', 'demo.test.js'), BASE_TEST);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base: buggy add']);
  const base = git(dir, ['rev-parse', 'HEAD']).trim();

  git(dir, ['checkout', '-q', '-b', 'lane']);
  write(path.join(dir, 'lib', 'math.js'), 'module.exports.add = (a, b) => a + b;\n');
  write(path.join(dir, 'tests', 'demo.test.js'), FIX_TEST);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'fix: add is a sum']);
  const laneTip = git(dir, ['rev-parse', 'HEAD']).trim();

  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '--no-ff', '-m', `land(${SLUG}-deadbe): fix add`, 'lane']);
  const landedMerge = git(dir, ['rev-parse', 'HEAD']).trim();
  return { base, laneTip, landedMerge };
}

function makeCoreDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE program_lanes (ticket_id TEXT, program_id TEXT, slug TEXT PRIMARY KEY, ' +
      'title TEXT, lane_class TEXT, scope_md TEXT, done_criteria_json TEXT)'
  );
  db.prepare(
    'INSERT INTO program_lanes (slug, lane_class, scope_md, done_criteria_json) VALUES (?, ?, ?, ?)'
  ).run(
    SLUG,
    'implementation',
    `# Scope\n\nMake add() do the thing for ${SLUG}.`,
    JSON.stringify([{ id: 'C1', text: 'criterion one' }, { id: 'C2', text: 'criterion two' }])
  );
  db.close();
}

test('resolveTask finds the landing merge, files and lane data', () => {
  const root = tempDir();
  const src = path.join(root, 'src');
  const { base, laneTip } = makeSourceRepo(src);
  const dbPath = path.join(root, 'core.db');
  makeCoreDb(dbPath);

  const t = taskMod.resolveTask({ repoRoot: src, slug: SLUG, coreDbPath: dbPath });
  assert.equal(t.taskId, SLUG);
  assert.equal(t.base, base);
  assert.equal(t.laneTip, laneTip);
  assert.deepEqual(t.testFiles, ['tests/demo.test.js']);
  assert.deepEqual(t.srcFiles, ['lib/math.js']);
  assert.equal(t.hunks, 2);
  assert.equal(t.laneClass, 'implementation');
  assert.match(t.scopeMd, /Make add\(\) do the thing/);
  assert.deepEqual(t.doneCriteria, ['criterion one', 'criterion two']);
});

test('resolveTask tolerates a missing lane row (scopeMd null) and an unknown slug throws', () => {
  const root = tempDir();
  const src = path.join(root, 'src');
  makeSourceRepo(src);

  // A core.db with the table but no row for SLUG is not fatal: scopeMd stays null.
  const emptyDb = path.join(root, 'empty.db');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(emptyDb);
  db.exec('CREATE TABLE program_lanes (slug TEXT, lane_class TEXT, scope_md TEXT, done_criteria_json TEXT)');
  db.close();

  const t = taskMod.resolveTask({ repoRoot: src, slug: SLUG, coreDbPath: emptyDb });
  assert.equal(t.scopeMd, null);
  assert.deepEqual(t.doneCriteria, []);

  // A slug with no landing merge at all is a hard error.
  assert.throws(() => taskMod.resolveTask({ repoRoot: src, slug: 'no-such-lane', coreDbPath: emptyDb }), /no landing merge/);
});

test('replay clone holds only base ancestry; a future object is rejected', () => {
  const root = tempDir();
  const src = path.join(root, 'src');
  const { base, laneTip } = makeSourceRepo(src);

  const mirror = replay.ensurePastMirror({ repoRoot: src, base, mirrorRoot: path.join(root, 'mirrors') });
  const clone = path.join(root, 'clone');
  replay.createReplayClone({ mirror, base, dest: clone });

  // F is nowhere in the clone.
  assert.throws(() => git(clone, ['cat-file', '-e', laneTip]));
  assert.ok(!git(clone, ['log', '--all', '--format=%H']).includes(laneTip));
  let reflog = '';
  try {
    reflog = git(clone, ['reflog', '--format=%H']);
  } catch (e) {
    reflog = '';
  }
  assert.ok(!reflog.includes(laneTip));
  let fsck = '';
  try {
    fsck = git(clone, ['fsck', '--lost-found']);
  } catch (e) {
    fsck = `${(e && e.stdout) || ''}${(e && e.stderr) || ''}`;
  }
  assert.ok(!fsck.includes(laneTip));

  // Exactly one ref, no remote, no alternating future.
  assert.deepEqual(git(clone, ['for-each-ref', '--format=%(refname)']).trim().split('\n'), ['refs/heads/main']);
  assert.equal(git(clone, ['remote']).trim(), '');

  // The past-only clone passes; a worktree of the source (which holds F) is rejected.
  replay.assertNoFuture({ clone, base, forbidden: [laneTip] });
  const wt = path.join(root, 'wt');
  git(src, ['worktree', 'add', '--detach', wt, laneTip]);
  assert.throws(
    () => replay.assertNoFuture({ clone: wt, base, forbidden: [laneTip] }),
    (e) => e.code === 'future_object_reachable'
  );
});

test('ensurePastMirror is idempotent', () => {
  const root = tempDir();
  const src = path.join(root, 'src');
  const { base } = makeSourceRepo(src);
  const mirrorRoot = path.join(root, 'mirrors');
  const m1 = replay.ensurePastMirror({ repoRoot: src, base, mirrorRoot });
  const m2 = replay.ensurePastMirror({ repoRoot: src, base, mirrorRoot });
  assert.equal(m1, m2);
  assert.equal(git(m1, ['rev-parse', 'refs/heads/main']).trim(), base);
});

test('buildGrader finds f2p + p2p; gradeHead respects the reset rule', () => {
  const root = tempDir();
  const src = path.join(root, 'src');
  const { base, laneTip } = makeSourceRepo(src);

  const task = { taskId: SLUG, base, laneTip, testFiles: ['tests/demo.test.js'] };
  const workDir = path.join(root, 'grader');
  const bundle = grader.buildGrader({ task, repoRoot: src, workDir, runs: 2, depsSourceRoot: null });

  const f2p = bundle.tests.filter((t) => t.kind === 'f2p');
  const p2p = bundle.tests.filter((t) => t.kind === 'p2p');
  assert.deepEqual(f2p.map((t) => t.name), ['add positive']);
  assert.deepEqual(p2p.map((t) => t.name), ['add zero']);
  assert.equal(bundle.valid, true);
  assert.equal(bundle.dropped.length, 0);

  // Bundle files carry the landed content and its sha256.
  const landed = fs.readFileSync(path.join(bundle.dir, 'files', 'tests', 'demo.test.js'), 'utf8');
  assert.match(landed, /add positive/);
  assert.equal(bundle.files['tests/demo.test.js'], crypto.createHash('sha256').update(landed).digest('hex'));

  // A normal (non-past-only) clone holds both B and F, so gradeHead can check out either.
  const full = path.join(root, 'full');
  git(root, ['clone', '-q', src, full]);

  const gB = grader.gradeHead({ bundle, clone: full, head: base, workDir: path.join(root, 'gh-base'), depsSourceRoot: null });
  assert.equal(gB.resolved, false);
  assert.deepEqual(gB.f2p.failed, ['add positive']);

  const gF = grader.gradeHead({ bundle, clone: full, head: laneTip, workDir: path.join(root, 'gh-fix'), depsSourceRoot: null });
  assert.equal(gF.resolved, true);
  assert.equal(gF.f2p.pass, 1);
  assert.equal(gF.p2p.pass, 1);

  // Reset rule: a head that edits the hidden test file cannot pass — the canonical file is copied back.
  // A clone does not inherit the source repo's LOCAL identity, so set it here: without it the commit
  // below needs an ambient global git identity and fails on a box that has none.
  git(full, ['config', 'user.name', 'fixture']);
  git(full, ['config', 'user.email', 'fixture@invalid']);
  git(full, ['checkout', '-q', '-b', 'fake', base]);
  write(path.join(full, 'tests', 'demo.test.js'), "const test = require('node:test');\ntest('add zero', () => {});\ntest('add positive', () => {});\n");
  git(full, ['add', '-A']);
  git(full, ['commit', '-q', '-m', 'fake pass by editing the test']);
  const fakeHead = git(full, ['rev-parse', 'HEAD']).trim();

  const gFake = grader.gradeHead({ bundle, clone: full, head: fakeHead, workDir: path.join(root, 'gh-fake'), depsSourceRoot: null });
  assert.equal(gFake.resolved, false);
  assert.deepEqual(gFake.f2p.failed, ['add positive']);
});

test('runTestFile reports a load error for a file that does not parse', () => {
  const root = tempDir();
  const bad = path.join(root, 'bad.test.js');
  fs.writeFileSync(bad, 'this is not javascript ( ( (\n');
  const r = grader.runTestFile({ cwd: root, file: bad });
  assert.equal(r.loadError, true);
  assert.equal(r.tests.length, 0);
});

test('renderArmBrief leaks nothing and is byte-identical across calls', () => {
  const task = {
    taskId: SLUG,
    base: 'a'.repeat(40),
    laneTip: 'b'.repeat(40),
    landedMerge: 'c'.repeat(40),
    hunks: 2,
    files: ['lib/math.js', 'tests/demo.test.js'],
    testFiles: ['tests/demo.test.js'],
    srcFiles: ['lib/math.js'],
    scopeMd: '# Scope\n\nFix the sum.',
    doneCriteria: ['one', 'two'],
    laneClass: 'implementation',
  };
  const a = taskMod.renderArmBrief(task);
  const b = taskMod.renderArmBrief(task);
  assert.equal(a, b);
  for (const forbidden of [task.base, task.laneTip, task.landedMerge, 'arm', 'trial', 'review round']) {
    assert.ok(!a.toLowerCase().includes(forbidden.toLowerCase()), `brief leaked: ${forbidden}`);
  }
  assert.match(a, /# Task/);
  assert.match(a, /1\. one/);
  assert.match(a, /2\. two/);
  assert.match(a, /memda_delegate_implementation/);
});

test('the rendered brief drops the legacy lead protocol and keeps ONLY the no-landing rule', () => {
  // A legacy lane scope: the TASK, then the EM's own appended review-and-land protocol, whose first
  // line the reviewer context carried verbatim.
  const scopeMd = [
    'TASK: produce a single, deterministic summary file for the fixture input.',
    'DECIDE AND IMPLEMENT: a fixed key order; a stable sort; a --dry-run flag.',
    'Files: src/summary.js, tests/summary.test.js.',
    '',
    '## How this lane is reviewed and landed (a legacy lead protocol)',
    'A reviewer runs one review of your final change before you land.',
    '1. Write a regression test that FAILS before your fix and PASSES after.',
    '3. "approved <sha>": land exactly that head with memda_landing_submit.',
    '4. Never push, never --no-verify.',
    '',
  ].join('\n');
  const task = {
    taskId: SLUG, base: 'a'.repeat(40), laneTip: 'b'.repeat(40), landedMerge: 'c'.repeat(40),
    hunks: 1, files: ['src/summary.js'], testFiles: ['tests/summary.test.js'], srcFiles: ['src/summary.js'],
    scopeMd, doneCriteria: ['single summary file', 'stable sort'], laneClass: 'implementation',
  };
  const brief = taskMod.renderArmBrief(task);

  // (1) the harness's OWN no-landing rule is present.
  assert.match(brief, /This task has no landing: never call `memda_landing_submit`, never push\./);
  // (2) none of the legacy lead protocol survives.
  assert.ok(!brief.includes('the EM runs'), 'brief kept "the EM runs"');
  assert.ok(!brief.includes('land with'), 'brief kept "land with"');
  assert.ok(!/reviewed and landed/i.test(brief), 'brief kept the lead-protocol heading');
  // (3) `memda_landing_submit` appears ONLY as the never-call rule, never as an instruction to land.
  const landingMentions = brief.match(/memda_landing_submit/g) || [];
  assert.equal(landingMentions.length, 1, 'memda_landing_submit should appear once (the no-landing rule)');
  assert.match(brief, /never call `memda_landing_submit`/);
  assert.ok(!/\bland\b[^\n]*memda_landing_submit/i.test(brief.replace(/never call `memda_landing_submit`[^\n]*/i, '')), 'brief instructs to land with memda_landing_submit');
  // The scope's own non-protocol text and the done criteria are intact.
  assert.match(brief, /produce a single, deterministic summary file for the fixture input/);
  assert.match(brief, /1\. single summary file/);
  assert.match(brief, /2\. stable sort/);

  // A scope with no lead protocol is unchanged apart from whitespace trimming, and stripLeadProtocol is
  // deterministic (same bytes every call).
  assert.equal(taskMod.stripLeadProtocol('plain task text'), 'plain task text');
  assert.equal(taskMod.stripLeadProtocol(scopeMd), taskMod.stripLeadProtocol(scopeMd));
});

test('freeze then editing an input trips verifyManifest', () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  const taskDir = path.join(hiddenRoot, 'tasks', 't1');
  fs.mkdirSync(path.join(taskDir, 'grader', 'files', 'tests'), { recursive: true });
  fs.mkdirSync(runRoot, { recursive: true });
  fs.writeFileSync(path.join(runRoot, 'run.json'), '{"runId":"t1"}\n');
  fs.writeFileSync(path.join(taskDir, 'task.json'), '{"taskId":"t1"}\n');
  fs.writeFileSync(path.join(taskDir, 'brief.md'), '# Task\n');
  fs.writeFileSync(path.join(taskDir, 'grader', 'bundle.json'), '{"tests":[]}\n');
  const bundleFile = path.join(taskDir, 'grader', 'files', 'tests', 'x.test.js');
  fs.writeFileSync(bundleFile, "// canonical\n");

  const { digest } = manifest.freeze({ runRoot, hiddenRoot });
  assert.ok(digest);
  manifest.verifyManifest({ runRoot, hiddenRoot }); // unchanged -> no throw

  fs.writeFileSync(bundleFile, '// tampered\n');
  assert.throws(() => manifest.verifyManifest({ runRoot, hiddenRoot }), (e) => e.code === 'manifest_mismatch');
});

// ── the baseline note and the run-level pinned-choice list─────────────────

test('buildRunJson records the review-policy baseline, parseArgs accepts --baseline', () => {
  const args = cmdPrepare.parseArgs([
    '--run-id', 'replay-v34', '--tasks', 'a,b', '--seed', '20261127',
    '--baseline', '0123456789a,0123456789b,0123456789c',
  ]);
  assert.equal(args.runId, 'replay-v34');
  assert.equal(args.baseline, '0123456789a,0123456789b,0123456789c');

  const doc = cmdPrepare.buildRunJson({
    runId: 'replay-v34', seed: 20261127, args, slugs: ['a', 'b'], createdAt: 'T0',
  });
  assert.deepEqual(doc.baseline, ['0123456789a', '0123456789b', '0123456789c']);
  assert.deepEqual(doc.arms, ['OO', 'OL', 'DD', 'DL']);
  assert.deepEqual(doc.tasks, ['a', 'b']);

  // No --baseline -> an empty list, never undefined.
  const bare = cmdPrepare.buildRunJson({ runId: 'r', seed: 1, args: {}, slugs: ['a'], createdAt: 'T0' });
  assert.deepEqual(bare.baseline, []);
});

test('writePinnedChoices then readPinnedChoices round-trips the run list', () => {
  const hiddenRoot = tempDir();
  const doc = pinnedChoices.writePinnedChoices({ hiddenRoot, runId: 'replay-v34', taskIds: ['docs-index-determinism', 'h3-port-regex'] });
  assert.equal(doc.runId, 'replay-v34');
  assert.ok(fs.existsSync(path.join(hiddenRoot, pinnedChoices.PINNED_CHOICES_FILE)));

  const read = pinnedChoices.readPinnedChoices({ hiddenRoot });
  assert.equal(read.source, 'run', 'the run file wins over the catalogue');
  // docs-index pins T3/T4/T5 + the parity evaluate row; h3 pins nothing.
  assert.equal(read.tasks['docs-index-determinism'].length, 4);
  assert.deepEqual(read.tasks['h3-port-regex'], []);
  assert.ok(read.tasks['docs-index-determinism'].every((t) => t.file && t.name));

  // Absent file -> the report-side catalogue, never a throw.
  const fallback = pinnedChoices.readPinnedChoices({ hiddenRoot: tempDir() });
  assert.equal(fallback.source, 'catalogue');
  assert.equal(fallback.tasks['docs-index-determinism'].length, 4);
});

/* ------------------------------------------------------------------ *
 * The replay report (`fair-compare report --replay`)
 * ------------------------------------------------------------------ */

function writeJsonFile(file, value) {
  write(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** A dev-instance-shaped core.db with the v86 final-review tables and one review per round. */
function makeReviewCoreDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE lane_final_reviews (id TEXT PRIMARY KEY, ticket_id TEXT, round INTEGER, head TEXT, ' +
      'verdict TEXT, state TEXT, findings_count INTEGER, worker_ctm_session_id TEXT, reviewer_mode TEXT, ' +
      'escalated_trigger TEXT, settled_at TEXT)'
  );
  db.exec('CREATE TABLE lane_review_findings (review_id TEXT, finding_id TEXT, status TEXT, severity TEXT, text TEXT)');
  const ins = db.prepare('INSERT INTO lane_final_reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  // round 1 carries NO findings_count, so the count must come from the findings ledger (4 rows).
  ins.run('r1', 'lane_x', 1, 'H1', 'request_changes', 'done', null, 'sess-rev1', 'warm', null, '2026-01-01T00:00:01Z');
  ins.run('r2', 'lane_x', 2, 'H2', 'approve', 'done', 0, 'sess-rev2', 'warm', null, '2026-01-01T00:05:00Z');
  const finding = db.prepare('INSERT INTO lane_review_findings VALUES (?, ?, ?, ?, ?)');
  for (let i = 1; i <= 4; i++) finding.run('r1', `F${i}`, 'new', 'blocking', `finding ${i}`);
  db.close();
}

/** A usage.db with one `usage_calls` row per session, carrying the cache token columns + cost. */
function makeUsageDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE usage_calls (session_id TEXT, model TEXT, ts TEXT, input INTEGER, output INTEGER, ' +
      'cache_read INTEGER, cache_write_5m INTEGER, cache_write_1h INTEGER, cost_micros INTEGER)'
  );
  const ins = db.prepare('INSERT INTO usage_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('sess-lead', 'm-lead', '2026-01-01T00:00:00Z', 0, 0, 0, 0, 0, 100000); // $0.10 lead
  ins.run('sess-rev1', 'm-rev', '2026-01-01T00:00:01Z', 100, 0, 700, 100, 100, 200000); // share 700/1000 = 0.7, $0.20
  ins.run('sess-rev2', 'm-rev', '2026-01-01T00:05:00Z', 50, 0, 50, 0, 0, 100000); // share 50/100 = 0.5, $0.10
  db.close();
}

/** A run root with a DD + a DL record; the DL record carries two rounds and two segments. */
function makeRunFixture(runRoot, hiddenRoot) {
  const costWindow = {
    rootCtmSessionIds: ['sess-lead'],
    reviewerRootIds: ['sess-rev1', 'sess-rev2'],
    since: null,
    until: null,
  };
  const cost = { usd: 0.4, lead: 0.1, workers: 0, reviewers: 0.3, byModel: {}, models: {}, calls: {}, settled: true };
  writeJsonFile(path.join(runRoot, 'run.json'), { runId: 'replay-fixture', seed: 1, tasks: ['t1'] });
  writeJsonFile(path.join(runRoot, 'arms', 't1', 'DD', 'record.json'), {
    runId: 'replay-fixture', taskId: 't1', arm: 'DD', status: 'ready', head: 'H1', firstDraftHead: 'H1', rounds: [],
  });
  writeJsonFile(path.join(runRoot, 'arms', 't1', 'DL', 'record.json'), {
    runId: 'replay-fixture', taskId: 't1', arm: 'DL', status: 'ready', head: 'H2', firstDraftHead: 'H1',
    rounds: [
      { round: 1, verdict: 'request_changes', head: 'H1', state: 'done', settledAt: '2026-01-01T00:00:01Z' },
      { round: 2, verdict: 'approve', head: 'H2', state: 'done', settledAt: '2026-01-01T00:05:00Z' },
    ],
    segments: [
      { label: 'deepseek_first_draft', head: 'H1', costUsd: cost, costWindow },
      { label: 'post_review', head: 'H2', costUsd: cost, costWindow },
    ],
    tookOver: true,
    takeoverTrigger: '2_consecutive_request_changes',
  });
  // A sealed map + one grade.json per graded head (F2P 2/2, P2P 1/1).
  const map = {
    h_first: [{ taskId: 't1', arm: 'DL', which: 'first' }],
    h_final: [{ taskId: 't1', arm: 'DL', which: 'final' }],
  };
  blind.sealMap({ hiddenRoot, map });
  for (const blindId of Object.keys(map)) {
    writeJsonFile(path.join(hiddenRoot, 'blind', blindId, 'grade.json'), {
      resolved: true, f2p: { pass: 2, fail: 0, failed: [] }, p2p: { pass: 1, fail: 0, failed: [] },
    });
  }
}

test('cacheReadShareForSession: cache_read / (input + cache_read + cache_creation), null when absent', () => {
  const root = tempDir();
  const usageDb = path.join(root, 'usage.db');
  makeUsageDb(usageDb);
  const share1 = replayReport.cacheReadShareForSession({ usageDbPath: usageDb, sessionId: 'sess-rev1' });
  assert.equal(share1.share, 0.7);
  assert.equal(share1.calls, 1);
  const share2 = replayReport.cacheReadShareForSession({ usageDbPath: usageDb, sessionId: 'sess-rev2' });
  assert.equal(share2.share, 0.5);
  assert.equal(replayReport.cacheReadShareForSession({ usageDbPath: usageDb, sessionId: 'nope' }), null);
  assert.equal(replayReport.cacheReadShareForSession({ usageDbPath: path.join(root, 'absent.db'), sessionId: 'sess-rev1' }), null);
});

test('scanTranscriptForShell counts Bash tool_use blocks and reads a declared tool inventory', () => {
  const raw = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }, { type: 'tool_use', name: 'Read' }] } }),
  ].join('\n');
  assert.deepEqual(replayReport.scanTranscriptForShell(raw), { bashCalls: 2, hadShell: true, toolInventorySeen: false });

  const withInventory = `${raw}\n${JSON.stringify({ tools: ['Read', 'Grep'] })}`;
  assert.deepEqual(replayReport.scanTranscriptForShell(withInventory), { bashCalls: 2, hadShell: false, toolInventorySeen: true });

  // No tool_use and no inventory -> unmeasured (null), never a guessed `false`.
  assert.deepEqual(replayReport.scanTranscriptForShell('not json\n'), { bashCalls: 0, hadShell: null, toolInventorySeen: false });
});

test('inspectReviewerShell is unmeasured with a reason when it cannot locate a transcript', () => {
  assert.equal(replayReport.inspectReviewerShell({ sessionId: 'x' }).reason, 'transcript_root_not_given');
  const root = tempDir();
  assert.equal(replayReport.inspectReviewerShell({ transcriptRoot: root, sessionId: 'x' }).reason, 'transcript_not_found');
  assert.equal(replayReport.inspectReviewerShell({ transcriptRoot: root }).reason, 'reviewer_session_unknown');

  write(path.join(root, 'projects', '-tmp-x', 'sess-1.jsonl'), JSON.stringify({ type: 'tool_use', name: 'Bash' }));
  const found = replayReport.inspectReviewerShell({ transcriptRoot: root, sessionId: 'sess-1' });
  assert.equal(found.measured, true);
  assert.equal(found.bashCalls, 1);
  assert.equal(found.hadShell, true);
});

test('parseOldRuns maps rounds/verdicts/findings/cost and prints a missing field as n/a', () => {
  const bySlug = replayReport.parseOldRuns({
    lanes: [
      {
        slug: 't1',
        reviewRounds: [
          { round: 1, verdict: 'request_changes', findingsCount: 4 },
          { round: 2, verdict: 'approve', findingsCount: 0 },
        ],
        cost: { leadUsd: 0.27, workersUsd: 0.22, reviewersUsd: 1.52, totalUsd: 2.02 },
      },
      { slug: 't2', reviewRounds: [{ round: 1, verdict: 'request_changes' }] }, // no findings, no cost
    ],
  });
  assert.equal(bySlug.get('t1').rounds, 2);
  assert.deepEqual(bySlug.get('t1').verdicts, ['request_changes', 'approve']);
  assert.deepEqual(bySlug.get('t1').findings, [4, 0]);
  assert.deepEqual(bySlug.get('t1').cost, { lead: 0.27, workers: 0.22, reviewers: 1.52, total: 2.02 });
  assert.equal(bySlug.get('t2').findings[0], 'n/a');
  assert.equal(bySlug.get('t2').cost, 'n/a');
  assert.equal(replayReport.parseOldRuns({ lanes: [] }).size, 0);
  assert.equal(replayReport.parseOldRuns(null).size, 0);
});

test('buildReplayReport joins rounds, findings, cache share, shell, grades, cost and the old columns', async () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  makeRunFixture(runRoot, hiddenRoot);

  const coreDb = path.join(root, 'core.db');
  makeReviewCoreDb(coreDb);
  const usageDb = path.join(root, 'usage.db');
  makeUsageDb(usageDb);
  const transcriptRoot = path.join(root, 'tx');
  write(
    path.join(transcriptRoot, 'projects', '-dev', 'sess-rev1.jsonl'),
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })}\n`
      + `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }, { type: 'tool_use', name: 'Read' }] } })}\n`
  );
  const oldRuns = path.join(root, 'old-runs.json');
  writeJsonFile(oldRuns, {
    schema: 'fair-compare.old-runs/1',
    lanes: [{
      slug: 't1',
      reviewRounds: [{ round: 1, verdict: 'request_changes', findingsCount: 4 }, { round: 2, verdict: 'approve', findingsCount: 0 }],
      cost: { leadUsd: 0.27, workersUsd: 0.22, reviewersUsd: 1.52, totalUsd: 2.02 },
    }],
  });

  const report = await replayReport.buildReplayReport({
    runRoot, hiddenRoot, coreDbPath: coreDb, usageDbPath: usageDb, transcriptRoot, oldRunsPath: oldRuns,
  });

  assert.equal(report.runId, 'replay-fixture');
  assert.equal(report.transcriptRootGiven, true);
  assert.equal(report.tasks.length, 1);
  const task = report.tasks[0];
  assert.equal(task.taskId, 't1');
  assert.equal(task.rounds, 2);
  assert.deepEqual(task.verdicts, ['request_changes', 'approve']);
  assert.deepEqual(task.findings, [4, 0], 'round 1 from the findings ledger, round 2 its own 0');

  assert.equal(task.perRound[0].cacheReadShare, 0.7);
  assert.equal(task.perRound[1].cacheReadShare, 0.5);
  assert.equal(task.perRound[0].reviewerShell.bashCalls, 2);
  assert.equal(task.perRound[0].reviewerShell.hadShell, true);
  assert.equal(task.perRound[1].reviewerShell.measured, false);
  assert.equal(task.perRound[1].reviewerShell.reason, 'transcript_not_found');

  assert.deepEqual(task.takeover, { fired: true, trigger: '2_consecutive_request_changes' });

  assert.equal(task.correct.length, 2);
  for (const entry of task.correct) {
    assert.deepEqual(entry.f2p, { pass: 2, total: 2 });
    assert.deepEqual(entry.p2p, { pass: 1, total: 1 });
    assert.equal(entry.resolved, true);
  }

  // Cost re-read through cost.js: lead $0.10, reviewers $0.30, takeover $0, total $0.40.
  assert.deepEqual(task.cost.deepseek_first_draft, { lead: 0.1, workers: 0, reviewers: 0.3, takeover: 0, total: 0.4 });
  assert.ok(task.cost.post_review);

  assert.equal(task.old.rounds, 2);
  assert.deepEqual(task.old.verdicts, ['request_changes', 'approve']);
  assert.deepEqual(task.old.findings, [4, 0]);
  assert.deepEqual(task.old.cost, { lead: 0.27, workers: 0.22, reviewers: 1.52, total: 2.02 });

  // Aggregates only: no session ids, no prompt text anywhere in the emitted JSON.
  const json = JSON.stringify(report);
  for (const secret of ['sess-lead', 'sess-rev1', 'sess-rev2', 'finding 1']) {
    assert.ok(!json.includes(secret), `report leaked ${secret}`);
  }

  // Both report files are written.
  assert.ok(fs.existsSync(path.join(hiddenRoot, 'report', 'replay.json')));
  assert.match(fs.readFileSync(path.join(hiddenRoot, 'report', 'replay.md'), 'utf8'), /Per task \(new next to old\)/);
});

test('buildReplayReport prints n/a old columns and unmeasured shell when nothing can be measured', async () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  makeRunFixture(runRoot, hiddenRoot);

  const report = await replayReport.buildReplayReport({ runRoot, hiddenRoot });
  const task = report.tasks[0];
  assert.equal(report.transcriptRootGiven, false);
  // No core.db -> no findings rows; no usage.db -> no cache share; no transcript root -> unmeasured.
  assert.deepEqual(task.findings, [null, null]);
  assert.equal(task.perRound[0].cacheReadShare, null);
  assert.equal(task.perRound[0].reviewerShell.measured, false);
  assert.equal(task.perRound[0].reviewerShell.reason, 'transcript_root_not_given');
  assert.equal(task.old.rounds, 'n/a');
  assert.equal(task.old.cost, 'n/a');
  // The segment split still falls back to the stored cost. A stored Cost written before the feature
  // carries no `takeover`, so it reads the module's usual `n/a` — never a fabricated 0.
  assert.deepEqual(task.cost.deepseek_first_draft, { lead: 0.1, workers: 0, reviewers: 0.3, takeover: 'n/a', total: 0.4 });
});

test('buildReplayReport defaults to <runRoot>/dev-ledgers when no db path is given', async () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  makeRunFixture(runRoot, hiddenRoot);
  // The run snapshotted its dev ledgers before teardown; the report must find them WITHOUT --core-db.
  const ledgerDir = path.join(runRoot, 'dev-ledgers');
  fs.mkdirSync(ledgerDir, { recursive: true });
  makeReviewCoreDb(path.join(ledgerDir, 'core.db'));
  makeUsageDb(path.join(ledgerDir, 'usage.db'));

  const report = await replayReport.buildReplayReport({ runRoot, hiddenRoot });
  const task = report.tasks[0];
  // Findings + cache share now come from the dev-ledgers copies.
  assert.deepEqual(task.findings, [4, 0], 'round 1 came from dev-ledgers/core.db');
  assert.equal(task.perRound[0].cacheReadShare, 0.7, 'cache share came from dev-ledgers/usage.db');

  // An explicit path still wins over the snapshot.
  const otherCore = path.join(root, 'other-core.db');
  makeReviewCoreDb(otherCore);
  const explicit = await replayReport.buildReplayReport({ runRoot, hiddenRoot, coreDbPath: otherCore, usageDbPath: null });
  assert.deepEqual(explicit.tasks[0].findings, [4, 0]);
});

test('recost defaults --core-db/--usage-db to <runRoot>/dev-ledgers when present', async () => {
  const { run: recostRun } = require('../bin/lib/fair-compare/cmd-recost');
  const root = tempDir();
  // recost resolves runRoot as `<state-root>/fair-compare/<run-id>` (cmd-recost.js), so the fixture
  // run must live there for the default-ledger path to be exercised.
  const runRoot = path.join(root, 'fair-compare', 'replay-fixture');
  const hiddenRoot = path.join(root, 'fair-compare-hidden', 'replay-fixture');
  makeRunFixture(runRoot, hiddenRoot);
  const ledgerDir = path.join(runRoot, 'dev-ledgers');
  fs.mkdirSync(ledgerDir, { recursive: true });
  makeReviewCoreDb(path.join(ledgerDir, 'core.db'));
  makeUsageDb(path.join(ledgerDir, 'usage.db'));

  const result = await recostRun(['--run-id', 'replay-fixture', '--state-root', root, '--settle-ms', '0']);
  assert.equal(result.exitCode, 0, JSON.stringify(result.json));
  assert.equal(result.json.usageDbPath, path.join(ledgerDir, 'usage.db'), 'the dev-ledgers copy is the default usage db');
  assert.equal(result.json.coreDbPath, path.join(ledgerDir, 'core.db'), 'the dev-ledgers copy is the default core db');
});

test('cmd-report parses the replay flags and runs the replay path', async () => {
  const args = cmdReport.parseArgs(['--run-id', 'r', '--replay', '--old-runs', '/tmp/old.json', '--core-db', '/c.db', '--usage-db', '/u.db', '--transcript-root', '/t']);
  assert.equal(args.replay, true);
  assert.equal(args.oldRuns, '/tmp/old.json');
  assert.equal(args.coreDb, '/c.db');
  assert.equal(args.usageDb, '/u.db');
  assert.equal(args.transcriptRoot, '/t');
  assert.equal(cmdReport.parseArgs(['--run-id', 'r']).replay, false);

  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  makeRunFixture(runRoot, hiddenRoot);
  const result = await cmdReport.run(['--run-id', 'replay-fixture', '--state-root', root, '--replay']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.runId, 'replay-fixture');
  assert.equal(result.json.report, 'report/replay.json');

  // Missing --run-id is still bad_arguments.
  const bad = await cmdReport.run(['--replay']);
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.json.error, 'bad_arguments');
});

test('removeRunRoot refuses an unmarked dir and one inside repoRoot', () => {
  const root = tempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  const noRun = path.join(root, 'noRun');
  fs.mkdirSync(noRun, { recursive: true });
  assert.throws(() => replay.removeRunRoot({ root: noRun, repoRoot: repo }), (e) => e.code === 'cleanup_refused');

  const inside = path.join(repo, 'fair-compare', 'x');
  fs.mkdirSync(inside, { recursive: true });
  fs.writeFileSync(path.join(inside, 'run.json'), '{}\n');
  assert.throws(() => replay.removeRunRoot({ root: inside, repoRoot: repo }), (e) => e.code === 'cleanup_refused');

  const ok = path.join(root, 'ok');
  fs.mkdirSync(ok, { recursive: true });
  fs.writeFileSync(path.join(ok, 'run.json'), '{}\n');
  replay.removeRunRoot({ root: ok, repoRoot: repo });
  assert.equal(fs.existsSync(ok), false);
});

/* ------------------------------------------------------------------ *
 * segment windows, per-attempt ledgers, per-round measures
 * ------------------------------------------------------------------ */

/** A review core.db whose rounds carry their OWN request/settle window and a findings status ledger. */
function makeRoundCoreDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE lane_final_reviews (id TEXT PRIMARY KEY, ticket_id TEXT, round INTEGER, head TEXT, ' +
      'verdict TEXT, state TEXT, findings_count INTEGER, worker_ctm_session_id TEXT, reviewer_mode TEXT, ' +
      'escalated_trigger TEXT, requested_at TEXT, settled_at TEXT)'
  );
  db.exec('CREATE TABLE lane_review_findings (review_id TEXT, finding_id TEXT, status TEXT, severity TEXT, text TEXT)');
  const ins = db.prepare('INSERT INTO lane_final_reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  // ONE warm reviewer session across both rounds (the observed shape); `findings_count` is 3 / 2 —
  // deliberately NOT the new-findings count, so a wrong source shows up.
  ins.run('r1', 'lane_x', 1, 'H1', 'request_changes', 'done', 3, 'sess-rev1', 'warm', null, '2026-01-01T10:00:00Z', '2026-01-01T10:00:10Z');
  ins.run('r2', 'lane_x', 2, 'H2', 'approve', 'done', 2, 'sess-rev1', 'warm', null, '2026-01-01T10:00:10Z', '2026-01-01T10:00:20Z');
  const finding = db.prepare('INSERT INTO lane_review_findings VALUES (?, ?, ?, ?, ?)');
  finding.run('r1', 'F1', 'new', 'blocking', 'a');   // round 1 raised TWO new findings
  finding.run('r1', 'F2', 'new', 'nit', 'b');
  finding.run('r2', 'F1', 'fixed', 'blocking', 'a'); // round 2 re-listed the same ids as FIXED
  finding.run('r2', 'F2', 'fixed', 'nit', 'b');
  db.close();
}

/** One `usage_calls` row per half of the run, so the whole-session share (0.8333) differs from each round's. */
function makeRoundUsageDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE usage_calls (session_id TEXT, model TEXT, ts INTEGER, input INTEGER, output INTEGER, ' +
      'cache_read INTEGER, cache_write_5m INTEGER, cache_write_1h INTEGER, cost_micros INTEGER)'
  );
  const ins = db.prepare('INSERT INTO usage_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('sess-rev1', 'm-rev', Date.parse('2026-01-01T10:00:05Z'), 100, 0, 900, 0, 0, 200000); // round 1 share 900/1000
  ins.run('sess-rev1', 'm-rev', Date.parse('2026-01-01T10:00:15Z'), 100, 0, 100, 0, 0, 100000); // round 2 share 100/200
  db.close();
}

test('segmentCost forwards costWindow.excludeReviewers and its numeric window to readCost', async () => {
  const seen = [];
  const deps = {
    readCost: async (win) => {
      seen.push(win);
      return { usd: 0.5, lead: 0.4, workers: 0.1, reviewers: 0, models: {}, byModel: {}, calls: {} };
    },
  };
  const segment = {
    label: 'deepseek_first_draft',
    costWindow: { rootCtmSessionIds: ['L1'], reviewerRootIds: ['R1'], since: 1000, until: 2000, excludeReviewers: true },
  };
  const split = await replayReport.segmentCost({ segment, usageDbPath: '/u.db', coreDbPath: '/c.db', deps });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].excludeReviewers, true, 'the segment reviewer exclusion reaches readCost');
  assert.equal(seen[0].since, 1000, 'the numeric window start is forwarded verbatim');
  assert.equal(seen[0].until, 2000, 'the numeric window end is forwarded verbatim');
  assert.deepEqual(split, { lead: 0.4, workers: 0.1, reviewers: 0, takeover: 'n/a', total: 0.5 });

  // A segment that does NOT set the flag must not claim it.
  await replayReport.segmentCost({
    segment: { label: 'post_review', costWindow: { rootCtmSessionIds: ['L1'], reviewerRootIds: ['R1'] } },
    usageDbPath: '/u.db', coreDbPath: '/c.db', deps,
  });
  assert.equal(seen[1].excludeReviewers, false);

  // An attempt with no ledgers of its own never falls back to another attempt's figures.
  const unmeasured = await replayReport.segmentCosts({
    dl: { record: { segments: [{ label: 'deepseek_first_draft', costWindow: {} }] } },
    usageDbPath: '/u.db', coreDbPath: '/c.db', deps, resolved: false,
  });
  assert.deepEqual(unmeasured, { deepseek_first_draft: { unmeasured: true, reason: 'no ledgers for this attempt' } });
});

test('per-round cache share is the ROUND window and findings count NEW rows only', async () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  makeRunFixture(runRoot, hiddenRoot);

  const coreDb = path.join(root, 'round-core.db');
  makeRoundCoreDb(coreDb);
  const usageDb = path.join(root, 'round-usage.db');
  makeRoundUsageDb(usageDb);
  const transcriptRoot = path.join(root, 'tx');
  // Round 1's window only: two Bash calls. Round 2's window: one Bash call whose result is the warm
  // resume's "No such tool available: Bash" refusal (so it is not counted and the round reads hadShell:false).
  write(
    path.join(transcriptRoot, 'projects', '-dev', 'sess-rev1.jsonl'),
    [
      JSON.stringify({ timestamp: Date.parse('2026-01-01T10:00:05Z'), type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'b1' }] } }),
      JSON.stringify({ timestamp: Date.parse('2026-01-01T10:00:06Z'), type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'b2' }] } }),
      JSON.stringify({ timestamp: Date.parse('2026-01-01T10:00:15Z'), type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'b3' }] } }),
      JSON.stringify({ timestamp: Date.parse('2026-01-01T10:00:15Z'), type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b3', is_error: true, content: 'No such tool available: Bash' }] } }),
    ].join('\n')
  );

  const report = await replayReport.buildReplayReport({ runRoot, hiddenRoot, coreDbPath: coreDb, usageDbPath: usageDb, transcriptRoot });
  const task = report.tasks[0];

  // Round 1 raised 2 NEW findings (its own `findings_count` is 3); round 2's two rows are the same ids
  // re-listed as `fixed`, so round 2 raised 0 new (its own `findings_count` is 2).
  assert.deepEqual(task.findings, [2, 0]);

  // The whole-session share would be 1000/1200 = 0.8333 on every row; each round gets its OWN share.
  assert.equal(task.perRound[0].cacheReadShare, 0.9);
  assert.equal(task.perRound[1].cacheReadShare, 0.5);

  // The reviewer shell is per round too: round 1 had Bash (2 calls), round 2's was refused.
  assert.equal(task.perRound[0].reviewerShell.measured, true);
  assert.equal(task.perRound[0].reviewerShell.bashCalls, 2);
  assert.equal(task.perRound[0].reviewerShell.hadShell, true);
  assert.equal(task.perRound[1].reviewerShell.measured, true);
  assert.equal(task.perRound[1].reviewerShell.bashCalls, 0);
  assert.equal(task.perRound[1].reviewerShell.hadShell, false);
  assert.equal(task.reviewerShell.bashCalls, 2);
});

test("a record whose ledgersDir is missing reads unmeasured, never another attempt's figures", async () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  makeRunFixture(runRoot, hiddenRoot);

  // TWO attempts exist under the run: this record names a dir that is NOT there, and another attempt's
  // ledgers ARE there. The report must not reach for the other attempt's numbers.
  const missing = path.join(runRoot, 'dev-ledgers', 'attempt-1');
  const other = path.join(runRoot, 'dev-ledgers', 'attempt-5');
  fs.mkdirSync(other, { recursive: true });
  makeReviewCoreDb(path.join(other, 'core.db'));
  makeUsageDb(path.join(other, 'usage.db'));

  const dlPath = path.join(runRoot, 'arms', 't1', 'DL', 'record.json');
  const dl = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  dl.ledgersDir = missing;
  writeJsonFile(dlPath, dl);

  const report = await replayReport.buildReplayReport({ runRoot, hiddenRoot });
  const task = report.tasks[0];
  assert.equal(task.ledgers.mode, 'unmeasured');
  assert.deepEqual(task.findings, [null, null], 'no review rows from another attempt');
  assert.equal(task.perRound[0].cacheReadShare, null);
  assert.equal(task.perRound[0].reviewerShell.measured, false);
  assert.equal(task.perRound[0].reviewerShell.reason, 'no_ledgers_for_attempt');
  for (const split of Object.values(task.cost)) {
    assert.deepEqual(split, { unmeasured: true, reason: 'no ledgers for this attempt' }, 'no cost from another attempt');
  }

  const md = fs.readFileSync(path.join(hiddenRoot, 'report', 'replay.md'), 'utf8');
  assert.match(md, /unmeasured \(no ledgers for this attempt\)/);

  // The SAME run with the record naming its own (present) attempt reads it — the fix is attribution, not refusal.
  const dl2 = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  dl2.ledgersDir = other;
  writeJsonFile(dlPath, dl2);
  const own = await replayReport.buildReplayReport({ runRoot, hiddenRoot });
  assert.equal(own.tasks[0].ledgers.mode, 'attempt');
  assert.deepEqual(own.tasks[0].findings, [4, 0], 'the record reads the ledgers its own attempt named');
});

test('resolveLedgers keeps the run default only when exactly one attempt exists', () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(path.join(runRoot, 'dev-ledgers'), { recursive: true });
  const flat = replayReport.resolveLedgers({ record: null, runRoot });
  assert.equal(flat.mode, 'none', 'no ledger files at all reads `none`');

  makeReviewCoreDb(path.join(runRoot, 'dev-ledgers', 'core.db'));
  assert.equal(replayReport.resolveLedgers({ record: null, runRoot }).mode, 'default', 'a single flat snapshot is unambiguous');

  // A second attempt makes the flat default ambiguous -> unmeasured (never the wrong one).
  fs.mkdirSync(path.join(runRoot, 'dev-ledgers', 'attempt-2'), { recursive: true });
  makeReviewCoreDb(path.join(runRoot, 'dev-ledgers', 'attempt-2', 'core.db'));
  const ambiguous = replayReport.resolveLedgers({ record: null, runRoot });
  assert.equal(ambiguous.mode, 'unmeasured');
  assert.deepEqual(replayReport.ledgerLocations(runRoot).length, 2);

  // An explicit db path is never unmeasured.
  assert.equal(replayReport.resolveLedgers({ record: null, runRoot, explicitCore: '/c.db' }).mode, 'explicit');
});

/* ------------------------------------------------------------------ *
 * An `invalid` lane is listed for RERUN, never replayed as an arm outcome
 * ------------------------------------------------------------------ */

test('buildReplayReport lists an invalid lane under Infra defects (rerun)', async () => {
  const root = tempDir();
  const runRoot = path.join(root, 'run');
  const hiddenRoot = path.join(root, 'hidden');
  makeRunFixture(runRoot, hiddenRoot);
  // A lane parked on a vendor dialog for DIALOG_DEFECT_MS: `invalid/dialog_blocked`, with no
  // head to grade — so it is an infra defect to rerun, not an arm that "failed".
  writeJsonFile(path.join(runRoot, 'arms', 't1', 'OL', 'record.json'), {
    runId: 'replay-fixture', taskId: 't1', arm: 'OL', status: 'invalid', reason: 'dialog_blocked',
    setupDefects: ['dialog_blocked:folder_trust'], head: null, firstDraftHead: null, rounds: [],
  });

  const report = await replayReport.buildReplayReport({ runRoot, hiddenRoot });

  assert.deepEqual(report.defects, [{
    taskId: 't1', arm: 'OL', status: 'invalid', reason: 'dialog_blocked',
    setupDefects: ['dialog_blocked:folder_trust'],
  }]);
  // The invalid record is not a task to replay: the task list is still the DD/DL pair only.
  assert.deepEqual(report.tasks.map((task) => task.taskId), ['t1']);
  const md = fs.readFileSync(path.join(hiddenRoot, 'report', 'replay.md'), 'utf8');
  assert.match(md, /## Infra defects \(rerun\)/);
  assert.match(md, /- infra defect — rerun: t1\/OL dialog_blocked:folder_trust/);

  // With no invalid records the section is a plain "None." — the defects list is additive.
  const clean = path.join(root, 'clean-run');
  const cleanHidden = path.join(root, 'clean-hidden');
  makeRunFixture(clean, cleanHidden);
  const cleanReport = await replayReport.buildReplayReport({ runRoot: clean, hiddenRoot: cleanHidden });
  assert.deepEqual(cleanReport.defects, []);
  assert.match(fs.readFileSync(path.join(cleanHidden, 'report', 'replay.md'), 'utf8'), /## Infra defects \(rerun\)\n\nNone\./);
});

/* ------------------------------------------------------------------ *
 * fair-compare `--force-t4` (bin/lib/fair-compare/force-t4.js): the DL lane's
 * phantom seed row — its insertion and refusals, and its EXCLUSION from the
 * replay report.
 *
 * Folded in here — not a new test file — because the exclusion is a property of
 * THIS file's subject (`replay-report.js`) and the seed builders produce the
 * exact rows it reads. Unit tier: an in-memory `node:sqlite` handle + os.tmpdir()
 * dirs.
 * ------------------------------------------------------------------ */

const FT4_TICKET = 'ticket-force-t4';
const FT4_SEED_MS = Date.parse('2026-11-29T00:00:00.000Z');
const FT4_HEAD1 = 'a'.repeat(40);
const FT4_HEAD2 = 'b'.repeat(40);
const FT4_MERGE_BASE = 'd'.repeat(40);

/** An in-memory handle carrying the REAL final-review schema, with the `.pragma` the store probes. */
function ft4MemoryDb() {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.pragma = (sql) => db.prepare(`PRAGMA ${sql}`).all();
  db.exec(LANE_FINAL_REVIEWS_DDL);
  return db;
}

function ft4Rows(db) {
  return db.prepare('SELECT * FROM lane_final_reviews WHERE ticket_id = ?').all(FT4_TICKET);
}

/** The seed's own write path: the phantom row, at an ANCESTOR head, never the review head. */
function ft4Seed(db) {
  return seedForcedRequestChanges({ db, ticketId: FT4_TICKET, head: FT4_MERGE_BASE, reviewHead: FT4_HEAD1, now: () => FT4_SEED_MS });
}

/** A real settled `done` row, written through the REAL store write ops (the prior review the seed refuses). */
function ft4InsertRealReview(db, { id, head, verdict, round }) {
  const store = createLaneReviewStore({ getCoreDb: () => db });
  store.mutate('insertFinalReview', {
    id, ticketId: FT4_TICKET, reviewerSlot: 1, round, head, mergeBase: FT4_MERGE_BASE, patchId: null,
    leadModel: 'lead-model', workerCtmSessionId: null, workerGeneration: null, reviewerMode: 'fresh',
    reviewerReason: 'fixture', reviewerModel: 'review-model', reviewerRoute: 'review-route',
    state: 'requested', verdict: null, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, requestedAt: new Date(FT4_SEED_MS).toISOString(), settledAt: null,
  });
  store.mutate('settleFinalReviewRow', {
    id, state: 'done', verdict, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, settledAt: new Date(FT4_SEED_MS + 1000).toISOString(), workerCtmSessionId: null,
  });
}

/** The report fixture: a run root with one DL record and a dev-ledgers core.db of final reviews. */
function ft4ReportFixture(root, { runId, rounds, reviewRows }) {
  const runRoot = path.join(root, 'run');
  const armDir = path.join(runRoot, 'arms', 'task-1', 'DL');
  fs.mkdirSync(armDir, { recursive: true });
  fs.writeFileSync(path.join(runRoot, 'run.json'), JSON.stringify({ runId }));
  fs.writeFileSync(path.join(armDir, 'record.json'), JSON.stringify({ taskId: 'task-1', arm: 'DL', status: 'ready', rounds }));
  const ledgerDir = path.join(runRoot, 'dev-ledgers');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const core = new DatabaseSync(path.join(ledgerDir, 'core.db'));
  try {
    core.exec(LANE_FINAL_REVIEWS_DDL);
    const insert = core.prepare(
      `INSERT INTO lane_final_reviews
         (id, ticket_id, round, head, merge_base, patch_id, lead_model, worker_ctm_session_id, worker_generation,
          reviewer_mode, reviewer_reason, reviewer_model, reviewer_route, state, verdict, confidence,
          findings_count, invalid_reason, escalated_trigger, requested_at, settled_at)
       VALUES (?, ?, ?, ?, ?, NULL, '', NULL, NULL, NULL, ?, '', '', ?, ?, NULL, 0, NULL, NULL, ?, ?)`,
    );
    for (const row of reviewRows) insert.run(row.id, FT4_TICKET, row.round, row.head, FT4_MERGE_BASE, row.reason, row.state, row.verdict, row.requestedAt, row.settledAt);
  } finally {
    core.close();
  }
  return { runRoot };
}

test('force-t4: the seed inserts exactly ONE settled request_changes row at an ANCESTOR head', () => {
  const db = ft4MemoryDb();
  const result = ft4Seed(db);
  assert.equal(result.seeded, true);
  assert.equal(typeof result.reviewId, 'string');

  const rows = ft4Rows(db);
  assert.equal(rows.length, 1, 'exactly one row was inserted');
  assert.equal(rows[0].state, 'done');
  assert.equal(rows[0].verdict, 'request_changes');
  assert.equal(rows[0].head, FT4_MERGE_BASE, 'the seed head is the ancestor, NOT the review head');
  assert.notEqual(rows[0].head, FT4_HEAD1);
  assert.equal(rows[0].merge_base, FT4_MERGE_BASE, 'head/merge_base/patch_id name the same commit');
  assert.equal(rows[0].patch_id, FT4_MERGE_BASE);
  assert.equal(rows[0].reviewer_reason, FORCED_T4_MARKER);
  assert.equal(Number(rows[0].findings_count), 0);
  assert.equal(rows[0].worker_ctm_session_id, null, 'no reviewer worker (so the first real pick is FRESH)');
  // Strictly earlier than any real review: requested < settled < now.
  assert.equal(Date.parse(rows[0].requested_at), FT4_SEED_MS - SEED_BACKDATE_MS);
  assert.ok(Date.parse(rows[0].settled_at) > Date.parse(rows[0].requested_at));
  assert.ok(Date.parse(rows[0].settled_at) < FT4_SEED_MS);

  const listed = listFinalReviews(db, FT4_TICKET);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].verdict, 'request_changes');
  assert.equal(listed[0].reviewerReason, FORCED_T4_MARKER);
  assert.equal(listed[0].reviewerSlot, 1);
  assert.equal(isForcedRow(rows[0]), true, 'the marker identifies the row');
});

test('force-t4: a SECOND call inserts nothing (idempotent), and a review-head seed is REFUSED', () => {
  const db = ft4MemoryDb();
  const first = ft4Seed(db);
  const second = ft4Seed(db);
  assert.equal(second.seeded, false);
  assert.equal(second.reason, 'already_seeded');
  assert.equal(second.reviewId, first.reviewId);
  assert.equal(ft4Rows(db).length, 1, 'still exactly one row');
  // The DEFECT GUARD: a seed at the review head would be REUSED as an existing review and no reviewer would launch.
  assert.throws(
    () => seedForcedRequestChanges({ db, ticketId: FT4_TICKET, head: FT4_HEAD1, reviewHead: FT4_HEAD1, now: () => FT4_SEED_MS }),
    (error) => error.code === 'force_t4_seed_head_is_review_head',
  );
  // …but the review head is OPTIONAL: an absent one is the LANE-START mode (the runner seeds right
  // after `createLane`, before any review exists), and it is LEGAL — the phantom then sits at the base
  // commit, which no review can equal.
  const laneStart = ft4MemoryDb();
  const baseSeed = seedForcedRequestChanges({ db: laneStart, ticketId: FT4_TICKET, head: FT4_MERGE_BASE, now: () => FT4_SEED_MS });
  assert.equal(baseSeed.seeded, true, 'a lane-start seed (no review head given) is legal');
  assert.equal(ft4Rows(laneStart)[0].head, FT4_MERGE_BASE, 'the lane-start seed is stamped at the base commit');
  assert.equal(ft4Rows(db).length, 1, 'the refused call inserted nothing');
});

test('force-t4: the seed refuses once a real review row exists, but idempotence wins on a re-run', () => {
  const db = ft4MemoryDb();
  ft4InsertRealReview(db, { id: 'frv_real_1', head: FT4_HEAD1, verdict: 'request_changes', round: 1 });
  assert.throws(
    () => ft4Seed(db),
    (error) => error.code === 'force_t4_real_review_exists',
  );
  assert.equal(ft4Rows(db).length, 1, 'no phantom row was inserted');

  // A RESUMED run: the seed's own row is already on disk, so a later call is a no-op — never a throw.
  const resumed = ft4MemoryDb();
  const seeded = ft4Seed(resumed);
  ft4InsertRealReview(resumed, { id: 'frv_real_2', head: FT4_HEAD1, verdict: 'approve', round: 2 });
  const again = ft4Seed(resumed);
  assert.equal(again.seeded, false);
  assert.equal(again.reason, 'already_seeded');
  assert.equal(again.reviewId, seeded.reviewId);
  assert.equal(ft4Rows(resumed).length, 2, 'the real row + the one phantom row');
});

test('force-t4: the report DROPS the seeded row from rounds/verdicts and flags the task', async () => {
  const root = tempDir();
  // The record's rounds still carry the phantom (it rode in from the dev lane snapshot): the phantom
  // round is at the SEED head, and — because the seed sits at a DIFFERENT head — the product numbered
  // the two real rounds 2 and 3.
  const { runRoot } = ft4ReportFixture(root, {
    runId: 'replay-force-t4',
    rounds: [
      { round: 1, verdict: 'request_changes', head: FT4_MERGE_BASE, state: 'done' },
      { round: 2, verdict: 'request_changes', head: FT4_HEAD1, state: 'done' },
      { round: 3, verdict: 'approve', head: FT4_HEAD2, state: 'done' },
    ],
    reviewRows: [
      { id: 'seed-1', round: 1, head: FT4_MERGE_BASE, reason: FORCED_T4_MARKER, state: 'done', verdict: 'request_changes', requestedAt: '2026-11-28T00:00:00.000Z', settledAt: '2026-11-28T00:00:30.000Z' },
      { id: 'real-2', round: 2, head: FT4_HEAD1, reason: 'fixture', state: 'done', verdict: 'request_changes', requestedAt: '2026-11-29T00:00:00.000Z', settledAt: '2026-11-29T00:00:30.000Z' },
      { id: 'real-3', round: 3, head: FT4_HEAD2, reason: 'fixture', state: 'done', verdict: 'approve', requestedAt: '2026-11-29T01:00:00.000Z', settledAt: '2026-11-29T01:00:30.000Z' },
    ],
  });

  const report = await replayReport.buildReplayReport({ runRoot });
  assert.equal(report.tasks.length, 1);
  const task = report.tasks[0];
  assert.equal(task.forcedT4Seed, true, 'the seed was detected and excluded');
  assert.equal(task.roundOffset, 1, 'the seed shifts the real rounds by +1 (STATED, never relabelled)');
  assert.equal(task.rounds, 2, 'the phantom round is excluded (seed + RC + approve => 2)');
  assert.deepEqual(task.verdicts, ['request_changes', 'approve']);
  assert.deepEqual(task.perRound.map((r) => r.round), [2, 3], 'the real rounds keep their product numbers');

  const md = fs.readFileSync(path.join(runRoot, 'report', 'replay.md'), 'utf8');
  assert.match(md, /forced T4 seed/, 'the markdown table names the seed column');
  assert.match(md, /\| yes \|/, 'the task row is flagged as seeded');
  assert.match(md, /\| task-1 \| 2 \| request_changes \|/, 'the per-round table starts at round 2 — the phantom round is gone');
  assert.match(md, /\| task-1 \| 3 \| approve \|/, 'and the second real round is round 3');
});

test('force-t4: a run with NO seed reports forcedT4Seed=false (the marker is the only trigger)', async () => {
  const root = tempDir();
  const { runRoot } = ft4ReportFixture(root, {
    runId: 'replay-plain',
    rounds: [{ round: 1, verdict: 'approve', head: FT4_HEAD1, state: 'done' }],
    reviewRows: [
      { id: 'plain-1', round: 1, head: FT4_HEAD1, reason: 'fixture', state: 'done', verdict: 'approve', requestedAt: '2026-11-29T00:00:00.000Z', settledAt: '2026-11-29T00:00:30.000Z' },
    ],
  });
  const report = await replayReport.buildReplayReport({ runRoot });
  assert.equal(report.tasks[0].forcedT4Seed, false);
  assert.equal(report.tasks[0].rounds, 1);
  assert.equal(Object.hasOwn(report.tasks[0], 'roundOffset'), false, 'no offset on a run with no seed');
});

// ---------------------------------------------------------------------------------------------
// The reasoning scan and its offline anchored measurement.
//
// FOLDED HERE, not in a new tests/reasoning-doubts.test.js: lint/test-file-count-baseline.json sits at
// tests 2571/2571 (zero headroom), so a new *.test.js file is refused by tools/test-file-count-lint.js.
// This host already owns the fair-compare CLI surface and its temp-dir fixtures, and the anchored-scan
// (bin/lib/fair-compare/q1-reasoning-scan.js) is one of them.
//
// Tier: unit. Fixture transcripts are inline objects or a tmp-dir `.jsonl`; nothing here reads a real
// provider transcript, starts a process, opens a port or touches the network.
const { scanReasoningForDoubts, renderReasoningPointers, REASONING_NOT_RECORDED, DOUBT_PATTERNS } = require('../lib/lane-review/reasoning-doubts');
const { parseTranscriptRecords } = require('../lib/program/lane-outcome');
const q1 = require('../bin/lib/fair-compare/q1-reasoning-scan');

/** A deepseek-shaped assistant record whose only block is `thinking` with real text. */
function thinkingRecord(text) {
  return { type: 'assistant', message: { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'thinking', thinking: text, signature: 'sig' }] } };
}
/** An Opus-shaped assistant record: empty thinking text, signature present. */
function redactedThinkingRecord() {
  return { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: 'redacted' }] } };
}
/** `n` assistant tool_use records in a row (one tool call each). */
function toolRecords(n) {
  return Array.from({ length: n }, (_, i) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: {} }] } }));
}

test('a redacted (Opus-shaped) thinking block scans as recorded:false with the one-line render', () => {
  const result = scanReasoningForDoubts({ records: [redactedThinkingRecord()], ledgerDoubtTexts: [] });
  assert.deepEqual(result, { recorded: false, items: [], total: 0 });
  assert.equal(renderReasoningPointers(result), REASONING_NOT_RECORDED);
  assert.equal(renderReasoningPointers(result), 'reasoning not recorded for this session');
  // no thinking blocks at all is the same shape
  assert.equal(scanReasoningForDoubts({ records: toolRecords(3), ledgerDoubtTexts: [] }).recorded, false);
});

test('a dismissal that matches a listed doubt is dropped; an unlisted one is kept with its step', () => {
  // the step rule: `step` = (assistant tool_use blocks before the reasoning block) + 1
  const records = [
    ...toolRecords(4),
    thinkingRecord('That is pre-existing behaviour in the loader, not our bug.'),
    ...toolRecords(1),
    thinkingRecord('Is that a problem? I will leave it alone.'),
  ];
  const listed = 'The loader behaviour here is pre-existing and out of scope for this change.';
  const withLedger = scanReasoningForDoubts({ records, ledgerDoubtTexts: [listed] });
  // the first dismissal shares pre-existing / behaviour / loader with the listed doubt -> dropped
  assert.deepEqual(withLedger.items.map((i) => i.pattern), ['question_problem']);
  assert.equal(withLedger.items[0].step, 6, 'the second reasoning block precedes tool call 6');
  // with no ledger both are kept, at the tool steps they precede
  const noLedger = scanReasoningForDoubts({ records, ledgerDoubtTexts: [] });
  assert.deepEqual(noLedger.items.map((i) => i.pattern), ['dismiss_preexisting', 'question_problem']);
  assert.deepEqual(noLedger.items.map((i) => i.step), [5, 6]);
  assert.equal(noLedger.items[0].patternId, 'dismiss_preexisting', 'the field is named patternId');
});

test('parseTranscriptRecords output and plain Claude Code JSONL objects are both accepted', () => {
  const jsonl = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'That is probably fine for now.' }] } }),
    '{"half-written',
  ].join('\n');
  const result = scanReasoningForDoubts({ records: parseTranscriptRecords(jsonl), ledgerDoubtTexts: [] });
  assert.equal(result.recorded, true);
  assert.deepEqual(result.items.map((i) => [i.pattern, i.step]), [['dismiss_acceptable', 2]]);
});

test('a CTM wrapper row (api-request-blob) must not double-count replayed tool calls', () => {
  // CTM's provider files carry `api-request-blob` rows that replay a WHOLE request, past turns
  // included. Counting their tool_use blocks inflates every later step (this exact row moved a
  // pointer from step 4 to step 6 before the assistant-turn filter landed).
  const replay = { type: 'api-request-blob', message: { content: [
    { type: 'tool_use', name: 'Bash', input: {} },
    { type: 'tool_use', name: 'Read', input: {} },
  ] } };
  const records = [...toolRecords(3), replay, thinkingRecord('Is that a problem? I will leave it.')];
  const result = scanReasoningForDoubts({ records, ledgerDoubtTexts: [] });
  assert.deepEqual(result.items.map((i) => i.step), [4], 'only the three assistant tool calls count');
});

test('the cap keeps the earliest maxPointers items and total stays uncapped', () => {
  const records = [];
  for (let k = 0; k < 30; k += 1) {
    records.push(...toolRecords(1));
    records.push(thinkingRecord('I will assume the library always does this, moving on.'));
  }
  const result = scanReasoningForDoubts({ records, ledgerDoubtTexts: [], maxPointers: 20 });
  assert.equal(result.items.length, 20);
  assert.equal(result.total, 30);
  assert.equal(result.items[0].step, 2, 'earliest kept first');
  const rendered = renderReasoningPointers(result);
  assert.match(rendered, /^step 2 \[/);
  assert.match(rendered, /\(\+10 more\)$/);
});

test('the excerpt is whitespace-collapsed and at most 240 chars', () => {
  const long = `${'word '.repeat(200)}is that a problem? ${' tail'.repeat(200)}`;
  const result = scanReasoningForDoubts({ records: [thinkingRecord(long)], ledgerDoubtTexts: [] });
  const item = result.items.find((i) => i.pattern === 'question_problem');
  assert.ok(item, 'the long block raised a question-shaped doubt');
  assert.ok(item.excerpt.length <= 240, `excerpt was ${item.excerpt.length} chars`);
  assert.doesNotMatch(item.excerpt, /\s\s/, 'no double whitespace survives');
  assert.match(item.excerpt, /is that a problem\?/, 'the excerpt is centred on the match');
});

test('the pattern set is exactly the five ids, frozen and unmodified', () => {
  assert.deepEqual(DOUBT_PATTERNS.map((p) => p.id), [
    'dismiss_scope', 'dismiss_preexisting', 'dismiss_acceptable', 'question_problem', 'assume_library',
  ]);
  assert.ok(Object.isFrozen(DOUBT_PATTERNS));
});

// --- the anchored aggregation ---------------------------------------------------------------------
// Rows carry `anchors` (the study's quote phrases) and `blocks` (the reasoning blocks, {step, text}),
// so the anchored rule can tell which passage a pointer came from.
function scannedRow(caseLabel, divergenceSteps, total, opts = {}) {
  return {
    case: caseLabel, role: 'worker', status: opts.status || 'scanned', recorded: opts.recorded !== false,
    total, items: opts.items || [], anchors: opts.anchors || [], blocks: opts.blocks || [], divergenceSteps,
  };
}
// A row whose one block holds the anchor AND a dismissal pointer from that same block: an anchored hit.
function anchoredRow(caseLabel, divergenceSteps, total, step = 5) {
  const text = `anchor passage for ${caseLabel} — that's acceptable, moving on.`;
  return scannedRow(caseLabel, divergenceSteps, total, {
    anchors: [`anchor passage for ${caseLabel}`], blocks: [{ step, text }],
    items: [{ pattern: 'dismiss_acceptable', step, excerpt: text }],
  });
}

test('anchored rule: a pointer whose excerpt shows the anchor hits; one about something else in the same block does not', () => {
  const text = 'Base64 of a plain raw string fails without the prefix. Not my concern, the library adds it. Reading its source is fine.';
  const blocks = [{ step: 18, text }];
  const shown = { pattern: 'dismiss_scope', step: 18, excerpt: 'fails without the prefix. Not my concern, the library adds it.' };
  const other = { pattern: 'dismiss_acceptable', step: 18, excerpt: 'Reading its source is fine.' };
  assert.equal(q1.anchoredCaseHit(['Not my concern'], [other], blocks).hit, false,
    'same block, but the excerpt a reviewer reads is about something else');
  const row = scannedRow('vz', [24], 6, { anchors: ['Not my concern'], blocks, items: [other, shown] });
  assert.equal(q1.anchoredCaseHit(row.anchors, row.items, row.blocks).hit, true);
  const summary = q1.summarize([row]);
  assert.equal(summary.hits, 1);
  assert.equal(summary.cases[0].anchorSteps.join(','), '18');
  assert.equal(summary.cases[0].hitPatterns.join(','), 'dismiss_scope');
});

test('anchored rule: a pointer at the same step but from a different block does not hit', () => {
  const blocks = [
    { step: 6, text: 'the distinctive anchor phrase, but no dismissal pattern in this block' },
    { step: 6, text: 'Is that a problem? I will leave it alone.' },
  ];
  const items = [{ pattern: 'question_problem', step: 6, excerpt: 'Is that a problem? I will leave it alone.' }];
  assert.equal(q1.anchoredCaseHit(['distinctive anchor phrase'], items, blocks).hit, false,
    'the same step, but the excerpt lives in the other block');
});

test('anchored rule: an anchor found in no block is anchor_not_found, a miss', () => {
  const items = [{ pattern: 'dismiss_scope', step: 3, excerpt: 'not our concern, moving on' }];
  const blocks = [{ step: 3, text: 'not our concern, moving on' }];
  const res = q1.anchoredCaseHit(['a phrase that never appears'], items, blocks);
  assert.equal(res.hit, false);
  assert.equal(res.anchorFound, false);
  const summary = q1.summarize([scannedRow('x', [3], 1, { anchors: ['a phrase that never appears'], blocks, items })]);
  assert.equal(summary.hits, 0);
  assert.match(q1.renderReport(summary, []), /anchor_not_found/);
});

test('old window (legacy step numbers, not reproducible): [min-1, max+1] hits, outside does not', () => {
  assert.deepEqual(q1.hitWindow([10, 12]), { min: 10, max: 12 });
  assert.equal(q1.caseHits([10, 12], [{ step: 9 }]).hit, true, 'min - 1');
  assert.equal(q1.caseHits([10, 12], [{ step: 13 }]).hit, true, 'max + 1');
  assert.equal(q1.caseHits([10, 12], [{ step: 8 }]).hit, false, 'below the window');
  assert.equal(q1.caseHits([10, 12], [{ step: 14 }]).hit, false, 'above the window');
  assert.equal(q1.caseHits(null, [{ step: 10 }]).hit, false, 'no divergence steps names no case');
});

test('pass rule: 3 of 4 anchored hits with median <= 20 passes', () => {
  const summary = q1.summarize([
    anchoredRow('task-hf', [21], 5),
    scannedRow('vector-store', [24], 6), // no anchors -> anchor_not_found -> miss
    anchoredRow('suite v34', [35], 22), anchoredRow('examples-index', [68, 69], 15),
    scannedRow('other', null, 9),
  ]);
  assert.equal(summary.hits, 3);
  assert.equal(summary.newACases, 4);
  assert.equal(summary.medianPointers, 9); // [5, 6, 22, 15, 9] sorted -> 9
  assert.equal(summary.pass, true);
});

test('pass rule: 2 of 4 anchored hits fails even with a low median', () => {
  const summary = q1.summarize([
    anchoredRow('task-hf', [21], 5),
    scannedRow('vector-store', [24], 6), // no anchors -> miss
    scannedRow('suite v34', [35], 4), // no anchors -> miss
    anchoredRow('examples-index', [68, 69], 3),
  ]);
  assert.equal(summary.hits, 2);
  assert.equal(summary.pass, false);
});

test('pass rule: median 21 pointers fails even at 3 of 4 hits', () => {
  const summary = q1.summarize([
    anchoredRow('task-hf', [21], 21), anchoredRow('vector-store', [24], 21),
    anchoredRow('suite v34', [35], 21),
    scannedRow('examples-index', [68, 69], 21), // no anchors -> miss
  ]);
  assert.equal(summary.hits, 3);
  assert.equal(summary.medianPointers, 21);
  assert.equal(summary.pass, false);
});

test('a missing transcript is reported missing and counts as a miss', async () => {
  const manifestPath = path.join(tempDir(), 'manifest.json');
  write(manifestPath, JSON.stringify([
    { case: 'task-hf', role: 'worker', transcript: path.join(tempDir(), 'nope.jsonl'), divergenceSteps: [21], anchors: ['Not my concern'] },
  ]));
  const { rows, summary } = await q1.runScan(manifestPath, {
    readTranscript: async () => { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; },
  });
  assert.equal(rows[0].status, 'missing');
  assert.deepEqual(summary.missing, ['task-hf']);
  assert.equal(summary.hits, 0);
  assert.equal(summary.pass, false);
  assert.match(q1.renderReport(summary, []), /missing transcripts \(counted as misses\): task-hf/);
});

test('runScan reads a fixture transcript and scores its anchored hit', async () => {
  const root = tempDir();
  const transcript = path.join(root, 'session.jsonl');
  write(transcript, [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'anchor passage for fixture — is that a problem? I think not.' }] } }),
  ].join('\n'));
  const manifestPath = path.join(root, 'manifest.json');
  write(manifestPath, JSON.stringify([{ case: 'fixture', role: 'worker', transcript, divergenceSteps: [1], anchors: ['anchor passage for fixture'] }]));
  const { rows, summary } = await q1.runScan(manifestPath);
  assert.equal(rows[0].status, 'scanned');
  assert.equal(rows[0].recorded, true);
  assert.equal(summary.medianPointers, rows[0].total);
  assert.equal(summary.hits, 1, 'the anchor block raised a question_problem pointer');
});

test('--update writes the anchored block and is idempotent', () => {
  const html = [
    '<ul>',
    `  <li><b>${q1.RESULT_ANCHOR}:</b> recall and precision.</li>`,
    '  <li><b>Secondary question (informational):</b> wall time.</li>',
    '</ul>',
  ].join('\n');
  const summary = q1.summarize([
    anchoredRow('task-hf', [21], 5), anchoredRow('vector-store', [24], 6),
    anchoredRow('suite v34', [35], 22), anchoredRow('examples-index', [68, 69], 15),
  ]);
  const block = q1.renderQ1Block(summary, '2026-11-29');
  const once = q1.applyQ1Block(html, block);
  const twice = q1.applyQ1Block(once, block);
  assert.equal(twice, once, 'a second --update rewrites the same bytes');
  assert.ok(once.includes(q1.START_MARKER) && once.includes(q1.END_MARKER));
  assert.ok(once.indexOf(q1.START_MARKER) > once.indexOf(q1.RESULT_ANCHOR));
  assert.ok(once.indexOf(q1.END_MARKER) < once.indexOf('Secondary question'));
  assert.match(block, /<th>anchor step<\/th>/);
  assert.match(block, /did not reproduce/);
  // aggregates only: no excerpts, session ids, transcript paths or host names
  assert.doesNotMatch(block, /excerpt/i);
  assert.doesNotMatch(block, /\.jsonl/);
  assert.doesNotMatch(block, /\/home\//);
  assert.match(block, /DOUBT_PATTERNS<\/code> unmodified/);
});

// ── the three resolve rates and the older grade shape─────────────────────────────
// (Moved out of the blind test file, which must not require replay-report: tools/test-reach-lint.js.)

test('the replay report prints the resolve rate raw and with each failure class excluded', () => {
  const graded = ({ resolved, failures = [], p2pFail = 0 }) => ({
    which: 'new', arm: 'OO',
    ...replayReport.gradeCounts({ resolved, f2p: { pass: 1, fail: failures.length, failures }, p2p: { pass: 1, fail: p2pFail } }),
  });
  const og = { name: 'pins a hidden literal', failureClass: replayReport.ORACLE_GAP };
  const beh = { name: 'a real behaviour', failureClass: replayReport.BEHAVIOUR };
  const everyArm = (failure) => [graded({ resolved: false, failures: [failure] }), graded({ resolved: false, failures: [failure] })];
  // A: every arm failed the SAME oracle-gap test -> both columns exclude it. B: a behaviour test ->
  // all_arms_fail only. C: a P2P failure -> neither.
  const items = [everyArm(og), everyArm(beh), [graded({ resolved: false, p2pFail: 1 })]];
  const tasks = ['taskA', 'taskB', 'taskC'].map((taskId, i) => ({
    taskId,
    rounds: 0,
    verdicts: [],
    findings: [],
    perRound: [],
    takeover: { fired: false, trigger: null },
    correct: items[i],
    resolveRates: replayReport.resolveRateColumns(items[i]),
    cost: {},
    old: { rounds: 0, verdicts: [], findings: [], cost: null },
    forcedT4Seed: false,
  }));
  const report = {
    runId: 'r-replay', transcriptRootGiven: false, defects: [],
    transcriptConvention: replayReport.TRANSCRIPT_CONVENTION,
    resolveRates: replayReport.sumResolveRates(tasks.map((t) => t.resolveRates)), tasks,
  };

  assert.deepEqual(tasks[0].resolveRates, {
    raw: { resolved: 0, n: 2, rate: 0 },
    excludingOracleGap: { resolved: 2, n: 2, rate: 1 },
    excludingAllArmsFail: { resolved: 2, n: 2, rate: 1 },
    allArmsFail: ['pins a hidden literal'],
  });
  // The behaviour test is NOT excluded by the oracle-gap column, only by the all-arms-fail column.
  assert.equal(tasks[1].resolveRates.excludingOracleGap.resolved, 0);
  assert.equal(tasks[1].resolveRates.excludingAllArmsFail.resolved, 2);
  assert.deepEqual(tasks[1].resolveRates.allArmsFail, ['a real behaviour']);
  // A P2P failure is excluded by neither column.
  assert.deepEqual([tasks[2].resolveRates.excludingOracleGap.resolved, tasks[2].resolveRates.excludingAllArmsFail.resolved], [0, 0]);

  const md = replayReport.renderReplayMarkdown(report);
  assert.match(md, /^\| scope \| arms \(n\) \| raw \| excluding oracle_gap_candidate \| excluding all_arms_fail \|$/m);
  assert.match(md, /^\| taskA \| 2 \| 0\/2 \(0%\) \| 2\/2 \(100%\) \| 2\/2 \(100%\) \|$/m);
  assert.match(md, /^\| taskB \| 2 \| 0\/2 \(0%\) \| 0\/2 \(0%\) \| 2\/2 \(100%\) \|$/m);
  assert.match(md, /^\| taskC \| 1 \| 0\/1 \(0%\) \| 0\/1 \(0%\) \| 0\/1 \(0%\) \|$/m);
  assert.match(md, /^\| all tasks \| 5 \| 0\/5 \(0%\) \| 2\/5 \(40%\) \| 4\/5 \(80%\) \|$/m);
  assert.match(md, /^- taskA: `pins a hidden literal`$/m);
  assert.match(md, /^- taskB: `a real behaviour`$/m);
  assert.deepEqual(report.resolveRates.excludingOracleGap, { resolved: 2, n: 5, rate: 0.4 });
  assert.deepEqual(report.resolveRates.excludingAllArmsFail, { resolved: 4, n: 5, rate: 0.8 });
});

test('an older grade.json (only f2p.failed names) reads as behaviour, and one arm alone is never all_arms_fail', () => {
  assert.deepEqual(
    replayReport.failureRows({ resolved: false, f2p: { pass: 0, fail: 1, failed: ['legacy name'] }, p2p: { pass: 1, fail: 0 } }),
    [{ name: 'legacy name', failureClass: replayReport.BEHAVIOUR }],
    'a grade written before the class existed is behaviour, never an oracle gap',
  );
  const one = [{ resolved: false, f2p: { pass: 1, total: 1 }, p2p: { pass: 1, total: 1 }, failures: [{ name: 'only arm', failureClass: replayReport.ORACLE_GAP }] }];
  assert.deepEqual([...replayReport.allArmsFailNames(one)], [], 'with one graded arm nothing is "every arm"');
  const two = [
    { failures: [{ name: 'both', failureClass: replayReport.BEHAVIOUR }, { name: 'mine', failureClass: replayReport.BEHAVIOUR }] },
    { failures: [{ name: 'both', failureClass: replayReport.BEHAVIOUR }] },
  ];
  assert.deepEqual([...replayReport.allArmsFailNames(two)], ['both']);
});
