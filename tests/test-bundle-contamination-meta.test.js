'use strict';

// META-TEST: proves the SAFETY NET, not just the happy
// path -- a bundle of 40 generated fixture files where one file (17) leaks a
// `process.env` write at module (top-level) scope and a sibling (18) asserts that
// same var is unset.
//
// (a) the classifier (tools/classify-test-groups.js) marks the LEAKING file
//     process-global -- the real pipeline (tools/test-runner-adapter.js's
//     planBundles) would therefore never put it in a bundle at all.
// (b) with the classifier deliberately BYPASSED (planBundles called against an
//     empty groupsConfig, simulating "what if a leak slipped past the
//     classifier"), the contaminated member (18) FAILS inside the bundle (attempt
//     1, bundle-tagged) and then PASSES alone on its real single-file rerun
//     (attempt 2, a fresh process) -- verdict FLAKY, `bundle` set on the ledger
//     row. Contamination is VISIBLE (a FLAKY entry with a bundle tag an engineer
//     can grep for), never a silent pass.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { classifySource } = require('../tools/classify-test-groups');
const { maskNonCode } = require('../tools/lib/lint-mask');
const { planBundles, runProjectTestFiles } = require('../tools/test-runner-adapter');

function infraRows(storePath) {
  if (!fs.existsSync(storePath)) return [];
  return fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((row) => row.cause === 'infra');
}
function flakeRows(storePath) {
  return fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((row) => row.cause !== 'infra');
}

const FILE_COUNT = 40;
const LEAK_INDEX = 17; // 1-based, matches the fixture's own numbering
const READER_INDEX = 18;

function fixtureName(n) {
  return `tests/gen-${String(n).padStart(3, '0')}.test.js`;
}

function writeFixtures(root) {
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  const files = [];
  for (let n = 1; n <= FILE_COUNT; n += 1) {
    const rel = fixtureName(n);
    files.push(rel);
    if (n === LEAK_INDEX) {
      fs.writeFileSync(path.join(root, rel), [
        "'use strict';",
        "process.env.META_LEAK_FLAG = '1';",
        "const test = require('node:test');",
        `test('file ${n} passes', () => {});`,
        '',
      ].join('\n'));
    } else if (n === READER_INDEX) {
      fs.writeFileSync(path.join(root, rel), [
        "'use strict';",
        "const assert = require('node:assert/strict');",
        "const test = require('node:test');",
        `test('file ${n} sees no leaked env from a sibling', () => {`,
        "  assert.equal(process.env.META_LEAK_FLAG, undefined, 'META_LEAK_FLAG leaked from a sibling bundle member');",
        '});',
        '',
      ].join('\n'));
    } else {
      fs.writeFileSync(path.join(root, rel), [
        "'use strict';",
        "const test = require('node:test');",
        `test('file ${n} passes', () => {});`,
        '',
      ].join('\n'));
    }
  }
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  return files;
}

test('META (a): classifySource marks the leaking file process-global', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-bundle-classify-'));
  try {
    const files = writeFixtures(root);
    const leakRel = fixtureName(LEAK_INDEX);
    const readerRel = fixtureName(READER_INDEX);
    const leakSource = fs.readFileSync(path.join(root, leakRel), 'utf8');
    const leakGroups = classifySource(leakSource, maskNonCode(leakSource), { rel: leakRel });
    assert.ok(leakGroups.includes('process-global'), `expected file ${LEAK_INDEX} to be process-global, got ${JSON.stringify(leakGroups)}`);

    const readerSource = fs.readFileSync(path.join(root, readerRel), 'utf8');
    const readerGroups = classifySource(readerSource, maskNonCode(readerSource), { rel: readerRel });
    assert.ok(!readerGroups.includes('process-global'), `file ${READER_INDEX} itself does not leak anything`);

    // The REAL pipeline never bundles the leaking file: planBundles against the
    // classifier's OWN membership excludes it.
    const groupsConfig = { groups: {}, membership: { [leakRel]: leakGroups } };
    const { bundles, singles } = planBundles(files, { bundleCount: 4, groupsConfig });
    assert.ok(singles.includes(leakRel), 'the classified leaking file must stay a single, never bundled');
    assert.ok(!bundles.some((b) => b.files.includes(leakRel)), 'no bundle may contain the leaking file');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('META (b): with the classifier bypassed, a leak inside a bundle is FLAKY (bundle-tagged), never a silent pass', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-bundle-run-'));
  try {
    const files = writeFixtures(root);
    // Deliberately bypass the classifier (empty groupsConfig) to simulate a leak
    // slipping past it -- both the leaking file and its reader end up eligible and
    // packed into bundles together.
    const { bundles } = planBundles(files, { bundleCount: 1, maxBundleMembers: FILE_COUNT, maxBundleMemoryBytes: FILE_COUNT * 512 * 1024 * 1024, groupsConfig: { groups: {}, membership: {} } });
    assert.equal(bundles.length, 1, 'bundleCount=1 packs every eligible file into a single bundle');
    const bundleFiles = bundles[0].files;
    assert.ok(bundleFiles.includes(fixtureName(LEAK_INDEX)));
    assert.ok(bundleFiles.includes(fixtureName(READER_INDEX)));
    // Alphabetical member ordering inside the bundle child (test-bundle-entry.js
    // requires them in list order) puts gen-017 before gen-018, so the leak is
    // live by the time gen-018's module body reads it.
    assert.ok(bundleFiles.indexOf(fixtureName(LEAK_INDEX)) < bundleFiles.indexOf(fixtureName(READER_INDEX)));

    const runRoot = path.join(root, 'run');
    const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
      const fileSpecs = [{ bundle: bundles[0], resources: ['pure'], fileTimeoutMs: 60_000 }];
    const receipt = await runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: fileSpecs,
      concurrency: 1,
      attempts: 2,
      runRoot,
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      quiet: true,
    });

    const readerRow = receipt.result.tests.find((r) => r.file === fixtureName(READER_INDEX));
    assert.ok(readerRow, 'the reader file must appear in the result set');
    assert.equal(readerRow.verdict, 'FLAKY', `contamination must surface as FLAKY, got ${readerRow.verdict}`);
    assert.equal(readerRow.attempts[0].verdict, 'FAIL', 'attempt 1 (inside the contaminated bundle) must fail');
    assert.equal(readerRow.attempts[0].bundle, bundles[0].id);
    assert.equal(readerRow.attempts[1].verdict, 'PASS', 'attempt 2 (a fresh single-file process) must pass -- no leak there');
    assert.equal(readerRow.attempts.length, 2);

    const flakyLines = flakeRows(flakyLedgerPath);
    const readerFlakyRow = flakyLines.find((row) => row.file === fixtureName(READER_INDEX));
    assert.ok(readerFlakyRow, 'contamination must be recorded to the flaky ledger, never silently swallowed');
    assert.equal(readerFlakyRow.bundle, bundles[0].id);
    assert.deepEqual(infraRows(flakyLedgerPath), [], 'a genuine member contamination is not a harness/bundle-crash event');

    // Every OTHER member (the 38 that neither leak nor read the leaked var) must
    // still pass cleanly, with no rerun needed.
    for (const rel of bundleFiles) {
      if (rel === fixtureName(READER_INDEX)) continue;
      const row = receipt.result.tests.find((r) => r.file === rel);
      assert.equal(row.verdict, 'PASS', `${rel} must pass cleanly`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
