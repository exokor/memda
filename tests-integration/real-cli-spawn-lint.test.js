'use strict';

// The no-test-interactive-login contract:
// meta-tests for tools/real-cli-spawn-lint.js, plus direct unit coverage of the exported
// pure scanner. The lint is exercised as a real child process against fixture trees built
// fresh in a tmp dir per test -- the same convention as
// tests-integration/dependency-lint-scanner.test.js.
//
// Integration tier (root tests-integration/): the root tests/ tier forbids spawning
// processes, and this file spawns the lint binary.
//
// NOTHING here executes claude/codex/gh/gemini: fixture files are only PARSED by the
// lint, never run. The fixture sources are built as data strings, so this file itself
// carries no real-CLI call site.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { spawnSync } = require('node:child_process');

const { isSanctioned, realCliSpawnSites } = require('../tools/real-cli-spawn-lint');

const REPO_ROOT = path.resolve(__dirname, '..');
const LINT_BIN = path.join(REPO_ROOT, 'tools', 'real-cli-spawn-lint.js');

const tmpDirs = [];
function makeRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `real-cli-spawn-lint-${prefix}-`));
  tmpDirs.push(root);
  return root;
}

function writeFixtureFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function runLint(args) {
  const result = spawnSync(process.execPath, [LINT_BIN, ...args], { cwd: REPO_ROOT, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// The exact fixture source. Line 3 is the spawn site.
const SPANNING_SOURCE = [
  "'use strict';",
  "const { spawn } = require('node:child_process');",
  "spawn('claude', ['-p', 'x']);",
  '',
].join('\n');

// ---------------------------------------------------------------------------
// A NEW test file that spawns the real CLI fails; requiring the sandbox env passes
// ---------------------------------------------------------------------------

test('a new test file spawning the real claude CLI fails the lint and names file:line', () => {
  const root = makeRoot('new-login-fail');
  writeFixtureFile(root, 'tests-integration/new-login.test.js', SPANNING_SOURCE);

  const enforce = runLint(['--root', root]);
  assert.equal(enforce.status, 1, `expected exit 1, got ${enforce.status}\n${enforce.stdout}${enforce.stderr}`);
  assert.match(enforce.stderr, /FAIL: 1 file\(s\) exceed their real-CLI spawn baseline/);
  assert.match(enforce.stderr, /tests-integration\/new-login\.test\.js:3/);
  assert.match(enforce.stderr, /sandbox-cli-env\.js buildSandboxCliEnv/);

  // --report is the same site list, exit 0.
  const report = runLint(['--report', '--root', root]);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /tests-integration\/new-login\.test\.js:3 spawn\('claude', \.\.\.\)/);
});

test('the same file passes once it requires the sandbox CLI env', () => {
  const root = makeRoot('new-login-pass');
  writeFixtureFile(root, 'tests-integration/new-login.test.js', [
    "'use strict';",
    "const { spawn } = require('node:child_process');",
    "const { buildSandboxCliEnv } = require('../../shared/sandbox-cli-env');",
    "spawn('claude', ['-p', 'x'], { env: buildSandboxCliEnv() });",
    '',
  ].join('\n'));

  const enforce = runLint(['--root', root]);
  assert.equal(enforce.status, 0, ensureMessage(enforce));
  assert.match(enforce.stdout, /0 new/);
});

test('fixtures directories are not scanned: they are spawn targets, not test code', () => {
  const root = makeRoot('fixtures-skip');
  writeFixtureFile(root, 'tests/fixtures/fake-cli.js', SPANNING_SOURCE);
  writeFixtureFile(root, 'tests-integration/fixtures/fake-cli.js', SPANNING_SOURCE);
  writeFixtureFile(root, 'tests-integration/real.test.js', SPANNING_SOURCE);

  const report = runLint(['--report', '--root', root]);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /tests-integration\/real\.test\.js:3/);
  assert.doesNotMatch(report.stdout, /fixtures\/fake-cli\.js/);
});

function ensureMessage(result) {
  return `exit ${result.status}\n${result.stdout}${result.stderr}`;
}

// ---------------------------------------------------------------------------
// Scanner unit cases (exported pure functions, no process spawned)
// ---------------------------------------------------------------------------

test('scanner: counts literal, absolute-path and expression-less template real-CLI spawns', () => {
  assert.deepEqual(realCliSpawnSites("spawnSync('/opt/homebrew/bin/codex', [])").map((s) => s.line), [1]);
  assert.deepEqual(realCliSpawnSites("execSync('gh auth status')").map((s) => s.line), [1]);
  assert.deepEqual(realCliSpawnSites("execFile('/usr/local/bin/gh', ['auth', 'status'])").map((s) => s.line), [1]);
  assert.deepEqual(realCliSpawnSites("pty.spawn('codex', ['resume'])").map((s) => s.line), [1]);
  assert.deepEqual(realCliSpawnSites('execSync(`gemini --version`)').map((s) => s.line), [1]);
  // exec/execSync take a shell STRING: any token counts, not just the first.
  assert.deepEqual(realCliSpawnSites("execSync('cd /tmp && /opt/homebrew/bin/claude -p hi')").map((s) => s.line), [1]);
  // ...but NOT for the argv forms, where only argv[0] is the program.
  assert.deepEqual(realCliSpawnSites("execFile('/bin/sh', ['-c', 'claude -p hi'])"), []);
  // The reported callee is the callee source text, the argument its own text.
  assert.deepEqual(realCliSpawnSites("require('node:child_process').spawn('claude', [])")[0], {
    line: 1, callee: "require('node:child_process').spawn", arg: "'claude'",
  });
});

test('scanner: resolves a file-local literal binding and a ||/?? fallback', () => {
  const bound = realCliSpawnSites("const CODEX = '/opt/homebrew/bin/codex';\nspawn(CODEX, ['resume']);");
  assert.deepEqual(bound, [{ line: 2, callee: 'spawn', arg: "CODEX='/opt/homebrew/bin/codex'" }]);
  // The binding may be `let`/`var`, in any scope, and may carry a template literal.
  assert.deepEqual(realCliSpawnSites("function f() { let c = `codex`; return spawnSync(c, []); }").map((s) => s.arg), ['c=`codex`']);
  // `||` / `??` fallbacks resolve either side, wherever the literal sits.
  assert.deepEqual(realCliSpawnSites("pty.spawn(process.env.CODEX_BIN || 'codex', [])").map((s) => s.arg), ["process.env.CODEX_BIN || 'codex'"]);
  assert.deepEqual(realCliSpawnSites("spawn('gh' ?? bin, [])").map((s) => s.arg), ["'gh' ?? bin"]);
  // One name bound to several literals (different scopes) counts when ANY of them names a
  // real CLI, whichever binding the call site actually reads.
  assert.deepEqual(
    realCliSpawnSites("const cli = 'node';\nfunction f() { const cli = 'claude'; return spawn(cli, []); }").map((s) => s.arg),
    ["cli='claude'"],
  );
  // A multi-token binding still follows the argv[0]-is-the-program rule.
  assert.deepEqual(realCliSpawnSites("const CMD = 'codex --version'; spawn(CMD, [])").map((s) => s.arg), ["CMD='codex --version'"]);
});

test('scanner: does not count lookalikes, non-literals or non-spawn callees', () => {
  assert.deepEqual(realCliSpawnSites('spawn(process.execPath, [])'), []);
  assert.deepEqual(realCliSpawnSites("spawn('claudette', [])"), []);
  assert.deepEqual(realCliSpawnSites("spawn('ghost', [])"), []);
  assert.deepEqual(realCliSpawnSites("spawnSync('git', ['ls-files'])"), []);
  assert.deepEqual(realCliSpawnSites('spawn(CLI, [])'), []);
  assert.deepEqual(realCliSpawnSites("spawn(`claude-p${n}`)"), []);
  // A binding that is not a literal, or not a real CLI, is not a site.
  assert.deepEqual(realCliSpawnSites("const X = 'node';\nspawn(X, []);"), []);
  assert.deepEqual(realCliSpawnSites('const X = process.execPath;\nspawn(X, []);'), []);
  assert.deepEqual(realCliSpawnSites('const X = `claude-${n}`;\nspawn(X, []);'), []);
  assert.deepEqual(realCliSpawnSites("spawn(process.env.CODEX_BIN || 'claude-helper', [])"), []);
  // AST, not grep: a comment or a string mentioning the pattern is not a site.
  assert.deepEqual(realCliSpawnSites("// spawn('claude', [])\nconst note = \"spawn('claude', [])\";\n"), []);
  assert.deepEqual(realCliSpawnSites('const body = `spawn(\'claude\', [])`;'), []);
});

test('scanner: a file is sanctioned only by requiring the sandbox env or the login tripwire', () => {
  assert.equal(isSanctioned("const { buildSandboxCliEnv } = require('../../shared/sandbox-cli-env');"), true);
  assert.equal(isSanctioned("require('../packages/shared/sandbox-cli-env.js');"), true);
  assert.equal(isSanctioned("import { attachLoginTripwire } from '../../lib/login-tripwire.js';"), true);
  assert.equal(isSanctioned("const tripwire = require('../../lib/login-tripwire');"), true);
  // A mention in prose or in an unrelated specifier is not a require.
  assert.equal(isSanctioned('// use packages/shared/sandbox-cli-env next time'), false);
  assert.equal(isSanctioned("const doc = 'packages/shared/sandbox-cli-env';"), false);
  assert.equal(isSanctioned("require('node:child_process');"), false);
});

// ---------------------------------------------------------------------------
// Baseline contract
// ---------------------------------------------------------------------------

test('baseline: --update-baseline refuses to grow an existing baseline without --allow-grow', () => {
  const root = makeRoot('baseline');
  const fixture = writeFixtureFile(root, 'tests-integration/one.test.js', SPANNING_SOURCE);

  const bootstrap = runLint(['--update-baseline', '--root', root]);
  assert.equal(bootstrap.status, 0, ensureMessage(bootstrap));
  const baselinePath = path.join(root, 'lint', 'real-cli-spawn-baseline.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')), {
    version: 1, files: { 'tests-integration/one.test.js': 1 },
  });

  // A second site in the same file is growth: refused, baseline untouched.
  fs.writeFileSync(fixture, `${SPANNING_SOURCE}spawn('codex', ['resume']);\n`);
  const grow = runLint(['--update-baseline', '--root', root]);
  assert.equal(grow.status, 1, ensureMessage(grow));
  assert.match(grow.stderr, /refuses to grow the baseline/);
  assert.match(grow.stderr, /tests-integration\/one\.test\.js: 1 -> 2/);
  assert.equal(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files['tests-integration/one.test.js'], 1);

  // And the default (enforce) mode fails on that growth, naming both lines.
  const enforce = runLint(['--root', root]);
  assert.equal(enforce.status, 1, ensureMessage(enforce));
  assert.match(enforce.stderr, /tests-integration\/one\.test\.js:3/);
  assert.match(enforce.stderr, /tests-integration\/one\.test\.js:4/);

  const allowed = runLint(['--update-baseline', '--allow-grow', '--root', root]);
  assert.equal(allowed.status, 0, ensureMessage(allowed));
  assert.equal(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files['tests-integration/one.test.js'], 2);
});

test('baseline: a removal lowers the ceiling (shrink-only)', () => {
  const root = makeRoot('shrink');
  writeFixtureFile(root, 'tests-integration/two.test.js', SPANNING_SOURCE);
  assert.equal(runLint(['--update-baseline', '--root', root]).status, 0);
  fs.writeFileSync(path.join(root, 'tests-integration', 'two.test.js'), "'use strict';\n");
  assert.equal(runLint(['--update-baseline', '--root', root]).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'lint', 'real-cli-spawn-baseline.json'), 'utf8')).files, {});
});

test('baseline: an invalid baseline file is a hard error, never a silent pass', () => {
  const root = makeRoot('invalid');
  writeFixtureFile(root, 'tests-integration/three.test.js', SPANNING_SOURCE);
  writeFixtureFile(root, 'lint/real-cli-spawn-baseline.json', '{"version":2,"files":{}}\n');
  const result = runLint(['--root', root]);
  assert.equal(result.status, 1, ensureMessage(result));
  assert.match(result.stderr, /invalid real-cli-spawn baseline/);
});

test('baseline: a stale entry warns (file deleted, or count above current) but never fails', () => {
  const root = makeRoot('stale');
  writeFixtureFile(root, 'tests-integration/gone.test.js', SPANNING_SOURCE);
  writeFixtureFile(root, 'tests-integration/kept.test.js', SPANNING_SOURCE);
  assert.equal(runLint(['--update-baseline', '--root', root]).status, 0);
  const baselinePath = path.join(root, 'lint', 'real-cli-spawn-baseline.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files, {
    'tests-integration/gone.test.js': 1, 'tests-integration/kept.test.js': 1,
  });

  // The file disappears, and the kept file's site is converted away: both ceilings are now
  // stale. Enforce mode still passes -- it only reports that a regen is due.
  fs.rmSync(path.join(root, 'tests-integration', 'gone.test.js'));
  fs.writeFileSync(path.join(root, 'tests-integration', 'kept.test.js'), "'use strict';\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 0, ensureMessage(result));
  assert.match(result.stdout, /WARN stale baseline entry tests-integration\/gone\.test\.js \(1 > 0\): regenerate with --update-baseline in its own commit \(G-6\)/);
  assert.match(result.stdout, /WARN stale baseline entry tests-integration\/kept\.test\.js \(1 > 0\)/);
  assert.match(result.stdout, /\[real-cli-spawn-lint\] OK: 0 pre-existing real-CLI spawn site\(s\) in 0 file\(s\) within baseline, 0 new\./);
});

// ---------------------------------------------------------------------------
// This repository is clean against its committed baseline
// ---------------------------------------------------------------------------

function assertRepositoryWithinBaseline(baseline, enforce, report) {
  const baselineCount = Object.values(baseline.files).reduce((sum, count) => sum + count, 0);
  assert.equal(enforce.status, 0, ensureMessage(enforce));
  // Every site the report names must already be covered by the committed baseline --
  // with its OWN ceiling. Unused budget in a different file grants no authority.
  assert.equal(report.status, 0, ensureMessage(report));
  const reportedFiles = [...report.stdout.matchAll(/^ {2}(\S+):(\d+) /gm)].map((match) => match[1]);
  const counts = new Map();
  for (const file of reportedFiles) counts.set(file, (counts.get(file) || 0) + 1);
  for (const [file, count] of counts) {
    assert.ok(Object.prototype.hasOwnProperty.call(baseline.files, file), `${file} is not in the committed baseline`);
    assert.ok(count <= baseline.files[file], `${file} exceeds its real-CLI spawn ceiling`);
  }
  assert.ok(reportedFiles.length <= baselineCount, 'the report must remain within the committed ceilings');
  // A ratchet is a ceiling, not an equality: the behavior repair lands BEFORE
  // its own separate ledger shrink. Stale-entry warnings remain visible.
  // Enforce and report still have to agree on the actual current tree.
  assert.match(enforce.stdout, new RegExp(
    `\\[real-cli-spawn-lint\\] OK: ${reportedFiles.length} pre-existing real-CLI spawn site\\(s\\) in ${counts.size} file\\(s\\) within baseline, 0 new\\.`,
  ));
}

test('repository verifier admits shrink-only ledger lag between isolated baseline commits', () => {
  const baseline = { version: 1, files: { 'tests/a.test.js': 1, 'tests/b.test.js': 2, 'tests/gone.test.js': 1 } };
  const enforce = { status: 0, stderr: '', stdout:
    '[real-cli-spawn-lint] WARN stale baseline entry tests/b.test.js (2 > 1): regenerate in its own commit\n' +
    '[real-cli-spawn-lint] OK: 2 pre-existing real-CLI spawn site(s) in 2 file(s) within baseline, 0 new.\n' };
  const report = { status: 0, stderr: '', stdout: '  tests/a.test.js:3 spawn(...)\n  tests/b.test.js:3 spawn(...)\n' };
  assertRepositoryWithinBaseline(baseline, enforce, report);
});

test('repository verifier rejects per-file growth even when aggregate counts are unchanged', () => {
  const baseline = { version: 1, files: { 'tests/a.test.js': 1, 'tests/b.test.js': 2 } };
  // Independent guard: even a bogus zero-exit enforcer cannot launder a report
  // that exceeds a file's ceiling by borrowing another file's unused budget.
  const enforce = { status: 0, stderr: '', stdout:
    '[real-cli-spawn-lint] OK: 3 pre-existing real-CLI spawn site(s) in 2 file(s) within baseline, 0 new.\n' };
  const report = { status: 0, stderr: '', stdout:
    '  tests/a.test.js:3 spawn(...)\n  tests/a.test.js:4 spawn(...)\n  tests/b.test.js:3 spawn(...)\n' };
  assert.throws(() => assertRepositoryWithinBaseline(baseline, enforce, report), /exceeds its real-CLI spawn ceiling/);
});

test('repository verifier rejects an undeclared file even when aggregate counts fit', () => {
  const baseline = { version: 1, files: { 'tests/a.test.js': 2 } };
  const enforce = { status: 0, stderr: '', stdout:
    '[real-cli-spawn-lint] OK: 1 pre-existing real-CLI spawn site(s) in 1 file(s) within baseline, 0 new.\n' };
  const report = { status: 0, stderr: '', stdout: '  tests/undeclared.test.js:3 spawn(...)\n' };
  assert.throws(() => assertRepositoryWithinBaseline(baseline, enforce, report), /is not in the committed baseline/);
});

test('repository verifier refuses a vacuous report that disagrees with enforcement', () => {
  const baseline = { version: 1, files: { 'tests/a.test.js': 1 } };
  const enforce = { status: 0, stderr: '', stdout:
    '[real-cli-spawn-lint] OK: 1 pre-existing real-CLI spawn site(s) in 1 file(s) within baseline, 0 new.\n' };
  const report = { status: 0, stderr: '', stdout: '' };
  assert.throws(() => assertRepositoryWithinBaseline(baseline, enforce, report), { code: 'ERR_ASSERTION' });
});

test('the lint passes on this repository with the committed baseline', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'lint', 'real-cli-spawn-baseline.json'), 'utf8'));
  assertRepositoryWithinBaseline(baseline, runLint([]), runLint(['--report']));
});
