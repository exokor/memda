'use strict';
// The "no new failures" landing rule.
//
// Two layers, deliberately:
//   * `decideAfterTriage` and `baseRedFiles` are PURE — one diagnosis in, one decision out — so every
//     rule in is asserted here without a repository, a gate or a clock;
//   * the acceptance cases drive a REAL batch (and a real singleton) through `bin/land.js` on a scratch
//     repository with a scripted gate, so the wiring — the base rerun, `land_base_red`, the one
//     re-gate, the main-red ledger, the attribution override — is observed end to end.
//
// The scratch world commits the two files a base rerun needs, at the layout-derived paths the real
// runner routes a failing `run-hermetic` row to: the test file itself (a rerun that cannot find it on
// base is skipped, so nothing would ever look base-red) and the launcher it is run with. Nothing here
// runs this repository's own suite, and no fixture spells the repository layout literally — both
// directories come from `packages/shared/repo-root.js`.
//
// The launcher's verdict is read from `$LAND_SENTINEL_DIR/base-case`: a case name means "this file
// fails on base too, with that case"; an empty file means base is green for it. That is how one
// scratch world covers both "main is already red" and "this train broke it".

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const triage = require('../lib/landing/triage');
const culprit = require('../lib/landing/culprit');
const mainRedClose = require('../lib/landing/main-red-close');
const failureIdentity = require('../lib/landing/failure-identity');
const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { resolveAgentDir, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');

const {
  mkTmp, mkWorld, makeBranch, branchWith, seedJob, addWorktree, landAsync, landSync, payloadOf,
  jobs, jobById, metricLines, batchRows, waitBatchRows, waitAllTerminal, waitNoRunner, waitUntil,
  gateCount, seedWindow, readWindowSize, runOk, readSentinel, landingDir, cleanup, killChildren,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The two project directories, resolved — never spelled (tools/layout-literal-lint.js).
const TOOLS_ROOT = resolveRepoRootByBinDir(__dirname);
const rel = (abs) => path.relative(TOOLS_ROOT, abs).split(path.sep).join('/');
const AGENT_REL = rel(resolveAgentDir(__dirname, { root: TOOLS_ROOT }));
const CTM_REL = rel(path.resolve(__dirname, '..'));
// The repo-root-relative test file a `[run-hermetic] FAILED` row turns into (train.js normalizes by the
// block's label), and the CTM one a `[test-suite] FAILED` row turns into.
const FIXTURE_TEST = `${AGENT_REL}/tests/fixture.test.js`;
const NEW_TEST = `${CTM_REL}/tests/new.test.js`;

// The base launcher dies before registering a case.
function unprovenBaseWorld() {
  const world = mkTriageWorld({ script: alwaysFails() });
  fs.writeFileSync(path.join(world.repo, AGENT_REL, 'tests', 'run-hermetic.js'),
    "'use strict';\nrequire('./absent-base-parser');\n");
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: base launcher fails before registration']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  return world;
}

test('a pre-registration base failure stays unknown instead of becoming an introduced failure', async () => {
  const world = unprovenBaseWorld();
  const record = await triage.triageFailures({
    workdir: world.repo, base: world.base, root: landingDir(world), jobId: 'base-parser-missing',
    logText: BLOCK('run-hermetic', ['tests/fixture.test.js: shared case']),
    config: { triage: { maxFiles: 8 }, cachePaths: [], gates: [{ timeoutSeconds: 300 }] },
    signal: new AbortController().signal,
  });
  assert.deepStrictEqual(record.baseRed, []);
  assert.deepStrictEqual(record.newFailing, []);
  assert.deepStrictEqual(record.unknown, [FIXTURE_TEST]);
  assert.strictEqual(triage.decideAfterTriage({ triage: record }).action, 'unproven');
  assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base);
});

test('an unproven culprit prefix is not a green prefix or a not-reproduced flake allowance', async () => {
  const world = unprovenBaseWorld();
  const members = ['one', 'two', 'three'].map((name) => ({
    id: name, tip: branchWith(world.repo, name, `${name}.txt`, `${name}\n`),
  }));
  const result = await culprit.findCulprit({
    workdir: world.repo, base: world.base, members,
    identities: [{ kind: 'test', phase: 'memda-unit', key: FIXTURE_TEST, project: AGENT_REL, detail: [] }],
    root: landingDir(world), jobId: 'unknown-prefix',
    config: { cachePaths: [], triage: { maxFiles: 8, lintTimeoutMs: 300000 } },
  });
  assert.strictEqual(result.reason, 'unproven');
  assert.strictEqual(result.culprit, null);
  assert.strictEqual(result.runs, 1, 'stop on the first prefix whose result cannot be established');
  assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base);
});

test('a singleton keeps its real candidate FAIL and reports base-unproven without landing or blaming', async () => {
  const world = unprovenBaseWorld();
  const wt = path.join(world.dir, 'wt-unproven');
  makeBranch(world.repo, 'unproven', { 'unproven.txt': 'candidate\n' }, 'candidate');
  addWorktree(world.repo, wt, 'unproven');
  const submitted = await landAsync(world, wt, ['submit', '--json']);
  assert.strictEqual(submitted.code, 0, submitted.err);
  await waitAllTerminal(world);
  await waitNoRunner(world);
  const job = jobById(world, payloadOf(submitted).jobId);
  assert.strictEqual(job.state, 'failed');
  assert.strictEqual(job.verdict, 'FAIL');
  assert.strictEqual(job.reason, 'base_unproven');
  assert.deepStrictEqual(job.triage.unknown, [FIXTURE_TEST]);
  assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base);
  assert.deepStrictEqual(passProofs(world), []);
  assert.strictEqual(gateCount(world), 1);
});

test('a batch with an unknown base result preserves FAIL without landing, attribution or another gate', async () => {
  const world = unprovenBaseWorld();
  seedWindow(world, 2);
  const first = branchWith(world.repo, 'unknown-one', 'one.txt', 'one\n');
  seedJob(world, { branch: 'unknown-one', tip: first, atMs: Date.now() - 20000 });
  const wt = path.join(world.dir, 'wt-unknown-two');
  makeBranch(world.repo, 'unknown-two', { 'two.txt': 'two\n' }, 'second candidate');
  addWorktree(world.repo, wt, 'unknown-two');
  const submitted = await landAsync(world, wt, ['submit', '--json']);
  assert.strictEqual(submitted.code, 0, submitted.err);
  const all = await waitAllTerminal(world);
  await waitNoRunner(world);
  assert.strictEqual(all.length, 2);
  for (const job of all) {
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(job.verdict, 'FAIL');
    assert.strictEqual(job.reason, 'base_unproven');
    assert.deepStrictEqual(job.triage.unknown, [FIXTURE_TEST]);
  }
  assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base);
  assert.deepStrictEqual(passProofs(world), []);
  assert.strictEqual(gateCount(world), 1);
});

// --- the scripted gate ---------------------------------------------------------------------------

// Every scripted gate counts itself in `$LAND_SENTINEL_DIR/gate-count` (what `gateCount()` reads) and
// records the argv it received, so "exactly one re-gate, without --fail-fast" is COUNTED, not inferred.
function gatePrologue() {
  return [
    'count="$LAND_SENTINEL_DIR/gate-count"',
    'n=$(cat "$count" 2>/dev/null || echo 0)',
    "printf '%s\\n' \"$((n + 1))\" > \"$count\"",
    // `count=` so a run with NO arguments is still a readable row (an empty line would be dropped).
    "printf 'count=%s args=[%s]\\n' \"$((n + 1))\" \"$*\" >> \"$LAND_SENTINEL_DIR/gate-args.log\"",
  ];
}

// The FAILED block, exactly the shape tools/test-runner-adapter.js prints. `label` is the runner that
// printed it (`run-hermetic` = the agent project, `test-suite` = this one), which is what turns a bare
// project-relative row back into a repo-root-relative file.
function failedBlock(label, file, name) {
  return `printf '\\n[${label}] FAILED (1 file(s)):\\n  - ${file}: ${name}\\n'`;
}

// The gate the base rerun will also see red: it FAILS on the train with `name` as the failing case.
// `case` defaults to the same name the base rerun prints, so the file is main's debt — subset
// rule is exercised in the pure section, where the two names can be set independently.
function alwaysFails(name = 'shared case') {
  return ['#!/bin/sh', '# fixture gate — never this repository’s own suite.', ...gatePrologue(), failedBlock('run-hermetic', 'tests/fixture.test.js', name), 'exit 1', ''].join('\n');
}

// A gate that PASSES and prints exactly the lint row tools/lint-parallel.js:561 writes for `cmd`
// (`[lint-parallel] PASS <cmd> (<N>ms)`, at column 0, whose stdout the gate relays verbatim into the
// log), so the closure rule is exercised against the REAL spelling and not a fixture dialect.
function passesWithLint(cmd) {
  return [
    '#!/bin/sh',
    '# closure fixture gate — never this repository’s own suite.',
    ...gatePrologue(),
    `printf '[lint-parallel] PASS ${cmd} (12ms)\\n'`,
    'exit 0',
    '',
  ].join('\n');
}


// A gate that fails ONLY when it was handed `--fail-fast` — the cut, written by the run itself.
// The re-gate (the same command minus the flag) runs every phase and exits 0, so can assert that
// the verdict the second run reached is the one that decided.
function failsOnFailFastOnly(name = 'shared case') {
  return [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    ...gatePrologue(),
    'for arg in "$@"; do',
    '  if [ "$arg" = "--fail-fast" ]; then',
    "    printf '\\n[test-gate] fail-fast: unit FAILED; stopping 1 running phase(s)\\n'",
    `    ${failedBlock('run-hermetic', 'tests/fixture.test.js', name)}`,
    '    exit 1',
    '  fi',
    'done',
    'exit 0',
    '',
  ].join('\n');
}

// The mixed gate: TWO blocks, one file main is red on and one this train added. The selection
// can only place the NEW test, so a run that handed the base-red file to attribution too would come up
// `ambiguous` and halve instead of ejecting the culprit.
function mixedGate(selection) {
  return [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    ...gatePrologue(),
    '[ -e newfile.txt ] || exit 0',
    `printf '\\n[run-hermetic] FAILED (1 file(s)):\\n  - tests/fixture.test.js: shared case\\n\\n[test-suite] FAILED (1 file(s)):\\n  - tests/new.test.js: brand new case\\n'`,
    'cat > "$LAND_SELECTION_OUT" <<\'JSON\'',
    JSON.stringify(selection),
    'JSON',
    'exit 1',
    '',
  ].join('\n');
}

// The launcher the base rerun routes `tests/fixture.test.js` to, committed at the world's base.
function fixtureLauncher() {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "let name = '';",
    "try { name = fs.readFileSync(path.join(process.env.LAND_SENTINEL_DIR || '/nonexistent', 'base-case'), 'utf8').trim(); } catch (error) { name = ''; }",
    'if (!name) process.exit(0);',
    "process.stdout.write('\\n[run-hermetic] FAILED (1 file(s)):\\n  - tests/fixture.test.js: ' + name + '\\n');",
    'process.exit(1);',
    '',
  ].join('\n');
}

// A scratch world whose BASE already carries the fixture test file and its launcher, with `.ctm.json`'s
// gate command set to `script` (plus `gateArgs`, which is where the `--fail-fast` of lives).
function mkTriageWorld({ script, gateArgs = '', baseCase = 'shared case' } = {}) {
  const dir = mkTmp('landing-triage-');
  const gateFile = path.join(dir, 'gate.sh');
  fs.writeFileSync(gateFile, script);
  const world = mkWorld({ gateRun: `/bin/sh ${gateFile}${gateArgs ? ` ${gateArgs}` : ''}` });
  world.gateFile = gateFile;
  for (const [name, content] of Object.entries({
    [`${AGENT_REL}/tests/fixture.test.js`]: '// fixture: the file the gate names, committed at base\n',
    [`${AGENT_REL}/tests/run-hermetic.js`]: fixtureLauncher(),
  })) {
    fs.mkdirSync(path.dirname(path.join(world.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: base launcher and the failing test file']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  fs.writeFileSync(path.join(world.sentinelDir, 'base-case'), baseCase ? `${baseCase}\n` : '');
  return world;
}

// `count` members, all visible to the runner's FIRST `takeNextBatch`: `count - 1` enqueued through the
// queue itself and the last one through a real `land submit` (which is what starts the runner).
async function batchWorld(opts, count = 2) {
  const world = mkTriageWorld(opts);
  seedWindow(world, count);
  const seeded = [];
  for (let index = 1; index < count; index += 1) {
    const name = opts.members ? opts.members[index - 1] : `m${index}`;
    const file = opts.files ? opts.files[index - 1] : `${name}.txt`;
    const tip = branchWith(world.repo, name, file, `${index}\n`);
    seeded.push({ ...seedJob(world, { branch: name, tip, atMs: Date.now() - 20000 + index }), file });
  }
  const wt = path.join(world.dir, 'wt-last');
  const lastName = opts.members ? opts.members[count - 1] : 'mlast';
  const lastFile = opts.files ? opts.files[count - 1] : `${lastName}.txt`;
  makeBranch(world.repo, lastName, { [lastFile]: 'last\n' }, `${lastName}: add ${lastFile}`);
  addWorktree(world.repo, wt, lastName);
  const submit = await landAsync(world, wt, ['submit', '--json'], opts.env || {});
  assert.strictEqual(submit.code, 0, submit.err);
  return { world, members: [...seeded, { id: payloadOf(submit).jobId, file: lastFile }] };
}

// One job, window 1: the singleton path (`runSingle` → `runJob` → `runJobInner`).
async function singletonWorld(opts) {
  const world = mkTriageWorld(opts);
  const wt = path.join(world.dir, 'wt-solo');
  makeBranch(world.repo, 'solo', { 'solo.txt': 'solo\n' }, 'solo: add solo');
  addWorktree(world.repo, wt, 'solo');
  const submit = await landAsync(world, wt, ['submit', '--json'], opts.env || {});
  assert.strictEqual(submit.code, 0, submit.err);
  return { world, id: payloadOf(submit).jobId };
}

function gateArgs(world) {
  return readSentinel(world, 'gate-args.log').split('\n').filter(Boolean);
}

// `verdicts/` holds BOTH the gate's tree-keyed records and the proof store (`proof.proofFile`), so
// "recorded no proof" is a filter on the verdict, not on the file name.
function passProofs(world) {
  const dir = path.join(landingDir(world), 'verdicts');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: nothing has been recorded in this world at all */
    return [];
  }
  return names.filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
    .filter((record) => record && record.verdict === 'PASS');
}

// ================================================================================================
// `decideAfterTriage` — the rule table, pure
// ================================================================================================

const DIAGNOSIS = { skipped: null, lint: false, failing: ['a.test.js'], baseRed: ['a.test.js'], newFailing: [], phasesCut: false };

describe('the decision table (decideAfterTriage)', () => {
  test('the flag off is today’s behaviour, whatever the diagnosis says', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: DIAGNOSIS, enabled: false }),
      { action: 'today', reason: 'flag_off' });
    assert.deepStrictEqual(triage.decideAfterTriage({ triage: null, enabled: false }), { action: 'today', reason: 'flag_off' });
  });

  test('no diagnosis at all is today’s path — the pass never ran, so it decides nothing', () => {
    assert.deepStrictEqual(triage.decideAfterTriage({ triage: null }), { action: 'today', reason: 'no_triage' });
  });

  test('a skipped diagnosis (no file named, too many files, unreadable log) is today’s path', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: { ...DIAGNOSIS, skipped: 'the gate log named no test file' } }),
      { action: 'today', reason: 'triage_skipped' });
  });

  test('a lint failure is never waved through on base', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: { ...DIAGNOSIS, lint: true } }),
      { action: 'today', reason: 'lint' });
  });

  test('a NEW failure goes to attribution, and ONLY the new ones', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: { ...DIAGNOSIS, baseRed: ['a.test.js'], newFailing: ['b.test.js'] } }),
      { action: 'attribute', lintNew: [], newFailing: ['b.test.js'] });
  });

  test('every failing file is base-red and no phase was cut — land_base_red', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: { ...DIAGNOSIS, baseRed: ['a.test.js', 'b.test.js'], newFailing: [] } }),
      { action: 'land_base_red', baseRed: ['a.test.js', 'b.test.js'], lintBaseRed: [] });
  });

  test('the same reading taken from a fail-fast CUT run re-gates instead of landing', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: { ...DIAGNOSIS, phasesCut: true } }),
      { action: 'regate_no_fail_fast', baseRed: ['a.test.js'], lintBaseRed: [] });
  });

  test('the re-gate happens ONCE — a second all-base-red reading is today’s path', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: { ...DIAGNOSIS, phasesCut: true }, rounds: { noFailFastUsed: true } }),
      { action: 'today', reason: 'regate_used' });
  });

  test('a cut run with a NEW failure still attributes — the cut never hides a new failure', () => {
    assert.deepStrictEqual(
      triage.decideAfterTriage({ triage: { ...DIAGNOSIS, phasesCut: true, newFailing: ['c.test.js'] } }),
      { action: 'attribute', lintNew: [], newFailing: ['c.test.js'] });
  });
});

// ================================================================================================
// file-level vs test-level identity
// ================================================================================================

const BLOCK = (label, rows) => `\n[${label}] FAILED (${rows.length} file(s)):\n${rows.map((row) => `  - ${row}`).join('\n')}\n`;
const BATCH_SHARED = BLOCK('run-hermetic', ['tests/fixture.test.js: shared case']);
const BATCH_EXTRA = BLOCK('run-hermetic', ['tests/fixture.test.js: shared case', 'tests/fixture.test.js: brand new case']);
const BASE_SHARED = BLOCK('run-hermetic', ['tests/fixture.test.js: shared case']);

describe('the file is only main’s debt when its CASES are (baseRedFiles)', () => {
  test('the same file with an extra failing case is NEW — a coarser reading would wave it through', () => {
    assert.deepStrictEqual(
      triage.baseRedFiles({
        failing: ['x/tests/fixture.test.js'],
        failedOnBase: ['x/tests/fixture.test.js'],
        batchText: BATCH_EXTRA,
        baseText: BASE_SHARED,
      }),
      []);
  });

  test('the batch’s cases are a subset of base’s — main’s debt', () => {
    assert.deepStrictEqual(
      triage.baseRedFiles({
        failing: ['x/tests/fixture.test.js'],
        failedOnBase: ['x/tests/fixture.test.js'],
        batchText: BATCH_SHARED,
        baseText: BASE_SHARED,
      }),
      ['x/tests/fixture.test.js']);
  });

  test('a run that names no case for the file leaves the file-level answer standing', () => {
    // The base rerun of a runner that prints no case name is not evidence of a NEW case, and neither is
    // the gate's own block — the comparison needs BOTH sides.
    assert.deepStrictEqual(
      triage.baseRedFiles({
        failing: ['x/tests/fixture.test.js'],
        failedOnBase: ['x/tests/fixture.test.js'],
        batchText: BATCH_SHARED,
        baseText: '$ node tests/run-hermetic.js\n',
      }),
      ['x/tests/fixture.test.js']);
  });

  test('a file base did NOT fail is never base-red, whatever its case names say', () => {
    assert.deepStrictEqual(
      triage.baseRedFiles({
        failing: ['x/tests/fixture.test.js'],
        failedOnBase: [],
        batchText: BATCH_SHARED,
        baseText: BASE_SHARED,
      }),
      []);
  });

  test('a path printed project-relative and repo-relative is ONE file (the rerun’s own spelling)', () => {
    assert.deepStrictEqual(
      triage.baseRedFiles({
        failing: [FIXTURE_TEST],
        failedOnBase: [FIXTURE_TEST],
        batchText: BLOCK('run-hermetic', ['tests/fixture.test.js: shared case']),
        baseText: BLOCK('run-hermetic', ['tests/fixture.test.js: shared case']),
      }),
      [FIXTURE_TEST]);
  });

  test('failingCaseRows reads rows only INSIDE a FAILED block', () => {
    assert.deepStrictEqual(triage.failingCaseRows(`${BATCH_SHARED}\n  - tests/loose.test.js: not a row\n`), [
      { file: 'tests/fixture.test.js', name: 'shared case' },
    ]);
    assert.deepStrictEqual(triage.failingCaseRows('$ node tests/x.js\n  - tests/loose.test.js: no block\n'), []);
  });

  test('phasesCut is the gate’s own fail-fast marker', () => {
    assert.strictEqual(triage.FAIL_FAST_CUT.test('[test-gate] fail-fast: unit FAILED; stopping 2 running phase(s)'), true);
    assert.strictEqual(triage.FAIL_FAST_CUT.test('[test-infra] producer-result-missing phase=lint wait-status=NOT-RUN test-verdict=UNKNOWN reason=fail-fast after unit FAILED'), true);
    assert.strictEqual(triage.FAIL_FAST_CUT.test('$ /bin/sh gate.sh --fail-fast\n[gate] sentinel: ok\n'), false);
  });
});

// ================================================================================================
// the main-red ledger
// ================================================================================================

describe('the main-red ledger (recordMainRed/listMainRed/mainRedLine)', () => {
  test('idempotent: the first sighting keeps `firstSeen`, every later one counts and moves `lastSeen`', async () => {
    const world = mkWorld();
    const root = landingDir(world);
    const first = queue.recordMainRed(root, { file: 'x/tests/a.test.js', base: 'aaaa', batchId: 'b-1', firstSeen: '2026-01-01T00:00:00.000Z' });
    const second = queue.recordMainRed(root, { file: 'x/tests/a.test.js', base: 'bbbb', batchId: 'b-2', firstSeen: '2026-01-02T00:00:00.000Z' });
    assert.strictEqual(first.firstSeen, '2026-01-01T00:00:00.000Z');
    assert.strictEqual(second.firstSeen, '2026-01-01T00:00:00.000Z', 'main has not been fixed in between');
    assert.strictEqual(second.base, 'aaaa', 'the base it was first measured on is kept');
    assert.strictEqual(second.count, 2);
    assert.strictEqual(second.lastSeen, '2026-01-02T00:00:00.000Z');
    assert.deepStrictEqual(second.by, ['b-1', 'b-2']);
    // The record is keyed by sha256(file), so the read-back is by file and not by any counter.
    assert.strictEqual(queue.mainRedFile(root, 'x/tests/a.test.js').endsWith('.json'), true);
    assert.deepStrictEqual((await queue.listMainRed(root)).map((record) => record.file), ['x/tests/a.test.js']);
  });

  test('an empty ledger prints no line at all (a clean repository’s status is unchanged)', async () => {
    const world = mkWorld();
    assert.deepStrictEqual(await queue.listMainRed(landingDir(world)), []);
    assert.strictEqual(queue.mainRedLine([]), null);
    assert.strictEqual(
      queue.mainRedLine([{ file: 'a.test.js' }, { file: 'b.test.js' }]),
      'main-red: 2 file(s): a.test.js, b.test.js');
  });
});

// ================================================================================================
// closure — a record is retired by EVIDENCE, never blanket
// ================================================================================================

// The exact command string a lint identity is keyed by (train.js reads `[lint-parallel] FAIL <cmd>`,
// so the record's `file` IS the printed command). One example record: a
// `main-red/<sha256>.json` for `file-size-lint`, opened on a past date and never closed.
const LINT_CMD = 'node ../bin/file-size-lint.js --config lint/file-size.config.json';
const lintPass = (cmd, ms = 42) => `[lint-parallel] PASS ${cmd} (${ms}ms)`;
const lintFail = (cmd, ms = 10) => `[lint-parallel] FAIL ${cmd} (${ms}ms)`;

describe('closure the pure rule (mainRedCloseDecision)', () => {
  test('a lint PASS line closes exactly the record it names, and only it', () => {
    const decision = triage.mainRedCloseDecision({
      records: [{ file: LINT_CMD }, { file: FIXTURE_TEST }],
      logText: [lintPass(LINT_CMD)].join('\n'),
    });
    assert.deepStrictEqual(decision.close, [{ file: LINT_CMD, evidence: lintPass(LINT_CMD) }]);
    // A test identity has no per-file PASS row anywhere in the gate's artifacts, so it is NEVER
    // closed by log evidence — it stays as debt (see the module's own note on why).
    assert.deepStrictEqual(decision.open, [FIXTURE_TEST]);
  });

  test('a FAIL line for the same command keeps the record (a red main is not hidden)', () => {
    const decision = triage.mainRedCloseDecision({ records: [{ file: LINT_CMD }], logText: lintFail(LINT_CMD) });
    assert.deepStrictEqual(decision.close, []);
    assert.deepStrictEqual(decision.open, [LINT_CMD]);
  });

  test('an identity the log never mentions stays open (absence is not evidence)', () => {
    const decision = triage.mainRedCloseDecision({
      records: [{ file: LINT_CMD }, { file: 'node ../bin/silent-catch-lint.js --config lint/silent-catch.config.json' }],
      logText: lintPass(LINT_CMD),
    });
    assert.deepStrictEqual(decision.close.map((entry) => entry.file), [LINT_CMD]);
    assert.deepStrictEqual(decision.open, ['node ../bin/silent-catch-lint.js --config lint/silent-catch.config.json']);
  });

  test('a PASS line for a DIFFERENT command keeps the record', () => {
    const decision = triage.mainRedCloseDecision({
      records: [{ file: LINT_CMD }],
      logText: lintPass('node ../bin/other-lint.js'),
    });
    assert.deepStrictEqual(decision.close, []);
    assert.deepStrictEqual(decision.open, [LINT_CMD]);
  });

  test('the ms-less spelling closes too, and no records is no work', () => {
    assert.deepStrictEqual(
      triage.mainRedCloseDecision({ records: [{ file: LINT_CMD }], logText: `[lint-parallel] PASS ${LINT_CMD}` }),
      { close: [{ file: LINT_CMD, evidence: `[lint-parallel] PASS ${LINT_CMD}` }], open: [] });
    assert.deepStrictEqual(triage.mainRedCloseDecision({ records: [], logText: lintPass(LINT_CMD) }), { close: [], open: [] });
  });
});

// ================================================================================================
// a batch whose every failure is main’s debt LANDS, and says so
// ================================================================================================

describe('a batch with no new failures lands with main-red records', () => {
  test('every member lands `landed_base_red`, one main-red file, no proof, and the window is untouched', async () => {
    const { world, members } = await batchWorld({ script: alwaysFails(), baseCase: 'shared case' }, 4);

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 4, JSON.stringify(all.map((job) => [job.id, job.state])));
    const byId = new Map(all.map((job) => [job.id, job]));
    const batchId = byId.get(members[0].id).batch.id;

    for (const member of members) {
      const job = byId.get(member.id);
      assert.strictEqual(job.state, 'landed', `${member.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.reason, 'landed_base_red');
      assert.strictEqual(job.verdict, 'FAIL', 'a base-red landing is NOT a PASS verdict');
      assert.deepStrictEqual(job.baseRed, [FIXTURE_TEST]);
    }
    // ONE train reached the target: the members are the same commit, and it is on main.
    assert.strictEqual(new Set(members.map((member) => byId.get(member.id).train)).size, 1);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), byId.get(members[0].id).train);

    // The debt is on the record, keyed by file, and it names the promotion that found it.
    const red = await queue.listMainRed(landingDir(world));
    assert.deepStrictEqual(red.map((record) => record.file), [FIXTURE_TEST]);
    assert.strictEqual(red[0].base, world.base);
    assert.deepStrictEqual(red[0].by, [batchId]);

    // It is not a PASS: no proof was recorded (the next train gets no gate-once credit for this tree).
    assert.deepStrictEqual(passProofs(world), []);

    const rows = await waitBatchRows(world, 1);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].reason, 'landed_base_red');
    assert.deepStrictEqual(rows[0].baseRed, [FIXTURE_TEST]);
    assert.deepStrictEqual(rows[0].members, members.map((member) => member.id));
    assert.deepStrictEqual([rows[0].windowBefore, rows[0].windowAfter], [4, 4], 'nothing was judged, so the window does not move');
    assert.strictEqual(readWindowSize(world), 4);

    // …and `land status` says what main is red on.
    const status = landSync(world, world.repo, ['status']);
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`main-red: 1 file\\(s\\): ${FIXTURE_TEST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    await waitNoRunner(world);
  });
});

// ================================================================================================
// the fail-fast cut buys exactly one full re-gate
// ================================================================================================

describe('a fail-fast-cut reading re-gates once, without --fail-fast', () => {
  test('the first run is cut, the second has no --fail-fast, and ITS verdict decides', async () => {
    const { world, members } = await batchWorld({ script: failsOnFailFastOnly(), gateArgs: '--fail-fast', baseCase: 'shared case' }, 2);

    const all = await waitAllTerminal(world);
    const byId = new Map(all.map((job) => [job.id, job]));
    // The re-gate ran every phase and PASSed, so this batch lands the ordinary way.
    for (const member of members) {
      assert.strictEqual(byId.get(member.id).state, 'landed', JSON.stringify(byId.get(member.id)));
      assert.strictEqual(byId.get(member.id).reason, null);
      assert.strictEqual(byId.get(member.id).verdict, 'PASS');
      assert.strictEqual(byId.get(member.id).batch.noFailFastUsed, true, 'the one re-gate is recorded on the job');
    }

    // Exactly TWO gates, and the command the gate RECEIVED is what says so.
    assert.strictEqual(gateCount(world), 2);
    const args = gateArgs(world);
    assert.strictEqual(args.length, 2, JSON.stringify(args));
    assert.strictEqual(args[0], 'count=1 args=[--fail-fast]');
    assert.strictEqual(args[1], 'count=2 args=[]', 'the re-gate runs the configured command with the flag removed');
    // The re-gate writes its OWN log: the cut run’s FAILED block can never be read as its evidence.
    const logs = fs.readdirSync(path.join(landingDir(world), 'logs'));
    assert.strictEqual(logs.filter((name) => name.endsWith('.regate.log')).length, 1, JSON.stringify(logs));

    const rows = await waitBatchRows(world, 2);
    assert.strictEqual(rows.length, 2, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].reason, 'regate_no_fail_fast');
    assert.deepStrictEqual(rows[0].baseRed, [FIXTURE_TEST]);
    assert.strictEqual(rows[1].verdict, 'PASS');
    assert.deepStrictEqual(await queue.listMainRed(landingDir(world)), [], 'the cut run opened no main-red record');
    await waitNoRunner(world);
  });
});

// ================================================================================================
// a mixed failure hands ONLY the new file to attribution
// ================================================================================================

describe('a mixed failure attributes only the new file', () => {
  test('the owner of the NEW test is the one ejected; a run that blamed the base-red file too would halve', async () => {
    const selection = [{ file: 'tests/new.test.js', reasons: [{ via: 'newfile.txt' }] }];
    const { world, members } = await batchWorld({
      script: mixedGate(selection),
      baseCase: 'shared case',
      members: ['newfile', 'other', 'innocent'],
      files: ['newfile.txt', 'other.txt', 'innocent.txt'],
    }, 3);
    const [culprit, bystander, submitter] = members;

    const all = await waitAllTerminal(world);
    const byId = new Map(all.map((job) => [job.id, job]));
    const batchId = byId.get(submitter.id).batch.id;

    // The member that changed the path selecting the NEW test: ejected, with the NEW file as evidence.
    //  (c): the attributed culprit is HELD gate_failed in place.
    assert.strictEqual(byId.get(culprit.id).state, 'queued', JSON.stringify(byId.get(culprit.id)));
    assert.strictEqual(byId.get(culprit.id).hold.reason, 'gate_failed');
    assert.deepStrictEqual(byId.get(culprit.id).hold.failing, [NEW_TEST]);
    // Nobody else was blamed — the base-red file is main’s debt and reached no attribution.
    for (const other of [bystander, submitter]) {
      assert.strictEqual(byId.get(other.id).state, 'landed', `${other.id}: ${JSON.stringify(byId.get(other.id))}`);
      assert.strictEqual(byId.get(other.id).verdict, 'PASS');
      assert.notStrictEqual(byId.get(other.id).reason, 'attributed');
    }
    assert.strictEqual(gateCount(world), 2, 'one failing batch + one re-gate of the remainder');

    const rows = await waitBatchRows(world, 2);
    assert.strictEqual(rows[0].reason, 'attributed');
    assert.deepStrictEqual(rows[0].ejected, [culprit.id]);
    assert.deepStrictEqual(rows[0].failingFiles, [NEW_TEST]);
    assert.deepStrictEqual([rows[0].windowBefore, rows[0].windowAfter], [3, 3]);
    assert.deepStrictEqual(await queue.listMainRed(landingDir(world)), [], 'nothing landed base-red here');
    await waitNoRunner(world);
  });
});

// ================================================================================================
// the singleton all-base-red case lands instead of parking
// ================================================================================================

describe('a singleton whose every failure is main’s lands base-red', () => {
  test('landed / landed_base_red, one main-red record, and no `retryAfterTargetMoves` park', async () => {
    const { world, id } = await singletonWorld({ script: alwaysFails(), baseCase: 'shared case' });

    const job = (await waitAllTerminal(world)).find((candidate) => candidate.id === id);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.reason, 'landed_base_red');
    assert.strictEqual(job.verdict, 'FAIL');
    assert.deepStrictEqual(job.baseRed, [FIXTURE_TEST]);
    // the stall this replaces — `requeueBaseBroken` leaves exactly these two fields behind.
    assert.strictEqual(job.retryAfterTargetMoves, undefined);
    assert.strictEqual(job.retryNotBefore, undefined);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), job.train);

    const red = await queue.listMainRed(landingDir(world));
    assert.deepStrictEqual(red.map((record) => record.file), [FIXTURE_TEST]);
    assert.deepStrictEqual(red[0].by, [id]);
    assert.deepStrictEqual(passProofs(world), [], 'a base-red landing records no proof');

    const rows = metricLines(world).filter((row) => row.reason === 'landed_base_red');
    assert.strictEqual(rows.length, 1, JSON.stringify(metricLines(world)));
    assert.strictEqual(rows[0].event, 'job', 'a singleton’s row is a job row, not a batch row');
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.deepStrictEqual(rows[0].baseRed, [FIXTURE_TEST]);
    await waitNoRunner(world);
  });
});

// ================================================================================================
// the flag off restores today’s behaviour, both paths
// ================================================================================================

describe('LAND_NO_NEW_FAILURES=0 is today’s behaviour', () => {
  test('singleton: parked `base_broken` until main moves, exactly as before', async () => {
    const { world, id } = await singletonWorld({ script: alwaysFails(), baseCase: 'shared case', env: { LAND_NO_NEW_FAILURES: '0' } });

    const job = await waitUntil(() => {
      const fresh = jobById(world, id);
      return fresh && fresh.retryAfterTargetMoves ? fresh : null;
    }, 60000, 'the job to be parked on a broken base');
    assert.strictEqual(job.state, 'queued');
    assert.strictEqual(job.reason, 'base_broken');
    assert.deepStrictEqual(await queue.listMainRed(landingDir(world)), [], 'no main-red debt is recorded');
    assert.deepStrictEqual(passProofs(world), []);
    assert.strictEqual(metricLines(world).filter((row) => row.reason === 'landed_base_red').length, 0);
    await waitNoRunner(world);
  });

  test('batch: halved, and the halves park `base_broken` (no land_base_red, no re-gate)', async () => {
    const { world, members } = await batchWorld({ script: alwaysFails(), baseCase: 'shared case', env: { LAND_NO_NEW_FAILURES: '0' } }, 2);

    const rows = await waitBatchRows(world, 1);
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.notStrictEqual(rows[0].reason, 'landed_base_red');
    assert.notStrictEqual(rows[0].reason, 'regate_no_fail_fast');
    assert.strictEqual(readWindowSize(world), 1, 'the FAIL halved the window, as today');
    assert.deepStrictEqual(await queue.listMainRed(landingDir(world)), []);

    // Both halves are singletons that find main red and park (the pre-stall, kept for flag-off).
    const parked = await waitUntil(() => {
      const all = jobs(world);
      return all.length === 2 && all.every((job) => job.state === 'queued' && job.retryAfterTargetMoves && job.reason === 'base_broken') ? all : null;
    }, 90000, 'both halves to park base_broken');
    assert.deepStrictEqual(parked.map((job) => job.id).sort(), members.map((member) => member.id).sort());
    assert.strictEqual(metricLines(world).filter((row) => row.reason === 'landed_base_red').length, 0);
    await waitNoRunner(world);
  });
});

// ================================================================================================
// closure — a real PASS train retires the record its gate log proves green
// ================================================================================================

describe('closure a PASS train closes the main-red record its gate log proves green', () => {
  test('the lint record moves to main-red-closed/, `land status` stops reporting main-red, and the ledger is empty', async () => {
    const world = mkTriageWorld({ script: passesWithLint(LINT_CMD) });

    // The record a `landed_base_red` promotion writes for a base-red LINT identity — the SAME call
    // both production paths make (`triage.recordMainRedFiles`, bin/land.js:939 and
    // lib/landing/batch-runner.js:1252), so this is the ledger state a red main leaves behind.
    const seeded = triage.recordMainRedFiles(landingDir(world), { files: [LINT_CMD], base: 'aaaa', batchId: 'b-old' });
    assert.strictEqual(seeded.length, 1);
    assert.deepStrictEqual((await queue.listMainRed(landingDir(world))).map((record) => record.file), [LINT_CMD]);

    const wt = path.join(world.dir, 'wt-closer');
    makeBranch(world.repo, 'closer', { 'closer.txt': 'closer\n' }, 'closer: add closer');
    addWorktree(world.repo, wt, 'closer');
    const submit = await landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const id = payloadOf(submit).jobId;

    const job = (await waitAllTerminal(world)).find((candidate) => candidate.id === id);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS');

    // The PASS gate's log carried `[lint-parallel] PASS <LINT_CMD>`; the record is gone from the
    // open ledger and the closed one keeps the proof, the closer and the history it was written with.
    assert.deepStrictEqual(await queue.listMainRed(landingDir(world)), []);
    const closed = await queue.listMainRedClosed(landingDir(world));
    assert.strictEqual(closed.length, 1, JSON.stringify(closed));
    assert.strictEqual(closed[0].file, LINT_CMD);
    assert.strictEqual(closed[0].closedBy, id);
    assert.match(closed[0].evidence, /\[lint-parallel\] PASS /);
    assert.match(closed[0].evidence, /file-size-lint\.js/);
    assert.strictEqual(closed[0].count, 1, 'the closure keeps the record it retired');
    assert.strictEqual(closed[0].base, 'aaaa');
    assert.strictEqual(fs.existsSync(queue.mainRedFile(landingDir(world), LINT_CMD)), false, 'the open record is gone');
    assert.strictEqual(fs.existsSync(queue.mainRedClosedFile(landingDir(world), LINT_CMD)), true, 'the closed record holds the sha256 name');

    const status = landSync(world, world.repo, ['status']);
    assert.strictEqual(status.status, 0, status.stderr);
    assert.doesNotMatch(status.stdout, /main-red:/);
    await waitNoRunner(world);
  });
});

// ================================================================================================
// the verifier retires its OWN main-red records
// ================================================================================================
//
// The land-first verifier's `settleCulprit` writes one main-red record per NEW identity on every held
// FAIL and nothing ever closed one (the singleton/batch closer is not on that path). This drives the
// real I/O half — the run's node-evidence receipt plus its gate log — and observes the record MOVE:
// `listMainRed` drops it and `main-red-closed/` holds it with `closedBy` = the verify job id.

describe('the verifier’s own main-red closure (closeMainRedAfterRun)', () => {
  const jobId = 'verify-main-abc123def456';
  const PROVED_TEST = `${CTM_REL}/tests/proved.test.js`;
  const provedKey = failureIdentity.identityKey({ kind: 'test', phase: '', key: PROVED_TEST });

  function seedVerifierRun(root, { tests, logText }) {
    const evidence = path.join(root, 'evidence', jobId, 'node-evidence.zzz111', 'ctm-unit');
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ verdict: 'FAIL', tests }));
    const logFile = path.join(root, 'run.log');
    fs.writeFileSync(logFile, logText);
    return logFile;
  }

  test('a COMPLETED run moves the record it proved green into main-red-closed/ with closedBy = the job id', async () => {
    const root = mkTmp('main-red-close-run-');
    const logFile = seedVerifierRun(root, {
      tests: [{ file: 'tests/proved.test.js', verdict: 'PASS' }, { file: 'tests/still-red.test.js', verdict: 'FAIL' }],
      logText: ['[test-gate] >>> ctm-lint', '[lint-parallel] PASS node ../bin/x-lint.js (5ms)', '[test-gate] PASS  ctm-lint (1s wall)'].join('\n'),
    });
    const stillRed = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_REL}/tests/still-red.test.js` });
    queue.recordMainRed(root, { file: provedKey, base: 'a'.repeat(40), batchId: 'verify-main-old0000000000' });
    queue.recordMainRed(root, { file: stillRed, base: 'a'.repeat(40), batchId: 'verify-main-old0000000000' });

    const closed = await mainRedClose.closeMainRedAfterRun(root, { jobId, logPath: logFile, verdict: 'FAIL' });

    assert.deepStrictEqual(closed.map((record) => record.file), [provedKey]);
    assert.strictEqual(closed[0].closedBy, jobId);
    assert.strictEqual(closed[0].evidence, `test PASS ${PROVED_TEST}`);
    assert.deepStrictEqual((await queue.listMainRed(root)).map((record) => record.file), [stillRed], 'the record this run FAILED stays as debt');
    const held = await queue.listMainRedClosed(root);
    assert.strictEqual(held.length, 1);
    assert.strictEqual(held[0].file, provedKey);
    assert.strictEqual(held[0].closedBy, jobId);
    assert.strictEqual(held[0].firstSeen, closed[0].firstSeen, 'the debt’s own history rides through the move');
  });

  test('fromByte is a BYTE offset: an earlier run’s multi-byte prefix never shifts the cut into this run', async () => {
    const root = mkTmp('main-red-close-offset-');
    const raw = 'node ../bin/y-lint.js';
    const earlier = '[test-gate] earlier run — “quoted” ✓✓✓ ünïcödé\n';
    const logFile = path.join(root, 'run.log');
    fs.writeFileSync(logFile, `${earlier}[lint-parallel] PASS ${raw} (3ms)\n`);
    queue.recordMainRed(root, { file: raw, batchId: 'b-1' });
    const closed = await mainRedClose.closeMainRedAfterRun(root, {
      jobId, logPath: logFile, fromByte: Buffer.byteLength(earlier), verdict: 'PASS',
    });
    assert.deepStrictEqual(closed.map((record) => record.file), [raw]);
  });

  test('an INCONCLUSIVE run, and a run with no evidence root, close nothing', async () => {
    const root = mkTmp('main-red-close-none-');
    queue.recordMainRed(root, { file: provedKey, batchId: 'b-1' });
    assert.deepStrictEqual(await mainRedClose.closeMainRedAfterRun(root, { jobId, verdict: null }), []);
    assert.deepStrictEqual(await mainRedClose.closeMainRedAfterRun(root, { jobId: 'verify-main-noevidence', verdict: 'PASS' }), []);
    assert.deepStrictEqual((await queue.listMainRed(root)).map((record) => record.file), [provedKey]);
    assert.deepStrictEqual(await queue.listMainRedClosed(root), []);
  });
});
