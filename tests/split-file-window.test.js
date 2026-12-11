'use strict';

// The `window` command: the conflict-window check the landing queue reads before a split is submitted.
// `window <file>` lists the local branches whose diff against their merge-base with `main` touches
// the file, consistent with `git for-each-ref` + `git diff --numstat` run by hand.
//
// The fixture is a temp git repo under the platform temp dir — nothing in this repo is read or written
// and no test depends on the branches this checkout happens to carry.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { runWindow, parseSince } = require('../tools/split-file/window.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-window-test-'));
const REPO = path.join(ROOT, 'repo');
const DAY_MS = 24 * 60 * 60 * 1000;

const MOD_V1 = [
  "'use strict';",
  'function alpha() {',
  '  return 1;',
  '}',
  '',
  'module.exports = { alpha };',
  '',
].join('\n');

function git(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, ...options.env },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function write(rel, text) {
  const target = path.join(REPO, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function commit(message, date) {
  git(['add', '-A']);
  const env = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {};
  git(['commit', '-q', '-m', message], { env });
}

// runWindow writes its report to stdout and its errors to stderr; capture both so the harness only sees TAP.
function capture(fn) {
  const out = [];
  const err = [];
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    return { result: fn(), out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

function window(args) {
  return capture(() => runWindow(args, { cwd: REPO }));
}

test.before(() => {
  fs.mkdirSync(REPO);
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'window@example.invalid']);
  git(['config', 'user.name', 'window fixture']);
  write('lib/mod.js', MOD_V1);
  write('lib/other.js', "'use strict';\nmodule.exports = 1;\n");
  commit('init');

  // `merged` sits on the history main already carries: an ancestor, so it is not an open window.
  git(['branch', 'merged']);

  git(['checkout', '-q', '-b', 'six']);
  write('lib/mod.js', `${MOD_V1}${['six-1', 'six-2', 'six-3', 'six-4', 'six-5', 'six-6'].map((line) => `${line}\n`).join('')}`);
  commit('six: six added lines');

  git(['checkout', '-q', 'main']);
  git(['checkout', '-q', '-b', 'two']);
  write('lib/mod.js', `${MOD_V1}two-1\ntwo-2\n`);
  commit('two: two added lines');

  git(['checkout', '-q', 'main']);
  git(['checkout', '-q', '-b', 'otherfile']);
  write('lib/other.js', "'use strict';\nmodule.exports = 2;\n// touched\n");
  commit('otherfile: touches lib/other.js only');

  git(['checkout', '-q', 'main']);
  git(['checkout', '-q', '-b', 'stale']);
  write('lib/mod.js', `${MOD_V1}stale-1\nstale-2\nstale-3\n`);
  commit('stale: three added lines thirty days ago', new Date(Date.now() - 30 * DAY_MS).toISOString());

  git(['checkout', '-q', 'main']);
});

test.after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('window lists only the branches newer than --since whose diff touches the file, biggest first', () => {
  const { result, out, err } = window(['lib/mod.js']);
  assert.equal(err, '');
  assert.equal(out, [
    'window: lib/mod.js branches=2',
    '  six +6/-0',
    '  two +2/-0',
    '',
  ].join('\n'));
  assert.equal(result.code, 0);
  assert.equal(result.branches, 2);
});

test('the report matches git for-each-ref and git diff --numstat run by hand', () => {
  // The same commands, run directly rather than through the module.
  const cutoff = Date.now() - 7 * DAY_MS;
  const rows = git(['for-each-ref', '--format=%(refname:short) %(committerdate:unix)', 'refs/heads'])
    .split('\n').filter((line) => line.length > 0)
    .map((line) => line.split(' '))
    .filter(([, unix]) => Number(unix) * 1000 >= cutoff);
  const hand = [];
  for (const [branch] of rows) {
    const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', branch, 'main'], { cwd: REPO });
    if (ancestor.status === 0) continue;
    const mergeBase = git(['merge-base', 'main', branch]).trim();
    const numstat = git(['diff', '--numstat', mergeBase, branch, '--', 'lib/mod.js']).trim();
    if (numstat.length === 0) continue;
    const [added, deleted] = numstat.split('\t');
    hand.push({ branch, lines: Number(added) + Number(deleted), text: `  ${branch} +${added}/-${deleted}` });
  }
  hand.sort((left, right) => right.lines - left.lines || left.branch.localeCompare(right.branch));

  const { out } = window(['lib/mod.js']);
  assert.deepEqual(out.split('\n').slice(1, -1), hand.map((row) => row.text));
  assert.equal(out.split('\n')[0], `window: lib/mod.js branches=${hand.length}`);
});

test('--require-empty exits 3 while the window is open and 0 when it is empty', () => {
  const open = window(['lib/mod.js', '--require-empty']);
  assert.equal(open.result.code, 3);
  assert.match(open.out, /^window: lib\/mod\.js branches=2\n/);

  const closed = window(['lib/untouched.js', '--require-empty']);
  assert.equal(closed.result.code, 0);
  assert.equal(closed.out, 'window: lib/untouched.js branches=0\n');
});

test('--since widens the window over a branch whose tip commit is older than the default', () => {
  const wide = window(['lib/mod.js', '--since', '5w']);
  assert.equal(wide.result.code, 0);
  assert.deepEqual(wide.out.split('\n').slice(1, -1), ['  six +6/-0', '  stale +3/-0', '  two +2/-0']);
  assert.match(wide.out, /^window: lib\/mod\.js branches=3\n/);

  const narrow = window(['lib/mod.js', '--since', '1d']);
  assert.equal(narrow.out, 'window: lib/mod.js branches=2\n  six +6/-0\n  two +2/-0\n');
});

test('a branch that does not touch the file never opens the window', () => {
  const { out, result } = window(['lib/other.js']);
  assert.equal(out, 'window: lib/other.js branches=1\n  otherfile +2/-1\n');
  assert.equal(result.code, 0);
});

test('usage errors exit 2 with a message on stderr', () => {
  const missing = window([]);
  assert.equal(missing.result.code, 2);
  assert.match(missing.err, /usage: node tools\/split-file\.js window/);

  const badSince = window(['lib/mod.js', '--since', 'last week']);
  assert.equal(badSince.result.code, 2);
  assert.match(badSince.err, /cannot parse --since last week/);

  const unknown = window(['lib/mod.js', '--nope']);
  assert.equal(unknown.result.code, 2);
  assert.match(unknown.err, /unknown option --nope/);
});

test('parseSince reads the unit suffixes the CLI documents', () => {
  assert.equal(parseSince('90s'), 90_000);
  assert.equal(parseSince('30m'), 30 * 60_000);
  assert.equal(parseSince('12h'), 12 * 3_600_000);
  assert.equal(parseSince('7d'), 7 * 86_400_000);
  assert.equal(parseSince('2w'), 2 * 7 * 86_400_000);
  assert.equal(parseSince('45'), 45_000);
  assert.equal(parseSince(' 7d '), 7 * 86_400_000);
  assert.equal(parseSince('7 days'), null);
  assert.equal(parseSince(''), null);
});
