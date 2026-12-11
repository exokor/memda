'use strict';
// @test-inputs: ../tools/real-life-lint.js ../tools/real-life-terms.js ../tools/privacy/hashed-terms.js ../packages/shared/test-synthetic.js

// Unit tier for the PRIVATE family of tools/real-life-lint.js and its term source
// tools/real-life-terms.js. Every fixture is visibly SYNTHETIC and no case contacts a live port: the
// Memda people fetch is injected, and the private terms file is a scratch file under os.tmpdir() named
// through REAL_LIFE_TERMS_FILE (never the owner's config directory). The staged added-line contract
// lives in tests-integration/real-life-lint-staged.test.js.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const lint = require('../tools/real-life-lint.js');
const terms = require('../tools/real-life-terms.js');
const synthetic = require('../packages/shared/test-synthetic.js');

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

function tmpdir(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(root);
  return root;
}

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeIo() {
  const state = { out: '', err: '' };
  return {
    write: (t) => { state.out += t; },
    error: (t) => { state.err += t; },
    get out() { return state.out; },
    get err() { return state.err; },
  };
}

async function lintCli(argv, deps) {
  const io = makeIo();
  const code = await lint.run(argv, io, deps);
  return { code, out: io.out, err: io.err };
}

async function termsCli(argv, deps) {
  const io = makeIo();
  const code = await terms.run(argv, io, deps);
  return { code, out: io.out, err: io.err };
}

/** Set REAL_LIFE_TERMS_FILE for the duration of `fn`, restoring the previous value after. */
async function withTermsEnv(value, fn) {
  const prev = process.env.REAL_LIFE_TERMS_FILE;
  if (value === undefined) delete process.env.REAL_LIFE_TERMS_FILE;
  else process.env.REAL_LIFE_TERMS_FILE = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.REAL_LIFE_TERMS_FILE;
    else process.env.REAL_LIFE_TERMS_FILE = prev;
  }
}

/** The last `{...}` line of the CLI output, parsed: the JSON report. */
function reportOf(run) {
  const lines = run.out.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) if (lines[i].startsWith('{')) return JSON.parse(lines[i]);
  return null;
}

function gitRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rl-private-repo-')));
  tmpRoots.push(dir);
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'person1@example.com']);
  git(['config', 'user.name', 'Person1 Example']);
  return { dir, git };
}

/** A synthetic seed file with one term per line. */
function seedFile(root, name, lines) {
  const file = path.join(root, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** Refresh a scratch private terms file from synthetic seeds; returns its path. */
async function privateDigest(root, klass, phrases, name = 'terms.json') {
  const seed = seedFile(root, `${klass}-seed.txt`, phrases);
  const out = path.join(root, name);
  const run = await termsCli(['refresh', '--seed', `${klass}=${seed}`, '--out', out]);
  assert.equal(run.code, 0, run.out + run.err);
  return out;
}

// ---------------------------------------------------------------------------------------------

test('refresh writes a 0600 hashed-term file in a 0700 dir, carries no seed string, prints counts only', async () => {
  const root = tmpdir('rl-terms-');
  const person = seedFile(root, 'person.txt', ['Zebra Placeholder']);
  const place = seedFile(root, 'place.txt', ['Walrusville']);
  const out = path.join(root, 'out', 'terms.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.chmodSync(path.dirname(out), 0o755); // prove the tool tightens it to 0700

  const run = await termsCli(['refresh', '--seed', `person=${person}`, '--seed', `place=${place}`, '--out', out]);
  assert.equal(run.code, 0, run.out + run.err);

  const raw = fs.readFileSync(out, 'utf8');
  const doc = JSON.parse(raw);
  assert.equal(doc.version, 1);
  assert.match(doc.salt, /^[0-9a-f]{64}$/);
  assert.ok(doc.terms.length >= 1, 'no digest terms were stored');
  for (const term of doc.terms) {
    assert.deepEqual(Object.keys(term).sort(), ['class', 'id', 'ngram', 'sha256']);
    assert.match(term.sha256, /^[0-9a-f]{64}$/);
  }
  // No seed string, and no seed TOKEN, appears anywhere in the bytes.
  for (const phrase of ['Zebra Placeholder', 'Walrusville']) {
    assert.equal(raw.includes(phrase), false, 'the terms file spells a seed phrase');
    for (const token of phrase.split(/\s+/)) {
      assert.equal(raw.toLowerCase().includes(token.toLowerCase()), false, 'the terms file spells a seed token');
    }
  }
  assert.equal(fs.statSync(out).mode & 0o777, 0o600, 'expected file mode 0600');
  assert.equal(fs.statSync(path.dirname(out)).mode & 0o777, 0o700, 'expected dir mode 0700');
  // The refresh output names counts only -- never a term.
  assert.equal(`${run.out}${run.err}`.includes('Zebra'), false);
  assert.equal(`${run.out}${run.err}`.includes('Walrusville'), false);
  assert.match(run.out, /person=\d+/);

  const st = await termsCli(['status', '--out', out]);
  assert.equal(st.code, 0, st.out + st.err);
  assert.match(st.out, /person=\d+/);
  assert.match(st.out, /place=\d+/);
  assert.equal(`${st.out}${st.err}`.includes('Zebra Placeholder'), false, 'status printed a term');
  assert.equal(`${st.out}${st.err}`.includes('Walrusville'), false, 'status printed a term');
});

test('refresh is idempotent -- the same seeds give the same salt and byte-identical output', async () => {
  const root = tmpdir('rl-terms-idem-');
  const person = seedFile(root, 'person.txt', ['Zebra Placeholder']);
  const out = path.join(root, 'terms.json');

  const first = await termsCli(['refresh', '--seed', `person=${person}`, '--out', out]);
  assert.equal(first.code, 0, first.out + first.err);
  const bytes1 = fs.readFileSync(out, 'utf8');

  const second = await termsCli(['refresh', '--seed', `person=${person}`, '--out', out]);
  assert.equal(second.code, 0, second.out + second.err);
  const bytes2 = fs.readFileSync(out, 'utf8');

  assert.equal(bytes2, bytes1, 'a second refresh changed the file');
  assert.equal(JSON.parse(bytes2).salt, JSON.parse(bytes1).salt, 'the salt was not carried forward');
});

test('--memda-people with an unreachable source exits 2 and writes no file', async () => {
  const root = tmpdir('rl-terms-memda-');
  const out = path.join(root, 'terms.json');
  const run = await termsCli(['refresh', '--memda-people', '--out', out], {
    fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); },
  });
  assert.equal(run.code, 2, run.out + run.err);
  assert.equal(fs.existsSync(out), false, 'a partial file was written');
  assert.match(run.err, /could not read people from Memda/);
});

test('--memda-people folds the injected names in and never spells one', async () => {
  const root = tmpdir('rl-terms-memda-ok-');
  const out = path.join(root, 'terms.json');
  const name = synthetic.person(1); // 'Person1 Example'
  const fetchImpl = async () => ({
    status: 200,
    json: async () => ({ result: { structuredContent: { people: [{ name }] } } }),
  });
  const run = await termsCli(['refresh', '--memda-people', '--out', out], { fetch: fetchImpl });
  assert.equal(run.code, 0, run.out + run.err);
  const raw = fs.readFileSync(out, 'utf8');
  for (const token of name.split(/\s+/)) {
    assert.equal(raw.toLowerCase().includes(token.toLowerCase()), false, 'the terms file spells a name token');
  }
  assert.match(run.out, /person=\d+/);
});

test('a missing private file with memda.realLifeTermsRequired=true is exit 2 "unmeasured"', async () => {
  const { dir, git } = gitRepo();
  git(['config', 'memda.realLifeTermsRequired', 'true']);
  write(dir, 'tests/fixtures/clean.txt', `${synthetic.person(1)}\n`);
  const missing = path.join(dir, '.no-such-terms.json');

  const run = await withTermsEnv(missing, () => lintCli(['tests/fixtures/clean.txt', '--root', dir, '--json']));
  assert.equal(run.code, 2, run.out + run.err);
  assert.match(run.err, /real-life: private family unmeasured \(/);
  const report = reportOf(run);
  assert.equal(report.families.private.state, 'unmeasured');
  assert.ok(report.families.private.reason, 'an unmeasured family carries a reason');
});

test('without the config a missing private file warns exactly once and does not change the exit code', async () => {
  const { dir } = gitRepo();
  write(dir, 'tests/fixtures/clean.txt', `${synthetic.person(1)}\n`);
  const missing = path.join(dir, '.no-such-terms.json');

  const run = await withTermsEnv(missing, () => lintCli(['tests/fixtures/clean.txt', '--root', dir, '--json']));
  assert.equal(run.code, 0, run.out + run.err);
  // `--json` keeps stdout to one JSON document, so the human warning is on stderr.
  const warnings = run.err.split('\n').filter((line) => line.startsWith('warning: real-life private family skipped'));
  assert.equal(warnings.length, 1, run.err);
  const report = reportOf(run);
  assert.equal(report.families.private.state, 'skipped');
});

test('a seeded phrase in a judged file exits 1 with one private row, and the output never spells it', async () => {
  const root = tmpdir('rl-private-scan-');
  const digest = await privateDigest(root, 'place', ['Walrusville']);
  write(root, 'tests/fixtures/p.txt', 'lives in Walrusville\n');

  const run = await withTermsEnv(digest, () => lintCli(['tests/fixtures/p.txt', '--root', root, '--json']));
  assert.equal(run.code, 1, run.out + run.err);
  // `--json`: the report is the only stdout; the private row is on stderr.
  const rows = run.err.split('\n').filter((line) => / real-life private col \d+/.test(line));
  assert.equal(rows.length, 1, run.err);
  assert.equal(`${run.out}${run.err}`.includes('Walrusville'), false, 'the report printed the value');
  const report = reportOf(run);
  assert.equal(report.families.private.state, 'measured');
  assert.equal(report.counts.findings, 1, run.out);
});

test('parseAddedLines maps a -U0 diff to new-file line numbers, and detectPrivate honours them', async () => {
  const root = tmpdir('rl-private-added-');
  const digest = await privateDigest(root, 'place', ['Walrusville']);

  const diff = [
    'diff --git a/tests/fixtures/x.txt b/tests/fixtures/x.txt',
    '--- a/tests/fixtures/x.txt',
    '+++ b/tests/fixtures/x.txt',
    '@@ -3,0 +4,1 @@',
    '+Walrusville',
  ].join('\n');
  const map = lint.parseAddedLines(diff);
  assert.deepEqual([...map.get('tests/fixtures/x.txt')], [4]);

  const resources = await withTermsEnv(digest, () => lint.loadResources({}, root));
  const text = 'line one\nlives in Walrusville\nline three\n'; // the term sits on line 2
  // Judged on the added lines only: a hit on line 2 that is NOT added does not fire...
  assert.equal(lint.detectPrivate(text, { text, digests: resources.digests, addedLines: new Set([1, 3]) }).length, 0);
  // ...and the added line 2 fires.
  const added = lint.detectPrivate(text, { text, digests: resources.digests, addedLines: new Set([2]) });
  assert.equal(added.length, 1);
  assert.equal(added[0].line, 2);
  // A tree run (no added-line filter) judges every line.
  assert.equal(lint.detectPrivate(text, { text, digests: resources.digests }).length, 1);
});

// ---------------------------------------------------------------------------------------------
// The private family is REPORT-ONLY in `--tree` (a tree carries the owner's pre-existing
// hits on every line), and stays zero-tolerance on the ADDED lines of `--staged`. A term that is not
// a real word keeps the throwaway repos from tripping the committed generic digests.
// ---------------------------------------------------------------------------------------------

/** A private term that cannot be a real place or name, so only the private family can fire. */
const PRIVATE_TOKEN = 'Zqwlmnopv';

/** A git repo with `tests/fixtures/<name>` committed, holding one line with PRIVATE_TOKEN. */
async function tokenRepo(name) {
  const { dir, git } = gitRepo();
  const digest = await privateDigest(dir, 'place', [PRIVATE_TOKEN]);
  write(dir, `tests/fixtures/${name}`, `a line mentioning ${PRIVATE_TOKEN}\n`);
  git(['add', `tests/fixtures/${name}`]);
  git(['commit', '-q', '-m', 'fixture']);
  return { dir, git, digest };
}

test('--tree reports the private family as a COUNT only -- exit 0, one summary line, no row', async () => {
  const { dir, digest } = await tokenRepo('committed.txt');

  const run = await withTermsEnv(digest, () => lintCli(['--tree', '--root', dir]));
  assert.equal(run.code, 0, run.out + run.err);
  assert.match(run.out, /\[real-life\] private: 1 existing hit\(s\) \(report-only in --tree; added lines are judged at commit\)/);
  assert.equal(/ real-life private col \d+/.test(run.out), false, 'a tree run printed a private row');
  assert.equal(`${run.out}${run.err}`.includes(PRIVATE_TOKEN), false, 'the report printed the matched value');
});

test('--staged still judges ADDED lines with zero tolerance -- a private hit exits 1', async () => {
  const { dir, git } = gitRepo();
  const digest = await privateDigest(dir, 'place', [PRIVATE_TOKEN]);
  git(['commit', '-q', '--allow-empty', '-m', 'init']);
  write(dir, 'tests/fixtures/staged.txt', `a line mentioning ${PRIVATE_TOKEN}\n`);
  git(['add', 'tests/fixtures/staged.txt']);

  const run = await withTermsEnv(digest, () => lintCli(['--staged', '--root', dir]));
  assert.equal(run.code, 1, run.out + run.err);
  const rows = run.out.split('\n').filter((line) => / real-life private col \d+/.test(line));
  assert.equal(rows.length, 1, run.out);
  assert.equal(`${run.out}${run.err}`.includes(PRIVATE_TOKEN), false, 'the report printed the matched value');
});

test('--tree --json and --staged --json each write EXACTLY one JSON document to stdout', async () => {
  const { dir, git, digest } = await tokenRepo('committed.txt');

  const tree = await withTermsEnv(digest, () => lintCli(['--tree', '--root', dir, '--json']));
  assert.equal(tree.out.trim().split('\n').length, 1, tree.out);
  const treeReport = JSON.parse(tree.out); // throws if a human row leaked onto stdout
  assert.deepEqual(treeReport.families.private, { state: 'measured', mode: 'report', existing: 1 });
  assert.equal(treeReport.counts.findings, 0, 'a report-only tree hit counted as a finding');

  write(dir, 'tests/fixtures/staged.txt', `a line mentioning ${PRIVATE_TOKEN}\n`);
  git(['add', 'tests/fixtures/staged.txt']);
  const staged = await withTermsEnv(digest, () => lintCli(['--staged', '--root', dir, '--json']));
  assert.equal(staged.out.trim().split('\n').length, 1, staged.out);
  const stagedReport = JSON.parse(staged.out);
  assert.equal(stagedReport.families.private.state, 'measured');
  assert.equal(stagedReport.counts.findings, 1, staged.out);
});

test('--memda-people with an answering-but-empty source warns once on stderr and exits 0', async () => {
  const root = tmpdir('rl-terms-memda-empty-');
  const out = path.join(root, 'terms.json');
  const answer = (complete) => ({
    status: 200,
    json: async () => ({ result: { structuredContent: { people: [], coverage: { complete } } } }),
  });

  const complete = await termsCli(['refresh', '--memda-people', '--out', out], { fetch: async () => answer(true) });
  assert.equal(complete.code, 0, complete.out + complete.err);
  const warnings = complete.err.split('\n').filter((line) => line.includes('memda returned 0 people'));
  assert.equal(warnings.length, 1, complete.err);
  assert.match(complete.err, /coverage complete=true/);
  assert.match(complete.out, /person=0/);

  const incomplete = await termsCli(['refresh', '--memda-people', '--out', out], { fetch: async () => answer(false) });
  assert.equal(incomplete.code, 0, incomplete.out + incomplete.err);
  assert.match(incomplete.err, /coverage complete=false/);
});
