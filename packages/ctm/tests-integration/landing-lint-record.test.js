'use strict';
// Acceptance (`recordTreeLint`,
// `land lint` — lint once, at the edge.
//
// The admission's lint result is content-addressed (`lint-cache/<tree>-<chainDigest>.json`), and
// `land lint` writes exactly the record an admission whose train tree is that tree reads first.
// the LAND_FIRST=0 inconclusive escape read after the cache — is deferred: merge-first.js is at its line
// budget, and under LAND_FIRST, the default, the escape never fires.)
//
// Every world here is a scratch repository under os.tmpdir() with a SCRIPTED lint chain (never this
// repository's own suite): the chain config and launcher are committed at the layout-derived paths
// (`failureIdentity.PHASE_PROJECT['ctm-lint']`, `binDirName()`), and the launcher is what decides green,
// red or a run that never returns — exactly the file-coordinated style the landing fixtures use.
//
// One case runs the real `land run --once` under `LAND_FIRST=1` with an UNPROVEN member (the shape of
// a job that admitted with `lints 0s`).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const mergeFirst = require('../lib/landing/merge-first');
const lintCache = require('../lib/landing/lint-cache');
const train = require('../lib/landing/train');
const failureIdentity = require('../lib/landing/failure-identity');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { binDirName } = require('@memda/shared/repo-root');

const {
  mkWorld, runOk, branchWith, treeOf, landingDir, metricLines, seedJob, recordProofFor,
  landSync, payloadOf, releaseGates, readSentinel, jobById, cleanup, killChildren,
} = require('../tests/helpers/landing-world').createWorldRegistry();

// The layout, resolved — never spelled (`binDirName` walks the same probe the runner uses).
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];
const BIN_DIR = binDirName(path.join(__dirname, '..', 'lib', 'landing'));
const LINT_CHAIN = path.join('lint', 'lint-chain.json');

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The switches are read from the environment on every call, so this file pins them per case and
// restores them afterwards — never at module scope.
async function withEnv(vars, fn) {
  const saved = new Map();
  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null);
    if (value === null) delete process.env[name]; else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === null) delete process.env[name]; else process.env[name] = value;
    }
  }
}

// `node` must be reachable by the chain's own command (`node ../<bin>/lint-parallel.js …`).
function nodePathEnv() {
  return { PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}` };
}

// --- the scripted lint chain ---------------------------------------------------------------------

// The launcher committed at `<tree>/<bin>/lint-parallel.js` — the command `mergeFirst.lintChain` builds
// for every project directory that carries a chain config. It appends one line per invocation (the
// evidence that a phase RAN, not merely that a verdict exists) and decides its status from the world's
// `lint-mode`: green by default, red with a violation line, or a run that never returns.
function lintLauncher() {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const dir = process.env.LAND_SENTINEL_DIR || '';",
    "if (dir) fs.appendFileSync(path.join(dir, 'lints.log'), 'cwd=' + process.cwd() + '\\n');",
    "let mode = 'pass';",
    "try { mode = fs.readFileSync(path.join(dir, 'lint-mode'), 'utf8').trim(); } catch (error) { /* expected: no mode file means green */ }",
    "if (mode === 'fail') {",
    "  process.stdout.write('  - ctm-lint: wp2-lint-record violation\\n');",
    '  process.exit(1);',
    '}',
    "if (mode === 'timeout') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600000); }",
    "process.stdout.write('[lint-parallel] PASS\\n');",
    '',
  ].join('\n');
}

// A world with the sentinel gate AND the lint chain committed at the layout-derived paths. The chain is
// ONE phase (`ctm-lint`): only that project directory carries `lint/lint-chain.json`, so the digest and
// the phase table of every case here are one entry wide and the launcher's log is readable by hand.
function mkLintWorld({ admissionLintTimeoutMs } = {}) {
  const world = mkWorld();
  const configFile = path.join(world.repo, '.ctm.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (admissionLintTimeoutMs) config.landing.triage = { ...(config.landing.triage || {}), admissionLintTimeoutMs };
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  for (const [name, content] of Object.entries({
    [`${CTM_DIR}/${LINT_CHAIN}`]: `${JSON.stringify({ scripts: [] }, null, 2)}\n`,
    [`${BIN_DIR}/lint-parallel.js`]: lintLauncher(),
  })) {
    fs.mkdirSync(path.dirname(path.join(world.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: the lint chain the admission runs']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  world.lintMode = (mode) => fs.writeFileSync(path.join(world.sentinelDir, 'lint-mode'), `${mode}\n`);
  world.lintMode('pass');
  // Any sentinel gate run (the admission's combination pass, the verifier) passes at once.
  releaseGates(world);
  return world;
}

// The launcher's own invocation log: one line per phase that actually ran.
function lintRuns(world) {
  return readSentinel(world, 'lints.log').split('\n').filter(Boolean);
}

async function chainOf(world) {
  const chain = await mergeFirst.lintChain(world.repo);
  assert.strictEqual(chain.length, 1, `one phase in this world: ${JSON.stringify(chain)}`);
  assert.strictEqual(chain[0].phase, 'ctm-lint');
  return chain;
}

// ================================================================================================
// One run records the tree; a second call spawns nothing
// ================================================================================================

describe('`land lint` records the tree it linted, once', () => {
  test('an uncached tree runs the chain once and writes the record; a second call is a cache hit', async () => {
    const world = mkLintWorld();
    const tip = branchWith(world.repo, 'b1', 'a.txt', 'one\n');
    const chain = await chainOf(world);

    const first = landSync(world, world.repo, ['lint', '--rev', tip, '--json'], nodePathEnv());
    assert.strictEqual(first.status, 0, `${first.stdout}${first.stderr}`);
    const payload = payloadOf(first);
    assert.strictEqual(payload.verdict, 'PASS', JSON.stringify(payload));
    assert.strictEqual(payload.cached, false, 'nothing was recorded for this tree yet');
    assert.strictEqual(payload.tree, treeOf(world.repo, tip), 'the record is keyed by the TREE of --rev');
    assert.deepStrictEqual(payload.phases.map((phase) => phase.phase), ['ctm-lint']);
    assert.strictEqual(payload.phases[0].status, 0, 'the phase ran and passed');
    assert.strictEqual(lintRuns(world).length, 1, 'the chain ran exactly once');

    // The record lives in its own file, and it COVERS the chain (the record a later admission reads).
    const file = path.join(landingDir(world), 'lint-cache', `${payload.tree}-${payload.digest}.json`);
    assert.ok(fs.existsSync(file), `the record is at ${file}`);
    assert.ok(lintCache.coversChain(chain, lintCache.readLintCache(landingDir(world), payload.tree, payload.digest)));

    const second = landSync(world, world.repo, ['lint', '--rev', tip, '--json'], nodePathEnv());
    assert.strictEqual(second.status, 0, `${second.stdout}${second.stderr}`);
    const again = payloadOf(second);
    assert.strictEqual(again.cached, true, 'the second call is served from the cache');
    assert.strictEqual(again.verdict, 'PASS');
    assert.strictEqual(lintRuns(world).length, 1, 'a cache hit spawns nothing at all');
  });

  test('a revision this repository does not have is a usage refusal (exit 2), never a verdict', () => {
    const world = mkLintWorld();
    const bad = landSync(world, world.repo, ['lint', '--rev', 'no-such-rev'], nodePathEnv());
    assert.strictEqual(bad.status, 2, `${bad.stdout}${bad.stderr}`);
    assert.match(bad.stderr, /unknown revision "no-such-rev"/);
    assert.strictEqual(lintRuns(world).length, 0, 'nothing ran');
  });
});

// ================================================================================================
// A red phase: exit 1, the identity printed, the FAIL stored
// ================================================================================================

describe('a red phase exits 1 with its identity and is stored', () => {
  test('a failing phase prints its violation and the FAIL survives in the cache', async () => {
    const world = mkLintWorld();
    const tip = branchWith(world.repo, 'b-red', 'r.txt', 'red\n');
    const chain = await chainOf(world);
    world.lintMode('fail');

    const run = landSync(world, world.repo, ['lint', '--rev', tip], nodePathEnv());
    assert.strictEqual(run.status, 1, `${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /^FAIL /m, 'the verdict line');
    assert.match(run.stdout, /ctm-lint: FAIL \(1\)/, 'the phase that failed');
    assert.match(run.stdout, /wp2-lint-record violation/, 'the identity the run printed');

    // The FAIL is STORED: an admission that reaches this tree ejects on it without re-running the chain
    // (that is the whole point — a red tree must not be re-linted on every draw).
    const digest = await lintCache.chainDigest(world.repo, chain);
    const record = lintCache.readLintCache(landingDir(world), treeOf(world.repo, tip), digest);
    assert.ok(lintCache.coversChain(chain, record), `the FAIL is on the record: ${JSON.stringify(record)}`);
    assert.strictEqual(record.phases['ctm-lint'].status, 1);
    assert.deepStrictEqual(record.phases['ctm-lint'].identities, ['ctm-lint: wp2-lint-record violation']);
  });
});

// ================================================================================================
// A phase the bound killed: exit 3, and nothing stored for it
// ================================================================================================

describe('a phase the bound killed is UNFINISHED, never "unknown = green"', () => {
  test('a run that never returns exits 3 and stores nothing for that phase', async () => {
    /* timing-keep: needs the admission-lint bound to FIRE; the kill is the behaviour under test */
    const world = mkLintWorld({ admissionLintTimeoutMs: 1500 });
    const tip = branchWith(world.repo, 'b-slow', 's.txt', 'slow\n');
    const chain = await chainOf(world);
    world.lintMode('timeout');

    const run = landSync(world, world.repo, ['lint', '--rev', tip, '--json'], nodePathEnv());
    assert.strictEqual(run.status, 3, `${run.stdout}${run.stderr}`);
    const payload = payloadOf(run);
    assert.strictEqual(payload.verdict, 'UNFINISHED', JSON.stringify(payload));
    assert.strictEqual(payload.phases[0].status, null, 'the killed phase reached no verdict');
    assert.strictEqual(lintRuns(world).length, 1, 'the phase DID run — it was killed, not skipped');

    const digest = await lintCache.chainDigest(world.repo, chain);
    const record = lintCache.readLintCache(landingDir(world), treeOf(world.repo, tip), digest);
    assert.ok(!record || !record.phases['ctm-lint'], `nothing is stored for the killed phase: ${JSON.stringify(record)}`);
  });
});

// ================================================================================================
// One digest: what `land lint` stores is what admission computes
// ================================================================================================

describe('the digest `land lint` stores is admission’s own', () => {
  test('chainDigest over the tree’s chain equals the recorded digest, and admission reads it back', async () => {
    const world = mkLintWorld();
    const tip = branchWith(world.repo, 'b-digest', 'd.txt', 'digest\n');
    const chain = await chainOf(world);

    const run = landSync(world, world.repo, ['lint', '--rev', tip, '--json'], nodePathEnv());
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);
    const payload = payloadOf(run);
    assert.strictEqual(payload.digest, await lintCache.chainDigest(world.repo, chain), 'one digest, one function');

    // …and the admission's own producer, called exactly as `admitTrain` calls it for a train whose tree
    // is this one, finds the record (0 spawns) under the SAME digest.
    const config = loadTargetLandingConfig(world.repo);
    const lints = await mergeFirst.mergedTreeLints({
      workdir: world.repo,
      config,
      root: landingDir(world),
      jobId: 'ac2f',
      commit: tip,
      trainsRoot: train.trainsRoot(world.repo, path.join(world.repo, '.git')).dir,
    });
    assert.strictEqual(lints.cached, true, 'the admission is a cache hit for this train tree');
    assert.strictEqual(lints.digest, payload.digest);
    assert.deepStrictEqual(lints.failures, []);
    assert.strictEqual(lintRuns(world).length, 1, 'the admission spawned nothing');
  });
});

// ================================================================================================
// A member whose train is the recorded tip is ADMITTED with 0 s of lints
// ================================================================================================

describe('a real runner admits the recorded tree with 0 s of lints', () => {
  test('after `land lint` on the tip, an unproven ff member lands via admission with no chain run', async () => {
    const world = mkLintWorld();
    const tip = branchWith(world.repo, 'b-ff', 'ff.txt', 'ff\n');
    const recorded = landSync(world, world.repo, ['lint', '--rev', tip, '--json'], nodePathEnv());
    assert.strictEqual(recorded.status, 0, `${recorded.stdout}${recorded.stderr}`);
    assert.strictEqual(payloadOf(recorded).cached, false);
    const runs = lintRuns(world).length;

    // NO proof is recorded: the member is unproven — the shape a job admitted with no proof takes (and
    // what keeps the gate-once fast path from intercepting an ff member before admission).
    const job = seedJob(world, { branch: 'b-ff', tip });
    const run = landSync(world, world.repo, ['run', '--once'], {
      ...nodePathEnv(), LAND_FIRST: '1', LAND_MERGE_FIRST_TESTS: '0',
    });
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);

    const landed = jobById(world, job.id);
    assert.ok(landed, 'the job is on disk');
    assert.strictEqual(landed.state, 'landed', JSON.stringify(landed));
    assert.strictEqual(landed.admission, 'merge_first');
    assert.ok(
      run.stderr.split('\n').some((line) => /merge_first ADMITTED/.test(line) && /lints 0s/.test(line)),
      `the admission reports the cached lint pass as 0 s:\n${run.stderr}`,
    );
    assert.strictEqual(lintRuns(world).length, runs, 'the admission spawned no lint phase at all');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), tip, 'the member’s own commit landed');
  });
});
