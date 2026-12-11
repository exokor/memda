'use strict';

// The census helper is the
// evidence base for the idle-wake rAF work, so it is pinned here — a census that silently stops
// seeing call sites would make every downstream count (and every "the instrument is covered" claim)
// a lie.
//
// Replaced the COUNT pin with the reason lint: a count says nothing about why a site is bare and
// drifts on every unrelated edit. What is pinned now is "the census parses everything" plus "every
// first-party site is either inside requestOwnerFrame or listed with a reason in
// lint/raf-site-baseline.json" (tests-integration/raf-site-lint.test.js proves the lint
// itself; this file proves the tree satisfies it). The counts are still PRINTED by the CLI:
//   PATH="/Users/example/.local/bin:$PATH" node bin/lib/raf-census.js "$(cd .. && pwd)"

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { censusRequestAnimationFrameSites } = require('./helpers/raf-census');
const { runRafSiteLint } = require('../bin/raf-site-lint');

// `<monorepo>/packages/ctm/tests` -> `<monorepo>`, the root the CLI evidence command is run with.
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const BASELINE_PATH = path.join(__dirname, '..', 'lint', 'raf-site-baseline.json');
const VENDOR_MARKER = `${path.sep}public${path.sep}js${path.sep}vendor${path.sep}`;

let cached = null;
function census() {
  if (!cached) cached = censusRequestAnimationFrameSites(REPO_ROOT);
  return cached;
}

const isVendor = (site) => site.file.includes(VENDOR_MARKER);

test('the census parses every file without error and every site carries a shape and a line', () => {
  const result = census();
  assert.deepEqual(result.errs, [], 'no file may fail to parse');
  assert.equal(result.sites.length, result.total, 'total must be the site count');
  const summary = {};
  for (const site of result.sites) summary[site.shape] = (summary[site.shape] || 0) + 1;
  assert.deepEqual(result.summary, summary, 'summary must match the site list');
  for (const site of result.sites) {
    assert.ok(typeof site.file === 'string' && site.file.length > 0, 'every site has a file');
    assert.ok(!path.isAbsolute(site.file), `file paths must stay relative to the repo root, saw ${site.file}`);
    assert.ok(Number.isInteger(site.line) && site.line > 0, `every site has a 1-based line, saw ${site.line}`);
    assert.ok(['BARE', 'SLOT-ASSIGNED', 'OTHER'].includes(site.shape), `unknown shape ${site.shape}`);
    assert.ok(Array.isArray(site.enclosing), 'every site carries its enclosing-function chain');
  }
});

test('every vendored site stays under public/js/vendor and the census is first-party + vendor', () => {
  const all = census().sites;
  const vendor = all.filter(isVendor);
  const firstParty = all.filter((site) => !isVendor(site));
  assert.ok(vendor.length > 0, 'the census must still see vendored rAF sites');
  assert.equal(firstParty.length + vendor.length, all.length, 'every site is either vendor or first-party');
  for (const site of vendor) {
    assert.ok(site.file.includes(path.join('public', 'js', 'vendor')), `vendor path, saw ${site.file}`);
  }
});

test('the reason lint passes against the committed lint/raf-site-baseline.json', () => {
  const result = runRafSiteLint({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
  assert.equal(result.ok, true, `raf-site-lint must pass for the committed baseline:\n${result.errors.join('\n')}`);
});

test('every first-party site is allowed and no baseline row is stale (allowed === sites)', () => {
  const result = runRafSiteLint({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
  assert.equal(result.sites, census().sites.filter((site) => !isVendor(site)).length,
    'the lint and the census must see the same first-party sites');
  assert.equal(result.allowed, result.sites,
    `unlisted sites are a design bug, not a baseline row: ${JSON.stringify(result.unlisted)}`);
  assert.deepEqual(result.stale, [], 'a stale row must be removed in the same commit as the site');
});

test('the module surface is the one the CLI and the tests share', () => {
  // The CLI (require.main) is exercised by the evidence command; pinning the key set here keeps
  // the module form and the JSON file from drifting apart.
  const result = census();
  assert.deepEqual(Object.keys(result).sort(), ['errs', 'sites', 'summary', 'total']);
});
