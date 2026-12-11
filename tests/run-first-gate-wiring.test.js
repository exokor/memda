'use strict';
// @test-inputs: ../tools/test-gate.sh ../tools/run-first-list.js
// The GATE half of the run-first contract. tools/test-gate.sh computes one run-first list per run (from the base it
// already uses for --changed / impact selection) and then
// * hands it to every phase that invokes a project runner (packages/ctm/bin/run-test-suite.js,
// packages/agent/tests/run-hermetic.js) through the shared `run_first_runner_arg` helper, and
// * reorders the explicit file list of the bare `node --test` lanes through
// `run_first_order_files` -> tools/run-first-list.js --order-argv.
//
// Three kinds of evidence, none of which runs the full gate:
// (a) --order-argv is a permutation and puts the listed files first (module + CLI);
// (b) a SOURCE check that the gate wires both runners through the helper, orders the three
// explicit-file bare lanes, and computes the list before the first phase is built;
// (c) the real run-first block, sliced out of tools/test-gate.sh and sourced in a bare shell
// (the pattern tests/test-gate-render-edited.test.js uses): with no base it prints
// `run-first: off` and returns 0; with a fixture base it prints the file count and writes
// the list; a bad base is `off` with the reason, never a failed run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const runFirstList = require('../tools/run-first-list.js');
const { binScript, binDirName } = require('../packages/shared/repo-root.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');

const REPO_ROOT = path.join(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// Read off the layout, never spelled: the OSS export renames this tree's bin directory.
const GATE_SH = path.join(REPO_ROOT, binDirName(__dirname), 'test-gate.sh');

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// (a) --order-argv: a permutation, listed files first.
// ---------------------------------------------------------------------------

const FILES = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js'];

test('orderArgv: listed files come first in LIST order, the rest keep their own order', () => {
  assert.deepEqual(runFirstList.orderArgv(FILES, ['tests/c.test.js', 'tests/a.test.js']),
    ['tests/c.test.js', 'tests/a.test.js', 'tests/b.test.js', 'tests/d.test.js']);
  assert.deepEqual(runFirstList.orderArgv(FILES, ['tests/c.test.js']),
    ['tests/c.test.js', 'tests/a.test.js', 'tests/b.test.js', 'tests/d.test.js']);
 // Listed names absent from the input are ignored, never invented.
  assert.deepEqual(runFirstList.orderArgv(FILES, ['tests/nope.test.js']), FILES);
 // No list at all: the input order stands.
  assert.deepEqual(runFirstList.orderArgv(FILES, []), FILES);
});

test('orderArgv: a permutation for random inputs (fixed seed), same count, same members', () => {
  let seed = 20261130;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const shuffle = (values) => [...values].sort(() => rnd() - 0.5);
  for (let round = 0; round < 200; round += 1) {
    const all = Array.from({ length: 1 + Math.floor(rnd() * 9) }, (_, n) => `tests/f${n}.test.js`);
    const input = shuffle(all);
    const firstList = shuffle(all).filter(() => rnd() < 0.5);
    const output = runFirstList.orderArgv(input, firstList);
    assert.equal(output.length, input.length, `round ${round}: same count`);
    assert.deepEqual([...output].sort(), [...input].sort(), `round ${round}: a permutation`);
    const firstPart = firstList.filter((file) => input.includes(file));
    assert.deepEqual(output.slice(0, firstPart.length), firstPart, `round ${round}: listed files lead`);
    assert.deepEqual(output.slice(firstPart.length), input.filter((file) => !firstPart.includes(file)),
      `round ${round}: the rest keeps its own order`);
  }
});

test('readFirstList: blank lines and comments ignored, de-duplicated, missing file is an error', (t) => {
  const dir = tmpDir(t, 'run-first-read-');
  const file = path.join(dir, 'list.txt');
  fs.writeFileSync(file, '# comment\n\ntests/b.test.js\ntests/a.test.js\ntests/b.test.js\n');
  assert.deepEqual(runFirstList.readFirstList(file), ['tests/b.test.js', 'tests/a.test.js']);
  assert.throws(() => runFirstList.readFirstList(path.join(dir, 'absent.txt')), /--run-first-file: cannot read/);
});

test('--order-argv CLI: prints the reordered list one per line; failure paths exit non-zero', (t) => {
  const dir = tmpDir(t, 'run-first-cli-');
  const list = path.join(dir, 'run-first.txt');
  fs.writeFileSync(list, 'tests/c.test.js\ntests/a.test.js\n');
  const ok = spawnSync(process.execPath,
    [binScript('run-first-list.js', __dirname), '--order-argv', '--run-first-file', list, '--', ...FILES],
    { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.stdout.split('\n').filter(Boolean),
    ['tests/c.test.js', 'tests/a.test.js', 'tests/b.test.js', 'tests/d.test.js']);

 // The failure path of the call the gate makes: an unreadable list, and a missing flag.
  const missing = spawnSync(process.execPath,
    [binScript('run-first-list.js', __dirname), '--order-argv', '--run-first-file', path.join(dir, 'absent.txt'), '--', ...FILES],
    { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--run-first-file: cannot read/);

  const noFlag = spawnSync(process.execPath,
    [binScript('run-first-list.js', __dirname), '--order-argv', '--', ...FILES], { encoding: 'utf8' });
  assert.equal(noFlag.status, 1);
  assert.match(noFlag.stderr, /--order-argv --run-first-file/);
});

// ---------------------------------------------------------------------------
// (b) Source wiring.
// ---------------------------------------------------------------------------

function gateSource() {
  return fs.readFileSync(GATE_SH, 'utf8');
}

function commandLine(source, phase) {
  const line = source.split('\n').find((row) => row.includes(`build_node_phase_command ${phase} `));
  assert.ok(line, `tools/test-gate.sh must build a command for ${phase}`);
  return line;
}

test('test-gate.sh threads --run-first-file to both project runners through the helper', () => {
  const gate = gateSource();
  assert.match(gate, /run_first_runner_arg\(\) \{[\s\S]*?--run-first-file/,
    'the shared helper is what names --run-first-file');
 // Every phase that invokes a project runner carries the helper call -- by helper, not by hand.
  for (const phase of ['ctm-full', 'memda-full', 'ctm-unit', 'memda-unit', 'ctm-changed']) {
    assert.ok(commandLine(gate, phase).includes('$(run_first_runner_arg)'),
      `${phase} must pass --run-first-file through the helper`);
  }
 // run-test-suite.js and run-hermetic.js are the two runners the helper serves; the gate names
 // both, and names them through the helper.
  const gateRunnerLines = gate.split('\n').filter((row) => /build_node_phase_command \S+ .*(run-test-suite\.js|run-hermetic\.js)/.test(row));
  assert.ok(gateRunnerLines.length >= 3, 'the gate invokes a project runner in several phases');
  for (const row of gateRunnerLines) {
    assert.ok(row.includes('$(run_first_runner_arg)'), `every project-runner phase must pass the list: ${row.trim().slice(0, 80)}`);
  }
 // memda's --changed lane runs run-changed.js, which rejects an unknown option outright
 // (`Error: Unknown run-changed option: --run-first-file`), so it must NOT be handed the flag.
  const memdaChanged = commandLine(gate, 'memda-changed');
  assert.ok(memdaChanged.includes('run-changed.js'), 'sanity: the memda-changed lane really is run-changed.js');
  assert.equal(memdaChanged.includes('run_first_runner_arg'), false,
    'run-changed.js does not accept --run-first-file; the lane must not receive it');
});

test('test-gate.sh reorders the explicit-file bare lanes through run_first_order_files', () => {
  const gate = gateSource();
  assert.match(gate, /run_first_order_files\(\) \{[\s\S]*?--order-argv/, 'the helper calls run-first-list.js --order-argv');
  for (const phase of ['release-contracts', 'test-substrate']) {
    assert.ok(commandLine(gate, phase).includes('$(run_first_order_files'),
      `${phase} hands an explicit file list to node --test and must be ordered by the list`);
  }
 // root-full builds its command in a variable first, so its file list is ordered in that
 // assignment, not on the build_node_phase_command line.
  assert.ok(gate.includes('$(run_first_order_files "${ROOT_FULL_FILES[@]}")'),
    'root-full must order its discovered file list');
  assert.match(gate, /ROOT_FULL_COMMAND="\$\(printf[\s\S]{0,200}run_first_order_files/, 'sanity: ordering stays inside the root-full command');
 // The two remaining bare lanes pass shell GLOBS (project-relative, `tests/*.test.js`), which can
 // never equal a repo-relative run-first entry, and tests/release-manifest-lint.test.js pins their
 // literal text. They are left as written -- a functional no-op, not a dropped phase.
  for (const phase of ['create-memda-unit', 'shared']) {
    assert.equal(commandLine(gate, phase).includes('run_first_order_files'), false,
      `${phase} passes globs, not an explicit file list`);
  }
});

test('test-gate.sh computes the run-first list before the first phase command is built', () => {
  const gate = gateSource();
  const listAt = gate.indexOf('compute the run-first list ONCE');
  const firstBuilt = gate.indexOf('build_node_phase_command ');
  assert.ok(listAt > 0, 'the run-first block is present');
  assert.ok(firstBuilt > 0, 'phases are built');
  assert.ok(listAt < firstBuilt, 'the list must exist before the first test phase starts');
 // The block runs after the read-only --print-phases exit, so that seam is byte-identical.
  assert.ok(gate.indexOf('print-phases:${PRINT_PHASES_LIST}') < listAt);
 // One base, one computation: the G3 block no longer re-derives CHANGED_BASE.
  assert.equal(gate.split('CHANGED_BASE="${PLAN_BASE_REV:-HEAD~1}"; elif').length - 1, 1,
    'CHANGED_BASE is derived in exactly one place');
 // --commit's CHANGED_BASE is HEAD, and HEAD...HEAD is an empty diff, so run-first must derive
 // its OWN base: the merge's first parent, and only after it resolves to a commit.
  assert.match(gate, /RUN_FIRST_BASE="\$\{PLAN_BASE_REV:-HEAD~1\}"/,
    'commit mode must order by HEAD~1 (the previous main), not the empty HEAD..HEAD range');
  assert.match(gate, /rev-parse --verify --quiet "\$\{RUN_FIRST_BASE\}\^\{commit\}"/,
    'the commit-mode base is validated before it is handed to the list builder');
});

// ---------------------------------------------------------------------------
// (c) The real run-first block, sliced out and sourced. No gate run, no GATE_TMP under /tmp.
// ---------------------------------------------------------------------------

// The gate's own run-first block: from its opening comment to the `fi` that closes it. Sliced by
// anchor (never by line number), so an unrelated edit above it cannot silently pick the wrong
// region -- a moved block fails the anchors loudly.
function extractRunFirstBlock(source) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line.includes('compute the run-first list ONCE'));
  assert.ok(start > 0, 'run-first block start anchor not found');
  let end = -1;
  for (let i = start; i < lines.length; i += 1) {
    if (lines[i].includes('run-first: 0 file(s) from')) { end = i + 1; break; }
  }
  assert.ok(end > start, 'run-first block end anchor not found');
  assert.equal(lines[end], 'fi', `the block must close with a bare fi (got ${JSON.stringify(lines[end])})`);
  return lines.slice(start, end + 1).join('\n');
}

// The gate's shell helpers this test exercises (shell_quote_words + the two run-first helpers).
function extractHelpers(source) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line === 'shell_quote_words() {');
  assert.ok(start > 0, 'shell_quote_words not found');
  const orderStart = lines.findIndex((line) => line === 'run_first_order_files() {');
  assert.ok(orderStart > start, 'run_first_order_files not found');
  let end = -1;
  for (let i = orderStart + 1; i < lines.length; i += 1) {
    if (lines[i] === '}') { end = i; break; }
  }
  assert.ok(end > orderStart, 'run_first_order_files has no closing brace');
  return lines.slice(start, end + 1).join('\n');
}

// A minimal real git fixture: one changed source file whose test the impact graph selects.
// `commits: 1` stops at the base commit -- a repository with no HEAD~1 (root-commit case).
function fixtureRepo(t, { commits = 2 } = {}) {
  const dir = fs.realpathSync(tmpDir(t, 'run-first-gate-'));
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'run-first-gate@example.invalid']);
  git(['config', 'user.name', 'run-first-gate fixture']);
  git(['config', 'commit.gpgsign', 'false']);
  const write = (rel, body) => {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  };
  write(`${CTM_DIR}/lib/thing.js`, "'use strict';\nmodule.exports = { value: 1 };\n");
  write(`${CTM_DIR}/tests/thing.test.js`, "'use strict';\nrequire('../lib/thing.js');\n");
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']).trim();
  if (commits < 2) return { dir, base };
  write(`${CTM_DIR}/lib/thing.js`, "'use strict';\nmodule.exports = { value: 2 };\n");
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'head']);
  return { dir, base };
}

function runBlock(t, { repoRoot, gateTmp, env }) {
  const block = extractRunFirstBlock(gateSource());
  const script = [
    'set -uo pipefail',
    `ROOT=${shQuote(repoRoot)}`,
    `SCRIPT_ROOT=${shQuote(REPO_ROOT)}`,
    `GATE_TMP=${shQuote(gateTmp)}`,
    `MODE_FULL=${env.MODE_FULL} MODE_CHANGED=${env.MODE_CHANGED} MODE_COMMIT=${env.MODE_COMMIT} MODE_STAGED_SNAPSHOT=${env.MODE_STAGED_SNAPSHOT}`,
    `FULL_RANGE_BASE=${shQuote(env.FULL_RANGE_BASE || '')}`,
    `PLAN_BASE_REV=${shQuote(env.PLAN_BASE_REV || '')}`,
    block,
    'echo "RUN_FIRST_FILE=${RUN_FIRST_FILE}"',
  ].join('\n');
 // Pin the flake store at a fresh cache dir: the block reads flakeStorePath() -> the machine's
 // own 14-day ledger, which would otherwise flood the list with unrelated files.
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf8', cwd: repoRoot,
    env: { ...process.env, XDG_CACHE_HOME: tmpDir(t, 'run-first-cache-') },
  });
  result.out = `${result.stdout}${result.stderr}`;
  return result;
}

test('run-first block: no base prints "run-first: off" and returns 0', (t) => {
  const { dir } = fixtureRepo(t);
  const result = runBlock(t, {
    repoRoot: dir, gateTmp: tmpDir(t, 'run-first-tmp-'),
    env: { MODE_FULL: 0, MODE_CHANGED: 0, MODE_COMMIT: 0, MODE_STAGED_SNAPSHOT: 0 },
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, /^\[test-gate\] run-first: off \(no base rev for this mode\)$/m, result.out);
  assert.match(result.stdout, /^RUN_FIRST_FILE=$/m, 'no list is handed on');
});

test('run-first block: a known base writes the list and prints the count', (t) => {
  const { dir, base } = fixtureRepo(t);
  const gateTmp = tmpDir(t, 'run-first-tmp-');
  const result = runBlock(t, {
    repoRoot: dir, gateTmp,
    env: { MODE_FULL: 0, MODE_CHANGED: 1, MODE_COMMIT: 0, MODE_STAGED_SNAPSHOT: 1, PLAN_BASE_REV: base },
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, new RegExp(`^\\[test-gate\\] run-first: 1 file\\(s\\) from ${base}\\.\\.HEAD$`, 'm'), result.out);
  const list = fs.readFileSync(path.join(gateTmp, 'run-first.txt'), 'utf8');
  assert.equal(list, `${CTM_DIR}/tests/thing.test.js\n`);
  assert.match(result.stdout, new RegExp(`^RUN_FIRST_FILE=${gateTmp}/run-first\\.txt$`, 'm'));
});

test('run-first block: a base the builder cannot read is off with a reason, never a failed run', (t) => {
  const { dir } = fixtureRepo(t);
  const result = runBlock(t, {
    repoRoot: dir, gateTmp: tmpDir(t, 'run-first-tmp-'),
    env: { MODE_FULL: 0, MODE_CHANGED: 1, MODE_COMMIT: 0, MODE_STAGED_SNAPSHOT: 1, PLAN_BASE_REV: 'no-such-rev' },
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, /^\[test-gate\] run-first: off \(list builder failed for base no-such-rev\)$/m, result.out);
  assert.match(result.stdout, /^RUN_FIRST_FILE=$/m);
});

test('run-first block: --commit orders by HEAD~1 (the merge parent), not the empty HEAD..HEAD range', (t) => {
  const { dir } = fixtureRepo(t);
  const gateTmp = tmpDir(t, 'run-first-tmp-');
 // Empty PLAN_BASE_REV: the post-merge verifier's `--commit` with no --plan-base. HEAD~1 is the
 // only base with a real diff; under HEAD the builder would see an empty change set.
  const result = runBlock(t, {
    repoRoot: dir, gateTmp,
    env: { MODE_FULL: 0, MODE_CHANGED: 1, MODE_COMMIT: 1, MODE_STAGED_SNAPSHOT: 0, PLAN_BASE_REV: '' },
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, /^\[test-gate\] run-first: 1 file\(s\) from HEAD~1\.\.HEAD$/m, result.out);
  const list = fs.readFileSync(path.join(gateTmp, 'run-first.txt'), 'utf8');
  assert.equal(list, `${CTM_DIR}/tests/thing.test.js\n`);
  assert.match(result.stdout, /^RUN_FIRST_FILE=/m);
});

test('run-first block: --commit with --plan-base orders from the resolved sha', (t) => {
  const { dir, base } = fixtureRepo(t);
  const result = runBlock(t, {
    repoRoot: dir, gateTmp: tmpDir(t, 'run-first-tmp-'),
    env: { MODE_FULL: 0, MODE_CHANGED: 1, MODE_COMMIT: 1, MODE_STAGED_SNAPSHOT: 0, PLAN_BASE_REV: base },
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, new RegExp(`^\\[test-gate\\] run-first: 1 file\\(s\\) from ${base}\\.\\.HEAD$`, 'm'), result.out);
});

test('run-first block: --full orders from the resolved range base (FULL_RANGE_BASE)', (t) => {
  const { dir, base } = fixtureRepo(t);
  const result = runBlock(t, {
    repoRoot: dir, gateTmp: tmpDir(t, 'run-first-tmp-'),
    env: { MODE_FULL: 1, MODE_CHANGED: 0, MODE_COMMIT: 0, MODE_STAGED_SNAPSHOT: 0, FULL_RANGE_BASE: base },
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, new RegExp(`^\\[test-gate\\] run-first: 1 file\\(s\\) from ${base}\\.\\.HEAD$`, 'm'), result.out);
  assert.match(result.stdout, /^RUN_FIRST_FILE=/m);
 // --full with no resolved range base has nothing to order by: off, not a failed run.
  const noRange = runBlock(t, {
    repoRoot: dir, gateTmp: tmpDir(t, 'run-first-tmp-'),
    env: { MODE_FULL: 1, MODE_CHANGED: 0, MODE_COMMIT: 0, MODE_STAGED_SNAPSHOT: 0, FULL_RANGE_BASE: '' },
  });
  assert.equal(noRange.status, 0, noRange.out);
  assert.match(noRange.stdout, /^\[test-gate\] run-first: off \(no base rev for this mode\)$/m, noRange.out);
});

test('run-first block: --commit on a root commit (no HEAD~1) is off with a reason', (t) => {
  const { dir } = fixtureRepo(t, { commits: 1 });
  const result = runBlock(t, {
    repoRoot: dir, gateTmp: tmpDir(t, 'run-first-tmp-'),
    env: { MODE_FULL: 0, MODE_CHANGED: 1, MODE_COMMIT: 1, MODE_STAGED_SNAPSHOT: 0, PLAN_BASE_REV: '' },
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, /^\[test-gate\] run-first: off \(HEAD~1 does not resolve to a commit\)$/m, result.out);
  assert.match(result.stdout, /^RUN_FIRST_FILE=$/m, 'a base that does not resolve hands on no list');
});

// The flake half: only rows a rerun-pass wrote for a TEST (kind 'flaky', and accepted by the
// ledger's own countsAsFlake) may order a run. Attribution rows (infra/starved/bundle-timeout/
// exit-hang) name the host or harness, so they are skipped even though they carry a `file`.
test('recentFlakeTests: only kind==="flaky" rows count; attribution rows are skipped', (t) => {
  const dir = tmpDir(t, 'run-first-flake-');
  const store = path.join(dir, 'flake-events.jsonl');
  const ts = new Date().toISOString();
  const row = (extra) => JSON.stringify({ ts, project: 'ctm', run_id: 'r', concurrency: 1, ...extra });
  fs.writeFileSync(store, `${[
    row({ file: 'tests/kept.test.js', test: 'a', attempt: 2, kind: 'flaky' }),
    row({ file: 'tests/infra.test.js', test: 'b', kind: 'infra', cause: 'infra' }),
    row({ file: 'tests/starved.test.js', test: 'c', kind: 'starved' }),
    row({ file: 'tests/bundle.test.js', test: 'd', kind: 'bundle-timeout' }),
    row({ file: 'tests/hang.test.js', test: 'e', kind: 'exit-hang' }),
    row({ file: 'tests/notest.js', test: 'f', kind: 'flaky' }),
    row({ file: 'tests/other-project.test.js', test: 'g', kind: 'flaky', project: 'not-a-project' }),
    row({ file: 'tests/badcause.test.js', test: 'h', kind: 'flaky', cause: 'infra' }),
  ].join('\n')}\n`);
  assert.deepEqual(runFirstList.recentFlakeTests(REPO_ROOT, { storePath: store }),
    [`${CTM_DIR}/tests/kept.test.js`]);
 // An empty/absent store is an empty list, never an error.
  assert.deepEqual(runFirstList.recentFlakeTests(REPO_ROOT, { storePath: path.join(dir, 'absent.jsonl') }), []);
});

test('run_first_runner_arg / run_first_order_files: no list is a no-op, a list is a permutation', (t) => {
  const helpers = extractHelpers(gateSource());
  const dir = tmpDir(t, 'run-first-helpers-');
  const list = path.join(dir, 'run-first.txt');
  fs.writeFileSync(list, 'tests/c.test.js\ntests/a.test.js\n');

  const offline = spawnSync('bash', ['-c', [
    'set -uo pipefail',
    `SCRIPT_ROOT=${shQuote(REPO_ROOT)}`,
    'RUN_FIRST_FILE=',
    helpers,
    'run_first_runner_arg',
    'echo "][$(run_first_order_files tests/b.test.js tests/a.test.js)"',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(offline.stdout, '][ tests/b.test.js tests/a.test.js\n', 'no list: the phase keeps its own order');

  const online = spawnSync('bash', ['-c', [
    'set -uo pipefail',
    `SCRIPT_ROOT=${shQuote(REPO_ROOT)}`,
    `RUN_FIRST_FILE=${shQuote(list)}`,
    helpers,
    'run_first_runner_arg',
    'echo "][$(run_first_order_files tests/b.test.js tests/a.test.js tests/c.test.js)"',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(online.status, 0, online.stderr);
  assert.equal(online.stdout, ` --run-first-file ${list}][ tests/c.test.js tests/a.test.js tests/b.test.js\n`,
    'the listed files lead, the rest keep their order, and the runner arg names the list');

 // The failure path of the ordering call: an unreadable list falls back to the caller's order.
  const broken = spawnSync('bash', ['-c', [
    'set -uo pipefail',
    `SCRIPT_ROOT=${shQuote(REPO_ROOT)}`,
    `RUN_FIRST_FILE=${shQuote(path.join(dir, 'absent.txt'))}`,
    helpers,
    'echo "][$(run_first_order_files tests/b.test.js tests/a.test.js)"',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(broken.status, 0, broken.stderr);
  assert.equal(broken.stdout, '][ tests/b.test.js tests/a.test.js\n', 'a failed reorder falls back, never drops');
});
