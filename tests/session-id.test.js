'use strict';

// packages/shared/session-id.js — the ONE session-prefix decision.
//
// This test must pass in BOTH layouts (tools AND the oss export, where every `memda-` literal in
// code is renamed to the destination's own prefix). It therefore never spells a brand: the export
// pair is simulated with BRAND-FREE synthetic prefixes ('cur-' / 'leg-', which the rename cannot
// touch), and the real prefix is read from the module's own `SESSION_ID_PREFIX`.
//
// Run: node --test tests/session-id.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sessionId = require('../packages/shared/session-id.js');

const CUR = 'cur-';
const LEG = 'leg-';
const IDENTITY = sessionId.createSessionIdHelpers({ current: CUR, legacy: CUR });
const PAIR = sessionId.createSessionIdHelpers({ current: CUR, legacy: LEG });
const BARE = '00000000-0000-4000-8000-000000000001';

test('module defaults: the current prefix is this build\'s own, first, and de-duplicated', () => {
  assert.equal(typeof sessionId.SESSION_ID_PREFIX, 'string');
  assert.ok(sessionId.SESSION_ID_PREFIX.length > 0);
  const prefixes = sessionId.sessionIdPrefixes();
  assert.equal(prefixes[0], sessionId.SESSION_ID_PREFIX, 'current first');
  assert.equal(new Set(prefixes).size, prefixes.length, 'de-duplicated');
  assert.ok(prefixes.length >= 1);
});

test('an identity pair (legacy === current) has exactly one prefix and mints it', () => {
  assert.deepEqual(IDENTITY.sessionIdPrefixes(), [CUR]);
  assert.deepEqual(IDENTITY.sessionIdCandidates(BARE), [BARE, `${CUR}${BARE}`]);
  assert.equal(IDENTITY.mintSessionId('abc'), `${CUR}abc`);
  assert.equal(IDENTITY.hasSessionIdPrefix(`${CUR}abc`), true);
  assert.equal(IDENTITY.hasSessionIdPrefix('other-abc'), false);
  assert.equal(IDENTITY.stripSessionIdPrefix(`${CUR}abc`), 'abc');
  assert.equal(IDENTITY.stripSessionIdPrefix('abc'), 'abc');
});

test('a two-prefix pair accepts BOTH, current first', () => {
  assert.deepEqual(PAIR.sessionIdPrefixes(), [CUR, LEG]);
  assert.equal(PAIR.hasSessionIdPrefix(`${LEG}carried`), true);
  assert.equal(PAIR.hasSessionIdPrefix(`${CUR}fresh`), true);
  assert.equal(PAIR.hasSessionIdPrefix('other'), false);
  assert.equal(PAIR.stripSessionIdPrefix(`${LEG}carried`), 'carried');
  assert.equal(PAIR.stripSessionIdPrefix(`${CUR}fresh`), 'fresh');
  assert.equal(PAIR.stripSessionIdPrefix('bare'), 'bare');
});

test('sessionIdSpellings: the id ITSELF first, then each prefix + bare form (current first)', () => {
  assert.deepEqual(PAIR.sessionIdSpellings(`${LEG}abc`), [`${LEG}abc`, `${CUR}abc`]);
  assert.deepEqual(PAIR.sessionIdSpellings(`${CUR}abc`), [`${CUR}abc`, `${LEG}abc`]);
  // A BARE id is the only case that gains a prefixed form; an already-prefixed id never gains a bare
  // alias (the contract this case makes provable).
  assert.deepEqual(PAIR.sessionIdSpellings('abc'), ['abc', `${CUR}abc`, `${LEG}abc`]);
  assert.deepEqual(IDENTITY.sessionIdSpellings(`${CUR}abc`), [`${CUR}abc`]);
  assert.deepEqual(PAIR.sessionIdSpellings(''), []);
});

test('sessionIdCandidates: the spellings plus the BARE ALIAS LAST, de-duplicated', () => {
  assert.deepEqual(PAIR.sessionIdCandidates(`${LEG}abc`), [`${LEG}abc`, `${CUR}abc`, 'abc']);
  assert.deepEqual(PAIR.sessionIdCandidates(`${CUR}abc`), [`${CUR}abc`, `${LEG}abc`, 'abc']);
  assert.deepEqual(PAIR.sessionIdCandidates('abc'), ['abc', `${CUR}abc`, `${LEG}abc`]);
  assert.deepEqual(PAIR.sessionIdCandidates(''), []);
  assert.deepEqual(sessionId.sessionIdCandidates(''), []);
});

test('an identity pair (legacy === current) returns ONE candidate set equal to the old code output', () => {
  // The identity condition: with the two prefixes equal every function collapses to the pre-helper
  // behaviour — {id, prefixed id} for a bare id, {id} for an already-prefixed one.
  assert.deepEqual(IDENTITY.sessionIdCandidates(BARE), [BARE, `${CUR}${BARE}`]);
  assert.deepEqual(IDENTITY.sessionIdCandidates(`${CUR}${BARE}`), [`${CUR}${BARE}`, BARE]);
  assert.deepEqual(IDENTITY.sessionIdSpellings(BARE), [BARE, `${CUR}${BARE}`]);
  assert.deepEqual(IDENTITY.sessionIdSpellings(`${CUR}${BARE}`), [`${CUR}${BARE}`]);
});

test('odd shapes: <prefix>claude-<uuid> and <prefix><non-uuid word>', () => {
  const claude = `${LEG}claude-${BARE}`;
  assert.equal(PAIR.stripSessionIdPrefix(claude), `claude-${BARE}`);
  assert.equal(PAIR.hasSessionIdPrefix(claude), true);
  assert.deepEqual(PAIR.sessionIdSpellings(claude), [claude, `${CUR}claude-${BARE}`]);
  assert.deepEqual(PAIR.sessionIdCandidates(claude), [claude, `${CUR}claude-${BARE}`, `claude-${BARE}`]);
  assert.equal(PAIR.mintSessionId(claude), `${CUR}claude-${BARE}`);
  // No uuid shape is assumed anywhere: a non-uuid word behaves identically.
  assert.equal(PAIR.stripSessionIdPrefix(`${LEG}not-a-uuid`), 'not-a-uuid');
  assert.deepEqual(PAIR.sessionIdCandidates(`${LEG}not-a-uuid`), [`${LEG}not-a-uuid`, `${CUR}not-a-uuid`, 'not-a-uuid']);
});

test('mintSessionId always mints the CURRENT prefix (an existing id is normalised, never doubled)', () => {
  assert.equal(PAIR.mintSessionId('abc'), `${CUR}abc`);
  assert.equal(PAIR.mintSessionId(`${LEG}abc`), `${CUR}abc`);
});

test('resolveSessionAgentId: a carried LEGACY id wins when it exists', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-id-')));
  try {
    fs.writeFileSync(path.join(dir, `${LEG}${BARE}.jsonl`), '');
    const exists = (candidate) => fs.existsSync(path.join(dir, `${candidate}.jsonl`));
    assert.equal(PAIR.resolveSessionAgentId(BARE, { exists }), `${LEG}${BARE}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSessionAgentId: a brand-new session mints the current prefix', () => {
  const exists = () => false;
  assert.equal(PAIR.resolveSessionAgentId('abc', { exists }), `${CUR}abc`);
  assert.equal(PAIR.resolveSessionAgentId('abc'), `${CUR}abc`);
  assert.equal(PAIR.resolveSessionAgentId('', { exists }), '');
});

test('resolveSessionAgentId: a throwing probe reads as not-found, never a crash', () => {
  assert.equal(PAIR.resolveSessionAgentId('abc', { exists: () => { throw new Error('boom'); } }), `${CUR}abc`);
});

test('resolveSessionAgentId: one prefix (legacy === current) probes the prefixed spelling, then the bare alias', () => {
  const single = sessionId.createSessionIdHelpers({ current: CUR, legacy: CUR });
  const seen = [];
  assert.equal(single.resolveSessionAgentId(BARE, { exists(c) { seen.push(c); return true; } }), `${CUR}${BARE}`);
  assert.deepEqual(seen, [`${CUR}${BARE}`]);
  assert.equal(single.resolveSessionAgentId(BARE, { exists: (c) => c === BARE }), BARE,
    'a bare-only transcript resolves instead of being re-minted');
});

test('with no explicit legacy, the brand table supplies it (or falls back to current)', () => {
  const fromTable = sessionId.createSessionIdHelpers({ current: CUR });
  const prefixes = fromTable.sessionIdPrefixes();
  assert.equal(prefixes[0], CUR);
  assert.ok(prefixes.length === 1 || typeof prefixes[1] === 'string');
  assert.deepEqual(sessionId.createSessionIdHelpers().sessionIdPrefixes(), sessionId.sessionIdPrefixes());
});

// A Memda install of the exported shared package reaches no brand table (its manifest names no
// installer dependency). The reader must still recognise the carried legacy spelling, or a migrated
// `<legacy prefix><uuid>.jsonl` transcript reads as zero messages.
function loadSessionIdWithBrandTableUnreachable() {
  const Module = require('node:module');
  const target = require.resolve('../packages/shared/session-id.js');
  const saved = require.cache[target];
  const realLoad = Module._load;
  Module._load = function patched(request, parent, ...rest) {
    if (parent && parent.filename === target
        && (request === '../installer/lib/brand.js' || request === './brand.js')) {
      const err = new Error(`Cannot find module '${request}'`);
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
    return realLoad.call(this, request, parent, ...rest);
  };
  try {
    delete require.cache[target];
    return require('../packages/shared/session-id.js');
  } finally {
    Module._load = realLoad;
    if (saved) require.cache[target] = saved; else delete require.cache[target];
  }
}

test('brand table unreachable: a carried legacy-prefixed transcript still resolves under a renamed current prefix', () => {
  const isolated = loadSessionIdWithBrandTableUnreachable();
  const legacy = sessionId.createSessionIdHelpers({ current: 'other-' }).sessionIdPrefixes()[1];
  const pair = isolated.createSessionIdHelpers({ current: 'memda-' });
  assert.deepEqual(pair.sessionIdPrefixes(), ['memda-', legacy]);
  assert.ok(pair.sessionIdCandidates(BARE).includes(`${legacy}${BARE}`));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-id-fallback-')));
  try {
    fs.writeFileSync(path.join(dir, `${legacy}${BARE}.jsonl`), '');
    const exists = (candidate) => fs.existsSync(path.join(dir, `${candidate}.jsonl`));
    assert.equal(pair.resolveSessionAgentId(BARE, { exists }), `${legacy}${BARE}`);
    assert.deepEqual(fs.readdirSync(dir), [`${legacy}${BARE}.jsonl`], 'no fresh current-prefix stub');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── packages/shared/transcript-record-type.js — the ONE record-type decision ────────────────────────────────
//
// A carried Memda chat transcript's assistant-part records hold `type: '<legacy brand>_part'` and
// `provider: '<legacy brand>'`; the export's rename turns every COMPARISON literal in the readers into
// the destination brand, so without a shared both-spelling reader a carried session reads as user
// messages only. This is the module's own no-op-or-both contract. Like the session-id block above, it
// never spells a brand: the export pair is simulated through the factory with brand-free synthetic
// constants ('cur' / 'leg'), and the real pair is read from the module's own exports.

const recordType = require('../packages/shared/transcript-record-type.js');

const CUR_TYPE = 'cur_part';
const LEG_TYPE = 'leg_part';
const CUR_PROVIDER = 'curprov';
const LEG_PROVIDER = 'legprov';

test('record type: the current spelling is this build\'s own, first, and de-duplicated', () => {
  assert.equal(typeof recordType.PART_RECORD_TYPE, 'string');
  assert.ok(recordType.PART_RECORD_TYPE.length > 0);
  assert.equal(typeof recordType.LEGACY_PART_RECORD_TYPE, 'string');
  assert.equal(recordType.PART_RECORD_TYPES[0], recordType.PART_RECORD_TYPE, 'current first');
  assert.equal(new Set(recordType.PART_RECORD_TYPES).size, recordType.PART_RECORD_TYPES.length, 'de-duplicated');
  assert.ok(recordType.PART_RECORD_TYPES.includes(recordType.LEGACY_PART_RECORD_TYPE));
  assert.equal(recordType.PROVIDER_VALUES[0], recordType.MEMDA_PROVIDER, 'current provider first');
  assert.ok(recordType.PROVIDER_VALUES.includes(recordType.LEGACY_PROVIDER));
});

test('record type: a two-spelling pair accepts BOTH spellings (the export pair)', () => {
  const pair = recordType.createPartRecordTypeHelpers({
    current: CUR_TYPE, legacy: LEG_TYPE, provider: CUR_PROVIDER, legacyProvider: LEG_PROVIDER,
  });
  assert.deepEqual(pair.PART_RECORD_TYPES, [CUR_TYPE, LEG_TYPE]);
  assert.deepEqual(pair.PROVIDER_VALUES, [CUR_PROVIDER, LEG_PROVIDER]);
  for (const type of [CUR_TYPE, LEG_TYPE]) {
    assert.equal(pair.isPartRecordType(type), true, `accepts ${type}`);
    assert.equal(pair.isPartRecord({ type }), true, `a record of ${type}`);
  }
  assert.equal(pair.isPartRecordType('other_part'), false);
  assert.equal(pair.isPartRecordType(undefined), false);
  assert.equal(pair.isPartRecord({ type: 'other_part' }), false);
  assert.equal(pair.isPartRecord(null), false);
  assert.equal(pair.isPartRecord(CUR_TYPE), false, 'a bare string is not a record');
  for (const provider of [CUR_PROVIDER, LEG_PROVIDER]) {
    assert.equal(pair.isMemdaProvider(provider), true, `accepts provider ${provider}`);
    assert.equal(pair.isMemdaEntry({ provider, type: 'user' }), true);
  }
  assert.equal(pair.isMemdaProvider('other'), false);
  assert.equal(pair.isMemdaEntry({ provider: 'other', type: 'user' }), false);
  assert.equal(pair.isMemdaEntry({ type: CUR_TYPE }), true, 'a part record is a Memda entry');
  assert.equal(pair.isMemdaEntry(null), false);
});

test('record type: an identity pair (legacy === current) is the tools no-op — one spelling per list', () => {
  const identity = recordType.createPartRecordTypeHelpers({
    current: CUR_TYPE, legacy: CUR_TYPE, provider: CUR_PROVIDER, legacyProvider: CUR_PROVIDER,
  });
  assert.deepEqual(identity.PART_RECORD_TYPES, [CUR_TYPE]);
  assert.deepEqual(identity.PROVIDER_VALUES, [CUR_PROVIDER]);
  assert.equal(identity.isPartRecordType(CUR_TYPE), true);
  assert.equal(identity.isPartRecordType(LEG_TYPE), false, 'with no legacy pair there is nothing else to accept');
  // ... and the module defaults read exactly as the pre-helper literal did.
  assert.equal(recordType.isPartRecordType(recordType.PART_RECORD_TYPE), true);
  assert.equal(recordType.isPartRecord({}), false);
  assert.equal(recordType.isMemdaProvider(recordType.MEMDA_PROVIDER), true);
});
