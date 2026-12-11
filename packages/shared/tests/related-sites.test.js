'use strict';

// packages/shared/tests/related-sites.test.js — acceptance tests.
// Temp git repos are created under os.tmpdir() by the test itself; fixtures are synthetic
// Python/JS/Go files written here. The real git runner is built from child_process.execFile in
// THIS file only. No benchmark repository is read.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const {
  computeRelatedSites,
  parseUnifiedDiff,
  enclosingSymbol,
  distinctiveTokens,
  isTestPath,
  CONSTANTS,
} = require('../related-sites');

const MODULE_PATH = path.join(__dirname, '..', 'related-sites.js');

// ---- temp repo + runners ------------------------------------------------------------------

const roots = [];
after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }); });

function makeRepo(label) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `related-sites-${label}-`)));
  roots.push(dir);
  execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 't@t'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 't'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false'], { stdio: 'ignore' });
  return dir;
}

function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function gitCommit(dir, msg) {
  execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', msg || 'c'], { stdio: 'ignore' });
}

// real async runner built on execFile; counts calls
function realRunner() {
  const calls = [];
  const run = (args, { cwd, timeoutMs }) => new Promise((resolve, reject) => {
    calls.push(args.slice());
    execFile('git', ['-C', cwd, '--no-optional-locks', ...args],
      { cwd, timeout: timeoutMs || 5000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          if (typeof err.code === 'number') return resolve({ code: err.code, stdout: stdout || '' });
          return reject(err);
        }
        resolve({ code: 0, stdout: stdout || '' });
      });
  });
  return { run, calls };
}

function realReadFile(p) { return fs.promises.readFile(p, 'utf8'); }

async function runEngine(dir, extra) {
  const { run, calls } = realRunner();
  const res = await computeRelatedSites({
    cwd: dir,
    run,
    readFile: realReadFile,
    ...(extra || {}),
  });
  return { res, calls };
}

function siteFor(res, p) { return res.sites.find((s) => s.path === p); }

// ---- same_name_def ----------------------------------------------------------------

test('a twin method in another module is listed as same_name_def', async () => {
  const dir = makeRepo('a0a');
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 1\n');
  write(dir, 'pkg/b_reverse.py', 'class B:\n    def get_items(self):\n        return 2\n');
  gitCommit(dir, 'init');
  // change only a.py's method body
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 111\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const site = siteFor(res, 'pkg/b_reverse.py');
  assert.ok(site, `expected b_reverse.py in ${JSON.stringify(res.sites)}`);
  assert.equal(site.relation, 'same_name_def');
  assert.equal(site.via, 'get_items');
  assert.equal(site.line, 2);
});

// ---- correction: a change never lists its own definition -----------------------------------

test('a body-only change lists the twin but not the changed file\'s own def line', async () => {
  const dir = makeRepo('self1');
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 1\n');
  write(dir, 'pkg/b_reverse.py', 'class B:\n    def get_items(self):\n        return 2\n');
  gitCommit(dir, 'init');
  // change only the body of A.get_items; its `def get_items(self):` line is untouched
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 111\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(siteFor(res, 'pkg/b_reverse.py'), JSON.stringify(res.sites));
  assert.ok(!res.sites.some((s) => s.path === 'pkg/a.py' && s.line === 2),
    `pkg/a.py:2 (the changed def line) must not be listed: ${JSON.stringify(res.sites)}`);
  assert.ok(!res.sites.some((s) => s.path === 'pkg/a.py'),
    `pkg/a.py must not be listed at all: ${JSON.stringify(res.sites)}`);
});

test('a second same-name definition in the changed file is still listed', async () => {
  const dir = makeRepo('self2');
  const base = 'class A:\n    def get_items(self):\n        return 1\n\n\nclass B:\n    def get_items(self):\n        return 2\n';
  write(dir, 'pkg/a.py', base);
  gitCommit(dir, 'init');
  // change only A.get_items' body; B.get_items (line 7) is a different definition in the same file
  write(dir, 'pkg/a.py', base.replace('return 1', 'return 111'));

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(!res.sites.some((s) => s.path === 'pkg/a.py' && s.line === 2),
    `own origin def line 2 must not be listed: ${JSON.stringify(res.sites)}`);
  const second = res.sites.find((s) => s.path === 'pkg/a.py' && s.line === 7);
  assert.ok(second, `second definition pkg/a.py:7 expected: ${JSON.stringify(res.sites)}`);
  assert.equal(second.relation, 'same_name_def');
  assert.equal(second.via, 'get_items');
});

// ---- shared_token ------------------------------------------------------------------

test('a rare string literal shared across files is listed as shared_token; df>8 lists nothing', async () => {
  const dir = makeRepo('a0b');
  write(dir, 'src/x.js', 'const a = 1;\n');
  write(dir, 'src/y.js', 'const mark = "widget_coalescer_v2";\n');
  write(dir, 'lib/z.js', 'function f() { return "widget_coalescer_v2"; }\n');
  gitCommit(dir, 'init');
  write(dir, 'src/x.js', 'const a = 1;\nconst b = "widget_coalescer_v2";\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const y = siteFor(res, 'src/y.js');
  const z = siteFor(res, 'lib/z.js');
  assert.ok(y && z, JSON.stringify(res.sites));
  assert.equal(y.relation, 'shared_token');
  assert.equal(z.relation, 'shared_token');
  assert.equal(y.via, 'widget_coalescer_v2');

  // df > RARE_DF_MAX (8): a token in 9 files contributes nothing
  const dir2 = makeRepo('a0b9');
  write(dir2, 'main.py', 'x = 1\n');
  for (let i = 0; i < 8; i++) write(dir2, `m${i}.py`, 'common_rare_token = 1\n');
  gitCommit(dir2, 'init');
  write(dir2, 'main.py', 'x = 1\ncommon_rare_token = 2\n');
  const { res: res2 } = await runEngine(dir2);
  assert.equal(res2.ok, true, JSON.stringify(res2));
  assert.equal(res2.sites.length, 0, `expected no sites, got ${JSON.stringify(res2.sites)}`);
});

// ---- relation caller (implemented but not named by an AC) ----------------------------------

test('caller: a call site outside the diff is listed; a name over CALLER_REFS_MAX is gated out', async () => {
  const dir = makeRepo('caller');
  write(dir, 'lib/api.py', 'def compute_metric(self):\n    return 1\n');
  write(dir, 'app/use.py', 'def go():\n    return compute_metric()\n');
  write(dir, 'lib/common.py', 'def common_name(self):\n    return 2\n');
  let refs = 'def uses():\n';
  for (let i = 0; i < 25; i++) refs += `    x${i} = common_name()\n`;
  write(dir, 'app/many.py', refs);
  gitCommit(dir, 'init');
  write(dir, 'lib/api.py', 'def compute_metric(self):\n    return 999\n');
  write(dir, 'lib/common.py', 'def common_name(self):\n    return 222\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const use = siteFor(res, 'app/use.py');
  assert.ok(use, JSON.stringify(res.sites));
  assert.equal(use.relation, 'caller');
  assert.equal(use.via, 'compute_metric');
  // 26 whole-repo refs > CALLER_REFS_MAX (20) -> no caller site via common_name
  assert.ok(!res.sites.some((s) => s.via === 'common_name' && s.relation === 'caller'),
    JSON.stringify(res.sites));
});

test('paths with spaces and non-ASCII characters are parsed and listed', async () => {
  const dir = makeRepo('names');
  write(dir, 'src/entrée.py', 'z = 1\n');
  write(dir, 'space dir/odd file.py', 'marker = "rare_names_token"\n');
  gitCommit(dir, 'init');
  write(dir, 'src/entrée.py', 'z = 1\nw = "rare_names_token"\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const site = siteFor(res, 'space dir/odd file.py');
  assert.ok(site, JSON.stringify(res.sites));
  assert.equal(site.relation, 'shared_token');
  assert.equal(site.via, 'rare_names_token');
});

// ---- Test paths never listed; diff lines never listed ------------------------------

test('test paths of every pattern are never listed, and diff lines are never listed', async () => {
  const dir = makeRepo('a0c');
  const body = 'def shared_thing(self):\n    return 1\n';
  write(dir, 'src/impl.py', `class Impl:\n    ${body}`);
  write(dir, 'tests/test_impl.py', `class T:\n    ${body}`);
  write(dir, 'testing/test_more.py', `class T2:\n    ${body}`);
  write(dir, 'spec/spec_impl.py', `class T3:\n    ${body}`);
  write(dir, '__tests__/x.py', `class T4:\n    ${body}`);
  write(dir, 'test_top.py', `class T5:\n    ${body}`);
  write(dir, 'pkg/x_test.go', 'package p\nfunc shared_thing() {}\n');
  write(dir, 'src/thing.test.js', 'function shared_thing() {}\n');
  write(dir, 'src/thing.spec.js', 'function shared_thing() {}\n');
  gitCommit(dir, 'init');
  // change src/impl.py: body line only
  write(dir, 'src/impl.py', 'class Impl:\n    def shared_thing(self):\n        return 222\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  for (const s of res.sites) {
    assert.equal(isTestPath(s.path), false, `test path listed: ${s.path}`);
  }
  // the changed line (src/impl.py:3) must not be listed
  assert.ok(!res.sites.some((s) => s.path === 'src/impl.py' && s.line === 3),
    JSON.stringify(res.sites));
});

// ---- Untracked files count as added; NUL / oversize skipped -------------------------

test('an untracked new file counts as added; NUL and oversize files are skipped', async () => {
  const dir = makeRepo('a0d');
  write(dir, 'keep.py', 'class K:\n    def untracked_marker_fn(self):\n        return 0\n');
  gitCommit(dir, 'init');
  // untracked file defines a name that also exists (unchanged) in keep.py -> keep.py is a site
  write(dir, 'brand_new.py', 'class N:\n    def untracked_marker_fn(self):\n        return 1\n');
  // a NUL-containing untracked file must be skipped
  fs.writeFileSync(path.join(dir, 'binary_blob.py'), Buffer.from('def nul_marker_fn():\0\n', 'utf8'));
  // an oversize untracked file must be skipped
  write(dir, 'huge.py', 'huge_marker_fn = 1\n'.repeat(20000)); // > 256 KiB

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const keep = siteFor(res, 'keep.py');
  assert.ok(keep, JSON.stringify(res.sites));
  assert.equal(keep.relation, 'same_name_def');
  assert.equal(keep.via, 'untracked_marker_fn');
  // markers from skipped files must not appear
  assert.ok(!res.sites.some((s) => s.via === 'nul_marker_fn' || s.via === 'huge_marker_fn'),
    JSON.stringify(res.sites));
});

// ---- Refusals, never rejects --------------------------------------------------------

test('not_git, no_changes, git_failed and budget_exceeded each refuse without rejecting', async () => {
  // not_git: rev-parse non-zero
  const notGitRun = async () => ({ code: 128, stdout: '' });
  let r = await computeRelatedSites({ cwd: '/nope', run: notGitRun, readFile: async () => '' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_git');

  // no_changes: real repo, clean
  const dirClean = makeRepo('a0e-clean');
  write(dirClean, 'a.py', 'x = 1\n');
  gitCommit(dirClean, 'init');
  const clean = await runEngine(dirClean);
  assert.equal(clean.res.ok, false);
  assert.equal(clean.res.reason, 'no_changes');

  // git_failed: runner rejects after rev-parse succeeds
  let n = 0;
  const rejectRun = async () => {
    n += 1;
    if (n === 1) return { code: 0, stdout: 'true\n' };
    throw new Error('boom');
  };
  r = await computeRelatedSites({ cwd: dirClean, run: rejectRun, readFile: realReadFile });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'git_failed');

  // budget_exceeded: fake clock advanced past the budget by the runner
  let t = 0;
  const slowRun = async () => { t += 30000; return { code: 0, stdout: 'true\n' }; };
  r = await computeRelatedSites({
    cwd: dirClean, run: slowRun, readFile: realReadFile, now: () => t,
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'budget_exceeded');

  // bad_input: missing run
  r = await computeRelatedSites({ cwd: dirClean, readFile: realReadFile });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_input');
});

// ---- C2: an output overflow is a skip, never a fatal run ------

test('C2: an overflow on a per-token grep skips that token; the run stays ok and other candidates remain', async () => {
  const dir = makeRepo('overflow-grep');
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 1\n');
  write(dir, 'pkg/b_reverse.py', 'class B:\n    def get_items(self):\n        return 2\n');
  write(dir, 'src/twin.py', 'twin_value = overflow_token_zzz\n');
  gitCommit(dir, 'init');
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 1\n        alias = overflow_token_zzz\n');

  // Control: with the real runner the shared token is a site (df=2, both outside the changed file).
  const control = await runEngine(dir);
  assert.equal(control.res.ok, true, JSON.stringify(control.res));
  assert.ok(siteFor(control.res, 'src/twin.py'),
    `control must list the shared token: ${JSON.stringify(control.res.sites)}`);

  // The grep for that token overflows -> the engine skips it; the same_name_def twin is still listed.
  const { run } = realRunner();
  const overflowing = (args, opts) => (
    args.includes('grep') && args[args.length - 1] === 'overflow_token_zzz'
      ? Promise.resolve({ code: null, stdout: '', overflow: true })
      : run(args, opts));
  const res = await computeRelatedSites({ cwd: dir, run: overflowing, readFile: realReadFile });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(siteFor(res, 'pkg/b_reverse.py'), `twin must still be listed: ${JSON.stringify(res.sites)}`);
  assert.ok(!siteFor(res, 'src/twin.py'), `overflowed token must not list its file: ${JSON.stringify(res.sites)}`);
});

test('C2: an overflow on a call whose full output is needed (diff / ls-files / rev-parse) refuses budget_exceeded', async () => {
  const dir = makeRepo('overflow-needed');
  write(dir, 'a.py', 'x = 1\n');
  gitCommit(dir, 'init');
  write(dir, 'a.py', 'x = 2\n');

  const { run } = realRunner();
  for (const sub of ['diff', 'ls-files', 'rev-parse']) {
    const runOverflow = (args, opts) => (
      args.includes(sub) ? Promise.resolve({ code: null, stdout: '', overflow: true }) : run(args, opts));
    const res = await computeRelatedSites({ cwd: dir, run: runOverflow, readFile: realReadFile });
    assert.equal(res.ok, false, `${sub}: ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'budget_exceeded', sub);
  }
});

// ---- Bounds, determinism, call cap --------------------------------------------------

test('at most 12 sites, deterministic order, at most 40 git calls', async () => {
  const dir = makeRepo('a0f');
  // Changed this fixture: same_name_def is now SUPPRESSED for a name defined in more than
  // RARE_DF_MAX non-test files, so the old 20-same-name fixture can no longer produce > MAX_SITES
  // sites. Rare shared tokens still do: three tokens, each in <= RARE_DF_MAX files INCLUDING the
  // changed one (df 8/8/7), give 20 candidate files. Every assertion below is unchanged.
  let n = 0;
  for (const [k, count] of [[0, 7], [1, 7], [2, 6]]) {
    for (let i = 0; i < count; i += 1) write(dir, `mod${n += 1}.py`, `shard_token_${k} = 1\n`);
  }
  gitCommit(dir, 'init');
  write(dir, 'mod0.py', 'x = 0\ns0 = shard_token_0\ns1 = shard_token_1\ns2 = shard_token_2\n');

  const first = await runEngine(dir);
  assert.equal(first.res.ok, true, JSON.stringify(first.res));
  assert.ok(first.res.sites.length <= CONSTANTS.MAX_SITES, String(first.res.sites.length));
  assert.equal(first.res.truncated, true);
  assert.ok(first.calls.length <= 40, `calls=${first.calls.length}`);

  const second = await runEngine(dir);
  assert.equal(JSON.stringify(first.res.sites), JSON.stringify(second.res.sites));
});

// ---- Purity -------------------------------------------------------------------------

test('the module requires neither child_process nor fs', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.doesNotMatch(src, /require\(\s*['"](?:node:)?child_process['"]\s*\)/);
  assert.doesNotMatch(src, /require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/);
});

test('the module owns no timer (no setTimeout/setInterval surface)', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.doesNotMatch(src, /\bsetTimeout\b/);
  assert.doesNotMatch(src, /\bsetInterval\b/);
});

// ---- meta: abuse inputs ----------------------------------------------------------------

test('meta-abuse: 5000 added lines / 3000 identifiers stay within 40 git calls; a hanging runner still returns', async () => {
  const dir = makeRepo('abuse');
  write(dir, 'base.py', 'x = 0\n');
  gitCommit(dir, 'init');
  const parts = [];
  for (let i = 0; i < 3000; i++) parts.push(`identifier_${i} = ${i}`);
  for (let i = 0; i < 2000; i++) parts.push(`# filler line ${i}`);
  write(dir, 'base.py', `x = 0\n${parts.join('\n')}\n`);

  const { res, calls } = await runEngine(dir);
  assert.ok(res.ok === true || res.ok === false);
  assert.ok(calls.length <= 40, `calls=${calls.length}`);

  // A runner that HONOURS the injected per-call timeout: it advances the fake clock past the
  // budget and rejects (exactly what execFile does on its `timeout`). The engine owns no timer;
  // its post-call budget check must map the rejection to budget_exceeded, and it must never reject.
  let t = 0;
  let sawTimeout = null;
  let sawCwd = null;
  const timingOut = (args, opts) => {
    sawTimeout = opts && opts.timeoutMs;
    sawCwd = opts && opts.cwd;
    t += 60000; // past BUDGET_MS
    return Promise.reject(new Error('git call timed out (runner-side)'));
  };
  let threw = null;
  let out;
  try {
    out = await computeRelatedSites({ cwd: dir, run: timingOut, readFile: realReadFile, now: () => t });
  } catch (e) { threw = e; }
  assert.equal(threw, null);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'budget_exceeded');
  // the engine hands the per-call timeout (and cwd) to the runner rather than timing it itself
  assert.equal(sawTimeout, CONSTANTS.GIT_TIMEOUT_MS);
  assert.equal(sawCwd, dir);
});

// ---- meta: concurrency -----------------------------------------------------------------

test('meta-concurrency: 8 parallel calls on one repo return identical results', async () => {
  const dir = makeRepo('conc');
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 1\n');
  write(dir, 'pkg/b_reverse.py', 'class B:\n    def get_items(self):\n        return 2\n');
  write(dir, 'src/y.js', 'const mark = "widget_coalescer_v2";\n');
  write(dir, 'src/z.js', 'function f() { return "widget_coalescer_v2"; }\n');
  gitCommit(dir, 'init');
  write(dir, 'pkg/a.py', 'class A:\n    def get_items(self):\n        return 111\n');

  const runs = [];
  for (let i = 0; i < 8; i++) runs.push(runEngine(dir));
  const results = await Promise.all(runs);
  const first = JSON.stringify(results[0].res.sites);
  for (const r of results) {
    assert.equal(r.res.ok, true, JSON.stringify(r.res));
    assert.equal(JSON.stringify(r.res.sites), first);
  }
});

// ---- unlisted shapes (pure helpers) --------------------------------------------------------

test('parseUnifiedDiff: -U0 hunks expose path, starts, counts and added/removed lines', () => {
  const diff = [
    'diff --git a/a.py b/a.py',
    'index 111..222 100644',
    '--- a/a.py',
    '+++ b/a.py',
    '@@ -2,2 +2,3 @@',
    '-old1',
    '-old2',
    '+new1',
    '+new2',
    '+new3',
    'diff --git a/b.py b/b.py',
    '--- a/b.py',
    '+++ b/b.py',
    '@@ -5 +6 @@',
    '-gone',
    '+added',
  ].join('\n');
  const hunks = parseUnifiedDiff(diff);
  assert.equal(hunks.length, 2);
  assert.deepEqual({ path: hunks[0].path, oldStart: hunks[0].oldStart, oldLines: hunks[0].oldLines, newStart: hunks[0].newStart, newLines: hunks[0].newLines },
    { path: 'a.py', oldStart: 2, oldLines: 2, newStart: 2, newLines: 3 });
  assert.deepEqual(hunks[0].removed, ['old1', 'old2']);
  assert.deepEqual(hunks[0].added, ['new1', 'new2', 'new3']);
  assert.equal(hunks[1].newStart, 6);
  assert.equal(hunks[1].newLines, 1);
  assert.equal(hunks[1].oldLines, 1);
});

test('enclosingSymbol: Python uses indentation; JS scans up to 200 lines', () => {
  const py = ['class Outer:', '    def method(self):', '        x = 1', '        y = 2'];
  assert.equal(enclosingSymbol(py, 3, '.py'), 'method');
  assert.equal(enclosingSymbol(py, 4, '.py'), 'method');
  // on the def line, the nearest enclosing definition above is the class
  assert.equal(enclosingSymbol(py, 2, '.py'), 'Outer');
  const js = ['function outer() {', '  const z = 1;', '  return z;', '}'];
  assert.equal(enclosingSymbol(js, 3, '.js'), 'outer');
  // beyond 200 lines -> null
  const far = new Array(300).fill('  x;');
  far[0] = 'function veryfar() {';
  assert.equal(enclosingSymbol(far, 260, '.js'), null);
});

test('distinctiveTokens: identifiers and string contents, stoplist removed, deduped', () => {
  const toks = distinctiveTokens(['const alpha_one = "widget_coalescer_v2";', 'return alpha_one;']);
  assert.ok(toks.includes('alpha_one'));
  assert.ok(toks.includes('widget_coalescer_v2'));
  assert.ok(!toks.includes('return'));
  assert.ok(!toks.includes('const'));
  assert.equal(toks.filter((x) => x === 'alpha_one').length, 1);
});

test('isTestPath: every pattern', () => {
  for (const p of ['tests/x.py', 'test/x.py', 'testing/x.py', 'spec/x.py', '__tests__/x.py',
    'test_top.py', 'x_test.go', 'thing.test.js', 'thing.spec.ts', 'a/b/x.test.cjs']) {
    assert.equal(isTestPath(p), true, p);
  }
  for (const p of ['src/impl.py', 'lib/main.js', 'contest/x.py', 'testing_tools/y.py']) {
    assert.equal(isTestPath(p), false, p);
  }
});

test('CONSTANTS is frozen and matches the expected set exactly', () => {
  assert.ok(Object.isFrozen(CONSTANTS));
  assert.deepEqual(CONSTANTS, {
    MAX_SITES: 12, RARE_DF_MAX: 8, MAX_TOKENS: 24, MAX_SYMBOLS: 8, CALLER_REFS_MAX: 20,
    GIT_TIMEOUT_MS: 5000, BUDGET_MS: 20000, MAX_UNTRACKED: 64, MAX_UNTRACKED_BYTES: 262144,
    MAX_STDOUT: 1048576,
  });
});

// ================= Acceptance tests =====================================
// packages/shared/code-mask.js (the lexer) has its own unit tests in code-mask.test.js.

// ---- non-code files are never listed ------------------------------------------------

test('a non-code file (.rst) is never listed and is counted in dropped.non_code', async () => {
  const dir = makeRepo('a6a');
  write(dir, 'docs/x.rst', 'The rare_noncode_marker token appears here.\n');
  write(dir, 'src/y.py', 'rare_noncode_marker = 1\n');
  write(dir, 'src/w.py', 'x = 0\n');
  gitCommit(dir, 'init');
  write(dir, 'src/w.py', 'x = 0\nq = rare_noncode_marker\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.version, 2);
  assert.ok(siteFor(res, 'src/y.py'), JSON.stringify(res.sites));
  assert.ok(!siteFor(res, 'docs/x.rst'), `a non-code file was listed: ${JSON.stringify(res.sites)}`);
  assert.equal(res.dropped.non_code, 1, JSON.stringify(res.dropped));
});

// ---- source-side masking ------------------------------------------------------------

test('a trailing # comment on a code line is not a token source', async () => {
  const dir = makeRepo('a6b-hash');
  write(dir, 'src/other.py', 'fetch_rows = 1\n');
  write(dir, 'src/commonly_named.py', 'kept_for_compat_value = 1\n');
  write(dir, 'src/w.py', 'def run_it():\n    return 0\n');
  gitCommit(dir, 'init');
  write(dir, 'src/w.py', 'def run_it():\n    x = fetch_rows()  # kept_for_compat_value\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const other = siteFor(res, 'src/other.py');
  assert.ok(other, `fetch_rows from the code part should list other.py: ${JSON.stringify(res.sites)}`);
  assert.equal(other.via, 'fetch_rows');
  assert.ok(!siteFor(res, 'src/commonly_named.py'),
    `a token only in a comment must not list its file: ${JSON.stringify(res.sites)}`);
});

test('a hunk wholly inside a Python docstring yields no tokens', async () => {
  const dir = makeRepo('a6b-doc');
  write(dir, 'src/other.py', 'inside_doc_token_xyz = 1\n');
  write(dir, 'src/w.py', 'def f():\n    """\n    old prose line\n    """\n    return 1\n');
  gitCommit(dir, 'init');
  write(dir, 'src/w.py', 'def f():\n    """\n    inside_doc_token_xyz\n    """\n    return 1\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(!siteFor(res, 'src/other.py'),
    `a docstring token must not list its file: ${JSON.stringify(res.sites)}`);
  assert.ok(!res.sites.some((s) => s.via === 'inside_doc_token_xyz'), JSON.stringify(res.sites));
});

test('a hunk inside a JS /* */ block yields no tokens', async () => {
  const dir = makeRepo('a6b-js');
  write(dir, 'src/other.js', 'const inside_js_block_token = 1;\n');
  write(dir, 'src/w.js', 'function f() {\n  /*\n  old prose\n  */\n  return 1;\n}\n');
  gitCommit(dir, 'init');
  write(dir, 'src/w.js', 'function f() {\n  /*\n  inside_js_block_token\n  */\n  return 1;\n}\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(!siteFor(res, 'src/other.js'),
    `a block-comment token must not list its file: ${JSON.stringify(res.sites)}`);
  assert.ok(!res.sites.some((s) => s.via === 'inside_js_block_token'), JSON.stringify(res.sites));
});

test('a single-line string literal on a code line is still a token', async () => {
  const dir = makeRepo('a6b-str');
  write(dir, 'src/other.js', 'const twin = "literal_token_zzz";\n');
  write(dir, 'src/comment_note.js', 'const trailing_note_token = 1;\n');
  write(dir, 'src/w.js', 'function f() {\n  return 0;\n}\n');
  gitCommit(dir, 'init');
  write(dir, 'src/w.js', 'function f() {\n  const mark = "literal_token_zzz"; // trailing_note_token\n  return 0;\n}\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const other = siteFor(res, 'src/other.js');
  assert.ok(other, JSON.stringify(res.sites));
  assert.equal(other.via, 'literal_token_zzz');
  assert.ok(!siteFor(res, 'src/comment_note.js'),
    `a word only in the trailing comment must not list its file: ${JSON.stringify(res.sites)}`);
});

// ---- hit-side masking and the code-only df ------------------------------------------

test('a hit only in a comment/docstring does not list its file; dropped.prose counts it', async () => {
  const dir = makeRepo('a6c-simple');
  write(dir, 'src/a.py', '"""\nprose_hit_marker token in a docstring\n"""\n# prose_hit_marker token in a comment\n');
  write(dir, 'src/b.py', 'prose_hit_marker = 1\n');
  write(dir, 'src/w.py', 'x = 0\n');
  gitCommit(dir, 'init');
  write(dir, 'src/w.py', 'x = 0\nz = prose_hit_marker\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const b = siteFor(res, 'src/b.py');
  assert.ok(b, JSON.stringify(res.sites));
  assert.equal(b.relation, 'shared_token');
  assert.ok(!siteFor(res, 'src/a.py'), `prose-only hit listed: ${JSON.stringify(res.sites)}`);
  assert.equal(res.dropped.prose, 1, JSON.stringify(res.dropped));
});

test('df counts code files only — a prose-only file is not counted (F1: cheap survivors <= RARE_DF_MAX)', async () => {
  const dir = makeRepo('a6c-df');
  write(dir, 'prose_only.py', '"""\ndf_bound_token prose\n"""\n');
  for (let i = 0; i < 6; i += 1) write(dir, `code${i}.py`, 'df_bound_token = 1\n');
  write(dir, 'added.py', 'x = 0\n');
  gitCommit(dir, 'init');
  write(dir, 'added.py', 'x = 0\nq = df_bound_token\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  // F1: prose_only.py survives the no-read cheap filter (its hit is inside a docstring), so the
  // cheap-survivor count is 6 code + prose + added = 8 (== RARE_DF_MAX) and the token is still
  // read-classified. The prose file is then dropped in the read pass (df counts code hits only), so
  // it is never listed and lands in dropped.prose. (The former 7-code-file fixture put 9 cheap
  // survivors over the bound, which F1 now skips read-free -- see the F1 test below.)
  assert.equal(res.sites.filter((s) => s.relation === 'shared_token').length, 6, JSON.stringify(res.sites));
  assert.ok(!siteFor(res, 'prose_only.py'), JSON.stringify(res.sites));
  assert.equal(res.dropped.prose, 1, JSON.stringify(res.dropped));
});

// ---- Common names are not siblings --------------------------------------------------

test('a name defined in 9 non-test files emits no same_name_def and is counted', async () => {
  const dir = makeRepo('a6d');
  for (let i = 0; i < 9; i += 1) {
    write(dir, `m${i}.py`, 'class C:\n    def very_common_method_name(self):\n        return 1\n');
  }
  gitCommit(dir, 'init');
  write(dir, 'm0.py', 'class C:\n    def very_common_method_name(self):\n        return 999\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(!res.sites.some((s) => s.relation === 'same_name_def'), JSON.stringify(res.sites));
  assert.ok(res.dropped.common_name >= 1, JSON.stringify(res.dropped));
});

// ---- One read per path, <=40 git calls, deterministic -------------------------------

test('at most one readFile per path per answer, <=40 git calls, deterministic output', async () => {
  const dir = makeRepo('a6e');
  write(dir, 'src/y.py', 'read_once_marker = 1\n');
  write(dir, 'src/prose.py', '"""\nread_once_marker\n"""\n');
  write(dir, 'src/w.py', 'x = 1\n');
  gitCommit(dir, 'init');
  write(dir, 'src/w.py', 'x = 1\nread_once_marker = 2  # note\n');

  const counts = new Map();
  const countingRead = (p) => { counts.set(p, (counts.get(p) || 0) + 1); return realReadFile(p); };
  const { run, calls } = realRunner();
  const res = await computeRelatedSites({ cwd: dir, run, readFile: countingRead });
  assert.equal(res.ok, true, JSON.stringify(res));
  for (const [p, c] of counts) assert.ok(c <= 1, `${p} read ${c} times`);
  assert.ok(counts.size >= 3, `expected several paths read, saw ${counts.size}`);
  assert.ok(calls.length <= 40, `calls=${calls.length}`);

  const second = await computeRelatedSites({ cwd: dir, run: realRunner().run, readFile: realReadFile });
  assert.equal(JSON.stringify(res.sites), JSON.stringify(second.sites));
});

// ---- F1: hit-side reads are bounded before any read ----------------------------------------

test('F1: a token present in code in 30 files is skipped with ZERO reads for its hit files', async () => {
  const dir = makeRepo('f1-noread');
  for (let i = 0; i < 30; i += 1) write(dir, `m${i}.py`, 'wide_budget_token = 1\n');
  write(dir, 'w.py', 'x = 0\n');
  gitCommit(dir, 'init');
  write(dir, 'w.py', 'x = 0\nq = wide_budget_token\n');

  const counts = new Map();
  const countingRead = (p) => { counts.set(p, (counts.get(p) || 0) + 1); return realReadFile(p); };
  const { run } = realRunner();
  const res = await computeRelatedSites({ cwd: dir, run, readFile: countingRead });
  assert.equal(res.ok, true, JSON.stringify(res));
  // 31 cheap survivors (30 hit files + the changed file) > RARE_DF_MAX -> the token is skipped in
  // the no-read pass; none of the 30 hit files is ever read.
  assert.equal(res.sites.length, 0, JSON.stringify(res.sites));
  for (let i = 0; i < 30; i += 1) {
    assert.ok(!counts.has(path.join(dir, `m${i}.py`)), `m${i}.py must not be read`);
  }
});

// ---- Drop counts are gated on the earlier df ------------------------------------------

test('gating: a token skipped as too common contributes nothing to dropped', async () => {
  const dir = makeRepo('dropped-gate');
  // 30 non-code files carry the token, only 2 code files do: rawFiles = 32 > RARE_DF_MAX, so the
  // earlier engine revisions would never have used this token. Counting its non-code files would report
  // dropped.non_code = 30 for a token that removed nothing. The in-range case
  // (rawFiles = 3 -> dropped.non_code === 1).
  for (let i = 0; i < 30; i += 1) write(dir, `docs/d${i}.rst`, 'wide_noncode_marker appears here.\n');
  write(dir, 'src/code2.py', 'wide_noncode_marker = 2\n');
  write(dir, 'src/code1.py', 'x = 0\n');
  gitCommit(dir, 'init');
  write(dir, 'src/code1.py', 'x = 0\nwide_noncode_marker = 1\n');

  const { res } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.dropped.non_code, 0, JSON.stringify(res.dropped));
  assert.equal(res.dropped.prose, 0, JSON.stringify(res.dropped));
  // survivors = code1.py + code2.py = 2 (the .rst files are filtered out, read-free) -> the in-range
  // code twin is still listed
  assert.ok(siteFor(res, 'src/code2.py'), JSON.stringify(res.sites));
});

// ---- F2: no git spend on pre-images --------------------------------------------------------

test('F2: removed lines in a multi-file diff cost no `git show`; calls = 3 fixed + one grep per symbol and token', async () => {
  const dir = makeRepo('f2-pre');
  write(dir, 'src/alpha_thing.py', 'def alpha_thing():\n    return 1\n');
  write(dir, 'src/beta_thing.py', 'def beta_thing():\n    return 1\n');
  write(dir, 'src/gamma_thing.py', 'def gamma_thing():\n    return 1\n');
  gitCommit(dir, 'init');
  // each of the 3 hunks REMOVES a line and ADDS one
  write(dir, 'src/alpha_thing.py', 'def alpha_thing():\n    return alpha_marker_zzz()\n');
  write(dir, 'src/beta_thing.py', 'def beta_thing():\n    return beta_marker_qqq()\n');
  write(dir, 'src/gamma_thing.py', 'def gamma_thing():\n    return gamma_marker_www()\n');

  const { res, calls } = await runEngine(dir);
  assert.equal(res.ok, true, JSON.stringify(res));
  const shows = calls.filter((a) => a.includes('show'));
  assert.equal(shows.length, 0, `no git show expected, saw ${JSON.stringify(shows)}`);
  const fixed = calls.filter((a) => !a.includes('grep'));
  const greps = calls.filter((a) => a.includes('grep'));
  assert.equal(fixed.length, 3, `3 fixed calls expected: ${JSON.stringify(fixed)}`);
  assert.equal(res.changed_symbols.length, 3, JSON.stringify(res.changed_symbols));
  // one grep per symbol (3) + one per distinctive token (3: the three *_marker_* names)
  assert.equal(greps.length, 6, JSON.stringify(greps));
  assert.equal(calls.length, fixed.length + greps.length);
  assert.equal(calls.length, 9, JSON.stringify(calls));
});

// ---- Purity of both modules ---------------------------------------------------------

test('neither related-sites.js nor code-mask.js requires child_process or fs', () => {
  for (const rel of ['../related-sites.js', '../code-mask.js']) {
    const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    assert.doesNotMatch(src, /require\(\s*['"](?:node:)?child_process['"]\s*\)/, rel);
    assert.doesNotMatch(src, /require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/, rel);
    assert.doesNotMatch(src, /\bsetTimeout\b|\bsetInterval\b/, rel);
  }
});
