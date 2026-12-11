'use strict';

// `recordBundleMembers`: a CLEAN unit bundle attempt
// records each member's PASS in the content-addressed cache under THAT MEMBER'S
// OWN input digest -- the same digest a standalone run of that file is looked up
// by -- and a later run serves those members from the cache instead of bundling
// them again (a bundle is then formed only from the remaining members).
//
// Every fixture here is a private temp project with REAL `node --test` bundle
// children (the generated stub writes into the child's hermetic tmp root and
// requires the fixture files in place), a private cache directory, and a counting
// `spawnImpl` so "no bundle was spawned" is a measured fact, not an inference.
// Nothing touches the repository, the real run root or the real ~/.cache.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');

const { TestProcessLauncher } = require('../tools/test-process-launcher');
const cacheLib = require('../tools/test-result-cache');
const { validateCacheSourceRow } = require('../tools/test-result-schema');

const TREE = 'a'.repeat(40);
const FLAG = 'CTM_TEST_CACHE_BUNDLE_MEMBERS';

// Distinct, well-formed 64-hex digests: the launcher never derives one, so the
// fixture supplies exactly what a single-file run of that member would carry.
function digestFor(n) {
  return String(n).repeat(64);
}

function passingMember(name) {
  return [
    "'use strict';",
    "const test = require('node:test');",
    `test('${name} passes', () => {});`,
    '',
  ].join('\n');
}

function failingMember(name) {
  return [
    "'use strict';",
    "const test = require('node:test');",
    `test('${name} fails', () => { throw new Error('fixture failure'); });`,
    '',
  ].join('\n');
}

// A ref'd timer left pending past the bundle child's 1 s cleanup grace is the verified
// leak shape (tools/test-bundle-entry.js's own backstop test): the child reports
// TEST_BUNDLE_CLEANUP_FAILED active={"Timeout":1} and force-exits 86. The timer is armed
// to FIRE, so the member's own single-file rerun drains its loop and exits naturally
// instead of hanging to the process timeout -- the never-firing interval this fixture used
// to write cost the whole file ~30 s of wall clock.
// The test NAME is JSON-quoted: written as a single-quoted literal, the apostrophe in
// "ref'd" ended the string early and the member file was a SyntaxError, so it never
// loaded and never leaked at all.
function leakyMember(name) {
  return [
    "'use strict';",
    "const test = require('node:test');",
    `test(${JSON.stringify(`${name} leaks a ref'd handle`)}, () => { setTimeout(() => {}, 5000); });`,
    '',
  ].join('\n');
}

// The verdict a bundle attempt that the child's own leak backstop ended carries on
// every member row (tools/test-process-launcher/methods-b.js).
const CLEANUP_FAILURE_REASON = 'bundle forced-exit cleanup failure';

// A member that PASSES and then makes the bundle child report the leak backstop's
// line (tools/test-bundle-entry.js: it prints `TEST_BUNDLE_CLEANUP_FAILED
// active=<count-by-type>` and force-exits 86 once every member has reported) with
// `active` as the payload. The launcher takes the child's exit 86 (and that line) as
// the bundle's own cleanup failure and marks every member, so this fixture is what
// pins the launcher-side half of the contract.
function reportingMember(name, active) {
  const line = `TEST_BUNDLE_CLEANUP_FAILED active=${JSON.stringify(active)}\n`;
  return [
    "'use strict';",
    "const test = require('node:test');",
    `test(${JSON.stringify(`${name} passes`)}, () => {`,
    `  process.stderr.write(${JSON.stringify(line)});`,
    '});',
    '// The real backstop runs in a root after() and force-exits 86; the launcher reads that',
    '// exit code off the TAP row, so the fixture ends the child the same way.',
    'process.on("exit", () => { process.exitCode = 86; });',
    '',
  ].join('\n');
}

// Ends the bundle child in the middle of its run: the members that already
// reported keep their rows, but the plan can never complete.
function exitsMember(name) {
  return [
    "'use strict';",
    `process.exit(0); // fixture: ${name} ends the bundle process before its plan`,
    '',
  ].join('\n');
}

function writeFixture(t, bodies) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-cache-')));
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  for (const [rel, body] of Object.entries(bodies)) fs.writeFileSync(path.join(root, rel), body);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}

// The launcher's own lease contract, without a host-wide broker: this suite must
// never join the shared slot directory, and the legacy synchronous release path
// keeps the cleanup proof the cache's source-row validator demands.
function stubScheduler() {
  let issued = 0;
  return {
    async acquire(request = {}) {
      issued += 1;
      const leaseId = `bundle-cache-lease-${issued}`;
      return {
        leaseId,
        id: leaseId,
        resources: Object.freeze([...(request.resources || ['pure'])]),
        tokens: Object.freeze([]),
        ports: Object.freeze([]),
        acquiredAt: new Date().toISOString(),
        queueWaitMs: 0,
        resource: null,
        reservationDescriptor: null,
        release: () => ({ ok: true, alreadyReleased: false, leaseId }),
      };
    },
    snapshot: () => ({ active: [], queued: [] }),
    inFlightCount: () => 0,
    retryFailedAdmissions: () => ({ ok: true, pending: [] }),
    retryFailedReleases: () => ({ ok: true, pending: [] }),
  };
}

function launcherFor({ cacheDir, spawns }) {
  return new TestProcessLauncher({
    scheduler: stubScheduler(),
    resultCache: {
      lookup: (digest, options) => cacheLib.lookup(digest, { ...options, dir: cacheDir }),
      record: (digest, row) => cacheLib.record(digest, row, { dir: cacheDir }),
    },
    // Real children -- the count proves whether a bundle process was started.
    spawnImpl: (...args) => { spawns.push(args[0]); return spawn(...args); },
  });
}

function bundleSpecFor(files, digests, id = 'unit-bundle-0') {
  return {
    bundle: { id, files },
    resources: ['pure'],
    fileTimeoutMs: 30_000,
    cache: { members: Object.fromEntries(files.map((rel, index) => [rel, { eligible: true, digest: digests[index] }])) },
  };
}

function suiteRequest({ root, runName, files, env = {} }) {
  return {
    project: 'ctm',
    rootDir: root,
    runRoot: path.join(root, runName),
    lane: 'unit',
    mode: 'development',
    files,
    // The launcher reads its flags from the run's OWN baseEnv (the runner passes
    // process.env), so a case can turn the bundle-member cache off without
    // mutating the host process.
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    fileTimeoutMs: 30_000,
    processTimeoutMs: 35_000,
    tree: TREE,
    resultPath: path.join(root, `${runName}-results`, 'result.json'),
  };
}

function cacheRowsIn(cacheDir) {
  const rows = [];
  for (const shard of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!shard.isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(cacheDir, shard.name))) {
      if (!name.endsWith('.json')) continue;
      rows.push(JSON.parse(fs.readFileSync(path.join(cacheDir, shard.name, name), 'utf8')));
    }
  }
  return rows;
}

test('a clean 3-member bundle records each member under its own digest, and a second run serves all three as CACHED with no bundle spawned', async (t) => {
  const files = ['tests/bca.test.js', 'tests/bcb.test.js', 'tests/bcc.test.js'];
  const digests = ['1', '2', '3'].map(digestFor);
  const root = writeFixture(t, Object.fromEntries(files.map((rel, index) => [rel, passingMember(`member ${index}`)])));
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });

  const first = await launcher.runSuite(suiteRequest({ root, runName: 'run1', files: [bundleSpecFor(files, digests)] }));
  assert.deepEqual(first.tests.map((row) => row.file), files, 'every member reports exactly one row');
  assert.deepEqual(first.tests.map((row) => row.verdict), ['PASS', 'PASS', 'PASS']);
  assert.deepEqual(first.tests.map((row) => row.cacheDecision), ['bundle', 'bundle', 'bundle'],
    'a bundled member still reports its provenance, not a phantom hit');
  assert.equal(spawns.length, 1, 'one bundle child ran the three members');

  const rows = cacheRowsIn(cacheDir);
  assert.deepEqual(rows.map((row) => row.inputDigest).sort(), [...digests].sort(),
    'three cache records, each under its own member digest');
  assert.deepEqual(rows.map((row) => row.file).sort(), [...files].sort(), 'each record names its own member');
  assert.deepEqual(rows.map((row) => row.verdict), ['PASS', 'PASS', 'PASS']);
  assert.equal(new Set(rows.map((row) => row.receiptPath)).size, 1,
    'the three records share the one clean per-bundle evidence receipt');
  const evidence = JSON.parse(fs.readFileSync(rows[0].receiptPath, 'utf8'));
  assert.equal(evidence.verdict, 'PASS');
  assert.equal(evidence.tree, TREE);
  for (const [index, row] of evidence.tests.entries()) {
    assert.equal(row.file, files[index]);
    assert.equal(row.digest, digests[index], 'the source row carries its own input digest binding');
    assert.deepEqual(validateCacheSourceRow(row, { file: row.file, digest: row.digest }), { ok: true, errors: [] },
      'the recorded source row is valid cache evidence in its own right');
    assert.equal(row.attempts[0].bundle, undefined, 'a bundle-attributed row is never cache source evidence');
    assert.equal(fs.existsSync(row.attempts[0].outputPath), true, 'the real bundle output artifact is retained as evidence');
  }

  const second = await launcher.runSuite(suiteRequest({ root, runName: 'run2', files: [bundleSpecFor(files, digests)] }));
  assert.deepEqual(second.tests.map((row) => row.file).sort(), [...files].sort());
  for (const row of second.tests) {
    assert.equal(row.verdict, 'CACHED', `${row.file} must be served from the cache`);
    assert.equal(row.cacheDecision, 'hit');
    assert.equal(row.attempts.length, 1);
    assert.equal(row.attempts[0].attempt, 0);
    assert.equal(row.attempts[0].cached, true);
  }
  assert.equal(spawns.length, 1, 'the second run spawned no bundle child for the three cached members');
});

test('a bundle is formed only from the members the cache did not serve', async (t) => {
  const files = ['tests/partial-a.test.js', 'tests/partial-b.test.js', 'tests/partial-c.test.js'];
  const digests = ['4', '5', '6'].map(digestFor);
  const root = writeFixture(t, Object.fromEntries(files.map((rel, index) => [rel, passingMember(`partial ${index}`)])));
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });

  // Run 1 records only the first two members (the third is simply not eligible
  // yet), proving the annotation is per member.
  const first = await launcher.runSuite(suiteRequest({
    root,
    runName: 'partial1',
    files: [{
      ...bundleSpecFor(files, digests),
      cache: { members: Object.fromEntries(files.slice(0, 2).map((rel, index) => [rel, { eligible: true, digest: digests[index] }])) },
    }],
  }));
  assert.deepEqual(first.tests.map((row) => row.verdict), ['PASS', 'PASS', 'PASS']);
  assert.deepEqual(cacheRowsIn(cacheDir).map((row) => row.file).sort(), files.slice(0, 2).sort());

  // Run 2: two members are served, the third is bundled -- and the bundle that
  // runs really is the one-member remainder.
  const second = await launcher.runSuite(suiteRequest({ root, runName: 'partial2', files: [bundleSpecFor(files, digests)] }));
  assert.deepEqual(second.tests.map((row) => row.file), files, 'all three members still report a row');
  const byFile = new Map(second.tests.map((row) => [row.file, row]));
  assert.deepEqual(files.slice(0, 2).map((rel) => byFile.get(rel).verdict), ['CACHED', 'CACHED']);
  assert.equal(byFile.get(files[2]).verdict, 'PASS', 'the remaining member really ran');
  assert.equal(byFile.get(files[2]).cacheDecision, 'bundle');
  assert.equal(spawns.length, 2, 'run 1 spawned its bundle, run 2 spawned only the remaining member\'s bundle');
  const manifests = fs.readdirSync(path.join(root, 'partial2', 'bundles'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'partial2', 'bundles', manifests[0]), 'utf8'));
  assert.deepEqual(manifest.files, [files[2]], 'the second run bundled only the member the cache did not serve');
});

test('a bundle that printed TEST_BUNDLE_CLEANUP_FAILED records nothing', async (t) => {
  const files = ['tests/leak-a.test.js', 'tests/leak-b.test.js'];
  const digests = ['7', '8'].map(digestFor);
  const root = writeFixture(t, { [files[0]]: passingMember('clean'), [files[1]]: leakyMember('leaky') });
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });

  const result = await launcher.runSuite(suiteRequest({ root, runName: 'leak', files: [bundleSpecFor(files, digests)] }));
  // The bundle child reported every member, then its own leak backstop ended it with
  // exit 86 (the ref'd timer the second member leaves); the FAIL members go on through
  // the existing single-file rerun path.
  assert.ok(spawns.length >= 1, 'the bundle child really ran');
  assert.equal(fs.existsSync(cacheDir), false, 'a cleanup failure records nothing for any member');
  assert.deepEqual(result.tests.map((row) => row.cacheDecision), ['bundle', 'bundle']);
  assert.ok(result.tests.every((row) => row.verdict !== 'CACHED'));
  // A genuine leftover is still marked as the bundle cleanup failure the forced exit
  // reported -- the launcher's half of the contract (the child's half, that a settling
  // fs request is not a leftover, lives in tests/test-bundle-entry.test.js).
  for (const row of result.tests) {
    assert.equal(row.verdict, 'FAIL', `${row.file} is a FAIL row`);
    assert.ok(row.reasons.includes(CLEANUP_FAILURE_REASON), `${row.file} names the bundle forced-exit cleanup failure`);
  }
});

test('a bundle child that reported a leftover and exited 86 marks every member a cleanup failure', async (t) => {
  const files = ['tests/mixed-a.test.js', 'tests/mixed-b.test.js'];
  const digests = ['f', 'g'].map(digestFor);
  // The launcher takes the child's own report/exit as the bundle verdict and does not
  // re-judge the payload (the child is the only place that can tell a settling fs request
  // from one that never settles -- see tools/test-bundle-entry.js), so a genuine leftover
  // still fails every member.
  const root = writeFixture(t, Object.fromEntries(files.map((rel) => [rel, reportingMember(rel, { Timeout: 1 })])));
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });

  const result = await launcher.runSuite(suiteRequest({ root, runName: 'mixed-cleanup', files: [bundleSpecFor(files, digests)] }));
  assert.equal(result.tests.length, files.length);
  for (const row of result.tests) {
    assert.equal(row.verdict, 'FAIL', `${row.file} is a FAIL row`);
    assert.ok(row.reasons.includes(CLEANUP_FAILURE_REASON), `${row.file} names the bundle forced-exit cleanup failure`);
  }
  assert.equal(fs.existsSync(cacheDir), false, 'a reported leftover is a cleanup failure: nothing is recorded');
});

test('a bundle whose member FAILED records nothing for any member', async (t) => {
  const files = ['tests/mix-a.test.js', 'tests/mix-b.test.js'];
  const digests = ['9', 'a'].map((value) => digestFor(value));
  const root = writeFixture(t, { [files[0]]: passingMember('clean'), [files[1]]: failingMember('broken') });
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });

  const result = await launcher.runSuite(suiteRequest({ root, runName: 'mix', files: [bundleSpecFor(files, digests)] }));
  const byFile = new Map(result.tests.map((row) => [row.file, row]));
  assert.equal(byFile.get(files[0]).verdict, 'PASS', 'the clean sibling still passes');
  assert.equal(byFile.get(files[1]).verdict, 'FAIL', 'the failing member is a FAIL row');
  assert.equal(fs.existsSync(cacheDir), false, 'a bundle FAIL records nothing for any member');
});

test('an incomplete member plan records nothing', async (t) => {
  const files = ['tests/partial-plan-a.test.js', 'tests/partial-plan-b.test.js'];
  const digests = ['b', 'c'].map(digestFor);
  const root = writeFixture(t, { [files[0]]: passingMember('first'), [files[1]]: exitsMember('second') });
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });

  await launcher.runSuite(suiteRequest({ root, runName: 'partial-plan', files: [bundleSpecFor(files, digests)] }));
  assert.equal(fs.existsSync(cacheDir), false, 'an incomplete bundle plan records nothing for any member');
});

test('CTM_TEST_CACHE_BUNDLE_MEMBERS=0 keeps today\'s behaviour (no lookups, no records)', async (t) => {
  const files = ['tests/off-a.test.js', 'tests/off-b.test.js', 'tests/off-c.test.js'];
  const digests = ['d', 'e', 'f'].map(digestFor);
  const root = writeFixture(t, Object.fromEntries(files.map((rel, index) => [rel, passingMember(`off ${index}`)])));
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });
  const off = { [FLAG]: '0' };

  const first = await launcher.runSuite(suiteRequest({ root, runName: 'off1', files: [bundleSpecFor(files, digests)], env: off }));
  assert.deepEqual(first.tests.map((row) => row.verdict), ['PASS', 'PASS', 'PASS']);
  assert.deepEqual(first.tests.map((row) => row.cacheDecision), ['bundle', 'bundle', 'bundle']);
  assert.equal(fs.existsSync(cacheDir), false, 'the flag at 0 writes no cache record');

  const second = await launcher.runSuite(suiteRequest({ root, runName: 'off2', files: [bundleSpecFor(files, digests)], env: off }));
  assert.ok(second.tests.every((row) => row.verdict === 'PASS'), 'with the flag at 0 nothing is served from the cache');
  assert.equal(spawns.length, 2, 'both runs really bundled their members');

  // The SAME world with the flag back at its default records, so the flag is the
  // only difference between the two runs.
  const third = await launcher.runSuite(suiteRequest({ root, runName: 'off3', files: [bundleSpecFor(files, digests)] }));
  assert.deepEqual(third.tests.map((row) => row.verdict), ['PASS', 'PASS', 'PASS']);
  assert.deepEqual(cacheRowsIn(cacheDir).map((row) => row.file).sort(), [...files].sort(),
    'the default (flag ON) records all three members of the same clean bundle');
});

test('a member served from cache is never recorded again, and its row keeps the served evidence', async (t) => {
  const files = ['tests/repeat-a.test.js', 'tests/repeat-b.test.js'];
  const digests = ['0', '1'].map((value) => digestFor(value));
  const root = writeFixture(t, Object.fromEntries(files.map((rel, index) => [rel, passingMember(`repeat ${index}`)])));
  const cacheDir = path.join(root, 'private-cache');
  const spawns = [];
  const launcher = launcherFor({ cacheDir, spawns });

  await launcher.runSuite(suiteRequest({ root, runName: 'repeat1', files: [bundleSpecFor(files, digests)] }));
  const recorded = cacheRowsIn(cacheDir);
  assert.equal(recorded.length, 2);
  const sourceReceipts = recorded.map((row) => row.receiptPath).sort();

  const second = await launcher.runSuite(suiteRequest({ root, runName: 'repeat2', files: [bundleSpecFor(files, digests)] }));
  assert.equal(spawns.length, 1, 'the cached run spawned nothing');
  assert.deepEqual(cacheRowsIn(cacheDir).map((row) => row.receiptPath).sort(), sourceReceipts,
    'serving a member never rewrites its cache record');
  for (const row of second.tests) {
    assert.equal(row.verdict, 'CACHED');
    assert.match(row.reasons[0], /^cache hit: digest [a-f0-9]{64} recorded at /);
  }
});
