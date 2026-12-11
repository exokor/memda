'use strict';

// A reset-ack that arrives while the tab is hidden must
// not burn its re-claim dedupe key, must absorb the teach into the geometry runtime, and must arm
// the existing on-visible backstop instead.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const file = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-01.js');
const src = fs.readFileSync(file, 'utf8');
const fnSource = extractFunctionSource(src, '_onTerminalGeometryClaimAckResetV2', { kind: 'function', sourcePath: file }).text;

function harness(visibility) {
  const claims = [];
  const generations = [];
  const s = {
    _id: 'sess-1',
    _terminalMeasurementLedger: { invalidate() {}, seedMeasurementLedger() {} },
  };
  const context = {
    Math, Number, String,
    document: { visibilityState: visibility },
    state: { activeTab: 'sess-1', _socketGeneration: 3 },
    isSessionVisibleInSplit: () => false,
    _sessionGeometryRuntimeFor: () => ({ setPending() {}, setOwnerGeneration(g) { generations.push(g); } }),
    _sendTerminalGeometryClaimV2(sess, id, intent) { claims.push({ id, intent }); return true; },
  };
  vm.createContext(context);
  vm.runInContext(`${fnSource}\nthis.fn = _onTerminalGeometryClaimAckResetV2;`, context);
  const ack = () => context.fn(s, { id: 'sess-1', socketGeneration: 3 }, { teach: { ownerGeneration: 4, leaseMeasurementId: 9 } });
  return { s, claims, generations, ack, context };
}

test('hidden reset-ack keeps the dedupe key null, teaches ownerGeneration, arms the on-visible backstop, sends no claim', () => {
  const h = harness('hidden');
  assert.equal(h.ack(), false);
  assert.equal(h.s._terminalGeometryResetReclaimKeyV2 ?? null, null);
  assert.deepEqual(h.generations, [4]);
  assert.equal(h.s._geometryReclaimOnVisible, true);
  assert.ok(h.s._geometryReclaimOnVisibleSince > 0);
  assert.equal(h.claims.length, 0);
});

test('visible reset-ack sends exactly one claim and stamps the key; a repeat with the same key sends nothing', () => {
  const h = harness('visible');
  assert.equal(h.ack(), true);
  assert.equal(h.s._terminalGeometryResetReclaimKeyV2, '4:9');
  assert.equal(h.claims.length, 1);
  assert.equal(h.ack(), false);
  assert.equal(h.claims.length, 1);
  assert.deepEqual(h.generations, [4, 4]);
});

test('hidden ack followed by a visible ack still re-claims (key was not burned)', () => {
  const h = harness('hidden');
  h.ack();
  h.context.document.visibilityState = 'visible';
  assert.equal(h.ack(), true);
  assert.equal(h.claims.length, 1);
});
