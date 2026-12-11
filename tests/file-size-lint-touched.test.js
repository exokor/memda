'use strict';
// @test-inputs: ../tools/file-size-lint.js ../tools/test-gate.sh
// Inside the commit gate the file-size lint runs under tools/lint-parallel.js, which prints only `PASS node
// ../tools/file-size-lint.js …` -- so the 70% advisory the lint already computes never reaches the
// committing session, and its full list is ~6.4k lines. `--warn-touched` is the half that does:
// ONE line per file the commit touches that sits at or over 70% of its limit, and silence about
// every file it does not touch.
//
// Three groups here:
// 1. the pure filter (`touchedSizeWarnings`): only the touched paths, only the ones THIS config
// measures (roots -> exclude -> include, the same matchers scanFiles() uses), keyed in the
// project space the baseline/freeze ledgers use, with the repository-relative display path;
// 2. the real CLI: the line it prints, its silence, and its exit status -- which never changes,
// including when the touched file is already over its limit or when the ledger is unreadable
// (that is one note line, never a gate failure);
// 3. the gate glue: `report_file_size_warnings` sliced out of the real tools/test-gate.sh (the
// extraction tests/test-gate-fail-fast.test.js uses for its primitive) driven against a
// throwaway project under os.tmpdir(), so the `[test-gate] file-size:` line is pinned where
// the author actually reads it.
//
// Test hygiene: every fixture lives under os.tmpdir() and is removed in t.after(); nothing
// is ever written into this checkout, and nothing sleeps.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const lint = require('../tools/file-size-lint.js');
// layout-literal-lint: an entry script is named through the layout helper, never by spelling the
// bin directory ('bin' here, 'tools' in the OSS export).
const { binScript } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN = binScript('file-size-lint.js', __dirname);
const GATE = binScript('test-gate.sh', __dirname);

// ── layout-free fixtures ─────────────────────────────────────────────────────────────────────────
//
// These fixtures model a repository and its project directories, and they must NOT spell this
// tree's own layout: the OSS export rewrites a path literal whose leading directory exists here
// (`packages/ctm/lib/near.js` -> `packages/ctm/lib/near.js`, `bin/x.js` -> `tools/x.js`),
// and a fixture that pins one spelling while another part of
// the same test is rewritten fails in the export layout (`export-layout` gate phase). Neutral names
// no path map mentions, plus a repository root that is not this tree, keep every case below
// identical in both layouts. The production code is layout-free by construction: it reads the
// project root from the `--config` it is given and the tree from `--touched-root` (the gate passes
// `$ROOT`), and only its default (`resolveRepoRoot(__dirname)`) knows about layouts at all.
const FIXTURE_REPO = path.join(path.sep, 'repo');
const FIXTURE_PROJ = 'fixture-proj';
const FIXTURE_OTHER = 'fixture-other';

// A repository-relative path in the fixture layout, built from runtime values so no literal in this
// file can be re-pointed at another directory by the export transform.
function fixturePath(...segments) {
  return segments.join('/');
}

// The exact line the brief asks for, byte for byte (1180/1500 is 78.67 -> 79%). The path is a
// fixture path (see above); the one REAL spelling in it, `tools/split-file.js`, is rewritten to the
// export's own `tools/split-file.js` by the same pass that rewrites the production message.
const NEAR_LINE = '[test-gate] file-size: src/near.js is 1180/1500 lines (79%) — '
  + 'split it in this branch (tools/split-file.js) or hand it to a worker';

// POSIX single-quoting for the generated bash harness below.
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// A throwaway project (config + lint/ ledgers + the files named) under os.tmpdir(). `src/` is a
// fixture directory name on purpose: 'lib' is a real directory of THIS tree and therefore a path-map
// root (tools/lib/ -> tools/lib/), which the export transform may re-point.
function makeProject(t, { files = {}, config = {}, ledgers = {}, name = 'file-size-touched-' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lint', 'file-size.config.json'), JSON.stringify({
    roots: ['src'],
    include: ['*.js'],
    exclude: [],
    maxFileLines: 1500,
    baselinePath: 'file-size-baseline.json',
    freezePath: 'file-size-freeze.json',
    ...config,
  }));
  for (const [rel, value] of Object.entries(ledgers)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof value === 'string' ? value : JSON.stringify(value));
  }
  for (const [rel, lines] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'const a = 1;\n'.repeat(lines));
  }
  return root;
}

function runCli(root, ...extra) {
  return spawnSync(process.execPath, [BIN, '--config', path.join(root, 'lint', 'file-size.config.json'), ...extra], {
    encoding: 'utf8',
    cwd: root,
  });
}

// --- 1. the pure filter -------------------------------------------------------------------------

test('touchedSizeWarnings judges only the touched paths, in the key space the ledgers use', () => {
  const projectRoot = path.join(FIXTURE_REPO, FIXTURE_PROJ);
  const near = fixturePath(FIXTURE_PROJ, 'src', 'near.js');
  const rows = lint.touchedSizeWarnings({
    config: { roots: ['src'], include: ['*.js'], exclude: [] },
    projectRoot,
    repoRoot: FIXTURE_REPO,
    touched: [near, fixturePath(FIXTURE_PROJ, 'src', 'small.js')],
    readLines: (file) => (file.endsWith('near.js') ? 1180 : 10),
  });
  assert.deepEqual(rows, [{
    file: 'src/near.js', // the config's own key space: what the baseline/freeze ledgers hold
    count: 1180,
    warningLimit: 1500,
    threshold: 1050,
    code: 'file_size_near_limit',
    display: near, // what the author's commit diff calls it: repository-relative
  }]);
});

test('a touched path is read only when this config measures it (roots, exclude, include, project, existence)', () => {
  const projectRoot = path.join(FIXTURE_REPO, FIXTURE_PROJ);
  const own = (...segments) => fixturePath(FIXTURE_PROJ, ...segments);
  const read = [];
  const rows = lint.touchedSizeWarnings({
    config: { roots: ['src', 'app'], include: ['*.js'], exclude: ['src/vendor'] },
    projectRoot,
    repoRoot: FIXTURE_REPO,
    touched: [
      own('src', 'ok.js'),
      own('src', 'vendor', 'kept-out.js'), // excluded subtree
      own('notes', 'manual.js'), // outside every root
      own('src', 'style.css'), // not an included extension
      fixturePath(FIXTURE_OTHER, 'src', 'other-project.js'), // another project's file
      fixturePath(FIXTURE_PROJ, '..', 'outside.js'), // escapes the project
      own('src', 'gone.js'), // deleted: unreadable, so not measured
      own('src', 'ok.js'), // the same path twice is still ONE row
    ],
    readLines: (file) => {
      read.push(file);
      if (file.endsWith('gone.js')) throw new Error('ENOENT: no such file');
      return 1200;
    },
  });
 // Only the two paths this config both owns and measures reach the filesystem: the whole point of
 // the mode is that it never walks or stats the tree.
  assert.deepEqual(read, [path.join(projectRoot, 'src/ok.js'), path.join(projectRoot, 'src/gone.js')]);
  assert.deepEqual(rows.map((row) => row.display), [own('src', 'ok.js')]);
});

test('a root of "." measures the whole project, and a tighter ledger limit warns earlier', () => {
  const root = path.join(FIXTURE_REPO, 'root');
  const rows = lint.touchedSizeWarnings({
    config: { roots: ['.'], include: ['*.js'] },
    projectRoot: root,
    repoRoot: root,
    touched: ['anywhere/deep/tight.js', 'anywhere/deep/loose.js'],
    baseline: { files: { 'anywhere/deep/tight.js': 1000 } },
    readLines: (file) => (file.endsWith('tight.js') ? 700 : 1049),
  });
 // 700/1000 is exactly the tighter ledger's 70% threshold; 1049/1500 is one line short of the cap's.
  assert.deepEqual(rows.map((row) => [row.file, row.count, row.warningLimit]), [['anywhere/deep/tight.js', 700, 1000]]);
});

test('a file outside the repository is displayed by absolute path, never as an unresolvable ../', () => {
 // Measured (it is inside the config's project root) but outside the repository root the display
 // path is derived from: the line must name the absolute source, never an unresolvable `../…`.
  const outside = path.join(os.tmpdir(), 'file-size-touched-outside');
  const rows = lint.touchedSizeWarnings({
    config: { roots: ['.'], include: ['*.js'] },
    projectRoot: outside,
    repoRoot: FIXTURE_REPO,
    touched: [path.join(outside, 'big.js')],
    readLines: () => 1200,
  });
  assert.deepEqual(rows.map((row) => row.display), [path.join(outside, 'big.js')]);
});

test('touchedWarningLine is the one line the committing session reads (rounded percent, action clause)', () => {
  assert.equal(NEAR_LINE, lint.touchedWarningLine({ display: 'src/near.js', count: 1180, warningLimit: 1500 }));
 // Exactly at the threshold is 70%, not 69%.
  assert.match(lint.touchedWarningLine({ display: 'src/x.js', count: 1050, warningLimit: 1500 }), /\(70%\)/);
 // A file already over its limit still reads as the advisory it is.
  assert.match(lint.touchedWarningLine({ display: 'src/x.js', count: 1604, warningLimit: 1500 }), /is 1604\/1500 lines \(107%\)/);
});

test('the CLI reads the flag list as paths, so flags may sit on either side of --warn-touched', () => {
  assert.deepEqual(
    lint.touchedPathsFromArgs(['--config', 'lint/file-size.config.json', '--warn-touched', 'a.js', 'b/c.js']),
    ['a.js', 'b/c.js'],
  );
  assert.deepEqual(
    lint.touchedPathsFromArgs(['--warn-touched', 'a.js', '--touched-root', FIXTURE_REPO, 'b/c.js']),
    ['a.js', 'b/c.js'],
  );
  assert.deepEqual(lint.touchedPathsFromArgs(['--config', 'x']), []);
});

// --- 2. the real CLI ----------------------------------------------------------------------------

test('the CLI prints the line for the touched near-limit file and stays silent about everything else', (t) => {
  const root = makeProject(t, { files: { 'src/near.js': 1180, 'src/small.js': 10, 'src/untouched.js': 1600 } });
  const result = runCli(root, '--touched-root', root, '--warn-touched', 'src/near.js', 'src/small.js');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, `${NEAR_LINE}\n`, 'exactly one line, and only about the touched file');
  assert.equal(result.stderr, '', 'advisory output never pollutes stderr');
});

test('a touched file over its limit is a warning, not a failure -- the exit status never moves', (t) => {
 // src/over.js is 1604 lines with no freeze entry: a normal run of this config FAILS (exit 1).
  const root = makeProject(t, { files: { 'src/over.js': 1604 } });
  const normal = runCli(root);
  assert.equal(normal.status, 1, normal.stderr);
  assert.match(normal.stderr, /src\/over\.js: 1604 lines exceeds maxFileLines 1500/);
  const advisory = runCli(root, '--touched-root', root, '--warn-touched', 'src/over.js');
  assert.equal(advisory.status, 0, advisory.stdout + advisory.stderr);
  assert.match(advisory.stdout, /^\[test-gate\] file-size: src\/over\.js is 1604\/1500 lines \(107%\) — /m);
  assert.equal(advisory.stderr, '');
});

test('nothing touched, nothing printed', (t) => {
  const root = makeProject(t, { files: { 'src/near.js': 1180 } });
  const result = runCli(root, '--touched-root', root, '--warn-touched');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
});

test('an unreadable ledger is one note line, never a gate failure', (t) => {
  const root = makeProject(t, {
    files: { 'src/near.js': 1180 },
    ledgers: { 'lint/file-size-baseline.json': '{"version": 2}' }, // readBaseline refuses this
  });
  const result = runCli(root, '--touched-root', root, '--warn-touched', 'src/near.js');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^\[test-gate\] file-size: advisory unavailable \(invalid file-size baseline: .*\)\n$/);
});

// --- 3. the gate glue ---------------------------------------------------------------------------
//
// `report_file_size_warnings` is sliced out of the REAL tools/test-gate.sh (the extraction
// tests/test-gate-fail-fast.test.js uses for run_phase_group): the bytes under test are the ones
// the gate runs, and no phase, install or test lane is started. Only the globals it reads
// (MODE_COMMIT, ROOT, SCRIPT_ROOT, GATE_TMP, CHANGE_LIST, GATE_CTM_DIR, GATE_AGENT_DIR) are
// supplied by the harness -- and the two directory globals are the layout-free fixture names above,
// not this tree's own, so the harness reads the same in the OSS export (the fixture carries no
// `fixture-ctm/` tree, so those two configs are the skip branch in both layouts).
function runGateAdvisory(t, { root, changed, modeCommit = 1, overallStatus = 1 }) {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-file-size-'));
  t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));
  const listFile = path.join(gateTmp, 'changed-files.nul');
  fs.writeFileSync(listFile, changed.map((entry) => `${entry}\0`).join(''));

  const source = fs.readFileSync(GATE, 'utf8');
  const start = source.indexOf('report_file_size_warnings() {');
  const closing = source.indexOf('\n}\n', start); // the function's own closing brace is at column 0
  assert.ok(start >= 0 && closing > start, 'extract the real report_file_size_warnings primitive');
  const end = closing + 3;

  const script = `
    set -uo pipefail
    PATH=${shQuote(path.dirname(process.execPath))}:$PATH
    MODE_COMMIT=${modeCommit}
    ROOT=${shQuote(root)}
    SCRIPT_ROOT=${shQuote(REPO_ROOT)}
    GATE_TMP=${shQuote(gateTmp)}
    CHANGE_LIST=${shQuote(listFile)}
    GATE_CTM_DIR='fixture-ctm/'
    GATE_AGENT_DIR='fixture-agent/'
    OVERALL_STATUS=${overallStatus}
    ${source.slice(start, end)}
    report_file_size_warnings
    echo "AFTER_STATUS=$OVERALL_STATUS"
  `;
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  result.out = `${result.stdout}${result.stderr}`;
  return result;
}

test('the gate prints the advisory for a staged near-limit file and leaves the run status alone', (t) => {
  const root = makeProject(t, { files: { 'src/near.js': 1180, 'src/small.js': 10, 'src/untouched.js': 1600 } });
  const result = runGateAdvisory(t, { root, changed: ['src/near.js', 'src/small.js'] });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.stdout, `${NEAR_LINE}\nAFTER_STATUS=1\n`, result.out);
  assert.equal(result.stderr, '');
});

test('an empty staged delta prints nothing at all', (t) => {
  const root = makeProject(t, { files: { 'src/near.js': 1180 } });
  const result = runGateAdvisory(t, { root, changed: [] });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.stdout, 'AFTER_STATUS=1\n');
});

test('a gate advisory that cannot compute is ONE note line (never a gate failure)', (t) => {
  const root = makeProject(t, {
    files: { 'src/near.js': 1180 },
    ledgers: { 'lint/file-size-freeze.json': '{"version": 1, "files": {"src/near.js": "1180"}}' }, // not an integer
  });
  const result = runGateAdvisory(t, { root, changed: ['src/near.js'], overallStatus: 0 });
  assert.equal(result.status, 0, result.out);
  assert.match(result.stdout, /^\[test-gate\] file-size: advisory unavailable \(invalid file-size freeze: .*\)\nAFTER_STATUS=0\n$/);
});

test('a non-commit run never pays for the advisory', (t) => {
  const root = makeProject(t, { files: { 'src/near.js': 1180 } });
  const result = runGateAdvisory(t, { root, changed: ['src/near.js'], modeCommit: 0 });
  assert.equal(result.stdout, 'AFTER_STATUS=1\n', result.out);
});
