'use strict';

// The flake store records a suite's failing LEAF and the run's own `.results/*.json`.
// Split out of tests/test-runner-adapter.test.js, which is at its file-size freeze.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { extractFailureMessage, failureTextFor, runProjectTestFiles } = require('../tools/test-runner-adapter');
const { hasCompleteTapSummary, TestProcessLauncher } = require('../tools/test-process-launcher');
const { buildLedgerRecords } = require('../tools/flaky-ledger-lib');

let tempRoot;
test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-failure-text-'));
});
test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function storeRows(storePath) {
  return fs.existsSync(storePath)
    ? fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
}
const flakeRows = (storePath) => storeRows(storePath).filter((row) => row.cause !== 'infra');

// A deterministic fake child (same shape as tests/test-runner-adapter.test.js's
// makeStalledChildFactory): no real process is ever spawned or signaled.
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

// A SYNTHETIC TAP excerpt -- invented file, suite, leaf titles and diagnostic, never a
// recorded run -- of the first-attempt shape that made a failure undiagnosable from the
// store: a bundle member at depth 0, a suite whose name ENDS in `)` at depth 1, and the
// failing leaf inside it.
const SYNTHETIC_TAP = [
  'TAP version 13',
  '# Subtest: tests/example-suite.test.js',
  '    # Subtest: example resolver (shared)',
  '        # Subtest: returns the configured value',
  '        ok 1 - returns the configured value',
  '          ---',
  '          duration_ms: 0.412345',
  "          type: 'test'",
  '          ...',
  '        # Subtest: reports a mismatch for an unknown key',
  '        not ok 2 - reports a mismatch for an unknown key',
  '          ---',
  '          duration_ms: 0.987654',
  "          type: 'test'",
  "          failureType: 'testCodeFailure'",
  "          error: 'expected the example value to equal the configured value'",
  "          code: 'ERR_ASSERTION'",
  '          ...',
  '        1..2',
  '    not ok 1 - example resolver (shared)',
  '      ---',
  '      duration_ms: 4.56789',
  "      type: 'suite'",
  "      failureType: 'subtestsFailed'",
  "      error: '1 subtests failed'",
  "      code: 'ERR_TEST_FAILURE'",
  '      ...',
  '    1..1',
  'not ok 1 - tests/example-suite.test.js',
  '  ---',
  '  duration_ms: 140.25',
  "  type: 'suite'",
  "  failureType: 'subtestsFailed'",
  "  error: '1 subtests failed'",
  '  ...',
  '1..1',
  // The file-level summary node:test prints -- the launcher needs it to attribute the
  // attempt at all (hasCompleteTapSummary), so the end-to-end case below carries it.
  '# tests 1',
  '# suites 1',
  '# pass 0',
  '# fail 1',
  '# cancelled 0',
  '# skipped 0',
  '# todo 0',
  '# duration_ms 140.25',
  '',
].join('\n');

// The name terminator is a lookahead, so a suite name ending in a non-word
// character resolves at all -- and, being a suite row, its failure text is the
// nested LEAF's error, never the suite's own `N subtests failed`.
test('a suite whose name ends in `)` yields its failing leaf, not its own name', () => {
  const suiteName = 'example resolver (shared)';
  // The RAW extraction is un-normalised: the literal name and error survive.
  const raw = extractFailureMessage(SYNTHETIC_TAP, suiteName);
  assert.ok(raw, 'the row must match at all (the old `\\b` terminator never matched a name ending in `)`)');
  assert.ok(
    raw.startsWith('reports a mismatch for an unknown key'),
    `raw failure must start with the LEAF name, got ${JSON.stringify(raw)}`,
  );
  assert.ok(
    raw.includes('expected the example value to equal the configured value'),
    `raw failure must carry the LEAF error, got ${JSON.stringify(raw)}`,
  );
  assert.ok(!raw.includes('subtests failed'), `the suite's own wrapper error must never be the recorded cause, got ${JSON.stringify(raw)}`);
  // failureTextFor is what the ledger row stores; its normalisation (digits to `N`, tmp
  // paths to `<tmp>`) is a no-op on this leaf text.
  const failureText = failureTextFor({ failureOutput: SYNTHETIC_TAP }, suiteName);
  assert.ok(
    failureText.startsWith('reports a mismatch for an unknown key'),
    `failureText must be the leaf failure, got ${JSON.stringify(failureText)}`,
  );
  assert.ok(
    failureText.includes('expected the example value to equal the configured value'),
    `failureText must carry the leaf error, got ${JSON.stringify(failureText)}`,
  );
  assert.notEqual(failureText, suiteName, 'the name itself is the fallback the defect produced');
});

test('the name terminator is a lookahead `(?=\\s|$)`, not `\\b`', () => {
  const tap = [
    '    not ok 1 - example resolver (shared)',
    '      ---',
    "      error: 'boom'",
    '      ...',
    '    not ok 2 - other',
    '      ---',
    "      error: 'not this one'",
    '      ...',
  ].join('\n');
  assert.equal(extractFailureMessage(tap, 'example resolver (shared)'), 'boom');
  // Trailing whitespace after the name is still the same row, and a name that is a
  // PREFIX of another result's name must not match it.
  assert.equal(extractFailureMessage('not ok 1 - t)   \n  ---\n  error: \'ok\'\n  ...\n', 't)'), 'ok');
  assert.equal(extractFailureMessage("not ok 1 - foobar\n  ---\n  error: 'no'\n  ...\n", 'foo'), null);
});

// A suite row nested inside a suite descends to a true leaf (never
// reports the intermediate wrapper's `N subtests failed`).
test('a nested suite row recurses to the first failing leaf in its block', () => {
  const tap = [
    '# Subtest: tests/nested.test.js',
    '    # Subtest: outer suite (a)',
    '        # Subtest: inner suite (b)',
    '            not ok 1 - the actual leaf',
    '              ---',
    "              error: 'the leaf cause'",
    '              ...',
    '        not ok 1 - inner suite (b)',
    '          ---',
    "          error: '1 subtests failed'",
    '          ...',
    '    not ok 1 - outer suite (a)',
    '      ---',
    "      error: '1 subtests failed'",
    '      ...',
    'not ok 1 - tests/nested.test.js',
    '  ---',
    "  error: '1 subtests failed'",
    '  ...',
    '1..1',
    '',
  ].join('\n');
  assert.equal(extractFailureMessage(tap, 'outer suite (a)'), 'the actual leaf: the leaf cause');
  // A suite row whose block holds no failing leaf keeps its own error rather than
  // inventing one.
  const noLeaf = [
    '    # Subtest: suite (a)',
    '        ok 1 - passes',
    '        ok 2 - also passes',
    '    not ok 1 - suite (a)',
    '      ---',
    "      error: '2 subtests failed'",
    '      ...',
  ].join('\n');
  assert.equal(extractFailureMessage(noLeaf, 'suite (a)'), '2 subtests failed');
});

// Through the REAL adapter path: runProjectTestFiles -> TestProcessLauncher
// -> extractFailureMessage -> buildLedgerRecords -> the jsonl store. Proves both the leaf
// failure text and the run's resultsPath survive end to end.
test('a flaky run records the leaf failure text and the run\'s resultsPath', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'test-runner-adapter-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'example-suite.test.js'), "const test = require('node:test');\ntest('fixture', () => {});\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  const resultPath = path.join(root, '.results', 'ctm-9999.json');
  const passingTap = [
    'TAP version 13', 'ok 1 - a', '1..1',
    '# tests 1', '# suites 0', '# pass 1', '# fail 0',
    '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', '',
  ].join('\n');

  const spawnImpl = makeStalledChildFactory({
    onAttempt(attempt) {
      if (attempt === 1) {
        // The synthetic first-attempt shape: the suite (name ends in `)`) fails with
        // its subtestsFailed wrapper, the leaf carries the cause.
        return {
          onSpawned(child) {
            child.stdout.emit('data', Buffer.from(SYNTHETIC_TAP));
            process.nextTick(() => { child.exitCode = 1; child.emit('close', 1, null); });
          },
          onSignal() {},
        };
      }
      return {
        onSpawned(child) {
          child.stdout.emit('data', Buffer.from(passingTap));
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
      files: ['tests/example-suite.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot: path.join(root, 'run'),
      resultPath,
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      attempts: 2,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 20_250,
      reportGraceMs: 20,
      cancelGraceMs: 20,
      spawnImpl,
      // A real-CPU-looking ps table: the fake pid is never starved, so this stays an
      // ordinary flaky row.
      execFileImpl: (file, args, options, callback) => {
        setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n999999999 1 999999999 1:00:00.00 fake\n'));
        return { on: () => {} };
      },
      sampleIdleCoresImpl: async () => 8,
      loadavgImpl: () => [0, 0, 0],
      quiet: true,
    });
    assert.equal(receipt.result.tests[0].verdict, 'FLAKY', 'attempt 1 fails, the isolated rerun passes');
    const rows = flakeRows(flakyLedgerPath);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.test, 'example resolver (shared)', 'the quarantinable `test` name is unchanged');
    assert.ok(
      row.failureText.startsWith('reports a mismatch for an unknown key'),
      `the row must carry the LEAF failure, got ${JSON.stringify(row.failureText)}`,
    );
    assert.ok(
      row.failureText.includes('expected the example value to equal the configured value'),
      `the row must carry the LEAF error, got ${JSON.stringify(row.failureText)}`,
    );
    assert.notEqual(row.failureText, row.test, 'the name-as-error fallback is exactly the defect');
    assert.equal(row.resultsPath, resultPath, 'the row points at this run\'s .results file');
    assert.equal(path.isAbsolute(row.resultsPath), true);
    assert.equal(fs.existsSync(row.resultsPath), true, 'and that file exists after the run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

