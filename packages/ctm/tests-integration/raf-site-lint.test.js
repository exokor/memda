'use strict';

// Prove the rAF-site lint FAILS on the two ways the baseline can rot, and PASSES once the row is
// well formed — i.e. that lint/raf-site-baseline.json is a reason list and not a rubber stamp.
//
// This lives in tests-integration/ (not tests/) because one case spawns the real CLI: spawning a child
// process is exactly what tools/classify-test-tier.js reads as an integration signal, so this is the
// file's own home rather than a fight with the tier classifier (same reasoning as
// tests-integration/answer-owner-lint-cli.test.js).
//
// The tree being linted is a temp copy (`os.tmpdir()`), so the tests can inject a rAF site into
// public/index.html without touching the checkout; the lint is repoRoot-driven for exactly this.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { runRafSiteLint } = require('../bin/raf-site-lint');
const { enumerateRafCensusFiles } = require('../bin/lib/raf-census');

const PROJECT_DIR = path.join(__dirname, '..');
const REPO_ROOT = path.join(PROJECT_DIR, '../..');
const BASELINE_PATH = path.join(PROJECT_DIR, 'lint', 'raf-site-baseline.json');
const LINT_BIN = path.join(PROJECT_DIR, 'bin', 'raf-site-lint.js');
const INDEX_REL = path.join('packages', 'ctm', 'public', 'index.html');

// Inside onCreated (index.html), right after its `requestOwnerFrame(s, '_createdFitRaf', ...)` call.
// NOTE: the original expectation was that this appended call would be `onCreated#2`, on the assumption
// that the function still held one bare `requestAnimationFrame` site. A later change converted that site
// into `requestOwnerFrame(s, '_createdFitRaf', ...)`, so onCreated now holds none and the appended call
// is `onCreated#1` — asserted below, and recorded as a design drift, not worked around.
const APPEND_ANCHOR = '  // Notify the prompt editor so it can send pending prompts';
const APPENDED_SITE = '  requestAnimationFrame(() => {});';

// Copy only the files the census READS — the
// 308-file / 14 MB `public/` tree per case was pure fsevents churn for a lint that opens index.html
// plus the `public/js/**.js` set. `enumerateRafCensusFiles` shares the census's own walk rule, so the
// copy set and the read set cannot drift; the equality is asserted below (and in its own test).
function makeTempTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raf-site-lint-tree-'));
  const copied = enumerateRafCensusFiles(REPO_ROOT);
  for (const rel of copied) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
  }
  assert.deepEqual(enumerateRafCensusFiles(root), copied,
    'the temp tree must expose exactly the files the census reads (copy set == read set)');
  const indexHtmlPath = path.join(root, INDEX_REL);
  const lines = fs.readFileSync(indexHtmlPath, 'utf8').split('\n');
  const anchorIndex = lines.indexOf(APPEND_ANCHOR);
  assert.notEqual(anchorIndex, -1, `the onCreated anchor must still exist in ${INDEX_REL}`);
  const injectedLine = lines.slice(0, anchorIndex + 1).length + 1;
  lines.splice(anchorIndex + 1, 0, APPENDED_SITE);
  fs.writeFileSync(indexHtmlPath, lines.join('\n'));
  return { root, injectedLine };
}

function writeBaseline(dir, name, mutate) {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  mutate(baseline);
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
  return file;
}

function onCreatedRow(extra) {
  return {
    file: path.join('packages', 'ctm', 'public', 'index.html'),
    fn: 'onCreated',
    ordinal: 1,
    ...extra,
  };
}

// The temp tree holds EXACTLY the census read set — nothing missing (the lint would pass
// vacuously) and nothing extra (the copy is the cheap one). Runs in addition to the same assertion
// inside makeTempTree so the count is visible as its own TAP case.
test(`The temp copy is the census read set (${enumerateRafCensusFiles(REPO_ROOT).length} files)`, () => {
  const { root } = makeTempTree();
  try {
    const copied = enumerateRafCensusFiles(REPO_ROOT);
    assert.deepEqual(enumerateRafCensusFiles(root), copied, 'copy set == read set');
    assert.equal(copied[0], INDEX_REL.split(path.sep).join('/'), 'index.html is enumerated first');
    assert.equal(new Set(copied).size, copied.length, 'no duplicate entries');
    assert.ok(copied.length > 1, `expected more than index.html in the read set, saw ${copied.length}`);
    assert.ok(copied.slice(1).every((rel) => rel.endsWith('.js') && rel.includes('/public/js/')),
      `every non-first entry is a public/js JS file, saw ${JSON.stringify(copied.slice(1))}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a rAF call injected into onCreated fails the lint with the raf-site message', () => {
  const { root, injectedLine } = makeTempTree();
  try {
    const result = runRafSiteLint({ repoRoot: root, baselinePath: BASELINE_PATH });
    assert.equal(result.ok, false, 'an unlisted first-party site must fail the lint');
    assert.equal(result.unlisted.length, 1, `expected exactly the injected site, saw ${JSON.stringify(result.unlisted)}`);
    assert.deepEqual(result.unlisted[0], {
      file: path.join('packages', 'ctm', 'public', 'index.html'),
      line: injectedLine,
      fn: 'onCreated',
      ordinal: 1,
      shape: 'BARE',
    });
    // The message, verbatim (the em dash is U+2014).
    const expected = `${path.join('packages', 'ctm', 'public', 'index.html')}:${injectedLine} `
      + 'requestAnimationFrame in onCreated#1 is neither inside requestOwnerFrame nor in the baseline '
      + '(add it through requestOwnerFrame, or list it with reason G|F|B|S1 in lint/raf-site-baseline.json '
      + '— in an isolated commit)';
    assert.ok(result.errors.includes(expected), `expected the raf-site message, saw:\n${result.errors.join('\n')}`);
    assert.equal(result.allowed, result.sites - 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('An S1 baseline row with no "field" still fails (S1 row requires field)', () => {
  const { root } = makeTempTree();
  try {
    const baselinePath = writeBaseline(root, 'baseline-s1-no-field.json', (baseline) => {
      baseline.sites.push(onCreatedRow({ reason: 'S1', note: 'deliberately missing its field' }));
    });
    const result = runRafSiteLint({ repoRoot: root, baselinePath });
    assert.equal(result.ok, false, 'a row the lint cannot check must not allow the site');
    assert.ok(result.errors.some((error) => error.includes('S1 row requires field')),
      `expected the S1-field error, saw:\n${result.errors.join('\n')}`);
    assert.equal(result.allowed, result.sites - 1, 'the site stays unlisted while its row is invalid');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('The same row with S1 + field allows the site (lint passes)', () => {
  const { root } = makeTempTree();
  try {
    const baselinePath = writeBaseline(root, 'baseline-s1-with-field.json', (baseline) => {
      baseline.sites.push(onCreatedRow({ reason: 'S1', field: 'x', note: 'test fixture row' }));
    });
    const result = runRafSiteLint({ repoRoot: root, baselinePath });
    assert.equal(result.ok, true, `a listed site must pass:\n${result.errors.join('\n')}`);
    assert.equal(result.allowed, result.sites);
    assert.deepEqual(result.stale, []);
    assert.equal(result.byReason.S1, JSON.parse(fs.readFileSync(baselinePath, 'utf8')).sites
      .filter((row) => row.reason === 'S1').length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('A baseline row whose site no longer exists is reported stale', () => {
  const { root } = makeTempTree();
  try {
    const baselinePath = writeBaseline(root, 'baseline-stale.json', (baseline) => {
      baseline.sites.push({
        file: path.join('packages', 'ctm', 'public', 'index.html'),
        fn: 'noSuchFunction',
        ordinal: 1,
        reason: 'G',
        note: 'test fixture row for a function that does not exist',
      });
    });
    const result = runRafSiteLint({ repoRoot: root, baselinePath });
    assert.equal(result.ok, false, 'a stale row must fail the lint');
    assert.equal(result.stale.length, 1);
    assert.equal(result.stale[0].fn, 'noSuchFunction');
    assert.ok(result.errors.some((error) => error.includes('stale baseline row') && error.includes('noSuchFunction#1')),
      `expected a stale-row error, saw:\n${result.errors.join('\n')}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('The CLI exits 0 on the committed baseline with totals, and 1 on a stale row', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raf-site-lint-cli-'));
  try {
    const committed = spawnSync(process.execPath, [LINT_BIN, '--baseline', BASELINE_PATH, '--json'], {
      cwd: PROJECT_DIR,
      encoding: 'utf8',
    });
    assert.equal(committed.status, 0, `expected exit 0, saw ${committed.status}; stderr: ${committed.stderr}`);
    const json = JSON.parse(committed.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.allowed, json.sites, 'allowed == sites');
    assert.deepEqual(json.stale, []);
    assert.equal(json.primitive, 2, 'the two direct requestAnimationFrame calls inside requestOwnerFrame');
    assert.deepEqual(Object.keys(json.byReason).sort(), ['B', 'F', 'G', 'S1']);
    assert.equal(json.byReason.G + json.byReason.F + json.byReason.B + json.byReason.S1,
      json.sites - json.primitive, 'every non-primitive site carries exactly one reason');

    const stalePath = writeBaseline(root, 'baseline-stale-cli.json', (baseline) => {
      baseline.sites.push({
        file: path.join('packages', 'ctm', 'public', 'index.html'),
        fn: 'noSuchFunction',
        ordinal: 1,
        reason: 'G',
        note: 'test fixture row for a function that does not exist',
      });
    });
    const stale = spawnSync(process.execPath, [LINT_BIN, '--baseline', stalePath, '--report'], {
      cwd: PROJECT_DIR,
      encoding: 'utf8',
    });
    assert.equal(stale.status, 1, `expected exit 1, saw ${stale.status}; stdout: ${stale.stdout}`);
    assert.match(stale.stdout, /raf-site-lint: \d+ first-party requestAnimationFrame site\(s\)/);
    assert.match(stale.stdout, /allowed: \d+\/\d+/);
    assert.match(stale.stderr, /stale baseline row/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
