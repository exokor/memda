'use strict';

// packages/shared/brand-family.js — the ONE place that answers "every spelling of this name across both build
// families".
//
// This test must pass in BOTH layouts (tools AND the oss export, where every current-brand literal in
// code is renamed to the destination's own brand and the brand table's keep block is held verbatim).
// It therefore never spells a brand: the two layout pairs are simulated through `createBrandFamily`
// with BRAND-FREE synthetic spellings, and the one default-instance assertion reads its expected
// spellings out of the brand table the module itself loads.
//
// Run: node --test tests/brand-family.test.js

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads: the legacy
// brand is private data read at run time (packages/installer/lib/legacy-names.js), so without it LEGACY
// derives to an empty list and the destination list no longer lines up with LEGACY.spellings.
require('../packages/installer/tests/helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');

const brandFamily = require('../packages/shared/brand-family.js');
const brand = require('../packages/installer/lib/brand.js');

// Synthetic, brand-free spellings (the export's rename cannot touch them). The destination list
// COLLAPSES two positions onto one spelling, exactly as the real destination brand does (its rename is
// many-to-one), which is what makes the reverse mapping a candidate set.
const CUR = ['Cur-A', 'Cur-B', 'Cur-C'];
const OSS = ['OssA', 'OssA', 'OssB'];
const LEG = ['Leg-A', 'Leg-B', 'Leg-C'];
const TRIPLE = brandFamily.createBrandFamily({ current: CUR, oss: OSS, legacy: LEG });
const IDENTITY = brandFamily.createBrandFamily({ current: CUR, oss: CUR, legacy: CUR });
const EMPTY = brandFamily.createBrandFamily();

const sorted = (values) => [...values].sort();

test('a name with no brand spelling is the same in every family', () => {
  assert.deepEqual(TRIPLE.familySpellings('plain.name'), ['plain.name']);
  assert.deepEqual(TRIPLE.familySpellings(''), []);
  assert.deepEqual(EMPTY.familySpellings('Cur-A.status'), ['Cur-A.status']);
  assert.deepEqual(EMPTY.families(), []);
});

test('one family (current === destination === legacy) collapses to the name itself', () => {
  assert.equal(IDENTITY.families().length, 1);
  assert.deepEqual(IDENTITY.familySpellings('Cur-A.status'), ['Cur-A.status']);
});

test('a name in THIS build\'s own brand maps positionally, one entry per family, current first', () => {
  assert.deepEqual(TRIPLE.familySpellings('Cur-A.status'), ['Cur-A.status', 'OssA.status', 'Leg-A.status']);
  assert.deepEqual(TRIPLE.familySpellings('Cur-B.status'), ['Cur-B.status', 'OssA.status', 'Leg-B.status']);
  assert.equal(TRIPLE.familySpellings('Cur-C.status')[0], 'Cur-C.status');
});

test('the destination brand\'s collapsed spelling expands to every position it could have come from', () => {
  const candidates = TRIPLE.familySpellings('OssA.status');
  assert.deepEqual(candidates, ['Cur-A.status', 'Cur-B.status', 'OssA.status', 'Leg-A.status', 'Leg-B.status']);
  // Every candidate is a spelling this build's own brand uses, so a caller can look one up.
  assert.ok(candidates.includes('Cur-A.status'));
  assert.ok(candidates.includes('Cur-B.status'));
  // An unambiguous destination spelling still maps onto its own position only.
  assert.deepEqual(TRIPLE.familySpellings('OssB.status'), ['Cur-C.status', 'OssB.status', 'Leg-C.status']);
});

test('familySpellings is de-duplicated and never empty for a non-empty name', () => {
  for (const name of ['Cur-A', 'OssA', 'Leg-A', 'Cur-A.status', 'plain']) {
    const out = TRIPLE.familySpellings(name);
    assert.equal(new Set(out).size, out.length, `${name} is de-duplicated`);
    assert.ok(out.length >= 1, `${name} has at least one spelling`);
  }
});

test('readFamilyField reads the field under ANY family\'s spelling of its name', () => {
  assert.equal(TRIPLE.readFamilyField({ OssA: 'http://other' }, 'Cur-A'), 'http://other');
  assert.equal(TRIPLE.readFamilyField({ 'Leg-A': 'http://legacy' }, 'Cur-A'), 'http://legacy');
  assert.equal(TRIPLE.readFamilyField({ 'Cur-A': 'http://own' }, 'Cur-A'), 'http://own');
  // Several names are tried in the order given, so a caller can list a camelCase and a snake_case form.
  assert.equal(TRIPLE.readFamilyField({ OssB: 'http://third' }, 'Cur-A', 'Cur-C'), 'http://third');
  assert.equal(TRIPLE.readFamilyField({ 'Cur-A': 'first', 'Cur-C': 'second' }, 'Cur-A', 'Cur-C'), 'first');
});

test('readFamilyField treats a missing, empty or whitespace-only field as absent', () => {
  assert.equal(TRIPLE.readFamilyField({}, 'Cur-A'), undefined);
  assert.equal(TRIPLE.readFamilyField(null, 'Cur-A'), undefined);
  assert.equal(TRIPLE.readFamilyField('a string', 'Cur-A'), undefined);
  assert.equal(TRIPLE.readFamilyField({ OssA: '' }, 'Cur-A'), undefined);
  assert.equal(TRIPLE.readFamilyField({ OssA: '   ' }, 'Cur-A'), undefined);
  assert.equal(TRIPLE.readFamilyField({ OssA: 'http://x' }, 'Cur-A'), 'http://x');
});

test('a name in THIS build\'s brand is understood as the other family\'s spelling, in both layouts', () => {
  // Read the expected spellings out of the brand table the module loads, so this assertion holds
  // whether the current brand is the tools one or the renamed destination one.
  const current = brand.CURRENT.spellings;
  const legacy = brand.LEGACY.spellings;
  assert.equal(brand.LEGACY.ossBrandSpellings.length, legacy.length, 'the destination list is position-aligned with LEGACY.spellings');
  const last = legacy.length - 1;
  // The bare lowercase brand, in each family: the name is built from the table, never spelt here.
  const own = `${current[last]}Url`;
  const carried = `${legacy[last]}Url`;
  const other = `${brand.LEGACY.ossBrandSpellings[last]}Url`;
  assert.equal(brandFamily.familySpellings(carried)[0], own, 'the carried spelling is read as THIS build\'s own');
  assert.ok(brandFamily.familySpellings(carried).includes(other), 'and as the destination brand\'s');
  assert.equal(brandFamily.familySpellings(own)[0], own);
  assert.ok(brandFamily.brandFamilies().length >= 1);
  // With a brand table reachable and the two brands distinct, the families are the current one first.
  assert.deepEqual(brandFamily.brandFamilies()[0], [...current]);
});
