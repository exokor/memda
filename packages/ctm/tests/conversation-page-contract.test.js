'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const Contract = require('../public/js/conversation-page-contract');

const historyProofSourcePath = path.join(__dirname, '../public/js/history-view-proof.js');

function loadHistoryViewProof() {
  try {
    return require('../public/js/history-view-proof');
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND'
      && error.message.includes("'../public/js/history-view-proof'")
      && !fs.existsSync(historyProofSourcePath)) return null;
    throw error;
  }
}

function proof(overrides = {}) {
  return {
    version: 1,
    serverBootId: '5e557795-5e55-1063-841b-da6060024cbf',
    storeEpoch: '0123456789abcdef0123456789abcdef',
    canonicalSessionId: 'session\u0000identity',
    view: 'conversation-v4',
    population: 'materialized',
    historyLifetimeId: 'fedcba9876543210fedcba9876543210',
    orderingRevision: '9007199254740993',
    ...overrides,
  };
}

function requireHistoryViewProof() {
  const api = loadHistoryViewProof();
  assert.ok(api, 'history-view-proof codec must exist');
  assert.deepEqual(Object.keys(api).sort(), ['normalizeHistoryViewProof', 'sameHistoryViewProof']);
  return api;
}

function v4Page(overrides = {}) {
  return {
    contractVersion: 4,
    status: 'ready',
    generation: '2',
    turns: [{ turnId: 't1', ordinal: 0, kind: 'human', entries: [] }],
    hasOlder: true,
    olderCursor: '000001|t1|2',
    hasNewer: false,
    turnCount: 12,
    rowHwm: { maxRowId: 91, indexSpace: 'global-item-id' },
    ...overrides,
  };
}

test('the module exposes exactly the page normalizer and the HWM normalizer', () => {
  assert.deepEqual(Object.keys(Contract).sort(), ['normalizeConversationHwm', 'normalizeConversationPage']);
});

test('v4 normalization carries turns, edge cursors and verdicts through', () => {
  const page = Contract.normalizeConversationPage(v4Page());
  assert.equal(page.contractVersion, 4);
  assert.equal(page.legacy, false);
  assert.equal(page.status, 'ready');
  assert.equal(page.generation, '2');
  assert.equal(page.turns.length, 1);
  assert.equal(page.hasOlder, true);
  assert.equal(page.olderCursor, '000001|t1|2');
  assert.equal(page.hasNewer, false);
  assert.equal(page.newerCursor, null);
  assert.equal(page.turnCount, 12);
  assert.equal(page.has_more, true);
  assert.equal(page.transient, false);
  assert.equal(page.catchingUp, false);
  assert.equal(page.coverage.authoritative, true);
  assert.equal(page.rowHwm.maxRowId, 91);
});

test('v4 syncing status reads as catching up and non-authoritative', () => {
  const page = Contract.normalizeConversationPage(v4Page({ status: 'syncing' }));
  assert.equal(page.catchingUp, true);
  assert.equal(page.coverage.authoritative, false);
  assert.equal(page.result.status, 'syncing');
});

test('a 409 range-invalidated body keeps its reprime hint', () => {
  const page = Contract.normalizeConversationPage({
    contractVersion: 4, status: 'range-invalidated', generation: '3', reprimeAround: 7,
  });
  assert.equal(page.status, 'range-invalidated');
  assert.equal(page.reprimeAround, 7);
  assert.deepEqual(page.turns, []);
});

test('missing projection epoch stays null even when row counters exist', () => {
  const page = Contract.normalizeConversationPage(v4Page({
    rowHwm: { maxRowId: 91, maxMessageIndex: 7, rowCount: 8 },
  }));
  assert.deepEqual(page.rowHwm, {
    projectionEpoch: null,
    maxRowId: 91,
    maxMessageIndex: 7,
    rowCount: 8,
    rowMaxTimestamp: '',
  });
});

test('the server\'s degraded pending envelope normalizes to a transient page with its retry hint', () => {
  const page = Contract.normalizeConversationPage({
    contractVersion: 2,
    messages: [],
    result: { status: 'degraded', source: 'row_import_pending', reason: 'canonical_rows_not_ready', transient: true },
    retryAfterMs: 750,
  });
  assert.equal(page.transient, true);
  assert.equal(page.retryAfterMs, 750);
  assert.deepEqual(page.turns, []);
  assert.equal(page.coverage.authoritative, false);
  assert.deepEqual(page.result, {
    status: 'degraded', source: 'row_import_pending', reason: 'canonical_rows_not_ready', transient: true,
  });
});

test('any other non-v4 body is an unexpected contract, never content', () => {
  for (const body of [
    { contractVersion: 3, records: [{ id: 'r1' }] },
    { contractVersion: 2, messages: [{ id: 'm1' }], result: { status: 'ok' } },
    [{ id: 'legacy' }],
    null,
  ]) {
    const page = Contract.normalizeConversationPage(body);
    assert.equal(page.transient, false);
    assert.equal(page.status, 'unexpected');
    assert.notEqual(page.contractVersion, 4);
    assert.deepEqual(page.turns, []);
    assert.equal(page.coverage.authoritative, false);
  }
});

test('v4 normalization passes humanTurns through only as a finite number', () => {
  assert.equal(Contract.normalizeConversationPage(v4Page({ humanTurns: 3 })).humanTurns, 3);
  assert.equal(Contract.normalizeConversationPage(v4Page({ humanTurns: 0 })).humanTurns, 0);
  assert.equal(Contract.normalizeConversationPage(v4Page()).humanTurns, null);
  assert.equal(Contract.normalizeConversationPage(v4Page({ humanTurns: '' })).humanTurns, null);
  assert.equal(Contract.normalizeConversationPage(v4Page({ humanTurns: '2' })).humanTurns, null);
});

test('history view proof leaf exposes only its codec pair and freezes an exact materialized scalar copy', () => {
  const HistoryProof = requireHistoryViewProof();
  const input = proof({ extra: { secretLike: 'synthetic-only' } });
  const normalized = HistoryProof.normalizeHistoryViewProof(input);
  assert.deepEqual(Object.keys(normalized).sort(), [
    'canonicalSessionId', 'historyLifetimeId', 'orderingRevision', 'population',
    'serverBootId', 'storeEpoch', 'version', 'view',
  ]);
  assert.ok(Object.isFrozen(normalized));
  assert.notStrictEqual(normalized, input);
  assert.equal(normalized.canonicalSessionId, 'session\u0000identity');
  assert.equal('extra' in normalized, false);
  assert.deepEqual(input.extra, { secretLike: 'synthetic-only' });
});

test('history view proof accepts each view and both population structures', () => {
  const { normalizeHistoryViewProof } = requireHistoryViewProof();
  for (const view of ['memda-messages-v2', 'conversation-v2', 'conversation-v3', 'conversation-v4']) {
    assert.equal(normalizeHistoryViewProof(proof({ view })).view, view);
  }
  const absent = normalizeHistoryViewProof(proof({
    population: 'absent', historyLifetimeId: null, orderingRevision: null,
  }));
  assert.equal(absent.population, 'absent');
  assert.equal(absent.historyLifetimeId, null);
  assert.equal(absent.orderingRevision, null);
  assert.equal(normalizeHistoryViewProof(proof({ population: 'absent' })), null);
});

test('history view proof equality compares all eight scalars and never accepts invalid values', () => {
  const { normalizeHistoryViewProof, sameHistoryViewProof } = requireHistoryViewProof();
  const base = proof();
  assert.equal(sameHistoryViewProof(base, { ...base }), true);
  for (const changed of [
    proof({ serverBootId: '5e556032-5e55-159e-8ec7-46a33afebe30' }),
    proof({ storeEpoch: '1123456789abcdef0123456789abcdef' }),
    proof({ canonicalSessionId: 'another-canonical-session' }),
    proof({ view: 'conversation-v3' }),
    proof({ historyLifetimeId: 'eedcba9876543210fedcba9876543210' }),
    proof({ orderingRevision: '9007199254740992' }),
    proof({ population: 'absent', historyLifetimeId: null, orderingRevision: null }),
  ]) assert.equal(sameHistoryViewProof(base, changed), false);
  for (const key of Object.keys(base)) {
    const changed = { ...base, [key]: key === 'version' ? 2 : `${base[key]}-changed` };
    assert.equal(sameHistoryViewProof(base, changed), false, key);
  }
  assert.equal(sameHistoryViewProof(null, null), false);
  assert.equal(sameHistoryViewProof({ invalid: true }, { invalid: true }), false);
  assert.equal(sameHistoryViewProof(normalizeHistoryViewProof(base), normalizeHistoryViewProof({ ...base })), true);
  const absent = proof({ population: 'absent', historyLifetimeId: null, orderingRevision: null });
  assert.equal(sameHistoryViewProof(absent, { ...absent }), true);
});

test('history view proof reads only own data fields and fails hostile shapes without invoking getters', () => {
  const { normalizeHistoryViewProof, sameHistoryViewProof } = requireHistoryViewProof();
  for (const key of Object.keys(proof())) {
    const missing = proof();
    delete missing[key];
    assert.equal(normalizeHistoryViewProof(missing), null, key);
  }
  const inherited = Object.create(proof());
  assert.equal(normalizeHistoryViewProof(inherited), null);
  let reads = 0;
  const accessor = proof();
  Object.defineProperty(accessor, 'view', { enumerable: true, get() { reads += 1; return 'conversation-v4'; } });
  assert.equal(normalizeHistoryViewProof(accessor), null);
  assert.equal(reads, 0);
  const hostile = new Proxy(proof(), { getOwnPropertyDescriptor() { throw new Error('no descriptors'); } });
  assert.equal(normalizeHistoryViewProof(hostile), null);
  const revocable = Proxy.revocable(proof(), {});
  revocable.revoke();
  assert.doesNotThrow(() => assert.equal(normalizeHistoryViewProof(revocable.proxy), null));
  for (const value of [null, [], 1, 'proof', { ...proof(), version: '1' }, { ...proof(), view: {} }]) {
    assert.equal(normalizeHistoryViewProof(value), null);
    assert.equal(sameHistoryViewProof(value, value), false);
  }
});

test('history view proof rejects noncanonical UUID and hex bytes while preserving opaque session bytes', () => {
  const { normalizeHistoryViewProof } = requireHistoryViewProof();
  for (const overrides of [
    // The first is the noncanonical UPPERCASE twin of the second: the pair is the point of the case.
    { serverBootId: '5E557795-5E55-1063-841B-DA6060024CBF' },
    { serverBootId: '5e557795-5e55-1063-841b-da6060024cbf\n' },
    { serverBootId: '123e4567-e89b-12d3-a456-42661417400' },
    { storeEpoch: '0123456789ABCDEF0123456789abcdef' },
    { storeEpoch: '0123456789abcdef0123456789abcde\n' },
    { historyLifetimeId: 'fedcba9876543210fedcba987654321' },
  ]) assert.equal(normalizeHistoryViewProof(proof(overrides)), null);
  const hugeOpaqueSessionId = `  ${'x'.repeat(8192)}\u0000 `;
  assert.equal(normalizeHistoryViewProof(proof({ canonicalSessionId: hugeOpaqueSessionId })).canonicalSessionId, hugeOpaqueSessionId);
  assert.equal(normalizeHistoryViewProof(proof({ canonicalSessionId: ' \t\n' })), null);
});

test('history view proof preserves SQL ordering revision precision and accepts exactly the signed-64 domain', () => {
  const { normalizeHistoryViewProof } = requireHistoryViewProof();
  for (const value of ['2', '9007199254740992', '9007199254740993', '9223372036854775807']) {
    assert.equal(normalizeHistoryViewProof(proof({ orderingRevision: value })).orderingRevision, value);
  }
  for (const value of ['1', '0', '-2', '2.0', '02', '2e3', ' 2', '2 ', '2\n', '9223372036854775808', 2, 2n]) {
    assert.equal(normalizeHistoryViewProof(proof({ orderingRevision: value })), null, String(value));
  }
});

test('history view proof output survives input mutation and rejects output assignment in strict mode', () => {
  const { normalizeHistoryViewProof } = requireHistoryViewProof();
  const input = proof();
  const normalized = normalizeHistoryViewProof(input);
  input.view = 'conversation-v2';
  input.orderingRevision = '2';
  assert.equal(normalized.view, 'conversation-v4');
  assert.equal(normalized.orderingRevision, '9007199254740993');
  assert.throws(() => { normalized.view = 'conversation-v2'; }, TypeError);
});

test('history view proof ignores unknown synthetic metadata for equality', () => {
  const { sameHistoryViewProof } = requireHistoryViewProof();
  let reads = 0;
  const withAccessorMetadata = proof();
  Object.defineProperty(withAccessorMetadata, 'syntheticMetadata', {
    enumerable: true,
    get() { reads += 1; return { notCredential: 'only-a-test' }; },
  });
  assert.equal(sameHistoryViewProof(
    withAccessorMetadata,
    proof({ syntheticMetadata: { notCredential: 'different-test-data' } }),
  ), true);
  assert.equal(reads, 0);
});

test('history view proof has matching CommonJS and classic-script scalar behavior without Node global pollution', () => {
  const api = requireHistoryViewProof();
  assert.equal(globalThis.CTMHistoryViewProof, undefined);
  const source = fs.readFileSync(historyProofSourcePath, 'utf8');
  const browserGlobal = {};
  vm.runInNewContext(source, { window: browserGlobal });
  assert.deepEqual(Object.keys(browserGlobal.CTMHistoryViewProof).sort(), Object.keys(api).sort());
  const sourceProof = proof();
  const nodeResult = api.normalizeHistoryViewProof(sourceProof);
  const browserResult = browserGlobal.CTMHistoryViewProof.normalizeHistoryViewProof(sourceProof);
  assert.deepEqual({ ...browserResult }, { ...nodeResult });
  assert.ok(Object.isFrozen(browserResult));
  assert.equal(browserGlobal.CTMHistoryViewProof.sameHistoryViewProof(sourceProof, { ...sourceProof }), true);
});

// ---------------------------------------------------------------------------
// Namespace observation carriers: the new module's public API and its
// production wiring.
//
// TESTS-ONLY phase: public/js/history-view-observation-fields.js does not exist
// yet, so every case below is the intended RED. The guarded LITERAL require
// mirrors the codec loader above: `require` supplies the real execution closure
// (a text-only read could not pass), while a MODULE_NOT_FOUND naming THIS exact
// path is the only tolerated absence — any other failure (including a genuine
// dependency error raised inside the module) rethrows. The carrier-free
// compatibility assertions inside these cases (missing-carrier normalizer
// facade, missing-codec outcome) pin legacy behaviour that already holds on the
// base tree; they are not a claim of new RED, and they only execute once the
// module and its source files exist.
// ---------------------------------------------------------------------------

const historyObservationSourcePath = path.join(
  __dirname, '../public/js/history-view-observation-fields.js'
);

// The carrier's whole vocabulary: two proof/error pairs, and nothing else may
// ever appear on the returned container.
const HISTORY_OBSERVATION_NAMES = [
  'historyViewProof',
  'historyViewProofError',
  'resumeHistoryViewProof',
  'resumeHistoryViewProofError',
];

// The exact legacy v4 field set as it stands today (25 explicit fields). The
// carrier copy may only APPEND to these names, never replace or reorder-read
// them.
const V4_PAGE_KEYS = [
  'contractVersion', 'legacy', 'status', 'generation', 'turns', 'hasOlder', 'olderCursor',
  'hasNewer', 'newerCursor', 'turnCount', 'humanTurns', 'outline', 'reprimeAround', 'rowHwm',
  'messages', 'total', 'has_more', 'partial', 'transient', 'catchingUp', 'cacheFresh',
  'freshnessEnvelope', 'result', 'coverage', 'protocol',
];

// The degraded PENDING envelope (lib/conversation-read-protocol.js) keeps its own
// exact legacy field set: `humanTurns` -> `retryAfterMs`, no namespace fields.
const PENDING_PAGE_KEYS = [
  'contractVersion', 'legacy', 'status', 'generation', 'turns', 'hasOlder', 'olderCursor',
  'hasNewer', 'newerCursor', 'turnCount', 'outline', 'reprimeAround', 'rowHwm', 'messages',
  'total', 'has_more', 'partial', 'transient', 'retryAfterMs', 'catchingUp', 'cacheFresh',
  'freshnessEnvelope', 'result', 'coverage', 'protocol',
];

function loadHistoryViewObservationFields() {
  try {
    return require('../public/js/history-view-observation-fields');
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND'
      && error.message.includes("'../public/js/history-view-observation-fields'")
      && !fs.existsSync(historyObservationSourcePath)) return null;
    throw error;
  }
}

function requireHistoryViewObservationFields() {
  const api = loadHistoryViewObservationFields();
  assert.ok(api, 'history-view-observation-fields carrier must exist');
  assert.deepEqual(Object.keys(api).sort(), ['historyViewObservationFields']);
  return api;
}

// A classic-script realm with `window === globalThis`, which is the shape both
// the real browser and every existing module's `root`/`window` resolution
// assumes. Each production file is read with a literal path and EXECUTED in
// order, so passing cannot come from a text pin.
function classicScriptContext() {
  const context = vm.createContext({});
  vm.runInContext('globalThis.window = globalThis;', context);
  return context;
}

const codecSource = () => fs.readFileSync(historyProofSourcePath, 'utf8');
const observationSource = () => fs.readFileSync(historyObservationSourcePath, 'utf8');
const contractSource = () => fs.readFileSync(path.join(__dirname, '../public/js/conversation-page-contract.js'), 'utf8');

test('history observation carrier copies qualified proofs by value for every view and both pairs', () => {
  const { historyViewObservationFields } = requireHistoryViewObservationFields();
  assert.equal(typeof historyViewObservationFields, 'function');
  for (const view of ['memda-messages-v2', 'conversation-v2', 'conversation-v3', 'conversation-v4']) {
    const served = proof({ view, orderingRevision: '9007199254740993' });
    const target = proof({
      view,
      storeEpoch: 'fedcba9876543210fedcba9876543210',
      historyLifetimeId: '0123456789abcdef0123456789abcdef',
      orderingRevision: '9007199254740992',
    });
    const result = historyViewObservationFields(
      { historyViewProof: served, resumeHistoryViewProof: target }, view
    );
    assert.deepEqual(Object.keys(result).sort(), ['historyViewProof', 'resumeHistoryViewProof'], view);
    assert.equal(Object.getPrototypeOf(result), Object.prototype, `${view}: plain container`);
    assert.equal(Object.isFrozen(result), false, `${view}: the container is not a frozen page`);
    assert.equal(Object.isFrozen(result.historyViewProof), true, view);
    assert.equal(Object.isFrozen(result.resumeHistoryViewProof), true, view);
    assert.notEqual(result.historyViewProof, served, view);
    assert.notEqual(result.historyViewProof, result.resumeHistoryViewProof, view);
    assert.deepEqual({ ...result.historyViewProof }, { ...served }, `${view}: all eight scalars`);
    assert.deepEqual({ ...result.resumeHistoryViewProof }, { ...target }, `${view}: target is independent`);
    assert.equal(result.historyViewProof.view, view, view);
    assert.equal(result.historyViewProof.population, 'materialized', view);
    assert.equal(result.historyViewProof.canonicalSessionId, 'session\u0000identity', view);
    assert.equal(result.historyViewProof.orderingRevision, '9007199254740993', view);
    assert.equal(result.historyViewProof.storeEpoch, '0123456789abcdef0123456789abcdef', view);
    assert.equal(result.resumeHistoryViewProof.storeEpoch, 'fedcba9876543210fedcba9876543210', view);
    assert.equal(result.resumeHistoryViewProof.historyLifetimeId, '0123456789abcdef0123456789abcdef', view);

    served.view = 'conversation-v3';
    served.orderingRevision = '2';
    served.canonicalSessionId = 'mutated-after-capture';
    target.population = 'absent';
    target.historyLifetimeId = null;
    assert.equal(result.historyViewProof.view, view, `${view}: later input mutation stays inert`);
    assert.equal(result.historyViewProof.orderingRevision, '9007199254740993', view);
    assert.equal(result.historyViewProof.canonicalSessionId, 'session\u0000identity', view);
    assert.equal(result.resumeHistoryViewProof.population, 'materialized', view);
    assert.equal(result.resumeHistoryViewProof.orderingRevision, '9007199254740992', view);
    assert.equal(result.resumeHistoryViewProof.historyLifetimeId, '0123456789abcdef0123456789abcdef', view);
  }
});

test('history observation carrier omits unreadable pairs and marks only its own unqualified proofs', () => {
  const { historyViewObservationFields } = requireHistoryViewObservationFields();
  const view = 'conversation-v4';
  const qualified = proof({ view });
  const wrongView = proof({ view: 'conversation-v2' });
  const absentPopulation = proof({
    view, population: 'absent', historyLifetimeId: null, orderingRevision: null,
  });
  let getterReads = 0;
  let hostileReads = 0;
  let expectedViewToStrings = 0;

  const accessorSource = {};
  Object.defineProperty(accessorSource, 'historyViewProof', {
    enumerable: true,
    configurable: true,
    get() { getterReads += 1; return proof({ view }); },
  });
  Object.defineProperty(accessorSource, 'resumeHistoryViewProofError', {
    enumerable: true,
    configurable: true,
    get() { getterReads += 1; return 'namespace_read_failed'; },
  });
  const inheritedSource = Object.create({ historyViewProof: proof({ view }) });
  const inheritedMarkerSource = Object.assign(
    Object.create({ historyViewProofError: 'namespace_read_failed' }),
    { historyViewProof: wrongView },
  );
  const nullPrototypeSource = Object.assign(Object.create(null), { resumeHistoryViewProof: proof({ view }) });
  const protoSource = Object.assign(Object.create(null), { resumeHistoryViewProof: proof({ view }) });
  Object.defineProperty(protoSource, '__proto__', {
    value: { historyViewProof: proof({ view }) }, enumerable: true, configurable: true,
  });
  const hostileSource = { resumeHistoryViewProof: proof({ view }) };
  Object.defineProperty(hostileSource, 'unrelatedHostile', {
    enumerable: true,
    configurable: true,
    get() { hostileReads += 1; throw new Error('unrelated-property'); },
  });
  const revoked = Proxy.revocable({ historyViewProof: proof({ view }) }, {});
  revoked.revoke();
  const descriptorThrowing = new Proxy({ historyViewProof: proof({ view }) }, {
    getOwnPropertyDescriptor() { throw new Error('no descriptors'); },
  });
  let errorAccessorReads = 0;
  // A holder that is not even an object: null/undefined/number/string/function/array are all
  // "no readable pairs", including an array that carries an own proof property.
  const arrayWithOwnProof = Object.assign([proof({ view })], { historyViewProof: proof({ view }) });
  // An own INVALID proof beside an own error ACCESSOR: the pair is already unqualified, and the
  // paired marker may still only be taken from an own DATA descriptor (so the getter never runs).
  const errorAccessorSource = { historyViewProof: 7 };
  Object.defineProperty(errorAccessorSource, 'historyViewProofError', {
    enumerable: true,
    configurable: true,
    get() { errorAccessorReads += 1; return 'namespace_read_failed'; },
  });
  // The target pair mirrors the served-pair forms exactly, so neither name can be swapped.
  const resumeAccessorSource = {};
  Object.defineProperty(resumeAccessorSource, 'resumeHistoryViewProof', {
    enumerable: true,
    configurable: true,
    get() { getterReads += 1; return proof({ view }); },
  });
  Object.defineProperty(resumeAccessorSource, 'resumeHistoryViewProofError', {
    enumerable: true,
    configurable: true,
    get() { getterReads += 1; return 'namespace_read_failed'; },
  });
  // Pair-local inspection failure: only the served pair's names throw, so the target pair must
  // still be read and qualified -- a blanket whole-object discard is the failure this catches.
  const pairLocalThrowSource = new Proxy({
    historyViewProof: proof({ view }),
    resumeHistoryViewProof: proof({ view }),
  }, {
    getOwnPropertyDescriptor(target, property) {
      if (property === 'historyViewProof' || property === 'historyViewProofError') {
        throw new Error('served pair is unreadable');
      }
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });

  const cases = [
    { label: 'no own proof at all', source: {}, expect: {} },
    { label: 'an inherited proof is not an own pair', source: inheritedSource, expect: {} },
    { label: 'accessor proof/error are ignored without running their getters', source: accessorSource, expect: {} },
    { label: 'an own undefined proof is an own null', source: { historyViewProof: undefined }, expect: { historyViewProof: 'null' } },
    { label: 'an own explicit null proof is an own null', source: { historyViewProof: null }, expect: { historyViewProof: 'null' } },
    { label: 'an own numeric proof is an own null', source: { historyViewProof: 7 }, expect: { historyViewProof: 'null' } },
    { label: 'an array proof is an own null', source: { historyViewProof: [proof({ view })] }, expect: { historyViewProof: 'null' } },
    {
      label: 'a malformed proof is an own null',
      source: { historyViewProof: { ...proof({ view }), storeEpoch: 'not-hex' } },
      expect: { historyViewProof: 'null' },
    },
    { label: 'a proof for another view is an own null', source: { historyViewProof: wrongView }, expect: { historyViewProof: 'null' } },
    { label: 'a codec-valid absent population is an own null', source: { historyViewProof: absentPopulation }, expect: { historyViewProof: 'null' } },
    {
      label: 'unknown own fields never narrow a qualified proof',
      source: { historyViewProof: proof({ view, syntheticExtra: { ignored: true } }) },
      expect: { historyViewProof: qualified },
    },
    {
      label: 'a qualified proof drops its paired marker',
      source: { historyViewProof: proof({ view }), historyViewProofError: 'namespace_read_failed' },
      expect: { historyViewProof: qualified },
    },
    {
      label: 'the literal marker is the only marker an own null keeps',
      source: { historyViewProof: wrongView, historyViewProofError: 'namespace_read_failed' },
      expect: { historyViewProof: 'null', historyViewProofError: 'namespace_read_failed' },
    },
    { label: 'an unknown string marker is dropped', source: { historyViewProof: wrongView, historyViewProofError: 'boom' }, expect: { historyViewProof: 'null' } },
    {
      label: 'an object marker is dropped',
      source: { historyViewProof: wrongView, historyViewProofError: { code: 'namespace_read_failed' } },
      expect: { historyViewProof: 'null' },
    },
    { label: 'an inherited marker is dropped', source: inheritedMarkerSource, expect: { historyViewProof: 'null' } },
    {
      label: 'an orphan marker manufactures no pair',
      source: { historyViewProofError: 'namespace_read_failed', resumeHistoryViewProofError: 'namespace_read_failed' },
      expect: {},
    },
    {
      label: 'a cross-pair marker never attaches to the served pair',
      source: { historyViewProof: wrongView, resumeHistoryViewProofError: 'namespace_read_failed' },
      expect: { historyViewProof: 'null' },
    },
    { label: 'a null-prototype holder still yields its pair', source: nullPrototypeSource, expect: { resumeHistoryViewProof: qualified } },
    { label: 'an own __proto__ value is neither read nor copied', source: protoSource, expect: { resumeHistoryViewProof: qualified } },
    { label: 'an unrelated hostile property is never read', source: hostileSource, expect: { resumeHistoryViewProof: qualified } },
    { label: 'a revoked proxy yields no fields', source: revoked.proxy, expect: {} },
    { label: 'a descriptor-throwing proxy yields no fields', source: descriptorThrowing, expect: {} },
    { label: 'a null holder yields no fields', source: null, expect: {} },
    { label: 'an undefined holder yields no fields', source: undefined, expect: {} },
    { label: 'a numeric holder yields no fields', source: 7, expect: {} },
    { label: 'a string holder yields no fields', source: 'historyViewProof', expect: {} },
    { label: 'a function holder yields no fields', source: function holder() {}, expect: {} },
    { label: 'an array holder is rejected even with an own proof property', source: arrayWithOwnProof, expect: {} },
    {
      label: 'a pair-local descriptor failure never discards the other pair',
      source: pairLocalThrowSource,
      expect: { resumeHistoryViewProof: qualified },
    },
    {
      label: 'an own invalid proof never runs its paired error accessor',
      source: errorAccessorSource,
      expect: { historyViewProof: 'null' },
    },
    { label: 'a resume-pair accessor proof is omitted with no getter run', source: resumeAccessorSource, expect: {} },
    { label: 'an own explicit null resume proof is an own null', source: { resumeHistoryViewProof: null }, expect: { resumeHistoryViewProof: 'null' } },
    {
      label: 'the inverse cross-pair marker never attaches to the resume pair',
      source: { resumeHistoryViewProof: wrongView, historyViewProofError: 'namespace_read_failed' },
      expect: { resumeHistoryViewProof: 'null' },
    },
    {
      label: 'an unqualified resume proof keeps its own literal marker',
      source: { resumeHistoryViewProof: wrongView, resumeHistoryViewProofError: 'namespace_read_failed' },
      expect: { resumeHistoryViewProof: 'null', resumeHistoryViewProofError: 'namespace_read_failed' },
    },
    {
      label: 'a qualified resume proof drops its own marker',
      source: { resumeHistoryViewProof: proof({ view }), resumeHistoryViewProofError: 'namespace_read_failed' },
      expect: { resumeHistoryViewProof: qualified },
    },
    {
      label: 'an unqualified served proof keeps its marker beside a qualified resume proof',
      source: {
        historyViewProof: 7,
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: proof({ view }),
      },
      expect: {
        historyViewProof: 'null',
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: qualified,
      },
    },
    {
      label: 'an unqualified resume proof keeps its marker beside a qualified served proof',
      source: {
        historyViewProof: proof({ view }),
        resumeHistoryViewProof: 7,
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
      expect: {
        historyViewProof: qualified,
        resumeHistoryViewProof: 'null',
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
    },
    {
      label: 'both pairs unqualified keep both own nulls and both literal markers',
      source: {
        historyViewProof: 7,
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: wrongView,
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
      expect: {
        historyViewProof: 'null',
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: 'null',
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
    },
    {
      label: 'an object expectedView never coerces and never qualifies',
      source: { historyViewProof: proof({ view }) },
      expectedView: { toString() { expectedViewToStrings += 1; return view; } },
      expect: { historyViewProof: 'null' },
    },
    { label: 'a missing expectedView cannot qualify', source: { historyViewProof: proof({ view }) }, omitExpectedView: true, expect: { historyViewProof: 'null' } },
  ];

  for (const variant of cases) {
    const result = variant.omitExpectedView === true
      ? historyViewObservationFields(variant.source)
      : historyViewObservationFields(
        variant.source,
        variant.expectedView === undefined ? view : variant.expectedView,
      );
    const expectedNames = HISTORY_OBSERVATION_NAMES
      .filter((name) => (variant.expect[name] || 'absent') !== 'absent');
    assert.deepEqual(Object.keys(result).sort(), expectedNames.sort(), variant.label);
    assert.equal(Object.getPrototypeOf(result), Object.prototype, variant.label);
    for (const name of HISTORY_OBSERVATION_NAMES) {
      const want = variant.expect[name] || 'absent';
      if (want === 'absent') assert.equal(name in result, false, `${variant.label}: ${name}`);
      else if (want === 'null') assert.equal(result[name], null, `${variant.label}: ${name}`);
      else if (want === 'namespace_read_failed') assert.equal(result[name], 'namespace_read_failed', `${variant.label}: ${name}`);
      else assert.deepEqual({ ...result[name] }, { ...want }, `${variant.label}: ${name}`);
    }
  }
  assert.equal(getterReads, 0, 'the carrier never runs an accessor named like one of its four fields');
  assert.equal(errorAccessorReads, 0, 'an unqualified pair never runs its paired marker accessor');
  assert.equal(hostileReads, 0, 'the carrier never reads an unrelated property');
  assert.equal(expectedViewToStrings, 0, 'the carrier never coerces expectedView');
});

test('v4 normalization appends only the four namespace names and never rewrites legacy content', () => {
  const served = proof({ view: 'conversation-v4', orderingRevision: '9007199254740993' });
  const target = proof({
    view: 'conversation-v4',
    storeEpoch: 'fedcba9876543210fedcba9876543210',
    historyLifetimeId: '0123456789abcdef0123456789abcdef',
    orderingRevision: '9007199254740992',
  });
  // Contract v4 is normalized against the conversation-v4 view, so this pair is
  // the qualified one; the caller's own `served` object must not be adopted.
  for (const status of ['ready', 'syncing', 'range-invalidated']) {
    const body = v4Page({ status, historyViewProof: served, resumeHistoryViewProof: target });
    const page = Contract.normalizeConversationPage(body);
    const baseline = Contract.normalizeConversationPage(v4Page({ status }));
    assert.equal(page.turns, body.turns, `${status}: the turns array is passed through by reference`);
    assert.deepEqual({ ...page.historyViewProof }, { ...served }, status);
    assert.deepEqual({ ...page.resumeHistoryViewProof }, { ...target }, status);
    assert.equal(Object.isFrozen(page.historyViewProof), true, status);
    assert.equal(Object.isFrozen(page.resumeHistoryViewProof), true, status);
    assert.notEqual(page.historyViewProof, served, status);
    assert.notEqual(page.historyViewProof, page.resumeHistoryViewProof, status);
    assert.equal(page.historyViewProof.orderingRevision, '9007199254740993', status);
    assert.equal(page.status, status, status);
    const legacyOnly = { ...page };
    for (const name of HISTORY_OBSERVATION_NAMES) delete legacyOnly[name];
    assert.deepEqual(legacyOnly, baseline, `${status}: only the four namespace names were added`);
  }

  // Unqualified or unreadable metadata is an own null at most: the valid turns,
  // status, cursors, row HWM and coverage verdicts all stay exactly what the
  // metadata-free body produces. Each pair is asserted on its OWN four names, so
  // neither a cross-pair reflection nor a dropped marker can hide.
  for (const variant of [
    { label: 'invalid proof', metadata: { historyViewProof: { version: 1 } }, expect: { historyViewProof: 'null' } },
    { label: 'wrong view proof', metadata: { historyViewProof: proof({ view: 'conversation-v2' }) }, expect: { historyViewProof: 'null' } },
    {
      label: 'codec-valid absent proof',
      metadata: {
        historyViewProof: proof({
          view: 'conversation-v4', population: 'absent', historyLifetimeId: null, orderingRevision: null,
        }),
      },
      expect: { historyViewProof: 'null' },
    },
    { label: 'orphan marker', metadata: { historyViewProofError: 'namespace_read_failed' }, expect: {} },
    {
      label: 'an unqualified served proof keeps its own literal marker',
      metadata: { historyViewProof: 7, historyViewProofError: 'namespace_read_failed' },
      expect: { historyViewProof: 'null', historyViewProofError: 'namespace_read_failed' },
    },
    {
      label: 'the inverse cross-pair marker never attaches to the resume pair',
      metadata: { resumeHistoryViewProof: proof({ view: 'conversation-v2' }), historyViewProofError: 'namespace_read_failed' },
      expect: { resumeHistoryViewProof: 'null' },
    },
    {
      label: 'both pairs unqualified keep both own nulls and both literal markers',
      metadata: {
        historyViewProof: 7,
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: proof({ view: 'conversation-v2' }),
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
      expect: {
        historyViewProof: 'null',
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: 'null',
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
    },
    {
      label: 'a qualified served pair drops only its own marker while the target keeps both',
      metadata: {
        historyViewProof: proof({ view: 'conversation-v4' }),
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: proof({ view: 'conversation-v2' }),
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
      expect: {
        historyViewProof: proof({ view: 'conversation-v4' }),
        resumeHistoryViewProof: 'null',
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
    },
    {
      label: 'a qualified target drops only the target marker while the served pair keeps both',
      metadata: {
        historyViewProof: proof({ view: 'conversation-v2' }),
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: proof({ view: 'conversation-v4' }),
        resumeHistoryViewProofError: 'namespace_read_failed',
      },
      expect: {
        historyViewProof: 'null',
        historyViewProofError: 'namespace_read_failed',
        resumeHistoryViewProof: proof({ view: 'conversation-v4' }),
      },
    },
  ]) {
    const page = Contract.normalizeConversationPage(v4Page(variant.metadata));
    const baseline = Contract.normalizeConversationPage(v4Page());
    const legacyOnly = { ...page };
    for (const name of HISTORY_OBSERVATION_NAMES) delete legacyOnly[name];
    assert.deepEqual(legacyOnly, baseline, `${variant.label}: content, cursors, HWM and coverage are unchanged`);
    const expectedNames = HISTORY_OBSERVATION_NAMES
      .filter((name) => (variant.expect[name] || 'absent') !== 'absent');
    assert.deepEqual(Object.keys(page).sort(), [...V4_PAGE_KEYS, ...expectedNames].sort(), variant.label);
    for (const name of HISTORY_OBSERVATION_NAMES) {
      const want = variant.expect[name] || 'absent';
      if (want === 'absent') assert.equal(name in page, false, `${variant.label}: ${name}`);
      else if (want === 'null') assert.equal(page[name], null, `${variant.label}: ${name}`);
      else if (want === 'namespace_read_failed') assert.equal(page[name], 'namespace_read_failed', `${variant.label}: ${name}`);
      else assert.deepEqual({ ...page[name] }, { ...want }, `${variant.label}: ${name}`);
    }
    assert.equal(page.rowHwm.maxRowId, 91, variant.label);
    assert.equal(page.olderCursor, '000001|t1|2', variant.label);
    assert.equal(page.coverage.authoritative, true, variant.label);
  }

  // Legacy omission (no metadata in the body) and the degraded PENDING branch
  // both keep their exact old field sets: the carrier is not consulted there.
  const legacyPage = Contract.normalizeConversationPage(v4Page());
  assert.deepEqual(Object.keys(legacyPage).sort(), V4_PAGE_KEYS.slice().sort());
  assert.equal('historyViewProof' in legacyPage, false);
  const pending = Contract.normalizeConversationPage({
    contractVersion: 2,
    messages: [],
    result: { status: 'degraded', transient: true },
    retryAfterMs: 750,
    historyViewProof: served,
    resumeHistoryViewProof: target,
  });
  assert.deepEqual(Object.keys(pending).sort(), PENDING_PAGE_KEYS.slice().sort());
  assert.equal(pending.transient, true);
  assert.equal(pending.retryAfterMs, 750);
  assert.equal('historyViewProof' in pending, false);
  assert.equal('resumeHistoryViewProof' in pending, false);
});

test('the classic-script graph orders codec then carrier then contract, and a missing carrier keeps legacy content', () => {
  const context = classicScriptContext();
  vm.runInContext(codecSource(), context);
  vm.runInContext(observationSource(), context);
  vm.runInContext(contractSource(), context);
  const classicCarrier = context.CTMHistoryViewObservation;
  assert.deepEqual(Object.keys(classicCarrier).sort(), ['historyViewObservationFields']);
  assert.equal(typeof context.CTMHistoryViewProof.normalizeHistoryViewProof, 'function');
  assert.equal(typeof context.CTMConversationPageContract.normalizeConversationPage, 'function');

  const served = proof({ view: 'conversation-v4', orderingRevision: '9007199254740993' });
  const body = v4Page({ historyViewProof: served });
  const classicPage = context.CTMConversationPageContract.normalizeConversationPage(body);
  assert.deepEqual({ ...classicPage.historyViewProof }, { ...served });
  assert.equal(Object.isFrozen(classicPage.historyViewProof), true);
  assert.equal(classicPage.turnCount, 12);
  assert.deepEqual({ ...classicPage.historyViewProof }, {
    ...classicCarrier.historyViewObservationFields({ historyViewProof: served }, 'conversation-v4').historyViewProof,
  });
  // The VM-realm codec resolves through the classic global: the qualified bytes
  // (unsafe SQL decimal included) survive that realm boundary unchanged.
  assert.equal(classicCarrier.historyViewObservationFields({ historyViewProof: served }, 'conversation-v4')
    .historyViewProof.orderingRevision, '9007199254740993');

  // Declared compatibility facade, NOT a proof about a real mixed old bundle:
  // with no carrier script loaded at all, the normalizer still returns the exact
  // legacy page and adds nothing.
  const legacyContext = classicScriptContext();
  vm.runInContext(codecSource(), legacyContext);
  vm.runInContext(contractSource(), legacyContext);
  assert.equal(legacyContext.CTMHistoryViewObservation, undefined);
  const legacyPage = legacyContext.CTMConversationPageContract.normalizeConversationPage(body);
  assert.deepEqual(Object.keys(legacyPage).sort(), V4_PAGE_KEYS.slice().sort());
  assert.equal(legacyPage.turnCount, 12);
  assert.equal(legacyPage.olderCursor, '000001|t1|2');
  assert.equal('historyViewProof' in legacyPage, false);

  // Planned-absence facades: a real carrier global whose method is missing, undefined, null or a
  // non-function must behave exactly like no carrier at all. The current source guards with
  // `if (historyObservation)` and then INVOKES the method, so the truthy-but-methodless shapes
  // below are precisely the ones a typeof guard has to cover. Every realm loads the unchanged REAL
  // contract source and normalizes the same non-empty body with valid metadata.
  for (const [label, carrierGlobal] of [
    ['an empty carrier object', {}],
    ['an undefined carrier method', { historyViewObservationFields: undefined }],
    ['a null carrier method', { historyViewObservationFields: null }],
    ['a non-function carrier method', { historyViewObservationFields: 7 }],
  ]) {
    const facadeContext = classicScriptContext();
    vm.runInContext(codecSource(), facadeContext);
    facadeContext.CTMHistoryViewObservation = carrierGlobal;
    assert.equal(
      vm.runInContext('globalThis.CTMHistoryViewObservation', facadeContext), carrierGlobal,
      `${label}: the facade global is really installed`,
    );
    vm.runInContext(contractSource(), facadeContext);
    const facadePage = facadeContext.CTMConversationPageContract.normalizeConversationPage(body);
    assert.deepEqual(Object.keys(facadePage).sort(), V4_PAGE_KEYS.slice().sort(), label);
    assert.equal(facadePage.turns, body.turns, `${label}: the turns array is the caller body array`);
    assert.equal(facadePage.turns.length, 1, label);
    assert.equal(facadePage.turnCount, 12, label);
    assert.equal(facadePage.status, 'ready', label);
    assert.equal(facadePage.olderCursor, '000001|t1|2', label);
    for (const name of HISTORY_OBSERVATION_NAMES) {
      assert.equal(name in facadePage, false, `${label}: no own ${name}`);
    }
  }
});

test('history observation carrier without a codec declines to an own null instead of throwing', () => {
  const context = classicScriptContext();
  vm.runInContext(observationSource(), context);
  const carrier = context.CTMHistoryViewObservation;
  assert.deepEqual(Object.keys(carrier).sort(), ['historyViewObservationFields']);
  assert.equal(context.CTMHistoryViewProof, undefined);
  const result = carrier.historyViewObservationFields(
    { historyViewProof: proof({ view: 'conversation-v4' }) }, 'conversation-v4'
  );
  assert.deepEqual(Object.keys(result).sort(), ['historyViewProof']);
  assert.equal(result.historyViewProof, null, 'a missing codec is an own null, not an invented error');
  assert.equal('historyViewProofError' in result, false);
});

// Read-order control. Both sides are the REAL contract source executed in a VM with a recording
// proxy page body: the carrier side additionally loads the real carrier, the control side is the
// legacy-classic contract with no carrier script at all (the supported carrier-free bundle), so
// this is not a source-text substitution. The proxy records ordinary property `get`s separately
// from own-descriptor inspections, which is how the two claims below become observable:
//   1. the legacy read sequence/count is identical with and without the carrier, and
//   2. the carrier's own four names are inspected only through own descriptors, only AFTER the
//      legacy page fields have been read.
test('the v4 carrier reorders no legacy read and inspects metadata only after the legacy page', () => {
  const carrierContext = classicScriptContext();
  vm.runInContext(codecSource(), carrierContext);
  vm.runInContext(observationSource(), carrierContext);
  vm.runInContext(contractSource(), carrierContext);
  const legacyContext = classicScriptContext();
  vm.runInContext(codecSource(), legacyContext);
  vm.runInContext(contractSource(), legacyContext);

  function recordingPageBody(events) {
    const base = v4Page({
      historyViewProof: proof({ view: 'conversation-v4' }),
      resumeHistoryViewProof: proof({
        view: 'conversation-v4',
        storeEpoch: 'fedcba9876543210fedcba9876543210',
        historyLifetimeId: '0123456789abcdef0123456789abcdef',
      }),
    });
    return new Proxy(base, {
      get(target, property, receiver) {
        if (typeof property === 'string') events.push({ trap: 'get', key: property });
        return Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        if (typeof property === 'string') events.push({ trap: 'descriptor', key: property });
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
  }

  const carrierEvents = [];
  const carrierBody = recordingPageBody(carrierEvents);
  const carrierPage = carrierContext.CTMConversationPageContract.normalizeConversationPage(carrierBody);
  const controlEvents = [];
  const controlBody = recordingPageBody(controlEvents);
  const controlPage = legacyContext.CTMConversationPageContract.normalizeConversationPage(controlBody);

  const isMetadata = (key) => HISTORY_OBSERVATION_NAMES.includes(key);
  const legacyReads = (events) => events
    .filter((event) => event.trap === 'get' && !isMetadata(event.key))
    .map((event) => event.key);
  const metadataReads = (events) => events
    .filter((event) => event.trap === 'get' && isMetadata(event.key))
    .map((event) => event.key);
  const metadataDescriptors = (events) => events
    .filter((event) => event.trap === 'descriptor' && isMetadata(event.key))
    .map((event) => event.key);

  assert.ok(legacyReads(controlEvents).length > 0, 'the recording proxy observes the legacy reads');
  assert.deepEqual(
    legacyReads(carrierEvents), legacyReads(controlEvents),
    'the carrier adds, removes and reorders no legacy page read',
  );
  assert.deepEqual(metadataReads(carrierEvents), [], 'metadata names are never read as ordinary properties');
  assert.equal(
    vm.runInContext('typeof globalThis.CTMHistoryViewObservation', legacyContext), 'undefined',
    'the control realm really has no carrier loaded',
  );
  assert.deepEqual(
    metadataDescriptors(controlEvents), [],
    'the carrier-free contract inspects no metadata name',
  );
  assert.ok(
    metadataDescriptors(carrierEvents).length >= 2,
    'each pair is inspected through at least one own descriptor',
  );
  const firstMetadataIndex = carrierEvents
    .findIndex((event) => event.trap === 'descriptor' && isMetadata(event.key));
  const lastLegacyIndex = carrierEvents.reduce(
    (last, event, index) => (event.trap === 'get' && !isMetadata(event.key) ? index : last), -1,
  );
  assert.ok(lastLegacyIndex >= 0, 'the legacy page fields are read');
  assert.ok(
    firstMetadataIndex > lastLegacyIndex,
    'the first metadata descriptor inspection happens after every legacy page read',
  );

  const stripped = { ...carrierPage };
  for (const name of HISTORY_OBSERVATION_NAMES) delete stripped[name];
  assert.equal(carrierPage.turns, carrierBody.turns, 'the turns array is the caller body array');
  assert.equal(controlPage.turns, controlBody.turns);
  assert.deepEqual(JSON.parse(JSON.stringify(stripped)), JSON.parse(JSON.stringify(controlPage)));
  assert.deepEqual(
    JSON.parse(JSON.stringify(carrierPage.turns)),
    JSON.parse(JSON.stringify(controlPage.turns)),
  );
});

// Dual-global facade. The codec wrapper (public/js/history-view-proof.js) assigns
// `window.CTMHistoryViewProof` when `module` is absent; the registry wrapper
// (public/js/memda-history-request-registry.js) assigns `root.X = api` and, when root and
// root.window are distinct, `root.window.X = api` too. The carrier follows that registry shape,
// so in a realm where they differ the SAME single API must appear on both globals and nowhere
// else. The codec is deliberately absent here (this realm's assertions are about the carrier's
// own facade and its missing-codec outcome).
test('the carrier keeps exactly one classic API on the root and on a distinct root.window', () => {
  const browserGlobal = {};
  const context = vm.createContext({ window: browserGlobal });
  // Array.from() keeps the comparison in this realm: a VM-realm array would fail a strict
  // deep-equal against an array literal here.
  const globalsBefore = Array.from(vm.runInContext('Object.getOwnPropertyNames(globalThis)', context));
  vm.runInContext(observationSource(), context);
  const globalsAfter = Array.from(vm.runInContext('Object.getOwnPropertyNames(globalThis)', context));
  assert.deepEqual(
    globalsAfter.filter((name) => !globalsBefore.includes(name)),
    ['CTMHistoryViewObservation'],
    'the carrier adds exactly its one API global',
  );
  const rootApi = vm.runInContext('globalThis.CTMHistoryViewObservation', context);
  const windowApi = vm.runInContext('globalThis.window.CTMHistoryViewObservation', context);
  assert.equal(rootApi, windowApi, 'both classic globals share exactly one API object');
  assert.deepEqual(Object.keys(rootApi).sort(), ['historyViewObservationFields']);
  assert.equal(
    vm.runInContext('typeof globalThis.CTMHistoryViewProof', context), 'undefined',
    'the codec wrapper is genuinely absent in this realm',
  );
  const result = rootApi.historyViewObservationFields(
    { historyViewProof: proof({ view: 'conversation-v4' }) }, 'conversation-v4'
  );
  assert.deepEqual(Object.keys(result).sort(), ['historyViewProof']);
  assert.equal(result.historyViewProof, null);
  assert.equal('historyViewProofError' in result, false);
});
