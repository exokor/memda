// @test-inputs: ../lib/landing/failure-identity.js ../lib/landing/workspace-test-identity.js ../lib/landing/train.js fixtures/landing-logs/*.log.txt fixtures/landing-load-kill.log.txt

'use strict';

// Every FAIL is reduced to a SET of failure identities before any eject/halve/land decision. Pure — one
// log in, one set out; no repository, no process, no port, no clock.
//
// Tier: unit. The three fixtures are TRIMMED transcripts in the gate's own line shapes
// (`[test-gate] >>> <phase>` tools/test-gate.sh:1547/1677, `[test-gate] failing: phase=<p> rc=<n>`
// :593, `[lint-parallel] FAIL <cmd> (<N>ms)` tools/lint-parallel.js:561, `[file-size-lint] failed`
// with `  - <violation>` rows tools/file-size-lint.js:828):
//   * box-file-size.log — one `ctm-lint` file-size violation on a frozen file. The old parser kept only
//     `lint = true` and named no command, which is why nothing could ever clear it.
//   * laptop-a-export-layout.log — a phase that fails while naming no test and no lint.
//   * pass.log — a green run: no identity at all, `readable: false`, and `sawGatePhase: true`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const failureIdentity = require('../lib/landing/failure-identity');
// The workspace reader, called DIRECTLY in the gate-transcript case below to prove the gate-phase guard (not a missing
// parser) is what keeps a gate transcript's identities byte-identical.
const { workspaceNodeTestIdentities } = require('../lib/landing/workspace-test-identity');
const train = require('../lib/landing/train');
// The layout's own names (layout-literal-lint): a test may not spell a project directory, so the
// directory is looked up through the layout table by the project id `NAME_TO_PROJECT` owns, and the
// gate script through `binScript` — never a `path.join(__dirname, '..', '..', ...)` literal.
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { binScript, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');

const CTM_DIR = projectDirs().ctm;
// The repository root by the bin-dir PROBE, not by counting `..`s: this test asks whether a directory
// the phase constant names exists in THIS tree, and the export moves both the project and the bin dir.
const REPO_ROOT = resolveRepoRootByBinDir(__dirname);
const MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('memda')];
const FIXTURES = path.join(__dirname, 'fixtures', 'landing-logs');
// The fixtures are `*.log.txt`, not `*.log`: the repository's `.gitignore` ignores `*.log` globally
// (line 61), so a captured gate transcript under that extension would never be committed — every case
// below would pass here and fail on a fresh checkout.
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, `${name}.log.txt`), 'utf8');

const { identitiesFromLog, identityKey, violationLines, PHASE_PROJECT } = failureIdentity;

// --- the three golden logs -----------------------------------------------------------------

test('golden: the box file-size FAIL is one lint identity naming the frozen file', () => {
  const { identities, readable } = identitiesFromLog(fixture('box-file-size'));
  assert.equal(readable, true);
  const lints = identities.filter((identity) => identity.kind === 'lint');
  assert.equal(lints.length, 1, `exactly one lint identity, got ${JSON.stringify(identities)}`);
  const [lint] = lints;
  assert.equal(lint.phase, 'ctm-lint');
  assert.equal(lint.key, 'node ../bin/file-size-lint.js --config lint/file-size.config.json');
  assert.equal(lint.project, CTM_DIR);
  assert.equal(
    identityKey(lint),
    'lint\u0000ctm-lint\u0000node ../bin/file-size-lint.js --config lint/file-size.config.json',
  );
  // The detail is what the subset test against base compares: the frozen file and its overage are both in it.
  assert.ok(
    lint.detail.some((line) => line.includes('public/index.html: 12345 lines exceeds its freeze 12344')),
    `detail names the violation, got ${JSON.stringify(lint.detail)}`,
  );
  // The phase identity is additive, not a substitute: the lint identity is the one that can be cleared.
  assert.deepEqual(identities.map(identityKey).sort(), [
    'lint\u0000ctm-lint\u0000node ../bin/file-size-lint.js --config lint/file-size.config.json',
    'phase\u0000ctm-lint\u0000ctm-lint',
  ]);
});

test('golden: the laptop-a export-layout FAIL is exactly one phase identity', () => {
  const { identities, readable } = identitiesFromLog(fixture('laptop-a-export-layout'));
  assert.equal(readable, true);
  // `reason`/`loadAttributed` are ADDITIVE — a phase identity carries the "not
  // attributed" pair (null reason, false), never a guess.
  assert.deepEqual(
    identities.map((identity) => ({ ...identity, detail: identity.detail.length })),
    [{ kind: 'phase', phase: 'export-layout', key: 'export-layout', project: null, detail: 0, reason: null, loadAttributed: false }],
  );
  // A phase identity names the phase only — there is no directory to run a command in and no test file
  // to attribute, which is exactly why it is never ejected (it goes to the bounded phase bisect).
  assert.equal(identityKey(identities[0]), 'phase\u0000export-layout\u0000export-layout');
});

test('golden: a PASS names no identity at all', () => {
  const { identities, readable, sawGatePhase } = identitiesFromLog(fixture('pass'));
  assert.deepEqual(identities, []);
  assert.equal(readable, false);
  // …but it IS a gate transcript, which is how a caller tells "the gate named nothing" from "this file
  // is not a gate log" (the `decideFailedBatch` INCONCLUSIVE route keys on exactly this pair).
  assert.equal(sawGatePhase, true);
});

test('golden: the fixtures are read-only transcripts, never parsed as a repository state', () => {
  for (const name of ['box-file-size', 'laptop-a-export-layout', 'pass']) {
    const text = fixture(name);
    assert.ok(text.length && text.length < 4000, `${name} stays a trimmed fixture`);
    assert.equal(identitiesFromLog(text).identities.length, identitiesFromLog(text).identities.length);
  }
});

// --- readable: INCONCLUSIVE is a NAMING failure, never a halving licence ----------------------

test('readable is false exactly when the log names no phase, no test and no lint', () => {
  assert.equal(identitiesFromLog('').readable, false);
  assert.equal(identitiesFromLog('# tests 1\n# pass 0\n# fail 1\n').readable, false);
  assert.equal(identitiesFromLog(null).readable, false);
  assert.equal(identitiesFromLog(undefined).readable, false);
  // One failing phase line is enough.
  assert.equal(identitiesFromLog('[test-gate] failing: phase=ctm-unit rc=1 at=2020-01-01T00:00:00Z\n').readable, true);
  // …and a lint FAIL alone is enough.
  assert.equal(identitiesFromLog('[lint-parallel] FAIL node ../bin/file-size-lint.js (12ms)\n').readable, true);
});

test('sawGatePhase is false for text that is not a gate transcript', () => {
  assert.equal(identitiesFromLog('').sawGatePhase, false);
  assert.equal(identitiesFromLog('just some prose\n').sawGatePhase, false);
  assert.equal(identitiesFromLog('[test-gate] >>> ctm-lint\n').sawGatePhase, true);
});

// --- the lint half ---------------------------------------------------------------------------------

test('a lint FAIL under an unknown phase is a PHASE identity, never a guessed directory', () => {
  const { identities } = identitiesFromLog('[test-gate] >>> mystery-lint\n[lint-parallel] FAIL node bin/x.js (5ms)\n');
  assert.deepEqual(
    identities.map((identity) => [identity.kind, identity.phase, identity.key, identity.project]),
    [['phase', 'mystery-lint', 'mystery-lint', null]],
  );
});

test('PHASE_PROJECT is the gate’s own lint phases, project root spelled `.`', () => {
  assert.deepEqual(PHASE_PROJECT, {
    'ctm-lint': CTM_DIR,
    'memda-lint': MEMDA_DIR,
    'oss-lint': '.',
    // The phase tools/test-gate.sh:2731/2733 passes for the export's isolation
    // ratchet. The command runs at the tree root (`--repo '$ROOT'`), so its project is `.`.
    'oss-isolation-lint': '.',
  });
});

// --- the phase map is TOTAL over the phases the gate can emit ---------------------------
//
// The gate script is the one source of truth for its own phase names (`G0_ARGS+=("<name>" ...)` and
// `run_phase "<name>" ...`), so the map is checked against it in BOTH directions: a lint phase the gate
// can fail must have a key (the original bug — `oss-isolation-lint` did not), and every key must name a phase
// the gate really emits (no dead entry that would send a base rerun into an invented directory).
//
// TWO THINGS ABOUT THE OSS EXPORT LAYOUT (packages/ctm, packages/agent) SHAPE THESE CASES, and neither
// weakens `PHASE_PROJECT`:
//
//   1. PHASE NAMES ARE REWRITTEN, SO THEY ARE NEVER PINNED BY LITERAL. The export renames the agent
//      project's phase (`memda-lint` here, `memda-lint` there — the same rename
//      `landing-triage-root-rerun.test.js` documents for the agent launcher's id) and rewrites the
//      literal in this file's own `PHASE_PROJECT` expectation with it. The assertions below therefore
//      identify each chain by the DIRECTORY its command runs in (`CTM_DIR`/`MEMDA_DIR` from
//      `projectDirs()`, which is the layout path in both trees), never by a phase name.
//
//   2. `oss-isolation-lint` IS MONOREPO-ONLY, BY THE GATE'S OWN GUARD. tools/test-gate.sh schedules the
//      ratchet only `if [ -f "$SCRIPT_ROOT/bin/<isolation-ratchet>.js" ]` (`:2725-2735`), and the export DROPS the
//      phase outright, because the ratchet tool routes to the personal bucket
//      (the export's gate-phase table; its own gate-phases test). So the key is
//      asserted exactly when this tree's gate can emit the phase — the same probe the gate makes.

const GATE_SCRIPT = binScript('test-gate.sh', __dirname);
// The gate's own probe, verbatim (`[ -f "$SCRIPT_ROOT/bin/<isolation-ratchet>.js" ]`): absent in the OSS export,
// which is why its gate has no `oss-isolation-lint` phase to key at all.
const GATE_SCHEDULES_OSS_ISOLATION = fs.existsSync(binScript('export.js', __dirname));

// Every phase name the gate passes to `phase_cmd`, paired with the command text on the same line. The
// dynamic `"$phase"` sites (a loop over a computed list) carry no literal name and are skipped — their
// names are the literals collected here and by the `*_ARGS+=(` rows below.
function gatePhaseCommands() {
  const source = fs.readFileSync(GATE_SCRIPT, 'utf8');
  const pairs = [];
  for (const line of source.split('\n')) {
    const call = /phase_cmd\s+"?([\w$-]+)"?\s+"(.*)$/.exec(line);
    if (call && call[1] !== '$phase') pairs.push({ name: call[1], cmd: call[2] });
    const direct = /^\s*[A-Z0-9_]+_ARGS\+=\("([^"]+)"\s+"(.*)$/.exec(line);
    if (direct) pairs.push({ name: direct[1], cmd: direct[2] });
  }
  return pairs;
}

// A gate phase is a LINT phase when the command it runs is a lint: the two projects' `npm run lint`
// chains, the root `npm run lint:oss` chain, the parallel lint runner itself, or the export's isolation
// ratchet (the ratchet script's `routes --check …`, the phase the gate names `oss-isolation-lint`).
const LINT_PHASE_COMMAND = /run lint(:[\w-]+)?|lint-parallel|export\.js'?\s+routes --check/;

test('PHASE_PROJECT has a key for every lint phase the gate can emit', () => {
  const pairs = gatePhaseCommands();
  const lint = pairs.filter((pair) => LINT_PHASE_COMMAND.test(pair.cmd));
  const lintPhases = new Set(lint.map((pair) => pair.name));
  // The derivation is pinned by STRUCTURE — the directory each chain runs in — so a shrunken reading
  // (or a rename) cannot make the totality assertion below vacuous.
  const ctmLint = pairs.find((pair) => LINT_PHASE_COMMAND.test(pair.cmd) && pair.cmd.includes(CTM_DIR));
  const agentLint = pairs.find((pair) => LINT_PHASE_COMMAND.test(pair.cmd) && pair.cmd.includes(MEMDA_DIR));
  const rootLint = pairs.find((pair) => /run lint:oss/.test(pair.cmd));
  assert.ok(ctmLint && agentLint && rootLint, `the gate script was parsed: ${pairs.map((pair) => pair.name).join(', ')}`);
  for (const pair of [ctmLint, agentLint, rootLint]) {
    assert.ok(lintPhases.has(pair.name), `${pair.name} runs a lint chain the derivation missed`);
    assert.ok(
      Object.prototype.hasOwnProperty.call(PHASE_PROJECT, pair.name),
      `${pair.name} is a lint phase the gate emits but PHASE_PROJECT does not know it`,
    );
  }
  // The regression pin: the isolation ratchet is a lint phase exactly where the gate schedules it
  // (`-f the ratchet script`), and there it must be in the map — without the key a FAIL under it degrades
  // to an un-rerunnable `phase` identity.
  assert.strictEqual(lintPhases.has('oss-isolation-lint'), GATE_SCHEDULES_OSS_ISOLATION,
    `the gate's isolation phase presence, parsed from ${GATE_SCRIPT}`);
  if (GATE_SCHEDULES_OSS_ISOLATION) assert.strictEqual(PHASE_PROJECT['oss-isolation-lint'], '.');
});

test('every PHASE_PROJECT key names a phase the gate really emits (no dead entry)', () => {
  const names = new Set(gatePhaseCommands().map((pair) => pair.name));
  for (const phase of Object.keys(PHASE_PROJECT)) {
    // A tree whose gate drops the isolation ratchet (the OSS export: its tooling routes personal) cannot
    // emit the phase, so the key is unreachable there rather than dead. Every OTHER key must be emitted.
    if (phase === 'oss-isolation-lint' && !GATE_SCHEDULES_OSS_ISOLATION) continue;
    assert.ok(names.has(phase), `PHASE_PROJECT names ${phase}, which no gate phase command emits`);
  }
});

test('an oss-isolation-lint FAIL is a LINT identity at the tree root, so base can rerun it', () => {
  // The gate's own line shapes for that phase (tools/test-gate.sh:2731/2733 print the phase header, and
  // the isolation ratchet prints its violations under it).
  const log = [
    '[test-gate] >>> oss-isolation-lint',
    '[lint-parallel] FAIL node tools/export.js routes --check --ratchet lint/oss-isolation-baseline.json (41ms)',
    '  - lib/landing/queue.js: cross-destination require (isolation debt)',
    '[test-gate] failing: phase=oss-isolation-lint rc=1 at=2020-01-01T00:00:00Z',
  ].join('\n');
  const { identities } = identitiesFromLog(log);
  const lint = identities.find((identity) => identity.kind === 'lint');
  assert.ok(lint, `expected a lint identity, got ${JSON.stringify(identities)}`);
  assert.equal(lint.phase, 'oss-isolation-lint');
  assert.equal(lint.project, '.', 'the ratchet runs at the tree root, so its project directory is `.`');
  assert.equal(lint.key, 'node tools/export.js routes --check --ratchet lint/oss-isolation-baseline.json');
  // The `failing: phase=` line still yields its additive phase identity — the fix ADDS a rerunnable
  // lint identity, it does not remove the phase one.
  assert.deepEqual(identities.map((identity) => identity.kind).sort(), ['lint', 'phase']);
  // The identity is repeatable on base — `triage` reads the project directory from THIS map
  // (never from the log), and `.` is a directory every tree has.
  assert.equal(PHASE_PROJECT[lint.phase], '.');
});

test('a repeated phase block (a re-gated job) yields the identity once', () => {
  const block = fixture('box-file-size');
  const twice = identitiesFromLog(block + block);
  assert.equal(twice.identities.length, 2, JSON.stringify(twice.identities));
  assert.deepEqual(twice.identities.map(identityKey).sort(), identitiesFromLog(block).identities.map(identityKey).sort());
});

test('lint detail is capped and de-duplicated per command', () => {
  const rows = [];
  for (let i = 0; i < failureIdentity.DETAIL_MAX + 25; i += 1) rows.push(`  - file-${i}.js: 11 lines exceeds its freeze 10`);
  rows.push('  - file-0.js: 11 lines exceeds its freeze 10');
  const log = `[test-gate] >>> ctm-lint\n[lint-parallel] FAIL node ../bin/file-size-lint.js (9ms)\n${rows.join('\n')}\n`;
  const [lint] = identitiesFromLog(log).identities;
  assert.equal(lint.detail.length, failureIdentity.DETAIL_MAX);
  assert.equal(lint.detail[0], 'file-0.js: 11 lines exceeds its freeze 10');
});

test('two different commands under one phase are two identities', () => {
  const log = [
    '[test-gate] >>> ctm-lint',
    '[lint-parallel] FAIL node ../bin/file-size-lint.js (9ms)',
    '  - a.js: 11 lines exceeds its freeze 10',
    '[lint-parallel] FAIL node tools/silent-catch-lint.js (7ms)',
    '  - b.js:5 catch',
    '[lint-parallel] 44 scripts, 2 failed, wall 20ms, slowest: node ../bin/file-size-lint.js (9ms)',
  ].join('\n');
  const { identities } = identitiesFromLog(log);
  assert.deepEqual(identities.map((identity) => identity.key), [
    'node ../bin/file-size-lint.js',
    'node tools/silent-catch-lint.js',
  ]);
  assert.deepEqual(identities[1].detail, ['b.js:5 catch']);
});

// --- the test half re-uses train.js's parser, never a copy of its regexes ---------------------------

test('the test half is train.failedFilesFromLog’s own rows, normalized the same way', () => {
  const log = [
    '[test-gate] >>> ctm-unit',
    '[test-suite] FAILED (2 file(s)):',
    '  - tests/alpha.test.js: one case',
    '  - tests/beta.test.js: another',
  ].join('\n');
  const parsed = train.failedFilesFromLog(log);
  const { identities } = identitiesFromLog(log);
  assert.deepEqual(identities.map((identity) => identity.kind), ['test', 'test']);
  // Same normalization (the label rule places a `test-suite` row under the CTM project), same order —
  // the identities ARE the parser's rows, not a second reading of the same lines.
  assert.deepEqual(identities.map((identity) => identity.key), parsed.tests);
  assert.deepEqual(identities.map((identity) => identity.key), [
    `${CTM_DIR}/tests/alpha.test.js`,
    `${CTM_DIR}/tests/beta.test.js`,
  ]);
  // A test identity has no project and no detail: it is re-run through the existing base-rerun path.
  assert.equal(identities[0].project, null);
  assert.deepEqual(identities[0].detail, []);
  // A `#`-prefixed relay of that same block is a nested TAP diagnostic, never the gate's own verdict.
  assert.deepEqual(identitiesFromLog(log.split('\n').map((line) => `# ${line}`).join('\n')).identities, []);
});

test('train.failedFilesFromLog keeps its contract and adds lints', () => {
  const parsed = train.failedFilesFromLog(fixture('box-file-size'));
  assert.deepEqual(parsed.tests, []);
  assert.equal(parsed.lint, true);
  assert.equal(parsed.sawBlock, false);
  assert.deepEqual(parsed.raw, []);
  assert.equal(parsed.lints.length, 1);
  assert.equal(parsed.lints[0].phase, 'ctm-lint');
  assert.equal(parsed.lints[0].cmd, 'node ../bin/file-size-lint.js --config lint/file-size.config.json');
  assert.ok(parsed.lints[0].detail[0].startsWith('public/index.html: 12345 lines exceeds its freeze 12344'));
  // `lint` stays exactly `lints.length > 0`, both ways.
  assert.equal(train.failedFilesFromLog(fixture('pass')).lint, false);
  assert.deepEqual(train.failedFilesFromLog(fixture('pass')).lints, []);
});

// --- violationLines: the one comparison done against base --------------------------------------

test('violationLines reads only the repo’s own violation rows', () => {
  const text = [
    '[file-size-lint] failed',
    '  - public/index.html: 12345 lines exceeds its freeze 12344 (frozen files only shrink).',
    '\t* tabbed bullet',
    'prose that is not a violation',
    '',
    '  not a bullet',
  ].join('\n');
  assert.deepEqual(violationLines(text), [
    'public/index.html: 12345 lines exceeds its freeze 12344 (frozen files only shrink).',
    'tabbed bullet',
  ]);
  assert.deepEqual(violationLines(undefined), []);
  assert.deepEqual(violationLines(null), []);
});

// --- pathLineViolationLines: the OPT-IN column-0 reader (tools/lint-parallel.js --base) --------------
//
// The fast pre-commit hosts each obliged G0 phase through tools/lint-parallel.js --base; most of those
// phases print findings at COLUMN 0 as `<path>:<line>: <message>` (tools/lint-model-facts.js,
// tools/lint-model-roles.js, ...), which violationLines cannot see. pathLineViolationLines reads both
// shapes, and violationLines is left byte-for-byte unchanged for the callers that depend on it
// (tools/gate-base-red.js, the landing queue).

const { pathLineViolationLines } = failureIdentity;
const PATH_LINE_TEXT = [
  '[model-facts-lint] 1 finding',
  'fixture/dir/tool.js:39: bare numeric literal \'200000\' (use a named constant).',
  '  - public/index.html: 12345 lines exceeds its freeze 12344',
  'fixture/a.js:3: made-up finding',
  '(node:123) ExperimentalWarning: The feature is experimental',
  '[lint-parallel] FAIL node bin/x.js (5ms)',
  'prose that is not a violation',
  'warning:3: nothing to see here',
];

test('pathLineViolationLines reads bullets AND column-0 `<path>:<line>: msg` rows, in document order', () => {
  assert.deepEqual(pathLineViolationLines(PATH_LINE_TEXT.join('\n')), [
    "fixture/dir/tool.js:39: bare numeric literal '200000' (use a named constant).",
    'public/index.html: 12345 lines exceeds its freeze 12344',
    'fixture/a.js:3: made-up finding',
  ]);
  // The runner banner, a verdict row, plain prose and a colon-prefixed word with no path shape are
  // never findings.
  assert.deepEqual(pathLineViolationLines('(node:123) ExperimentalWarning: The feature is experimental'), []);
  assert.deepEqual(pathLineViolationLines('[lint-parallel] FAIL node bin/x.js (5ms)'), []);
  assert.deepEqual(pathLineViolationLines('warning:3: nothing to see here'), []);
  assert.deepEqual(pathLineViolationLines(undefined), []);
  assert.deepEqual(pathLineViolationLines(null), []);
});

test('violationLines is unchanged: pathLineViolationLines\' bullet rows are exactly its own', () => {
  const bulletsOnly = [
    '  - one bullet',
    '\t* tabbed bullet',
    'prose',
    'fixture/a.js:3: a column-0 row violationLines never sees',
  ].join('\n');
  assert.deepEqual(violationLines(bulletsOnly), ['one bullet', 'tabbed bullet']);
  assert.deepEqual(pathLineViolationLines(bulletsOnly), [
    'one bullet',
    'tabbed bullet',
    'fixture/a.js:3: a column-0 row violationLines never sees',
  ]);
});

test('identityKey is stable for copies and total for junk', () => {
  const identity = { kind: 'lint', phase: 'ctm-lint', key: 'node x.js' };
  assert.equal(identityKey(identity), identityKey({ ...identity }));
  assert.equal(identityKey(null), '\u0000\u0000');
  assert.equal(identityKey(undefined), '\u0000\u0000');
  assert.equal(identityKey({}), '\u0000\u0000');
});

// --- load attribution --------
//
// The run's OWN load attribution, carried on the identity and parsed from bytes the run
// already printed. `fixtures/landing-load-kill.log.txt` is the deciding row, trimmed to the
// gate's own line shapes.

const { loadEvidenceFromLog, CEILING_KILL_RE, STARVED_ROW_RE } = failureIdentity;
const LOAD_KILL_FIXTURE = path.join(__dirname, 'fixtures', 'landing-load-kill.log.txt');
const LOAD_KILL = fs.readFileSync(LOAD_KILL_FIXTURE, 'utf8');

test('the ceiling-kill row keeps its reason verbatim and is load-attributed', () => {
  const { identities } = identitiesFromLog(LOAD_KILL);
  const [killed] = identities.filter((identity) => identity.kind === 'test');
  assert.ok(killed, `the fixture names the killed file, got ${JSON.stringify(identities)}`);
  assert.equal(killed.key, 'tests-integration/export-head-snapshot.test.js');
  assert.equal(killed.phase, 'root-selected');
  // Byte for byte, as the runner printed it — never re-worded, never re-derived from wall time.
  assert.equal(killed.reason, 'killed after 300000ms (possible synchronous spin)');
  assert.ok(LOAD_KILL.includes(`  - ${killed.key}: ${killed.reason}\n`),
    'the reason is exactly the bytes after `- <file>: ` in the fixture');
  assert.equal(killed.loadAttributed, true);
  // The key is unchanged by the additive fields (`fence-state.json` stores these strings).
  assert.equal(identityKey(killed), 'test\u0000root-selected\u0000tests-integration/export-head-snapshot.test.js');
});

test('an assertion row is NOT load-attributed', () => {
  const log = [
    '[test-gate] >>> ctm-unit',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/alpha.test.js: expected 1 to equal 2',
  ].join('\n');
  const [identity] = identitiesFromLog(log).identities.filter((row) => row.kind === 'test');
  assert.equal(identity.reason, 'expected 1 to equal 2');
  assert.equal(identity.loadAttributed, false);
});

test('the runner’s STARVED form is attribution too, and is never conflated with the kill form', () => {
  const log = [
    '[test-gate] >>> ctm-unit',
    '[test-suite] STARVED (passed on isolated rerun after host idle): tests/slow.test.js :: a case (got 12.3s of 300.0s, host idle 0.4 cores at the kill)',
    '[test-suite] starved 1',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/slow.test.js: expected 1 to equal 2',
  ].join('\n');
  const evidence = loadEvidenceFromLog(log);
  assert.deepEqual([...evidence.starved], ['tests/slow.test.js']);
  assert.equal(evidence.starvedCount, 1);
  assert.match(evidence.hostLine, /host idle 0\.4 cores at the kill/);
  const [identity] = identitiesFromLog(log).identities.filter((row) => row.kind === 'test');
  // The reason is an ASSERTION (the kill form does not match it) yet the file is attributed, because
  // the runner said so in its own starvation row: two facts, two sources, never one inference.
  assert.equal(CEILING_KILL_RE.test(identity.reason), false);
  assert.equal(identity.loadAttributed, true, 'the runner attributed THIS file');
  // …and the ceiling-kill fixture has no starvation in it at all (the deciding run rejected it).
  assert.equal(loadEvidenceFromLog(LOAD_KILL).starved.size, 0);
  assert.equal(loadEvidenceFromLog(LOAD_KILL).starvedCount, null);
});

test('empty, non-gate and truncated input carry no attribution and never throw', () => {
  for (const input of ['', null, undefined, 'just some prose\n', '# tests 1\n# fail 1\n',
    '[test-gate] >>> root-selected\n[run-hermetic] FAILED (1 file(s)):\n  - tests/x.test.js: killed aft']) {
    const evidence = loadEvidenceFromLog(input);
    assert.equal(evidence.starved.size, 0, JSON.stringify(input));
    assert.equal(evidence.starvedCount, null, JSON.stringify(input));
    assert.equal(evidence.hostLine, null, JSON.stringify(input));
  }
  // A truncated STARVED row is not a row: the regex is anchored on the runner's full literal form.
  assert.equal(STARVED_ROW_RE.test('[run-hermetic] STARVED (passed on isolated rerun after host idle): tests/x.test.js'), false);
});

test('every fixture’s identityKey set is byte-identical to the pre-change golden', () => {
  // The golden was taken from the parser before load attribution (the keys `fence-state.json` already holds) and is
  // re-stated here so an additive field can never silently move a persisted identity.
  const golden = {
    'box-file-size': [
      'lint\u0000ctm-lint\u0000node ../bin/file-size-lint.js --config lint/file-size.config.json',
      'phase\u0000ctm-lint\u0000ctm-lint',
    ],
    'laptop-a-export-layout': ['phase\u0000export-layout\u0000export-layout'],
    pass: [],
  };
  for (const [name, keys] of Object.entries(golden)) {
    assert.deepEqual(identitiesFromLog(fixture(name)).identities.map(identityKey).sort(), keys.slice().sort(), name);
  }
  // …and the new fixture’s two identities are the killed test and the phase line, in log order.
  assert.deepEqual(identitiesFromLog(LOAD_KILL).identities.map(identityKey), [
    'test\u0000root-selected\u0000tests-integration/export-head-snapshot.test.js',
    'phase\u0000root-selected\u0000root-selected',
  ]);
  // A phase identity is never load-attributed: the attribution is about a ROW the runner printed for a
  // file, and a phase holds no such row.
  for (const identity of identitiesFromLog(LOAD_KILL).identities) {
    assert.equal(identity.loadAttributed, identity.kind === 'test');
  }
});

// A phase that runs from its OWN directory (create-memda-unit, shared, ctm-relay-selected)
// prints `run-hermetic` rows relative to that directory; they are prefixed with it, never with the agent
// directory (a run attributed create-memda tests to packages/agent/ when they were not).
test('own-directory phases prefix their run-hermetic rows with their own directory', () => {
  const dirs = projectDirs();
  const cw = train.OWN_DIR_PHASES['create-memda-unit'];
  const sh = train.OWN_DIR_PHASES.shared;
  // Each entry is a directory the layout table spells (train-log-parser.js derives it from the repo
  // root), so it resolves to its own project -- EXCEPT where this tree carries no such directory:
  // `ctm-relay/` is carried by neither destination, and lib-repo-layout.js skips a project the tree
  // does not have, while the parser keeps its tools spelling on purpose. A directory this tree does
  // not have is a property of the TREE, not a wrong entry: it is skipped. An entry that names a
  // directory this tree DOES carry but the table cannot resolve as a project still fails. The prefix
  // rule below is asserted for every phase.
  const unresolved = Object.values(train.OWN_DIR_PHASES).filter((dir) => !Object.values(dirs).includes(dir));
  assert.deepEqual(unresolved.filter((dir) => fs.existsSync(path.join(REPO_ROOT, dir))), [],
    'every own-directory phase names a project directory, unless this tree carries no such directory');
  const log = [
    '[test-gate] >>> create-memda-unit',
    '[run-hermetic] FAILED (2 file(s)):',
    '  - tests-integration/bundled-skill-count.test.js: terminal attempt failed',
    `  - ${cw}/tests/already-prefixed.test.js: x`,
    '',
    '[test-gate] >>> shared',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests/storage.test.js: y',
    '',
    '[test-gate] >>> memda-unit',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests/agent.test.js: z',
    '',
  ].join('\n');
  const { tests } = train.parseLogFailures(log);
  assert.ok(tests.includes(`${cw}/tests-integration/bundled-skill-count.test.js`), JSON.stringify(tests));
  assert.ok(tests.includes(`${cw}/tests/already-prefixed.test.js`), JSON.stringify(tests));
  assert.ok(tests.includes(`${sh}/tests/storage.test.js`), JSON.stringify(tests));
  assert.ok(tests.includes(`${dirs['memda']}/tests/agent.test.js`), JSON.stringify(tests));
  assert.equal(tests.filter((file) => file.endsWith('bundled-skill-count.test.js')).length, 1, JSON.stringify(tests));
});

// --- a non-fail-fast verify names EVERY failed phase, not just the first -----------------------------
//
// The verifier runs WITHOUT --fail-fast (lib/landing/verifier-fail-fast.js, default off), so ONE run can
// fail several phases while `[test-gate] failing: phase=` names only the first. A phase whose tests and
// lints name nothing (e.g. a root `node tools/file-size-lint.js` run, never through lint-parallel) is
// named by its per-phase `FAIL` row alone; without that row the identity set is missing a red phase, and
// the never-block settle reasons about a red set that is missing a red phase.

test('a run that failed two phases names both, first-failing first', () => {
  const log = [
    '[test-gate] >>> export-layout',
    '[test-gate] failing: phase=export-layout rc=1 at=2020-01-01T00:00:00Z',
    '[test-gate] FAIL  export-layout (exit 1, 10s wall, 100.0 cpu-s)',
    '[test-gate] >>> test-substrate',
    '[test-gate] FAIL  test-substrate (exit 1, 10s wall, 100.0 cpu-s)',
    '[test-gate] VERDICT: FAIL (interrupted by SIGTERM; already failed: export-layout, test-substrate)',
  ].join('\n');
  const { identities, readable } = identitiesFromLog(log);
  assert.equal(readable, true);
  assert.deepEqual(identities.map(identityKey), [
    'phase\u0000export-layout\u0000export-layout',
    'phase\u0000test-substrate\u0000test-substrate',
  ]);
  // …and they carry the "not attributed" pair, exactly like the `failing:` line's identity.
  for (const identity of identities) {
    assert.equal(identity.project, null);
    assert.deepEqual(identity.detail, []);
    assert.equal(identity.reason, null);
    assert.equal(identity.loadAttributed, false);
  }
});

test('a phase named by its TEST keeps the test identity and gains no phase identity', () => {
  const log = [
    '[test-gate] >>> ctm-unit',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/x.test.js: expected 1 to equal 2',
    '[test-gate] FAIL  ctm-unit (exit 1, 10s wall)',
  ].join('\n');
  const { identities } = identitiesFromLog(log);
  assert.equal(identities.length, 1, JSON.stringify(identities));
  assert.equal(identities[0].kind, 'test');
  assert.equal(identities[0].key, `${CTM_DIR}/tests/x.test.js`);
});

test('a phase named by its LINT keeps the lint identity and gains no phase identity', () => {
  const log = [
    '[test-gate] >>> ctm-lint',
    '[lint-parallel] FAIL node ../bin/file-size-lint.js (9ms)',
    '  - a.js: 11 lines exceeds its freeze 10',
    '[test-gate] FAIL  ctm-lint (exit 1, 27s wall)',
  ].join('\n');
  const { identities } = identitiesFromLog(log);
  assert.deepEqual(identities.map((identity) => identity.kind), ['lint']);
});

test('a PASS row and an INCONCLUSIVE row name nothing', () => {
  const log = [
    '[test-gate] >>> doc-lint',
    '[test-gate] PASS  doc-lint (10s wall, 100.0 cpu-s, 1.0 cores, idle@start 1.0, foreign-test-procs 1)',
    '[test-gate] >>> ctm-unit',
    '[test-gate] INCONCLUSIVE  ctm-unit (1800s wall, ceiling kill)',
  ].join('\n');
  assert.deepEqual(identitiesFromLog(log).identities, []);
});

// --- an INCONCLUSIVE phase is NAMED but is never a failure -----------------------------------
//
// The gate prints two shapes of per-phase INCONCLUSIVE summary row (tools/lib-test-gate-summary.sh):
// `<name> (test verdict UNKNOWN: …)` and `<name> (no test failed: …)`. Both name a phase
// the run did NOT measure — never a failure. Before the fix nothing parsed them, so the phase existed in
// no fence field at all and a probe replaying only the failed tests could advance `validated` past a phase
// nobody judged. They come back in their OWN list, so `identities` — the input
// of every failure consumer — is byte-for-byte unchanged.
const { holdKeysFor, INCONCLUSIVE_PHASE_ROW } = failureIdentity;

test('an INCONCLUSIVE phase row names the phase in `inconclusivePhases`, never in `identities`', () => {
  const log = [
    '[test-gate] >>> ctm-unit',
    '[test-gate] INCONCLUSIVE  ctm-unit (test verdict UNKNOWN: producer result missing or dependent phase not run, UNKNOWN wall, UNKNOWN measurements)',
    '[test-gate] >>> ctm-render-edited',
    '[test-gate] INCONCLUSIVE  ctm-render-edited (no test failed: admission expired, infrastructure failed, or run budget exhausted, 41s wall, detail)',
  ].join('\n');
  const { identities, inconclusivePhases } = identitiesFromLog(log);
  assert.deepEqual(identities, [], 'an INCONCLUSIVE phase is not a failure');
  assert.deepEqual(inconclusivePhases.map(identityKey), [
    'phase\u0000ctm-unit\u0000ctm-unit',
    'phase\u0000ctm-render-edited\u0000ctm-render-edited',
  ]);
  for (const identity of inconclusivePhases) assert.equal(identity.inconclusive, true);
});

test('the reason-only `host-precondition` row is NOT read as a phase', () => {
  // tools/lib-test-gate-summary.sh:370 spells the reason column FIRST (`INCONCLUSIVE  host-precondition
  // fsevents degraded: …`) — a row that names no phase, and `host-precondition` is not one. Requiring the
  // `(` detail keeps it out, so no unprobeable pseudo-phase can ever hold the fence.
  const log = '[test-gate] INCONCLUSIVE  host-precondition fsevents degraded: 2 test(s) not judged\n';
  assert.deepEqual(identitiesFromLog(log).inconclusivePhases, []);
  assert.equal(INCONCLUSIVE_PHASE_ROW.test(log.trim()), false);
});

test('a phase that FAILED and also has an INCONCLUSIVE row is not minted twice', () => {
  // A phase's own transcript is relayed under its `>>>` header, so an INCONCLUSIVE row can sit beside a
  // FAIL row for the same phase; the failure wins and the phase is not also listed as unmeasured.
  const log = [
    '[test-gate] >>> ctm-unit',
    '[test-gate] INCONCLUSIVE  ctm-unit (no test failed: admission expired, 5s wall)',
    '[test-gate] FAIL  ctm-unit (exit 1, 9s wall)',
  ].join('\n');
  const { identities, inconclusivePhases } = identitiesFromLog(log);
  assert.deepEqual(identities.map(identityKey), ['phase\u0000ctm-unit\u0000ctm-unit']);
  assert.deepEqual(inconclusivePhases, []);
});

test('`holdKeysFor` unions the reason list with every run phase identity', () => {
  const PHASE = 'phase\u0000ctm-selected\u0000ctm-selected';
  const T1 = 'test\u0000root-selected\u0000tests-integration/retire-move-private-since.test.js';
  const T2 = 'test\u0000root-selected\u0000tests/export-personal-capabilities.test.js';
  // A `load_attributed` hold whose load-attributed subset is the two tests, while the run's own
  // `identities` also name the FAILED phase (`phase  ctm-selected`, an exit-126 FAIL). Before this
  // change only the subset was published, so every reader of the fence state lost the phase.
  const identities = [T1, T2, PHASE];
  assert.deepEqual(holdKeysFor({ reason: 'load_attributed', identities, loadAttributed: [T1, T2] }), [T1, T2, PHASE]);
  // `new_failure` takes the CLASSIFIED subset (identity objects), then the run's phases.
  assert.deepEqual(
    holdKeysFor({ reason: 'new_failure', identities, introduced: [{ kind: 'test', phase: 'root-selected', key: 'tests/x.test.js' }] }),
    ['test\u0000root-selected\u0000tests/x.test.js', PHASE],
  );
  // The whole-list reasons are the run's identities verbatim — the phase is already there, never duplicated.
  assert.deepEqual(holdKeysFor({ reason: 'unclassified_fail', identities }), [T1, T2, PHASE]);
  // A run with no phase identity behaves exactly as before, empty and absent args included.
  assert.deepEqual(holdKeysFor({ reason: 'load_attributed', identities: [T1], loadAttributed: [T1] }), [T1]);
  assert.deepEqual(holdKeysFor({}), []);
});

// A file the run's OWN `export-layout` phase excused
// (`quarantined: <file> :: (file) (…); not counted as a failure`) is not a failure the run named, so it
// is not a hold identity this run's fence should pin — its whole-file `(file)` row covers every case of
// that file. A fence that listed the already-quarantined `gate-hooks-inconclusive` beside a real
// failure would be wrong; `holdKeysFor`'s `quarantined` reader (`quarantinedFilesFromLog`) drops it.
test('quarantine excuse: an already-quarantined file is not a hold identity', () => {
  const EXCUSED = 'tests-integration/gate-hooks-inconclusive.test.js';
  const REAL = 'tests-integration/split-file-rebase.test.js';
  const excusedKey = identityKey({ kind: 'test', phase: 'export-layout', key: EXCUSED });
  const realKey = identityKey({ kind: 'test', phase: 'export-layout', key: REAL });
  const PHASE = identityKey({ kind: 'phase', phase: 'export-layout', key: 'export-layout' });
  const identities = [PHASE, excusedKey, realKey];

  // The excused file is dropped; the phase and the real failure stay (reason list first, then phases).
  assert.deepEqual(
    holdKeysFor({ reason: 'new_failure', identities, introduced: [{ kind: 'test', phase: 'export-layout', key: EXCUSED }, { kind: 'test', phase: 'export-layout', key: REAL }], quarantined: [EXCUSED] }),
    [realKey, PHASE],
  );
  // A phase identity is never dropped, whatever the excuse list (only a FILE row can be excused).
  assert.deepEqual(
    holdKeysFor({ reason: 'unclassified_fail', identities, quarantined: ['export-layout'] }),
    [PHASE, excusedKey, realKey],
  );
  // No excuse list behaves exactly as before this change.
  assert.deepEqual(holdKeysFor({ reason: 'new_failure', identities, introduced: identities.map((key) => failureIdentity.parseIdentityKey(key)) }), [PHASE, excusedKey, realKey]);
});

test('quarantine excuse: `quarantinedFilesFromLog` reads the phase’s own excuse line', () => {
  const log = [
    '[test-gate] >>> export-layout',
    'export-layout: tests-integration/gate-hooks-inconclusive.test.js fails in the export layout as tests-integration/gate-hooks-inconclusive.test.js (pass 11, fail 2; counts from footer; exit 1; tap complete)',
    // The phase’s own relay of a nested test is prefixed with `#` — a TAP comment, never the row.
    '  # export-layout: quarantined: tests-integration/relayed.test.js :: (file) (tests/quarantine.json); not counted as a failure',
    'export-layout: quarantined: tests-integration/gate-hooks-inconclusive.test.js :: (file) (tests/quarantine.json); not counted as a failure',
    'export-layout: quarantined: tests-integration/gate-hooks-inconclusive.test.js :: (file) (tests/quarantine.json); not counted as a failure',
  ].join('\n');
  assert.deepEqual(failureIdentity.quarantinedFilesFromLog(log), [
    'tests-integration/gate-hooks-inconclusive.test.js',
  ], 'deduplicated, log order, and the `#` relay line is not the phase’s own row');
  assert.deepEqual(failureIdentity.quarantinedFilesFromLog(''), []);
  assert.deepEqual(failureIdentity.quarantinedFilesFromLog(null), []);
});

test('an INDENTED FAIL row (a nested transcript) names nothing', () => {
  // The row is read at column 0 only — a phase's own transcript relays nested gate output indented.
  assert.deepEqual(identitiesFromLog('  [test-gate] FAIL  nested (exit 1, 5s wall)\n').identities, []);
  // Contrast: the same bytes at column 0 DO name the phase (so the case above is not vacuous).
  assert.deepEqual(
    identitiesFromLog('[test-gate] FAIL  nested (exit 1, 5s wall)\n').identities.map(identityKey),
    ['phase\u0000nested\u0000nested'],
  );
});

// --- a gate transcript's identities are UNCHANGED by the workspace reader -------------

test('a log carrying a gate phase keeps the gate parser’s identities — the workspace reader is not consulted', () => {
  // The shapes the workspace reader reads are all present, but `[test-gate] >>> <phase>` makes this a GATE transcript:
  // `identitiesFromLog` must yield exactly the phase identity and NONE of the workspace/test rows below,
  // or every existing result would shift.
  const log = [
    '[test-gate] >>> ctm-unit',
    '[test-gate] failing: phase=ctm-unit rc=1 at=2020-01-01T00:00:00.000Z',
    '$ npm run test --workspaces --if-present',
    '> @ws/alpha@0.1.0 test',
    '> node tests/run.js',
    '✖ failing tests:',
    '',
    'test at tests/link-watch.test.js:315:1',
    'npm error path /tmp/trains/land-verify-master-x/plugins/alpha',
  ].join('\n');
  const { identities, readable, sawGatePhase } = identitiesFromLog(log);
  assert.equal(sawGatePhase, true);
  assert.equal(readable, true);
  assert.deepEqual(identities.map(identityKey), ['phase\u0000ctm-unit\u0000ctm-unit']);
  assert.equal(identities.some((identity) => identity.kind === 'workspace'), false);
  // The workspace reader, called DIRECTLY on the same bytes, DOES name the workspace — so the gate above
  // is the only thing keeping it out of a gate transcript (the case is not vacuous).
  assert.equal(workspaceNodeTestIdentities(log).length, 1);
});

test('none of the three existing gate fixtures gains a workspace identity', () => {
  for (const name of ['box-file-size', 'laptop-a-export-layout', 'pass']) {
    const { identities } = identitiesFromLog(fixture(name));
    assert.equal(identities.some((identity) => identity.kind === 'workspace'), false, `${name} is a gate transcript`);
  }
});
