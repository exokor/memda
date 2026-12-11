'use strict';

// The PARITY test between the
// browser copy of the label policy (`public/js/core/machine-owner-label.js`, exposed as
// `window.CTMMachineLabel`) and the ONE node policy it mirrors
// (`@memda/shared/machine-owner-label`).
//
// Why it exists: the browser file is a classic script — it cannot `require` anything — so its ladder
// and its two id predicates are typed out a second time. A silent divergence would let the page and
// the server disagree about the same machine's name. This test requires the SAME bytes the browser
// loads (`module.exports` at the file tail) and walks the shared box-a fixture through both, so any
// drift fails here instead of on someone's screen.
//
// Hermetic: pure functions over one JSON fixture; no db, no clock, no I/O beyond the fixture read.

const test = require('node:test');
const assert = require('node:assert/strict');

const browserLabel = require('../public/js/core/machine-owner-label.js');
const shared = require('@memda/shared/machine-owner-label');
const ctmBinding = require('../lib/machine-owner-label');
// The box-a fixture lives in the shared package: reach it by workspace name, never a relative path
// that climbs out of this package (root CLAUDE.md "Cross-package requires").
const fixture = require('@memda/shared/tests/fixtures/machine-owner-label.json');

// The mDNS suffix the ladder strips. Assembled here so no `<label>.local` hostname literal is
// written in this file.
const MDNS_SUFFIX = '.local';

test('the browser copy exposes the three fallback words and its two predicates', () => {
  assert.equal(browserLabel.UNNAMED, shared.UNNAMED);
  assert.equal(browserLabel.ANOTHER, shared.ANOTHER);
  assert.equal(browserLabel.THIS, shared.THIS);
  assert.equal(typeof browserLabel.nameOf, 'function');
  assert.equal(typeof browserLabel.nameForId, 'function');
  assert.equal(typeof browserLabel.hostFromInstanceId, 'function');
  assert.equal(typeof browserLabel.looksLikeMachineId, 'function');
});

test('hostFromInstanceId agrees with the shared module on every case', () => {
  for (const { id, host } of fixture.hostCases) {
    assert.equal(browserLabel.hostFromInstanceId(id), host, `host of ${JSON.stringify(id)}`);
    assert.equal(browserLabel.hostFromInstanceId(id), shared.hostFromInstanceId(id),
      `parity for ${JSON.stringify(id)}`);
  }
});

test('looksLikeMachineId agrees with the shared module on every case', () => {
  for (const { text, looksLikeMachineId } of fixture.machineIdCases) {
    assert.equal(browserLabel.looksLikeMachineId(text), looksLikeMachineId, `predicate for ${JSON.stringify(text)}`);
    assert.equal(browserLabel.looksLikeMachineId(text), shared.looksLikeMachineId(text),
      `parity for ${JSON.stringify(text)}`);
  }
});

test('nameOf agrees with the shared base ladder on every fixture row (the bare name)', () => {
  for (const row of fixture.rows) {
    assert.equal(browserLabel.nameOf(row), row.expect.base, `name of ${row.instanceId}`);
    // The browser reads a bare name off a row that has not been labelled; the shared ladder is the
    // same read. `ownerLabel` is deliberately absent from the fixture rows, so both start at the name.
    assert.equal(browserLabel.nameOf(row), shared.baseOwnerName(row), `parity for ${row.instanceId}`);
  }
});

test('nameOf agrees with the CTM binding ownerNameOf whenever a name field is set', () => {
  // One name field at a time, so the two ladders cannot disagree about which field wins.
  const cases = [
    { ownerLabel: 'Labelled' },
    { displayName: 'box-a' },
    { machineName: 'Box' },
    { machine_name: 'Box II' },
    { baseDisplayName: 'Base' },
    // A named row always wins over a host/id tail, on both sides.
    { displayName: 'box-a', instanceId: 'ctm-x-1' },
    { displayName: 'box-a', hostname: 'host-a' + MDNS_SUFFIX },
  ];
  for (const row of cases) {
    assert.equal(browserLabel.nameOf(row), ctmBinding.ownerNameOf(row),
      `parity for ${JSON.stringify(row)}`);
  }
});

test('the browser’s name tail (no name) matches the shared ladder, and the CTM binding answers its fallback word', () => {
  // A row with NO name: the browser derives the name from the hostname/id tail, exactly like the
  // shared ladder — it has no registry, so this is all it can do.
  assert.equal(browserLabel.nameOf({ hostname: 'Box' + MDNS_SUFFIX }), shared.baseOwnerName({ hostname: 'Box' + MDNS_SUFFIX }));
  assert.equal(browserLabel.nameOf({ hostname: 'Box' + MDNS_SUFFIX }), 'Box');
  assert.equal(browserLabel.nameOf({ instanceId: 'ctm-host-3456' }), shared.baseOwnerName({ instanceId: 'ctm-host-3456' }));
  assert.equal(browserLabel.nameOf({ instanceId: 'ctm-host-3456' }), 'host');
  assert.equal(browserLabel.nameOf({}), shared.UNNAMED);
  // The CTM binding's `ownerNameOf` resolves an id through the REGISTRY instead: with no row to
  // read it answers its fallback word, never a name invented from the id. The divergence is by
  // design — the browser renders a row it already holds, the server is the one that can look one up.
  assert.equal(ctmBinding.ownerNameOf({ instanceId: 'ctm-host-3456' }), shared.ANOTHER);
  assert.equal(ctmBinding.ownerNameOf({}), shared.ANOTHER);
});

test('the fallback words are used identically', () => {
  assert.equal(browserLabel.nameOf({}), shared.UNNAMED);
  assert.equal(browserLabel.nameForId('ctm-nobody-9999', []) , shared.ANOTHER);
  assert.equal(browserLabel.nameForId('ctm-nobody-9999', [], '') , '');
  assert.equal(browserLabel.nameOf({}, 'nobody'), 'nobody');
});

test('nameForId resolves each fixture row to its own nameOf, and a miss to the fallback', () => {
  for (const row of fixture.rows) {
    assert.equal(browserLabel.nameForId(row.instanceId, fixture.rows), row.expect.base,
      `id lookup for ${row.instanceId}`);
  }
  assert.equal(browserLabel.nameForId('ctm-nobody-9999', fixture.rows), shared.ANOTHER);
  assert.equal(browserLabel.nameForId(null, fixture.rows), shared.ANOTHER);
  assert.equal(browserLabel.nameForId('ctm-nobody-9999', null), shared.ANOTHER);
});
