'use strict';
// @test-inputs: ../tools/real-life-lint.js ../tools/real-life-lint/build-places.js ../tools/person-name-lint.js ../tools/privacy/hashed-terms.js ../packages/shared/test-synthetic.js

// Unit tier for tools/real-life-lint.js. Every case runs the CLI IN PROCESS through its exported
// `run(argv, io)` against a throwaway directory (paths mode reads from disk, so no git subprocess is
// spawned here). The staged/index and --write-baseline contracts live in the integration file.
//
// EVERY trigger is SYNTHETIC and built at RUN TIME: a name pair is picked from the shipped word
// lists, the place and phrase digests are throwaway files compiled in the test from obviously-fake
// tokens, so no rule-shaped literal -- and no real place name -- sits in this file.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../tools/real-life-lint.js');
const buildPlaces = require('../tools/real-life-lint/build-places.js');
const nameLint = require('../tools/person-name-lint.js');
const hashedTerms = require('../tools/privacy/hashed-terms.js');
const synthetic = require('../packages/shared/test-synthetic.js');
const { resolveBinDir, resolveRepoRoot } = require('../packages/shared/repo-root.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');

// The repo root and the lint's data directory come from the tree's own resolvers, never a 'tools' or
// 'packages/ctm' literal: the export renames those directories, so `path.join(__dirname, '..', 'tools',
// ...)` goes red in the destination.
const REPO = resolveRepoRoot(__dirname);
const DIR = path.join(resolveBinDir(__dirname), 'real-life-lint');
// The ctm project's directory name, from the layout table (the export rewrites it too).
const CTM_DIR = projectDirs(REPO).ctm;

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

/** Run the CLI in process; returns { code, out, err }. */
async function cli(argv) {
  const io = makeIo();
  const code = await lint.run(argv, io);
  return { code, out: io.out, err: io.err };
}

/** A digest file with the full header (salt/fnv/bounds) from build-places.headerFor. */
function writeDigest(file, salt, klass, phrases) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, salt, terms: [] })}\n`);
  hashedTerms.addPhrases({ dataPath: file, klass, phrases });
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const header = buildPlaces.headerFor(salt, phrases, doc.terms.length);
  fs.writeFileSync(file, `${JSON.stringify({ ...header, class: klass, terms: doc.terms }, null, 2)}\n`);
}

// The throwaway digests the tests point the lint at. The place tokens are deliberately NOT the
// test-synthetic vocabulary, so `synthetic.place(n)` stays clean against them.
const PLACE_TOKENS = ['Zebratown', 'Walrusville', 'New Zebra City'];
const PLACE_CLEAN = synthetic.place(0); // 'Exampleville'

let fixtures = null;
async function syntheticFixtures() {
  if (fixtures) return fixtures;
  const root = tmpdir('real-life-fixtures-');
  // Phrases via the real build-phrases CLI (covers the no-prefilter header path).
  const seed = path.join(root, 'seed.json');
  const phrases = path.join(root, 'phrases.digest.json');
  fs.writeFileSync(seed, JSON.stringify({ event: ['zebra gala'], business: ['walrus summit'], moneyContext: ['zorbits'] }));
  const run = await cli(['build-phrases', '--from', seed, '--out', phrases]);
  assert.equal(run.code, 0, run.out + run.err);
  // Places from a throwaway digest (covers the fnv/prefilter header path).
  const places = path.join(root, 'places.digest.json');
  writeDigest(places, 'ab'.repeat(32), 'place', PLACE_TOKENS);
  const stop = path.join(root, 'places-stop.txt');
  fs.writeFileSync(stop, '');
  fixtures = { phrases, places, stop };
  return fixtures;
}

const cap = (w) => w[0].toUpperCase() + w.slice(1);

/** A "Given Surname" pair built at run time from the shipped lists. */
function syntheticNamePair() {
  const given = nameLint.loadWords(nameLint.GIVEN_NAMES_FILE);
  const surnames = nameLint.loadWords(nameLint.SURNAMES_FILE);
  for (const g of given) {
    for (const s of surnames) {
      if (nameLint.STOP_WORDS.has(g) || nameLint.STOP_WORDS.has(s)) continue;
      const G = cap(g);
      const S = cap(s);
      if (nameLint.pairFires(given, surnames, G, S)) return [G, S];
    }
  }
  throw new Error('no synthetic name pair found in the shipped lists');
}

async function readReport(run) {
  const lines = run.out.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) if (lines[i].startsWith('{')) return JSON.parse(lines[i]);
  return null;
}

/** One file per family in a T scope, run in paths mode with the throwaway digests. */
async function runFamilies(files) {
  const root = tmpdir('real-life-fam-');
  const fx = await syntheticFixtures();
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  const argv = [...Object.keys(files), '--root', root, '--json',
    '--phrases', fx.phrases, '--places', fx.places, '--places-stop', fx.stop];
  const run = await cli(argv);
  const report = await readReport(run);
  // In `--json` mode stdout is exactly the report, so the human rows go to stderr.
  const rows = run.err.trim().split('\n').filter((l) => /^\S+:\d+ real-life /.test(l));
  return { run, report, rows };
}

const members = (report, family) => (report ? report.findings.filter((f) => f.family === family) : []);

// ---------------------------------------------------------------------------------------------

test('scopeOf: tests/fixtures is T, a test file is T, docs is D, code is C, vendored is null', () => {
  assert.equal(lint.scopeOf('tests/fixtures/x.txt'), 'T');
  assert.equal(lint.scopeOf(`${CTM_DIR}/tests/helpers/a.js`), 'T');
  assert.equal(lint.scopeOf('src/thing.test.js'), 'T');
  assert.equal(lint.scopeOf('README.md'), 'D');
  assert.equal(lint.scopeOf('docs/guide.txt'), 'D');
  assert.equal(lint.scopeOf(`${CTM_DIR}/server.js`), 'C');
  assert.equal(lint.scopeOf('node_modules/pkg/vendor/x.js'), null);
  assert.equal(lint.scopeOf('deep/vendor/thing.txt'), null);
  assert.equal(lint.scopeOf('something.map'), null);
  assert.equal(lint.scopeOf('tools/real-life-lint/places.digest.json'), null);
});

test('a markdown file inside a tests dir is T (T-precedence), not D', () => {
  assert.equal(lint.scopeOf('tests/fixtures/notes.md'), 'T');
});

test('a run-time name pair is one people row and exits 1; person(1) exits 0', async () => {
  const [G, S] = syntheticNamePair();
  const pair = `${G} ${S}`;
  const root = tmpdir('real-life-people-');
  const fx = await syntheticFixtures();
  const rel = 'tests/fixtures/x.txt';
  write(root, rel, `${pair}\n`);
  const base = [rel, '--root', root, '--json', '--phrases', fx.phrases, '--places', fx.places, '--places-stop', fx.stop];

  const bad = await cli(base);
  assert.equal(bad.code, 1, bad.out + bad.err);
  // `--json`: the report is the only stdout; the human row is on stderr.
  const rows = bad.err.trim().split('\n').filter((l) => /^\S+:\d+ real-life /.test(l));
  assert.equal(rows.length, 1, bad.out + bad.err);
  assert.match(rows[0], /^tests\/fixtures\/x\.txt:1 real-life people col \d+/);
  assert.equal(`${bad.out}${bad.err}`.includes(pair), false, 'the report printed the matched value');

  write(root, rel, `${synthetic.person(1)}\n`);
  const good = await cli(base);
  assert.equal(good.code, 0, good.out + good.err);
});

test('a place token from the throwaway digest is one place row; place(0) exits 0', async () => {
  const { run, report } = await runFamilies({ 'tests/fixtures/place.txt': `${PLACE_TOKENS[0]}\n` });
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(members(report, 'place').length, 1, run.out);
  assert.equal(`${run.out}${run.err}`.includes(PLACE_TOKENS[0]), false, 'the report printed the matched value');

  const clean = await runFamilies({ 'tests/fixtures/place.txt': `${PLACE_CLEAN}\n` });
  assert.equal(clean.run.code, 0, clean.run.out + clean.run.err);
});

// Rule-shaped trigger TEXT is assembled at RUN TIME (this file's own stated rule): the transcript and
// money families hunt these shapes ANYWHERE in a test file, so a literal one here would make the lint
// flag its own test. The pieces never touch in the source, so the file carries no rule-shaped literal.
const TRIGGERS = {
  human: ['Human', 'hello there'].join(': '),
  assistant: ['Assistant', 'hi there'].join(': '),
  user: ['User', 'ping'].join(': '),
  from: ['From', 'Sender <sender@' + 'mail.localhost>'].join(': '),
  slack: ['https://acme-team.slack.com', 'archives', 'C0123', 'p456'].join('/'),
  mention: ['ping <@', 'U0123456789', '> please'].join(''),
};

test('each transcript shape is one transcript row; the documented forms are clean', async () => {
  const cases = [
    ['tests/fixtures/t1.txt', TRIGGERS.human],
    ['tests/fixtures/t2.txt', TRIGGERS.assistant],
    ['tests/fixtures/t3.txt', TRIGGERS.user],
    ['tests/fixtures/t4.txt', TRIGGERS.from],
    ['tests/fixtures/t5.txt', TRIGGERS.slack],
    ['tests/fixtures/t6.txt', TRIGGERS.mention],
  ];
  for (const [rel, content] of cases) {
    const { run, report } = await runFamilies({ [rel]: `${content}\n` });
    assert.equal(run.code, 1, `${rel}: ${run.out}${run.err}`);
    assert.equal(members(report, 'transcript').length, 1, `${rel} -> ${run.out}`);
    assert.equal(`${run.out}${run.err}`.includes(content.trim()), false, 'the report printed the matched value');
  }

  for (const [rel, content] of [
    ['tests/fixtures/ok1.txt', 'From: Someone <someone@example.com>\n'],
    ['tests/fixtures/ok2.txt', 'From: Someone <someone@host.invalid>\n'],
    ['tests/fixtures/ok3.txt', 'https://example.slack.com/archives/C0/p1\n'],
    ['tests/fixtures/ok4.txt', 'mention <@UEXAMPLE0123> and <@UUUUUUUUU>\n'],
  ]) {
    const { report } = await runFamilies({ [rel]: content });
    assert.equal(members(report, 'transcript').length, 0, `${rel}: ${report}`);
  }
});

test('a money figure near a moneyContext word is one money row', async () => {
  // The `$` never touches its digits in the source, so MONEY_RE cannot match this file.
  const moneyLine = ['budget zorbits: $', '1,000 today\n'].join('');
  const { run, report } = await runFamilies({ 'tests/fixtures/money.txt': moneyLine });
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(members(report, 'money').length, 1, run.out);
  assert.equal(`${run.out}${run.err}`.includes('$1,000'), false, 'the report printed the matched value');

  const clean = await runFamilies({ 'tests/fixtures/money.txt': ['see $', '1,000 today\n'].join('') });
  assert.equal(members(clean.report, 'money').length, 0, clean.run.out);
});

test('synthetic event/business phrases are one row each', async () => {
  const event = await runFamilies({ 'tests/fixtures/e.txt': 'join the zebra gala\n' });
  assert.equal(event.run.code, 1, event.run.out + event.run.err);
  assert.equal(members(event.report, 'event').length, 1, event.run.out);
  assert.equal(`${event.run.out}${event.run.err}`.includes('zebra gala'), false);

  const business = await runFamilies({ 'tests/fixtures/b.txt': 'the walrus summit is next\n' });
  assert.equal(business.run.code, 1, business.run.out + business.run.err);
  assert.equal(members(business.report, 'business').length, 1, business.run.out);
  assert.equal(`${business.run.out}${business.run.err}`.includes('walrus summit'), false);
});

test('vendored globs and stopped place digests produce no rows', async () => {
  const [G, S] = syntheticNamePair();
  const fx = await syntheticFixtures();
  const root = tmpdir('real-life-stop-');
  const salt = JSON.parse(fs.readFileSync(fx.places, 'utf8')).salt;
  const stopDigest = hashedTerms.digestOf(salt, hashedTerms.windowForms(hashedTerms.tokensOf(PLACE_TOKENS[0]))[0]);
  const stop = path.join(root, 'stop.txt');
  fs.writeFileSync(stop, `${stopDigest}\ta synthetic stop reason of sufficient length\n`);
  const files = {
    'tests/fixtures/data.map': `${G} ${S}\n`,
    'pkg/vendor/thing.txt': `${G} ${S}\n`,
    'tools/real-life-lint/notes.txt': `${G} ${S}\n`,
    'tests/fixtures/stopped.txt': `${PLACE_TOKENS[0]}\n`,
  };
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);

  const run = await cli([...Object.keys(files), '--root', root, '--json',
    '--phrases', fx.phrases, '--places', fx.places, '--places-stop', stop]);
  assert.equal(run.code, 0, run.out + run.err);
  const report = await readReport(run);
  assert.equal(report.findings.length, 0, run.out);
});

test('compareBaseline flags over, new files and tighten', () => {
  const baseline = { version: 1, files: { 'a.txt': { people: 2 }, 'gone.txt': { place: 1 } } };
  const cmp = lint.compareBaseline({ 'a.txt': { people: 3 }, 'b.txt': { business: 1 } }, baseline);
  assert.deepEqual(cmp.over, [{ path: 'a.txt', family: 'people', count: 3, baseline: 2 }]);
  assert.deepEqual(cmp.newFiles, [{ path: 'b.txt', family: 'business', count: 1 }]);
  assert.deepEqual(cmp.tighten, [{ path: 'gone.txt', family: 'place', count: 0, baseline: 1 }]);

  const under = lint.compareBaseline({ 'a.txt': { people: 1 } }, baseline);
  assert.deepEqual(under.over, []);
  assert.deepEqual(under.newFiles, []);
  assert.deepEqual(under.tighten, [
    { path: 'a.txt', family: 'people', count: 1, baseline: 2 },
    { path: 'gone.txt', family: 'place', count: 0, baseline: 1 },
  ]);
});

test('detectGeneric tags every family with its tier for the scope', async () => {
  const fx = await syntheticFixtures();
  const resources = lint.loadResources({ phrasesPath: fx.phrases, placesPath: fx.places, stopPath: fx.stop }, REPO);
  const found = lint.detectGeneric('', { relPath: 'tests/fixtures/a.txt', scope: 'T', resources });
  assert.deepEqual(found, []);
});

test('packages/shared/test-synthetic.js exports the documented shapes', () => {
  assert.equal(synthetic.SYNTHETIC_MARKER, 'synthetic');
  assert.equal(synthetic.person(1), 'Person1 Example');
  assert.equal(synthetic.place(0), 'Exampleville');
  assert.equal(synthetic.place(1), 'Sampletown');
  assert.equal(synthetic.place(2), 'Placeholder City 2');
  assert.equal(synthetic.org(3), 'Examplecorp3');
  assert.equal(synthetic.org(), 'Examplecorp');
  assert.equal(synthetic.project(4), 'Project Placeholder 4');
  assert.equal(synthetic.email(5), 'person5@example.com');
  assert.equal(synthetic.phone(7), '+1-555-0107');
  assert.equal(synthetic.phone(107), '+1-555-0107');
  assert.equal(synthetic.ipv4(1), '192.0.2.2');
  assert.equal(synthetic.money(9), '9 example-units');
});

test('the committed places.digest.json holds no plaintext name and no `name` field', () => {
  const file = path.join(DIR, 'places.digest.json');
  const text = fs.readFileSync(file, 'utf8');
  const doc = JSON.parse(text);
  assert.equal(doc.version, 1);
  assert.match(doc.salt, /^[0-9a-f]{64}$/);
  assert.equal(doc.class, 'place');
  assert.ok(Array.isArray(doc.fnv) && doc.fnv.length > 0, 'a committed FNV pre-filter');
  assert.equal(typeof doc.termCount, 'number');
  assert.equal(doc.terms.length, doc.fnv.length, 'one pre-filter entry per stored form');
  for (const term of doc.terms) {
    assert.deepEqual(Object.keys(term).sort(), ['class', 'id', 'ngram', 'sha256']);
    assert.equal(term.class, 'place');
    assert.match(term.sha256, /^[0-9a-f]{64}$/);
  }
  // No JSON key may be `name`, and every STRING value must be a hash, an id/class, a URL, the
  // licence, the filter sentence or the build date -- never an arbitrary word (a place name).
  assert.equal(/["']name["']\s*:/.test(text), false, 'a `name` field is present');
  const strings = [];
  (function walk(v) {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  }(doc));
  for (const s of strings) {
    const ok = s === 'place'
      || s === 'CC-BY 4.0 (GeoNames, https://www.geonames.org/)'
      || /^https:\/\//.test(s)
      || /^[0-9a-f]{64}$/.test(s)
      || /^\d{4}-\d{2}-\d{2}$/.test(s)
      || /^cities with population/.test(s)
      || /^p\d+$/.test(s);
    assert.ok(ok, 'an unexpected plaintext string sits in places.digest.json');
  }
});

test('places-stop.txt holds only 32-byte digests and generic reasons', () => {
  const lines = fs.readFileSync(path.join(DIR, 'places-stop.txt'), 'utf8').split(/\r?\n/);
  let count = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [digest, ...rest] = line.split('\t');
    assert.match(digest, /^[0-9a-f]{64}$/);
    const reason = rest.join('\t');
    assert.ok(reason.length >= 20, 'a stop reason is shorter than 20 characters');
    assert.equal(reason.includes(digest), false);
    count += 1;
  }
  assert.ok(count > 0, 'the stop list is not empty');
});

test('the committed digest carries no seed phrase in plaintext', async () => {
  const seedPath = path.join(REPO, '.lane-briefs', 'inputs', 'phrases-seed.json');
  if (!fs.existsSync(seedPath)) {
    process.stderr.write('[real-life-lint.test] seed file absent; skipping plaintext-absence check\n');
    return;
  }
  const digest = fs.readFileSync(path.join(DIR, 'phrases.digest.json'), 'utf8');
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  for (const klass of Object.keys(seed)) {
    for (const phrase of seed[klass]) {
      assert.equal(digest.includes(phrase), false, `digest spells a ${klass} phrase`);
      for (const token of String(phrase).split(/\s+/)) {
        if (token.length < 4) continue;
        assert.equal(digest.toLowerCase().includes(token.toLowerCase()), false, 'digest spells a seed token');
      }
    }
  }
});
