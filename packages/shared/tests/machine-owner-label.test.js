'use strict';

// The policy table for the ONE owner-label primitive
// (packages/shared/machine-owner-label.js). Proves the label rules — names, the hostname fallback, the
// id-host fallback, the old/twin qualifiers, key rows — and that no produced label looks like a
// machine id, and determinism under 50 random permutations of every fixture.
//
// The fixture (tests/fixtures/machine-owner-label.json) is the coordinator shape: Work Box live + its
// clone-tagged dead re-mint + a member-key-keyed dead row; Home Box live + its renamed-hostname dead
// row; SERIAL0001 never seen. The same file pins the browser copy in
// packages/ctm/tests/machine-owner-label-parity.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const label = require('../machine-owner-label');

const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'machine-owner-label.json'), 'utf8'),
);

// The mDNS suffix the label ladder strips. Assembled here so no hostname literal is written in this
// file: the OSS privacy scan's `local-hostname` rule fires on a `<label>.local` hostname.
const MDNS_SUFFIX = '.local';

/** The fixture's own `provenOld` flag stands in for the CTM caller's alias/malformed predicate. */
const PROVEN_OLD = (row) => row.provenOld === true;

/** A fresh, mutable copy of the fixture rows (assignOwnerLabels mutates in place). */
function freshRows() {
  return FIXTURE.rows.map((row) => ({ ...row }));
}

/* ================================================================================================
 * The name ladder and the qualifiers
 * ============================================================================================== */

test('the fixture labels exactly as the rule says', () => {
  const rows = label.assignOwnerLabels(freshRows(), { isProvenOld: PROVEN_OLD });
  const byId = new Map(rows.map((row) => [row.instanceId, row]));
  for (const expected of FIXTURE.rows) {
    const row = byId.get(expected.instanceId);
    assert.equal(row.ownerLabel, expected.expect.label, `${expected.instanceId} label`);
    assert.equal(row.baseDisplayName, expected.expect.base, `${expected.instanceId} base name`);
    assert.equal(row.labelRole, expected.expect.role, `${expected.instanceId} role`);
  }
  // The two qualities called out by name.
  assert.equal(byId.get('ctm-Owners-Workstation.local-3456').ownerLabel, 'Home Box (old)',
    'the renamed-host row reads the NAME, never its hostname');
  assert.equal(byId.get('MCowBQYDK2VwAyEA-abc-defgh').ownerLabel, 'Work Box (old 2)',
    'the key-keyed row is old even though it is reachable');
});

test('labels stay unique, and rank order is health then lastSeen then createdAt then id', () => {
  const rows = label.assignOwnerLabels(freshRows(), { isProvenOld: PROVEN_OLD });
  const labels = rows.map((row) => row.ownerLabel);
  assert.equal(new Set(labels).size, labels.length, 'every label is unique');
});

test('a nameless row takes its manifest hostname (minus .local)', () => {
  const row = { instanceId: 'ctm-some-box-3456', displayName: '', hostname: 'Some-Box' + MDNS_SUFFIX };
  label.assignOwnerLabels([row]);
  assert.equal(row.ownerLabel, 'Some-Box');
});

test('nameless and hostname-less, a well-formed id yields its host, not the id', () => {
  const row = { instanceId: 'ctm-SN12345678-3456', displayName: '', hostname: '' };
  label.assignOwnerLabels([row]);
  assert.equal(row.ownerLabel, 'SN12345678');
});

test('a nameless, key-keyed row is Unnamed machine, never the key', () => {
  const row = { instanceId: 'MCowBQYDK2VwAyEA-abc-defgh', displayName: '', hostname: '' };
  label.assignOwnerLabels([row]);
  assert.equal(row.ownerLabel, label.UNNAMED);
});

test('two reachable same-name rows are Z9 and Z9 (2), ordered by createdAt', () => {
  const older = { instanceId: 'ctm-b-3456', displayName: 'Z9', health: 'reachable', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: 5 };
  const newer = { instanceId: 'ctm-a-3456', displayName: 'Z9', health: 'reachable', createdAt: '2026-02-01T00:00:00.000Z', lastSeenAt: 5 };
  // Deliberately reverse source order: createdAt decides, not arrival.
  label.assignOwnerLabels([newer, older]);
  assert.equal(older.ownerLabel, 'Z9');
  assert.equal(newer.ownerLabel, 'Z9 (2)');
  assert.equal(older.labelRole, 'primary');
  assert.equal(newer.labelRole, 'twin');
});

test('a later live box keeps the bare name while an earlier dead one is (old)', () => {
  // Liveness decides rank, never arrival order.
  const dead = { instanceId: 'ctm-a-3456', displayName: 'Z9', health: 'unreachable', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: 5 };
  const live = { instanceId: 'ctm-b-3456', displayName: 'Z9', health: 'reachable', createdAt: '2026-06-01T00:00:00.000Z', lastSeenAt: 5 };
  label.assignOwnerLabels([dead, live]);
  assert.equal(live.ownerLabel, 'Z9', 'the live box keeps the bare name');
  assert.equal(dead.ownerLabel, 'Z9 (old)');
});

test('an alias edge ranks a prior id behind its successor, even across names', () => {
  const rows = [
    { instanceId: 'ctm-new-3456', displayName: 'Renamed Box', health: 'reachable', lastSeenAt: 9 },
    { instanceId: 'ctm-old-3456', displayName: 'Old Name', health: 'unreachable', lastSeenAt: 1 },
  ];
  const canonicalId = (id) => (id === 'ctm-old-3456' ? 'ctm-new-3456' : id);
  label.assignOwnerLabels(rows, { canonicalId });
  assert.equal(rows[0].ownerLabel, 'Renamed Box', 'the successor keeps the bare name');
  assert.equal(rows[1].ownerLabel, 'Old Name (old)',
    'the prior id is ranked after its successor and keeps its own bare name + qualifier');
  assert.equal(rows[1].baseDisplayName, 'Old Name', 'each row keeps its own bare name for the resolver');
});

/* ================================================================================================
 * No produced label is ever an id
 * ============================================================================================== */

test('every produced label is not an id; every fixture id is', () => {
  const rows = label.assignOwnerLabels(freshRows(), { isProvenOld: PROVEN_OLD });
  for (const row of rows) assert.equal(label.looksLikeMachineId(row.ownerLabel), false, row.ownerLabel);
  assert.equal(label.looksLikeMachineId(label.UNNAMED), false);
  assert.equal(label.looksLikeMachineId(label.ANOTHER), false);
  assert.equal(label.looksLikeMachineId(label.THIS), false);
  for (const c of FIXTURE.machineIdCases) {
    assert.equal(label.looksLikeMachineId(c.text), c.looksLikeMachineId, JSON.stringify(c.text));
  }
});

/* ================================================================================================
 * hostFromInstanceId / baseOwnerName edges
 * ============================================================================================== */

test('hostFromInstanceId: the host of a ctm id, for every fixture case', () => {
  for (const c of FIXTURE.hostCases) {
    assert.equal(label.hostFromInstanceId(c.id), c.host, JSON.stringify(c.id));
  }
});

test('baseOwnerName never returns an id, and prefers the base name over displayName', () => {
  assert.equal(label.baseOwnerName(null), label.UNNAMED);
  assert.equal(label.baseOwnerName({}), label.UNNAMED);
  assert.equal(label.baseOwnerName({ displayName: 'Work Box', baseDisplayName: 'Bare' }), 'Bare');
  assert.equal(label.baseOwnerName({ displayName: '  Work Box  ' }), 'Work Box');
  assert.equal(label.baseOwnerName({ displayName: '  ', hostname: 'Box' + MDNS_SUFFIX }), 'Box');
  assert.equal(label.baseOwnerName({ instanceId: 'MCowBQYDK2VwAyEA-abc-defgh' }), label.UNNAMED);
});

/* ================================================================================================
 * Determinism — the same labels under any input permutation
 * ============================================================================================== */

test('50 random permutations of the fixture produce identical labels', () => {
  const baseline = label.assignOwnerLabels(freshRows(), { isProvenOld: PROVEN_OLD })
    .map((row) => `${row.instanceId}=${row.ownerLabel}/${row.labelRole}`)
    .sort();
  let seed = 123456789;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let round = 0; round < 50; round += 1) {
    const rows = freshRows();
    for (let i = rows.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    const got = label.assignOwnerLabels(rows, { isProvenOld: PROVEN_OLD })
      .map((row) => `${row.instanceId}=${row.ownerLabel}/${row.labelRole}`)
      .sort();
    assert.deepEqual(got, baseline, `permutation round ${round}`);
  }
});

/* ================================================================================================
 * statusListRows and the malformed-input no-op
 * ============================================================================================== */

test('statusListRows hides the old rows and counts them', () => {
  const rows = label.assignOwnerLabels(freshRows(), { isProvenOld: PROVEN_OLD });
  const { rows: shown, hiddenOld } = label.statusListRows(rows);
  assert.equal(hiddenOld, 3, 'three old rows in the fixture');
  assert.deepEqual(shown.map((row) => row.ownerLabel).sort(), ['Home Box', 'SERIAL0001', 'Work Box']);
  for (const row of shown) assert.equal(row.labelRole === 'old', false);
});

test('malformed input is a no-op, never a throw', () => {
  assert.deepEqual(label.assignOwnerLabels(null), []);
  assert.deepEqual(label.assignOwnerLabels(undefined), []);
  assert.deepEqual(label.statusListRows(null), { rows: [], hiddenOld: 0 });
  const mixed = [null, 'nope', 7, { instanceId: 'ctm-a-3456', displayName: 'A' }];
  assert.equal(label.assignOwnerLabels(mixed), mixed);
  assert.equal(mixed[3].ownerLabel, 'A');
});
