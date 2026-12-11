'use strict';

// The
// DIFFERENTIAL VERDICT -- `tools/lint-parallel.js --base <rev>`.
//
// A lint phase fails on findings the commit never touched, so a pre-existing red can block every
// hooked commit. With `--base <rev>` each failing entry is
// compared, line for line, with the same entry run on `<rev>`: the base's own lines come out
// (PRE-EXISTING), only the lines the head run introduced are reported, and the run exits 1 only for
// those. The comparison is `failureIdentity.violationLines`, the function the landing queue and
// `tools/gate-base-red.js` already compare with, and the base result comes from the result store
// before anything is spawned.
//
// Every fixture is a throwaway git repo under os.tmpdir() with tiny lint scripts, and every broker is
// a PRIVATE one in the fixture, so nothing here touches the developer's own store, slots or worktrees.

// @test-inputs: ../tools/lint-parallel.js ../tools/lint-result-store.js ../tools/gate-base-red.js ../tools/test-gate.sh ../packages/ctm/lib/landing/failure-identity.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { main: lintParallelMain, runScript } = require('../tools/lint-parallel.js');
const { HostSlotBroker } = require('../tools/test-slot-broker.js');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation.js');
const { sanitizedGitEnv } = require('../tools/git-test-env.js');
const { binScript } = require('../packages/shared/repo-root.js');

// 'bin' in the tools checkout, 'tools' in the OSS export: a test that reads a gate file must take the
// name from the resolver, never spell it (tools/layout-literal-lint.js, tools/repo-root-join-lint.js).
const GATE_SCRIPT = binScript('test-gate.sh', __dirname);

// --- fixtures -----------------------------------------------------------------------------------

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-differential-'));
  git(['init', '-q'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['config', 'user.email', 'fixture@example.invalid'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  return root;
}

function commitAll(root, message) {
  git(['add', '-A', '.'], root);
  git(['commit', '-q', '--no-verify', '-m', message], root);
}

function writeFixture(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function chainConfig(root, scripts, entries, extra) {
  const body = entries ? { scripts, entries } : { scripts };
  fs.writeFileSync(path.join(root, 'lint-chain.json'), JSON.stringify({ ...body, ...(extra || {}) }));
  return path.join(root, 'lint-chain.json');
}

// A lint script that prints violation rows in the format `failureIdentity.violationLines` reads (an
// indented dash row) and exits non-zero -- exactly the shape a real chain entry produces.
function violationScript(lines, extra = '') {
  return [
    "'use strict';",
    ...lines.map((line) => `process.stdout.write('  - ${line}\\n');`),
    ...(extra ? [extra] : []),
    'process.exitCode = 1;',
    '',
  ].join('\n');
}

// A lint script that prints its findings at COLUMN 0 as `<path>:<line>: <message>` -- the convention
// tools/lint-model-facts.js and friends use, which `violationLines` cannot see at all and which the
// config's opt-in `violationFormat: 'path-line'` reads.
function pathLineScript(rows, extra = '') {
  return [
    "'use strict';",
    ...rows.map((row) => `process.stdout.write('${row}\\n');`),
    ...(extra ? [extra] : []),
    'process.exitCode = 1;',
    '',
  ].join('\n');
}

// A REAL HostSlotBroker's growth past one slot is gated on host idleness, so a fixture that must not
// depend on the current load injects the same idle sampler the broker's own tests use.
function alwaysIdleCpus() {
  let idle = 0;
  return () => {
    idle += 1000;
    return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }];
  };
}

function nodeArg(rel) {
  return [process.execPath, rel];
}

/**
 * Run `main()` in-process, in the fixture, with a PRIVATE broker that counts its acquires and a
 * `runScript` seam that records every pooled run -- head entries and the differential's base entries
 * alike, distinguished by the directory they ran in.
 */
async function runMain({ root, configPath, base = null, differential = null, cache = null, wrapResult = null }) {
  const counters = { runs: [], acquire: 0, acquireUpTo: 0 };
 // The broker's own scratch directory must live OUTSIDE the fixture repo: an entry with no declared
 // inputs is keyed over every untracked, non-ignored file in the tree.
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-differential-slots-'));
  const broker = new HostSlotBroker({
    dir: brokerDir,
    capacity: 4,
    owner: { pid: process.pid, ppid: process.ppid, worktree: root, phase: 'lint-differential-test' },
    cpus: alwaysIdleCpus(), sampleMs: 1, admitIdleCores: 1.0,
  });
  const realAcquire = broker.acquire.bind(broker);
  broker.acquire = (...args) => { counters.acquire += 1; return realAcquire(...args); };
  const realAcquireUpTo = broker.acquireUpTo.bind(broker);
  broker.acquireUpTo = (...args) => { counters.acquireUpTo += 1; return realAcquireUpTo(...args); };
  const runScriptImpl = async (argv, cwd, options) => {
    counters.runs.push({ cmd: argv.join(' '), cwd });
    const result = await runScript(argv, cwd, options);
    return wrapResult ? wrapResult(result, { cmd: argv.join(' '), cwd }) : result;
  };

  const originalCwd = process.cwd();
  const originalLog = console.log;
  const originalError = console.error;
  const prior = {
    cache: process.env.LINT_RESULT_CACHE,
    workers: process.env.LINT_PARALLEL_WORKERS,
    descriptor: process.env[DESCRIPTOR_ENV],
    differential: process.env.LINT_DIFFERENTIAL,
  };
  const lines = [];
  const errLines = [];
  let exitCode;
  try {
    process.env.LINT_PARALLEL_WORKERS = '2';
    delete process.env[DESCRIPTOR_ENV];
    if (cache === null) delete process.env.LINT_RESULT_CACHE;
    else process.env.LINT_RESULT_CACHE = cache;
    if (differential === null) delete process.env.LINT_DIFFERENTIAL;
    else process.env.LINT_DIFFERENTIAL = differential;
    console.log = (...args) => { lines.push(args.join(' ')); };
    console.error = (...args) => { errLines.push(args.join(' ')); };
    process.chdir(root);
    await lintParallelMain(['--config', configPath, ...(base ? ['--base', base] : [])], { createBroker: () => broker, runScriptImpl });
    exitCode = process.exitCode;
  } finally {
    if (prior.cache === undefined) delete process.env.LINT_RESULT_CACHE;
    else process.env.LINT_RESULT_CACHE = prior.cache;
    if (prior.workers === undefined) delete process.env.LINT_PARALLEL_WORKERS;
    else process.env.LINT_PARALLEL_WORKERS = prior.workers;
    if (prior.descriptor === undefined) delete process.env[DESCRIPTOR_ENV];
    else process.env[DESCRIPTOR_ENV] = prior.descriptor;
    if (prior.differential === undefined) delete process.env.LINT_DIFFERENTIAL;
    else process.env.LINT_DIFFERENTIAL = prior.differential;
    console.log = originalLog;
    console.error = originalError;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    fs.rmSync(brokerDir, { recursive: true, force: true });
  }
  const realRoot = fs.realpathSync(root);
  return {
    lines,
    errLines,
    counters,
    exitCode,
    text: lines.join('\n'),
 // A base run is the one that did NOT run in the head tree: the differential's checkout is a
 // throwaway worktree of `<rev>`.
    baseRuns: counters.runs.filter((run) => run.cwd !== realRoot),
    headRuns: counters.runs.filter((run) => run.cwd === realRoot),
  };
}

// Timings are the one thing two runs of the same tree can never share.
function withoutTimings(lines) {
  return lines.map((line) => line
    .replace(/\(\d+ms\)/g, '(Nms)')
    .replace(/wall \d+ms/, 'wall Nms')
    .replace(/slowest: .* \(Nms\)$/, 'slowest: <cmd> (Nms)'));
}

// --- --------------------------------------------------------------------------------------

test('a violation line the base already reds exits 0 and is reported PRE-EXISTING', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION']));
    commitAll(root, 'base');
 // The head tree changes the script (so its key moves) but prints the SAME violation line.
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION'], "// touched by the commit"));
    const red = nodeArg('scripts/red.js');
    const configPath = chainConfig(root, [red]);

    const result = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(result.exitCode, 0, 'a lint that is red on the base does not fail this commit');
    assert.match(result.text, /^\[lint-parallel\] PRE-EXISTING .*scripts\/red\.js \(1 line\(s\) also red on base [0-9a-f]{12}\)$/m);
    assert.doesNotMatch(result.text, /\[lint-parallel\] FAIL /);
    assert.match(result.text, /\[lint-parallel\] 1 scripts, 0 failed, wall \d+ms/);
    assert.match(result.text, /\[lint-parallel\] differential vs [0-9a-f]{12}: 1 pre-existing, 0 introduced/);
    assert.equal(result.baseRuns.length, 1, 'the base entry was run (nothing was in the store yet)');
    assert.equal(result.baseRuns[0].cmd, red.join(' '));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- --------------------------------------------------------------------------------------

test('one extra head line fails the run and only that line is shown as introduced', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION']));
    commitAll(root, 'base');
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION', 'HEAD-ONLY-VIOLATION'], "// touched by the commit"));
    const red = nodeArg('scripts/red.js');
    const configPath = chainConfig(root, [red], { [red.join(' ')]: { remedy: 'Remove the head-only finding.' } });

    const result = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(result.exitCode, 1, 'an introduced line is a FAIL');
    assert.match(result.text, /\[lint-parallel\] FAIL .*scripts\/red\.js \(\d+ms\)/);
    assert.doesNotMatch(result.text, /PRE-EXISTING/);
    assert.ok(result.text.includes('  - HEAD-ONLY-VIOLATION'), result.text);
    assert.ok(!result.text.includes('SHARED-VIOLATION'), 'the base-red line is not reprinted as this run\'s own');
    assert.match(result.text, / {2}\(1 pre-existing line\(s\) on base [0-9a-f]{12} not shown\)/);
    assert.match(result.text, / {2}fix: Remove the head-only finding\./);
    assert.match(result.text, /\[lint-parallel\] 1 scripts, 1 failed, wall \d+ms/);
    assert.match(result.text, /\[lint-parallel\] differential vs [0-9a-f]{12}: 0 pre-existing, 1 introduced/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- --------------------------------------------------------------------------------------

test('a head run that is signalled or times out is FAIL even when the base failed too', async () => {
  const root = makeRepo();
  try {
 // The base prints the same line the signalled head run would have printed.
    writeFixture(root, 'scripts/dies.js', violationScript(['SHARED-VIOLATION']));
    commitAll(root, 'base');
    writeFixture(root, 'scripts/dies.js', [
      "'use strict';",
      "process.kill(process.pid, 'SIGKILL');",
      '',
    ].join('\n'));
    const dies = nodeArg('scripts/dies.js');
    const configPath = chainConfig(root, [dies]);

    const signalled = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(signalled.exitCode, 1, 'a crash is never pre-existing');
    assert.match(signalled.text, /\[lint-parallel\] FAIL .*scripts\/dies\.js \(\d+ms\)/);
    assert.doesNotMatch(signalled.text, /PRE-EXISTING/);
    assert.match(signalled.errLines.join('\n'), /crashed or was killed; FAIL stays/);
    assert.match(signalled.text, /\[lint-parallel\] differential vs [0-9a-f]{12}: 0 pre-existing, 1 introduced/);

 // The same rule for a run the runner reports as timed out: the head result is marked, never
 // inferred, and a verdict about a tree that never finished does not exist.
    writeFixture(root, 'scripts/dies.js', violationScript(['SHARED-VIOLATION'], "// touched by the commit"));
    const realRoot = fs.realpathSync(root);
    const timedOut = await runMain({
      root,
      configPath,
      base: 'HEAD',
      wrapResult: (result, meta) => (meta.cwd === realRoot ? { ...result, timedOut: true } : result),
    });
    assert.equal(timedOut.exitCode, 1);
    assert.match(timedOut.errLines.join('\n'), /crashed or was killed; FAIL stays/);
    assert.ok(timedOut.text.includes('  - SHARED-VIOLATION'), 'a timed-out run prints its own transcript as today');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- --------------------------------------------------------------------------------------

test('a head run that exits non-zero with no violation line is FAIL', async () => {
  const root = makeRepo();
  try {
    const script = [
      "'use strict';",
      "process.stdout.write('NOT-A-VIOLATION-ROW\\n');",
      'process.exitCode = 1;',
      '',
    ].join('\n');
    writeFixture(root, 'scripts/odd.js', script);
    commitAll(root, 'base');
    writeFixture(root, 'scripts/odd.js', `${script}// touched by the commit\n`);
    const odd = nodeArg('scripts/odd.js');
    const configPath = chainConfig(root, [odd]);

    const result = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(result.exitCode, 1, 'an empty violation set is never a subset of the base\'s');
    assert.match(result.text, /\[lint-parallel\] FAIL .*scripts\/odd\.js \(\d+ms\)/);
    assert.doesNotMatch(result.text, /PRE-EXISTING/);
    assert.match(result.errLines.join('\n'), /printed no violation line; FAIL stays/);
    assert.ok(result.text.includes('NOT-A-VIOLATION-ROW'), 'the run\'s own transcript is still reported');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- --------------------------------------------------------------------------------------

test('a warm base result costs nothing, and a PASS entry is never run on the base', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION']));
    writeFixture(root, 'scripts/green.js', "process.stdout.write('GREEN\\n');\n");
    commitAll(root, 'base');
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION'], "// touched by the commit"));
    const red = nodeArg('scripts/red.js');
    const green = nodeArg('scripts/green.js');
 // Declared inputs: an entry with no declaration is keyed over the WHOLE tree, so a
 // change to one script would move every entry's key -- which is exactly what this test is
 // isolating away from.
    const configPath = chainConfig(root, [red, green], {
      [red.join(' ')]: { inputs: ['scripts/red.js'], remedy: 'n/a' },
      [green.join(' ')]: { inputs: ['scripts/green.js'], remedy: 'n/a' },
    });

 // Run 1: cold store -- the head runs both entries, and the base runs ONLY the failing one.
    const cold = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(cold.exitCode, 0);
    assert.equal(cold.headRuns.length, 2, 'both head entries ran');
    assert.deepEqual(cold.baseRuns.map((run) => run.cmd), [red.join(' ')], 'exactly one base run, for the FAIL entry');
    assert.equal(cold.counters.acquireUpTo, 2, 'one grant for the head phase, one for the base phase');

 // Run 2: warm -- nothing changed, so the store answers both the head and the base side.
    const warm = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(warm.exitCode, 0);
    assert.equal(warm.counters.runs.length, 0, 'a warm base result adds no pooled run at all');
    assert.equal(warm.counters.acquireUpTo, 0, 'and no broker acquire');
    assert.match(warm.text, /^\[lint-parallel\] PRE-EXISTING .*scripts\/red\.js \(1 line\(s\) also red on base [0-9a-f]{12}\)$/m);
    assert.match(warm.text, /\[lint-parallel\] result store: 2 of 2 served from /);

 // Run 3: the head script moves (a new comment), the base does not -- the base side is still a hit.
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION'], "// touched by the commit\n// and again"));
    const moved = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(moved.exitCode, 0);
    assert.equal(moved.headRuns.length, 1, 'only the changed head entry runs');
    assert.deepEqual(moved.baseRuns, [], 'the stored base result is served without spawning');
    assert.equal(moved.counters.acquireUpTo, 1, 'the head phase takes its grant; the differential takes none');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- no --base, and LINT_DIFFERENTIAL=0 -----------------------------------------------------------

test('LINT_DIFFERENTIAL=0 reproduces the run without --base byte for byte', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION']));
    commitAll(root, 'base');
    writeFixture(root, 'scripts/red.js', violationScript(['SHARED-VIOLATION'], "// touched by the commit"));
    const red = nodeArg('scripts/red.js');
    const configPath = chainConfig(root, [red]);

 // Both runs with the store OFF, so the comparison is the commands' own output and nothing else.
    const off = await runMain({ root, configPath, base: 'HEAD', differential: '0', cache: '0' });
    const absent = await runMain({ root, configPath, cache: '0' });

    assert.deepEqual(withoutTimings(off.lines), withoutTimings(absent.lines),
      'the off switch restores today\'s output (timings aside, which no two runs share)');
    assert.equal(off.exitCode, 1, 'without the differential the base-red line is this run\'s FAIL');
    assert.doesNotMatch(off.text, /PRE-EXISTING/);
    assert.doesNotMatch(off.text, /differential vs /);
    assert.doesNotMatch(off.text, /cached:/);
    assert.ok(off.text.includes('  - SHARED-VIOLATION'), 'the full transcript is printed as before');
    assert.match(off.text, /\[lint-parallel\] 1 scripts, 1 failed, wall \d+ms/);
    assert.equal(off.baseRuns.length, 0, 'no base run is even attempted');
    assert.equal(off.counters.acquireUpTo, 1, 'and no capacity is taken for one');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the config's opt-in `violationFormat: "path-line"` -------------------------------------------
//
// Most G0 phase lints print findings at COLUMN 0 as `<path>:<line>: <message>` (tools/lint-model-facts.js,
// tools/lint-model-roles.js, ...), which `failureIdentity.violationLines` cannot see -- so a base red
// under them could not be cleared and blocked unrelated commits. A config that sets
// `"violationFormat": "path-line"` reads BOTH sides through `failureIdentity.pathLineViolationLines`.
// These cases pin that opt-in and the fact it changes nothing for a config that does not set it.

test('path-line: a column-0 red on base and head is PRE-EXISTING, and a stored result reads the same way', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/red.js', pathLineScript(['fixture/a.js:3: made-up finding']));
    commitAll(root, 'base');
    writeFixture(root, 'scripts/red.js', pathLineScript(['fixture/a.js:3: made-up finding'], '// touched by the commit'));
    const red = nodeArg('scripts/red.js');
    const configPath = chainConfig(
      root,
      [red],
      { [red.join(' ')]: { inputs: ['scripts/red.js'], remedy: 'n/a' } },
      { violationFormat: 'path-line' },
    );

    const cold = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(cold.exitCode, 0, `a base red must not block: ${cold.text}\n${cold.errLines.join('\n')}`);
    assert.match(cold.text, /^\[lint-parallel\] PRE-EXISTING .*scripts\/red\.js \(1 line\(s\) also red on base [0-9a-f]{12}\)$/m);
    assert.doesNotMatch(cold.text, /\[lint-parallel\] FAIL /);
    assert.match(cold.text, /\[lint-parallel\] differential vs [0-9a-f]{12}: 1 pre-existing, 0 introduced/);
    assert.equal(cold.baseRuns.length, 1, 'the base entry was run (nothing was in the store yet)');

 // Run 2: the store answers both sides. The stored stdout is parsed by the SAME path-line reader, so
 // a stored result can never disagree with a live one about what a finding is.
    const warm = await runMain({ root, configPath, base: 'HEAD' });
    assert.equal(warm.exitCode, 0, `the stored result reads identically: ${warm.text}`);
    assert.equal(warm.counters.runs.length, 0, 'both head and base sides were served from the store');
    assert.match(warm.text, /^\[lint-parallel\] PRE-EXISTING .*scripts\/red\.js \(1 line\(s\) also red on base /m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('path-line: a head-only column-0 finding is FAIL, and only the introduced line is shown', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/red.js', pathLineScript(['fixture/a.js:3: made-up finding']));
    commitAll(root, 'base');
    writeFixture(root, 'scripts/red.js', pathLineScript(['fixture/a.js:3: made-up finding', 'fixture/b.js:9: introduced by this commit'], '// touched by the commit'));
    const red = nodeArg('scripts/red.js');
    const configPath = chainConfig(root, [red], undefined, { violationFormat: 'path-line' });

    const result = await runMain({ root, configPath, base: 'HEAD', cache: '0' });
    assert.equal(result.exitCode, 1, `an introduced finding is a FAIL: ${result.text}`);
    assert.match(result.text, /\[lint-parallel\] FAIL .*scripts\/red\.js \(\d+ms\)/);
    assert.doesNotMatch(result.text, /PRE-EXISTING/);
    assert.match(result.text, /^ {2}- fixture\/b\.js:9: introduced by this commit$/m);
    assert.doesNotMatch(result.text, /^ {2}- fixture\/a\.js:3/m, 'the base-red line is not reprinted as this run\'s own');
    assert.match(result.text, / {2}\(1 pre-existing line\(s\) on base [0-9a-f]{12} not shown\)/);
    assert.match(result.text, /\[lint-parallel\] differential vs [0-9a-f]{12}: 0 pre-existing, 1 introduced/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('without violationFormat the same column-0 red stays FAIL (today\'s behaviour)', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/red.js', pathLineScript(['fixture/a.js:3: made-up finding']));
    commitAll(root, 'base');
    writeFixture(root, 'scripts/red.js', pathLineScript(['fixture/a.js:3: made-up finding'], '// touched by the commit'));
    const red = nodeArg('scripts/red.js');
 // No `violationFormat`: the default reader sees no violation line at all, exactly as before.
    const configPath = chainConfig(root, [red]);

    const result = await runMain({ root, configPath, base: 'HEAD', cache: '0' });
    assert.equal(result.exitCode, 1, 'a column-0 red is invisible to violationLines, so the FAIL stays');
    assert.match(result.text, /\[lint-parallel\] FAIL .*scripts\/red\.js \(\d+ms\)/);
    assert.doesNotMatch(result.text, /PRE-EXISTING/);
    assert.match(result.errLines.join('\n'), /printed no violation line; FAIL stays/);
    assert.ok(result.text.includes('fixture/a.js:3: made-up finding'), 'the run\'s own transcript is still reported');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('path-line: a non-zero exit with no finding line stays FAIL', async () => {
  const root = makeRepo();
  try {
 // Non-zero exit, a prose line, no `<path>:<line>: ` finding -- the reader must find nothing.
    const script = [
      "'use strict';",
      "process.stdout.write('NOT-A-VIOLATION-ROW\\n');",
      'process.exitCode = 1;',
      '',
    ].join('\n');
    writeFixture(root, 'scripts/odd.js', script);
    commitAll(root, 'base');
    writeFixture(root, 'scripts/odd.js', `${script}// touched by the commit\n`);
    const odd = nodeArg('scripts/odd.js');
    const configPath = chainConfig(root, [odd], undefined, { violationFormat: 'path-line' });

    const result = await runMain({ root, configPath, base: 'HEAD', cache: '0' });
    assert.equal(result.exitCode, 1, 'an empty violation set is never a subset of the base\'s, whatever the reader');
    assert.match(result.text, /\[lint-parallel\] FAIL .*scripts\/odd\.js \(\d+ms\)/);
    assert.doesNotMatch(result.text, /PRE-EXISTING/);
    assert.match(result.errLines.join('\n'), /printed no violation line; FAIL stays/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the commit gate passes the base --------------------------------------------------------------

test('the gate passes --base "$PLAN_BASE_REV" to the ctm-lint and memda-lint commit-mode commands', () => {
  const lines = fs.readFileSync(GATE_SCRIPT, 'utf8').split('\n');
  assert.ok(
    lines.some((line) => line.includes('LINT_BASE_REV="$PLAN_BASE_REV"')),
    'the differential base is the resolved plan base',
  );
  assert.ok(
    lines.some((line) => line.includes('[ -n "$PLAN_BASE_REV" ]') && line.includes('MODE_COMMIT') && line.includes('MODE_FAST') && line.includes('MODE_CHANGED')),
    'only --commit and --fast --changed, and only with a resolved base',
  );
  for (const phase of ['ctm-lint', 'memda-lint']) {
    const row = lines.find((line) => line.includes(`"${phase}"`) && line.includes('G0_ARGS+=('));
    assert.ok(row, `the gate schedules ${phase}`);
    assert.ok(
      row.includes('run lint${LINT_BASE_REV:+ -- --base $LINT_BASE_REV}'),
      `${phase} must pass the base through npm: ${row}`,
    );
  }
});

// Helpers (kept local: tests/lint-parallel.test.js sits at its 1500-line file-size ceiling).
const { spawnSync: wpbSpawnSync } = require('node:child_process');
const WPB_BIN = binScript('lint-parallel.js', __dirname);
function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-wpb-'));
}
function writeConfig(tmpRoot, scripts) {
  const configPath = path.join(tmpRoot, 'lint-chain.json');
  fs.writeFileSync(configPath, JSON.stringify({ scripts: scripts.map((s) => s.argv) }));
  return configPath;
}
// The gate runs this file under tools/with-test-slots.js, which exports the GATE's own inherited broker
// identity (CONTEXT_ENV/DIR_ENV/PROTOCOL_ENV) and reservation descriptor (DESCRIPTOR_ENV) into this
// process. Leaking the descriptor into a spawned lint-parallel makes it borrow a nested logical
// sub-reservation from the gate's SHARED issuer pool instead of taking its own host grant; two such
// children (the gate bundles several lint test files) then contend on that pool's
// `.logical-mutation.sqlite`, and a transient SQLITE_BUSY turns a cleanly deferred release into
// lint-parallel's sticky "logical reservation cleanup is unverified" admission failure (exit 3) --
// never the run under test, which is a ROOT-path run. Same four vars
// tests/admission-exit-code.test.js's strippedTestEnv strips.
const GATE_BROKER_ENV = ['CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_DIR', 'CTM_TEST_BROKER_PROTOCOL_VERSION', DESCRIPTOR_ENV];
// Stripping those four still left the child on the HOST broker (`<os.tmpdir()>/ctm-memda-test-slots`),
// whose slots the verifier's own gate run holds, so each of this file's spawns could queue behind
// that run and the file EXIT-HANGed.
// Each spawned CLI therefore gets a private CTM_TEST_HOST_TMPDIR -- a broker of its own -- removed
// once the child has exited.
function run(configPath, cwd, env) {
  const hostTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-wpb-host-'));
  try {
    const childEnv = { ...process.env, ...env, CTM_TEST_HOST_TMPDIR: hostTmp };
    for (const name of GATE_BROKER_ENV) delete childEnv[name];
    return wpbSpawnSync(process.execPath, [WPB_BIN, '--config', configPath], { encoding: 'utf8', cwd, env: childEnv });
  } finally {
    fs.rmSync(hostTmp, { recursive: true, force: true });
  }
}

// The gate names this run's phase in CTM_GATE_PHASE (set in tools/test-gate.sh's
// ctm-lint/memda-lint phase command), and a failing lint whose cmd matches a
// `{file:"phase:<phase>", test:<cmd>}` entry -- the whole-phase `(phase)` sentinel, or the exact
// command -- in the ROOT ledger is reported QUARANTINED, its row is still printed, and the chain
// exits 0. The ledger path is the CTM_GATE_QUARANTINE_PATH test seam (tools/ is outside the flag-read
// configs' roots); a release run refuses it, and an entry past `expires` never excuses.
test('a phase-quarantined lint is QUARANTINED and the chain passes; release and expiry refuse', () => {
  const tmpRoot = makeTempProject();
  try {
    const failing = { argv: ['node', '-e', 'process.stdout.write("QUAR-BODY"); process.exitCode = 1;'] };
    const passing = { argv: ['node', '-e', 'process.exitCode = 0;'] };
    const configPath = writeConfig(tmpRoot, [failing, passing]);
    const cmd = failing.argv.join(' ');
    const entry = (over = {}) => ({
      file: 'phase:ctm-lint',
      test: cmd,
      evidence: 'verify tip deadbeef, gate log ctm-lint',
      owner: 'land-verifier',
      created: '2026-11-20',
      expires: '2099-01-01',
      ...over,
    });
    const ledgerFor = (entries, name) => {
      const file = path.join(tmpRoot, name);
      fs.writeFileSync(file, JSON.stringify({ entries }));
      return file;
    };
    const withPhase = (file, extraEnv = {}) => ({ ...process.env, CTM_GATE_PHASE: 'ctm-lint', CTM_GATE_QUARANTINE_PATH: file, ...extraEnv });

 // (exact command match): the red row becomes QUARANTINED and nothing fails.
    const exact = ledgerFor([entry()], 'exact.json');
    const q = run(configPath, tmpRoot, withPhase(exact));
    assert.equal(q.status, 0, q.stdout + q.stderr);
    assert.ok(q.stdout.includes(`[lint-parallel] QUARANTINED ${cmd}`), q.stdout);
    assert.ok(!q.stdout.includes(`[lint-parallel] FAIL ${cmd}`), q.stdout);
    assert.ok(q.stdout.includes('  [quarantine] phase:ctm-lint :: ' + cmd), q.stdout);
    assert.match(q.stdout, /\[lint-parallel\] 2 scripts, 0 failed,/);
    assert.ok(q.stdout.includes('1 quarantined by phase ctm-lint'), q.stdout);

 // (whole-phase `(phase)` sentinel): the same red, excused by the phase entry alone.
    const sentinel = ledgerFor([entry({ test: '(phase)' })], 'sentinel.json');
    const s = run(configPath, tmpRoot, withPhase(sentinel));
    assert.equal(s.status, 0, s.stdout + s.stderr);
    assert.ok(s.stdout.includes(`[lint-parallel] QUARANTINED ${cmd}`), s.stdout);

 // No phase named (a bare `npm run lint`): today's FAIL, byte for byte, even with the entry present.
    const bare = run(configPath, tmpRoot, { ...process.env, CTM_GATE_QUARANTINE_PATH: exact });
    assert.equal(bare.status, 1, bare.stdout + bare.stderr);
    assert.ok(bare.stdout.includes(`[lint-parallel] FAIL ${cmd}`), bare.stdout);
    assert.ok(!bare.stdout.includes('QUARANTINED'), bare.stdout);

 // Release mode refuses phase quarantine -- the entry is present, the red still fails.
    const release = run(configPath, tmpRoot, withPhase(exact, { CTM_TEST_RELEASE_MODE: '1' }));
    assert.equal(release.status, 1, release.stdout + release.stderr);
    assert.ok(release.stdout.includes(`[lint-parallel] FAIL ${cmd}`), release.stdout);
    assert.ok(!release.stdout.includes('QUARANTINED'), release.stdout);

 // An entry past `expires` does not excuse -- the FAIL stays, and the lapse is printed.
    const expired = ledgerFor([entry({ expires: '2020-01-01' })], 'expired.json');
    const e = run(configPath, tmpRoot, withPhase(expired));
    assert.equal(e.status, 1, e.stdout + e.stderr);
    assert.ok(e.stdout.includes(`[lint-parallel] FAIL ${cmd}`), e.stdout);
    assert.ok(e.stdout.includes(`[quarantine] EXPIRED phase:ctm-lint :: ${cmd}`), e.stdout);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
