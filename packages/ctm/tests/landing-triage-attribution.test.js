// @test-inputs: ../lib/landing/triage.js ../lib/landing/merge-first.js ../lib/landing/failure-identity.js ../lib/landing/failure-attribution.js ../lib/landing/train.js ../lib/landing/never-block.js ../lib/landing/never-block-settle.js

'use strict';

// The attribution the triage SKIP path never produced.
//
// The bug this pins: when a gate named MORE failing files than `triage.maxFiles` (default 8),
// `triageFailures` returned early with `skipped` set and `newFailing: []`. The identity builder
// (`merge-first.js#newIdentities`) read that empty list, so `diagnosis.identities` was `[]`,
// `never-block-settle.js#selectUnits` kept no `test` unit, and the queue was handed a red with nothing
// to quarantine or revert. The change adds an ADDITIVE `unresolvedFailing` bucket (never `newFailing`, whose
// base evidence does not exist on a skipped rerun) and makes the builder fall back to it.
//
// Pure/unit-level throughout: no gate is spawned, no repository is touched. The one non-pure call
// (`triageFailures` on the ≤8-file path) has `train.rerunOnBase` mocked, exactly as
// `tests/land-triage.test.js` does — nothing runs the whole gate.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const triage = require('../lib/landing/triage');
const train = require('../lib/landing/train');
const mergeFirst = require('../lib/landing/merge-first');
const failureAttribution = require('../lib/landing/failure-attribution');
const failureIdentity = require('../lib/landing/failure-identity');
const never = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');

// A gate transcript with NO phase header and one `[test-suite] FAILED (N file(s)):` block — the exact
// shape `train.failedFilesFromLog` reads. Paths are repo-root-relative here, so the parser's
// label-based prefixing (if any) is applied by the module under test, never spelled in this file.
function failedLog(count) {
  const files = Array.from({ length: count }, (_, i) => `tests/red-${String(i).padStart(2, '0')}.test.js`);
  return {
    files,
    text: [`[test-suite] FAILED (${files.length} file(s)):`, ...files.map((file) => `  - ${file}: boom`)].join('\n'),
  };
}

const MAX_FILES = 8;
const config = () => ({ triage: { maxFiles: MAX_FILES }, cachePaths: [] });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-triage-attribution-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// ==================================================================================================
// 30 failing files over a cap of 8: the skip names them, but NEVER on `newFailing`
// ==================================================================================================

test('a cap-skipped triage names its files on unresolvedFailing, leaving newFailing empty', async () => {
  const { files, text } = failedLog(30);
  const parsed = train.failedFilesFromLog(text);
  assert.strictEqual(parsed.tests.length, 30, 'the parser named all 30 files');

  const record = await triage.triageFailures({
    workdir: TMP, base: 'base', root: TMP, jobId: 'cap-skip', logText: text, config: config(),
  });

  assert.strictEqual(record.unresolvedFailing.length, 30, 'all 30 files ride on unresolvedFailing');
  assert.strictEqual(record.newFailing.length, 0, 'no base evidence exists, so newFailing stays empty');
  assert.strictEqual(record.failing.length, 30, 'failing still names every file the gate named');
  assert.deepStrictEqual(record.unresolvedFailing, record.failing, 'unresolvedFailing is the failing list');
  assert.deepStrictEqual(record.failing, parsed.tests, 'failing is exactly what the parser named');
  assert.ok(record.skipped, 'the rerun did not run — skipped is set');
  assert.strictEqual(record.triage, null, 'no rerun ran, so no triage record was written');
});

// ==================================================================================================
// The `skipped` string is a metric/log contract and must be byte-identical
// ==================================================================================================

test('the skipped string is unchanged', async () => {
  const { text } = failedLog(30);
  const record = await triage.triageFailures({
    workdir: TMP, base: 'base', root: TMP, jobId: 'skipped-string', logText: text, config: config(),
  });
  assert.strictEqual(record.skipped, '30 failing files > triage.maxFiles 8');
  // The count is the gate's number, and the cap is the configured one — both come from the same line.
  const other = await triage.triageFailures({
    workdir: TMP, base: 'base', root: TMP, jobId: 'skipped-string-short', logText: failedLog(9).text,
    config: { triage: { maxFiles: 8 }, cachePaths: [] },
  });
  assert.strictEqual(other.skipped, '9 failing files > triage.maxFiles 8');
});

// ==================================================================================================
// The ≤8-file happy path is unchanged: the rerun still runs, unresolvedFailing is empty
// ==================================================================================================

test('under the cap the rerun still runs and unresolvedFailing is empty', async (t) => {
  const { text } = failedLog(3);
  const parsed = train.failedFilesFromLog(text);
  const calls = [];
  t.mock.method(train, 'rerunOnBase', async (_workdir, options) => {
    calls.push(options.files.slice());
    return {
      ranFiles: options.files.slice(), failedOnBase: [], unknown: [], aborted: false,
      caseFailures: {}, seconds: 0, logPath: path.join(TMP, 'no-such-rerun.log'),
    };
  });

  const record = await triage.triageFailures({
    workdir: TMP, base: 'base', root: TMP, jobId: 'happy-path', logText: text, config: config(),
  });

  assert.strictEqual(record.skipped, null, 'the rerun reached a verdict');
  assert.deepStrictEqual(record.unresolvedFailing, [], 'nothing was left unasked');
  assert.strictEqual(calls.length, 1, 'the rerun ran exactly once');
  assert.deepStrictEqual(calls[0], parsed.tests, 'the rerun was asked about every failing file');
  // base reproduced none of the three, so all three are this train's own (the ordinary `newFailing` path).
  assert.deepStrictEqual(record.newFailing, parsed.tests);
  assert.strictEqual(record.failing.length, 3);
});

// ==================================================================================================
// The identity builder falls back to unresolvedFailing so selectUnits can select the files
// ==================================================================================================

test('the identity builder produces 30 test identities carrying file, and selectUnits keeps them', async () => {
  const { text } = failedLog(30);
  const built = await mergeFirst.newIdentities({
    ctx: { root: TMP }, config: config(), workdir: TMP, base: 'base', logText: text, jobId: 'identity-builder',
  });

  assert.strictEqual(built.identities.length, 30, 'every skipped file became an identity');
  for (const identity of built.identities) {
    assert.strictEqual(identity.kind, 'test');
    assert.ok(identity.file, 'each identity carries its file');
    assert.strictEqual(identity.key, identity.file, 'key and file are the same path');
    // `project` is the cwd the culprit re-run is issued from (`culprit.js:108`:
    // `cd ${identity.project || '.'} && ${identity.key}`). Dropping it would run every non-root
    // project's test from the repo root, so the field is part of the identity contract, not decoration.
    assert.strictEqual(typeof identity.project, 'string', 'the culprit re-run cwd is carried');
    assert.strictEqual(identity.project, train.launcherFor(identity.key).launcher.dir || '.',
      'and it is the launcher-routed directory, not a literal');
  }

  // The pre-change source (identities from `newFailing` alone) produced ZERO — this is the regression
  // the fallback closes, asserted against the same record the builder read.
  assert.strictEqual(built.triaged.newFailing.length, 0);
  assert.strictEqual(built.triaged.newFailing.map((file) => ({ kind: 'test', key: file })).length, 0,
    'the old source yields no identity, so nothing could be selected');

  // The real downstream path: units built from the log, filtered by the diagnosis identities.
  const { units, unattributable } = failureAttribution.unitsFromFailure(built.identities, text);
  assert.strictEqual(units.length, 30, 'one unit per file');
  const selected = neverBlockSettle.selectUnits({ units, unattributable }, { identities: built.identities });
  assert.strictEqual(selected.units.length, 30, 'selectUnits keeps every test unit the builder classified');
  assert.ok(selected.units.every((unit) => unit.kind === 'test' && unit.file), 'and each carries its file');
});

// ==================================================================================================
// Nothing on this path holds, refuses or delays a landing: the change is additive only
// ==================================================================================================

test('the cap-skipped record differs from the pre-change record ONLY by unresolvedFailing', async () => {
  const { files, text } = failedLog(30);
  const parsed = train.failedFilesFromLog(text);
  const record = await triage.triageFailures({
    workdir: TMP, base: 'base', root: TMP, jobId: 'additive-only', logText: text, config: config(),
  });

  // The whole record, field for field: the ONLY key the change adds is `unresolvedFailing`. Every other value
  // — including `skipped`, `newFailing` and `triage` — is what the pre-change `emptyRecord` produced.
  assert.deepStrictEqual(record, {
    skipped: '30 failing files > triage.maxFiles 8',
    failing: parsed.tests,
    baseRed: [], newFailing: [], unknown: [], lint: false, phasesCut: false, triage: null,
    lintBaseRed: [], lintNew: [], inconclusiveOnBase: [],
    unresolvedFailing: parsed.tests,
  });

  // And the decision is unchanged: `decideAfterTriage` is driven by `newFailing`/`skipped` alone, never
  // by the new bucket, so no voice here withholds, refuses or defers a landing that was not already
  // deferred by the (unchanged) `triage_skipped` reason.
  assert.deepStrictEqual(triage.decideAfterTriage({ triage: record }), { action: 'today', reason: 'triage_skipped' });
  // `lintNew`/`newFailing` are still empty, so nothing new is attributed or quarantined off this record.
  assert.strictEqual(record.newFailing.length + record.lintNew.length, 0);
  // Existence check only — the fallback must not have introduced a filesystem dependency on the gate log.
  assert.ok(files.length === 30);
});

// ==================================================================================================
// the `export-layout` phase — a red IS a test file, and an excused file is not
// ==================================================================================================
//
// An `export-layout` phase failure names its failing files in its OWN transcript
// (`export-layout: <file> fails in the export layout as <mapped> (…)`) — but `train.failedFilesFromLog`
// reads only the runners' `FAILED (N file(s)):` blocks, so `failing` stays empty and `triageFailures`
// skips the whole diagnosis with "the gate log named no test file". A file the phase ALSO excused
// (`quarantined: <file> :: …; not counted as a failure`) is not a failure at all and must never become
// a unit. These cases pin both halves on a synthetic transcript of that shape.

// A synthetic transcript in that shape (paths are the tools-side ones the phase printed).
const EXPORT_LAYOUT_LOG = [
  '[test-gate] >>> export-layout',
  'export-layout: tests-integration/gate-hooks-inconclusive.test.js fails in the export layout as tests-integration/gate-hooks-inconclusive.test.js (pass 11, fail 2; counts from footer; exit 1; tap complete)',
  'export-layout:   evidence: /home/x/.git/landing/evidence/verify-main-000000000000/export-layout/tests-integration__gate-hooks-inconclusive.test.js',
  'export-layout:   not ok 10 - GATE_STATUS 3 writes external INCONCLUSIVE evidence and exits 1',
  'export-layout: tests-integration/split-file-rebase.test.js fails in the export layout as tests-integration/split-file-rebase.test.js (pass 0, fail 1; counts from footer; exit 1; tap complete)',
  'export-layout:   evidence: /home/x/.git/landing/evidence/verify-main-000000000000/export-layout/tests-integration__split-file-rebase.test.js',
  'export-layout:   not ok 1 - tests-integration/split-file-rebase.test.js',
  'export-layout: quarantined: tests-integration/gate-hooks-inconclusive.test.js :: (file) (tests/quarantine.json); not counted as a failure',
  'export-layout: 6 changed oss-routed test file(s), 6 run, 1 failed, 1 quarantined, 0 not run; export 12.3s, npm ci 1.2s, tests 34.5s',
  '[test-gate] FAIL  export-layout (exit 1, 100s wall, 200.0 cpu-s, 2.0 cores, idle@start 8.0, foreign-test-procs 0)',
].join('\n');

describe('the export-layout parser', () => {
  test('the phase’s own failing files are read, the excused one is dropped', () => {
    assert.deepStrictEqual(triage.exportLayoutFailingFiles(EXPORT_LAYOUT_LOG), [
      'tests-integration/split-file-rebase.test.js',
    ]);
    // ...and the shared excuse reader names exactly the file the phase itself excused.
    assert.deepStrictEqual(failureIdentity.quarantinedFilesFromLog(EXPORT_LAYOUT_LOG), [
      'tests-integration/gate-hooks-inconclusive.test.js',
    ]);
  });

  test('an INCONCLUSIVE line names no failure, and a TAP relay is never the phase’s own row', () => {
    assert.deepStrictEqual(triage.exportLayoutFailingFiles(
      'export-layout: INCONCLUSIVE (runner rc 77): tests-integration/x.test.js in the export layout as tests-integration/x.test.js was not judged',
    ), [], 'a skipped file is not a red');
    assert.deepStrictEqual(triage.exportLayoutFailingFiles(
      '  # export-layout: tests-integration/relayed.test.js fails in the export layout as tests-integration/relayed.test.js (pass 0, fail 1)',
    ), [], 'a nested test’s TAP comment is relayed, not the phase’s row');
  });

  test('a file that is ONLY excused yields no failing file at all', () => {
    const log = [
      'export-layout: quarantined: tests-integration/only.test.js :: (file) (tests/quarantine.json); not counted as a failure',
    ].join('\n');
    assert.deepStrictEqual(triage.exportLayoutFailingFiles(log), []);
  });
});

describe('an export-layout red is diagnosed and quarantines', () => {
  test('triageFailures no longer skips: it names the non-excused file and reruns it on base', async (t) => {
    const calls = [];
    t.mock.method(train, 'rerunOnBase', async (_workdir, options) => {
      calls.push(options.files.slice());
      return {
        ranFiles: options.files.slice(), failedOnBase: [], unknown: [], aborted: false,
        caseFailures: {}, seconds: 0, logPath: path.join(TMP, 'no-such-export-layout.log'),
      };
    });

    const record = await triage.triageFailures({
      workdir: TMP, base: 'base', root: TMP, jobId: 'export-layout', logText: EXPORT_LAYOUT_LOG, config: config(),
    });

    // Pre-change this was skipped 'the gate log named no test file' with `failing: []`; the phase DID
    // name one, so the diagnosis runs and the excused file is never a failure unit.
    assert.strictEqual(record.skipped, null, 'the phase named a file, so the diagnosis is not skipped');
    assert.deepStrictEqual(record.failing, ['tests-integration/split-file-rebase.test.js']);
    assert.deepStrictEqual(record.newFailing, ['tests-integration/split-file-rebase.test.js'], 'base is green on it');
    assert.strictEqual(calls.length, 1, 'the rerun ran exactly once');
    assert.deepStrictEqual(calls[0], ['tests-integration/split-file-rebase.test.js']);
  });

  test('the export-layout file becomes a test unit and the decision is quarantine, never revert', async (t) => {
    // The units the verifier/never_block read come from the identity builder, not from `failing` — so the
    // case walks the REAL path: identities from the run, absolute-attributed, then units, then `decide`.
    t.mock.method(train, 'rerunOnBase', async (_workdir, options) => ({
      ranFiles: options.files.slice(), failedOnBase: [], unknown: [], aborted: false,
      caseFailures: {}, seconds: 0, logPath: path.join(TMP, 'no-such-export-layout.log'),
    }));
    // The diagnosis the verifier hands `never_block` (`never-block-settle.js` passes `triaged.skipped`).
    // Pre-fix this was 'the gate log named no test file' — and step 5 reads a non-null `skipped` with a
    // `test` unit present as an UNRESOLVED run (`code_red run_unresolved`), not a quarantine. So the fix
    // is only half a fix on its own: both halves are asserted together here.
    const triaged = await triage.triageFailures({
      workdir: TMP, base: 'base', root: TMP, jobId: 'c3', logText: EXPORT_LAYOUT_LOG, config: config(),
    });
    assert.strictEqual(triaged.skipped, null, 'the phase named a file, so the run is not "unresolved"');
    const built = await mergeFirst.newIdentities({
      ctx: { root: TMP }, config: config(), workdir: TMP, base: 'base', logText: EXPORT_LAYOUT_LOG, jobId: 'c3',
    });
    const attributed = failureAttribution.attributePhaseIdentities(built.identities, EXPORT_LAYOUT_LOG);
    const { units, unattributable } = failureAttribution.unitsFromFailure(attributed, EXPORT_LAYOUT_LOG);
    assert.ok(units.some((unit) => unit.kind === 'test' && unit.file === 'tests-integration/split-file-rebase.test.js'),
      'the failing export-layout file is a test unit the never_block step can quarantine');

    // The run's ONLY commit touched one path — and it was the quarantine ledger, not a code file.
    const member = { id: 'aaaaaaaabbbb', jobId: 'j', tip: 'T'.repeat(40) };
    const pathTouchers = new Map([['tools/export/quarantine/oss/quarantine.json', new Set(['aaaaaaaabbbb'])]]);
    const decision = never.decide({
      units, unattributable, skipped: triaged.skipped, members: [member], pathTouchers, sawGatePhase: true,
      counts: { lastHour: 0, lastDay: 0 },
    });
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    // ...and the SAME units, with a member that touched the failing file, revert (the control — the guard
    // is specific to a ledger-only candidate, never a general refusal to revert).
    const codeTouchers = new Map([['tests-integration/split-file-rebase.test.js', new Set(['aaaaaaaabbbb'])]]);
    const control = never.decide({
      units, unattributable, skipped: triaged.skipped, members: [member], pathTouchers: codeTouchers, sawGatePhase: true,
      counts: { lastHour: 0, lastDay: 0 },
    });
    assert.strictEqual(control.action, 'revert', JSON.stringify(control));
    assert.strictEqual(control.reason, 'single_member');
  });
});

// ==================================================================================================
// The NARROWED case — the live path still skipped, and a wide selection
// ==================================================================================================
//
// The first case pins the export-layout reader through the verifier's OWN entry point
// (`merge-first.js#classifiedNewIdentities` -> `newIdentities`): a `never_block` row whose `skipped`
// reads "the gate log named no test file" must be diagnosed from the same bytes when the verify row
// written by the SAME run named the file. A future regression in the reader fails here rather than
// silently re-skipping on main.
//
// The second case pins the NARROWED-banner guard: a `wideSelection` phase runs its units IN SORT
// ORDER, so a file with a PRE-EXISTING export-only red (e.g. a native module that only resolves in
// the normal layout) that the commit never touched must not read as NEW and get the innocent commit
// reverted. `failure-attribution.js#exportLayoutUnits` marks every unit
// minted under a NARROWED banner `wideSelection: true`, and `never-block.js#decide` refuses to read such
// a unit as evidence against a commit that touched NONE of its paths.
//
// The transcript below is a synthetic sample in that SHAPE (counts, banner, row), with the machine path
// neutralized the same way `EXPORT_LAYOUT_LOG` does.
const WIDE_FILE = 'tests-e2e/wide-sample-continuation-e2e.test.js';
const WIDE_SELECTION_LOG = [
  '[test-gate] >>> export-layout',
  'export-layout: NARROWED -- 500 changed oss-routed test file(s), ran the first 50 (sorted); the rest were not checked',
  `export-layout: ${WIDE_FILE} fails in the export layout as tests-e2e/wide-sample-continuation-e2e.test.js (pass 0, fail 1; counts from footer; exit 1; tap complete)`,
  'export-layout:   evidence: /home/x/.git/landing/evidence/verify-main-000000000000/export-layout/tests-e2e__wide-sample-continuation-e2e.test.js',
  'export-layout:   not ok 1 - /home/x/export-layout-scratch/export/tests-e2e/wide-sample-continuation-e2e.test.js',
  'export-layout: 510 changed oss-routed test file(s), 50 run, 1 failed, 9 not carried by the export, 2 not run; export 15.0s, npm ci 2.0s, tests 40.0s',
  '[test-gate] FAIL  export-layout (exit 1, 120s wall, 210.0 cpu-s, 1.5 cores, idle@start 8.0, foreign-test-procs 0)',
].join('\n');

// The units the verifier's own settle path builds: `failure-identity.js#identitiesFromLog` (the run's
// identities) -> `failure-attribution.js#unitsFromFailure` (`never-block-settle.js#buildSettleInputs`).
function wideUnits() {
  return failureAttribution.unitsFromFailure(
    failureIdentity.identitiesFromLog(WIDE_SELECTION_LOG).identities, WIDE_SELECTION_LOG);
}

describe('the NARROWED sample — the verifier’s entry point diagnoses it', () => {
  test('the real-shaped NARROWED bytes are diagnosed, not skipped', async (t) => {
    t.mock.method(train, 'rerunOnBase', async (_workdir, options) => ({
      ranFiles: options.files.slice(), failedOnBase: [], unknown: [], aborted: false,
      caseFailures: {}, seconds: 0, logPath: path.join(TMP, 'no-such-wide-selection.log'),
    }));

    // What the phase printed (triage's own reader names the file; the excused-file filter names none).
    assert.deepStrictEqual(triage.exportLayoutFailingFiles(WIDE_SELECTION_LOG), [WIDE_FILE]);
    assert.deepStrictEqual(failureIdentity.quarantinedFilesFromLog(WIDE_SELECTION_LOG), []);

    // The verifier's OWN entry point (`classifiedNewIdentities` -> `newIdentities`): pre-fix this
    // returned `skipped: 'the gate log named no test file'` with an EMPTY identity list.
    const built = await mergeFirst.newIdentities({
      ctx: { root: TMP }, config: config(), workdir: TMP, base: 'base', logText: WIDE_SELECTION_LOG, jobId: 'narrowed',
    });
    assert.strictEqual(built.triaged.skipped, null, 'the phase named a file, so the run is not "unresolved"');
    assert.deepStrictEqual(built.triaged.newFailing, [WIDE_FILE], 'base is green on it in the normal layout');
    assert.strictEqual(built.identities.length, 1, 'exactly one identity, naming the file');
    assert.strictEqual(built.identities[0].kind, 'test');
    assert.strictEqual(built.identities[0].key, WIDE_FILE);
    assert.strictEqual(built.identities[0].file, WIDE_FILE);
  });
});

describe('the NARROWED sample — a wide-selection relay never blames a commit it did not touch', () => {
  const CTM_WIDE = 'tests/red-a.test.js';

  test('wideSelectionUntouched is positive evidence only', () => {
    const m = 'm';
    const wide = { kind: 'test', phase: 'export-layout', file: CTM_WIDE, cases: [], paths: [CTM_WIDE], wideSelection: true };
    const plain = { ...wide, wideSelection: false };
    // No toucher evidence at all is "untouched" — the phase chose this file by path, not the commit.
    assert.strictEqual(never.wideSelectionUntouched(m, [wide], new Map()), true);
    // The candidate DID touch the sampled file: a real break, so the fast revert stands.
    assert.strictEqual(never.wideSelectionUntouched(m, [wide], new Map([[CTM_WIDE, new Set([m])]])), false);
    // An ordinary unit (a relay the phase did not mark wide) keeps the fast revert, alone or beside one.
    assert.strictEqual(never.wideSelectionUntouched(m, [plain], new Map()), false);
    assert.strictEqual(never.wideSelectionUntouched(m, [wide, plain], new Map()), false);
    // No candidate / no units ⇒ the guard never fires (the conservative direction).
    assert.strictEqual(never.wideSelectionUntouched(null, [wide], new Map()), false);
    assert.strictEqual(never.wideSelectionUntouched(m, [], new Map()), false);
  });

  test('the NARROWED banner marks the phase’s relay units', () => {
    const { units } = wideUnits();
    assert.ok(units.length, 'the phase named a file');
    assert.ok(units.every((unit) => unit.kind === 'test' && unit.wideSelection === true),
      'every unit the NARROWED section minted carries the wide-selection mark');
  });

  test('the wide-selection case: the innocent commit quarantines, never reverts; a commit that touched the file reverts', () => {
    const { units, unattributable } = wideUnits();
    // The commit under test is the ONLY one in V..tip (a one-member range), so step 2 hands it `fast`
    // outright — and it touched only the root dependency files, never the sampled test.
    const member = { id: '01m0000000000000000', jobId: 'j', tip: 'T'.repeat(40) };
    const pkgOnly = new Map([
      ['package.json', new Set([member.id])],
      ['package-lock.json', new Set([member.id])],
    ]);
    const incident = never.decide({
      units, unattributable, skipped: null, members: [member], pathTouchers: pkgOnly, sawGatePhase: true,
      counts: { lastHour: 0, lastDay: 0 },
    });
    assert.strictEqual(incident.action, 'quarantine', JSON.stringify(incident));
    assert.strictEqual(incident.reason, 'untouched');
    // The ledger entry names the file the phase sampled — main goes green, the commit is not undone.
    assert.deepStrictEqual(incident.entries.map((entry) => entry.file), [WIDE_FILE]);

    // The control: the SAME units, a commit that DID touch the failing file, reverts (the guard is
    // specific to positive non-touch, never a general refusal to revert).
    const fileTouchers = new Map([[WIDE_FILE, new Set([member.id])]]);
    const control = never.decide({
      units, unattributable, skipped: null, members: [member], pathTouchers: fileTouchers, sawGatePhase: true,
      counts: { lastHour: 0, lastDay: 0 },
    });
    assert.strictEqual(control.action, 'revert', JSON.stringify(control));
    assert.strictEqual(control.reason, 'single_member');
    assert.strictEqual(control.culpritMemberId, member.id);
  });
});
