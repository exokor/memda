'use strict';
const S = require('../state');
const prunSummary = require('../parts/01-run-summary');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');



// Exercises tools/lib-test-gate-summary.sh's
// print_gate_summary() in isolation -- source it in a plain `bash -c` with
// fake PHASE_* arrays instead of shelling out to the whole gate.






{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; S.spawn = __split_t.spawn; S.spawnSync = __split_t.spawnSync; }

S.REPO_ROOT = path.join(S.__dirname, '..');
S.REPO_BIN_DIR = require('../../../tests/helpers/gate-synthetic-producer-fixture').REPO_BIN_DIR; // this tree's bin dir name
// The repository's own names for the two directories these fixtures model, both taken from the one
// layout table (tools/lib-repo-layout.js) and from Node's own resolution of the mask library this file
// requires: the CTM workspace directory, and the mask's repo-relative home ('tools/lib/lint-mask.js'
// there). A fixture that spells either as a literal is the same directory in one tree and a directory
// the other tree does not carry.
S.CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT).ctm;
S.LINT_MASK_REL = path.relative(S.REPO_ROOT, require.resolve('../../../tools/lib/lint-mask.js'));
S.LIB = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'lib-test-gate-summary.sh');
S.GATE = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-gate.sh');
S.LIB_CLASSES = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'lib-test-gate-classes.sh');
S.TEST_PLAN = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-plan.js');
S.TEST_IMPACT_GRAPH = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-impact-graph.js');
{ const __split_t = require('../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../../../tests/helpers/gate-synthetic-producer-fixture'); S.SYNTHETIC_SUPPORT_FILES = __split_t.SYNTHETIC_SUPPORT_FILES; S.isNodePhase = __split_t.isNodePhase; S.syntheticOverridePrefix = __split_t.syntheticOverridePrefix; S.writeSyntheticScopes = __split_t.writeSyntheticScopes; }
{ const __split_t = require('../../../tests/helpers/deflake-fixture'); S.sh = __split_t.sh; S.gitEnvFor = __split_t.gitEnvFor; }

// Every --fast run touches G1 (release-contracts, test-substrate,
// create-memda-unit, shared), G2 (ctm-unit, memda-unit) and G4
// (ctm-render-smoke-image, ctm-render-smoke-curated) -- give every phase a
// trivial default stub so a test only has to override the ones it cares about.
S.QUICK_STUBS = {
  'doc-lint': 'echo MARK_DOCLINT',
  'release-contracts': 'echo MARK_RELEASECONTRACTS',
  'test-substrate': 'echo MARK_TESTSUBSTRATE',
  'create-memda-unit': 'echo MARK_CREATEMEMDAUNIT',
  shared: 'echo MARK_SHARED',
  'ctm-lint': 'echo MARK_CTMLINT',
  'memda-lint': 'echo MARK_MEMDALINT',
  'ctm-unit': 'echo MARK_CTMUNIT',
  'memda-unit': 'echo MARK_MEMDAUNIT',
  'ctm-changed': 'true',
  'memda-changed': 'true',
  'root-selected': 'true',
  'shared-storage-selected': 'true',
  'create-memda-selected': 'true',
  'ctm-selected': 'true',
  'memda-selected': 'true',
  'ctm-full': 'echo MARK_CTMFULL',
  'memda-full': 'echo MARK_MEMDAFULL',
  'root-full': 'echo MARK_ROOTFULL',
  'ctm-render-smoke': 'echo MARK_CTMRENDERSMOKE',
  'ctm-render-smoke-image': 'echo MARK_CTMRENDERIMAGE',
  'ctm-render-smoke-curated': 'echo MARK_CTMRENDERCURATED',
  // These whole-tree phases
  // now register under --full UNCONDITIONALLY, not only from a commit's change set. A copied
  // fixture tree carries neither tools/lint-model-facts.js, tools/lint-shared-copy-parity.js,
  // tools/lint-model-roles.js nor parity/cli.js, so each one dies with MODULE_NOT_FOUND and a real
  // FULL-gate FAIL. Stubbed exactly like tests-integration/test-gate-classes.test/init/01.js's
  // quietOverrides does (same commit). `derived-fresh` is deliberately NOT stubbed: makeDagFixture
  // copies tools/landing-derived-paths.js and its index-copy sibling, so the fixture runs it for real.
  'model-facts-lint': 'true',
  'model-roles-lint': 'true',
  'shared-copy-parity-lint': 'true',
  'parity-catalogue-lint': 'true',
};

test('phase command construction failure records G1 release-contracts as not run without dispatching it', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  prunSummary.injectPhaseCommandConstructionFailure(fixtureRoot, 'release-contracts');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, { ...S.QUICK_STUBS, 'release-contracts': 'echo MARK_RELEASECONTRACTS' });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  prunSummary.assertPhaseCommandConstructionWasNotDispatched(result, 'release-contracts', 'MARK_RELEASECONTRACTS');
});

test('phase command construction failure records G2 ctm-unit as not run without dispatching it', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  prunSummary.injectPhaseCommandConstructionFailure(fixtureRoot, 'ctm-unit');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, { ...S.QUICK_STUBS, 'ctm-unit': 'echo MARK_CTMUNIT' });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  prunSummary.assertPhaseCommandConstructionWasNotDispatched(result, 'ctm-unit', 'MARK_CTMUNIT');
});

test('phase command construction failure records full G2 ctm-full as not run without dispatching it', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  prunSummary.injectPhaseCommandConstructionFailure(fixtureRoot, 'ctm-full');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, { ...S.QUICK_STUBS, 'ctm-full': 'echo MARK_CTMFULL' });
  const result = prunSummary.runDagGate(fixtureRoot, ['--full', '--phases-file', phasesFile]);
  prunSummary.assertPhaseCommandConstructionWasNotDispatched(result, 'ctm-full', 'MARK_CTMFULL');
});

test('phase command construction failure records G3 ctm-changed as not run without dispatching it', (t) => {
  const { fixtureRoot, gitEnv } = prunSummary.makeRenderInG2Fixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  prunSummary.injectPhaseCommandConstructionFailure(fixtureRoot, 'ctm-changed');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, { ...S.QUICK_STUBS, 'ctm-changed': 'echo MARK_CTMCHANGED' });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--changed', '--phases-file', phasesFile], gitEnv);
  prunSummary.assertPhaseCommandConstructionWasNotDispatched(result, 'ctm-changed', 'MARK_CTMCHANGED');
});

test('G0 owns project lint exactly once for fast and full lanes while G2 commands stay direct', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);
  const fast = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  const full = prunSummary.runDagGate(fixtureRoot, ['--full', '--phases-file', phasesFile]);
  for (const result of [fast, full]) {
    assert.equal(result.status, 0, result.out);
    assert.equal((result.out.match(/MARK_CTMLINT/g) || []).length, 1, result.out);
    assert.equal((result.out.match(/MARK_MEMDALINT/g) || []).length, 1, result.out);
  }
  const gateSource = fs.readFileSync(S.GATE, 'utf8');
  assert.doesNotMatch(gateSource, /lint-then-test\.js/);
  assert.match(gateSource, /node bin\/run-test-suite\.js --tier unit/);
  assert.match(gateSource, /node tests\/run-hermetic\.js --tier unit/);
});

test('readiness watcher rechecks files created during watcher registration', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ready-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const readyFile = path.join(dir, 'ready');
  let notify;
  let closes = 0;
  const ready = prunSummary.waitForPaths([readyFile], {
    watch(_dir, listener) {
      notify = listener;
      fs.writeFileSync(readyFile, 'ready');
      return { close() { closes += 1; } };
    },
  });
  let resolved = false;
  ready.then(() => { resolved = true; });
  await Promise.resolve();
  try { assert.equal(resolved, true, 'readiness created before watcher attachment must be observed'); }
  finally { if (!resolved) notify(); await ready; }
  assert.equal(closes, 1);
});

test('readiness polling observes state when filesystem notifications are absent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ready-no-event-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ready');
  let poll;
  let closes = 0;
  const ready = prunSummary.waitForPaths([file], {
    watch() { return { close() { closes += 1; } }; },
    setTimeoutFn(callback) { poll = callback; },
  });
  await Promise.resolve();
  assert.equal(typeof poll, 'function');
  fs.writeFileSync(file, 'ready');
  poll();
  await ready;
  assert.equal(closes, 1);
});

// (a) G1 concurrency: every member reaches a shared ready/release barrier
// before any can finish, proving the group starts them concurrently without a
// wall-clock threshold.
test('(a): G1 starts every member before a shared release barrier opens', async () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const release = path.join(fixtureRoot, 'g1.release');
  const ready = (name) => path.join(fixtureRoot, `g1.${name}.ready`);
  const barrier = (name, marker) => `touch ${prunSummary.shQuote(ready(name))}; while [ ! -f ${prunSummary.shQuote(release)} ]; do sleep 0.05; done; echo ${marker}`;
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'release-contracts': barrier('release', 'MARK_RELEASECONTRACTS'),
    'test-substrate': barrier('substrate', 'MARK_TESTSUBSTRATE'),
    'create-memda-unit': barrier('create', 'MARK_CREATEMEMDAUNIT'),
    shared: barrier('shared', 'MARK_SHARED'),
  });
  const gate = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  await prunSummary.waitForPaths(['release', 'substrate', 'create', 'shared'].map(ready));
  assert.equal(gate.child.exitCode, null, 'the gate must still be waiting at the shared barrier');
  fs.writeFileSync(release, 'open\n');
  const result = await gate.done;
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /\[test-gate\] group G1: release-contracts ∥ test-substrate ∥ create-memda-unit ∥ shared/);
  for (const name of ['release-contracts', 'test-substrate', 'create-memda-unit', 'shared']) assert.match(result.out, new RegExp(`\\[test-gate\\] PASS {2}${name}`));
});

// (b) the G1 join is DEFERRED. G1's members hold a barrier open;
// G2 is built and launched as soon as it is built, without waiting for them. The report order is
// unchanged (G1's rows still precede G2's) -- only the join moved.
//
// Launched G2 at its build site but still joined G1 a few lines earlier, so this test used to
// pin "a G2 member can see a G1 member's marker". The change removes exactly that join, and the marker
// premise is what it removes: what must hold instead is that G2 STARTS while G1 is still running.
test('(b): G2 launches while G1 is still running and the report order is kept', async () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const release = path.join(fixtureRoot, 'g1.release');
  const ready = path.join(fixtureRoot, 'g1.shared.ready');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    shared: `touch ${prunSummary.shQuote(ready)}; while [ ! -f ${prunSummary.shQuote(release)} ]; do sleep 0.05; done; echo MARK_SHARED`,
  });
  const gate = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  let result;
  try {
    await prunSummary.waitForPaths([ready]);
    // G1's shared member is still blocked at its own barrier: G2 must already have been launched,
    // and G1 must not have been reported (its join is the thing that was deferred).
    await S.waitFor(() => /\[test-gate\] launched group G2: ctm-unit ∥ memda-unit/.test(gate.output()), { label: 'G2 launched while G1 was still running' });
    assert.doesNotMatch(gate.output(), /\[test-gate\] PASS {2}shared/, 'G1 cannot have been reported yet');
  } finally {
    fs.writeFileSync(release, 'open\n');
    result = await gate.done;
  }
  assert.equal(result.status, 0, result.out);
  // The deferral reordered nothing: G1's transcript and rows still come first.
  assert.ok(
    result.out.indexOf('[test-gate] PASS  shared') < result.out.indexOf('[test-gate] PASS  ctm-unit'),
    `G1's rows must precede G2's:\n${result.out}`,
  );
});

// (c) a failing background member fails the gate and does not cancel its
// sibling -- the sibling's PASS line is still present.
test('(c): a failing group member fails the gate without cancelling its still-running sibling', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'release-contracts': 'exit 1',
    'test-substrate': 'sleep 1 && echo MARK_TESTSUBSTRATE',
  });

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);

  assert.notStrictEqual(result.status, 0, 'a failing member must fail the gate');
  assert.match(result.out, /\[test-gate\] FAIL {2}release-contracts \(exit 1/);
  assert.match(result.out, /\[test-gate\] PASS {2}test-substrate/);
  assert.match(result.out, /VERDICT: FAIL \(release-contracts\)/);
});

test('a corrupted producer receipt reaches INCONCLUSIVE, not an invented test failure', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  // The sibling observes the completed rc write, corrupts it, then finishes.
  // Reporting cannot begin until that sibling exits; no elapsed-time race.
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'release-contracts': 'echo REAL_OUTPUT',
    shared: 'while [ "$(cat "$GATE_TMP/release-contracts.rc" 2>/dev/null)" != "0" ]; do sleep 0.05; done; echo garbage > "$GATE_TMP/release-contracts.rc"; echo MARK_SHARED',
  });

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);

  assert.equal(result.status, 3, 'a corrupted receipt is infrastructure inconclusive');
  assert.match(result.out, /\[test-infra\] producer-result-missing phase=release-contracts/);
  assert.match(result.out, /\[test-gate\] INCONCLUSIVE {2}release-contracts/);
  // The corrupted sidecar is still reported, from the JOIN-time receipt (the deferred
  // validation reads the group's own producers-valid receipt, so this row survives the replay).
  assert.match(result.out, /\[test-gate\] INCONCLUSIVE {2}node-evidence-G1 \(/);
  // G2 is launched before the deferred G1 validation settles NODE_EVIDENCE_VALID, so
  // ctm-unit/memda-unit RUN -- and pass -- instead of being reported not-run as they were when the
  // join still preceded G2's build. The verdict stays INCONCLUSIVE with the same exit status; only
  // the phases the gate refused to run moved (NODE_EVIDENCE_VALID gates the
  // verdict, not the launch).
  assert.match(result.out, /\[test-gate\] PASS {2}ctm-unit/);
  assert.match(result.out, /\[test-gate\] PASS {2}memda-unit/);
  assert.match(result.out, /VERDICT: INCONCLUSIVE \(release-contracts node-evidence-G1 ctm-render-smoke-image ctm-render-smoke-curated\)/);
});

test('parent group collection blocks a dependent browser after a dead producer has no receipt', (t) => {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-dead-producer-'));
  const browserMarker = path.join(gateTmp, 'browser-started');
  t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));
  const source = fs.readFileSync(S.GATE, 'utf8');
  const start = source.indexOf('remove_background_pid()');
  const end = source.indexOf('\n# One-member groups stay readable', start);
  assert.ok(start >= 0 && end > start, 'extract real run_phase_group primitive');
  const primitive = source.slice(start, end);
  const script = `
    set -uo pipefail
    GATE_TMP=${prunSummary.shQuote(gateTmp)}; SCRIPT_ROOT=/tmp
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0; BACKGROUND_PIDS=()
    source ${prunSummary.shQuote(S.LIB)}
    run_phase_member() { if [ "$1" = dead-node ]; then return 7; fi; echo 0 > "$GATE_TMP/$1.rc"; echo 0 > "$GATE_TMP/$1.sec"; echo detail > "$GATE_TMP/$1.detail"; }
    stop_progress_observer() { return 0; }
    node() { :; }
    ${primitive}
    run_phase_group primitive dead-node ignored live-node ignored
    if [ "$GROUP_PRODUCERS_VALID" -eq 1 ]; then touch ${prunSummary.shQuote(browserMarker)}; else report_phase_not_run ctm-render-selected 'dependent node producer result missing'; fi
    TOTAL_SECONDS=0; print_gate_summary
    exit "$OVERALL_STATUS"
  `;
  const result = require('node:child_process').spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.equal(fs.existsSync(browserMarker), false, 'dependent browser never starts');
  assert.match(result.stdout, /producer-result-missing phase=dead-node wait-status=7 test-verdict=UNKNOWN/);
  assert.match(result.stdout, /INCONCLUSIVE  ctm-render-selected \(test verdict UNKNOWN: not run/);
  assert.doesNotMatch(result.stdout, /PASS  ctm-render-selected/);
});

test('a transcript relay failure retains scratch and cannot qualify a browser after native receipts', (t) => {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-relay-fail-')); t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));
  const source = fs.readFileSync(S.GATE, 'utf8'), start = source.indexOf('remove_background_pid()'), end = source.indexOf('\n# One-member groups stay readable', start);
  const primitive = source.slice(start, end);
  const script = `
    set -uo pipefail; GATE_TMP=${prunSummary.shQuote(gateTmp)}; SCRIPT_ROOT=/tmp; RETAIN_GATE_TMP=0
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0; BACKGROUND_PIDS=()
    source ${prunSummary.shQuote(S.LIB)}
    run_phase_member() { echo "$1" > "$GATE_TMP/$1.log"; if [ "$1" = phase-fail ]; then echo 1 > "$GATE_TMP/$1.rc"; else echo 0 > "$GATE_TMP/$1.rc"; fi; echo 0 > "$GATE_TMP/$1.sec"; echo detail > "$GATE_TMP/$1.detail"; }
    stop_progress_observer() { return 0; }; node() { :; }
    cat() { if [ "${'$'}{1:-}" = "$GATE_TMP/phase-ok.log" ]; then return 7; fi; command cat "${'$'}@"; }
    ${primitive}
    run_phase_group primitive phase-ok 0 phase-fail 1
    TOTAL_SECONDS=0; print_gate_summary
    echo "VALID=$GROUP_PRODUCERS_VALID RETAIN=$RETAIN_GATE_TMP OVERALL=$OVERALL_STATUS"
  `;
  const out = S.execFileSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.match(out, /PASS  phase-ok/);
  assert.match(out, /FAIL  phase-fail \(exit 1/);
  assert.match(out, /INCONCLUSIVE  phase-ok-transcript-relay/);
  assert.match(out, /VALID=0 RETAIN=1 OVERALL=1/);
  assert.match(out, /VERDICT: FAIL \(phase-fail; inconclusive: phase-ok-transcript-relay\)/);
});

test('stream relay status preserves native failure precedence', () => {
  const source = fs.readFileSync(S.GATE, 'utf8'), start = source.indexOf('stream_phase_output()'), end = source.indexOf('\nrun_phase_member()', start);
  const helper = source.slice(start, end);
  const script = `set -uo pipefail; ${helper}\ncat() { command cat >/dev/null; return 7; }; stream_phase_output bash -c 'exit 0'; echo ZERO=$?; stream_phase_output bash -c 'exit 1'; echo ONE=$?`;
  const out = S.execFileSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.match(out, /ZERO=3/);
  assert.match(out, /ONE=1/);
});

// The invocation roots under
// <root>/tests/.results/ are never removed by gate_cleanup (the phase's
// completed.json points INTO one), so ensure_node_evidence reaps the old ones
// instead. Same isolation pattern as the cases above: extract the real
// primitive out of tools/test-gate.sh and drive it in a `bash -c` with a private
// results dir -- no gate run, no host port, no shared state.
test('the node-evidence reaper keeps the newest 20 and removes only roots older than 7 days', (t) => {
  const resultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-node-evidence-reap-'));
  t.after(() => fs.rmSync(resultsDir, { recursive: true, force: true }));
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();
  // fs.utimesSync (not `touch -t`) so the ages are exact and timezone-free:
  // `-mtime +7` is find's own 24 h-day rounding, which an 8-day mtime clears.
  const makeRoot = (name, ageMs) => {
    const dir = path.join(resultsDir, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.utimesSync(dir, (now - ageMs) / 1000, (now - ageMs) / 1000);
    return dir;
  };
  const current = makeRoot('node-evidence.current', 0);
  // The newest 20 (the current root plus these 19) must survive.
  const newest = [];
  for (let index = 0; index < 19; index += 1) newest.push(makeRoot(`node-evidence.keep${String(index).padStart(2, '0')}`, DAY_MS + index * 60_000));
  // Ranked 21st: beyond the newest 20, but far too young to age out.
  const youngExtra = makeRoot('node-evidence.young-extra', 2 * DAY_MS);
  const stale = [makeRoot('node-evidence.stale-a', 8 * DAY_MS), makeRoot('node-evidence.stale-b', 9 * DAY_MS)];

  const source = fs.readFileSync(S.GATE, 'utf8');
  const start = source.indexOf('reap_stale_node_evidence()');
  const end = source.indexOf('\n}\n', start) + 3;
  assert.ok(start >= 0 && end > start && end > start + 100, 'extract the real node-evidence reaper primitive');
  const script = `set -uo pipefail\n${source.slice(start, end)}\nreap_stale_node_evidence ${prunSummary.shQuote(resultsDir)} ${prunSummary.shQuote(current)}\n`;
  const result = S.spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);

  assert.deepEqual(result.stdout.split('\n').filter(Boolean).sort(), stale.map((dir) => `[test-gate] node-evidence reaped: ${dir}`).sort(),
    'exactly one line per removal, for the stale roots only');
  const remaining = fs.readdirSync(resultsDir).sort();
  assert.equal(remaining.length, 21, `the newest 20 plus the too-young extra survive: ${remaining.join(', ')}`);
  for (const dir of [current, youngExtra, ...newest]) assert.equal(fs.existsSync(dir), true, `${path.basename(dir)} was never removed`);
  for (const dir of stale) assert.equal(fs.existsSync(dir), false, `${path.basename(dir)} aged out`);
  assert.equal(remaining.includes(path.basename(current)), true, 'the current gate root is never a candidate');
});

// (d) the transcript still contains `>>> name`, PASS/FAIL with the attribution fields, the
// host line, `total:`, `VERDICT:`.
test('(d): the transcript keeps every field through the DAG executor', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] >>> ctm-unit/);
  assert.match(result.out, /\[test-gate\] PASS {2}ctm-unit \(\d+s wall, [\d.?]+ cpu-s, (?:[\d.?]+|n\/a) cores, idle@start [\d.?]+, foreign-test-procs [\d?]+, admission-wait \d+s\)/);
  assert.match(result.out, /\[test-gate\] host: [\d?]+ cores, idle@start/);
  assert.match(result.out, /\[test-gate\] total: \d+s/);
  assert.match(result.out, /\[test-gate\] VERDICT: PASS/);
});

// A one-member group behaves EXACTLY like
// today's serial phase -- streamed live, not buffered until the phase ends.
// ctm-render-smoke-image (G4, non-full/non-commit) is always a one-member
// group in --fast mode, so it's the real call site this exercises (not a
// synthetic one). The stub prints a marker, then waits for explicit release.
// before finishing -- if the gate buffered the member's output (the streaming
// mode was missing, or a regression reintroduces
// buffering for n==1), the marker would only appear on the gate's stdout
// together with the PASS line, ~3s after the gate started, not near-instantly.
// The binding rule: the gate exports
// CTM_RENDER_RUN_ID="gate-<gate-pid>-<phase>" AROUND phase_cmd()'s result --
// so a test's PHASE_CMD_* stub observes it too, not just the real default
// command. `$$` in that export is the GATE's own pid (this spawned bash
// process's pid), not the eventual npm/playwright child's.
test('render phase stub commands receive CTM_RENDER_RUN_ID="gate-<gate-pid>-<phase>"', async () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const markerFile = path.join(fixtureRoot, 'run-id-marker.txt');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-render-smoke-image': `echo "RUN_ID=$CTM_RENDER_RUN_ID" > ${prunSummary.shQuote(markerFile)}`,
  });

  const result = await new Promise((resolve) => {
    const child = S.spawn('bash', [path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh'), '--fast', '--phases-file', phasesFile], {
      cwd: fixtureRoot,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (status) => resolve({ status, out, gatePid: child.pid }));
  });

  assert.equal(result.status, 0, result.out);
  const marker = fs.readFileSync(markerFile, 'utf8').trim();
  assert.equal(marker, `RUN_ID=gate-${result.gatePid}-ctm-render-smoke-image`, result.out);
});

test('failed render phases retain distinct private artifacts outside a disposable gate tree', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const artifactDirs = [];
  t.after(() => {
    for (const dir of artifactDirs) {
      if (dir.startsWith(`${os.tmpdir()}${path.sep}ctm-render-`)) fs.rmSync(dir, { recursive: true, force: true });
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-render-smoke-image': 'mkdir -p "$CTM_RENDER_OUTPUT_DIR"; printf image > "$CTM_RENDER_OUTPUT_DIR/evidence.txt"',
    'ctm-render-smoke-curated': 'mkdir -p "$CTM_RENDER_OUTPUT_DIR"; printf curated > "$CTM_RENDER_OUTPUT_DIR/evidence.txt"; exit 1',
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile], { CTM_RENDER_OUTPUT_DIR: undefined });
  assert.notEqual(result.status, 0, result.out);
  const matches = [...result.out.matchAll(/^\[test-gate\] render artifacts \(([^)]+)\): (.+)$/gm)];
  assert.deepEqual(matches.map((match) => match[1]), ['ctm-render-smoke-image', 'ctm-render-smoke-curated'], result.out);
  for (const match of matches) {
    const dir = match[2];
    artifactDirs.push(dir);
    assert.ok(path.isAbsolute(dir) && !dir.startsWith(`${fixtureRoot}${path.sep}`), dir);
    // fsevents-churn: a PASSING phase's default directory is removed (it was one
    // leaked $TMPDIR entry per phase per run); only the failed phase keeps its evidence.
    if (match[1] === 'ctm-render-smoke-image') {
      assert.equal(fs.existsSync(dir), false, `passing phase left ${dir}`);
      continue;
    }
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
    assert.equal(fs.readFileSync(path.join(dir, 'evidence.txt'), 'utf8'), 'curated');
  }
  assert.notEqual(artifactDirs[0], artifactDirs[1]);
  assert.match(result.out, /\[test-gate\] VERDICT: FAIL \(ctm-render-smoke-curated\)/);
});

test('an explicit render output directory remains the exact caller-owned destination', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-caller-'));
  t.after(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(outputDir, { recursive: true, force: true });
  });
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-render-smoke-image': 'printf image > "$CTM_RENDER_OUTPUT_DIR/image.txt"',
    'ctm-render-smoke-curated': 'printf curated > "$CTM_RENDER_OUTPUT_DIR/curated.txt"',
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile], { CTM_RENDER_OUTPUT_DIR: outputDir });
  assert.equal(result.status, 0, result.out);
  const matches = [...result.out.matchAll(/^\[test-gate\] render artifacts \(([^)]+)\): (.+)$/gm)];
  assert.deepEqual(matches.map((match) => match[2]), [outputDir, outputDir], result.out);
  assert.equal(fs.readFileSync(path.join(outputDir, 'image.txt'), 'utf8'), 'image');
  assert.equal(fs.readFileSync(path.join(outputDir, 'curated.txt'), 'utf8'), 'curated');
});

test('curated render inherits the npm watchdog without a gate-level timeout override', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const markerFile = path.join(fixtureRoot, 'curated-timeout.txt');
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-render-smoke-curated': `printf '%s' "\${CTM_RENDER_GLOBAL_TIMEOUT_MS-unset}" > ${prunSummary.shQuote(markerFile)}`,
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile], { CTM_RENDER_GLOBAL_TIMEOUT_MS: undefined });
  assert.equal(result.status, 0, result.out);
  assert.equal(fs.readFileSync(markerFile, 'utf8'), 'unset');
});

test('a one-member group streams output before its release barrier opens', async () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const ready = path.join(fixtureRoot, 'render.ready');
  const release = path.join(fixtureRoot, 'render.release');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-render-smoke-image': `echo MARKER_LIVE; touch ${prunSummary.shQuote(ready)}; while [ ! -f ${prunSummary.shQuote(release)} ]; do sleep 0.05; done; echo MARK_CTMRENDERIMAGE`,
  });
  const gate = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  let result;
  try {
    await prunSummary.waitForPaths([ready]);
    await S.waitFor(() => /MARKER_LIVE/.test(gate.output()), { label: 'member marker streamed before release' });
    assert.match(gate.output(), /MARKER_LIVE/, 'the member marker must stream before completion');
    assert.doesNotMatch(gate.output(), /\[test-gate\] PASS {2}ctm-render-smoke-image/);
  } finally {
    fs.writeFileSync(release, 'open\n');
    result = await gate.done;
  }
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /\[test-gate\] PASS {2}ctm-render-smoke-image/);
});

test('streamed large transcript reaches its sentinel and preserves a native failure through the relay', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-render-smoke-image': "node -e 'process.stdout.write(\"X\".repeat(65536))'; echo STREAM_SENTINEL; exit 1",
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  assert.equal(result.status, 1, result.out);
  assert.match(result.out, /STREAM_SENTINEL/);
  assert.match(result.out, /FAIL  ctm-render-smoke-image \(exit 1,/);
  assert.doesNotMatch(result.out, /Resource temporarily unavailable|EAGAIN/);
});

test('observer groups replay exact large buffered transcripts and retain stream sentinels', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const y = 'Y'.repeat(1024 * 1024), z = 'Z'.repeat(1024 * 1024), x = 'X'.repeat(65536);
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-unit': `node -e 'process.stdout.write("Y".repeat(1024*1024));process.stdout.write("\\nY_SENTINEL\\n")'`,
    'memda-unit': `node -e 'process.stdout.write("Z".repeat(1024*1024));process.stdout.write("\\nZ_SENTINEL\\n")'`,
    'ctm-render-smoke-image': `node -e 'process.stdout.write("X".repeat(65536));process.stdout.write("\\nX_SENTINEL\\n")'`,
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile], {}, 8 * 1024 * 1024);
  assert.equal(result.status, 0, result.out.slice(-4000));
  for (const [payload, sentinel] of [[y, 'Y_SENTINEL'], [z, 'Z_SENTINEL'], [x, 'X_SENTINEL']]) {
    assert.ok(result.out.includes(payload), `exact ${sentinel} payload`);
    assert.match(result.out, new RegExp(sentinel));
  }
  assert.doesNotMatch(result.out, /Resource temporarily unavailable|EAGAIN/);
  assert.match(result.out, /VERDICT: PASS/);
});

test('a multi-member group publishes progress before both ready members are released and preserves declaration replay', async () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const release = path.join(fixtureRoot, 'progress.release');
  const ready = (name) => path.join(fixtureRoot, `progress.${name}.ready`);
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-unit': `echo '[browser-selection] shard 1/2 start: ctm'; touch ${prunSummary.shQuote(ready('ctm'))}; node -e 'const fs=require("fs"),file=process.argv[1];require("./${S.REPO_BIN_DIR}/wait-for").waitFor(()=>fs.existsSync(file),{timeoutMs:120000,label:"fixture release"}).catch(error=>{process.stderr.write(String(error));process.exitCode=1})' ${prunSummary.shQuote(release)}; echo MARK_CTMUNIT`,
    'memda-unit': `echo '[browser-selection] shard 1/2 start: memda'; touch ${prunSummary.shQuote(ready('memda'))}; node -e 'const fs=require("fs"),file=process.argv[1];require("./${S.REPO_BIN_DIR}/wait-for").waitFor(()=>fs.existsSync(file),{timeoutMs:120000,label:"fixture release"}).catch(error=>{process.stderr.write(String(error));process.exitCode=1})' ${prunSummary.shQuote(release)}; echo MARK_MEMDAUNIT`,
  });
  const gate = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  let result;
  try {
    await prunSummary.waitForPaths([ready('ctm'), ready('memda')]);
    await S.waitFor(() => /\[test-gate\] progress group=G2 phase=ctm-unit state=running.*event=.*browser-selection/.test(gate.output()) && /\[test-gate\] progress group=G2 phase=memda-unit state=running.*event=.*browser-selection/.test(gate.output()), { label: 'group progress before release' });
    assert.match(gate.output(), /\[test-gate\] progress group=G2 phase=ctm-unit state=running/);
    assert.match(gate.output(), /\[test-gate\] progress group=G2 phase=memda-unit state=running/);
    assert.doesNotMatch(gate.output(), /MARK_CTMUNIT|MARK_MEMDAUNIT/);
  } finally {
    fs.writeFileSync(release, 'open\n');
    result = await gate.done;
  }
  assert.equal(result.status, 0, result.out);
  assert.ok(result.out.indexOf('MARK_CTMUNIT') < result.out.indexOf('MARK_MEMDAUNIT'), result.out);
  assert.match(result.out, /\[test-gate\] VERDICT: PASS/);
});

test('EISDIR shutdown publication reports progress observer INCONCLUSIVE without a PASS verdict', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture(); t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, { ...S.QUICK_STUBS,
    'ctm-unit': 'mkdir "$GATE_TMP/G2.progress.stop"; echo MARK_EISDIR',
    'memda-unit': 'echo MARK_MEMDAUNIT',
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  assert.equal(result.status, 3, result.out);
  assert.match(result.out, /MARK_EISDIR/);
  assert.match(result.out, /\[test-gate\] PASS  ctm-unit/);
  assert.match(result.out, /progress-observer-G2.*UNKNOWN/);
  assert.match(result.out, /VERDICT: INCONCLUSIVE/);
  assert.doesNotMatch(result.out, /VERDICT: PASS/);
  const log = result.out.match(/progress group=G2 phase=ctm-unit state=running[^\n]* log=([^\s]+)/)?.[1];
  if (log) fs.rmSync(path.dirname(log), { recursive: true, force: true });
});

test('failing G2 member still waits for its released sibling and reports FAIL', async () => {
  const fixtureRoot=prunSummary.makeDagFixture();const release=path.join(fixtureRoot,'fail.release'),ready=path.join(fixtureRoot,'fail.ready');
  const phasesFile=prunSummary.writeDagPhasesFile(fixtureRoot,{...S.QUICK_STUBS,'ctm-unit':'echo MARK_FAIL; exit 1','memda-unit':`touch ${prunSummary.shQuote(ready)}; node -e 'const fs=require("fs"),p=process.argv[1];require("./${S.REPO_BIN_DIR}/wait-for").waitFor(()=>fs.existsSync(p),{timeoutMs:120000,label:"sibling release"}).catch(error=>{process.stderr.write(String(error));process.exitCode=1})' ${prunSummary.shQuote(release)}; echo MARK_SIBLING`});
  const gate=prunSummary.spawnDagGate(fixtureRoot,['--fast','--phases-file',phasesFile]);let result;try{await prunSummary.waitForPaths([ready]);assert.equal(gate.child.exitCode,null);}finally{fs.writeFileSync(release,'open\n');result=await gate.done;fs.rmSync(fixtureRoot,{recursive:true,force:true});}
  assert.equal(result.status,1,result.out);assert.match(result.out,/MARK_SIBLING/);assert.match(result.out,/VERDICT: FAIL/);assert.doesNotMatch(result.out,/VERDICT: INCONCLUSIVE/);
});

// (e) two gates started 1s apart both run (no "waiting for gate pid" text
// anywhere; grep the script for the string -> absent).
test('(e): the gate script never mentions the retired host-wide lock wait', () => {
  const source = fs.readFileSync(S.GATE, 'utf8');
  assert.doesNotMatch(source, /waiting for gate pid/);
  // The mutex functions themselves are gone -- only a doc comment,
  // in past tense, may still name them as history.
  assert.doesNotMatch(source, /^acquire_gate_lock\(\)|^release_gate_lock\(\)/m);
  assert.doesNotMatch(source, /^GATE_LOCK_DIR=/m);
});

test('(e): two gates reach their own member barriers without a host-wide wait', async () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const ready = path.join(fixtureRoot, 'two-gates.ready');
  const release = path.join(fixtureRoot, 'two-gates.release');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-unit': `echo $$ >> ${prunSummary.shQuote(ready)}; while [ ! -f ${prunSummary.shQuote(release)} ]; do sleep 0.05; done; echo MARK_CTMUNIT`,
  });
  const first = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  const second = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  let results;
  try {
    await S.waitFor(() => {
      try { return fs.readFileSync(ready, 'utf8').trim().split(/\s+/).filter(Boolean).length >= 2; }
      catch { return false; }
    }, { label: 'both gates at their member barriers' });
    assert.equal(first.child.exitCode, null);
    assert.equal(second.child.exitCode, null);
  } finally {
    // Always open the barrier and drain both gate processes, including when a
    // readiness assertion fails, so no watcher or child survives this test.
    if (!fs.existsSync(release)) fs.writeFileSync(release, 'open\n');
    results = await Promise.all([first.done, second.done]);
  }
  for (const result of results) {
    assert.equal(result.status, 0, result.out);
    assert.doesNotMatch(result.out, /waiting for gate pid/);
  }
});

// (f) --no-lock prints the no-op line and runs.
test('(f): --no-lock prints the harmless no-op line and the gate still runs', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--no-lock']);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /--no-lock is a no-op since the capacity broker; flag removed next release/);
  assert.match(result.out, /VERDICT: PASS/);
});

test('(g): SIGTERM to the gate kills its background phase member AND that member\'s own child', async (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const pidFile = path.join(fixtureRoot, 'member.pid');
  const sleepPidFile = path.join(fixtureRoot, 'member.sleep.pid');
  const doneFile = path.join(fixtureRoot, 'member.done');
  // Single-quoted (shQuote) so `$$`/`$!` are evaluated by the MEMBER's own
  // `bash -c "$cmd"` (run_phase_member), not baked in at `source
  // "$PHASES_FILE"` time in the gate's own shell (a
  // double-quoted PHASE_CMD_* value expands `$$` immediately, recording the
  // GATE's pid, not the member's -- the old test asserted the wrong thing and
  // could never have caught a broken kill_tree). Records TWO pids: the member
  // shell's own ($$) and its backgrounded blocking child's ($!), proving
  // kill_tree reaches the whole subtree, not just the top process.
  const memberScript = `echo $$ > ${prunSummary.shQuote(pidFile)}; tail -f /dev/null & echo $! > ${prunSummary.shQuote(sleepPidFile)}; wait; touch ${prunSummary.shQuote(doneFile)}`;
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-unit': memberScript,
  });

  const child = S.spawn('bash', [path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh'), '--fast', '--phases-file', phasesFile], {
    cwd: fixtureRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Deterministic teardown (a past EXIT-HANG): the gate cancels its own
  // subtree, but a member child it misses is reparented to init and keeps the write end
  // of the gate's stdout pipe open, so `close` never fires and the file ends with every
  // TAP record passed and no plan. Kill the recorded pids and reap the gate on EVERY
  // exit path -- including an assertion or readiness failure before the SIGTERM.
  t.after(() => {
    prunSummary.killRecordedPids([pidFile, sleepPidFile]);
    prunSummary.reapFixtureChild(child);
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });

  await S.waitFor(() => fs.existsSync(pidFile) && fs.existsSync(sleepPidFile), { intervalMs: 25, label: 'owned cancellation fixture ready' });
  assert.ok(fs.existsSync(pidFile), `member never started; output so far:\n${out}`);
  assert.ok(fs.existsSync(sleepPidFile), `member's sleep child never started; output so far:\n${out}`);
  const memberPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  const sleepPid = Number(fs.readFileSync(sleepPidFile, 'utf8').trim());
  assert.ok(Number.isInteger(memberPid) && memberPid > 1, `expected a real recorded member pid, got ${memberPid} -- output:\n${out}`);
  assert.ok(Number.isInteger(sleepPid) && sleepPid > 1, `expected a real recorded sleep pid, got ${sleepPid} -- output:\n${out}`);
  assert.ok(prunSummary.isAlive(memberPid), `member pid ${memberPid} must be alive before SIGTERM`);
  assert.ok(prunSummary.isAlive(sleepPid), `sleep pid ${sleepPid} must be alive before SIGTERM`);

  child.kill('SIGTERM');
  await prunSummary.awaitChildClose(child);

  const memberDead = await prunSummary.waitUntilDead(memberPid);
  const sleepDead = await prunSummary.waitUntilDead(sleepPid);
  assert.strictEqual(memberDead, true, `expected the background member (pid ${memberPid}) to be dead after cancellation`);
  assert.strictEqual(sleepDead, true, `expected the member's sleep child (pid ${sleepPid}) to be dead after cancellation`);
  assert.strictEqual(fs.existsSync(doneFile), false, 'a cancelled phase must never continue past its child wait');
});

test('a stale foreign BACKGROUND_PIDS entry is retained without signalling its sentinel', async (t) => {
  const fixtureRoot = prunSummary.makeDagFixture(), foreign = S.spawn('tail', ['-f', '/dev/null'], { stdio: 'ignore' });
  t.after(() => { try { foreign.kill('SIGKILL'); } catch { /* owned fixture child */ } });
  const pidFile = path.join(fixtureRoot, 'owned.pid'), childFile = path.join(fixtureRoot, 'owned.child.pid');
  const retainedScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-retained-scratch-'));
  const retainedWt = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-retained-wt-'));
  const scratchSentinel = path.join(retainedScratch, 'sentinel'), wtSentinel = path.join(retainedWt, 'sentinel'), actualTmpFile = path.join(retainedScratch, 'actual-gate-tmp');
  fs.writeFileSync(scratchSentinel, 'scratch'); fs.writeFileSync(wtSentinel, 'worktree');
  t.after(() => fs.rmSync(retainedScratch, { recursive: true, force: true })); t.after(() => fs.rmSync(retainedWt, { recursive: true, force: true }));
  const gatePath = path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh');
  fs.writeFileSync(gatePath, fs.readFileSync(gatePath, 'utf8').replace('BACKGROUND_PIDS=()', 'BACKGROUND_PIDS=()\nprintf "%s" "$GATE_TMP" > "$ACTUAL_GATE_TMP_FILE"\nBACKGROUND_PIDS+=("$FOREIGN_PID")\nWT_DIR="$OWNED_WT_DIR"'));
  const member = `echo $$ > ${prunSummary.shQuote(pidFile)}; tail -f /dev/null & echo $! > ${prunSummary.shQuote(childFile)}; wait`;
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, { ...S.QUICK_STUBS, 'ctm-unit': member });
  const gate = S.spawn('bash', [gatePath, '--fast', '--phases-file', phasesFile], { cwd: fixtureRoot, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: retainedScratch, FOREIGN_PID: String(foreign.pid), OWNED_WT_DIR: retainedWt, ACTUAL_GATE_TMP_FILE: actualTmpFile } });
  // Deterministic teardown (a past EXIT-HANG): this member also backgrounds a
  // `tail`; if the gate's cancellation misses it, the orphan holds the gate's stdout pipe
  // and `close` never fires. Kill the recorded member/child pids and reap the gate on
  // every exit path -- the `foreign` sentinel above is killed by its own t.after.
  t.after(() => {
    prunSummary.killRecordedPids([pidFile, childFile]);
    prunSummary.reapFixtureChild(gate);
  });
  let output = ''; gate.stdout.on('data', (data) => { output += data; }); gate.stderr.on('data', (data) => { output += data; });
  await S.waitFor(() => fs.existsSync(pidFile) && fs.existsSync(childFile), { intervalMs: 25, label: 'owned phase ready' });
  const owned = Number(fs.readFileSync(pidFile, 'utf8')), ownedChild = Number(fs.readFileSync(childFile, 'utf8'));
  gate.kill('SIGTERM'); const code = await prunSummary.awaitChildClose(gate);
  assert.notEqual(code, 0); assert.equal(prunSummary.isAlive(foreign.pid), true, 'foreign sentinel survived');
  assert.equal(await prunSummary.waitUntilDead(owned), true); assert.equal(await prunSummary.waitUntilDead(ownedChild), true);
  const actualScratch = fs.readFileSync(actualTmpFile, 'utf8');
  assert.match(output, /cancellation-ownership-unknown/); assert.ok(fs.existsSync(actualScratch)); assert.ok(fs.existsSync(retainedWt));
  assert.equal(fs.readFileSync(scratchSentinel, 'utf8'), 'scratch'); assert.equal(fs.readFileSync(wtSentinel, 'utf8'), 'worktree');
});

// ---------------------------------------------------------------------------
// report_phase_result (tools/lib-test-gate-summary.sh)
// must fail CLOSED on a missing or non-numeric rc/sec result file -- never
// silently read as `[ "$rc" -ne 0 ]` erroring out and falling through to the
// PASS branch. Tested in isolation here (source the lib against a
// hand-crafted $GATE_TMP), exactly like print_gate_summary already is below,
// per this lib's own stated purpose (independently testable without shelling
// out to the whole gate).
// ---------------------------------------------------------------------------

test('report_phase_result classifies a garbage or missing producer receipt as infrastructure inconclusive', () => {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-report-phase-result-'));
  // garbage-rc: a .rc file that exists but holds non-numeric junk (e.g. a
  // member's subshell killed mid-write, or filesystem corruption).
  fs.writeFileSync(path.join(gateTmp, 'garbage-rc.rc'), 'not-a-number\n');
  fs.writeFileSync(path.join(gateTmp, 'garbage-rc.sec'), '3\n');
  fs.writeFileSync(path.join(gateTmp, 'garbage-rc.detail'), '1.0 cpu-s, 1.00 cores, idle@start 5.0, foreign-test-procs 0\n');
  // missing-rc: no .rc or .sec file at all (the member never got to write
  // anything -- e.g. SIGKILLed before its first write).

  const script = `
    set -uo pipefail
    GATE_TMP='${gateTmp}'
    source '${S.LIB}'
    PHASE_NAMES=()
    PHASE_STATUSES=()
    PHASE_SECONDS=()
    PHASE_DETAILS=()
    OVERALL_STATUS=0
    report_phase_result garbage-rc
    report_phase_result missing-rc
    echo "OVERALL_STATUS=$OVERALL_STATUS"
    echo "STATUSES=\${PHASE_STATUSES[@]}"
  `;
  const out = S.execFileSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.match(out, /\[test-infra\] producer-result-missing phase=garbage-rc wait-status=UNKNOWN/);
  assert.match(out, /\[test-gate\] INCONCLUSIVE {2}missing-rc \(test verdict UNKNOWN: producer result missing, UNKNOWN wall, UNKNOWN measurements\)/);
  assert.match(out, /OVERALL_STATUS=3/);
  assert.match(out, /STATUSES=3 3/);
});

test('receipt validation rejects impossible producer evidence and preserves a genuine fail', (t) => {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-receipts-'));
  t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));
  const write = (name, rc, sec, detail) => { fs.writeFileSync(path.join(gateTmp, `${name}.rc`), rc); fs.writeFileSync(path.join(gateTmp, `${name}.sec`), sec); if (detail !== undefined) fs.writeFileSync(path.join(gateTmp, `${name}.detail`), detail); };
  write('wait-nonzero', '0\n', '1\n', 'detail\n');
  write('wait-garbage', '0\n', '1\n', 'detail\n');
  write('rc-256', '256\n', '1\n', 'detail\n');
  write('rc-00', '00\n', '1\n', 'detail\n');
  write('bad-sec', '0\n', 'bogus\n', 'detail\n');
  write('missing-detail', '0\n', '1\n');
  write('real-fail', '1\n', '1\n', 'detail\n');
  const script = `
    set -uo pipefail
    GATE_TMP=${prunSummary.shQuote(gateTmp)}; source ${prunSummary.shQuote(S.LIB)}
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0
    report_phase_result wait-nonzero 7 || :
    report_phase_result wait-garbage nope || :
    report_phase_result rc-256 0 || :
    report_phase_result rc-00 0 || :
    report_phase_result bad-sec 0 || :
    report_phase_result missing-detail 0 || :
    report_phase_result real-fail 0
    echo "OVERALL_STATUS=$OVERALL_STATUS"
  `;
  const out = S.execFileSync('bash', ['-c', script], { encoding: 'utf8' });
  for (const name of ['wait-nonzero', 'wait-garbage', 'rc-256', 'rc-00', 'bad-sec', 'missing-detail']) {
    assert.match(out, new RegExp(`INCONCLUSIVE  ${name} \\(test verdict UNKNOWN:`));
    assert.doesNotMatch(out, new RegExp(`PASS  ${name}`));
  }
  assert.match(out, /FAIL  real-fail \(exit 1/);
  assert.match(out, /OVERALL_STATUS=1/);
});

test('print_gate_summary prints PASS/FAIL lines with seconds and total before VERDICT', () => {
  const script = `
    set -uo pipefail
    source '${S.LIB}'
    PHASE_NAMES=(fake-phase other-phase)
    PHASE_STATUSES=(0 1)
    PHASE_SECONDS=(3 7)
    PHASE_DETAILS=("15.8 cpu-s, 0.38 cores, idle@start 6.5, foreign-test-procs 27" "2.0 cpu-s, 1.00 cores, idle@start 1.2, foreign-test-procs 5")
    TOTAL_SECONDS=10
    OVERALL_STATUS=1
    HOST_CORES=16
    HOST_IDLE_START=6.5
    HOST_IDLE_END=5.0
    HOST_FOREIGN_START=27
    HOST_LOAD_START=10.0
    HOST_LOAD_END=12.0
    HOST_PAGEOUTS_START=100
    HOST_PAGEOUTS_END=102
    print_gate_summary
  `;
  const out = prunSummary.runSummary(script);
  // PASS/FAIL lines carry wall, cpu-s,
  // effective cores, idle@start and foreign-test-procs.
  assert.match(out, /\[test-gate\] PASS {2}fake-phase \(\d+s wall, [\d.?]+ cpu-s, [\d.?]+ cores, idle@start [\d.?]+, foreign-test-procs [\d?]+\)/);
  assert.match(out, /\[test-gate\] FAIL {2}other-phase \(exit 1, \d+s wall, [\d.?]+ cpu-s, [\d.?]+ cores, idle@start [\d.?]+, foreign-test-procs [\d?]+\)/);

  // The summary adds one host line (cores, idle@start -> idle@end,
  // foreign-test-procs@start, load1@start -> load1@end).
  assert.match(out, /\[test-gate\] host: 16 cores, idle@start 6\.5 . idle@end 5\.0, foreign-test-procs@start 27, load1@start 10\.0 . 12\.0, pageouts@start 100 . \+2 \(2\.00 %\)\n/);

  const totalIdx = out.indexOf('[test-gate] total:');
  const verdictIdx = out.indexOf('[test-gate] VERDICT:');
  const hostIdx = out.indexOf('[test-gate] host:');
  assert.ok(hostIdx >= 0, 'expected a host: line');
  assert.ok(totalIdx >= 0, 'expected a total: line');
  assert.ok(verdictIdx >= 0, 'expected a VERDICT: line');
  assert.ok(hostIdx < totalIdx, 'host: line must precede total: line');
  assert.ok(totalIdx < verdictIdx, 'total: line must precede VERDICT: line');
  // VERDICT/total lines are byte-identical to today's format.
  assert.match(out, /\[test-gate\] total: 10s\n/);
  assert.match(out, /\[test-gate\] VERDICT: FAIL \(other-phase\)/);
});

test('print_gate_summary pageouts: start 0 prints +? (? %)', () => {
  const script = `
    set -uo pipefail
    source '${S.LIB}'
    PHASE_NAMES=(p)
    PHASE_STATUSES=(0)
    PHASE_SECONDS=(1)
    TOTAL_SECONDS=1
    OVERALL_STATUS=0
    HOST_PAGEOUTS_START=0
    HOST_PAGEOUTS_END=5
    print_gate_summary
  `;
  assert.match(prunSummary.runSummary(script), /, pageouts@start 0 . \+\? \(\? %\)\n/);
});

test('print_gate_summary defaults detail/host fields to "?" when a caller omits them', () => {
  const script = `
    set -uo pipefail
    source '${S.LIB}'
    PHASE_NAMES=(bare-phase)
    PHASE_STATUSES=(0)
    PHASE_SECONDS=(1)
    TOTAL_SECONDS=1
    OVERALL_STATUS=0
    print_gate_summary
  `;
  const out = prunSummary.runSummary(script);
  assert.match(out, /\[test-gate\] PASS {2}bare-phase \(1s wall, cpu-s \?, cores \?, idle@start \?, foreign-test-procs \?\)/);
  assert.match(out, /\[test-gate\] host: \? cores, idle@start \? . idle@end \?, foreign-test-procs@start \?, load1@start \? . \?, pageouts@start \? . \+\? \(\? %\)\n/);
  assert.match(out, /\[test-gate\] VERDICT: PASS/);
});

// ---------------------------------------------------------------------------
// The pre-push gate admission-truth inconclusive-verdict contract:
// rc 3 = admission abort, a third verdict word.
// ---------------------------------------------------------------------------

test('one phase exit 3, rest pass -> INCONCLUSIVE, exit status 3, no VERDICT: PASS anywhere', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'release-contracts': 'exit 3',
  });

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 3, `expected exit status 3; output:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] INCONCLUSIVE {2}release-contracts \(no test failed: admission expired, infrastructure failed, or run budget exhausted,/);
  // Exit 3 is not a launch-time gate any more, so the phases that come after
  // release-contracts run and pass instead of being reported not-run. They are therefore absent
  // from the verdict's inconclusive list -- which is still INCONCLUSIVE, with exit status 3.
  assert.match(result.out, /\[test-gate\] PASS {2}ctm-unit/);
  assert.match(result.out, /\[test-gate\] PASS {2}memda-unit/);
  assert.match(result.out, /VERDICT: INCONCLUSIVE \(release-contracts ctm-render-smoke-image ctm-render-smoke-curated\)/);
  assert.doesNotMatch(result.out, /VERDICT: PASS/);
});

test('one phase exit 3 + another exit 1 -> FAIL wins, lists both, exit status 1', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'release-contracts': 'exit 3',
    'test-substrate': 'exit 1',
  });

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 1, `expected exit status 1; output:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] INCONCLUSIVE {2}release-contracts \(no test failed: admission expired, infrastructure failed, or run budget exhausted,/);
  assert.match(result.out, /\[test-gate\] FAIL {2}test-substrate \(exit 1,/);
  // The same list as the earlier case, for the same reason -- G2's phases ran
  // instead of being reported not-run, so only the genuinely inconclusive phases are named.
  assert.match(result.out, /\[test-gate\] PASS {2}ctm-unit/);
  assert.match(result.out, /\[test-gate\] PASS {2}memda-unit/);
  assert.match(result.out, /VERDICT: FAIL \(test-substrate; inconclusive: release-contracts ctm-render-smoke-image ctm-render-smoke-curated\)/);
  assert.doesNotMatch(result.out, /VERDICT: PASS/);
});

test('report_phase_result rc 3 sets OVERALL_STATUS 0->3, but never downgrades an existing 1', () => {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-report-phase-result-inconclusive-'));
  fs.writeFileSync(path.join(gateTmp, 'inc-a.rc'), '3\n');
  fs.writeFileSync(path.join(gateTmp, 'inc-a.sec'), '5\n');
  fs.writeFileSync(path.join(gateTmp, 'inc-a.detail'), 'cpu-s 1.0, cores 1.00, idle@start 1, foreign-test-procs 0\n');
  fs.writeFileSync(path.join(gateTmp, 'inc-b.rc'), '3\n');
  fs.writeFileSync(path.join(gateTmp, 'inc-b.sec'), '2\n');
  fs.writeFileSync(path.join(gateTmp, 'inc-b.detail'), 'cpu-s 1.0, cores 1.00, idle@start 1, foreign-test-procs 0\n');

  const script = `
    set -uo pipefail
    GATE_TMP='${gateTmp}'
    source '${S.LIB}'
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=()
    OVERALL_STATUS=0
    report_phase_result inc-a
    echo "AFTER_A=$OVERALL_STATUS"
    OVERALL_STATUS=1
    report_phase_result inc-b
    echo "AFTER_B_WITH_PRESET_1=$OVERALL_STATUS"
  `;
  const out = S.execFileSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.match(out, /\[test-gate\] INCONCLUSIVE {2}inc-a \(no test failed: admission expired, infrastructure failed, or run budget exhausted, 5s wall,/);
  assert.match(out, /AFTER_A=3/);
  assert.match(out, /\[test-gate\] INCONCLUSIVE {2}inc-b \(no test failed: admission expired, infrastructure failed, or run budget exhausted, 2s wall,/);
  assert.match(out, /AFTER_B_WITH_PRESET_1=1/);
});

test('print_gate_summary reports VERDICT: PASS when overall status is 0', () => {
  const script = `
    set -uo pipefail
    source '${S.LIB}'
    PHASE_NAMES=(only-phase)
    PHASE_STATUSES=(0)
    PHASE_SECONDS=(1)
    TOTAL_SECONDS=1
    OVERALL_STATUS=0
    print_gate_summary
  `;
  const out = prunSummary.runSummary(script);
  assert.match(out, /\[test-gate\] VERDICT: PASS/);
});


// ---------------------------------------------------------------------------
// The clock-free tests follow-ups:
// every gate summary prints ONE report-only line naming the render owner's newest
// nightly final receipt. The store is read through tools/nightly-receipt.js
// (resolveNightlyPaths + readLastReceipt) and `HOME` is the only isolation knob.
// A temp HOME plus a temp git repo keeps every store this file writes inside the
// test's own tmpdir; nothing here can reach the developer's real ~/.cache store.
// ---------------------------------------------------------------------------

S.resolveNightlyPaths = null, S.writeNightlyReceipt = null; try { ({ resolveNightlyPaths: S.resolveNightlyPaths, writeNightlyReceipt: S.writeNightlyReceipt } = require('../../../tools/nightly-receipt')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }  // export: optional (nightly-receipt is tools-only; the render-owner cases skip)

