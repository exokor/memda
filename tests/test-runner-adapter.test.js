'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  deriveFileSpec,
  extractFailureMessage,
  groupLimit,
  inferLane,
  normalizeFailureText,
  planBundles,
  runProjectTestFiles,
  legacyAttemptVerdict,
  shadowCompareAttemptVerdict,
  printResult,
} = require('../tools/test-runner-adapter');
const { waitFor } = require('../tools/wait-for');
const {
  classifyAttempt,
  hasCompleteTapSummary,
  TestProcessLauncher,
} = require('../tools/test-process-launcher');
const flakyLedgerLib = require('../tools/flaky-ledger-lib');
const flakyReport = require('../tools/flaky-report');
const { buildLedgerRecords } = flakyLedgerLib;
const quarantineLib = require('../tools/quarantine-lib');
const { classifyProject } = require('../tools/classify-test-groups');
const { projectDirs } = require('../tools/lib-repo-layout.js');

// The CTM project's directory as THIS tree spells it, taken from the layout table rather than
// spelled as a literal.
const CTM_PROJECT = projectDirs().ctm;

// ONE file-level temp root, removed in after(). Every fixture tree and the
// per-call adapter cache file live INSIDE it, so a run adds a single $TMPDIR entry -- and the
// `adapter-cache-graph-*.json` file (the one producer here with no per-test cleanup) is removed
// with the root instead of accumulating one per annotateOne() call.
let tempRoot;
test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-'));
});
test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// Flaky, starved and harness events all land in ONE store file; harness rows
// carry cause 'infra'. These split it the way the old two-file layout did.
function storeRows(storePath) {
  return fs.existsSync(storePath)
    ? fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
}
const infraRows = (storePath) => storeRows(storePath).filter((row) => row.cause === 'infra');
const flakeRows = (storePath) => storeRows(storePath).filter((row) => row.cause !== 'infra');

test('resource derivation translates legacy groups into explicit fixture tokens', () => {
  const groupsConfig = {
    groups: {},
    membership: {
      'tests/server.test.js': ['spawns-server'],
      'tests/db.test.js': ['real-sqlite'],
      'tests/process.test.js': ['child-process', 'real-timers'],
    },
  };
  assert.deepEqual(
    deriveFileSpec({ project: 'ctm', file: 'tests/plain.test.js', groupsConfig, attempts: 2 }),
    {
      file: 'tests/plain.test.js',
      attempts: 2,
      resources: ['pure'],
      resource: { cpuSlots: 1, memoryBytes: 512 * 1024 * 1024 },
      networkClass: 'local-only',
      networkAllowlist: [],
      portCount: 0,
      expectedSkips: [],
      runLiveE2e: false,
    },
  );
  assert.deepEqual(
    deriveFileSpec({ project: 'ctm', file: 'tests/server.test.js', groupsConfig, attempts: 2 }).resources,
    ['local-server'],
  );
  assert.deepEqual(
    deriveFileSpec({ project: 'memda', file: 'tests/db.test.js', groupsConfig, attempts: 1 }).resources,
    ['filesystem', 'sqlite-writer:memda/tests/db.test.js'],
  );
  assert.deepEqual(
    deriveFileSpec({ project: 'memda', file: 'tests/process.test.js', groupsConfig, attempts: 1 }).resources,
    ['filesystem'],
  );
  const e2e = deriveFileSpec({
    project: 'memda', file: 'tests-e2e/live.test.js', groupsConfig, attempts: 1, runLiveE2e: true,
  });
  assert.deepEqual(e2e.resources, ['platform-service']);
  assert.equal(e2e.networkClass, 'platform-service');
});

test('request-zone helper consumers derive a leased local-server resource from classifier membership', () => {
  const projectRoot = fs.mkdtempSync(path.join(tempRoot, 'runner-request-zone-'));
  try {
    const helperDir = path.join(projectRoot, 'tests', 'helpers');
    const integrationDir = path.join(projectRoot, 'tests-integration');
    fs.mkdirSync(helperDir, { recursive: true });
    fs.mkdirSync(integrationDir, { recursive: true });
    fs.writeFileSync(path.join(helperDir, 'request-zone-server.js'), 'module.exports = {}\n');
    fs.writeFileSync(path.join(integrationDir, 'request-zone-conformance.test.js'), "require('../tests/helpers/request-zone-server');\n");
    fs.writeFileSync(path.join(integrationDir, 'request-zone-kill-switch.test.js'), "require('../tests/helpers/request-zone-server');\n");
    const groupsConfig = { groups: {}, membership: classifyProject(projectRoot) };

    for (const file of ['tests-integration/request-zone-conformance.test.js', 'tests-integration/request-zone-kill-switch.test.js']) {
      const spec = deriveFileSpec({ project: 'ctm', projectRoot, file, groupsConfig });
      assert.deepEqual(spec.resources, ['local-server'], file);
      assert.equal(spec.portCount, 1, file);
      assert.equal(spec.resource.cpuSlots, 2, file);
      assert.equal(spec.resource.memoryBytes, 1536 * 1024 * 1024, file);
    }
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

// Confirms `fileSpec.resources` -- the
// EXACT field name the cache-eligibility computation in
// tools/test-runner-adapter.js's runProjectTestFiles reads (`resourceClass:
// fileSpec.resources || []`) -- is the real field deriveFileSpec sets, using
// the SAME groupsConfig fixture shape as the test directly above. Without
// this, a mismatched field name would silently pass `[]` to
// tools/test-result-cache.js's eligible(), which treats an empty resource
// vector as eligible -- a sqlite-writer/platform-service/browser file would
// never actually be excluded, silently defeating the eligibility rule.
test('a fileSpec carrying sqlite-writer:<...> is INeligible for the green-result cache via its real .resources field', () => {
  const resultCache = require('../tools/test-result-cache');
  const groupsConfig = { groups: {}, membership: { 'tests/db.test.js': ['real-sqlite'] } };
  const spec = deriveFileSpec({ project: 'memda', file: 'tests/db.test.js', groupsConfig, attempts: 1 });
  assert.deepEqual(spec.resources, ['filesystem', 'sqlite-writer:memda/tests/db.test.js']);
  assert.equal(
    resultCache.eligible('tests/db.test.js', { tier: 'unit', resourceClass: spec.resources }),
    false,
    'a real sqlite-writer fileSpec must be ineligible through the actual .resources field, not a stubbed shape',
  );
 // Sanity: a pure fileSpec (no groups) IS eligible through the same field.
  const pure = deriveFileSpec({ project: 'memda', file: 'tests/plain.test.js', groupsConfig: { groups: {}, membership: {} }, attempts: 1 });
  assert.deepEqual(pure.resources, ['pure']);
  assert.equal(resultCache.eligible('tests/plain.test.js', { tier: 'unit', resourceClass: pure.resources }), true);
});

test('only tests-slow/ and live e2e take the exclusive platform-service token; no gate file can opt in', () => {
  const groupsConfig = { groups: {}, membership: {} };
  const spec = (file, extra = {}) => deriveFileSpec({ project: 'ctm', file, groupsConfig, ...extra });
 // A slow-tier soak holds this host-wide token for minutes, so a gate file that took it would hold
 // up every commit gate that selected it.
  assert.equal(spec('tests/timing-budget.test.js').resources.includes('platform-service'), false);
  assert.equal(spec('tests-integration/timing-budget.test.js').resources.includes('platform-service'), false);
  assert.equal(spec('tests-integration/timing-budget.test.js', { resourceSensitiveFiles: new Set(['tests-integration/timing-budget.test.js']) }).resources.includes('platform-service'), false,
    'the retired per-file opt-in is ignored, not honoured');
  assert.deepEqual(spec('tests-slow/soak.test.js').resources, ['platform-service']);
  assert.deepEqual(spec('tests-e2e/live.test.js', { runLiveE2e: true }).resources, ['platform-service']);
  assert.equal(spec('tests-e2e/live.test.js').resources.includes('platform-service'), false);
});

test('lane inference is deterministic and reports mixed selections', () => {
  assert.equal(inferLane(['tests/a.test.js']), 'unit');
  assert.equal(inferLane(['tests-integration/a.test.js']), 'integration');
  assert.equal(inferLane(['tests-e2e/a.test.js']), 'e2e');
  assert.equal(inferLane(['tests/a.test.js', 'tests-integration/a.test.js']), 'mixed');
  for (const component of ['packages/ctm', 'packages/agent', 'packages/installer']) {
    assert.equal(inferLane([`${component}/tests-integration/a.test.js`]), 'integration');
    assert.equal(inferLane([`${component}/tests-e2e/a.test.js`]), 'e2e');
    assert.equal(inferLane([`${component}/tests-slow/a.test.js`]), 'slow');
    assert.equal(inferLane([`${component}/tests/rendering/a.spec.js`]), 'e2e');
    assert.equal(inferLane([`${component}/tests/a.test.js`, `${component}/tests-integration/b.test.js`]), 'mixed');
    assert.equal(inferLane([`/repo/${component}/tests-integration/a.test.js`], '/repo'), 'integration');
  }
});

test('shadow verdict comparison fails closed on semantic drift', () => {
  const pass = {
    verdict: 'PASS', exitCode: 0, timedOut: false, cancelled: false,
    stdout: PASSING_TAP, stderr: '',
    records: [{ name: 'works', ok: true, skip: null }],
    failed: [], quarantined: [], skips: [],
  };
  assert.deepEqual(shadowCompareAttemptVerdict(pass), {
    ok: true, explicit: 'PASS', legacy: 'PASS',
  });
  assert.deepEqual(shadowCompareAttemptVerdict({ ...pass, verdict: 'FAIL' }), {
    ok: false, explicit: 'FAIL', legacy: 'PASS',
  });
});

test('direct legacy verdict refuses a valid root plan with no terminal footer', () => {
  assert.equal(legacyAttemptVerdict({ exitCode: 0, stdout: 'TAP version 13\nok 1 - a\n1..1\n', stderr: '',
    records: [{ name: 'a', ok: true, skip: null }], failed: [], quarantined: [] }), 'FAIL');
});

test('trusted final attribution survives a legitimately retained stdout tail and rejects known invalid completion', () => {
  const receipt = { exitCode: 0, stdout: '# duration_ms 1\n', stderr: '', records: [{ name: 'a', ok: true, skip: null }],
    failed: [], quarantined: [], terminalSummaryComplete: true, tapAttribution: null };
  assert.equal(legacyAttemptVerdict(receipt), 'PASS');
  assert.equal(legacyAttemptVerdict({ ...receipt, tapAttribution: 'no-terminal-summary' }), 'FAIL');
  assert.equal(legacyAttemptVerdict({ ...receipt, terminalSummaryComplete: false }), 'FAIL');
  assert.equal(legacyAttemptVerdict({ ...receipt, bundle: 'observed-bundle', stdout: '    ok 1 - member\n' }), 'PASS', 'derived completed bundle members are not full process TAP');
});

test('cache input policy binds both completion classifier sources and their A4 section files', () => {
  const { digestForTest } = require('../tools/test-input-digest');
  const { listSectionFiles } = require('../tools/lib/a4-virtual');
  const graph = { edges: new Map(), readEdges: new Map() };
  const repoRoot = path.resolve(__dirname, '..');
  const entries = ['tools/test-runner-adapter.js', 'tools/test-process-launcher.js'];
  const sha = new Map([['tests/example.test.js', 'a'.repeat(40)]]);
  const sections = [];
  entries.forEach((file, i) => {
    sha.set(file, String(i + 1).repeat(40));
    const abs = path.join(repoRoot, file);
 // Buffer read: under the gate the A4 test fs hook (tools/lib/a4-test-fs.js) would hand this test
 // the virtual (marker-free) text and the section list would come back empty.
    for (const section of listSectionFiles(fs.readFileSync(abs).toString('utf8'), abs)) {
      const rel = path.relative(repoRoot, section).split(path.sep).join('/');
      sections.push(rel); sha.set(rel, 'e'.repeat(39) + String(sections.length % 10));
    }
  });
  const digest = blobs => digestForTest('tests/example.test.js', { graph, blobShaOf: blobs, component: 'root', assetDigestFor: () => 'asset', tier: 'unit', fileTimeoutMs: 60000 });
  const before = digest(sha);
  for (const file of [...entries, ...sections]) {
    const changed = new Map(sha); changed.set(file, 'd'.repeat(40));
    assert.notEqual(digest(changed).digest, before.digest, `${file} change invalidates older acceptance policy`);
  }
});

test('toolchainEntrySha: unsplit entry equals its blob sha; a section file edit changes a split entry identity', () => {
  const { toolchainEntrySha } = require('../tools/test-input-digest');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolchain-entry-sha-'));
  try {
    fs.mkdirSync(path.join(root, 'tools/entry'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tools/plain.js'), 'module.exports = {};\n');
    fs.writeFileSync(path.join(root, 'tools/split.js'), "'use strict';\n// @a4-moved part -> ./split/part\n");
    const shas = new Map([['tools/plain.js', 'p'.repeat(40)], ['tools/split.js', 's'.repeat(40)], ['tools/split/part.js', 'a'.repeat(40)]]);
    const idOf = (rel) => toolchainEntrySha(rel, { rootDir: root, shaOf: (r) => shas.get(r) || '' });
    assert.equal(idOf('tools/plain.js'), 'p'.repeat(40), 'unsplit entry reduces to its blob sha');
    const before = idOf('tools/split.js');
    assert.notEqual(before, 's'.repeat(40));
    shas.set('tools/split/part.js', 'b'.repeat(40));
    assert.notEqual(idOf('tools/split.js'), before, 'editing a section file changes the entry identity');
    shas.delete('tools/split/part.js');
    assert.equal(idOf('tools/split.js'), '', 'unknown section sha makes the identity unknown');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('post-summary exit stalls preserve complete TAP but never bless partial output', () => {
  const complete = [
    'TAP version 13',
    'ok 1 - works',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 12.5',
    '',
  ].join('\n');
  assert.equal(hasCompleteTapSummary(complete), true);
  assert.equal(hasCompleteTapSummary(complete.replace('# duration_ms 12.5\n', '')), false);
  const receipt = classifyAttempt({
    mode: 'development',
    output: complete,
    exitCode: null,
    error: null,
    timedOut: false,
    terminalExitStall: true,
    file: '/tmp/tests/pass.test.js',
    rootDir: '/tmp',
    quarantineIndex: null,
  });
  assert.equal(receipt.verdict, 'PASS');
  assert.deepEqual(shadowCompareAttemptVerdict({
    ...receipt,
    stdout: complete,
    stderr: '',
    exitCode: null,
    terminalExitStall: true,
  }), { ok: true, explicit: 'PASS', legacy: 'PASS' });
  assert.equal(classifyAttempt({
    mode: 'development',
    output: complete.replace('# duration_ms 12.5\n', ''),
    exitCode: null,
    error: null,
    timedOut: false,
    terminalExitStall: true,
    file: '/tmp/tests/partial.test.js',
    rootDir: '/tmp',
    quarantineIndex: null,
  }).verdict, 'FAIL');
  assert.equal(classifyAttempt({
    mode: 'development',
    output: complete.replace('ok 1', 'not ok 1').replace('# pass 1', '# pass 0').replace('# fail 0', '# fail 1'),
    exitCode: null,
    error: null,
    timedOut: false,
    terminalExitStall: true,
    file: '/tmp/tests/fail.test.js',
    rootDir: '/tmp',
    quarantineIndex: null,
  }).verdict, 'FAIL');
});

// A named group with ZERO membership globs mapping to it (here: `empty`)
// must not participate in the Math.min() that derives the effective resource
// limit -- it is stale config, not a real contention group.

test('planBundles caps pure bundles by member count and estimated memory without dropping files', () => {
  const files = Array.from({ length: 70 }, (_, index) => `tests/pure-${String(index).padStart(3, '0')}.test.js`);
  const plan = planBundles(files, { bundleCount: 1, maxBundleMembers: 32, bundleBaseMemoryBytes: 100, pureFileMemoryBytes: 10, maxBundleMemoryBytes: 1_000 });
  assert.equal(plan.singles.length, 0);
  assert.deepEqual(plan.bundles.map(bundle => bundle.files.length), [32, 32, 6]);
  assert.deepEqual(plan.bundles.flatMap(bundle => bundle.files).sort(), files);
});
test('groupLimit ignores a memberless group', () => {
  const groupsConfig = {
    groups: { a: { maxConcurrent: 4 }, b: { maxConcurrent: 4 }, empty: { maxConcurrent: 2 } },
    membership: {
      'tests/x.test.js': ['a'],
      'tests/y.test.js': ['b'],
    },
  };
  assert.equal(groupLimit(groupsConfig, ['a', 'b', 'empty'], 99), 4);
 // A group that DOES have a member still participates normally.
  assert.equal(groupLimit(groupsConfig, ['a'], 99), 4);
 // No recognized group at all falls back.
  assert.equal(groupLimit(groupsConfig, ['empty'], 99), 99);
});

// failureText normalisation -- digits collapse to 'N', an
// os.tmpdir() path collapses to '<tmp>', and the whole thing is capped at 240 chars.
test('extractFailureMessage reads a multi-line TAP error block scalar, not its `|-` indicator', () => {
  const tap = [
    '    not ok 3 - sweeps in short transactions',
    '      ---',
    '      duration_ms: 12.5',
    "      error: |-",
    '        the span is split into bounded chunks',
    '        ',
    '        9 !== 8',
    "      code: 'ERR_ASSERTION'",
    '      ...',
    '    ok 4 - next test',
  ].join('\n');
  assert.equal(extractFailureMessage(tap, 'sweeps in short transactions'), 'the span is split into bounded chunks 9 !== 8');
  const single = "not ok 1 - t\n  ---\n  error: 'boom'\n  ...\n";
  assert.equal(extractFailureMessage(single, 't'), 'boom');
});

test('normalizeFailureText normalises digits and tmpdir paths', () => {
  const tmp = os.tmpdir();
  const text = `invocation 42 at ${tmp}/marker-777`;
  const normalized = normalizeFailureText(text);
  assert.ok(normalized.includes('<tmp>'), normalized);
  assert.ok(!normalized.includes(tmp), normalized);
  assert.equal(normalized, 'invocation N at <tmp>/marker-N');
  assert.ok(normalizeFailureText('x'.repeat(500)).length <= 240);
});

// buildLedgerRecords must REJECT (throw) an event missing either
// required field -- a caller that lost this information lost the entire point of
// carrying it.
test('buildLedgerRecords rejects an event missing concurrency or failureText', () => {
  const base = { file: 'tests/x.test.js', test: 'flakes', at: new Date().toISOString() };
  assert.throws(
    () => buildLedgerRecords([{ ...base, failureText: 'boom' }], { project: 'ctm', runId: 'r1' }),
    /concurrency/,
  );
  assert.throws(
    () => buildLedgerRecords([{ ...base, concurrency: 3 }], { project: 'ctm', runId: 'r1' }),
    /failureText/,
  );
  const ok = buildLedgerRecords(
    [{ ...base, concurrency: 3, failureText: 'boom', tier: 'unit', hostLoad1m: 1.2 }],
    { project: 'ctm', runId: 'r1' },
  );
  assert.equal(ok.length, 1);
  assert.equal(ok[0].concurrency, 3);
  assert.equal(ok[0].failureText, 'boom');
  assert.equal(ok[0].tier, 'unit');
  assert.equal(ok[0].hostLoad1m, 1.2);
});

// planBundles LPT packing + eligibility filters.
test('planBundles: LPT packing with tier median for unknowns, excluded groups -> singles, quarantined file -> single', () => {
  const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/unmeasured.test.js'];
  const timings = {
    'tests/a.test.js': { durationMs: 1000 },
    'tests/b.test.js': { durationMs: 500 },
    'tests/c.test.js': { durationMs: 300 },
 // tests/unmeasured.test.js has no recorded duration -> sorts at the tier median.
  };
  const { bundles, singles } = planBundles(files, { timings, bundleCount: 2 });
  assert.deepEqual(singles, []);
  assert.equal(bundles.length, 2);
  const allBundled = bundles.flatMap((b) => b.files).sort();
  assert.deepEqual(allBundled, [...files].sort());
 // Longest-first, smallest-running-total-first: a(1000) and unmeasured(median=750)
 // never land in the same bucket as both b(500)+c(300)=800 unless LPT balances --
 // assert the packing is at least balanced (max bucket total - min <= max single item).
  const totals = bundles.map((b) => b.files.reduce((sum, rel) => sum + (timings[rel]?.durationMs ?? 750), 0));
  assert.ok(Math.abs(totals[0] - totals[1]) <= 1000, `unbalanced bundles: ${JSON.stringify(totals)}`);

 // process-global / ws-router-singleton membership excludes a file entirely.
  const groupsConfig = {
    groups: {},
    membership: {
      'tests/a.test.js': ['process-global'],
      'tests/b.test.js': ['ws-router-singleton'],
    },
  };
 // With two eligible files and bundleCount 2, LPT would make two 1-file buckets;
 // a 1-file bucket is not a bundle (it runs as a single) -- so pack into ONE.
  const excluded = planBundles(files, { timings, bundleCount: 1, groupsConfig });
  assert.deepEqual(excluded.singles.sort(), ['tests/a.test.js', 'tests/b.test.js']);
  assert.deepEqual(excluded.bundles.flatMap((b) => b.files).sort(), ['tests/c.test.js', 'tests/unmeasured.test.js']);
 // Singleton buckets become singles, never 1-file bundles.
  const singletons = planBundles(files, { timings, bundleCount: 2, groupsConfig });
  assert.deepEqual(singletons.bundles, []);
  assert.deepEqual(singletons.singles.sort(), [...files].sort());

 // A resource-bearing file (spawns-server et al) is not `pure` -> single.
  const resourceGroups = { groups: {}, membership: { 'tests/a.test.js': ['spawns-server'] } };
  const withResources = planBundles(files, { timings, bundleCount: 2, groupsConfig: resourceGroups });
  assert.ok(withResources.singles.includes('tests/a.test.js'));

 // A quarantined file is not eligible either.
  const quarantined = planBundles(files, { timings, bundleCount: 2, quarantinedFiles: new Set(['tests/b.test.js']) });
  assert.ok(quarantined.singles.includes('tests/b.test.js'));

 // Non-unit-tier files (tests-integration/, tests-e2e/, tests/rendering/) are
 // never bundled.
  const mixedTiers = planBundles(['tests/a.test.js', 'tests-integration/x.test.js', 'tests/rendering/y.test.js'], {
    bundleCount: 2,
  });
  assert.ok(mixedTiers.singles.includes('tests-integration/x.test.js'));
  assert.ok(mixedTiers.singles.includes('tests/rendering/y.test.js'));
 // tests/a.test.js is the only eligible file -> a singleton bucket -> a single too.
  assert.ok(mixedTiers.singles.includes('tests/a.test.js'));
  assert.deepEqual(mixedTiers.bundles, []);
});

test('planBundles: bundleCount clamps to the number of eligible files, and zero eligible files returns no bundles', () => {
 // One eligible file: never a 1-file bundle -- it runs as a single.
  const lone = planBundles(['tests/a.test.js'], { bundleCount: 8 });
  assert.deepEqual(lone, { bundles: [], singles: ['tests/a.test.js'] });
 // Two eligible files with bundleCount 8 clamp to ONE bundle of two (a bucket per
 // file would be two singletons, which are singles).
  const two = planBundles(['tests/a.test.js', 'tests/b.test.js'], { bundleCount: 8 });
  assert.equal(two.bundles.length + two.singles.length >= 1, true);
  assert.deepEqual([...two.bundles.flatMap((b) => b.files), ...two.singles].sort(), ['tests/a.test.js', 'tests/b.test.js']);
  const none = planBundles([], { bundleCount: 4 });
  assert.deepEqual(none, { bundles: [], singles: [] });
});

function writeBundleFixtureProject(root) {
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  return testsDir;
}

// A bundle killed at its own
// ceiling with low CPU is starved -- once its members' isolated reruns pass,
// each becomes a `kind: 'starved'` ledger row with `bundle` set, the same
// conversion a starved SINGLE file gets (see the PASS test above).
test('a starved bundle -- passing member reruns produce bundle-tagged starved ledger rows', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'adapter-bundle-starved-'));
  const testsDir = writeBundleFixtureProject(root);
  for (const name of ['member1.test.js', 'member2.test.js']) {
    fs.writeFileSync(path.join(testsDir, name), "const test = require('node:test');\ntest('pure bundle member source fixture', () => {});\n");
  }
  const runRoot = path.join(root, 'run');
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');

  let rerunCount = 0;
  const spawnImpl = (command, args) => {
    const last = args[args.length - 1];
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    if (typeof last === 'string' && last.includes('bundle-entry.js')) {
 // The bundle child itself: never emits anything, killed at its own ceiling.
      child.pid = 555_000;
      let closed = false;
      child.kill = (signal) => {
        if (!closed) { closed = true; process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); }); }
        return true;
      };
      return child;
    }
 // A member's isolated rerun: a clean, quick PASS.
    rerunCount += 1;
    child.pid = 555_100 + rerunCount;
    child.kill = () => true;
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from(PASSING_TAP));
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  };
  const execFileImpl = (file, args, options, callback) => {
    const table = ['PID  PPID PGID TIME     COMMAND', '555000  1  555000  0:00.01  fake starved bundle'].join('\n');
    setImmediate(() => callback(null, table));
    return { on: () => {} };
  };

  try {
    const files = [{
      bundle: { id: 'starved-bundle-0', files: ['tests/member1.test.js', 'tests/member2.test.js'] },
      resources: ['pure'],
      fileTimeoutMs: 5_000,
    }];
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'ctm', projectRoot: root, repoRoot: root, files, concurrency: 1, attempts: 2,
      runRoot, resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      processTimeoutMs: 200,
      spawnImpl, execFileImpl,
      sampleIdleCoresImpl: makeIdleSampler(), // a starved host at the kill, wide open for the rerun wait
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      starvedRerunWaitMs: 5_000,
      tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true,
    });
    for (const rel of ['tests/member1.test.js', 'tests/member2.test.js']) {
      const row = receipt.result.tests.find((r) => r.file === rel);
      assert.equal(row.verdict, 'PASS', `${rel}: starved a1 + PASS a2 -> PASS, never FLAKY`);
      assert.equal(row.starvedFirstAttempt, true);
    }
    assert.equal(receipt.result.starved.length, 2);
 // The BUNDLE process itself timed out (an unattributable bundle-level plan,
 // separate from any per-member classification) -- that still writes its own
 // one bundle-timeout harness row, same as any other invalid bundle plan.
    const harnessLines = infraRows(flakyLedgerPath);
    assert.equal(harnessLines.length, 1);
    assert.equal(harnessLines[0].kind, 'bundle-timeout');
    const ledgerLines = flakeRows(flakyLedgerPath);
    assert.equal(ledgerLines.length, 2);
    for (const line of ledgerLines) {
      assert.equal(line.kind, 'starved');
      assert.equal(line.bundle, 'starved-bundle-0', 'the bundle field is carried through onto the starved ledger row');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('planBundles: with no recorded durations at all (fresh checkout / pre-commit snapshot) files pack by count, never into one giant bundle', () => {
  const files = Array.from({ length: 140 }, (_, i) => `tests/f${String(i).padStart(3, '0')}.test.js`);
  const { bundles, singles } = planBundles(files, { timings: {}, bundleCount: 14 });
  assert.deepEqual(singles, []);
  assert.equal(bundles.length, 14);
  const sizes = bundles.map((b) => b.files.length);
  assert.equal(Math.max(...sizes) - Math.min(...sizes) <= 1, true, `unbalanced: ${sizes.join(',')}`);
});

// Exit-hang instrumentation: a "tests finished, process never exited" hang
// -- every TAP record passed, no plan ever printed, killed at the timeout with no
// diagnostics -- is a DIFFERENT failure shape than a genuine hang mid-test (a
// `not ok` record, or a file with zero TAP records at all). classifyAttempt must
// tell them apart via a new `exitHang` boolean so the ledger/report can surface the
// recurrence distinctly (verdict stays FAIL either way -- a test that
// never started its own plan is not proof of completion).
function tapBlock({ lines, plan = true }) {
  const body = [...lines];
  if (plan) {
    body.push(
      `1..${lines.length}`,
      `# tests ${lines.length}`,
      '# suites 0',
      `# pass ${lines.filter((l) => l.startsWith('ok')).length}`,
      `# fail ${lines.filter((l) => l.startsWith('not ok')).length}`,
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 12.5',
    );
  }
  return `${body.join('\n')}\n`;
}

// A flat 30s post-test-stall grace
// is wrong for the integration (300s) and e2e (900s) file-timeout tiers
// (bin/lib-test-env.js's TIER_FILE_TIMEOUT_MS) -- a server boot or a resume wait
// can legitimately produce more than 30s of TAP silence with nothing wrong.
// When the ctor option was NOT explicitly provided, the effective grace scales
// with the attempt's own fileTimeoutMs: max(30_000, floor(fileTimeoutMs / 2)).
// When it WAS explicitly provided (as every other test in this file does), it
// wins verbatim, independent of fileTimeoutMs.
test('effectivePostTestStallGraceMs is tier-aware unless explicitly overridden', () => {
  const implicit = new TestProcessLauncher();
  assert.equal(implicit.effectivePostTestStallGraceMs(60_000), 30_000, 'unit tier (60s budget) -> 30s floor, unchanged');
  assert.equal(implicit.effectivePostTestStallGraceMs(300_000), 150_000, 'integration tier (300s budget) -> half the budget, 150s');
  assert.equal(implicit.effectivePostTestStallGraceMs(900_000), 450_000, 'e2e tier (900s budget) -> half the budget, 450s');

  const explicit = new TestProcessLauncher({ postTestStallGraceMs: 100 });
  assert.equal(explicit.effectivePostTestStallGraceMs(60_000), 100, 'explicit value wins verbatim at the unit tier');
  assert.equal(explicit.effectivePostTestStallGraceMs(300_000), 100, 'explicit value wins verbatim at the integration tier');
  assert.equal(explicit.effectivePostTestStallGraceMs(900_000), 100, 'explicit value wins verbatim at the e2e tier');
});

test('classifyAttempt: exitHang distinguishes a finished-but-never-exited process from a real hang', () => {
  const allOkNoPlan = tapBlock({ lines: ['ok 1 - a', 'ok 2 - b', 'ok 3 - c'], plan: false });
  const allOkWithPlan = tapBlock({ lines: ['ok 1 - a', 'ok 2 - b', 'ok 3 - c'], plan: true });
  const oneFailedNoPlan = tapBlock({ lines: ['ok 1 - a', 'not ok 2 - b', 'ok 3 - c'], plan: false });

  const timedOutNoPlan = classifyAttempt({
    mode: 'development',
    output: allOkNoPlan,
    exitCode: null,
    error: null,
    timedOut: true,
    file: '/tmp/tests/a.test.js',
    rootDir: '/tmp',
    quarantineIndex: null,
  });
  assert.equal(timedOutNoPlan.exitHang, true);
  assert.equal(timedOutNoPlan.verdict, 'FAIL');

  const timedOutCompletePlan = classifyAttempt({
    mode: 'development',
    output: allOkWithPlan,
    exitCode: null,
    error: null,
    timedOut: true,
    file: '/tmp/tests/b.test.js',
    rootDir: '/tmp',
    quarantineIndex: null,
  });
  assert.equal(timedOutCompletePlan.exitHang, false);
  assert.equal(timedOutCompletePlan.verdict, 'FAIL');

  const timedOutRealFailure = classifyAttempt({
    mode: 'development',
    output: oneFailedNoPlan,
    exitCode: null,
    error: null,
    timedOut: true,
    file: '/tmp/tests/c.test.js',
    rootDir: '/tmp',
    quarantineIndex: null,
  });
  assert.equal(timedOutRealFailure.exitHang, false);
  assert.equal(timedOutRealFailure.verdict, 'FAIL');

  const postTestStallNoPlan = classifyAttempt({
    mode: 'development',
    output: allOkNoPlan,
    exitCode: null,
    error: null,
    timedOut: false,
    postTestStall: true,
    file: '/tmp/tests/d.test.js',
    rootDir: '/tmp',
    quarantineIndex: null,
  });
  assert.equal(postTestStallNoPlan.exitHang, true);
  assert.equal(postTestStallNoPlan.verdict, 'FAIL');
  assert.deepEqual(shadowCompareAttemptVerdict({
    ...postTestStallNoPlan,
    stdout: allOkNoPlan,
    stderr: '',
    exitCode: null,
    terminalExitStall: false,
  }), { ok: true, explicit: 'FAIL', legacy: 'FAIL' });
});

// Note on the repro below: the literal repro --
// `test('leaves a live handle', () => { setInterval(() => {}, 1000); })` run
// through a real `node --test --test-force-exit` child -- does NOT reproduce a
// hang on this sandbox's pinned Node v25.2.1: verified directly (bin/test-fixture.js
// spawn semantics included) that --test-force-exit reliably kills a lingering
// setInterval/Worker/net.Server/IPC-child handle in well under 100ms every time
// tried here. The incidents this instruments are real but rare (not a reliably-forceable
// race), so this test drives the REAL production code (TestProcessLauncher via
// runProjectTestFiles, including fixture/NODE_OPTIONS composition, the ledger, and
// printResult) against a deterministic fake child process (EventEmitter,
// injected via the new `spawnImpl` passthrough) that reproduces the OBSERVABLE
// shape exactly: TAP records print, no plan ever comes, the process does not
// close on its own -- and, on receiving SIGUSR2, writes a fake diagnostic report
// into the real `--report-directory` the launcher composed, proving that wiring
// end to end. The child's `pid` (999999999) is deliberately outside any real
// process id space so `safeKillTree`'s `process.kill(-pid, …)` throws ESRCH and
// falls back to the mock's own `.kill()` -- no real process is ever signaled.
function makeStalledChildFactory({ onAttempt }) {
  let attempt = 0;
  return function spawnImpl(execPath, args, options) {
    attempt += 1;
    const thisAttempt = attempt;
    const child = new EventEmitter();
    child.pid = 999999999;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const behavior = onAttempt(thisAttempt, options);
    child.kill = (signal) => {
      behavior.onSignal?.(signal, child, options);
      return true;
    };
    process.nextTick(() => {
      if (child.exitCode === null && child.signalCode === null) behavior.onSpawned?.(child);
    });
    return child;
  };
}

test('launcher integration: a finished-but-never-exited child is detected as post-test-stall/exit-hang within its grace window, diagnosed via SIGUSR2, and marked FLAKY with an exit-hang ledger event', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-exithang-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'hangs.test.js'), "const test = require('node:test');\ntest('leaves a live handle', () => {});\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
 // An explicit result directory whose own path contains
 // a SPACE. The child's CAPTURE stays the temporary runRoot directory composed
 // into NODE_OPTIONS (asserted below, unchanged); only the DURABLE copy is owned
 // by this result directory.
  const resultPath = path.join(root, 'result dir', 'result.json');
  const timingsPath = path.join(root, 'timings.json');
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');

  const spawnImpl = makeStalledChildFactory({
    onAttempt(attempt, options) {
      if (attempt === 1) {
 // Attempt 1: emits TAP records for two passing tests, never a plan, never
 // closes on its own -- exactly the recorded incident shape.
        return {
          onSpawned(child) {
            child.stdout.emit('data', Buffer.from('TAP version 13\nok 1 - a\nok 2 - b\n'));
          },
          onSignal(signal, child, spawnOptions) {
            if (signal === 'SIGUSR2') {
              const match = /--report-directory=(\S+)/.exec(spawnOptions.env.NODE_OPTIONS || '');
              assert.ok(match, 'launcher must compose --report-directory into the child NODE_OPTIONS');
              fs.mkdirSync(match[1], { recursive: true });
              fs.writeFileSync(path.join(match[1], 'report.json'), JSON.stringify({ libuv: [{ type: 'timer', is_active: true }] }));
            } else if (signal === 'SIGTERM' || signal === 'SIGKILL') {
              process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
            }
          },
        };
      }
 // Attempt 2 (the rerun): a clean, quick, complete run -- this is what makes
 // the file-level verdict FLAKY (fails once, passes on the isolated rerun)
 // instead of a terminal FAIL, matching how any other rerun-flaky file behaves.
      return {
        onSpawned(child) {
          child.stdout.emit('data', Buffer.from([
            'TAP version 13', 'ok 1 - a', 'ok 2 - b', '1..2',
            '# tests 2', '# suites 0', '# pass 2', '# fail 0',
            '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 5.0', '',
          ].join('\n')));
          process.nextTick(() => { child.exitCode = 0; child.emit('close', 0, null); });
        },
        onSignal() {},
      };
    },
  });

  try {
    const receipt = await runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/hangs.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot,
      resultPath,
      timingsPath,
      flakyLedgerPath,
      attempts: 2,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 20_250,
      postTestStallGraceMs: 100,
      reportGraceMs: 100,
      cancelGraceMs: 100,
      spawnImpl,
 // This test is about the exit-hang signal,
 // not starvation -- give the fake pid plenty of CPU so `starved` never
 // fires, keeping this test's own timing/assertions independent of it.
 // The same fake answers both ps shapes: the CPU sampler's (with header) and
 // the kill-time process-tree sampler's (`etime=` columns, no header).
      execFileImpl: (file, args, options, callback) => {
        const tree = args.includes('pid=,ppid=,pgid=,stat=,etime=,command=');
        setImmediate(() => callback(null, tree
          ? '999999999 1 999999999 S 01:00 node --test hangs.test.js\n999999998 999999999 999999999 S 00:42 git status --porcelain\n5 1 5 S 10:00 unrelated\n'
          : 'PID  PPID PGID TIME     COMMAND\n999999999 1 999999999 1:00:00.00 fake\n'));
        return { on: () => {} };
      },
      sampleIdleCoresImpl: async () => 8, // never read the real host's idle level
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      quiet: true,
    });
    const testRow = receipt.result.tests[0];
    const attempt = testRow.attempts[0];
    assert.ok(Array.isArray(attempt.processTreeAtKill) && attempt.processTreeAtKill.length > 0, 'the kill-time process tree must be captured');
    assert.ok(attempt.processTreeAtKill.some((row) => row.pid === 999999999), 'the tree must contain the hung child');
    assert.equal(attempt.processTreeAtKill.some((row) => row.pid === 5), false, 'rows outside the child group are filtered out');
    assert.equal(attempt.postTestStall, true, 'attempt should be flagged postTestStall');
    assert.equal(attempt.exitHang, true, 'attempt should be flagged exitHang');
 // timedOut false with postTestStall true is the proof that the stall path, not the process timeout, ended it.
    assert.equal(attempt.timedOut, false, 'the post-test-stall path fires before the process timeout');
    assert.ok(Array.isArray(attempt.diagnosticReports) && attempt.diagnosticReports.length >= 1, 'expected at least one SIGUSR2 diagnostic report');
    const reportRelPath = attempt.diagnosticReports[0];
 // An EXPLICIT resultPath makes the reports
 // children of that result's OWN published evidence owner (the returned
 // `cacheEvidenceRoot`, i.e. the real outputRoot -- not merely its `.output`
 // parent), recorded as ABSOLUTE paths (the result survives this checkout); they
 // must still NOT live under runRoot (run-test-suite.js rmSync's that whole tree
 // at process exit -- a path pointing there would evaporate before anyone reads
 // it). The legacy project-relative form is covered by its own launcher case.
    const owner = receipt.result.cacheEvidenceRoot;
    assert.equal(typeof owner, 'string', `the receipt must publish the owner it wrote its diagnostics under, got ${JSON.stringify(owner)}`);
    assert.equal(path.isAbsolute(owner), true, `the published evidence owner must be absolute, got ${owner}`);
    assert.equal(path.isAbsolute(reportRelPath), true, `diagnosticReports entries for an explicit result must be absolute, got ${reportRelPath}`);
    assert.ok(reportRelPath.startsWith(owner + path.sep),
      `expected a path inside the result's own evidence owner (${owner}), got ${reportRelPath}`);
 // The spaced result parent must really be the owner this case exercises.
    assert.ok(owner.includes('result dir'), `expected a SPACED result parent, got ${owner}`);
    assert.notEqual(owner, path.join(path.dirname(resultPath), '.output'),
      `the owner is the suite's own .output/<suiteId> root, never that root's parent: ${owner}`);
 // The reports/<suiteId>-<pid>/ directory carries THIS process's pid --
 // two processes (this project's own unit lane overlapping its changed lane)
 // must never collide on the same reports directory.
    const reportSegments = path.relative(owner, reportRelPath).split(path.sep);
    assert.equal(reportSegments[0], 'reports', `expected a reports/ leaf directly under the suite owner, got ${reportRelPath}`);
    assert.match(reportSegments[1], new RegExp(`-${process.pid}$`),
      `expected the reports dir to end with -${process.pid}, got ${reportSegments[1]}`);
    const reportAbsPath = reportRelPath;
    assert.equal(path.relative(runRoot, reportAbsPath).startsWith('..'), true, 'diagnostic report must not live under runRoot');
    assert.ok(fs.existsSync(reportAbsPath), `expected the persisted report to exist at ${reportAbsPath} after runProjectTestFiles resolves`);
    const reportJson = JSON.parse(fs.readFileSync(reportAbsPath, 'utf8'));
    assert.ok(Array.isArray(reportJson.libuv), 'diagnostic report should include a libuv handle list');
    assert.ok(attempt.hostLoad && attempt.hostLoad.availableParallelism >= 1);
    assert.equal(attempt.verdict, 'FAIL', 'a postTestStall attempt is FAIL even though every TAP record so far was ok');

    assert.equal(testRow.verdict, 'FLAKY', 'attempt 1 exit-hang FAIL, attempt 2 clean PASS -> file-level FLAKY, same as any other rerun-flaky file');
    assert.equal(receipt.result.flaky.length, 1);
    assert.equal(receipt.result.flaky[0].test, '(exit-hang)');

    const ledgerLines = flakeRows(flakyLedgerPath).map((row) => JSON.stringify(row));
    assert.equal(ledgerLines.length, 1);
    const ledgerEvent = JSON.parse(ledgerLines[0]);
    assert.equal(ledgerEvent.kind, 'exit-hang');
    assert.equal(ledgerEvent.test, '(exit-hang)');
    assert.ok(ledgerEvent.processTreeAtKill.some((row) => row.pid === 999999999), 'the store record carries the process tree');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- Runner-fix: a quarantine entry for the synthetic
// '(exit-hang)'/'(file)' names must be honored by the flaky-recurrence block --
// the ledger row is still appended (evidence), only the recurrence-block verdict
// is replaced by a visible QUARANTINED (release mode still forbids acceptance).
// Reuses the launcher-integration fake-child shape (attempt 1 post-test-stall/exit-hang, attempt 2 a
// clean pass) plus a variant with zero TAP records for the '(file)' case.
function makeCleanChildFactory() {
  return function spawnImpl() {
    const child = new EventEmitter();
    child.pid = 999999999;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from([
        'TAP version 13', 'ok 1 - a', 'ok 2 - b', '1..2',
        '# tests 2', '# suites 0', '# pass 2', '# fail 0',
        '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 5.0', '',
      ].join('\n')));
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  };
}

async function runSyntheticQuarantineCase({
  quarantineEntries = [],
  priorLedgerRows = [],
  mode = 'development',
  hangsAllRecords = false,
  cleanRun = false,
  firstOutput,
  fileTimeoutMs = 20_000,
  processTimeoutMs = fileTimeoutMs + 250,
  streaksSeed = null,
  disposition = null,
} = {}) {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-synthetic-q-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'hangs.test.js'), "const test = require('node:test');\ntest('leaves a live handle', () => {});\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: quarantineEntries }));
  const resultPath = path.join(root, 'result.json');
  const timingsPath = path.join(root, 'timings.json');
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  const streaksPath = path.join(root, 'quarantine-streaks.json');
  if (priorLedgerRows.length) {
    fs.writeFileSync(flakyLedgerPath, `${priorLedgerRows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  }
  if (streaksSeed) fs.writeFileSync(streaksPath, JSON.stringify(streaksSeed));
  let planPath;
  if (disposition) {
    planPath = path.join(root, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify({ dispositions: [{ file: 'tests/hangs.test.js', disposition }] }));
  }

  const spawnImpl = cleanRun ? makeCleanChildFactory() : makeStalledChildFactory({
    onAttempt(attempt) {
      if (attempt === 1) {
        return {
          onSpawned(child) {
            if (firstOutput !== undefined) {
              child.stdout.emit('data', Buffer.from(firstOutput));
              process.nextTick(() => { child.exitCode = 0; child.emit('close', 0, null); });
              return;
            }
            if (!hangsAllRecords) {
              child.stdout.emit('data', Buffer.from('TAP version 13\nok 1 - a\nok 2 - b\n'));
            }
          },
          onSignal(signal, child, spawnOptions) {
            if (signal === 'SIGUSR2') {
              const match = /--report-directory=(\S+)/.exec(spawnOptions.env.NODE_OPTIONS || '');
              if (match) {
                fs.mkdirSync(match[1], { recursive: true });
                fs.writeFileSync(path.join(match[1], 'report.json'), JSON.stringify({ libuv: [{ type: 'timer', is_active: true }] }));
              }
            } else if (signal === 'SIGTERM' || signal === 'SIGKILL') {
              process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
            }
          },
        };
      }
      return {
        onSpawned(child) {
          child.stdout.emit('data', Buffer.from([
            'TAP version 13', 'ok 1 - a', 'ok 2 - b', '1..2',
            '# tests 2', '# suites 0', '# pass 2', '# fail 0',
            '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 5.0', '',
          ].join('\n')));
          process.nextTick(() => { child.exitCode = 0; child.emit('close', 0, null); });
        },
        onSignal() {},
      };
    },
  });

  const receipt = await runProjectTestFiles({
    noBroker: true,
    project: 'ctm',
    projectRoot: root,
    repoRoot: root,
    files: ['tests/hangs.test.js'],
    concurrency: 1,
    mode,
    runRoot,
    resultPath,
    timingsPath,
    flakyLedgerPath,
    streaksPath,
    planPath,
    attempts: cleanRun ? 1 : 2,
    tree: 'a'.repeat(40),
    baseEnv: { PATH: process.env.PATH },
    fileTimeoutMs,
    processTimeoutMs,
    postTestStallGraceMs: 100,
    reportGraceMs: 100,
    cancelGraceMs: 100,
    spawnImpl,
    execFileImpl: (file, args, options, callback) => {
      setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n999999999 1 999999999 1:00:00.00 fake\n'));
      return { on: () => {} };
    },
    sampleIdleCoresImpl: async () => 8,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
 // printResult runs SYNCHRONOUSLY, right here,
 // never inside the async runProjectTestFiles call above -- monkey-patching
 // process.stdout/stderr across a long multi-tick async operation (spawns,
 // timers, SIGUSR2 grace windows) races node:test's OWN internal reporter,
 // which also writes to process.stdout and can get its flush intercepted by
 // a sibling test's patched write, corrupting both tests' captured output.
 // `quiet: true` here + a narrow synchronous printResult call below avoids
 // that entirely: the mock's lifetime is one synchronous function call.
    quiet: true,
  });
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  let captured = '';
  process.stdout.write = (chunk, ...rest) => {
    captured += chunk;
    return originalStdoutWrite.call(process.stdout, chunk, ...rest);
  };
  process.stderr.write = (chunk, ...rest) => {
    captured += chunk;
    return originalStderrWrite.call(process.stderr, chunk, ...rest);
  };
  try {
    printResult('ctm', receipt.result);
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  }
  return { root, receipt, captured, flakyLedgerPath, streaksPath };
}

function priorExitHangRow({ test: testName = '(exit-hang)', daysAgo = 1, runId = 'prior-run-1' } = {}) {
  const ts = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  return {
    ts, project: 'ctm', file: 'tests/hangs.test.js', test: testName, run_id: runId, attempt: 1,
    kind: testName === '(file)' ? 'flaky' : 'exit-hang',
    firstAttemptError: 'prior seeded row', firstFailure: 'prior seeded row', failureText: 'prior seeded row',
    concurrency: 0, tier: null, bundle: null, hostLoad1m: null, hostIdleCores: null, foreignTestProcs: null, brokerSlots: null,
    ...(testName === '(exit-hang)' ? { exitHang: true } : {}),
  };
}

function quarantineEntryFor(testName, overrides = {}) {
  const now = new Date();
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  return {
    file: 'tests/hangs.test.js', test: testName, evidence: 'bash tools/deflake.sh tests/hangs.test.js -- 3/3 hangs',
    owner: 'example', created: now.toISOString(), expires, ...overrides,
  };
}

for (const quarantined of [false, true]) {
  test(`incomplete exit0 report cannot be laundered through rerun${quarantined ? ' or a matched quarantine' : ''}`, async () => {
    const { receipt, root, flakyLedgerPath } = await runSyntheticQuarantineCase({
      firstOutput: `TAP version 13\n${quarantined ? 'not ok' : 'ok'} 1 - a\n1..1\n`,
      quarantineEntries: quarantined ? [quarantineEntryFor('a')] : [],
    });
    try {
      const row = receipt.result.tests[0];
      assert.equal(row.attempts.length, 2, 'invalid completion must take the existing diagnostic failure path');
      assert.equal(row.attempts[0].verdict, 'FAIL');
      assert.notEqual(row.attempts[0].tapAttribution, null);
      assert.equal(row.attempts[1].verdict, 'PASS');
      assert.equal(row.verdict, 'FAIL', 'later success cannot qualify the original integrity failure');
      assert.equal(receipt.exitCode, 1);
      assert.equal(flakeRows(flakyLedgerPath).length, 0);
      assert.equal(infraRows(flakyLedgerPath).length, 1, 'existing harness evidence records the defect');
      if (quarantined) assert.ok(row.attempts[0].quarantined.some(entry => entry.test === 'a'), 'preserve attributed quarantine diagnostics');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('quarantined exit-hang is honoured at attempt 1: QUARANTINED, exit 0, no diagnostic rerun', async () => {
  const { receipt, root, flakyLedgerPath } = await runSyntheticQuarantineCase({
    quarantineEntries: [quarantineEntryFor('(exit-hang)')],
    priorLedgerRows: [priorExitHangRow()],
  });
  try {
    const testRow = receipt.result.tests[0];
    assert.equal(testRow.verdict, 'QUARANTINED', `expected QUARANTINED, got ${testRow.verdict} (reasons: ${(testRow.reasons || []).join('; ')})`);
    assert.equal(receipt.exitCode, 0);
    assert.notEqual(receipt.result.verdict, 'FAIL');
    assert.ok(receipt.result.quarantined.some((row) => row.test === '(exit-hang)'), 'result.quarantined must carry the synthetic entry');
    assert.equal(testRow.attempts.length, 1, 'the whole-file excuse is applied at CLASSIFICATION, so a quarantined attempt is terminal -- no diagnostic rerun');
    assert.equal(flakeRows(flakyLedgerPath).length, 1, 'the prior seeded row only -- no rerun means no new flaky row; evidence lives on the attempt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recurring (exit-hang) WITHOUT a quarantine entry on a "run" test still FAILs, naming the recurrence and tools/deflake.sh', async () => {
  const { receipt, root, captured } = await runSyntheticQuarantineCase({
    quarantineEntries: [],
    priorLedgerRows: [priorExitHangRow()],
    disposition: 'run',
  });
  try {
    const testRow = receipt.result.tests[0];
    assert.equal(testRow.verdict, 'FAIL');
    assert.equal(receipt.exitCode, 1);
    assert.ok(testRow.reasons.some((r) => r.includes('flaky-recurrence')), `expected a flaky-recurrence reason, got ${JSON.stringify(testRow.reasons)}`);
    assert.match(captured, /flaky-recurrence/, 'the FAILED output must name the recurrence, not just the exit-hang detail');
    assert.match(captured, /tools\/deflake\.sh/, 'the FAILED output must point at tools/deflake.sh, per the recurrence message');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Recurrence fails only a test the persisted plan says this change reaches.
test('recurring (exit-hang) on a scheduled-broad-lane test stays FLAKY and prints "not reached by this change"', async () => {
  const { receipt, root, captured } = await runSyntheticQuarantineCase({
    quarantineEntries: [],
    priorLedgerRows: [priorExitHangRow()],
    disposition: 'scheduled-broad-lane',
  });
  try {
    assert.equal(receipt.result.tests[0].verdict, 'FLAKY');
    assert.notEqual(receipt.exitCode, 1);
    assert.match(captured, /recurring 2 in 14 d \u2014 not reached by this change/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recurring (exit-hang) with no persisted plan stays FLAKY with the same line', async () => {
  const { receipt, root, captured } = await runSyntheticQuarantineCase({
    quarantineEntries: [],
    priorLedgerRows: [priorExitHangRow()],
  });
  try {
    assert.equal(receipt.result.tests[0].verdict, 'FLAKY');
    assert.match(captured, /recurring 2 in 14 d \u2014 not reached by this change/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an expired quarantine entry does not fail the run; it prints one EXPIRED line and no longer quarantines', async () => {
  const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { receipt, root, captured } = await runSyntheticQuarantineCase({
    quarantineEntries: [quarantineEntryFor('(exit-hang)', { expires: past })],
    priorLedgerRows: [priorExitHangRow()],
    disposition: 'run',
  });
  try {
    assert.match(captured, new RegExp(`\\[quarantine\\] EXPIRED tests/hangs\\.test\\.js :: \\(exit-hang\\) \\(expired ${past.replace(/[.]/g, '\\.')}\\) \\u2014 no longer quarantined`));
    assert.equal(receipt.result.tests[0].verdict, 'FAIL', 'the lapsed entry no longer converts the recurrence FAIL to QUARANTINED');
    assert.equal(receipt.result.quarantined.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('no "FLAKY (passed on isolated rerun)" line for a row that ended FAIL or QUARANTINED', async () => {
  const quarantinedCase = await runSyntheticQuarantineCase({
    quarantineEntries: [quarantineEntryFor('(exit-hang)')],
    priorLedgerRows: [priorExitHangRow()],
  });
  const failedCase = await runSyntheticQuarantineCase({
    quarantineEntries: [],
    priorLedgerRows: [priorExitHangRow()],
    disposition: 'run',
  });
  try {
    assert.doesNotMatch(quarantinedCase.captured, /FLAKY \(passed on isolated rerun\)/, 'a QUARANTINED row must not also print as FLAKY');
    assert.doesNotMatch(failedCase.captured, /FLAKY \(passed on isolated rerun\)/, 'a recurrence-FAILed row must not also print as FLAKY');
    assert.equal(quarantinedCase.receipt.result.flaky.length, 0);
    assert.equal(failedCase.receipt.result.flaky.length, 0);
  } finally {
    fs.rmSync(quarantinedCase.root, { recursive: true, force: true });
    fs.rmSync(failedCase.root, { recursive: true, force: true });
  }
});

test('quarantined recurring (file) [zero TAP records] behaves like (exit-hang)', async () => {
  const { receipt, root } = await runSyntheticQuarantineCase({
    quarantineEntries: [quarantineEntryFor('(file)')],
    priorLedgerRows: [priorExitHangRow({ test: '(file)' })],
    hangsAllRecords: true,
    fileTimeoutMs: 300,
    processTimeoutMs: 550,
  });
  try {
    const testRow = receipt.result.tests[0];
    const first = testRow.attempts[0];
    assert.equal(first.exitHang, false, 'zero TAP records -> not classified exitHang, this is the (file) case');
    assert.equal(testRow.verdict, 'QUARANTINED', `expected QUARANTINED, got ${testRow.verdict} (reasons: ${(testRow.reasons || []).join('; ')})`);
    assert.equal(receipt.exitCode, 0);
    assert.ok(receipt.result.quarantined.some((row) => row.test === '(file)'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('release mode: a quarantined recurring (exit-hang) still FAILs (release forbids quarantine acceptance)', async () => {
  const { receipt, root } = await runSyntheticQuarantineCase({
    quarantineEntries: [quarantineEntryFor('(exit-hang)')],
    priorLedgerRows: [priorExitHangRow()],
    mode: 'release',
  });
  try {
    const testRow = receipt.result.tests[0];
    assert.equal(testRow.verdict, 'FAIL');
    assert.equal(receipt.exitCode, 1);
    assert.equal(receipt.result.verdict, 'FAIL');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a synthetic (exit-hang) quarantine entry accrues a removal streak on a first-attempt-clean PASS', async () => {
  const { receipt, root, streaksPath } = await runSyntheticQuarantineCase({
    quarantineEntries: [quarantineEntryFor('(exit-hang)')],
    cleanRun: true,
    streaksSeed: { 'tests/hangs.test.js\t(exit-hang)': quarantineLib.REMOVAL_STREAK_THRESHOLD - 1 },
  });
  try {
    assert.equal(receipt.result.tests[0].verdict, 'PASS');
    const streaks = JSON.parse(fs.readFileSync(streaksPath, 'utf8'));
    assert.equal(streaks['tests/hangs.test.js\t(exit-hang)'], quarantineLib.REMOVAL_STREAK_THRESHOLD, 'a clean run must still increment the synthetic entry\'s streak');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// starvation-attributed verdicts. Same fake-child
// shape as makeStalledChildFactory above, but the child never emits ANY TAP
// output (so classifyAttempt's exitHang never fires -- these tests are about
// `starved`, a DIFFERENT classification, and must not accidentally collide with
// exit-hang's own named signal), and closes as soon as it is signalled (a
// realistic, prompt SIGTERM response) rather than only on SIGUSR2/SIGKILL.
function makeStarvedChildFactory({ onAttempt }) {
  let attempt = 0;
  return function spawnImpl() {
    attempt += 1;
    const thisAttempt = attempt;
    const child = new EventEmitter();
    child.pid = 888_800_000 + thisAttempt;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const behavior = onAttempt(thisAttempt);
    child.kill = (signal) => {
      behavior.onSignal?.(signal, child);
      return true;
    };
    process.nextTick(() => {
      if (child.exitCode === null && child.signalCode === null) behavior.onSpawned?.(child);
    });
    return child;
  };
}

// `starved` now needs host
// corroboration -- the idle sample taken AT THE KILL must itself be below
// starvedRerunIdleCores. The launcher takes three kinds of idle sample (one per
// lease grant at sampleMs 200, one at the kill at 500, one per starved-rerun
// wait iteration at 500); this double answers the FIRST 500ms sample (the kill)
// with a starved host and every later one with a wide-open host, so the bounded
// rerun wait still proceeds immediately in these hermetic tests. (A second
// killed attempt's kill sample therefore reads as wide open -- only the FIRST
// attempt's starved classification is asserted by the tests using it.)
function makeIdleSampler({ grant = 9, atKill = 0.5, afterKill = 99 } = {}) {
  let deepCalls = 0;
  return async ({ sampleMs } = {}) => {
    if (sampleMs !== 500) return grant;
    deepCalls += 1;
    return deepCalls === 1 ? atKill : afterKill;
  };
}

// A ps table naming both fake pids this factory can mint (attempt 1 and 2),
// each with a deliberately tiny cumulative CPU time -- well under
// starvedCpuShare (0.25) of the small processTimeoutMs these tests use.
function starvedPsExecFile(file, args, options, callback) {
  const table = [
    'PID  PPID PGID TIME     COMMAND',
    '888800001  1  888800001  0:00.01  fake starved child',
    '888800002  1  888800002  0:00.01  fake starved child',
  ].join('\n');
  setImmediate(() => callback(null, table));
  return { on: () => {} };
}

const PASSING_TAP = [
  'TAP version 13', 'ok 1 - a', '1..1',
  '# tests 1', '# suites 0', '# pass 1', '# fail 0',
  '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', '',
].join('\n');

// Exit-hang and starved are NOT
// mutually exclusive. A finished-but-never-exited process (every TAP record so
// far `ok`, no plan ever printed) that ALSO received little CPU before being
// killed keeps `kind: 'exit-hang'` (never converted to PASS, never renamed) but
// additionally carries the starved evidence fields on that same ledger row.
test('an exit-hang attempt with low CPU keeps kind:exit-hang AND carries starved/cpuSecondsAtKill/budgetMs', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-exithang-starved-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'hangs.test.js'), "const test = require('node:test');\ntest('leaves a live handle', () => {});\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const resultPath = path.join(root, 'result.json');
  const timingsPath = path.join(root, 'timings.json');
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');

  const spawnImpl = makeStalledChildFactory({
    onAttempt(attempt) {
      if (attempt === 1) {
        return {
          onSpawned(child) {
            child.stdout.emit('data', Buffer.from('TAP version 13\nok 1 - a\nok 2 - b\n'));
          },
          onSignal(signal, child) {
            if (signal === 'SIGTERM' || signal === 'SIGKILL') {
              process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
            }
          },
        };
      }
      return {
        onSpawned(child) {
          child.stdout.emit('data', Buffer.from(PASSING_TAP));
          process.nextTick(() => { child.exitCode = 0; child.emit('close', 0, null); });
        },
        onSignal() {},
      };
    },
  });

  try {
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/hangs.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot,
      resultPath,
      timingsPath,
      flakyLedgerPath,
      attempts: 2,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 20_250,
      postTestStallGraceMs: 100,
      reportGraceMs: 100,
      cancelGraceMs: 100,
      spawnImpl,
 // Deliberately LOW CPU this time (the opposite of the launcher-integration test above) --
 // the whole point of this test is the joint exit-hang + starved case.
      execFileImpl: (file, args, options, callback) => {
        setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n999999999 1 999999999 0:00.01 fake\n'));
        return { on: () => {} };
      },
      sampleIdleCoresImpl: makeIdleSampler(), // a starved host at the kill, wide open for the rerun wait
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      starvedRerunWaitMs: 5_000,
      quiet: true,
    });
    const testRow = receipt.result.tests[0];
    const attempt = testRow.attempts[0];
    assert.equal(attempt.exitHang, true, 'still exit-hang -- every TAP record so far was ok');
    assert.equal(attempt.starved, true, 'and also starved -- little CPU received before the kill');
    assert.equal(testRow.verdict, 'FLAKY', 'exit-hang keeps its FLAKY verdict -- it is NEVER converted to PASS by starved attribution');
    assert.equal(testRow.starvedFirstAttempt, true, 'the starved fact is still recorded on the row even though the kind/verdict did not change');
    assert.equal(receipt.result.flaky.length, 1);
    assert.deepEqual(receipt.result.starved, [], 'exit-hang never produces a SEPARATE starved-recovery row -- the fields ride on the exit-hang event itself');
    assert.deepEqual(infraRows(flakyLedgerPath), [], 'still not a harness failure');

    const ledgerLines = flakeRows(flakyLedgerPath).map((row) => JSON.stringify(row));
    assert.equal(ledgerLines.length, 1);
    const ledgerEvent = JSON.parse(ledgerLines[0]);
    assert.equal(ledgerEvent.kind, 'exit-hang', 'exit-hang wins kind precedence over starved');
    assert.equal(ledgerEvent.test, '(exit-hang)');
    assert.equal(ledgerEvent.starved, true, 'the starved fields are still carried additively');
    assert.equal(typeof ledgerEvent.cpuSecondsAtKill, 'number');
    assert.equal(typeof ledgerEvent.budgetMs, 'number');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('starved attempt 1 + PASS attempt 2 -> file verdict PASS, ledger event kind:starved', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-starved-pass-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'starved.test.js'), "const test = require('node:test');\ntest('will be killed at the ceiling', async () => { await new Promise(() => {}); });\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');

  const spawnImpl = makeStarvedChildFactory({
    onAttempt(attempt) {
      if (attempt === 1) {
 // Never emits anything -- killed at processTimeoutMs (reason 'timeout'),
 // no TAP records seen at all (exitHang never applies here).
        return {
          onSignal(signal, child) {
            process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
          },
        };
      }
 // Attempt 2 (the rerun, run only after the starved-rerun idle wait): a
 // clean, quick, complete PASS.
      return {
        onSpawned(child) {
          child.stdout.emit('data', Buffer.from(PASSING_TAP));
          process.nextTick(() => { child.exitCode = 0; child.emit('close', 0, null); });
        },
        onSignal() {},
      };
    },
  });

  try {
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/starved.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot: path.join(root, 'run'),
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      attempts: 2,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 200,
      reportGraceMs: 20,
      cancelGraceMs: 20,
      spawnImpl,
      execFileImpl: starvedPsExecFile,
      sampleIdleCoresImpl: makeIdleSampler(), // a starved host at the kill, wide open for the rerun wait
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      starvedRerunWaitMs: 5_000,
      quiet: true,
    });
    const testRow = receipt.result.tests[0];
    assert.equal(testRow.attempts[0].starved, true, 'attempt 1 should be classified starved');
    assert.equal(testRow.attempts[0].timedOut, true);
    assert.equal(testRow.attempts[0].exitHang, false, 'no TAP records were ever seen -- exitHang must not apply');
    assert.equal(testRow.verdict, 'PASS', 'starved a1 + PASS a2 -> PASS, never FLAKY');
    assert.equal(testRow.starvedFirstAttempt, true);
    assert.equal(receipt.result.verdict, 'PASS');
    assert.deepEqual(receipt.result.flaky, [], 'a starved recovery is not a flaky event');
    assert.equal(receipt.result.starved.length, 1);
    assert.equal(receipt.result.starved[0].file, 'tests/starved.test.js');

    const ledgerLines = flakeRows(flakyLedgerPath).map((row) => JSON.stringify(row));
    assert.equal(ledgerLines.length, 1);
    const ledgerEvent = JSON.parse(ledgerLines[0]);
    assert.equal(ledgerEvent.kind, 'starved');
    assert.equal(ledgerEvent.file, 'tests/starved.test.js');
    assert.equal(typeof ledgerEvent.cpuSecondsAtKill, 'number');
    assert.equal(typeof ledgerEvent.budgetMs, 'number');
    assert.equal(typeof ledgerEvent.concurrency, 'number');
    assert.deepEqual(infraRows(flakyLedgerPath), [], 'a starved kill is not a harness failure');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('starved attempt 1 + FAIL attempt 2 -> file verdict FAIL, starvedFirstAttempt:true', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-starved-fail-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'starved.test.js'), "const test = require('node:test');\ntest('will be killed at the ceiling', async () => { await new Promise(() => {}); });\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');

 // Both attempts hang and never emit anything -- both starved, both killed at
 // the ceiling, so the file's terminal verdict stays FAIL (never FLAKY/PASS).
  const spawnImpl = makeStarvedChildFactory({
    onAttempt() {
      return {
        onSignal(signal, child) {
          process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
        },
      };
    },
  });

  try {
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/starved.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot: path.join(root, 'run'),
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      attempts: 2,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 200,
      reportGraceMs: 20,
      cancelGraceMs: 20,
      spawnImpl,
      execFileImpl: starvedPsExecFile,
      sampleIdleCoresImpl: makeIdleSampler(), // a starved host at the kill, wide open for the rerun wait
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      starvedRerunWaitMs: 5_000,
      quiet: true,
    });
    const testRow = receipt.result.tests[0];
    assert.equal(testRow.attempts[0].starved, true);
    assert.equal(testRow.verdict, 'FAIL', 'starved a1 + FAIL a2 -> FAIL, as today');
    assert.equal(testRow.starvedFirstAttempt, true, 'the starved fact on attempt 1 must still be recorded even though the verdict stayed FAIL');
    assert.equal(receipt.result.verdict, 'FAIL');
    assert.equal(receipt.result.starved.length, 0, 'no PASS-on-rerun -- no starved evidence row written');
    assert.ok(!fs.existsSync(flakyLedgerPath) || fs.readFileSync(flakyLedgerPath, 'utf8').trim() === '', 'a starved-then-FAIL file writes no flaky/starved ledger row');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a non-starved timeout-then-pass stays FLAKY (kind unaffected)', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-nonstarved-flaky-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'starved.test.js'), "const test = require('node:test');\ntest('will be killed at the ceiling', async () => { await new Promise(() => {}); });\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');

  const spawnImpl = makeStarvedChildFactory({
    onAttempt(attempt) {
      if (attempt === 1) {
        return {
          onSignal(signal, child) {
            process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
          },
        };
      }
      return {
        onSpawned(child) {
          child.stdout.emit('data', Buffer.from(PASSING_TAP));
          process.nextTick(() => { child.exitCode = 0; child.emit('close', 0, null); });
        },
        onSignal() {},
      };
    },
  });

  try {
 // A generous, real-CPU-looking ps table (the fake pid "received" far more
 // than starvedCpuShare of the budget) -- this attempt is a genuine, real
 // timeout-then-pass flake, NOT a starved-attribution recovery.
    const execFileImpl = (file, args, options, callback) => {
      const table = [
        'PID  PPID PGID TIME     COMMAND',
        '888800001  1  888800001  0:05.00  fake busy child',
        '888800002  1  888800002  0:05.00  fake busy child',
      ].join('\n');
      setImmediate(() => callback(null, table));
      return { on: () => {} };
    };
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/starved.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot: path.join(root, 'run'),
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      attempts: 2,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 200,
      reportGraceMs: 20,
      cancelGraceMs: 20,
      spawnImpl,
      execFileImpl,
      sampleIdleCoresImpl: async () => 99, // an idle host -- this test's child was CPU-rich anyway, never starved
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      starvedRerunWaitMs: 5_000,
      quiet: true,
    });
    const testRow = receipt.result.tests[0];
    assert.equal(testRow.attempts[0].starved, false, 'the fake child "received" plenty of CPU -- not starved');
    assert.equal(testRow.verdict, 'FLAKY', 'a non-starved timeout-then-pass stays FLAKY exactly as today');
    assert.equal(receipt.result.flaky.length, 1);
    assert.deepEqual(receipt.result.starved, [], 'no starved evidence for a non-starved flake');
    const ledgerLines = flakeRows(flakyLedgerPath).map((row) => JSON.stringify(row));
    assert.equal(ledgerLines.length, 1);
    assert.equal(JSON.parse(ledgerLines[0]).kind, 'flaky');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('exit-hang ledger records classify as kind:exit-hang and remain reportable', () => {
  const records = flakyLedgerLib.buildLedgerRecords([{
    file: 'tests/hangs.test.js',
    test: '(exit-hang)',
    firstFailure: '(exit-hang)',
 // Concurrency + failureText are required on every ledger event.
    failureText: 'killed after Nms (post-test-stall)',
    concurrency: 1,
    at: '2026-09-15T00:00:00.000Z',
    attempt: 1,
  }], { project: 'ctm', runId: 'run-1' });
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'exit-hang');
  assert.equal(flakyLedgerLib.countsAsFlake(records[0]), true);
});

test('flaky-report counts and surfaces exit-hang events distinctly', () => {
  const entries = [
    { project: 'ctm', event: { file: 'tests/hangs.test.js', test: '(exit-hang)', kind: 'exit-hang', at: '2026-09-15T00:00:00.000Z' } },
    { project: 'ctm', event: { file: 'tests/hangs.test.js', test: '(exit-hang)', kind: 'exit-hang', at: '2026-09-15T01:00:00.000Z' } },
    { project: 'ctm', event: { file: 'tests/other.test.js', test: '(file)', kind: 'flaky', at: '2026-09-15T00:00:00.000Z' } },
  ];
  const rows = flakyReport.buildCounts(entries);
  const report = flakyReport.formatReport(rows);
  const exitHangSection = flakyReport.formatExitHangSection(entries);
  assert.match(report, /exit-hang|flaky/);
  assert.match(exitHangSection, /exit-hang events \(finished tests, process never exited\): 2 across 1/);
});

// A `cause: 'starved'` row is
// attribution, never judgement -- it must show up as its own separate count,
// NEVER inside the "distinct FLAKY test(s)" call-to-action.
test('flaky-report counts starved rows separately, never inside the FLAKY call-to-action', () => {
  const entries = [
    { project: 'ctm', event: { file: 'tests/starved.test.js', test: '(file)', kind: 'starved', cause: 'starved', at: '2026-09-15T00:00:00.000Z' } },
    { project: 'ctm', event: { file: 'tests/starved.test.js', test: '(file)', kind: 'starved', cause: 'starved', at: '2026-09-15T01:00:00.000Z' } },
    { project: 'ctm', event: { file: 'tests/other.test.js', test: '(file)', kind: 'flaky', at: '2026-09-15T00:00:00.000Z' } },
  ];
  const rows = flakyReport.buildCounts(entries);
  const report = flakyReport.formatReport(rows);
  const starvedSection = flakyReport.formatStarvedSection(entries);
  assert.doesNotMatch(report, /starved\.test\.js/, 'a starved row must never appear in the FLAKY call-to-action');
  assert.match(report, /other\.test\.js/, 'the genuine flaky row still appears normally');
  assert.match(starvedSection, /starved 2 across 1 file\(s\)/);
});

test('flaky-report prints the F-list action for a known key, unlisted otherwise', () => {
  const entries = [
    { project: CTM_PROJECT, event: { file: 'tests/known.test.js', test: 'known case', kind: 'flaky', at: '2026-09-15T00:00:00.000Z' } },
    { project: CTM_PROJECT, event: { file: 'tests/mystery.test.js', test: 'mystery case', kind: 'flaky', at: '2026-09-15T00:00:00.000Z' } },
  ];
  const rows = flakyReport.buildCounts(entries);
  const flakyActions = {
    [`${CTM_PROJECT}/tests/known.test.js`]: { row: 'F-99', action: 'FIX_WITH_WAITFOR', site: 'test fixture' },
  };
  const report = flakyReport.formatReport(rows, 20, flakyActions);
  assert.match(report, /tests\/known\.test\.js :: known case.*action=FIX_WITH_WAITFOR \(F-99\)/);
  assert.match(report, /tests\/mystery\.test\.js :: mystery case.*action=unlisted/);
});

// ---------------------------------------------------------------------------
// tests/.quarantine-streaks.json read-modify-write under a mkdir
// lock beside the file. Two concurrent "updaters" (this project's own unit lane
// and changed lane, overlapping in the plan's graph) must both land their own
// keys -- a bare load-mutate-write lets the second writer's
// full-object write silently clobber the first's.
// ---------------------------------------------------------------------------

test('mergeAndWriteStreaksAtomic serializes two concurrent updaters so both land', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'quarantine-streaks-lock-'));
  const streaksPath = path.join(root, 'tests', '.quarantine-streaks.json');

 // Two "processes" each merge-and-write a disjoint key at roughly the same time --
 // simulates two gate phases (e.g. ctm-unit and ctm-changed) each recording their
 // own quarantine outcomes concurrently.
 // Both acquires are attributed to THIS (live) process's own pid -- a fake pid
 // would be indistinguishable from a dead owner and get reaped as stale
 // immediately, which is not what this assertion is testing.
  const releaseA = await quarantineLib.acquireStreaksLock(streaksPath, { pid: process.pid });
 // Prove the lock is actually exclusive: a second acquire attempt must not
 // proceed until the first releases. The barrier is the second acquirer's own
 // refused mkdir attempts (counted), not elapsed time; its wait is unbounded so
 // load cannot time it out before releaseA() below.
  let secondAcquired = false;
  let refusedAttempts = 0;
  const realMkdirSync = fs.mkdirSync;
  fs.mkdirSync = function countingMkdirSync(target, ...rest) {
    try { return realMkdirSync.call(this, target, ...rest); }
    catch (error) { if (target === `${streaksPath}.lock` && error.code === 'EEXIST') refusedAttempts += 1; throw error; }
  };
  let secondAttempt;
  try {
    secondAttempt = quarantineLib.acquireStreaksLock(streaksPath, { pid: process.pid, timeoutMs: Infinity, retryMs: 10 })
      .then((release) => { secondAcquired = true; return release; });
    await waitFor(() => refusedAttempts >= 3, { intervalMs: 5, label: 'second acquirer refused the held lock repeatedly' });
  } finally { fs.mkdirSync = realMkdirSync; }
  assert.equal(secondAcquired, false, 'second acquire must not succeed while the first still holds the lock');
  releaseA();
  const releaseB = await secondAttempt;
  assert.equal(secondAcquired, true);
  releaseB();

 // Now the real merge contract: two concurrent mergeAndWriteStreaksAtomic calls
 // with DISJOINT touched-key sets must both be reflected in the final file.
  await Promise.all([
    quarantineLib.mergeAndWriteStreaksAtomic({ 'a.test.js\tcase-a': 3 }, streaksPath),
    quarantineLib.mergeAndWriteStreaksAtomic({ 'b.test.js\tcase-b': 5 }, streaksPath),
  ]);
  const final = quarantineLib.loadStreaks(streaksPath);
  assert.equal(final['a.test.js\tcase-a'], 3, 'updater A\'s key must not be lost to updater B\'s write');
  assert.equal(final['b.test.js\tcase-b'], 5, 'updater B\'s key must not be lost to updater A\'s write');
});

test('acquireStreaksLock reaps a stale lock left by a dead pid rather than waiting out timeoutMs', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'quarantine-streaks-stale-'));
  const streaksPath = path.join(root, 'tests', '.quarantine-streaks.json');
  fs.mkdirSync(path.dirname(streaksPath), { recursive: true });
  const lockDir = `${streaksPath}.lock`;
  fs.mkdirSync(lockDir);
 // A pid essentially guaranteed not to be a live process right now.
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }));

 // timeoutMs 0: the lock must be reaped on the first refused attempt -- any wait at all for the
 // dead owner hits the deadline and throws, so this proves "reaped, not waited out" without a clock bound.
  const release = await quarantineLib.acquireStreaksLock(streaksPath, { pid: process.pid, timeoutMs: 0, retryMs: 10 });
  release();
  assert.equal(fs.existsSync(lockDir), false);
});

test('release() never removes a lock dir a NEW holder has since claimed', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'quarantine-streaks-stale-release-'));
  const streaksPath = path.join(root, 'tests', '.quarantine-streaks.json');
  const lockDir = `${streaksPath}.lock`;

 // Holder A acquires, then its own lock dir is reaped out from under it (e.g. a
 // sibling's stale-lock takeover after A's process looked dead), and a NEW
 // holder B claims the same lock dir before A ever calls its own release().
  const releaseA = await quarantineLib.acquireStreaksLock(streaksPath, { pid: process.pid });
  fs.rmSync(lockDir, { recursive: true, force: true });
  const releaseB = await quarantineLib.acquireStreaksLock(streaksPath, { pid: process.pid });
  assert.ok(fs.existsSync(lockDir), 'holder B must hold the lock dir');

 // A's (now-stale) release() must be a no-op -- it must NOT delete B's live lock.
  releaseA();
  assert.ok(fs.existsSync(lockDir), 'A\'s release() must not remove B\'s live lock dir');
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  assert.ok(owner && owner.token, 'B\'s own owner.json stamp must still be intact');

  releaseB();
  assert.equal(fs.existsSync(lockDir), false, 'B\'s own release() still works normally');
});

// The same shape as the
// PASS test above -- a file that hangs (`await new Promise(() => {})`,
// i.e. ~0 CPU) and passes on the isolated rerun -- but on an IDLE host. Before
// this fix the CPU reading alone made it `starved`, so the FLAKY verdict was
// silently converted to PASS and the ledger row got `kind: 'starved'`, which
// flaky-ledger-lib's countsAsFlake keeps out of both the recurrence
// rule and flaky-report's distinct-flaky count: a real, recurring product
// deadlock would disappear from the flake system entirely.
test('a hung file on an IDLE host stays FLAKY with an ordinary flaky ledger row (never kind:starved)', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-idle-hang-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'hang.test.js'), "const test = require('node:test');\ntest('deadlocks on the first attempt', async () => { await new Promise(() => {}); });\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');

  const spawnImpl = makeStarvedChildFactory({
    onAttempt(attempt) {
      if (attempt === 1) {
        return {
          onSignal(signal, child) {
            process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
          },
        };
      }
      return {
        onSpawned(child) {
          child.stdout.emit('data', Buffer.from(PASSING_TAP));
          process.nextTick(() => { child.exitCode = 0; child.emit('close', 0, null); });
        },
        onSignal() {},
      };
    },
  });

  try {
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/hang.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot: path.join(root, 'run'),
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      attempts: 2,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 200,
      reportGraceMs: 20,
      cancelGraceMs: 20,
      spawnImpl,
      execFileImpl: starvedPsExecFile, // 0.01s of CPU: the CPU half alone WOULD say starved
      sampleIdleCoresImpl: async () => 8, // ...but 8 idle cores means nothing was competing
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
      starvedRerunWaitMs: 5_000,
      quiet: true,
    });
    const testRow = receipt.result.tests[0];
    assert.equal(testRow.attempts[0].timedOut, true);
    assert.equal(testRow.attempts[0].idleCoresAtKill, 8);
    assert.equal(testRow.attempts[0].starved, false, 'no corroborating host evidence -> not starvation');
    assert.equal(testRow.verdict, 'FLAKY', 'a hang that passes on rerun is a flake, exactly as before');
    assert.equal(testRow.starvedFirstAttempt, undefined);
    assert.deepEqual(receipt.result.starved, [], 'and no starved evidence row');
    assert.equal(receipt.result.flaky.length, 1, 'the flaky event is kept, not converted away');

    const ledgerLines = flakeRows(flakyLedgerPath).map((row) => JSON.stringify(row));
    assert.equal(ledgerLines.length, 1);
    const ledgerEvent = JSON.parse(ledgerLines[0]);
    assert.notEqual(ledgerEvent.kind, 'starved', 'a starved kind would hide this row from the recurrence rule and flaky-report');
    assert.equal(ledgerEvent.starved, undefined);
    assert.equal(ledgerEvent.file, 'tests/hang.test.js');
    assert.deepEqual(infraRows(flakyLedgerPath), [], 'a timeout is not a harness failure');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
