'use strict';

// Rerun-failed-files-once for bin/run-test-suite.js. Under heavy
// test concurrency the pre-commit --fast gate can fail
// on a DIFFERENT real-timer test each time, and every one of those tests
// passes standalone. Prior art (the nextest runner's own
// .config/nextest.toml: "Retry once so one transient failure does not fail full-CI
// outright", retries=1) and the rule that a flake claim needs evidence point to ONE
// mechanism: rerun the failed FILE once in isolation; a pass on rerun is FLAKY evidence
// appended to the flake store and does not block the commit; a failure on
// rerun is a real failure.
//
// Guard-test discipline: pre-change (no rerun machinery, no CTM_TEST_RERUN_FAILED_ONCE,
// no flake-store writer), the first test below fails outright -- run-test-suite.js
// never reruns anything, so a file that fails once always fails the invocation, and
// nothing ever writes the flake store.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'bin', 'run-test-suite.js');

// Part 2: the --changed
// sharding lane (bin/lib/changed-shards.js). This file is the natural host -- it is already
// the runner-fixture meta-test in this tier, and tests-integration sits at its test-file-count
// ceiling (lint/test-file-count-baseline.json, 1009/1009), so a shard case cannot be a new file.
// The absolute path of the module above, for the child scripts spawned with `-e`: a literal
// relative specifier (`require('../bin/lib/changed-shards')`, line below), never a spelled-out
// `bin` join segment, which the oss export moves to `tools/` (tools/layout-literal-lint.js).
const SHARDS_MODULE = require.resolve('../bin/lib/changed-shards');
const { runShard, mergeShardResults } = require('../bin/lib/changed-shards');
// The gate's own cached-evidence validator (tools/test-gate-coverage.js:421,543 calls exactly
// this), used by test (i).
const schema = require('../../../tools/test-result-schema');

function mkTmpDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-run-test-suite-rerun-')));
}

// Fails the first time it runs (no marker file yet), passes on every subsequent
// invocation. The marker lives outside the fixture dir's own test discovery so it
// survives across the runner's separate initial-attempt and rerun spawns.
function writeFlakyFixture(dir, markerFile, { name = 'flaky.test.js' } = {}) {
  const file = path.join(dir, name);
  const body = `
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const markerFile = ${JSON.stringify(markerFile)};
let count = 0;
try { count = Number(fs.readFileSync(markerFile, 'utf8')); } catch { /* first run */ }
count += 1;
fs.writeFileSync(markerFile, String(count));

test('fails first attempt, passes after', () => {
  assert.ok(count > 1, 'first attempt must fail; got invocation #' + count);
});
`;
  fs.writeFileSync(file, body);
  return file;
}

function writeAlwaysFailFixture(dir, { name = 'always-fail.test.js' } = {}) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
test('always fails', () => { assert.fail('never passes'); });
`);
  return file;
}

function runRunner(args, extraEnv = {}) {
  // See run-test-suite-args.test.js for why NODE_TEST_CONTEXT must be scrubbed:
  // otherwise node's own recursive-run guard silently no-ops the spawned fixture.
  // --no-broker like every other runner meta-test (wp2-gate-meta.test.js, runner-timings.test.js,
  // runner-timeout.test.js): this file already holds a host slot, so a brokered inner runner asks
  // the same reservation for a nested slot and, under load, waits in admission inside spawnSync
  // until the file timeout kills this file before any assertion runs (a loaded host can turn this
  // into a spurious timeout; unloaded it is fast).
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [RUNNER, '--no-broker', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
}

test('(a) fail-then-pass file: exit 0, FLAKY printed, one ledger line', () => {
  const dir = mkTmpDir();
  const marker = path.join(dir, 'invocations.txt');
  const ledger = path.join(dir, 'flaky-ledger.jsonl');
  try {
    const fixture = writeFlakyFixture(dir, marker);
    const r = runRunner([fixture], { CTM_TEST_FLAKY_LEDGER_PATH: ledger });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /FLAKY \(passed on isolated rerun\)/, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), '2', 'exactly one initial attempt + one rerun');
    const ledgerLines = fs.readFileSync(ledger, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(ledgerLines.length, 1, ledgerLines.join('\n'));
    const event = JSON.parse(ledgerLines[0]);
    assert.equal(event.test, 'fails first attempt, passes after');
    // The ledger record shape gained run_id + kind
    // (tools/flaky-ledger-lib.js#buildLedgerRecords) -- host/concurrency were never
    // part of that shape and are no longer written.
    assert.ok(event.ts && event.run_id && event.kind === 'flaky', JSON.stringify(event));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(b) fail-twice file: exit 1, no ledger line', () => {
  const dir = mkTmpDir();
  const ledger = path.join(dir, 'flaky-ledger.jsonl');
  try {
    const fixture = writeAlwaysFailFixture(dir);
    const r = runRunner([fixture], { CTM_TEST_FLAKY_LEDGER_PATH: ledger });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /FAILED/);
    assert.equal(fs.existsSync(ledger), false, 'a genuine failure must never write a ledger line');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(c) CTM_TEST_RERUN_FAILED_ONCE=0: fail-then-pass fixture stays a failure (no rerun)', () => {
  const dir = mkTmpDir();
  const marker = path.join(dir, 'invocations.txt');
  const ledger = path.join(dir, 'flaky-ledger.jsonl');
  try {
    const fixture = writeFlakyFixture(dir, marker);
    const r = runRunner([fixture], { CTM_TEST_RERUN_FAILED_ONCE: '0', CTM_TEST_FLAKY_LEDGER_PATH: ledger });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /FLAKY/, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), '1', 'the disabled flag must not trigger a second invocation');
    assert.equal(fs.existsSync(ledger), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(d) a quarantined failure is unaffected by rerun (no rerun triggered, no ledger line)', () => {
  const dir = mkTmpDir();
  const ledger = path.join(dir, 'flaky-ledger.jsonl');
  try {
    const failing = writeAlwaysFailFixture(dir);
    const fileKey = path.relative(ROOT, failing).split(path.sep).join('/');
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{
        file: fileKey,
        test: 'always fails',
        evidence: 'tests/.deflake/always-fail-20260101.log 10/10 fail',
        owner: 'test-fixture',
        created: '2026-01-01',
        expires: '2099-01-01',
      }],
    }));
    const r = runRunner([failing], { CTM_TEST_QUARANTINE_PATH: quarantinePath, CTM_TEST_FLAKY_LEDGER_PATH: ledger });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /QUARANTINED/);
    assert.doesNotMatch(r.stdout + r.stderr, /rerunning failed file/);
    assert.equal(fs.existsSync(ledger), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Part 2: --changed sharding (bin/lib/changed-shards.js)
// ---------------------------------------------------------------------------

// A shard fixture lives in its own tmpdir (never in-tree, H-7) with a distinct prefix: the
// shared /tmp/ctm-* namespaces belong to live CTM state.
function mkShardDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shard-fixture-')));
}

function writeShardFixture(dir, count, failIndex) {
  const files = [];
  for (let index = 0; index < count; index += 1) {
    const file = path.join(dir, `fixture-${index}.test.js`);
    const body = index === failIndex
      ? `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
test('fixture ${index} fails by design', () => { assert.fail('fixture ${index} fails by design'); });
`
      : `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
test('fixture ${index} passes', () => { assert.ok(true); });
`;
    fs.writeFileSync(file, body);
    files.push(file);
  }
  return files;
}

// The runner's own project-relative form, which is also what a shard receipt row carries.
function projectRelative(absolute) {
  return path.relative(ROOT, absolute).split(path.sep).join('/');
}

// Drives the REAL lane (runChangedLane -> runShard -> a child `run-test-suite.js` per shard)
// in its own process: the lane sets process.exitCode and streams every child's TAP output to
// its stdout, so running it in-process would corrupt this file's own TAP report.
// `noCache` defaults to true (fixture files can never be cache-eligible -- cacheSourceKnown
// requires the toolchain identity root to BE the repo root, packages/ctm/bin/
// lib-test-cache-descriptor.js:40-47); test (i) turns it off for real repo files and passes
// an isolated XDG_CACHE_HOME so nothing it records leaks into the developer's cache.
//
// `remoteShardRunner` is an optional SOURCE string for a fake
// runShardWithRemote, embedded in the child and injected through runChangedLane's
// `runShardWithRemote` option. `CTM_REMOTE_SHARD=0` is set PER CHILD by default so no test
// ever reaches a real CTM (ports 3456/3457); the remote cases override it.
function runChangedLaneInChild(dir, files, shards, resultPath, { extraEnv = {}, noCache = true, remoteShardRunner } = {}) {
  const injection = remoteShardRunner ? `const runShardWithRemote = ${remoteShardRunner};` : '';
  const runnerOption = remoteShardRunner ? 'runShardWithRemote,' : '';
  const script = `
'use strict';
const runner = require(${JSON.stringify(RUNNER)});
const { runChangedLane } = require(${JSON.stringify(SHARDS_MODULE)});
const files = JSON.parse(process.env.CS_FILES);
${injection}
runChangedLane(files, {
  parsed: { noBroker: true, noCache: ${JSON.stringify(noCache)}, plan: undefined, gateInvocation: undefined },
  runFirstFiles: files,
  runExplicitFiles: runner.runExplicitFiles,
  ${runnerOption}
}).then(undefined, (error) => { console.error(error && error.stack ? error.stack : error); process.exitCode = 1; });
`;
  const env = { ...process.env, CTM_REMOTE_SHARD: '0', CTM_CHANGED_SHARDS: shards, CTM_TEST_RESULT_PATH: resultPath, CS_FILES: JSON.stringify(files), ...extraEnv };
  // See runRunner: node's own recursive-run guard silently no-ops the spawned fixture without this.
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', env, timeout: 300000 });
}

function verdictsOf(result) {
  return Object.fromEntries(result.tests.map((row) => [row.file, row.verdict]));
}

test('(e) CTM_CHANGED_SHARDS=3: every file runs exactly once, the failing file is FAIL, exit 1', () => {
  const dir = mkShardDir();
  const resultPath = path.join(dir, 'merged.json');
  try {
    const files = writeShardFixture(dir, 8, 3).map(projectRelative);
    const r = runChangedLaneInChild(dir, files, '3', resultPath);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /\[shards\] n=3 files=8 /, r.stdout);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    const rows = result.tests.map((row) => row.file);
    assert.deepEqual([...rows].sort(), [...files].sort(), 'merged rows are exactly the lane file set');
    assert.equal(new Set(rows).size, files.length, 'no file appears twice');
    assert.equal(result.verdict, 'FAIL');
    assert.deepEqual(result.tests.filter((row) => row.verdict === 'FAIL').map((row) => row.file), [files[3]]);
    // Every file ran exactly once: one `▶ <file>` block in the combined child output.
    for (const file of files) {
      assert.equal(r.stdout.split(`▶ ${file}\n`).length - 1, 1, `${file} must run exactly once`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(f) CTM_CHANGED_SHARDS=0: the same file set and the same per-file verdicts, unsharded', () => {
  const dir = mkShardDir();
  const shardedPath = path.join(dir, 'sharded.json');
  const singlePath = path.join(dir, 'single.json');
  try {
    const files = writeShardFixture(dir, 8, 3).map(projectRelative);
    const sharded = runChangedLaneInChild(dir, files, '3', shardedPath);
    const single = runChangedLaneInChild(dir, files, '0', singlePath);
    assert.equal(sharded.status, 1, sharded.stdout + sharded.stderr);
    assert.equal(single.status, 1, single.stdout + single.stderr);
    assert.doesNotMatch(single.stdout, /\[shards\] n=/, 'CTM_CHANGED_SHARDS=0 must take the unsharded path');
    const shardedResult = JSON.parse(fs.readFileSync(shardedPath, 'utf8'));
    const singleResult = JSON.parse(fs.readFileSync(singlePath, 'utf8'));
    assert.deepEqual(Object.keys(verdictsOf(singleResult)).sort(), Object.keys(verdictsOf(shardedResult)).sort());
    assert.deepEqual(verdictsOf(singleResult), verdictsOf(shardedResult));
    assert.equal(singleResult.verdict, shardedResult.verdict);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(g) runShard spawns real children and reports per-file verdicts; a non-ctm project is refused', async () => {
  const dir = mkShardDir();
  const resultPath = path.join(dir, 'one-shard.json');
  try {
    const files = writeShardFixture(dir, 2, 1).map(projectRelative);
    const out = await runShard({ files, resultPath, noBroker: true });
    assert.equal(out.resultPath, resultPath);
    assert.strictEqual(out.rc, 1, 'the failing fixture file makes the shard exit 1');
    assert.deepEqual(out.files.map((row) => row.file), files, 'files come back in the given order');
    assert.deepEqual(out.files.map((row) => row.verdict), ['PASS', 'FAIL']);
    for (const row of out.files) assert.equal(typeof row.seconds, 'number', `${row.file}.seconds must be a number`);
    await assert.rejects(() => runShard({ files, project: 'not-a-project', resultPath, noBroker: true }), /unsupported project/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(h) a shard whose receipt never appeared yields FAIL rows for its whole file list, never PASS', () => {
  const dir = mkShardDir();
  try {
    const files = ['tests/alpha.test.js', 'tests/beta.test.js'];
    const { result, crashed } = mergeShardResults(
      [{ files, resultPath: path.join(dir, 'never-written.json') }],
      { tree: 'a'.repeat(40), planPath: null, files },
    );
    assert.equal(crashed.length, 1);
    assert.deepEqual(result.tests.map((row) => row.file), files);
    assert.deepEqual(result.tests.map((row) => row.verdict), ['FAIL', 'FAIL']);
    assert.equal(result.verdict, 'FAIL');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A sharded run with the cache ON must keep
// the cached evidence its merged receipt still references. Two real lane runs, cache on:
// run 1 records, run 2 is served from the cache, and the merged receipt validates under the
// gate's own check at the path it is published to. Requires REAL repo files -- cacheSourceKnown
// refuses anything whose toolchain identity root is not this repo
// (packages/ctm/bin/lib-test-cache-descriptor.js:40-47), so a tmpdir fixture can never
// be CACHED. These four are pure, sub-second unit tests; the isolated XDG_CACHE_HOME keeps the
// run dir + cache entries out of the developer's cache.
const CACHE_LANE_FILES = [
  'tests/git-utils-cwd.test.js',
  'tests/migration-retry-policy.test.js',
  'tests/viewready-backstop.test.js',
  'tests/stream-part-clamp.test.js',
];

test('(i) cache ON across two sharded runs: run 2 is CACHED and the MERGED receipt validates at its own path', () => {
  const dir = mkShardDir();
  const cacheHome = path.join(dir, 'cachehome');
  fs.mkdirSync(cacheHome, { recursive: true });
  const extraEnv = { XDG_CACHE_HOME: cacheHome };
  try {
    const run1Path = path.join(dir, 'run1.json');
    const first = runChangedLaneInChild(dir, CACHE_LANE_FILES, '2', run1Path, { extraEnv, noCache: false });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /\[shards\] n=2 files=4 /, first.stdout);
    const result1 = JSON.parse(fs.readFileSync(run1Path, 'utf8'));
    assert.deepEqual([...result1.tests.map((row) => row.file)].sort(), [...CACHE_LANE_FILES].sort());
    assert.deepEqual([...new Set(result1.tests.map((row) => row.verdict))], ['PASS'], JSON.stringify(verdictsOf(result1)));
    assert.equal(result1.cachedCount, 0, 'the first run has nothing to serve');

    const run2Path = path.join(dir, 'run2.json');
    const second = runChangedLaneInChild(dir, CACHE_LANE_FILES, '2', run2Path, { extraEnv, noCache: false });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    const result2 = JSON.parse(fs.readFileSync(run2Path, 'utf8'));
    assert.deepEqual([...result2.tests.map((row) => row.file)].sort(), [...CACHE_LANE_FILES].sort());
    assert.deepEqual([...new Set(result2.tests.map((row) => row.verdict))], ['CACHED'], JSON.stringify(verdictsOf(result2)));
    assert.equal(result2.cachedCount, CACHE_LANE_FILES.length, 'cachedCount equals the CACHED row count');

    // The gate's OWN check (tools/test-gate-coverage.js#receiptForCompletion calls this), at the
    // path the merged receipt was published to. Before the fix the children's evidence was bound
    // to the CHILD receipt paths and this failed.
    assert.deepEqual(schema.validateCachedResultEvidence(result2, { receiptPath: run2Path }), { ok: true, errors: [] });
    // ... and it is a binding, not a vacuous pass.
    assert.equal(schema.validateCachedResultEvidence(result2, { receiptPath: path.join(dir, 'other.json') }).ok, false);
    // Nothing the merged receipt still references was deleted by the lane.
    for (const row of result2.tests) assert.ok(fs.existsSync(row.source), `${row.source} must still exist`);
    assert.ok(result2.cacheEvidenceRoot.startsWith(path.join(path.dirname(run2Path), '.output')), result2.cacheEvidenceRoot);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Follow-up: ONE shard of the lane runs through runShardWithRemote
// ---------------------------------------------------------------------------

// A fake runShardWithRemote, injected through runChangedLane's `runShardWithRemote` option. It
// mirrors the real dispatcher's SHAPE (call the passed runShard for the part that stays local,
// return the lowercase {rc, files} it expects) without a network, so the WIRING (fresh result
// paths per local call, remote rows into the merged receipt, exit code) is what is under test.
// The real module's own transport/offload behaviour is covered by tests/remote-shard-transport.test.js.
// A remote row is lowercased and marked `ranOn:'remote'`, exactly as tools/remote-shard/index.js emits.
const REMOTE_ACCEPT_RUNNER = `async ({ files, runShard }) => {
  const local = files.filter((_, i) => i % 2 === 0);
  const remote = files.filter((_, i) => i % 2 === 1);
  const out = await runShard({ files: local });
  return { rc: out.rc, files: [
    ...out.files,
    ...remote.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 0.01, ranOn: 'remote', member: 'unit-member' })),
  ] };
}`;
// The "no usable member" fallback shape: runLocal(list) once with every file, no remote rows.
const REMOTE_FALLBACK_RUNNER = 'async ({ files, runShard }) => runShard({ files })';
// A runner that records that it was called, so test (c) can prove it was NOT.
const SENTINEL_RUNNER = `async () => {
  require('node:fs').writeFileSync(process.env.CS_SENTINEL, 'called\\n');
  return { rc: 0, files: [] };
}`;

test('(j) remote accepted: remote-passed files appear once as PASS with the remote reason; the rest are local; exit 0', () => {
  const dir = mkShardDir();
  const resultPath = path.join(dir, 'remote-accepted.json');
  try {
    const files = writeShardFixture(dir, 8, -1).map(projectRelative);
    const r = runChangedLaneInChild(dir, files, '3', resultPath, {
      extraEnv: { CTM_REMOTE_SHARD: '1' },
      remoteShardRunner: REMOTE_ACCEPT_RUNNER,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    const rows = result.tests.map((row) => row.file);
    assert.deepEqual([...rows].sort(), [...files].sort(), 'merged rows are exactly the lane file set');
    assert.equal(new Set(rows).size, files.length, 'no file appears twice');
    assert.equal(result.verdict, 'PASS');
    const remoteRows = result.tests.filter((row) => row.member === 'unit-member');
    assert.ok(remoteRows.length >= 1, `the highest shard offloaded some files, got ${remoteRows.length}`);
    for (const row of remoteRows) {
      assert.equal(row.verdict, 'PASS', `${row.file} passed remotely`);
      assert.match(row.reasons.join(' '), /remote shard member unit-member/, row.reasons.join(' '));
      assert.match(row.reasons.join(' '), /verified shard receipt/, row.reasons.join(' '));
    }
    // The remaining files came from LOCAL receipts (no `member` tag).
    for (const row of result.tests) {
      if (row.member === undefined) assert.equal(row.verdict, 'PASS', `${row.file} ran locally and passed`);
    }
    assert.deepEqual(schema.validateTestResult(result), { ok: true, errors: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(k) remote FAIL / unusable member: those files are re-run locally and the LOCAL verdict decides, exactly once', () => {
  const dir = mkShardDir();
  const resultPath = path.join(dir, 'remote-fallback.json');
  try {
    // Fixture 3 fails; the fallback runner runs everything locally, so its verdict must be FAIL.
    const files = writeShardFixture(dir, 8, 3).map(projectRelative);
    const r = runChangedLaneInChild(dir, files, '3', resultPath, {
      extraEnv: { CTM_REMOTE_SHARD: '1' },
      remoteShardRunner: REMOTE_FALLBACK_RUNNER,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    const rows = result.tests.map((row) => row.file);
    assert.deepEqual([...rows].sort(), [...files].sort(), 'merged rows are exactly the lane file set');
    assert.equal(new Set(rows).size, files.length, 'no file appears twice');
    assert.equal(result.verdict, 'FAIL');
    assert.deepEqual(result.tests.filter((row) => row.verdict === 'FAIL').map((row) => row.file), [files[3]]);
    // A local fallback publishes no remote rows.
    assert.equal(result.tests.filter((row) => row.member !== undefined).length, 0, 'no remote rows on fallback');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(l) CTM_REMOTE_SHARD=0: the remote runner is never called and no [remote-shard] line is emitted', () => {
  const dir = mkShardDir();
  const resultPath = path.join(dir, 'remote-off.json');
  const sentinel = path.join(dir, 'runner-called.txt');
  try {
    const files = writeShardFixture(dir, 8, -1).map(projectRelative);
    const r = runChangedLaneInChild(dir, files, '3', resultPath, {
      extraEnv: { CTM_REMOTE_SHARD: '0', CS_SENTINEL: sentinel },
      remoteShardRunner: SENTINEL_RUNNER,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(sentinel), false, 'the injected remote runner must never be called');
    assert.doesNotMatch(r.stdout + r.stderr, /\[remote-shard\]/, r.stdout + r.stderr);
    // Still a full, sharded merged receipt.
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.deepEqual([...result.tests.map((row) => row.file)].sort(), [...files].sort());
    assert.equal(result.verdict, 'PASS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Part 4: the runner's CLI EXPLICIT-FILE branch is sharded like --changed
// (bin/run-test-suite.js's `parsed.files.length` branch now calls runChangedLane). This is the
// gate's ctm-selected path: tools/test-gate.sh builds `cd packages/ctm && node
// bin/run-test-suite.js <files...>`, which reaches runCli -> resolveExplicitFiles -> runChangedLane.
// ---------------------------------------------------------------------------

// Unlike (e)-(l) -- which drive runChangedLane directly -- this spawns the REAL bin/run-test-suite.js
// entry point, so the CLI wiring itself is what is under test. The fixtures live OUTSIDE the project
// tree; resolveExplicitFiles resolves such a path to its ABSOLUTE form (its path.relative(ROOT, abs)
// starts with '..', so `display` stays the absolute path), and the lane normalises it back to the
// adapter's own project-relative row key, which is exactly what `projectRelative()` produces.
// CTM_REMOTE_SHARD=0 keeps the highest shard local (never a real CTM).
test('(m) the CLI explicit-file branch shards a >=6-file list into one merged receipt at CTM_TEST_RESULT_PATH', () => {
  const dir = mkShardDir();
  const resultPath = path.join(dir, 'explicit-merged.json');
  try {
    const files = writeShardFixture(dir, 8, 3); // fixture 3 fails by design
    const expected = files.map(projectRelative); // the adapter's project-relative row key
    const r = runRunner(files, {
      CTM_CHANGED_SHARDS: '3',
      CTM_REMOTE_SHARD: '0',
      CTM_TEST_RESULT_PATH: resultPath,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /\[shards\] n=3 files=8 /, r.stdout);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    const rows = result.tests.map((row) => row.file);
    assert.deepEqual([...rows].sort(), [...expected].sort(), 'merged rows are exactly the explicit file set');
    assert.equal(new Set(rows).size, expected.length, 'no file appears twice');
    assert.equal(result.verdict, 'FAIL');
    assert.deepEqual(result.tests.filter((row) => row.verdict === 'FAIL').map((row) => row.file), [expected[3]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
