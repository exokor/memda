'use strict';

// packages/installer/tests/legacy-names.test.js — pins the ONE legacy module.
//
// packages/installer/lib/legacy-names.js is the single home of every old-install value the migrator
// and the runtime compat readers must still recognise. It no longer encodes the former brand: it reads
// the brand ONCE, at load, from the private data file `MEMDA_LEGACY_BRAND_FILE` names (contract
// `memda-legacy-brand/1`). These tests run against a MADE-UP brand (tests/helpers/legacy-brand-fixture)
// so they never spell the product's former one, and pin the two properties that make the module safe:
// it derives every value from the file's two letters, and it carries no brand spelling as a literal.
//
// The fixture is required FIRST, before any product module, so legacy-names.js reads it on load.

const fixture = require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { LEGACY, CURRENT, renameSpelling } = require('../lib/brand');
const legacyNames = require('../lib/legacy-names');

const MODULE_PATH = path.join(__dirname, '..', 'lib', 'legacy-names.js');
const MODULE_TEXT = fs.readFileSync(MODULE_PATH, 'utf8');
// The decoder helper's name, assembled from parts so this file never writes the banned token itself.
const DECODER_CALL = ['from', 'CharCode'].join('');

// The twelve spellings, derived here from the fixture's own letters.
const { stem, final, bare } = fixture;
const CAP = stem[0].toUpperCase() + stem.slice(1);
const UP = stem.toUpperCase();
const FL = final;
const FU = final.toUpperCase();
const EXPECTED_SPELLINGS = [
  `${CAP}-${FU}`, `${CAP}-${FL}`, `${CAP}_${FU}`, `${CAP}${FU}`, `${CAP}${FL}`,
  `${UP}-${FU}`, `${UP}_${FU}`, `${UP}${FU}`,
  `${stem}-${FL}`, `${stem}_${FL}`, `${stem}${FU}`, `${stem}${FL}`,
];

test('the module loads a brand from the data file, not from character codes', () => {
  assert.equal(legacyNames.available, true);
  assert.equal(legacyNames.loadError, null);
  assert.equal(legacyNames.BARE_WORD, bare);
  assert.equal(MODULE_TEXT.includes(DECODER_CALL), false, 'module text still decodes character codes');
  assert.equal(MODULE_TEXT.includes('memda-legacy-brand/1'), true, 'module text names the contract');
});

test('the twelve spellings are the migrator order, longest spelling of each case first', () => {
  assert.deepEqual([...legacyNames.SPELLINGS], EXPECTED_SPELLINGS);
  assert.deepEqual([...fixture.spellings], EXPECTED_SPELLINGS);
  assert.equal(new Set(legacyNames.SPELLINGS).size, legacyNames.SPELLINGS.length);
  assert.ok(Object.isFrozen(legacyNames.SPELLINGS));
});

test('legacy deep-equals brand.js LEGACY (the migrator maps from these values)', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(legacyNames.legacy)), JSON.parse(JSON.stringify(LEGACY)));
  assert.deepEqual(Object.keys(legacyNames.legacy), Object.keys(LEGACY));
  assert.equal(legacyNames.legacy.identityPrefix, LEGACY.identityPrefix);
  assert.equal(legacyNames.legacy.homeDirName, LEGACY.homeDirName);
  assert.equal(legacyNames.legacy.spellings, LEGACY.spellings);
});

test('LEGACY is frozen, and so are its nested groups', () => {
  assert.ok(Object.isFrozen(LEGACY));
  assert.ok(Object.isFrozen(LEGACY.retiredEnvNames));
  assert.ok(Object.isFrozen(LEGACY.spellings));
  assert.ok(Object.isFrozen(LEGACY.mcpToolNames));
  assert.ok(Object.isFrozen(LEGACY.pluginMcpToolNames));
});

test('the retired env table has 50 rows and both directions', () => {
  assert.equal(Object.keys(LEGACY.retiredEnvNames).length, 50);
  const plain = legacyNames.envName('API_TOKEN', true);
  const underscore = legacyNames.envName('API_TOKEN', false);
  assert.equal(plain.startsWith(legacyNames.SPELLINGS[7]), true);
  assert.equal(underscore.startsWith(legacyNames.SPELLINGS[6]), true);
  assert.equal(LEGACY.retiredEnvNames[plain], underscore);
  assert.equal(LEGACY.retiredEnvNames[legacyNames.envName('PLUGINS', false)], legacyNames.envName('PLUGINS', true));
});

test('the MCP registry list is built from the bare word and is sorted', () => {
  assert.equal(LEGACY.mcpToolNames.length, 100);
  assert.ok(LEGACY.mcpToolNames[0].startsWith('ask_'));
  for (const name of LEGACY.mcpToolNames) {
    assert.ok(name.includes(legacyNames.BARE_WORD), `${name} carries no brand word`);
  }
  const sorted = [...LEGACY.mcpToolNames].sort();
  assert.deepEqual(sorted, [...LEGACY.mcpToolNames]);
});

test('the derived compat values keep their legacy spelling', () => {
  assert.equal(legacyNames.IDENTITY_PREFIX, `${legacyNames.BARE_WORD}-`);
  assert.equal(legacyNames.TRANSCRIPT_PART_TYPE, `${legacyNames.BARE_WORD}_part`);
  assert.equal(legacyNames.TRANSCRIPT_PROVIDER, legacyNames.BARE_WORD);
  assert.equal(legacyNames.TOOLS_LAYOUT.agentDir, legacyNames.SPELLINGS[8]);
  assert.equal(legacyNames.TOOLS_LAYOUT.installerDir, `create-${legacyNames.BARE_WORD}`);
  assert.equal(legacyNames.RELAY_ORIGINS.length, 3);
  assert.equal(legacyNames.DEV_SESSION_ID_SOURCE, `${legacyNames.BARE_WORD}-oss-run`);
  assert.equal(legacyNames.REPO_NAME_SOURCE, `\\b(?:${legacyNames.BARE_WORD}-oss|${legacyNames.BARE_WORD}-private)\\b`);
});

test('the keep spans: the two derived from the bare word first, then the data file\'s, in the file order', () => {
  assert.deepEqual(
    [...legacyNames.KEEP_SPAN_SOURCES].map((r) => ({ source: r.source, flags: r.flags })),
    [
      { source: `${fixture.bare}-oss-run`, flags: 'g' },
      { source: `\\b(?:${fixture.bare}-oss|${fixture.bare}-private)\\b`, flags: 'g' },
      ...fixture.DATA.keepSpanSources.map((r) => ({ source: r.source, flags: r.flags })),
    ],
  );
});

test('CURRENT derives its brand-bearing values from LEGACY by the export substitution', () => {
  assert.equal(CURRENT.generatedSessionTitle, renameSpelling(LEGACY.generatedSessionTitle));
  assert.deepEqual([...CURRENT.mcpToolNames], [...LEGACY.mcpToolNames].map((n) => renameSpelling(n)));
});
