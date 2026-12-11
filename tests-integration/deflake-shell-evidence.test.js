'use strict';
// The shell-evidence cases: the Node branch of tools/deflake.sh must consult the frozen strict
// verb, not the inline predicate. Partitioned out of
// tests-integration/deflake-lifecycle-evidence.test.js (TM-4: 75 s per integration file, and this
// is the one group that runs a full campaign per mutation). Every test name, assertion and fixture
// behaviour is preserved verbatim. The producer it mutates is the shared SYNTHETIC_DEFLAKE_RUNNER
// in tests/helpers/deflake-fixture.js, plus that module's makeMutatingRunner wrapper.
// @test-inputs: ../tools/deflake-source-snapshot.js ../tools/deflake-source-pin.js ../tools/strict-node-attempt-evidence.js ../tools/test-result-schema.js ../tools/test-process-launcher.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { binDirName } = require('../packages/shared/repo-root');
const { copyBinClosure } = require('../tests/helpers/bin-closure');
const { makeDeflakeFixture, runDeflake, SYNTHETIC_DEFLAKE_RUNNER, makeMutatingRunner, PASSING_DEFLAKE_RUNNER, CTM_DIR, deflakeCampaignRoot } = require('../tests/helpers/deflake-fixture');
const { ROOT_TEST_REL, makeRootTierFixture } = require('../tests/helpers/deflake-source-world');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export), for fixtures that
// stand a stub in for the gate's own wrapper.
const REPO_BIN_DIR = binDirName(__dirname);
const REPO_ROOT = path.resolve(__dirname, '..');

// The strict node-attempt evidence contract: the Node branch of
// tools/deflake.sh must consult the frozen strict
// verb, not the inline predicate. Every case below is ONE mutation of an otherwise
// complete attempt. The subject/native/cleanup controls exposed bad acceptance in
// the old predicate; other cases preserve existing refusal contracts. The mutation
// runs, in the fixture runner's own process, AFTER the shared producer published its
// real receipt, and rewrites only that receipt.
const STRICT_SHELL_MUTATIONS = [
  ['a wrong selected file', (receipt) => { receipt.tests[0].file = 'tests/other.test.js'; }],
  ['a tree that is not the frozen checkout tree', (receipt) => { receipt.tree = 'b'.repeat(40); }],
  ['an artifactDigest that is not the frozen source recipe', (receipt) => { receipt.artifactDigest = 'c'.repeat(64); }],
  ['a non-zero native row exit', (receipt) => { receipt.tests[0].exitCode = 1; }],
  ['a non-zero native attempt exit', (receipt) => { receipt.tests[0].attempts[0].exitCode = 1; }],
  ['a cached row marker', (receipt) => { receipt.tests[0].cached = true; }],
  ['a bundle member marker', (receipt) => { receipt.tests[0].bundle = { files: [] }; }],
  ['a qualification marker', (receipt) => { receipt.tests[0].qualification = { ok: true, reasons: [] }; }],
  ['a second native attempt', (receipt) => { receipt.tests[0].attempts.push({ ...receipt.tests[0].attempts[0], attempt: 2 }); }],
  ['an unrecorded lifecycle flag', (receipt) => { receipt.tests[0].attempts[0].postTestStall = true; }],
  ['a cleanup claim that was never proven', (receipt) => { receipt.tests[0].attempts[0].cleanup.fixture.removed = false; }],
  ['raw output that was never retained', (receipt, fsImpl) => { fsImpl.rmSync(receipt.tests[0].attempts[0].outputPath, { force: true }); }],
  ['tampered raw output bytes', (receipt, fsImpl) => { fsImpl.appendFileSync(receipt.tests[0].attempts[0].outputPath, 'tampered\n'); }],
  ['truncated raw output bytes', (receipt, fsImpl) => {
    const { outputPath, outputBytes } = receipt.tests[0].attempts[0];
    const raw = fsImpl.readFileSync(outputPath);
    fsImpl.writeFileSync(outputPath, raw.subarray(0, Math.max(1, Math.floor(outputBytes / 2))));
  }],
  ['a nonregular raw output leaf', (receipt, fsImpl) => {
    const { outputPath } = receipt.tests[0].attempts[0];
    fsImpl.rmSync(outputPath, { force: true });
    fsImpl.mkdirSync(outputPath);
  }],
  ['a symlinked raw output leaf', (receipt, fsImpl) => {
    const { outputPath } = receipt.tests[0].attempts[0];
    const raw = fsImpl.readFileSync(outputPath);
    fsImpl.rmSync(outputPath, { force: true });
    fsImpl.writeFileSync(`${outputPath}.foreign`, raw);
    fsImpl.symlinkSync(`${outputPath}.foreign`, outputPath);
  }],
  ['a raw TAP that reports a failure', (receipt, fsImpl) => {
    const attempt = receipt.tests[0].attempts[0];
    const damaged = Buffer.from('TAP version 13\nnot ok 1 - synthetic fixture case\n1..1\n# tests 1\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n');
    fsImpl.writeFileSync(attempt.outputPath, damaged);
    attempt.outputBytes = damaged.length;
    attempt.outputDigest = crypto.createHash('sha256').update(damaged).digest('hex');
  }],
  ['a raw TAP that skips its only case', (receipt, fsImpl) => {
    const attempt = receipt.tests[0].attempts[0];
    const damaged = Buffer.from('TAP version 13\nok 1 - synthetic fixture case # SKIP not here\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 1\n');
    fsImpl.writeFileSync(attempt.outputPath, damaged);
    attempt.outputBytes = damaged.length;
    attempt.outputDigest = crypto.createHash('sha256').update(damaged).digest('hex');
  }],
  ['structured rows that disagree with the raw TAP', (receipt) => {
    receipt.tests[0].attempts[0].records = [{ name: 'forged healthy case', ok: true, skip: null, skipReason: '' }];
  }],
];

test('the frozen strict verb rejects each one-field mutation of an otherwise complete attempt', (t) => {
  for (const [name, mutation] of STRICT_SHELL_MUTATIONS) {
    const fixture = makeDeflakeFixture(t, makeMutatingRunner(mutation));
    const result = runDeflake(fixture);
    assert.equal(result.status, 1, `${name}: ${result.out}`);
    assert.match(result.out, /run 1\/1: INCOMPLETE/, `${name} must not qualify: ${result.out}`);
    assert.match(result.out, /TALLY: 0\/1 passed, 0\/1 failed, 1\/1 incomplete/, name);
    // Preserve the old diagnostic log locator: its explicit zero-pass tally is
    // failure evidence, not a completed-campaign proof or permission to skip.
    assert.match(result.out, /deflake sha256:[0-9a-f]{16} 0\/1 pass/, `${name} retains its truthful diagnostic evidence`);
  }
});

// ---------------------------------------------------------------------------
// A launcher failure BEFORE any test executes is INCONCLUSIVE, never FAIL.
//
// The defect: tools/deflake.sh graded EVERY non-zero RUN_STATUS as FAIL. A launcher that
// never started a test -- `[with-test-slots] failed to spawn: spawn npx ENOENT`, e.g. a
// transient systemd `--user` unit with no `npx` on PATH -- was therefore recorded, ten
// times over, as a fabricated FAIL in the checked-in `.deflake/` evidence log: ten runs
// where no test ran, written as a flake record that a later reader could cite.
//
// These cases drive the REAL grading path (the shipped tools/deflake.sh) and stub ONLY the
// launcher, exactly as the cases above stub the project runner: the stub exits
// non-zero WITHOUT running anything and WITHOUT writing any execution evidence, which is
// the precise shape of a spawn failure. The control case proves a genuine assertion
// failure still grades FAIL, so the fix narrows nothing that was true before.
// ---------------------------------------------------------------------------
test('a launcher that fails before any test executes grades INCONCLUSIVE, never FAIL', (t) => {
  // (1) node-test lane (repo root): ROOT_WRAPPER_STUB exits non-zero without running the
  // command it was handed, so no TAP summary ever reaches the run log -- `spawn npx ENOENT`.
  const root = makeRootTierFixture(t, `
    const { test } = require('node:test');
    test('never reached', () => {});
  `);
  const result = runDeflake(root, {
    DEFLAKE_ROOT_COMMAND: path.join(root.tmpRoot, 'root-command.json'),
    DEFLAKE_ROOT_STUB_EXIT: '1',
  });
  assert.notEqual(result.status, 0, 'an INCONCLUSIVE campaign is never green');
  assert.match(result.out, /run 1\/1: INCONCLUSIVE\b/, result.out);
  assert.doesNotMatch(result.out, /run 1\/1: FAIL\b/, result.out);
  assert.match(result.out, /TALLY: 0\/1 passed, 0\/1 failed, 0\/1 incomplete, 1\/1 inconclusive/, result.out);
  // The checked-in evidence log must not read as a flake record: no FAIL section and no
  // fabricated failure count. A later reader can tell the two apart without guessing.
  const log = fs.readFileSync(result.out.match(/\[deflake\] evidence log: (.+)/)[1], 'utf8');
  assert.match(log, /=== run 1\/1: INCONCLUSIVE /, log);
  assert.doesNotMatch(log, /=== run 1\/1: FAIL /, log);
  assert.doesNotMatch(log, /[1-9]\/1 failed/, log);
  // The evidence string printed for quarantine.json must not be consumable as a flake
  // rate: an INCONCLUSIVE campaign states its own zero-execution reason instead.
  assert.match(result.out, /deflake sha256:[0-9a-f]{16} INCONCLUSIVE \(1\/1 run\(s\) executed no test/, result.out);
  assert.doesNotMatch(result.out, /deflake sha256:[0-9a-f]{16} 0\/1 pass/, result.out);

  // (2) browser lane: the wrapper reports the spawn failure and exits non-zero with no
  // Playwright report written, so the lane holds no execution evidence either.
  const browser = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const spec = path.join(browser.project, 'tests', 'rendering', 'sample.spec.js');
  fs.mkdirSync(path.dirname(spec), { recursive: true });
  fs.writeFileSync(spec, '// browser fixture\n');
  fs.writeFileSync(path.join(browser.root, REPO_BIN_DIR, 'with-test-slots.js'), `
    process.stderr.write('[with-test-slots] failed to spawn: spawn npx ENOENT\\n');
    process.exit(1);
  `);
  browser.args = [browser.args[0], path.join(CTM_DIR, 'tests/rendering/sample.spec.js'), '1'];
  const browserResult = runDeflake(browser);
  assert.notEqual(browserResult.status, 0, browserResult.out);
  assert.match(browserResult.out, /run 1\/1: INCONCLUSIVE\b/, browserResult.out);
  assert.doesNotMatch(browserResult.out, /run 1\/1: FAIL\b/, browserResult.out);
  assert.match(browserResult.out, /TALLY: 0\/1 passed, 0\/1 failed, 0\/1 incomplete, 1\/1 inconclusive/, browserResult.out);
});

test('a genuine assertion failure still grades FAIL with its own count', (t) => {
  const root = makeRootTierFixture(t, `
    const { test } = require('node:test');
    test('root fixture failure', () => { throw new Error('root fixture failure'); });
  `);
  const result = runDeflake(root, { DEFLAKE_ROOT_COMMAND: path.join(root.tmpRoot, 'root-command.json') });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /run 1\/1: FAIL\b/, result.out);
  assert.doesNotMatch(result.out, /run 1\/1: INCONCLUSIVE/, result.out);
  // The FAIL tally matches the earlier contract: the new count is appended
  // ONLY when a repetition executed nothing, so no genuine campaign's record moves.
  assert.match(result.out, /TALLY: 0\/1 passed, 1\/1 failed, 0\/1 incomplete\b/, result.out);
  assert.doesNotMatch(result.out, /inconclusive/, result.out);
});

// ---------------------------------------------------------------------------
// AN ATTEMPT THAT NEVER STARTED A TEST IS NOT RUN.
//
// The arm above grades a repetition that executed nothing INCONCLUSIVE -- correct, but before
// this change that repetition still CONSUMED one of the N repetitions, so a single host-load window (the
// broker's admission expiry, exit 3) left the campaign at `0/N pass` with no receipt: pure noise
// recorded as a campaign that ran nothing. This change RETRIES such a repetition inside a bounded budget
// (`CTM_DEFLAKE_RETRY_BUDGET` extra attempts, N + budget attempts at most) so the campaign still
// judges N repetitions; it is never a pass, never a failure, and never quarantine evidence. The
// retry re-binds the SAME capture ordinal -- the shell hands the not-run attempt's evidence binding
// back through the frozen `revert-attempt` verb -- so a retried campaign still seals contiguously
// (1..N) instead of leaving an ordinal gap. A campaign that never reaches N judged repetitions writes
// no receipt and exits non-zero.
const ALWAYS_NOT_RUN = 'process.exit(3);\n';
// The admission-expiry shape: the FIRST attempt exits 3 without running anything, every later attempt
// produces the shared synthetic strict-pass receipt. The marker lives in the fixture's own TMPDIR.
const NOT_RUN_ONCE_RUNNER = `
  const fs = require('node:fs');
  const marker = require('node:path').join(process.env.TMPDIR, 'r1e-first-attempt');
  if (!fs.existsSync(marker)) { fs.writeFileSync(marker, 'not run\\n'); process.exit(3); }
  ${SYNTHETIC_DEFLAKE_RUNNER}
`;

const SOURCE_LINE_RE = /^SOURCE: (.+)$/m;
// The tally is written bare into the durable log and echoed to stdout behind the script's own
// `[deflake] ` prefix, so the same expression reads both.
const TALLY_LINE_RE = /TALLY: (.*)$/m;

/** The durable evidence log this campaign published, from its own stdout locator. */
function evidenceLog(out) {
  const match = out.match(/\[deflake\] evidence log: (.+)/);
  assert.ok(match, out);
  return { logPath: match[1], text: fs.readFileSync(match[1], 'utf8') };
}

/** The `run <i>/<N>: <RESULT>` lines the campaign echoed (one per PHYSICAL attempt). */
function attemptResults(out) {
  return [...out.matchAll(/^ {2}run (\d+)\/(\d+): ([A-Z]+)$/gm)].map((match) => ({ attempt: Number(match[1]), runs: Number(match[2]), result: match[3] }));
}

test('a not-run repetition is retried, the campaign still seals, and the retry reuses its ordinal', (t) => {
  const fixture = makeDeflakeFixture(t, NOT_RUN_ONCE_RUNNER);
  const result = runDeflake(fixture);
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(attemptResults(result.out), [
    { attempt: 1, runs: 1, result: 'INCONCLUSIVE' },
    { attempt: 2, runs: 1, result: 'PASS' },
  ], result.out);
  // The not-run repetition is NOT counted as a failure, and it does not survive into the tally as an
  // inconclusive one either: the campaign reached its one JUDGED repetition.
  assert.equal(TALLY_LINE_RE.exec(result.out)[1], '1/1 passed, 0/1 failed, 0/1 incomplete');
  const { logPath, text } = evidenceLog(result.out);
  assert.match(text, /^=== run 1\/1: INCONCLUSIVE /m, text);
  assert.match(text, /^=== run 2\/1: PASS /m, text);
  assert.doesNotMatch(text, /=== run \d+\/\d+: FAIL /, text);
  assert.equal(TALLY_LINE_RE.exec(text)[1], '1/1 passed, 0/1 failed, 0/1 incomplete');
  // Strict-archive custody: the retry re-bound ordinal 1, so the archive is contiguous 1..N (an
  // orphaned ordinal 1 -- or a gap -- would refuse the seal and leave the campaign unqualified).
  const runId = JSON.parse(SOURCE_LINE_RE.exec(text)[1]).runId;
  assert.deepEqual(fs.readdirSync(path.join(deflakeCampaignRoot(fixture, runId), 'attempts')).sort(), ['1']);
  // ...and it is a genuine green campaign: the sanctioned quarantine `evidence` string cites the pass
  // rate, never the not-run repetition (the receipt a green campaign also mints is asserted by the
  // export-layout producer's own test; this fixture's snapshot closure carries no receipt writer).
  assert.match(result.out, /deflake sha256:[0-9a-f]{16} 1\/1 pass/, result.out);
  assert.doesNotMatch(result.out, /executed no test/, result.out);
  assert.ok(logPath.endsWith('-20991231.log'), logPath);
});

test('a campaign whose retries are all not-run writes no receipt and exits non-zero', (t) => {
  const fixture = makeDeflakeFixture(t, ALWAYS_NOT_RUN);
  const result = runDeflake(fixture);
  assert.notEqual(result.status, 0, 'a campaign that never judged a repetition is never green');
  // N + the default retry budget attempts, every one of them NOT RUN -- and none of them a pass.
  assert.deepEqual(attemptResults(result.out), [
    { attempt: 1, runs: 1, result: 'INCONCLUSIVE' },
    { attempt: 2, runs: 1, result: 'INCONCLUSIVE' },
    { attempt: 3, runs: 1, result: 'INCONCLUSIVE' },
  ], result.out);
  // The four counts still sum to N, so the earlier TALLY contract is intact: the retried repetitions
  // are visible in the run lines above, and one of the N repetitions never produced a judged result.
  assert.equal(TALLY_LINE_RE.exec(result.out)[1], '0/1 passed, 0/1 failed, 0/1 incomplete, 1/1 inconclusive');
  assert.doesNotMatch(result.out, /completed campaign \(historical-only\)/, result.out);
  const { text } = evidenceLog(result.out);
  assert.doesNotMatch(text, /=== run \d+\/\d+: PASS /, text);
  // The sanctioned quarantine `evidence` string must not cite a pass rate either: a repetition that
  // executed no test has no rate to cite, and no judged pass may be invented for it.
  assert.match(result.out, /deflake sha256:[0-9a-f]{16} INCONCLUSIVE \(1\/1 run\(s\) executed no test/, result.out);
  assert.doesNotMatch(result.out, /deflake sha256:[0-9a-f]{16} 0\/1 pass/, result.out);
});

test('the retry budget is bounded by CTM_DEFLAKE_RETRY_BUDGET, and a non-integer is a usage error', (t) => {
  // 0 disables the retry: the first not-run repetition is final, and the campaign is exactly one run.
  const noRetry = makeDeflakeFixture(t, ALWAYS_NOT_RUN);
  const result = runDeflake(noRetry, { CTM_DEFLAKE_RETRY_BUDGET: '0' });
  assert.notEqual(result.status, 0, result.out);
  assert.deepEqual(attemptResults(result.out), [{ attempt: 1, runs: 1, result: 'INCONCLUSIVE' }], result.out);
  // A non-integer budget refuses up front (exit 2, before any snapshot is materialized) rather than
  // silently defaulting -- the refusal names the variable and the value it saw.
  const bad = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const refused = runDeflake(bad, { CTM_DEFLAKE_RETRY_BUDGET: 'x' });
  assert.equal(refused.status, 2, refused.out);
  assert.match(refused.out, /\[deflake\] CTM_DEFLAKE_RETRY_BUDGET must be a non-negative integer \(got 'x'\)/, refused.out);
});

// ---------------------------------------------------------------------------
// The frozen `revert-attempt` verb, driven through its own CLI.
//
// The retry above hands a not-run attempt's evidence binding back through this verb, so its REFUSALS
// are the retry's safety net: an attempt may be popped only when it is the one the record itself
// bound last. A mismatched binding, an empty ledger or an unsettled runner closure must all exit
// non-zero with the ledger untouched -- otherwise the retry could pop a JUDGED attempt and let the
// campaign seal as N repetitions it never ran.
//
// The record is synthetic but every check is the production one: the helper is copied to
// `<snapshotRoot>/<bin>/`, so `readRecord`'s frozen identity check
// (`path.resolve(__dirname, '..') === record.snapshotRoot`) holds exactly as it does for the snapshot
// copy tools/deflake.sh invokes. The copy is rooted at the REPOSITORY root (not at `tools/`) because the
// helper's static closure escapes it -- `tools/test-slot-delegation/parts/02-release-loan.js` requires
// `../../../shared/platform/fs-replace.js` -- and the walk then lays every dependency out at the
// relative path the child will actually resolve. The record names the repo root as its project, a
// spelling `deflakeProjects()` always carries, so the fixture does not depend on this tree's workspace
// layout.
function revertAttemptFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-revert-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originRoot = path.join(root, 'origin');
  const recordRoot = path.join(root, 'records');
  const snapshotRoot = path.join(originRoot, '.worktrees', 'deflake-snapshot-r1e');
  fs.mkdirSync(recordRoot, { mode: 0o700 });
  fs.mkdirSync(snapshotRoot, { recursive: true });
  copyBinClosure([path.join(REPO_BIN_DIR, 'deflake-source-snapshot.js')], snapshotRoot, REPO_ROOT);
  if (fs.existsSync(path.join(REPO_ROOT, 'node_modules'))) fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(snapshotRoot, 'node_modules'));
  const helper = path.join(snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
  const recordPath = path.join(recordRoot, 'source-record.json');
  const runResult = path.join(root, 'run-result.json');
  const write = (overrides) => {
    const record = {
      schema: 1,
      kind: 'deflake-source-snapshot',
      runId: crypto.randomUUID(),
      originRoot,
      project: '.',
      rel: 'tests/sample.test.js',
      selectedFile: 'tests/sample.test.js',
      recordPath,
      recordRoot,
      snapshotRoot,
      evidence: [{ runResult }],
      ...overrides,
    };
    fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return record;
  };
  const read = () => JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const revert = (...args) => spawnSync(process.execPath, [helper, 'revert-attempt', recordPath, ...args], { encoding: 'utf8' });
  return { write, read, revert, recordPath, runResult };
}

test('the frozen revert-attempt verb refuses any binding that is not the record\'s own last attempt', (t) => {
  // A binding the record never took is refused, and the ledger it would have popped is untouched.
  const wrong = revertAttemptFixture(t);
  wrong.write();
  const mismatched = wrong.revert(path.join(wrong.recordPath, '..', 'other-result.json'));
  assert.equal(mismatched.status, 1, mismatched.stdout);
  assert.match(mismatched.stderr, /\[deflake\] revert is not the record's own last attempt/, mismatched.stderr);
  assert.equal(wrong.read().evidence.length, 1, 'a refused revert never pops a bound attempt');

  // An entry that is not a binding object is refused the same way (the record is attacker-writable).
  const notAnObject = revertAttemptFixture(t);
  notAnObject.write({ evidence: [null] });
  const malformed = notAnObject.revert(notAnObject.runResult);
  assert.equal(malformed.status, 1, malformed.stdout);
  assert.match(malformed.stderr, /revert is not the record's own last attempt/, malformed.stderr);

  // Nothing bound yet is not a no-op: the verb must fail so tools/deflake.sh blocks instead of
  // continuing into an attempt whose evidence ordinal it does not own.
  const empty = revertAttemptFixture(t);
  empty.write({ evidence: [] });
  const nothing = empty.revert(empty.runResult);
  assert.equal(nothing.status, 1, nothing.stdout);
  assert.match(nothing.stderr, /\[deflake\] no bound attempt to revert/, nothing.stderr);

  // An UNKNOWN runner closure is refused first: handing a binding back while the runner may still be
  // live could race the attempt that is still writing that binding.
  for (const unsettled of [{ active: true }, { interrupted: true }, { closure: 'UNKNOWN' }]) {
    const unsettledFixture = revertAttemptFixture(t);
    unsettledFixture.write(unsettled);
    const refused = unsettledFixture.revert(unsettledFixture.runResult);
    assert.equal(refused.status, 1, `${JSON.stringify(unsettled)}: ${refused.stdout}`);
    assert.match(refused.stderr, /active, interrupted or unknown runner closure; no attempt to revert/, refused.stderr);
    assert.equal(unsettledFixture.read().evidence.length, 1, 'an unsettled closure keeps its binding');
  }

  // The one accepted case: the record's OWN last binding, settled. It pops exactly that entry and
  // writes the record back, so a later retry binds the same ordinal.
  const own = revertAttemptFixture(t);
  own.write({ active: false, interrupted: false, closure: 'DEAD' });
  const reverted = own.revert(own.runResult);
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.deepEqual(own.read().evidence, [], 'the accepted revert pops the record\'s own last binding');

  // Arity is part of the contract: the CLI dispatches the verb only with (recordPath, runResult), so a
  // caller that loses the result path gets the usage refusal instead of a silent pop.
  const badArity = own.revert();
  assert.equal(badArity.status, 1, badArity.stdout);
  assert.match(badArity.stderr, /\[deflake\] invalid deflake snapshot command/, badArity.stderr);
});
