'use strict';

// fast-loop args for bin/run-test-suite.js.
// Spawns the real runner binary against tmp fixture test files so this exercises the actual
// CLI entry point (runCli -> resolveExplicitFiles / runExplicitFiles), not just the exported
// helper functions.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('@memda/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { copyBinClosure: copyToolBinClosure } = require('../../../tests/helpers/bin-closure');
const { spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'bin', 'run-test-suite.js');
const DEFLAKE_SCRIPT = binScript('deflake.sh', __dirname);
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { sanitizeFileInPlace, neutralTmpPrefix } = require('../../../tools/deflake-log-sanitize');
// The launcher/adapter's own broker-env names — see nestedRunEnv() below.
const { DESCRIPTOR_ENV } = require('../../../tools/test-slot-delegation');
const { CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV } = require('../../../tools/test-broker-context');
const { PARENT_PROCESS_REGISTRY_ENV } = require('../../../tools/test-process-launcher');
// The same five names packages/ctm/tests/helpers/provider-transition-quality-runner.js collects as
// BROKER_ENV_NAMES before spawning its harness child.
const BROKER_ENV_NAMES = Object.freeze([DESCRIPTOR_ENV, CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV, PARENT_PROCESS_REGISTRY_ENV]);
// The ONE synthetic strict-pass receipt builder (the strict-node-attempt-evidence contract).
// bin/deflake.sh's Node branch now verifies each attempt through the frozen source owner's
// `verify-node-attempt` verb, so the sparse PASS receipts the two deflake fixtures below used
// to hand-write are legitimately refused ("receipt binding"). Both fixtures inline this shared
// producer instead of growing a second receipt builder here.
const { SYNTHETIC_DEFLAKE_RUNNER } = require('../../../tests/helpers/deflake-fixture');

function mkFixtureDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-run-test-suite-args-')));
}

// env-guard.js's one observable effect on the child process's own env (see
// tests/env-guard.js): it deletes any inherited CTM_DATA_DIR/MEMDA_DATA_DIR and unconditionally
// sets CTM_NETWORK_MODE=local-only + CTM_NETWORK_GUARD_CONTEXT=ctm-tests before the child's own
// test code runs. A fixture asserting these two values is the same signal env-guard.js's own
// console.log line documents ("cleared inherited primary env").
function writeFixture(dir, { name = 'fixture.test.js', shouldFail = false } = {}) {
  const file = path.join(dir, name);
  const body = `
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('env-guard is active in this child process', () => {
  assert.equal(process.env.CTM_NETWORK_MODE, 'local-only');
  assert.equal(process.env.CTM_NETWORK_GUARD_CONTEXT, 'ctm-tests');
});

test('fixture body', () => {
  ${shouldFail ? "assert.fail('deliberate fixture failure');" : 'assert.ok(true);'}
});
`;
  fs.writeFileSync(file, body);
  return file;
}

// (no in-tree writes): bin/run-test-suite.js records per-file durations in
// TIMINGS_PATH = <ROOT>/tests/.timings.json, and this file spawns the REAL runner against the
// REAL checkout (cwd: ROOT below) — so every runner spawn here wrote the timing store into the
// tree under test, dirtying a developer's checkout and mutating tools/deflake.sh's immutable
// snapshot between its pre-run and post-run drift checks. The runner's shared adapter already
// honours an override (tools/test-runner-adapter's loadCache.defaultPath reads
// CTM_TEST_TIMING_PATH; tests-integration/landing-fence-real-load.test.js relies on the same
// one), so point every spawned run at a scratch file OUTSIDE the repo. Created lazily so a
// filtered run that executes nothing leaves nothing behind, and removed when this file's tests
// are done.
let timingsDir;
function scratchTimingsPath() {
  if (!timingsDir) timingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-run-test-suite-args-timings-'));
  return path.join(timingsDir, 'timings.json');
}

test.after(() => {
  if (timingsDir) fs.rmSync(timingsDir, { recursive: true, force: true });
});

// (no foreign-runner registry entry): every nested run this file starts (`bin/run-test-suite.js`
// with --no-broker, and the fixture copies of bin/deflake.sh) inherits the enclosing runner's broker
// env, and each of the two channels it offers makes the nested run publish its OWN registry as a
// delegate link under an ancestor's durable registry:
//   1. `CTM_TEST_PARENT_PROCESS_REGISTRY` -> tools/test-runner-adapter/parts/02-read-delegated.js:440
//      `controllerParent`;
//   2. the reservation descriptor (`CTM_TEST_SLOT_RESERVATION`) -> the same line's `parentRegistries`,
//      fed by `validateDescriptor(...).processRegistries` (:436-437) — the transformation the adapter's
//      own comment calls "test files link to the adapter's own registry through the broker descriptor".
// A nested run's registry lives inside the disposable run root it deletes on exit, so the ancestor is
// left holding links to missing files; tools/test-process-registry.js:116-121 then
// reports UNKNOWN for the whole tree, tools/deflake-source-snapshot.js#attempt records
// `active: true, closure: 'UNKNOWN'`, and tools/deflake.sh reports it through the only channel it has —
// "blocked: snapshot source drift after run 1" — on a run that passed 20/20. This file is a hermetic
// meta-test (fixtures under os.tmpdir(), every nested run --no-broker), so it must not enrol in the
// enclosing run's registry at all: tools/with-test-slots.js:229 and
// tools/test-runner-adapter/parts/02-read-delegated.js:435 strip the same variables for the same
// reason ("hermetic test worlds ... cannot enrol as delegates of the live pre-push registry and then
// delete its files, which made a green gate's closure UNKNOWN"). They are stripped AFTER extraEnv is
// merged, so no caller can re-enable the enrolment; every other extraEnv key wins.
function nestedRunEnv(extraEnv = {}) {
  // This test file itself runs under `node --test`, which stamps NODE_TEST_CONTEXT into its
  // own process.env. Left in the spawned env, the grandchild `node --test <fixture>` the
  // runner spawns sees that marker and silently no-ops ("run() is being called recursively
  // within a test file. skipping running files.") — strip it so the fixture actually runs.
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  for (const name of BROKER_ENV_NAMES) delete env[name];
  return env;
}

function runRunner(args, extraEnv = {}) {
  // extraEnv still wins, so a caller may point the timing store somewhere of its own.
  const env = nestedRunEnv({ CTM_TEST_TIMING_PATH: scratchTimingsPath(), ...extraEnv });
  // This spawns the real CLI
  // entry point, which now constructs a real HostSlotBroker by default --
  // never join the real host-wide slot directory from a meta-test.
  return spawnSync(process.execPath, [RUNNER, '--no-broker', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
}

// tools/deflake.sh snapshots the origin repo through tools/deflake-source-snapshot.js, which needs a
// real git repository whose .gitignore covers .worktrees/ and the helper's transitive local
// requires. Seed the fixture with exactly that closure, then commit it as the origin HEAD.
function copyBinClosure(entries, destBin) {
  const srcRoot = path.dirname(DEFLAKE_SCRIPT);
  const repoRoot = path.dirname(srcRoot);
  const destRoot = path.dirname(destBin);
  // The shared helper copies only the tools/-local closure: a require that escapes its source root
  // is dropped by design. This repository keeps the module-link seam (and whatever the frozen
  // launcher pulls through it) under packages/shared/, outside tools/ -- follow those escaping
  // requires too and copy each file to the same repo-relative path inside the fixture root.
  const copied = new Set(
    copyToolBinClosure(entries, destBin, srcRoot)
      .map((rel) => path.relative(repoRoot, path.join(srcRoot, rel))),
  );
  const queue = [...copied].map((rel) => path.join(repoRoot, rel));
  while (queue.length) {
    const file = queue.pop();
    const text = fs.readFileSync(file).toString('utf8');
    for (const m of text.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+?)['"]\s*\)/g)) {
      const base = path.resolve(path.dirname(file), m[1]);
      const found = [base, `${base}.js`, path.join(base, 'index.js')]
        .find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
      if (!found) continue;
      const rel = path.relative(repoRoot, found);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`fixture dependency escapes the repo root: ${found}`);
      }
      if (copied.has(rel)) continue;
      copied.add(rel);
      const dest = path.join(destRoot, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(found, dest);
      queue.push(found);
    }
  }
}

function seedDeflakeOrigin(root) {
  // Rooted at the REPOSITORY (not bin/), so an escaping require is followed and copied at its same
  // relative path: tools/test-slot-delegation/parts/02-release-loan.js reaches
  // ../../../shared/platform/fs-replace.js, and a bin-rooted walk dropped it, so the
  // copied snapshot helper died with MODULE_NOT_FOUND.
  copyToolBinClosure(
    ['deflake-source-snapshot.js', 'deflake-log-sanitize.js'].map((name) => `${REPO_BIN_DIR}/${name}`),
    root,
    path.dirname(path.dirname(DEFLAKE_SCRIPT)),
  );
  fs.writeFileSync(path.join(root, '.gitignore'), '.worktrees/\nbody-count\n'); // body-count is written by the cache fixture runner after the origin commit
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], { stdio: 'pipe', env: sanitizedGitEnv() });
  git('init', '--quiet');
  git('add', '-A');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'fixture origin');
}

function writeDeflakeFixture(root) {
  const binDir = path.join(root, REPO_BIN_DIR);
  const projectDir = path.join(root, 'packages', 'ctm');
  const testDir = path.join(projectDir, 'tests');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'bin'), { recursive: true });
  fs.mkdirSync(testDir, { recursive: true });
  fs.copyFileSync(DEFLAKE_SCRIPT, path.join(binDir, 'deflake.sh'));
  fs.writeFileSync(path.join(testDir, 'probe.test.js'), "'use strict';\n");
  fs.writeFileSync(path.join(projectDir, 'bin', 'run-test-suite.js'), `
'use strict';
const fs = require('node:fs');
// The strict-pass receipt is the shared synthetic producer's own: it is written to
// process.env.CTM_TEST_RESULT_PATH (deflake.sh's own run receipt), and everything it
// requires resolves inside this fixture's OWN copied Git world -- copyBinClosure already
// reaches ../../bin/test-result-schema, ../../bin/task-verdict and
// ../../bin/test-process-launcher (the last two through the frozen helper's own literal
// requires, including its lazy require('./strict-node-attempt-evidence')).
${SYNTHETIC_DEFLAKE_RUNNER}
console.log('fixture-root=' + process.env.FIXTURE_ROOT);
console.log('fixture-tmp=' + process.env.TMPDIR);
console.log('root-neighbor=' + process.env.FIXTURE_ROOT_NEIGHBOR);
console.log('tmp-neighbor=' + process.env.FIXTURE_TMP_NEIGHBOR);
`);
  seedDeflakeOrigin(root);
}

function writeDeflakeCacheFixture(root, project) {
  const binDir = path.join(root, REPO_BIN_DIR);
  const projectDir = path.join(root, project);
  const testDir = path.join(projectDir, 'tests');
  const runner = project === 'packages/ctm' ? 'bin/run-test-suite.js' : 'tests/run-hermetic.js';
  const resultEnv = project === 'packages/ctm' ? 'CTM_TEST_RESULT_PATH' : 'MEMDA_TEST_RESULT_PATH';
  const runnerPath = path.join(projectDir, runner);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(testDir, { recursive: true });
  fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
  fs.copyFileSync(DEFLAKE_SCRIPT, path.join(binDir, 'deflake.sh'));
  fs.writeFileSync(path.join(testDir, 'probe.test.js'), "'use strict';\n");
  fs.writeFileSync(runnerPath, `
'use strict';
const fs = require('node:fs');
const root = process.env.FIXTURE_ROOT;
const countPath = root + '/body-count';
const calls = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) : 0;
const fresh = process.argv.includes('--no-cache');
const executeBody = fresh || calls === 0;
if (executeBody) fs.writeFileSync(countPath, String(calls + 1));
// deflake.sh sets BOTH result env vars to its own run receipt for every project, so the
// shared producer's CTM_TEST_RESULT_PATH write IS this project's ${resultEnv}. Stated
// here rather than assumed, so a mismatch can never be read as evidence of anything.
const resultPath = process.env.${resultEnv};
if (resultPath !== process.env.CTM_TEST_RESULT_PATH) throw new Error('deflake must set CTM_TEST_RESULT_PATH and MEMDA_TEST_RESULT_PATH to the same run receipt');
const contradictoryCache = process.env.FIXTURE_CONTRADICTORY_CACHE;
if (executeBody) {
  // The body really ran, so its receipt is the complete shared synthetic producer's.
  ${SYNTHETIC_DEFLAKE_RUNNER}
  if (contradictoryCache) {
    // A complete, strictly-valid receipt now exists at resultPath: mutate ONLY the
    // intended contradictory marker/count on that ACTUAL receipt, leaving its real
    // body execution, retained raw output and cleanup proof untouched.
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    if (contradictoryCache === 'cached-attempt') receipt.tests[0].attempts[0].cached = true;
    else if (contradictoryCache === 'cached-count') { receipt.cachedCount = 1; receipt.tests[0].attempts[0].cached = false; }
    else throw new Error('unknown FIXTURE_CONTRADICTORY_CACHE ' + contradictoryCache);
    fs.writeFileSync(resultPath, JSON.stringify(receipt));
  }
  console.log('fixture-body=executed');
} else {
  // The nonfresh cache hit: this body did NOT run, and its receipt says exactly that.
  // A cached replay is never relabelled as a fresh PASS.
  fs.writeFileSync(resultPath, JSON.stringify({
    verdict: 'CACHED', quarantined: [], skips: [], cachedCount: 1,
    tests: [{ verdict: 'CACHED', attempts: [{ verdict: 'CACHED', cached: true }] }],
  }));
  console.log('fixture-body=cached');
}
`);
  seedDeflakeOrigin(root);
}

test('deflake uses literal redaction for metacharacter roots and preserves nonmatching neighbors', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deflake-base-'));
  const root = path.join(base, 'repo[ab]+');
  const tmpRoot = path.join(base, 'tmp[cd]+');
  const rootNeighbor = path.join(base, 'repoa+');
  const tmpNeighbor = path.join(base, 'tmpc+');
  fs.mkdirSync(root);
  fs.mkdirSync(tmpRoot);
  try {
    writeDeflakeFixture(root);
    const result = spawnSync('/bin/bash', [path.join(root, REPO_BIN_DIR, 'deflake.sh'), 'packages/ctm/tests/probe.test.js', '1'], {
      cwd: root,
      encoding: 'utf8',
      env: nestedRunEnv({
        TMPDIR: tmpRoot,
        FIXTURE_ROOT: root,
        FIXTURE_ROOT_NEIGHBOR: rootNeighbor,
        FIXTURE_TMP_NEIGHBOR: tmpNeighbor,
      }),
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const evidenceMatch = result.stdout.match(/\[deflake\] evidence log: (.+)/);
    assert.ok(evidenceMatch, result.stdout);
    const evidence = fs.readFileSync(evidenceMatch[1], 'utf8');
    const quarantineEvidence = result.stdout.match(/\[deflake\] evidence string for quarantine\.json's "evidence" field:\n  (.+)/)?.[1];
    assert.ok(quarantineEvidence, result.stdout);
    // The run log is local and gitignored, so the sanctioned `evidence`
    // string cites the settled campaign by the sha256 of its final log, never by a repo-relative path.
    assert.match(quarantineEvidence, /^deflake sha256:[0-9a-f]{16} 1\/1 pass$/);
    assert.doesNotMatch(quarantineEvidence, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(evidence, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(evidence, new RegExp(tmpRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(evidence, /fixture-root=<repo>/);
    assert.match(evidence, /fixture-tmp=<tmpdir>/);
    // The two NEIGHBOR lines are the ones the writer's canonical `/tmp` rule reaches: this
    // fixture's base is os.tmpdir(), so on Linux the neighbor path itself starts at `/tmp` and
    // becomes `<tmpdir>/...`. Compute the expectation with the writer's own helper rather than
    // spelling the platform temp root here, so the assertion holds on both OSes.
    const neutral = (p) => neutralTmpPrefix(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(evidence, new RegExp(`root-neighbor=${neutral(rootNeighbor)}`));
    assert.match(evidence, new RegExp(`tmp-neighbor=${neutral(tmpNeighbor)}`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('deflake forces three fresh body executions for CTM and Memda cache-aware runners', () => {
  for (const project of ['packages/ctm', 'packages/agent']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-deflake-no-cache-${project.replace('/', '-')}-`));
    try {
      writeDeflakeCacheFixture(root, project);
      const result = spawnSync('/bin/bash', [path.join(root, REPO_BIN_DIR, 'deflake.sh'), `${project}/tests/probe.test.js`, '3'], {
        cwd: root,
        encoding: 'utf8',
        env: nestedRunEnv({ FIXTURE_ROOT: root }),
      });
      assert.equal(result.status, 0, `${project}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /TALLY: 3\/3 passed, 0\/3 failed, 0\/3 incomplete/);
      assert.equal(fs.readFileSync(path.join(root, 'body-count'), 'utf8'), '3');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('deflake rejects contradictory cached PASS receipt fields', () => {
  // Each contradiction is refused by its OWN strict category, on a receipt whose real
  // body execution and schema are otherwise intact -- so this can never pass by
  // accident because the fixture failed to set up, import or run at all.
  const refusal = {
    'cached-attempt': /strict Node attempt unverified: native outcome/,
    'cached-count': /strict Node attempt unverified: receipt binding/,
  };
  for (const contradictoryCache of ['cached-attempt', 'cached-count']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deflake-contradictory-cache-'));
    try {
      writeDeflakeCacheFixture(root, 'packages/ctm');
      const result = spawnSync('/bin/bash', [path.join(root, REPO_BIN_DIR, 'deflake.sh'), 'packages/ctm/tests/probe.test.js', '1'], {
        cwd: root,
        encoding: 'utf8',
        env: nestedRunEnv({ FIXTURE_ROOT: root, FIXTURE_CONTRADICTORY_CACHE: contradictoryCache }),
      });
      assert.equal(result.status, 1, `${contradictoryCache}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /TALLY: 0\/1 passed, 0\/1 failed, 1\/1 incomplete/);
      assert.match(result.stderr, refusal[contradictoryCache], `${contradictoryCache}: ${result.stdout}${result.stderr}`);
      assert.equal(fs.readFileSync(path.join(root, 'body-count'), 'utf8'), '1', `${contradictoryCache}: the contradictory receipt must come from a real body execution`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('deflake raw-log sanitizer writes a private atomic replacement and retains raw evidence on rename failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deflake-atomic-'));
  const raw = path.join(dir, 'raw.log');
  const repo = path.join(dir, 'repo[ab]+');
  const tmp = path.join(dir, 'tmp[cd]+');
  fs.writeFileSync(raw, `repo=${repo}\ntmp=${tmp}\n`, { mode: 0o600 });
  try {
    assert.equal(sanitizeFileInPlace(raw, repo, tmp), true);
    assert.equal(fs.readFileSync(raw, 'utf8'), 'repo=<repo>\ntmp=<tmpdir>\n');
    assert.equal(fs.statSync(raw).mode & 0o777, 0o600);
    assert.equal(sanitizeFileInPlace(raw, repo, tmp), false);
    fs.writeFileSync(raw, `repo=${repo}\n`, { mode: 0o600 });
    assert.throws(() => sanitizeFileInPlace(raw, repo, tmp, {
      fs: { ...fs, renameSync() { throw new Error('rename blocked'); } },
    }), /rename blocked/);
    assert.equal(fs.readFileSync(raw, 'utf8'), `repo=${repo}\n`);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.deflake-sanitize-')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file-arg run: only the named fixture runs, env-guard active, exit reflects fixture outcome', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { name: 'passing.test.js', shouldFail: false });
    const r = runRunner([passing]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /env-guard is active in this child process/);
    // Only the named file ran — no unrelated discovered suite output leaks in.
    assert.doesNotMatch(r.stdout, /parallel core/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file-arg run: exit code is 1 when the fixture fails', () => {
  const dir = mkFixtureDir();
  try {
    const failing = writeFixture(dir, { name: 'failing.test.js', shouldFail: true });
    const r = runRunner([failing]);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --against-baseline / tests/baselines/failure-set.txt
// was RETIRED and replaced by the quarantine ledger (tests/quarantine.json) -- a
// schema-validated, evidence-backed, per-test entry instead of a free-text file/name
// diff. These tests pin the new flow at the CLI-spawn level, same as the retired ones
// did for --against-baseline.

test('quarantine: a quarantined failure is reported QUARANTINED and the run exits 0', () => {
  const dir = mkFixtureDir();
  try {
    const failing = writeFixture(dir, { name: 'failing.test.js', shouldFail: true });
    // Must match parseTapFailures' key exactly: the file's TAP `location:` path made
    // relative to ROOT (bin/run-test-suite.js's rootDir), forward-slashed.
    const fileKey = path.relative(ROOT, failing).split(path.sep).join('/');
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{
        file: fileKey,
        test: 'fixture body',
        evidence: 'tests/.deflake/failing-20260101.log 10/10 fail',
        owner: 'test-fixture',
        created: '2026-01-01',
        expires: '2099-01-01',
      }],
    }));
    const r = runRunner([failing], { CTM_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /QUARANTINED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The same release-mode
// contract as memda's tests-integration/run-hermetic-quarantine.test.js -- a
// quarantined failure becomes a FAIL with a readable reason. Before the fix
// tools/test-runner-adapter.js's legacy shadow verdict still said QUARANTINED, so
// the run threw `explicit/legacy verdict shadow mismatch` before printing any
// summary. CTM_TEST_RELEASE_MODE is set EXPLICITLY on the nested runner (which
// scrubs runner policy keys from a test child's env).
test('quarantine: CTM_TEST_RELEASE_MODE=1 fails a quarantined test with a readable reason, not a shadow mismatch', () => {
  const dir = mkFixtureDir();
  try {
    const failing = writeFixture(dir, { name: 'release-failing.test.js', shouldFail: true });
    const fileKey = path.relative(ROOT, failing).split(path.sep).join('/');
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{
        file: fileKey,
        test: 'fixture body',
        evidence: 'tests/.deflake/release-failing-20260101.log 10/10 fail',
        owner: 'test-fixture',
        created: '2026-01-01',
        expires: '2099-01-01',
      }],
    }));
    const r = runRunner([failing], {
      CTM_TEST_QUARANTINE_PATH: quarantinePath,
      CTM_TEST_RELEASE_MODE: '1',
    });
    const output = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1, output);
    assert.match(output, /release mode forbids quarantine acceptance/);
    assert.doesNotMatch(output, /shadow mismatch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Per a follow-up review,
// this is deliberately PLUMBING-ONLY, not an end-to-end cache-hit
// proof. mkFixtureDir() puts every fixture here under os.tmpdir(), OUTSIDE
// this repo (tests must never write inside the repo -- H-7) -- which is
// EXACTLY the shape tools/test-runner-adapter.js's annotateCacheEligibility now
// refuses: a file whose own blob sha (or any closure
// member's) is unknown to `git` is marked ineligible with reason
// 'unknown-blob', never cached, because a digest that can't see the file's
// content would be a cache hit that never notices an edit (the exact bug an
// earlier retightened version of this test had -- it asserted `cached: 1`
// on an out-of-repo fixture, which was a content-blind hit, not a real one).
// So this test asserts: --no-cache is accepted, every run exits 0, and NO run
// of this out-of-repo fixture EVER prints `cached:` -- including the second
// run, which is the regression guard for that exact content-blind-hit bug.
// The real cache-hit path (a fixture WITH known blob shas, in a real git
// repo) is proven by tests/test-runner-adapter.test.js's
// annotateCacheEligibility tests and by
// tests-integration/test-process-launcher.test.js's launcher pre-check tests
// — neither of which needs to write inside this repo.
test('CLI: --no-cache is accepted and exits 0; an out-of-repo fixture never prints cached: (even on a repeat run)', () => {
  const dir = mkFixtureDir();
  const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-run-test-suite-cache-home-'));
  try {
    const passing = writeFixture(dir, { name: 'cache-passing.test.js', shouldFail: false });
    const first = runRunner([passing], { XDG_CACHE_HOME: cacheHome });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.doesNotMatch(first.stdout, /cached: \d/);

    const second = runRunner([passing], { XDG_CACHE_HOME: cacheHome });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.doesNotMatch(second.stdout, /cached: \d/, 'an out-of-repo fixture must never be cached, even on a repeat run -- a hit here would be content-blind');

    const third = runRunner([passing, '--no-cache'], { XDG_CACHE_HOME: cacheHome });
    assert.equal(third.status, 0, third.stdout + third.stderr);
    assert.doesNotMatch(third.stdout, /cached: \d/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheHome, { recursive: true, force: true });
  }
});

test('quarantine: an UNquarantined failure still fails the run', () => {
  const dir = mkFixtureDir();
  try {
    const failing = writeFixture(dir, { name: 'failing.test.js', shouldFail: true });
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({ entries: [] }));
    const r = runRunner([failing], { CTM_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /FAILED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantine: an entry missing a required field fails the run before any test executes', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { name: 'passing.test.js', shouldFail: false });
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{ file: passing, test: 'x', owner: 'nobody', created: '2026-01-01', expires: '2099-01-01' }],
    }));
    const r = runRunner([passing], { CTM_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr + r.stdout, /missing required field "evidence"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantine: an expired entry no longer quarantines: reported, passing run exits 0', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { name: 'passing.test.js', shouldFail: false });
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{
        file: passing,
        test: 'x',
        evidence: 'e',
        owner: 'nobody',
        created: '2020-01-01',
        expires: '2020-06-01',
      }],
    }));
    const r = runRunner([passing], { CTM_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr + r.stdout, /\[quarantine\] EXPIRED .* \(expired 2020-06-01\) \u2014 no longer quarantined/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no args: runCli still delegates to main() (full-suite entry point unaffected)', () => {
  // We don't run the full suite here (far too slow for this fast unit test), we only assert
  // that the dispatcher recognizes "no relevant flags" and would call main(). Do this via the
  // exported runCli/parseCliArgs contract instead of spawning the whole suite.
  const { parseCliArgs } = require('../bin/test-cli-args');
  const parsed = parseCliArgs([]);
  assert.deepEqual(parsed.files, []);
  assert.equal(parsed.changed, false);
  assert.equal(parsed.base, 'main');
});

test('--changed --base <ref> scopes the selection base (pre-commit selects vs HEAD~1)', () => {
  const { parseCliArgs } = require('../bin/test-cli-args');
  assert.equal(parseCliArgs(['--changed', '--base', 'HEAD~1']).base, 'HEAD~1');
  assert.equal(parseCliArgs(['--changed', '--base=origin/main']).base, 'origin/main');
  // --base consumes its value: it must not leak into the positional file list.
  assert.deepEqual(parseCliArgs(['--changed', '--base', 'HEAD~1']).files, []);
});

test('--plan <path> parses into result.plan, --plan=<path> is equivalent', () => {
  const { parseCliArgs } = require('../bin/test-cli-args');
  assert.equal(parseCliArgs(['--plan', '/tmp/plan-1-2.json']).plan, '/tmp/plan-1-2.json');
  assert.equal(parseCliArgs(['--plan=/tmp/plan-1-2.json']).plan, '/tmp/plan-1-2.json');
  // --plan consumes its value: it must not leak into the positional file list.
  assert.deepEqual(parseCliArgs(['--plan', '/tmp/plan-1-2.json']).files, []);
  assert.equal(parseCliArgs([]).plan, undefined);
});

// --plan threads end to end through the real CLI entry point
// into the receipt's planPath field.
test('--plan <path> threads through to the receipt planPath', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { name: 'passing.test.js', shouldFail: false });
    const resultPath = path.join(dir, 'receipt.json');
    const planPath = path.join(dir, 'plan-123-456.json');
    fs.writeFileSync(planPath, '{}\n');
    const r = runRunner([passing, '--plan', planPath], { CTM_TEST_RESULT_PATH: resultPath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(receipt.planPath, planPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no --plan given: the receipt planPath is null, not missing', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { name: 'passing.test.js', shouldFail: false });
    const resultPath = path.join(dir, 'receipt.json');
    const r = runRunner([passing], { CTM_TEST_RESULT_PATH: resultPath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(receipt.planPath, null);
    assert.ok(Object.hasOwn(receipt, 'planPath'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--tier with an empty tier root exits 1 ("ran 0 tests"), not a silent pass', () => {
  const dir = mkFixtureDir();
  try {
    const r = runRunner(['--tier', 'unit'], { CTM_TEST_UNIT_ROOT_OVERRIDE: dir });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /ran 0 tests/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: a requested literal file that doesn't exist was
// silently dropped while the surviving args ran, and the invocation exited 0 — the same
// class as the historical mis-quoted file list that ran zero tests and passed. A missing
// arg must be a hard error naming the arg, whether or not valid siblings resolve.
test('an unresolved explicit file arg fails the run even beside a valid one', () => {
  const dir = mkFixtureDir();
  try {
    const valid = writeFixture(dir, { name: 'valid.test.js' });
    const r = runRunner([path.join(dir, 'no-such-file.test.js'), valid]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /unresolved test file arg/);
    assert.match(r.stdout + r.stderr, /no-such-file\.test\.js \(no such file\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a glob matching no discovered test file fails the run', () => {
  const r = runRunner(['tests/zz-no-such-prefix-*.test.js']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /glob matched no discovered test file/);
});
