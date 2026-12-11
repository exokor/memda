'use strict';

// BASE-RED TOLERANCE in the commit gate.
//
// Two halves, both hermetic and both fast:
//   * tools/gate-base-red.js is driven directly against a FAKE landing root (a metrics row + a fence
//     observation) and a FAKE gate log, in a throwaway git repo — no real gate, no real lint.
//   * the call site (`apply_base_red_tolerance` / `gate_base_red_eligible` in
//     tools/lib-test-gate-summary.sh) is driven through the same `bash -c` + `source` harness the
//     summary tests use, with a STUB tool, so the wiring (commit modes only, off switch, exit code)
//     is proven without a gate run.
//
// Nothing here touches ports 3456/3457, the real landing store, or the live repository.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

// The layout names this file speaks — its fixture models the repository and its log bodies spell the
// tree — come from the two layout authorities, never from a literal: the oss export moves
// `bin/` to `tools/`, so a spelled-out path here goes
// red in the destination (tools/layout-literal-lint.js, tools/repo-root-join-lint.js).
const { binDirName, binScript } = require('@memda/shared/repo-root.js');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout.js');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
// The tool under test, by a LITERAL specifier: `require(TOOL)` is a computed specifier the planner
// cannot follow (tools/dynamic-require-lint.js), and the assertion below pins that the two agree.
const TOOL_MODULE = require('../../../tools/gate-base-red.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// A memda-unit row is placed under the Memda project's own directory (train-log-parser keys a failed
// row by the launcher its phase names), so its identity names that directory, not CTM's.
const MEMDA_DIR = projectDirs(REPO_ROOT)[NAME_TO_PROJECT.get('memda')];
const BIN_DIR = binDirName(__dirname);
const TOOL = binScript('gate-base-red.js', __dirname);
const LIB = binScript('lib-test-gate-summary.sh', __dirname);
const GATE = binScript('test-gate.sh', __dirname);
const HOOK = binScript('pre-commit-hook.sh', __dirname);
const TOOL_NAME = `${BIN_DIR}/gate-base-red.js`;
const LINT_SCRIPT = `${BIN_DIR}/lint-check.js`;

// Identity keys and the transcript lines that carry them are DATA derived from CTM_DIR, so an
// assertion builds its pattern rather than spelling one.
const RX = (text) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
const toleratedLine = (kind, phase, key) => `[test-gate] TOLERATED base-red ${kind}\\0${phase}\\0${key}`;
const refusalLine = (kind, phase, key) => `not tolerated: ${kind}\\0${phase}\\0${key}`;

// The lint finding both halves speak: the throwaway base tree prints BIG_LINT_FINDING, so a re-run of
// the same lint there is a subset of the train's rows.
const BIG_LINT_FINDING = `  - ${CTM_DIR}/lib/big.js: 1600 lines exceeds its freeze 1500`;
const NEW_LINT_FINDING = `  - ${CTM_DIR}/lib/new.js: 9 lines exceeds its freeze 8`;

const NUL = String.fromCharCode(0);

// `TMPDIR` may name a directory the harness never created (a sandbox), and `mkdtempSync` needs its
// parent to exist — so make one rather than failing the whole file on a missing scratch dir.
function scratchParent() {
  for (const candidate of [os.tmpdir(), '/tmp']) {
    try {
      fs.mkdirSync(candidate, { recursive: true });
      return fs.realpathSync(candidate);
    } catch (error) {
      /* expected: try the next candidate; a host with neither is a hard failure below */
    }
  }
  throw new Error('no writable scratch directory');
}

function git(cwd, args) {
  // `sanitizedGitEnv()` (tools/git-test-env.js) drops the caller's GIT_* context and switches git's
  // auto-maintenance off, so no repo here writes into another one's object store.
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

// The root lint script the gate's own oss-isolation probe is spelled with (tools/test-gate.sh:2733:
// `node '$SCRIPT_ROOT/bin/<isolation-ratchet>.js' routes --check --ratchet '$ROOT/lint/...' --repo '$ROOT'`).
// It prints BIG_LINT_FINDING ONLY when its `--repo` argument is the tree the script itself lives in —
// i.e. only when the re-run rewrote the command's absolute paths onto the BASE worktree. A run that
// ran the LIVE tree, or skipped the rewrite, prints nothing and is not tolerated: that asymmetry is
// what makes the test evidence rather than a coincidence.
const OSS_SYNC_SOURCE = [
  "const path = require('node:path');",
  'const argv = process.argv.slice(2);',
  "const repo = argv[argv.indexOf('--repo') + 1];",
  "const here = path.resolve(__dirname, '..');",
  `if (repo === here) process.stdout.write(${JSON.stringify(`${BIG_LINT_FINDING}\n`)});`,
  '',
].join('\n');

// A throwaway repository carrying `<ctm>/<bin>/lint-check.js` — the lint-chain shape the re-run guard
// insists on (`node bin/<script>`, resolved from the project directory the identity names) — whose
// OUTPUT is the lint finding the base-tree rerun compares against, plus `<bin>/<isolation-ratchet>.js` for the
// absolute-path shape. `files` adds more (already committed) fixtures. Returns the base commit and the
// repo root.
function makeFixtureRepo(t, files = {}) {
  const root = fs.mkdtempSync(path.join(scratchParent(), 'gate-base-red-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture\n');
  for (const [rel, text] of Object.entries({ [`${BIN_DIR}/export.js`]: OSS_SYNC_SOURCE, ...files })) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const lintCheck = path.join(root, CTM_DIR, BIN_DIR, 'lint-check.js');
  fs.mkdirSync(path.dirname(lintCheck), { recursive: true });
  fs.writeFileSync(lintCheck, [
    'process.stdout.write("[file-size-lint] failed\\n");',
    `process.stdout.write(${JSON.stringify(`${BIG_LINT_FINDING}\n`)});`,
    '',
  ].join('\n'));
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'gate-base-red@example.test']);
  git(root, ['config', 'user.name', 'Gate Base Red Fixture']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'fixture base']);
  return { root, base: git(root, ['rev-parse', 'HEAD']) };
}

// The FAKE landing store: one `verify FAIL` metrics row at (or before) the plan base, plus the fence
// observation `baseRedFor` reads as its second source.
function writeLandingStore(dir, { base, tip, identities, fence }) {
  fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
  const row = { event: 'verify', verdict: 'FAIL', tip: tip || base, base: base, identities };
  fs.writeFileSync(path.join(dir, 'metrics', 'metrics.jsonl'), `${JSON.stringify(row)}\n`);
  if (fence) {
    fs.writeFileSync(path.join(dir, 'fence-state.json'), `${JSON.stringify({ tip: fence.tip, identities: fence.identities })}\n`);
  }
}

const TEST_IDENTITY = (file, phase = 'ctm-unit') => `test${NUL}${phase}${NUL}${file}`;

function gateLog(phases) {
  const lines = [];
  for (const [name, rc, body] of phases) {
    lines.push(`[test-gate] >>> ${name}`);
    if (body) lines.push(body);
    if (rc === 0) lines.push(`[test-gate] PASS  ${name}`);
    else if (rc === 3) lines.push(`[test-gate] INCONCLUSIVE  ${name} (no test failed, 1s wall, x)`);
    else lines.push(`[test-gate] FAIL  ${name} (exit ${rc}, 1s wall, cpu-s 1)`);
  }
  return `${lines.join('\n')}\n`;
}

function writeLog(t, contents) {
  const file = path.join(fs.mkdtempSync(path.join(scratchParent(), 'gate-base-red-log-')), 'gate.log');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, contents);
  return file;
}

function runTool(t, { log, planBase, repo, landingRoot, env = [] }) {
  const args = [TOOL, '--log', log, '--plan-base', planBase, '--repo', repo];
  if (landingRoot) args.push('--landing-root', landingRoot);
  const res = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, ...Object.fromEntries(env) } });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(scratchParent(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// A base-red identity is tolerated — PASS, one TOLERATED line, and the identity is listed
// (the `--json` shape is what tools/pre-commit-hook.sh's proof annotation reads back).
// ---------------------------------------------------------------------------
test('a verifier base-red identity is tolerated and printed', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  const identity = TEST_IDENTITY(`${CTM_DIR}/tests/a.test.js`);
  writeLandingStore(land, { base, identities: [identity] });
  const log = writeLog(t, gateLog([['ctm-unit', 1, '[test-suite] FAILED (1 file(s)):\n  - tests/a.test.js: terminal attempt failed']]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`^${RX(toleratedLine('test', 'ctm-unit', `${CTM_DIR}/tests/a.test.js`))} \\(evidence: verify-row [0-9a-f]{12}\\)$`, 'm'), res.stdout);
  const parsed = JSON.parse(spawnSync(process.execPath, [TOOL, '--log', log, '--plan-base', base, '--repo', root, '--landing-root', land, '--json'], { encoding: 'utf8' }).stdout);
  assert.equal(parsed.verdict, 'PASS');
  assert.deepEqual(parsed.tolerated.map((entry) => entry.identityKey), [identity]);
  assert.deepEqual(parsed.tolerated.map((entry) => entry.evidence), [`verify-row ${base.slice(0, 12)}`]);
});

// ---------------------------------------------------------------------------
// Second source: the fence observation tolerates on its own, with no metrics row at all.
// ---------------------------------------------------------------------------
test('a fence-observation identity is tolerated', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  const identity = TEST_IDENTITY(`${CTM_DIR}/tests/b.test.js`);
  fs.mkdirSync(path.join(land, 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(land, 'fence-state.json'), `${JSON.stringify({ tip: base, identities: [identity] })}\n`);
  const log = writeLog(t, gateLog([['ctm-unit', 1, '[test-suite] FAILED (1 file(s)):\n  - tests/b.test.js: terminal attempt failed']]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(RX(toleratedLine('test', 'ctm-unit', `${CTM_DIR}/tests/b.test.js`))), res.stdout);
});

// ---------------------------------------------------------------------------
// An identity main is NOT red on keeps its FAIL, and the transcript gains nothing.
// ---------------------------------------------------------------------------
test('an identity with no base-red evidence is not tolerated and prints nothing on stdout', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  writeLandingStore(land, { base, identities: [TEST_IDENTITY(`${CTM_DIR}/tests/other.test.js`)] });
  const log = writeLog(t, gateLog([['ctm-unit', 1, '[test-suite] FAILED (1 file(s)):\n  - tests/a.test.js: terminal attempt failed']]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, new RegExp(RX(refusalLine('test', 'ctm-unit', `${CTM_DIR}/tests/a.test.js`))));
});

// ---------------------------------------------------------------------------
// A lint finding the base tree also prints is tolerated; a new finding in the same lint is
// not, and only the new finding is named.
// ---------------------------------------------------------------------------
test('a lint finding the plan base also prints is tolerated', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  fs.mkdirSync(path.join(land, 'metrics'), { recursive: true });
  const log = writeLog(t, gateLog([['ctm-lint', 1, [
    `[lint-parallel] FAIL node ${LINT_SCRIPT} (12ms)`,
    '[file-size-lint] failed',
    BIG_LINT_FINDING,
  ].join('\n')]]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(RX(toleratedLine('lint', 'ctm-lint', `node ${LINT_SCRIPT}`))), res.stdout);
  assert.match(res.stdout, /\(evidence: base-lint\)/, res.stdout);
});

test('a new lint finding in the same lint is not tolerated', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  fs.mkdirSync(path.join(land, 'metrics'), { recursive: true });
  const log = writeLog(t, gateLog([['ctm-lint', 1, [
    `[lint-parallel] FAIL node ${LINT_SCRIPT} (12ms)`,
    '[file-size-lint] failed',
    BIG_LINT_FINDING,
    NEW_LINT_FINDING,
  ].join('\n')]]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, new RegExp(RX(refusalLine('lint', 'ctm-lint', `node ${LINT_SCRIPT}`))));
});

// ---------------------------------------------------------------------------
// The fail-open case: a FAIL phase with no identity beside a tolerated one keeps FAIL.
// ---------------------------------------------------------------------------
test('a base-red phase beside a phase with no parseable identity is not tolerated', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  const identity = TEST_IDENTITY(`${CTM_DIR}/tests/a.test.js`, 'ctm-unit');
  writeLandingStore(land, { base, identities: [identity] });
  const log = writeLog(t, gateLog([
    ['ctm-unit', 1, '[test-suite] FAILED (1 file(s)):\n  - tests/a.test.js: terminal attempt failed'],
    ['memda-unit', 1, 'the suite died before it printed anything'],
  ]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 1, res.stdout);
  assert.equal(res.stdout, '', 'a partial tolerance prints nothing at all');
  assert.match(res.stderr, /unattributed: memda-unit/, res.stderr);
});

test('two phases that are each base-red are tolerated together', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  writeLandingStore(land, {
    base,
    identities: [
      TEST_IDENTITY(`${CTM_DIR}/tests/a.test.js`, 'ctm-unit'),
      TEST_IDENTITY(`${MEMDA_DIR}/tests/b.test.js`, 'memda-unit'),
    ],
  });
  const log = writeLog(t, gateLog([
    ['ctm-unit', 1, '[test-suite] FAILED (1 file(s)):\n  - tests/a.test.js: terminal attempt failed'],
    ['memda-unit', 1, '[test-suite] FAILED (1 file(s)):\n  - tests/b.test.js: terminal attempt failed'],
  ]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(RX(toleratedLine('test', 'ctm-unit', `${CTM_DIR}/tests/a.test.js`))), res.stdout);
  assert.match(res.stdout, new RegExp(RX(toleratedLine('test', 'memda-unit', `${MEMDA_DIR}/tests/b.test.js`))), res.stdout);
});

// ---------------------------------------------------------------------------
// The lint command is transcript text run with shell:true, so only the
// lint-chain shape (`node bin/<script>`) may run; anything else is refused, never tolerated.
// ---------------------------------------------------------------------------
test('a lint command outside the lint-chain shape is never executed', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  fs.mkdirSync(path.join(land, 'metrics'), { recursive: true });
  // The bait: a working script that writes a marker file, named by an ABSOLUTE path — so if the tool
  // ran what the transcript asked for, the marker would appear in this directory, outside any temp
  // worktree that a teardown could hide.
  const bait = path.join(root, 'bait.js');
  const marker = path.join(root, 'EXECUTED');
  fs.writeFileSync(bait, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`);
  assert.equal(spawnSync(process.execPath, [bait], { encoding: 'utf8' }).status, 0, 'the bait runs');
  assert.equal(fs.existsSync(marker), true, 'the bait is a real script, not a fixture that could never fire');
  fs.rmSync(marker);
  const log = writeLog(t, gateLog([['ctm-lint', 1, [
    `[lint-parallel] FAIL node ${bait} (12ms)`,
    '[file-size-lint] failed',
    BIG_LINT_FINDING,
  ].join('\n')]]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 1, res.stdout);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /not tolerated: lint\\0ctm-lint\\0node /, res.stderr);
  assert.equal(fs.existsSync(marker), false, 'the tool must never run a command it did not recognize');
});

// ---------------------------------------------------------------------------
// The gate spells its own lint commands with ABSOLUTE paths —
// `node '<ROOT>/bin/<isolation-ratchet>.js' routes --check --ratchet '<ROOT>/lint/oss-isolation-baseline.json'
// --repo '<ROOT>'` (tools/test-gate.sh:2733) — and the lint chains spell theirs relatively
// (`node ../../tools/layout-literal-lint.js`). Both are re-runnable; every absolute path that points into
// the commit's own tree is moved onto the base worktree first, and anything else is refused.
// ---------------------------------------------------------------------------
test('the gate\'s absolute oss-isolation lint command is re-run against the base tree', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  fs.mkdirSync(path.join(land, 'metrics'), { recursive: true });
  const command = `node '${root}/${BIN_DIR}/export.js' routes --check --ratchet '${root}/lint/oss-isolation-baseline.json' --repo '${root}'`;
  const log = writeLog(t, gateLog([['oss-lint', 1, [
    `[lint-parallel] FAIL ${command} (12ms)`,
    '[oss-isolation] failed',
    BIG_LINT_FINDING,
  ].join('\n')]]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  // The finding only comes back when `--repo` was rewritten to the worktree the script runs in.
  assert.equal(res.status, 0, `${res.stderr}${res.stdout}`);
  assert.match(res.stdout, new RegExp(RX(toleratedLine('lint', 'oss-lint', command))), res.stdout);
  assert.match(res.stdout, /\(evidence: base-lint\)/, res.stdout);
});

test('an absolute path argument outside the tree is refused, never executed', (t) => {
  const land = tmpDir(t, 'gate-base-red-land-');
  fs.mkdirSync(path.join(land, 'metrics'), { recursive: true });
  // A committed bait under `<bin>/`: in-tree and lint-shaped, so only the OUTSIDE argument refuses it.
  // It writes its marker by ABSOLUTE path, into this live fixture — a run that happened at all is
  // visible outside any temp worktree a teardown could hide.
  const marker = path.join(tmpDir(t, 'gate-base-red-bait-'), 'EXECUTED');
  const bait = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`;
  const { root, base } = makeFixtureRepo(t, { [`${BIN_DIR}/bait.js`]: bait });
  fs.rmSync(marker, { force: true });
  t.after(() => fs.rmSync(marker, { force: true }));
  const baitPath = path.join(root, BIN_DIR, 'bait.js');
  assert.equal(spawnSync(process.execPath, [baitPath], { encoding: 'utf8' }).status, 0, 'the bait runs');
  assert.equal(fs.existsSync(marker), true, 'the bait is a real script, not a fixture that could never fire');
  fs.rmSync(marker);
  const log = writeLog(t, gateLog([['oss-lint', 1, [
    `[lint-parallel] FAIL node '${baitPath}' routes --check --ratchet /etc/hosts --repo '${root}' (12ms)`,
    '[oss-isolation] failed',
    BIG_LINT_FINDING,
  ].join('\n')]]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 1, res.stdout);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /not tolerated: lint\\0oss-lint\\0node /, res.stderr);
  assert.equal(fs.existsSync(marker), false, 'a command naming a path outside the tree is never run');
});

test('only a `node <bin>/<script>.js` lint command is re-runnable', () => {
  const { isRerunnableLintCommand } = TOOL_MODULE;
  assert.equal(path.resolve(require.resolve('../../../tools/gate-base-red.js')), TOOL, 'the literal specifier names the tool binScript() resolves');
  for (const allowed of [
    `node ${BIN_DIR}/file-size-lint.js`,
    `node ../${BIN_DIR}/flag-lint.js --config lint/flag-read.config.json`,
    `node ${BIN_DIR}/parts/x.js`,
    // The gate's own shapes, both spellings of the tree.
    `node '${REPO_ROOT}/${BIN_DIR}/export.js' routes --check --ratchet '${REPO_ROOT}/lint/oss-isolation-baseline.json' --repo '${REPO_ROOT}'`,
    `node '${REPO_ROOT}/${BIN_DIR}/flag-lint.js'`,
  ]) {
    assert.equal(isRerunnableLintCommand(allowed, REPO_ROOT), true, `${allowed} is a lint-chain shape`);
  }
  for (const refused of [
    'node marker.js',
    'node /usr/bin/whatever.js',
    `node ${BIN_DIR}/../../etc/passwd`,
    `sh -c "node ${BIN_DIR}/lint.js"`,
    'node -e process.exit(0)',
    `node ${BIN_DIR}/lint.js; rm -rf /`,
    `node ${BIN_DIR}/lint.js && true`,
    `node ${BIN_DIR}/lint.js > out`,
    'npm run lint',
    `${BIN_DIR}/lint.js`,
    `node ${BIN_DIR}/lint.js --config /etc/hosts`,
    `node '${REPO_ROOT}/${BIN_DIR}/export.js' --repo /etc`,
    `node '${REPO_ROOT}/../elsewhere/${BIN_DIR}/lint.js'`,
    `node '${REPO_ROOT}/lint/oss-isolation-baseline.json'`,
    `node '${BIN_DIR}/lint.js`,
    `node '${BIN_DIR}/lint.js' 'unbalanced`,
    `node ${BIN_DIR}/lint.js "&"`,
    '',
    undefined,
  ]) {
    assert.equal(isRerunnableLintCommand(refused, REPO_ROOT), false, `${String(refused)} must be refused`);
  }
});

// ---------------------------------------------------------------------------
// A FAIL phase that names no identity stays FAIL and says so.
// ---------------------------------------------------------------------------
test('a FAIL phase with no parseable identity is unattributed', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  fs.mkdirSync(path.join(land, 'metrics'), { recursive: true });
  const log = writeLog(t, gateLog([['ctm-lint', 1, 'nothing parseable here']]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /unattributed: ctm-lint/);
});

// ---------------------------------------------------------------------------
// INCONCLUSIVE is never converted to PASS.
// ---------------------------------------------------------------------------
test('an inconclusive gate is refused, never converted', (t) => {
  const { root, base } = makeFixtureRepo(t);
  const land = tmpDir(t, 'gate-base-red-land-');
  const identity = TEST_IDENTITY(`${CTM_DIR}/tests/a.test.js`);
  writeLandingStore(land, { base, identities: [identity] });
  const log = writeLog(t, gateLog([['ctm-unit', 3, '']]));
  const res = runTool(t, { log, planBase: base, repo: root, landingRoot: land });
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /INCONCLUSIVE/);
});

// ---------------------------------------------------------------------------
// Only the commit modes call the tool. Proven twice: by the call-site guard's own source,
// and by driving the guard with --full / --merged-tree shapes.
// ---------------------------------------------------------------------------
test('the gate script calls the tool from one guarded site, commit modes only', () => {
  const gate = fs.readFileSync(GATE, 'utf8');
  assert.equal(gate.split('tools/gate-base-red.js').length - 1, 1, 'exactly one call site in tools/test-gate.sh');
  assert.equal(gate.split(/^apply_base_red_tolerance$/m).length - 1, 1, 'and it is the tolerance entry point');
  const lib = fs.readFileSync(LIB, 'utf8');
  assert.match(lib, /MODE_COMMIT:-0\}" -eq 1 \] && return 0/, lib);
  assert.match(lib, /MODE_FAST:-0\}" -eq 1 \] && \[ "\$\{MODE_CHANGED:-0\}" -eq 1 \]/, lib);
  assert.match(lib, /MERGED_TREE_REF:-\}" \] && return 1/, lib);
});

// ---------------------------------------------------------------------------
// The tail wiring: the off switch and the mode guard restore today's verdict, byte for byte.
// ---------------------------------------------------------------------------
function stubHarness(t, { stubExit = 0 } = {}) {
  const fixture = tmpDir(t, 'gate-base-red-stub-');
  fs.mkdirSync(path.join(fixture, BIN_DIR), { recursive: true });
  const marker = path.join(fixture, 'invoked.marker');
  fs.writeFileSync(path.join(fixture, BIN_DIR, 'gate-base-red.js'), [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(marker)}, 'x');`,
    `process.stdout.write('[test-gate] TOLERATED base-red test\\\\0ctm-unit\\\\0f.test.js (evidence: base-lint)\\n');`,
    `process.exitCode = ${stubExit};`,
    '',
  ].join('\n'));
  const gateTmp = tmpDir(t, 'gate-base-red-gtmp-');
  fs.writeFileSync(path.join(gateTmp, 'ctm-unit.log'), '[test-suite] FAILED (1 file(s)):\n  - tests/f.test.js: terminal attempt failed\n');
  return { fixture, marker, gateTmp };
}

function runTail({ fixture, gateTmp, extraEnv = {}, overrides = {} }) {
  const script = `
    set -uo pipefail
    source '${LIB}'
    PHASE_NAMES=(ctm-unit)
    PHASE_STATUSES=(1)
    PHASE_SECONDS=(5)
    PHASE_DETAILS=("1 cpu-s")
    TOTAL_SECONDS=5
    OVERALL_STATUS=1
    HOST_PAGEOUTS_START=0
    GATE_TMP='${gateTmp}'
    ROOT='${REPO_ROOT}'
    SCRIPT_ROOT='${fixture}'
    PLAN_BASE_REV='0123456789abcdef0123456789abcdef01234567'
    ${overrides.declare === undefined ? 'MODE_COMMIT=1' : overrides.declare}
    apply_base_red_tolerance
    print_gate_summary
    echo "OVERALL_STATUS=$OVERALL_STATUS"
    exit "$OVERALL_STATUS"
  `;
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...extraEnv } });
  return { status: res.status, out: `${res.stdout || ''}${res.stderr || ''}` };
}

test('the tail tolerates and keeps the VERDICT line byte-identical', (t) => {
  const harness = stubHarness(t);
  const res = runTail(harness);
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /^\[test-gate\] TOLERATED base-red test\\0ctm-unit\\0f\.test\.js \(evidence: base-lint\)$/m, res.out);
  assert.match(res.out, /^\[test-gate\] VERDICT: PASS$/m, res.out);
  assert.match(res.out, /OVERALL_STATUS=0/, res.out);
});

test('CTM_GATE_BASE_RED_TOLERANCE=0 never calls the tool', (t) => {
  const harness = stubHarness(t);
  const res = runTail({ ...harness, extraEnv: { CTM_GATE_BASE_RED_TOLERANCE: '0' } });
  assert.equal(res.status, 1, res.out);
  assert.equal(fs.existsSync(harness.marker), false, 'the tool must not be invoked with the flag off');
  assert.match(res.out, /^\[test-gate\] VERDICT: FAIL \(ctm-unit\)$/m, res.out);
});

test('a --full run never calls the tool', (t) => {
  const harness = stubHarness(t);
  const res = runTail({ ...harness, overrides: { declare: 'MODE_COMMIT=0; MODE_FAST=0; MODE_CHANGED=0; MODE_FULL=1' } });
  assert.equal(res.status, 1, res.out);
  assert.equal(fs.existsSync(harness.marker), false);
  assert.match(res.out, /^\[test-gate\] VERDICT: FAIL \(ctm-unit\)$/m, res.out);
});

test('a --merged-tree run never calls the tool', (t) => {
  const harness = stubHarness(t);
  const res = runTail({ ...harness, overrides: { declare: 'MODE_COMMIT=1; MERGED_TREE_REF=refs/heads/main' } });
  assert.equal(res.status, 1, res.out);
  assert.equal(fs.existsSync(harness.marker), false);
});

test('a --fast --changed run does call the tool', (t) => {
  const harness = stubHarness(t, { stubExit: 1 });
  const res = runTail({ ...harness, overrides: { declare: 'MODE_COMMIT=0; MODE_FAST=1; MODE_CHANGED=1' } });
  assert.equal(res.status, 1, res.out);
  assert.equal(fs.existsSync(harness.marker), true, 'the pre-push lane is a commit lane and asks the tool');
  assert.match(res.out, /^\[test-gate\] VERDICT: FAIL \(ctm-unit\)$/m, res.out);
});

test('a refusing tool leaves the gate output unchanged', (t) => {
  const harness = stubHarness(t, { stubExit: 1 });
  const res = runTail(harness);
  assert.equal(res.status, 1, res.out);
  assert.equal(res.out.includes('TOLERATED'), false, 'a refusal adds nothing to the transcript');
  assert.match(res.out, /^\[test-gate\] VERDICT: FAIL \(ctm-unit\)$/m, res.out);
});

test('the tool is a no-op when the checkout predates it', (t) => {
  const harness = stubHarness(t);
  fs.rmSync(path.join(harness.fixture, BIN_DIR, 'gate-base-red.js'));
  const res = runTail(harness);
  assert.equal(res.status, 1, res.out);
  assert.match(res.out, /^\[test-gate\] VERDICT: FAIL \(ctm-unit\)$/m, res.out);
});

// ---------------------------------------------------------------------------
// The proof half: the tolerated identities reach the proof file. The writer lives in
// tools/pre-commit-hook.sh, which is a plain script (sourcing it would run a commit), so the function
// alone is lifted out of its source and driven in a throwaway shell with a fake GATE_LOG.
// ---------------------------------------------------------------------------
function hookFunctionSource(name) {
  const lines = fs.readFileSync(HOOK, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`${name}() {`));
  assert.ok(start >= 0, `${name}() must be defined in tools/pre-commit-hook.sh`);
  // Every top-level function in the hook closes with `}` in column 0; nothing nested may.
  const end = lines.indexOf('}', start);
  assert.ok(end > start, `${name}() must close at column 0`);
  return lines.slice(start, end + 1).join('\n');
}

function runProofWriter(t, { gateLog, proofText }) {
  const dir = tmpDir(t, 'gate-base-red-proof-');
  const proof = path.join(dir, 'proof.json');
  const log = path.join(dir, 'gate.log');
  fs.writeFileSync(proof, proofText);
  fs.writeFileSync(log, gateLog);
  const script = [
    'set -uo pipefail',
    `GATE_LOG=${JSON.stringify(log)}`,
    hookFunctionSource('add_tolerated_base_red_to_proof'),
    `add_tolerated_base_red_to_proof ${JSON.stringify(proof)}`,
    '',
  ].join('\n');
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  return { status: res.status, stderr: res.stderr || '', proofText: fs.readFileSync(proof, 'utf8') };
}

test('the proof writer lists every tolerated identity under toleratedBaseRed', (t) => {
  const keys = [
    `test\\0ctm-unit\\0${CTM_DIR}/tests/a.test.js`,
    'lint\\0ctm-lint\\0node lint-check.js',
  ];
  const original = { contract: 1, verdict: 'PASS', oid: 'a'.repeat(40) };
  const res = runProofWriter(t, {
    proofText: `${JSON.stringify(original, null, 2)}\n`,
    gateLog: [
      `[test-gate] TOLERATED base-red ${keys[0]} (evidence: verify-row 0123456789ab)`,
      `[test-gate] TOLERATED base-red ${keys[1]} (evidence: base-lint)`,
      '[test-gate] VERDICT: PASS',
      '',
    ].join('\n'),
  });
  assert.equal(res.status, 0, res.stderr);
  const proof = JSON.parse(res.proofText);
  assert.deepEqual(proof.toleratedBaseRed, keys);
  assert.equal(proof.verdict, 'PASS', 'the writer adds a field and changes nothing else');
  assert.equal(proof.oid, original.oid);
});

test('a green run writes no toleratedBaseRed field at all', (t) => {
  const original = `${JSON.stringify({ contract: 1, verdict: 'PASS' }, null, 2)}\n`;
  const res = runProofWriter(t, {
    proofText: original,
    gateLog: '[test-gate] VERDICT: PASS\n',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.proofText, original, 'the proof is untouched when nothing was tolerated');
  assert.equal('toleratedBaseRed' in JSON.parse(res.proofText), false);
});
