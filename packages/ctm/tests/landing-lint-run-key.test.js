'use strict';
// Incident (Box B, `.git/landing/logs/01m0000000000000000.log`): the admission lint of train
// cdffb3e030 printed `[lint-parallel] FAIL node ../../tools/test-file-count-lint.js … / 81 scripts, 1 failed`
// for the CTM project, then memda-lint `26 scripts, 0 failed` — and the job was ADMITTED
// merge-first, with the lint cache recording `"ctm-lint": {"status": 0}`. Main went red on ctm-lint
// (test-file-count 853 > 847, job 01m0000000000000000 / main 4784880563).
//
// Root cause: `triage.rerunLintsInWorktree` collected its results in `new Map()` keyed by `lint.cmd`.
// The ctm-lint and memda-lint chain entries `mergeFirst.lintChain` builds carry the IDENTICAL command
// string — `node ../../tools/lint-parallel.js --config lint/lint-chain.json`, both projects one directory
// deep — and differ only by `phase` and `dir`. The second run (memda-lint, green) therefore OVERWROTE
// the first (ctm-lint, red), and every reader — which looked the run up by command — read the green one.
//
// A lint run is now keyed by its PHASE (`triage.runKey`), which is unique per chain entry; the command
// is only the fallback for an entry that carries no phase (see `runKey`'s own note: no call site in
// lib/landing builds such an entry today, so the fallback is defensive, not a second key space).
//
// The world below is a real scratch repository that carries BOTH projects' lint chains and a scripted
// launcher, so the two entries collide exactly as they do in the fleet: one shared command, two
// directories, one red and one green.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const triage = require('../lib/landing/triage');
const mergeFirst = require('../lib/landing/merge-first');
const lintCache = require('../lib/landing/lint-cache');
const { PHASE_PROJECT } = require('../lib/landing/failure-identity');
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');
const { binDirName, resolveAgentDir } = require('@memda/shared/repo-root');
const { createWorldRegistry } = require('./helpers/landing-world');

// The layout, resolved — never spelled: the CTM project from the layout table, the agent project
// through the same probe the runner uses (`memda` here, `packages/agent` in the OSS export).
const ctm = projectDirs().ctm;
const memda = path.relative(REPO_ROOT, resolveAgentDir(__dirname));
const BIN = binDirName(__dirname);

const { mkTmp, initRepo, runOk, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

function write(repo, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
}

// The launcher the chain names (`node ../<bin>/lint-parallel.js --config lint/lint-chain.json`, run from
// inside the project directory). It is COMMITTED ONCE and run by both phases, so it decides from its own
// working directory: it FAILS iff the tree it lints carries `lint/broken.marker` — which is exactly how
// the fleet's own chain fails, as CONTENT rather than as an environment.
function lintLauncher() {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const marker = path.join(process.cwd(), 'lint', 'broken.marker');",
    'if (fs.existsSync(marker)) {',
    "  process.stdout.write('  - ' + path.basename(process.cwd()) + ': ' + fs.readFileSync(marker, 'utf8').trim() + '\\n');",
    '  process.exit(1);',
    '}',
    "process.stdout.write('[lint-parallel] PASS\\n');",
    'process.exit(0);',
    '',
  ].join('\n');
}

// A scratch repository carrying a lint chain in BOTH project directories — the shape that makes the two
// chain entries collide — plus the one launcher they run. `red` puts a violation in the CTM project
// only, so the SAME command exits 1 there and 0 for memda.
function mkChainWorld({ red = false } = {}) {
  const repo = mkTmp('landing-lint-run-key-');
  initRepo(repo);
  write(repo, {
    [`${ctm}/lint/lint-chain.json`]: `${JSON.stringify({ scripts: [] }, null, 2)}\n`,
    [`${memda}/lint/lint-chain.json`]: `${JSON.stringify({ scripts: [] }, null, 2)}\n`,
    [`${BIN}/lint-parallel.js`]: lintLauncher(),
    ...(red ? { [`${ctm}/lint/broken.marker`]: 'test-file-count 853 > 847\n' } : {}),
    'README.md': 'base\n',
  });
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base: the two lint chains and the launcher they share']);
  return repo;
}

// The chain the MERGED TREE is linted with, from the module that builds it — never a hand-written pair
// of entries, so a change to the command spelling cannot silently decouple this case from the code.
async function chainOf(repo) {
  const entries = await mergeFirst.lintChain(repo);
  assert.strictEqual(entries.length, 2, `two project chains: ${JSON.stringify(entries)}`);
  assert.deepStrictEqual(entries.map((entry) => entry.phase), ['ctm-lint', 'memda-lint']);
  assert.strictEqual(entries[0].cmd, entries[1].cmd, 'the incident: ONE command string for both phases');
  return entries;
}

// The worktree `rerunLintsInWorktree` lints (its basename must look like a train directory) and the
// landing root it appends its log to.
function scratch() {
  return {
    dir: path.join(mkTmp('landing-lint-run-key-train-'), 'land-j1'),
    root: mkTmp('landing-lint-run-key-root-'),
  };
}

// ================================================================================================
// Two chain entries that share one command are BOTH readable, by phase
// ================================================================================================

describe('rerunLintsInWorktree keys every run by its phase', () => {
  test('a red ctm-lint and a green memda-lint sharing one command both come back', async () => {
    const repo = mkChainWorld({ red: true });
    const entries = await chainOf(repo);
    const commit = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const { dir, root } = scratch();

    const res = await triage.rerunLintsInWorktree(repo, {
      dir, commit, lints: entries, root, jobId: 'j1', timeoutMs: 60000,
    });

    assert.strictEqual(res.aborted, false);
    assert.strictEqual(res.runs.size, 2, `one run per phase, never one per command: ${JSON.stringify([...res.runs.keys()])}`);

    // The failing phase is readable under ITS OWN key — the whole point of the fix. Under the incident's
    // command key it was overwritten by memda-lint's green run.
    const red = res.runs.get('ctm-lint');
    assert.ok(red, `the ctm-lint run is readable by its phase (keys: ${JSON.stringify([...res.runs.keys()])})`);
    assert.strictEqual(red.status, 1, 'the ctm-lint run is the one that FAILED');
    assert.match(red.output, /test-file-count 853 > 847/);

    const green = res.runs.get('memda-lint');
    assert.ok(green, 'the memda-lint run is readable by its phase');
    assert.strictEqual(green.status, 0, 'memda-lint passed');
    assert.match(green.output, /\[lint-parallel\] PASS/);
  });

  test('a green chain reads back green under both phases, so nothing is inverted either', async () => {
    const repo = mkChainWorld();
    const entries = await chainOf(repo);
    const commit = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const { dir, root } = scratch();

    const res = await triage.rerunLintsInWorktree(repo, {
      dir, commit, lints: entries, root, jobId: 'j2', timeoutMs: 60000,
    });

    assert.strictEqual(res.runs.size, 2);
    for (const entry of entries) {
      assert.strictEqual(res.runs.get(triage.runKey(entry)).status, 0, `${entry.phase} is green`);
    }
  });

  test('runKey is the phase, and falls back to the command only for an entry that has none', () => {
    assert.strictEqual(triage.runKey({ phase: 'ctm-lint', dir: ctm, cmd: 'node x.js' }), 'ctm-lint');
    assert.strictEqual(triage.runKey({ phase: 'memda-lint', dir: memda, cmd: 'node x.js' }), 'memda-lint');
    // The fallback, for a caller that hands over a bare `{ cmd }`. No chain entry in lib/landing is
    // built without a phase (`mergeFirst.lintChain` and every `failureIdentity` lint identity carry
    // one), so this is a shape guard, not a second key space.
    assert.strictEqual(triage.runKey({ cmd: 'node x.js' }), 'node x.js');
    // A failure IDENTITY spells its command `key`; the same helper reads it.
    assert.strictEqual(triage.runKey({ kind: 'lint', phase: 'ctm-lint', key: 'node x.js' }), 'ctm-lint');
    assert.strictEqual(triage.runKey({ kind: 'lint', key: 'node x.js' }), 'node x.js');
    assert.strictEqual(triage.runKey(null), undefined);
  });
});

// ================================================================================================
// The cache stores per phase, so a cached ctm-lint FAIL is still a FAIL
// ================================================================================================

describe('the lint cache keeps one verdict per phase', () => {
  test('a red ctm-lint is stored red while memda-lint is stored green', async () => {
    const repo = mkChainWorld({ red: true });
    const entries = await chainOf(repo);
    const commit = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const { dir, root } = scratch();

    const res = await triage.rerunLintsInWorktree(repo, {
      dir, commit, lints: entries, root, jobId: 'j3', timeoutMs: 60000,
    });

    // The cache writer reads the run map — the same reader that was keyed by command.
    const tree = lintCache.treeOf(repo, commit);
    const digest = await lintCache.chainDigest(repo, entries);
    lintCache.writeLintCache(root, tree, digest, { phases: lintCache.phasesOfRuns(entries, res.runs) });

    const cached = lintCache.readLintCache(root, tree, digest);
    assert.ok(lintCache.coversChain(entries, cached), `both phases are stored: ${JSON.stringify(cached)}`);
    assert.strictEqual(lintCache.cachedPhase(root, tree, digest, 'ctm-lint').status, 1, 'the ctm-lint FAIL survives the memda-lint PASS');
    assert.strictEqual(lintCache.cachedPhase(root, tree, digest, 'memda-lint').status, 0);

    // And the round trip keeps the classification: the red phase still reproduces its violation line.
    const identity = {
      kind: 'lint',
      phase: 'ctm-lint',
      project: ctm,
      key: entries[0].cmd,
      detail: [`${path.basename(ctm)}: test-file-count 853 > 847`],
    };
    assert.strictEqual(
      triage.lintClassification(identity, lintCache.runFromPhase(lintCache.cachedPhase(root, tree, digest, 'ctm-lint'))),
      'baseRed',
    );
  });
});

// ================================================================================================
// The chain's phases run CONCURRENTLY, and the job log still reads in CHAIN order
// ================================================================================================
//
// Admission's wall was the SUM of the chain's runs (449 s + 141 s measured on this host) because
// `rerunLintsInWorktree` ran the entries one after another. The entries are independent processes in
// different project directories (the commit gate already runs the same phases concurrently as its G0
// group), so the staging pass starts them together and their results are REPORTED in chain order.

// The two project directories the chain's two entries run in — read from the module the runner itself
// reads, never spelled, so a layout change cannot decouple this case from the code.
const CTM_PROJECT = PHASE_PROJECT['ctm-lint'];
const MEMDA_PROJECT = PHASE_PROJECT['memda-lint'];
const CTM_MARKER = 'ctm-lint-marker';
const MEMDA_MARKER = 'memda-lint-marker';

// One chain entry pair that measures concurrency: each sleeps 2 s, so sequentially the pair costs
// >= 4 s and together it costs ~2 s.
function timedChain() {
  return [
    { phase: 'ctm-lint', cmd: `sleep 2; echo ${CTM_MARKER}` },
    { phase: 'memda-lint', cmd: `sleep 2; echo ${MEMDA_MARKER}` },
  ];
}

// The exact bytes the log carries for that pair, in CHAIN order: the `$ (cd …)` line, then the run's
// own output.
function timedChainLog() {
  const entries = timedChain();
  return `$ (cd ${CTM_PROJECT} && ${entries[0].cmd})\n${CTM_MARKER}\n`
    + `$ (cd ${MEMDA_PROJECT} && ${entries[1].cmd})\n${MEMDA_MARKER}\n`;
}

function commitOf(repo) {
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

describe('rerunLintsInWorktree runs the chain concurrently', () => {
  test('ctm-lint and memda-lint run at the same time and are logged in chain order', async () => {
    const repo = mkChainWorld();
    const { dir, root } = scratch();

    const res = await triage.rerunLintsInWorktree(repo, {
      dir, commit: commitOf(repo), lints: timedChain(), root, jobId: 'j-concurrent', timeoutMs: 60000,
    });

    assert.strictEqual(res.aborted, false);
    // Sequential would be >= 4 s (2 s + 2 s); concurrent is ~2 s. The 3.5 s line is the one that
    // separates the two, with half a sleep of headroom for a loaded host.
    assert.ok(res.seconds < 3.5, `the two phases ran together (${res.seconds}s)`);
    assert.strictEqual(res.runs.size, 2, `one run per phase: ${JSON.stringify([...res.runs.keys()])}`);
    assert.strictEqual(res.runs.get('ctm-lint').status, 0);
    assert.strictEqual(res.runs.get('memda-lint').status, 0);

    const log = fs.readFileSync(res.logPath, 'utf8');
    assert.ok(
      log.includes(timedChainLog()),
      `the two blocks are in chain order, each followed by its own marker:\n${log}`,
    );
  });

  test('LAND_LINT_CONCURRENT=0 restores the sequential pass, byte for byte', async () => {
    const repo = mkChainWorld();
    const { dir, root } = scratch();
    const before = process.env.LAND_LINT_CONCURRENT;
    process.env.LAND_LINT_CONCURRENT = '0';
    let res;
    try {
      res = await triage.rerunLintsInWorktree(repo, {
        dir, commit: commitOf(repo), lints: timedChain(), root, jobId: 'j-sequential', timeoutMs: 60000,
      });
    } finally {
      if (before === undefined) delete process.env.LAND_LINT_CONCURRENT;
      else process.env.LAND_LINT_CONCURRENT = before;
    }

    assert.strictEqual(res.aborted, false);
    assert.ok(res.seconds >= 4, `the kill switch runs the chain one entry after another (${res.seconds}s)`);
    assert.strictEqual(res.runs.size, 2);
    assert.strictEqual(res.runs.get('ctm-lint').status, 0);
    assert.strictEqual(res.runs.get('memda-lint').status, 0);

    const log = fs.readFileSync(res.logPath, 'utf8');
    assert.ok(
      log.includes(timedChainLog()),
      `the sequential transcript is the same bytes in the same order:\n${log}`,
    );
  });

  test('the flag defaults ON in source', () => {
    const before = process.env.LAND_LINT_CONCURRENT;
    delete process.env.LAND_LINT_CONCURRENT;
    try {
      assert.strictEqual(triage.lintsConcurrent(), true);
      process.env.LAND_LINT_CONCURRENT = '0';
      assert.strictEqual(triage.lintsConcurrent(), false);
    } finally {
      if (before === undefined) delete process.env.LAND_LINT_CONCURRENT;
      else process.env.LAND_LINT_CONCURRENT = before;
    }
  });

  test('one slow phase times out without holding up the fast one, or the call', async () => {
    const repo = mkChainWorld();
    const { dir, root } = scratch();

    const res = await triage.rerunLintsInWorktree(repo, {
      dir, commit: commitOf(repo), root, jobId: 'j-timeout', timeoutMs: 800,
      lints: [
        { phase: 'ctm-lint', cmd: 'sleep 5' },
        { phase: 'memda-lint', cmd: 'true' },
      ],
    });

    // The whole call is bounded by the SLOWEST entry (the 800 ms timeout), never by their sum.
    assert.ok(res.seconds < 3, `the timed-out entry did not serialise the call (${res.seconds}s)`);
    assert.strictEqual(res.aborted, false, 'a timeout is not an abort');
    assert.strictEqual(res.runs.get('ctm-lint').timedOut, true, 'the slow phase is marked timed out');
    assert.strictEqual(res.runs.get('memda-lint').status, 0);
    assert.strictEqual(res.runs.get('memda-lint').timedOut, false);
  });
});

test('a lint-cache record written before the phase run key is a miss, and a new write drops its phases', () => {
  const root = mkTmp('lint-cache-runkey');
  const tree = 'a'.repeat(40);
  const digest = 'b'.repeat(64);
  const file = lintCache.cacheFile(root, tree, digest);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The pre-fix shape: no runKey, and ctm-lint carrying memda-lint's PASS.
  fs.writeFileSync(file, JSON.stringify({ tree, digest, phases: { 'ctm-lint': { status: 0, identities: [] } }, contract: 1 }));
  assert.strictEqual(lintCache.readLintCache(root, tree, digest), null, 'a pre-fix record is not evidence');
  lintCache.writeLintCache(root, tree, digest, { phases: { 'memda-lint': { status: 0, identities: [] } } });
  const fresh = lintCache.readLintCache(root, tree, digest);
  assert.deepStrictEqual(Object.keys(fresh.phases), ['memda-lint'], 'the pre-fix ctm-lint verdict is dropped, never merged');
});
