'use strict';
// The prefix culprit search (`lib/landing/culprit.js`), on REAL scratch repositories.
//
// The scan's whole value is that it re-runs the FAILING COMMANDS (a lint, or one test file) over
// cumulative prefixes of the batch built with the train's own merge code — so the cases here build a
// real git repository, real member branches and a real toy lint / toy test runner, and assert which
// member is named and how many runs it cost. Nothing here runs this repository's own suite or gate.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const culprit = require('../lib/landing/culprit');
const train = require('../lib/landing/train');
// The lint half of the rerun bound is read through the call the scan makes, so the
// expectation is the lint timeout the scan computed, not a literal.
const triage = require('../lib/landing/triage');
// The ONE phase → lint-command mapping (`lint-chain-tree`), which a path-keyed lint identity resolves
// through; the case asserts the scan runs THAT command, so the expectation is the mapping's
// own output rather than a second literal.
const lintChainTree = require('../lib/landing/lint-chain-tree');
// The scratch repositories below are shaped like THIS repo, so every fixture path is composed from the
// layout table (`tools/lib-repo-layout.js`) instead of a directory literal: the same test then builds
// `packages/ctm/…` here and `packages/ctm/…` in the OSS export.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { createWorldRegistry } = require('./helpers/landing-world');

const CTM = projectDirs().ctm;

const { mkTmp, initRepo, runOk, cleanup, killChildren } = createWorldRegistry();

// The scratch repositories below are shaped like THIS repo but carry no `bin/`/`tools/` dir of their own,
// so the product's repo-root resolver (`@memda/shared/repo-root`#binScript/resolveBinDir) would fall back
// to the host's `MEMDA_CORE_DIR` checkout and read a DIFFERENT tree's `tools/test-runner-adapter.js` as
// canonical — `replayVerdict` then answers `unproven` for every base-replay file, and the scan returns
// `unproven` instead of `found`. `helpers/landing-world.js` drops the same variable for the git children
// a scratch world spawns, but the product reads it IN-PROCESS here, so this suite drops it for its run
// (in `before()`, never at module scope). The runner spawns one process per test file.
before(() => { delete process.env.MEMDA_CORE_DIR; });

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- scratch repositories --------------------------------------------------------------------------

// `  - <file>: N exceeds ceiling M` is the violation-row shape every lint in this repo prints, so
// `failure-identity.violationLines` reads it and the subset comparison works on it unchanged.
const TOY_CEILING_LINT = `'use strict';
const fs = require('fs');
const counter = Number(fs.readFileSync('counter.txt', 'utf8').trim());
const ceiling = Number(fs.readFileSync('ceiling.txt', 'utf8').trim());
if (counter > ceiling) {
  process.stdout.write('  - counter.txt: ' + counter + ' exceeds ceiling ' + ceiling + '\\n');
  process.exit(1);
}
process.exit(0);
`;

// The test half: the ONE launcher path `train.rerunOnBase` routes a CTM file to is
// `cd <tree>/<ctm-dir> && node bin/run-test-suite.js <file>`, and the FAILED block it prints
// is the shape `train.failedFilesFromLog` parses.
const TOY_TEST_RUNNER = `'use strict';
const fs = require('fs');
if (fs.existsSync('bad.txt')) {
  process.stdout.write('\\n[test-suite] FAILED (1 file(s)):\\n  - tests/toy.test.js: boom\\n');
  process.exit(1);
}
process.exit(0);
`;

// The launcher half of "a file a MEMBER added": the suite FAILS exactly while `tests/added.test.js`
// exists, so the file's own introduction is the culprit and the tree before it is green.
const TOY_ADDED_RUNNER = `'use strict';
const fs = require('fs');
if (fs.existsSync('tests/added.test.js')) {
  process.stdout.write('\\n[test-suite] FAILED (1 file(s)):\\n  - tests/added.test.js: boom\\n');
  process.exit(1);
}
process.exit(0);
`;

function write(repo, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
}

// A repository whose `main` carries the toy lint and a counter/ceiling pair that currently PASSES
// (100 ≤ 150). Members then lower the ceiling (still ≥ 100) or raise the counter — the ratchet pair of
// non-composable checks.
function lintWorld() {
  const repo = mkTmp('landing-culprit-lint-');
  initRepo(repo);
  write(repo, {
    [`${CTM}/toy-ceiling-lint.js`]: TOY_CEILING_LINT,
    [`${CTM}/counter.txt`]: '100\n',
    [`${CTM}/ceiling.txt`]: '150\n',
  });
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { repo, base: runOk(repo, ['rev-parse', 'main']).trim() };
}

// A branch off main that writes `files` and returns `{ id, tip, branch, title }` — the member shape the
// queue hands the runner and the scan.
function member(repo, name, files) {
  runOk(repo, ['checkout', '-q', '-b', name, 'main']);
  write(repo, files);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', `${name}: change`]);
  const tip = runOk(repo, ['rev-parse', name]).trim();
  runOk(repo, ['checkout', '-q', 'main']);
  return { id: name, branch: name, tip, title: `${name}: change` };
}

function lintIdentity(cmd) {
  return {
    kind: 'lint', phase: 'ctm-lint', project: CTM, key: cmd || 'node toy-ceiling-lint.js',
    detail: ['counter.txt: 121 exceeds ceiling 120'],
  };
}

function scanOptions(repo, base, members, identities) {
  return {
    workdir: repo,
    base,
    members,
    identities,
    root: mkTmp('landing-culprit-root-'),
    jobId: 'b-culprit-test',
    config: { cachePaths: [], triage: { lintTimeoutMs: 60000, maxFiles: 8 } },
  };
}

// --- the pure pieces -------------------------------------------------------------------------------

describe('the identity and its rerun command', () => {
  test('a lint identity re-runs as `cd <project> && <cmd>`', () => {
    assert.strictEqual(
      culprit.rerunCommand(lintIdentity()),
      `cd ${CTM} && node toy-ceiling-lint.js`);
  });

  test('a test identity re-runs through the launcher train.rerunOnBase routes it to', () => {
    assert.strictEqual(
      culprit.rerunCommand({ kind: 'test', phase: 'ctm-changed', project: null, key: `${CTM}/tests/toy.test.js`, detail: [] }),
      `cd ${CTM} && node 'bin/run-test-suite.js' 'tests/toy.test.js'`);
  });

  test('the wake text carries the member, the identity and the exact command', () => {
    const text = culprit.wakeText({
      job: { id: 'j-5', branch: 'm5', tip: 'abcdef0123456789' },
      identity: lintIdentity(),
      rerun: culprit.rerunCommand(lintIdentity()),
    });
    assert.match(text, /j-5/);
    assert.match(text, /node toy-ceiling-lint\.js/, 'the identity');
    assert.ok(text.includes(`cd ${CTM} && node toy-ceiling-lint.js`), 'the exact rerun command');
  });
});

// ================================================================================================
// A lint identity is re-run AS ITS LINT, never as a file path
// ================================================================================================

describe('a lint identity is re-run as its lint command, never as a path', () => {
  // `evaluatesOn` speaks `{ phase, cmd }` to `triage.rerunLintsInWorktree`; this seam records what the
  // scan WOULD have run, so a case asserts the command without spending the 172-474 s a real chain costs.
  function captureRerun() {
    const real = triage.rerunLintsInWorktree;
    const calls = [];
    triage.rerunLintsInWorktree = async (cwd, opts) => {
      calls.push({ cwd, opts });
      const run = { status: 0, lines: [], timedOut: false, error: null };
      return { runs: new Map(opts.lints.map((lint) => [lint.phase, run])), aborted: false, seconds: 0, logPath: null };
    };
    return { calls, restore: () => { triage.rerunLintsInWorktree = real; } };
  }

  test('a path key under a chained phase runs the phase’s chain command — the path is never shelled', async () => {
    const repo = mkTmp('landing-culprit-lint-rerun-');
    initRepo(repo);
    write(repo, { [`${CTM}/lint/lint-chain.json`]: '{}\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'fixture: a lint chain to resolve']);
    const tree = runOk(repo, ['rev-parse', 'main']).trim();
    const chain = await lintChainTree.lintChain(repo);
    assert.strictEqual(chain.length, 1, 'the fixture tree carries exactly the ctm chain');

    const pathKey = `${CTM}/tests/egress-fence.test.js`;
    const capture = captureRerun();
    let result;
    try {
      result = await culprit.reproducesAt({
        workdir: repo,
        commit: tree,
        jobId: 'lint-rerun',
        identities: [{ kind: 'lint', phase: 'ctm-lint', project: CTM, key: pathKey, detail: [] }],
        config: { cachePaths: [] },
      });
    } finally {
      capture.restore();
    }
    assert.strictEqual(capture.calls.length, 1, 'exactly one probe');
    assert.strictEqual(capture.calls[0].opts.lints.length, 1);
    assert.strictEqual(capture.calls[0].opts.lints[0].phase, 'ctm-lint');
    assert.strictEqual(capture.calls[0].opts.lints[0].cmd, chain[0].cmd, 'the phase’s real command, from the one mapping');
    assert.notStrictEqual(capture.calls[0].opts.lints[0].cmd, pathKey, 'the path is not a command');
    assert.strictEqual(result.reproduced, false, 'a probe with no verdict reproduces nothing');
  });

  test('the egress-fence identity runs the GATE’s oss-isolation command where the tree carries it', async () => {
    // `tools/test-gate.sh:3559-3561` runs this phase as `node tools/<isolation-ratchet>.js routes --check --ratchet …`,
    // rooted at the tree being judged. The scan resolves the identity to THAT command (never the path),
    // so the probe reaches a verdict instead of `run_unresolved`.
    const repo = mkTmp('landing-culprit-lint-rerun-oss-');
    initRepo(repo);
    write(repo, {
      'tools/export.js': '// fixture: the ratchet’s own tooling — never executed here\n',
      'lint/oss-isolation-baseline.json': '{}\n',
    });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'fixture: the oss-isolation ratchet’s tooling and ledger']);
    const tree = runOk(repo, ['rev-parse', 'main']).trim();
    const identity = { kind: 'lint', phase: 'oss-isolation-lint', project: null, key: 'tests/egress-fence.test.js', detail: [] };
    const cmd = 'node tools/export.js routes --check --ratchet lint/oss-isolation-baseline.json --repo . --rev HEAD';
    assert.deepStrictEqual(await triage.lintRerunPlan(identity, repo), { phase: 'oss-isolation-lint', dir: '.', cmd });

    const capture = captureRerun();
    let result;
    try {
      result = await culprit.reproducesAt({ workdir: repo, commit: tree, jobId: 'lint-rerun', identities: [identity], config: { cachePaths: [] } });
    } finally {
      capture.restore();
    }
    assert.strictEqual(capture.calls.length, 1, 'exactly one probe');
    assert.strictEqual(capture.calls[0].opts.lints.length, 1);
    assert.strictEqual(capture.calls[0].opts.lints[0].phase, 'oss-isolation-lint');
    assert.strictEqual(capture.calls[0].opts.lints[0].cmd, cmd, 'the lint, never the file');
    assert.notStrictEqual(capture.calls[0].opts.lints[0].cmd, identity.key);
    assert.ok(String(capture.calls[0].opts.dir).startsWith(repo), 'the probe replays THIS tree, not another');
    assert.strictEqual(result.reproduced, false, 'the run’s own exit was 0: nothing reproduced');
  });

  test('a tree that CANNOT run the phase is `unproven` — the tree is never probed at all', async () => {
    const repo = mkTmp('landing-culprit-lint-rerun-');
    initRepo(repo);
    write(repo, { 'base.txt': 'x\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'fixture: a tree to probe (nothing carries this phase)']);
    const tree = runOk(repo, ['rev-parse', 'main']).trim();
    const identity = { kind: 'lint', phase: 'oss-isolation-lint', project: null, key: 'tests/egress-fence.test.js', detail: [] };
    const capture = captureRerun();
    let result;
    try {
      result = await culprit.reproducesAt({
        workdir: repo, commit: tree, jobId: 'lint-rerun', identities: [identity], config: { cachePaths: [] },
      });
    } finally {
      capture.restore();
    }
    assert.strictEqual(capture.calls.length, 0, 'no command to run: the probe is never entered');
    assert.strictEqual(result.reproduced, false, 'never a reproduction, never a pass');
    assert.strictEqual(result.reason, 'not_reproduced');
    // The reason names the phase and the two files the gate itself guards this phase on.
    const reason = await triage.lintUnresolvedReason(identity, repo);
    assert.match(reason, /oss-isolation-lint/);
    assert.match(reason, /tools\/export\.js/);
    assert.match(reason, /lint\/oss-isolation-baseline\.json/);
  });
});

// `postMergeWakeText` is DELETED, and the runner no longer writes a post-merge
// wake paragraph anywhere. The pre-merge paragraph (`wakeText`) above is the job's OWN admission
// outcome and stays.
describe('the post-merge wake text is gone', () => {
  test('culprit.js no longer exports postMergeWakeText', () => {
    assert.strictEqual(culprit.postMergeWakeText, undefined);
  });
});

describe('the scan is on in source and off by a flag', () => {
  test('LAND_CULPRIT_SCAN defaults on and `=0` turns the scan off', () => {
    const saved = process.env.LAND_CULPRIT_SCAN;
    try {
      delete process.env.LAND_CULPRIT_SCAN;
      assert.strictEqual(culprit.scanEnabled(), true);
      process.env.LAND_CULPRIT_SCAN = '0';
      assert.strictEqual(culprit.scanEnabled(), false);
    } finally {
      if (saved === undefined) delete process.env.LAND_CULPRIT_SCAN; else process.env.LAND_CULPRIT_SCAN = saved;
    }
  });

  test('LAND_CULPRIT_MAX_RUNS defaults to 8 and never reads as a non-positive budget', () => {
    const saved = process.env.LAND_CULPRIT_MAX_RUNS;
    try {
      delete process.env.LAND_CULPRIT_MAX_RUNS;
      assert.strictEqual(culprit.maxRunsFromEnv(), 8);
      process.env.LAND_CULPRIT_MAX_RUNS = '3';
      assert.strictEqual(culprit.maxRunsFromEnv(), 3);
      process.env.LAND_CULPRIT_MAX_RUNS = '0';
      assert.strictEqual(culprit.maxRunsFromEnv(), 8);
    } finally {
      if (saved === undefined) delete process.env.LAND_CULPRIT_MAX_RUNS; else process.env.LAND_CULPRIT_MAX_RUNS = saved;
    }
  });

  test('a test file no tree carries is `unrunnable`, never a flake', async () => {
    // `train.rerunOnBase` SKIPS a file the tree does not have, so re-running a name nothing carries
    // would answer "reproduced nowhere" — the flake verdict (one re-gate, then INCONCLUSIVE) for a
    // failure that is not nondeterminism at all. The scan must keep its hands off and halve.
    const { repo, base } = lintWorld();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { 'f2.txt': '2\n' }),
    ];
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [{
      kind: 'test', phase: 'ctm-changed', project: null,
      key: `${CTM}/tests/absent.test.js`, detail: [],
    }]));
    assert.strictEqual(result.reason, 'unrunnable', JSON.stringify(result));
    assert.strictEqual(result.culprit, null);
    assert.strictEqual(result.runs, 0);
  });

  test('a file a MEMBER added is evaluable — T_n is what the gate judged', async () => {
    // The other side of the same rule: the file is absent from base and from T_1, and present from T_2
    // — the member that added it is exactly the culprit this scan exists to name.
    const repo = mkTmp('landing-culprit-added-');
    initRepo(repo);
    write(repo, { [`${CTM}/bin/run-test-suite.js`]: TOY_ADDED_RUNNER });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { [`${CTM}/tests/added.test.js`]: '// new\n' }),
      member(repo, 'm3', { 'f3.txt': '3\n' }),
    ];
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [{
      kind: 'test', phase: 'ctm-changed', project: null,
      key: `${CTM}/tests/added.test.js`, detail: [],
    }]));
    assert.strictEqual(result.reason, 'found', JSON.stringify(result));
    assert.strictEqual(result.culprit, 'm2');
    assert.strictEqual(result.index, 1);
  });

  test('a phase identity is `unrunnable` — tools/test-gate.sh has no phase filter', async () => {
    const { repo, base } = lintWorld();
    const result = await culprit.findCulprit(scanOptions(repo, base, [member(repo, 'm1', { 'a.txt': 'a\n' })], [
      { kind: 'phase', phase: 'export-layout', project: null, key: 'export-layout', detail: [] },
    ]));
    assert.strictEqual(result.reason, 'unrunnable');
    assert.strictEqual(result.runs, 0);
  });
});

test('a missing lint dependency cannot turn a prefix into green or a flake', async () => {
  const { repo, base } = lintWorld();
  const members = [
    member(repo, 'missing-lint-1', { 'first.txt': '1\n' }),
    member(repo, 'missing-lint-2', { 'second.txt': '2\n' }),
  ];
  const result = await culprit.findCulprit(scanOptions(repo, base, members, [
    lintIdentity('node missing-base-lint.js'),
  ]));
  assert.strictEqual(result.reason, 'unproven');
  assert.strictEqual(result.culprit, null);
  assert.strictEqual(result.index, null);
  assert.strictEqual(result.runs, 1, 'the first unproven prefix stops attribution');
});

// `train.rerunOnBase` records
// `caseFailures[file]` on EVERY failed rerun that wrote a receipt (train.js:1241-1245), and the old
// `evaluatesOn` folded that into `unproven` — so a test that genuinely reproduced AT the prefix (the
// file IS in `failedOnBase`) read as `unproven` and the scan refused to blame anyone. This meta-test
// was written BEFORE the fix: the verdict below is what the fixed ordering must produce.
// It failed with `reason: 'unproven'` against the code before the fix.
test('a rerun that failed at the prefix and carries case titles is `found`, not `unproven`', async (t) => {
  const { repo } = lintWorld();
  const file = `${CTM}/tests/assertion-witness.test.js`;
  write(repo, { [file]: '// assertion witness fixture\n' });
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'test file on base']);
  const base = runOk(repo, ['rev-parse', 'main']).trim();
  const members = [
    member(repo, 'witness-1', { 'a.txt': 'a\n' }),
    member(repo, 'witness-2', { 'b.txt': 'b\n' }),
    member(repo, 'witness-3', { 'c.txt': 'c\n' }),
  ];
  // The file fails at T_2 only: T_1 is green, so the first reproducing prefix is T_2 and the member it
  // names is witness-2 (index 1). The stub answers by PREFIX (`opts.base` is the built train commit),
  // which is the same object graph the scan drew, not a call-order guess.
  // Compared by TREE, not commit id: the scan builds its own T_2, and a commit id carries its
  // timestamp to the second, so under a loaded gate the two builds straddle a second and the ids
  // differ (both builds failed here with `not_reproduced`; the test passes alone). The tree is the
  // prefix's content and is deterministic.
  const t2 = train.buildBatchTrain(repo, null, members.slice(0, 2), { baseOid: base }).train;
  const t2Tree = runOk(repo, ['rev-parse', `${t2}^{tree}`]).trim();
  t.mock.method(train, 'rerunOnBase', async (cwd, opts) => {
    const reproduced = runOk(repo, ['rev-parse', `${opts.base}^{tree}`]).trim() === t2Tree;
    return {
      failedOnBase: reproduced ? [file] : [],
      unknown: [],
      // train.js:1241-1245 sets this on every failed rerun with a receipt. A case title is EVIDENCE of
      // the failure, never a reason to distrust it — it must not downgrade the verdict.
      caseFailures: reproduced ? { [file]: ['the witness case'] } : {},
      aborted: false,
    };
  });
  const result = await culprit.findCulprit(scanOptions(repo, base, members, [
    { kind: 'test', key: file, phase: 'ctm-unit', detail: [] },
  ]));
  assert.strictEqual(result.reason, 'found', JSON.stringify(result));
  assert.strictEqual(result.culprit, 'witness-2', JSON.stringify(result));
  assert.strictEqual(result.index, 1);
  assert.strictEqual(result.runs, 2, 'T_1 (green) and T_2 (the culprit prefix) — no extra probe');
});

// `unproven` is the two ways the tree judged NOTHING — the
// file never reached a verdict, or the launcher hit its own ceiling / never started (`rerunOnBase`
// reports the second in `inconclusiveOnBase`, train.js:1256-1259/:1287). A reproduction is not one of
// them, and neither is a receipt: the case titles of a failed rerun are EVIDENCE, not doubt.
describe('`unproven` is "no verdict about this file", never a reproduction', () => {
  // A three-member chain whose T_n tree carries the witness file, so the identity is evaluable
  // (`evaluableIn` checks T_n) and the scan reaches its probes.
  function witnessWorld() {
    const { repo } = lintWorld();
    const file = `${CTM}/tests/witness.test.js`;
    write(repo, { [file]: '// witness fixture\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'witness test file on base']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const members = [
      member(repo, 'witness-1', { 'a.txt': 'a\n' }),
      member(repo, 'witness-2', { 'b.txt': 'b\n' }),
      member(repo, 'witness-3', { 'c.txt': 'c\n' }),
    ];
    return { repo, base, members, file };
  }

  const identityFor = (file) => ({ kind: 'test', key: file, phase: 'ctm-unit', detail: [] });

  test('a file the rerun never judged (`unknown`) is `unproven`, never a member', async (t) => {
    const { repo, base, members, file } = witnessWorld();
    t.mock.method(train, 'rerunOnBase', async () => ({
      failedOnBase: [], unknown: [file], caseFailures: {}, aborted: false,
    }));
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [identityFor(file)]));
    assert.strictEqual(result.reason, 'unproven', JSON.stringify(result));
    assert.strictEqual(result.culprit, null);
    assert.strictEqual(result.runs, 1, 'the first unproven prefix stops attribution');
  });

  test('a file the launcher killed at its own ceiling (`inconclusiveOnBase`) is `unproven` too', async (t) => {
    const { repo, base, members, file } = witnessWorld();
    // A timed-out launcher judged nothing about the files it was given, so `rerunOnBase` reports the
    // file under `inconclusiveOnBase` and NOT under `failedOnBase` — the scan must not read that as
    // green (a "not reproduced" verdict would excuse a real failure as nondeterminism).
    t.mock.method(train, 'rerunOnBase', async () => ({
      failedOnBase: [], unknown: [], caseFailures: {}, aborted: false,
      inconclusiveOnBase: [{ file, why: 'timed_out' }],
    }));
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [identityFor(file)]));
    assert.strictEqual(result.reason, 'unproven', JSON.stringify(result));
    assert.strictEqual(result.culprit, null);
    assert.strictEqual(result.runs, 1);
  });

  test('a reproduction is not downgraded by an `unknown` on the same file (reproduction is checked first)', async (t) => {
    const { repo, base, members, file } = witnessWorld();
    // The two live in different buckets for a real rerun, so this is the degenerate both-set shape: the
    // ordering — `reproduces` BEFORE `unproven` — is what decides it, and it decides for the culprit.
    //
    // The mock is by TREE, not "every tree" — the base must stay GREEN for the scan to be able to
    // name a member at all (a base that reproduced would be `predates_base`, which is the point of the
    // already-red-base block below). T_1 reproduces; base does not. That is what makes witness-1 the culprit.
    const baseTree = runOk(repo, ['rev-parse', `${base}^{tree}`]).trim();
    t.mock.method(train, 'rerunOnBase', async (cwd, opts) => {
      const reproduced = runOk(repo, ['rev-parse', `${opts.base}^{tree}`]).trim() !== baseTree;
      return { failedOnBase: reproduced ? [file] : [], unknown: [file], caseFailures: { [file]: ['boom'] }, aborted: false };
    });
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [identityFor(file)]));
    assert.strictEqual(result.reason, 'found', JSON.stringify(result));
    assert.strictEqual(result.culprit, 'witness-1');
  });
});

// The outer bound the scan puts on ONE rerun. A test file
// runs through its project's runner, which enforces its OWN ceiling by TIER (300 s for an integration
// file, `tools/lib-test-env.js` TIER_FILE_TIMEOUT_MS); bounded by the lint timeout (120 s) the OUTER kill
// fired first and a genuinely reproducing file read as `unproven`. A lint identity is one command with
// no runner ceiling of its own and keeps the lint timeout.
describe('the rerun bound is the identity\'s own, not the lint timeout', () => {
  test('an integration-tier test file is bounded by 300 s + 60 s; a lint keeps `triage.lintTimeoutMs`', async (t) => {
    const { repo } = lintWorld();
    const file = `${CTM}/tests-integration/witness.test.js`;
    write(repo, { [file]: '// integration witness fixture\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'integration witness on base']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const members = [member(repo, 'witness-1', { 'a.txt': 'a\n' }), member(repo, 'witness-2', { 'b.txt': 'b\n' })];

    const bounds = [];
    t.mock.method(train, 'rerunOnBase', async (cwd, opts) => {
      bounds.push(opts.timeoutMs);
      return { failedOnBase: [], unknown: [], caseFailures: {}, aborted: false };
    });
    const testResult = await culprit.findCulprit(scanOptions(repo, base, members, [
      { kind: 'test', key: file, phase: 'ctm-unit', detail: [] },
    ]));
    assert.strictEqual(testResult.reason, 'not_reproduced', JSON.stringify(testResult));
    assert.deepStrictEqual(bounds, [300000 + 60000], 'the runner\'s own integration ceiling plus the headroom');

    // The lint half: the same scan, a lint identity. `triage.lintTimeoutMs(config)` is 60000 in
    // `scanOptions`, and the lint rerun is the call that must see it.
    const lintBounds = [];
    t.mock.method(triage, 'rerunLintsInWorktree', async (cwd, opts) => {
      lintBounds.push(opts.timeoutMs);
      return { runs: new Map(), aborted: false };
    });
    const lintResult = await culprit.findCulprit(scanOptions(repo, base, members, [lintIdentity()]));
    assert.strictEqual(lintResult.reason, 'unproven', JSON.stringify(lintResult));
    assert.deepStrictEqual(lintBounds, [60000], 'the lint timeout, unchanged');
  });
});

// A runtime WITHOUT the repo-root script directory has no per-file ceiling table. The identity
// bound must then be `null` — a SKIPPED rerun — rather than a throw at module load or a rerun bounded by
// the wrong (lint) timer, which is known to mis-read a reproducing file. `loadTimeoutMsFor` is the
// seam that stands in for that runtime, so the absence path is exercised without a tree that lacks the file.
describe('the rerun bound degrades to a skipped rerun where the ceiling table is absent', () => {
  const INTEGRATION_FILE = `${CTM}/tests-integration/toy.test.js`;

  test('the production loader is a function and still bounds an integration file at 300 s + headroom', () => {
    assert.strictEqual(typeof culprit.loadFileTimeoutMsFor(), 'function',
      'in this repository the developer module IS present, so the loader resolves');
    assert.strictEqual(culprit.rerunBoundMs({ kind: 'test', key: INTEGRATION_FILE }, {}), 360000,
      'the integration ceiling plus the rerun headroom, unchanged');
  });

  test('a runtime without the table bounds a test identity at `null` and a lint keeps `triage.lintTimeoutMs`', () => {
    const absent = { loadTimeoutMsFor: () => null };
    assert.strictEqual(culprit.rerunBoundMs({ kind: 'test', key: INTEGRATION_FILE }, absent), null,
      'no table means no per-file ceiling, so no test rerun can be bounded');
    assert.strictEqual(
      culprit.rerunBoundMs({ kind: 'lint', key: `${CTM}/lint/x.js`, project: CTM },
        { ...absent, config: { triage: { lintTimeoutMs: 12345 } } }),
      12345, 'a lint identity has no per-file ceiling and keeps the configured lint timeout',
    );
  });

  test('`evaluatesOn` reports the skip as `unproven` and starts no runner at all', async (t) => {
    let runnerCalls = 0;
    t.mock.method(train, 'rerunOnBase', async () => { runnerCalls += 1; return { failedOnBase: [], unknown: [], caseFailures: {}, aborted: false }; });

    const verdict = await culprit.evaluatesOn('/nonexistent/worktree', 'base-commit', { kind: 'test', key: INTEGRATION_FILE },
      { loadTimeoutMsFor: () => null });
    assert.deepStrictEqual(verdict, { reproduces: false, aborted: false, unproven: true },
      'the tree judged nothing — `unproven`, never a reproduction and never a throw');
    assert.strictEqual(runnerCalls, 0, 'no runner was started for the skipped identity');
  });
});

// --- the ratchet pair -----------------------------------------------------------------------

describe('a ratchet pair is named from its prefix, and nothing else is', () => {
  test('m3 lowers the ceiling, m5 adds over it: m5 is the culprit in ≤ 4 lint runs', async () => {
    const { repo, base } = lintWorld();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { 'f2.txt': '2\n' }),
      // The ratchet: the ceiling drops to 120 — still above the counter, so this member alone passes…
      member(repo, 'm3', { [`${CTM}/ceiling.txt`]: '120\n' }),
      member(repo, 'm4', { 'f4.txt': '4\n' }),
      // …and this one grows the counter past the tightened ceiling. Neither fails alone; the pair does.
      member(repo, 'm5', { [`${CTM}/counter.txt`]: '121\n' }),
      member(repo, 'm6', { 'f6.txt': '6\n' }),
      member(repo, 'm7', { 'f7.txt': '7\n' }),
      member(repo, 'm8', { 'f8.txt': '8\n' }),
    ];

    const result = await culprit.findCulprit(scanOptions(repo, base, members, [lintIdentity()]));

    assert.strictEqual(result.reason, 'found', JSON.stringify(result));
    assert.strictEqual(result.culprit, 'm5');
    assert.strictEqual(result.index, 4, '0-based position of m5 in queue order');
    assert.ok(result.runs <= 4, `the scan must stay inside the 4-run bound: ${result.runs}`);
    assert.ok(result.seconds >= 0);

    // The prefix WITHOUT m5 (T_4) is green, and T_5 is red — the pair, not either member alone. Both
    // trees come from the train's own builder, so the assertion is about the same objects the scan saw,
    // and the numbers are read straight out of those trees (the toy lint's whole rule is counter >
    // ceiling, so nothing is lost by not spawning it a second time here).
    const train = require('../lib/landing/train');
    const overCeiling = (commit) => {
      const read = (file) => Number(runOk(repo, ['show', `${commit}:${CTM}/${file}`]).trim());
      return read('counter.txt') > read('ceiling.txt');
    };
    const t4 = train.buildBatchTrain(repo, null, members.slice(0, 4), { baseOid: base }).train;
    const t5 = train.buildBatchTrain(repo, null, members.slice(0, 5), { baseOid: base }).train;
    assert.strictEqual(overCeiling(t4), false, 'm1..m4 pass on their own');
    assert.strictEqual(overCeiling(t5), true, 'm1..m5 fail together');
    // And the members alone: neither m3 (ceiling down, counter still under it) nor m5 (counter over the
    // OLD ceiling) fails by itself — the failure needs the pair, which is why halving cannot find it.
    assert.strictEqual(overCeiling(members[2].tip), false, 'm3 alone passes');
    assert.strictEqual(overCeiling(members[4].tip), false, 'm5 alone passes');
  });

  test('a member that only ADDS files is never named (the scan stops at the first failing prefix)', async () => {
    const { repo, base } = lintWorld();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { [`${CTM}/ceiling.txt`]: '120\n' }),
      member(repo, 'm3', { [`${CTM}/counter.txt`]: '121\n' }),
      member(repo, 'm4', { 'f4.txt': '4\n' }),
    ];
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [lintIdentity()]));
    assert.strictEqual(result.reason, 'found');
    assert.strictEqual(result.culprit, 'm3', JSON.stringify(result));
  });

  test('a budget smaller than the diameter gives up as `budget`, never as a guess', async () => {
    const { repo, base } = lintWorld();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { 'f2.txt': '2\n' }),
      member(repo, 'm3', { [`${CTM}/ceiling.txt`]: '120\n' }),
      member(repo, 'm4', { 'f4.txt': '4\n' }),
      member(repo, 'm5', { [`${CTM}/counter.txt`]: '121\n' }),
      member(repo, 'm6', { 'f6.txt': '6\n' }),
      member(repo, 'm7', { 'f7.txt': '7\n' }),
      member(repo, 'm8', { 'f8.txt': '8\n' }),
    ];
    const options = { ...scanOptions(repo, base, members, [lintIdentity()]), maxRuns: 1 };
    const result = await culprit.findCulprit(options);
    assert.strictEqual(result.reason, 'budget', JSON.stringify(result));
    assert.strictEqual(result.culprit, null);
    assert.strictEqual(result.runs, 1);
  });

  test('identities no prefix reproduces are `not_reproduced`, never a member', async () => {
    const { repo, base } = lintWorld();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { 'f2.txt': '2\n' }),
      member(repo, 'm3', { 'f3.txt': '3\n' }),
    ];
    // The detail lines the train printed are what the tree must contain — nothing here raises the
    // counter, so no prefix can carry them.
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [lintIdentity()]));
    assert.strictEqual(result.reason, 'not_reproduced', JSON.stringify(result));
    assert.strictEqual(result.culprit, null);
    assert.strictEqual(result.runs, 2, 'three members: T_1 and T_2 are the only prefixes it may blame');
  });
});

// ================================================================================================
// A base that is ALREADY red
// ================================================================================================
//
// The scan's premise is that the base does NOT reproduce these identities ("new" is what that word
// means). When the premise is wrong — base is red for the same identity — EVERY prefix reproduces and
// the search lands on index 0, blaming members[0] for a failure it did not introduce. The live case
// named member 0 while a real bisect showed both failing tests were already red at the base and
// earlier. So before the search names the FIRST member it must replay the identities once at the base
// itself: a reproduction there means the failure PREDATES the whole range and no member is the culprit.
describe('a base that is already red makes the whole range `predates_base`, never a member', () => {
  // base carries counter 121 over ceiling 120, so the toy lint is red ON BASE and on every prefix — the
  // premise the earlier check is supposed to have cleared is false by construction.
  function redBaseWorld() {
    const repo = mkTmp('landing-culprit-predates-');
    initRepo(repo);
    write(repo, {
      [`${CTM}/toy-ceiling-lint.js`]: TOY_CEILING_LINT,
      [`${CTM}/counter.txt`]: '121\n',
      [`${CTM}/ceiling.txt`]: '120\n',
    });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base: already over the ceiling']);
    return { repo, base: runOk(repo, ['rev-parse', 'main']).trim() };
  }

  test('every prefix AND the base reproduce: `predates_base`, no member named', async () => {
    const { repo, base } = redBaseWorld();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { 'f2.txt': '2\n' }),
      member(repo, 'm3', { 'f3.txt': '3\n' }),
    ];
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [lintIdentity()]));

    assert.strictEqual(result.reason, 'predates_base', JSON.stringify(result));
    assert.strictEqual(result.culprit, null, 'no member introduced a failure the base already had');
    assert.strictEqual(result.index, undefined, 'no member index is claimed');
    assert.strictEqual(result.runs, 2, 'T_1 (the first prefix) plus the base replay');
    assert.ok(result.seconds >= 0);

    // The identity is genuinely red on base: the toy lint's own rule is counter > ceiling, and base is
    // 121 > 120. So the prefix the scan reached (T_1) is red for a reason that predates m1.
    const read = (file) => Number(runOk(repo, ['show', `${base}:${CTM}/${file}`]).trim());
    assert.ok(read('counter.txt') > read('ceiling.txt'), 'base itself reproduces the identity');
  });

  test('member 0 reproduces but the base does NOT: still `found` index 0 (a genuine first-member culprit)', async () => {
    const { repo, base } = lintWorld();
    const members = [
      // m1 alone is red: it raises the counter AND tightens the ceiling in the same member.
      member(repo, 'm1', { [`${CTM}/counter.txt`]: '121\n', [`${CTM}/ceiling.txt`]: '120\n' }),
      member(repo, 'm2', { 'f2.txt': '2\n' }),
    ];
    const result = await culprit.findCulprit(scanOptions(repo, base, members, [lintIdentity()]));

    assert.strictEqual(result.reason, 'found', JSON.stringify(result));
    assert.strictEqual(result.culprit, 'm1');
    assert.strictEqual(result.index, 0);
    assert.strictEqual(result.runs, 2, 'T_1 (red) and the base replay (green)');
  });

  test('a budget spent before the base replay gives up as `budget`, never a member', async () => {
    const { repo, base } = redBaseWorld();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { 'f2.txt': '2\n' }),
      member(repo, 'm3', { 'f3.txt': '3\n' }),
    ];
    // One run: T_1 reproduces and spends the budget, so the base replay cannot be afforded. The scan
    // must not fall back to blaming m1 — it returns `budget` and keeps the caller's bounded fallback.
    const options = { ...scanOptions(repo, base, members, [lintIdentity()]), maxRuns: 1 };
    const result = await culprit.findCulprit(options);

    assert.strictEqual(result.reason, 'budget', JSON.stringify(result));
    assert.strictEqual(result.culprit, null);
    assert.strictEqual(result.runs, 1);
  });
});

// --- the test-file identity -----------------------------------------------------------------

describe('a test-file identity names its member and the wake text carries the rerun', () => {
  test('the member that introduced the failing file is found by re-running that one file', async () => {
    const repo = mkTmp('landing-culprit-test-');
    initRepo(repo);
    write(repo, {
      [`${CTM}/bin/run-test-suite.js`]: TOY_TEST_RUNNER,
      [`${CTM}/tests/toy.test.js`]: '// the toy suite asserts nothing; its runner decides\n',
    });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const members = [
      member(repo, 'm1', { 'f1.txt': '1\n' }),
      member(repo, 'm2', { [`${CTM}/bad.txt`]: 'boom\n' }),
      member(repo, 'm3', { 'f3.txt': '3\n' }),
    ];
    const identity = {
      kind: 'test', phase: 'ctm-changed', project: null,
      key: `${CTM}/tests/toy.test.js`, detail: [],
    };

    const result = await culprit.findCulprit(scanOptions(repo, base, members, [identity]));

    assert.strictEqual(result.reason, 'found', JSON.stringify(result));
    assert.strictEqual(result.culprit, 'm2');
    assert.strictEqual(result.index, 1);
    const text = culprit.wakeText({
      job: members[1], identity, rerun: culprit.rerunCommand(identity),
    });
    assert.ok(text.includes(`${CTM}/tests/toy.test.js`), 'the identity');
    assert.ok(text.includes(`cd ${CTM} && node 'bin/run-test-suite.js' 'tests/toy.test.js'`), text);
  });
});

// ================================================================================================
// A ledger-only member is never named the culprit (the scan half)
// ================================================================================================
//
// The prefix scan re-runs the failing command over cumulative prefixes and names the first member that
// reproduces. A member whose commit changes NOTHING but ledger files can never BE the code offender —
// reverting it would delete a reviewed ledger write and fix no test — so `blameMember` refuses it (the
// shared `auto-revert.js#isLedgerOnlyCommit`) and the scan names no culprit at all. The identity here is a
// test file the run reported failing; `train.rerunOnBase` is mocked to reproduce at the first prefix, so
// the ONLY thing that can differ between the two cases is which path the member's commit touched.

describe('a ledger-only member is never named the culprit', () => {
  // A repo whose base carries the witness file (so the identity is evaluable in T_n), plus two members.
  function witnessWorld(memberFiles) {
    const repo = mkTmp('landing-culprit-ledger-');
    initRepo(repo);
    write(repo, { [`${CTM}/tests/ledger-witness.test.js`]: '// witness fixture\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'witness test file on base']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const members = [member(repo, 'm-first', memberFiles), member(repo, 'm-second', { 'b.txt': 'b\n' })];
    return { repo, base, members };
  }

  // The failing identity the gate named; base is green (`buildBatchTrain`'s T_1 differs from base → the
  // mocked rerun reproduces it there), which is the premise the scan starts from.
  const IDENTITY = { kind: 'test', key: `${CTM}/tests/ledger-witness.test.js`, phase: 'ctm-unit', detail: [] };

  function reproduceAtFirstPrefix(t, repo, base) {
    const baseTree = runOk(repo, ['rev-parse', `${base}^{tree}`]).trim();
    t.mock.method(train, 'rerunOnBase', async (cwd, opts) => {
      const reproduced = runOk(repo, ['rev-parse', `${opts.base}^{tree}`]).trim() !== baseTree;
      return { failedOnBase: reproduced ? [IDENTITY.key] : [], unknown: [], caseFailures: {}, aborted: false };
    });
  }

  test('a member whose commit touches only a quarantine ledger is refused: no culprit, reason ledger_only', async (t) => {
    const { repo, base, members } = witnessWorld({ 'tools/export/quarantine/oss/quarantine.json': '{}\n' });
    reproduceAtFirstPrefix(t, repo, base);

    const result = await culprit.findCulprit(scanOptions(repo, base, members, [IDENTITY]));

    assert.strictEqual(result.reason, 'ledger_only', JSON.stringify(result));
    assert.strictEqual(result.culprit, null);
    assert.strictEqual(result.runs, 1, 'the refusal happens after the one prefix that reproduced');
  });

  test('the same scan names an ordinary code member (the control)', async (t) => {
    const { repo, base, members } = witnessWorld({ 'code.txt': 'code\n' });
    reproduceAtFirstPrefix(t, repo, base);

    const result = await culprit.findCulprit(scanOptions(repo, base, members, [IDENTITY]));

    assert.strictEqual(result.reason, 'found', JSON.stringify(result));
    assert.strictEqual(result.culprit, 'm-first');
    assert.strictEqual(result.index, 0);
  });
});
