'use strict';

// THE READINESS CLI AS A CHILD PROCESS (program ruling v36, "yes readiness"). A child-process test
// lives in tests-integration/ -- that is a house rule, not a preference -- and its job is the two
// things the unit file cannot see: the EXIT CODE and the REFUSAL NAMING on stderr.
//
// DETERMINISM ACROSS LAYOUTS. Condition (a) is driven entirely by an INVENTED commit id, never by
// this checkout's own history: the OSS export is a fresh single-commit work tree, so a test that asked
// about a real must-do commit would be green here and red there. Every case below therefore fixes
// `--sha` itself, and (a) is deliberately NOT ESTABLISHED throughout -- which is also the fail-closed
// behaviour being pinned: the check refuses rather than guessing. The ready path (exit 0) is covered
// in-process by tests/brand-window-readiness.test.js.
//
// HOME is a temp dir, the record files are written under os.tmpdir(), and no live data home
// is read. process.env is never mutated -- the child gets its own env object.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The layout's own names: the project directory comes from the layout table, the script from a
// RELATIVE module specifier (the export rewrites module specifiers; it does not rewrite a
// `path.join(__dirname, '..', ...)` literal, which is the trap tools/layout-literal-lint.js exists for).
const { resolveRepoRoot } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const REPO_ROOT = resolveRepoRoot(__dirname);
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const SCRIPT = require.resolve('../bin/brand-window-readiness.js');

// Invented ids only: a 40-hex commit id that exists in no repository, and its 12-char abbreviation.
const INVENTED_SHA = 'c'.repeat(40);
const SHORT_SHA = INVENTED_SHA.slice(0, 12);
const TOOL = 'brand-window-readiness';

let scratch;
test.before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-window-readiness-')); });
test.after(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

/** Run the CLI as a child process. `env` is built fresh; the real environment is never mutated. */
function run(args) {
  const home = path.join(scratch, 'home');
  fs.mkdirSync(home, { recursive: true });
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH || '', HOME: home },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** The JSON report on stdout (`--json`), parsed. */
function runJson(args) {
  const { status, stdout, stderr } = run(['--json', ...args]);
  return { status, stderr, report: JSON.parse(stdout) };
}

/** One condition row from a `--json` report, by id. */
function row(report, id) {
  const found = report.conditions.find((entry) => entry.id === id);
  assert.ok(found, `condition ${id} is always present`);
  return found;
}

function writeRecord(name, payload) {
  const file = path.join(scratch, name);
  fs.writeFileSync(file, `${JSON.stringify(payload)}\n`);
  return file;
}

test('the script resolves inside this project\'s own directory in either layout', () => {
  assert.equal(SCRIPT, path.join(REPO_ROOT, CTM_DIR, path.basename(path.dirname(SCRIPT)), path.basename(SCRIPT)));
  assert.ok(SCRIPT.startsWith(`${path.join(REPO_ROOT, CTM_DIR)}${path.sep}`), `${SCRIPT} lives under ${CTM_DIR}`);
});

test('--help prints the exit-code table on stdout and exits 0', () => {
  const { status, stdout } = run(['--help']);
  assert.equal(status, 0);
  assert.match(stdout, /exit: 0 ready \| 1 refused \(failed or unestablished\) \| 2 usage \/ bad input/);
});

test('an unknown flag is a usage error: exit 2, usage on stderr', () => {
  const { status, stdout, stderr } = run(['--bogus']);
  assert.equal(status, 2);
  assert.equal(stdout, '');
  assert.match(stderr, /unknown argument --bogus/);
  assert.match(stderr, /exit: 0 ready \| 1 refused/);
});

test('--total without --count is bad input: exit 2', () => {
  const { status, stderr } = run(['--total', '5']);
  assert.equal(status, 2);
  assert.match(stderr, /--total needs --count/);
});

test('a 12-char build sha refuses by name: exit 1, a_build NOT ESTABLISHED, never compared', () => {
  const { status, stdout, stderr } = run(['--repo', REPO_ROOT, '--sha', SHORT_SHA, '--peers', '', '--count', '1']);
  assert.equal(status, 1);
  assert.match(stdout, new RegExp(`^${TOOL}: REFUSED$`, 'm'));
  assert.match(stdout, /^ {2}a_build: NOT ESTABLISHED$/m);
  assert.match(stderr, /^refused: a_build: this machine: the running build sha /m);
  assert.match(stderr, /40-hex commit id/);
});

test('a commit id this object store does not hold is NOT ESTABLISHED: exit 1, naming the commit', () => {
  const { status, stdout, stderr } = run(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', '', '--count', '1']);
  assert.equal(status, 1);
  assert.match(stdout, /^ {2}a_build: NOT ESTABLISHED$/m);
  assert.match(stdout, /^ {2}b_peers: pass \(no peers configured\)$/m);
  assert.match(stdout, /^ {2}c_rowcount: pass$/m);
  assert.match(stderr, /^refused: a_build: this machine \(/m);
});

test('a peer behind the pool refuses naming THAT PEER: exit 1, b_peers FAIL', () => {
  const { status, stdout, stderr } = run(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', 'node-a=113,node-b=112', '--count', '1']);
  assert.equal(status, 1);
  assert.match(stdout, /^ {2}b_peers: FAIL$/m);
  assert.match(stderr, /^refused: b_peers: node-b: peer 'node-b' reports brain migration 112; every peer must report 113/m);
  // The peer that IS current is not named -- only the failing one is.
  assert.doesNotMatch(stderr, /^refused: b_peers: node-a:/m);
});

test('a peer whose level cannot be read refuses by name and is NOT ESTABLISHED: exit 1', () => {
  const { status, stdout, stderr } = run(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', 'node-a=unknown', '--count', '1']);
  assert.equal(status, 1);
  assert.match(stdout, /^ {2}b_peers: NOT ESTABLISHED$/m);
  assert.match(stderr, /^refused: b_peers: node-a: could not read the migration level of peer 'node-a'/m);
});

test('zero configured peers passes vacuously, by name: exit 0 for (b), with (a) still gating', () => {
  const { status, report } = runJson(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', '', '--count', '1']);
  assert.equal(status, 1, '(a) is not established in this fixture, so the whole check still refuses');
  const peers = row(report, 'b_peers');
  assert.equal(peers.ok, true);
  assert.equal(peers.established, true);
  assert.equal(peers.detail.vacuous, true);
  assert.deepEqual(peers.refusals, []);
});

test('above 1,000,000 rows with no re-measure record refuses, naming the path: exit 1', () => {
  const missing = path.join(scratch, 'never-written.json');
  const { status, stdout, stderr } = run(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', '', '--count', '1200000', '--total', '1500000', '--record', missing]);
  assert.equal(status, 1);
  assert.match(stdout, /^ {2}c_rowcount: FAIL$/m);
  assert.match(stderr, /^refused: c_rowcount: this machine: 1200000 memories rows exceeds 1000000/m);
  assert.ok(stderr.includes(missing), 'the refusal names the record path it looked for');
});

test('a re-measure record that does not cover the count refuses as stale: exit 1', () => {
  const file = writeRecord('stale.json', { at: '2026-11-16T00:00:00Z', rows: 100, worstMs: 10, verdict: 'ok' });
  const { status, report } = runJson(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', '', '--count', '1200000', '--record', file]);
  assert.equal(status, 1);
  const rows = row(report, 'c_rowcount');
  assert.equal(rows.established, true);
  assert.equal(rows.refusals[0].code, 'remeasure_stale');
});

test('a re-measure record whose worstMs is above 250 ms refuses as slow: exit 1', () => {
  const file = writeRecord('slow.json', { at: '2026-11-16T00:00:00Z', rows: 1200000, worstMs: 900, verdict: 'slow' });
  const { status, report } = runJson(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', '', '--count', '1200000', '--record', file]);
  assert.equal(status, 1);
  assert.equal(row(report, 'c_rowcount').refusals[0].code, 'remeasure_slow');
});

test('a re-measure record that covers the count and measures fast passes (c), leaving (a) the only refusal', () => {
  const file = writeRecord('ok.json', { at: '2026-11-16T00:00:00Z', rows: 1500000, worstMs: 200, verdict: 'ok' });
  const { status, report } = runJson(['--repo', REPO_ROOT, '--sha', INVENTED_SHA, '--peers', 'node-a=113', '--count', '1200000', '--total', '1500000', '--record', file]);
  assert.equal(status, 1);
  assert.equal(row(report, 'c_rowcount').established, true);
  assert.equal(row(report, 'c_rowcount').ok, true);
  assert.equal(row(report, 'b_peers').ok, true);
  assert.equal(row(report, 'a_build').established, false);
  assert.deepEqual(report.conditions.map((entry) => entry.id), ['a_build', 'b_peers', 'c_rowcount']);
});

test('the JSON report is the module\'s own object: ok, three rows, refusals carrying code + subject', () => {
  const { report } = runJson(['--repo', REPO_ROOT, '--sha', SHORT_SHA, '--peers', 'node-a=112', '--count', '1']);
  assert.equal(typeof report.ok, 'boolean');
  assert.equal(report.ok, false);
  for (const entry of report.conditions) {
    assert.equal(typeof entry.established, 'boolean');
    assert.equal(typeof entry.ok, 'boolean');
    assert.ok(Array.isArray(entry.refusals));
    for (const refusal of entry.refusals) {
      assert.equal(typeof refusal.code, 'string');
      assert.equal(typeof refusal.subject, 'string');
      assert.equal(typeof refusal.reason, 'string');
    }
  }
  assert.equal(report.conditions.every((entry) => entry.established === true || entry.ok === false), true);
});
