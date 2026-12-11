'use strict';

// The table-driven drift matrix
// T1–T12 plus the meta-test (status exhaustiveness) and the key stability/change checks.
// Pure unit tier — the module under test has no I/O, so this file needs no fixture, no db and no
// server. Fixtures are synthetic only: ids `example-*`, boxes `box-*`.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BOX_STATUSES, computeBoxDrift, computePoolDrift } = require('../lib/plugin-parity/drift');

// Two synthetic 40-hex commits; the drift math compares them as opaque strings.
const C1 = '1111111111111111111111111111111111111111';
const C2 = '2222222222222222222222222222222222222222';

function record(id, over = {}) {
  return { id, name: null, version: null, commit: null, dirty: null, status: 'active', source: 'dev', ...over };
}

function inventory(host, plugins) {
  return { host, bootedAt: 1000, plugins };
}

// A report whose CTM and Memda inventories both carry the same records.
function boxReport(displayName, records) {
  return {
    instanceId: `m-${displayName}`,
    displayName,
    plugins: {
      ctm: inventory('ctm', records),
      memda: inventory('memda', records),
      configHash: 'config-hash',
    },
  };
}

function rawReport(displayName, plugins) {
  return { instanceId: `m-${displayName}`, displayName, plugins };
}

function register(plugins) {
  return { v: 1, plugins, setBy: 'owner', setAt: '2026-01-01T00:00:00Z', strictExtras: false };
}

const empty = { missing: [], extra: [], mismatch: [] };
const host = (missing = [], extra = [], mismatch = []) => ({ missing, extra, mismatch });

// T1–T12. Each row carries the exact host rows the box must produce.
const CASES = [
  {
    id: 'T1',
    name: 'parity',
    expected: [{ id: 'example-alpha', commit: C1 }, { id: 'example-beta', version: '1.2.0' }],
    report: boxReport('box-a', [
      record('example-alpha', { version: '1.0.0', commit: C1 }),
      record('example-beta', { version: '1.2.0' }),
    ]),
    status: 'parity',
    hosts: { ctm: empty, memda: empty },
  },
  {
    id: 'T2',
    name: 'missing',
    expected: [{ id: 'example-alpha', commit: C1 }, { id: 'example-beta', version: '1.2.0' }],
    report: boxReport('box-a', [record('example-alpha', { commit: C1 })]),
    status: 'drift',
    hosts: {
      ctm: host([{ id: 'example-beta', fixable: false }]),
      memda: host([{ id: 'example-beta', fixable: false }]),
    },
  },
  {
    id: 'T3',
    name: 'failed counts as missing',
    expected: [{ id: 'example-alpha', commit: C1 }],
    report: boxReport('box-a', [record('example-alpha', { commit: C1, status: 'failed' })]),
    status: 'drift',
    hosts: {
      ctm: host([{ id: 'example-alpha', status: 'failed', fixable: false }]),
      memda: host([{ id: 'example-alpha', status: 'failed', fixable: false }]),
    },
  },
  {
    id: 'T4',
    name: 'extra',
    expected: [{ id: 'example-alpha', commit: C1 }],
    report: boxReport('box-a', [
      record('example-alpha', { commit: C1 }),
      record('example-gamma', { version: '2.0.0' }),
    ]),
    status: 'drift',
    hosts: {
      ctm: host([], [{ id: 'example-gamma', version: '2.0.0', commit: null }]),
      memda: host([], [{ id: 'example-gamma', version: '2.0.0', commit: null }]),
    },
  },
  {
    id: 'T5',
    name: 'commit mismatch',
    expected: [{ id: 'example-alpha', version: '1.0.0', commit: C1 }],
    report: boxReport('box-a', [record('example-alpha', { version: '1.0.0', commit: C2 })]),
    status: 'drift',
    hosts: {
      ctm: host([], [], [{
        id: 'example-alpha',
        expected: { version: '1.0.0', commit: C1 },
        actual: { version: '1.0.0', commit: C2, dirty: false },
      }]),
      memda: host([], [], [{
        id: 'example-alpha',
        expected: { version: '1.0.0', commit: C1 },
        actual: { version: '1.0.0', commit: C2, dirty: false },
      }]),
    },
  },
  {
    id: 'T6',
    name: 'version mismatch, no commits',
    expected: [{ id: 'example-beta', version: '1.2.0' }],
    report: boxReport('box-a', [record('example-beta', { version: '1.3.0' })]),
    status: 'drift',
    hosts: {
      ctm: host([], [], [{
        id: 'example-beta',
        expected: { version: '1.2.0', commit: null },
        actual: { version: '1.3.0', commit: null, dirty: false },
      }]),
      memda: host([], [], [{
        id: 'example-beta',
        expected: { version: '1.2.0', commit: null },
        actual: { version: '1.3.0', commit: null, dirty: false },
      }]),
    },
  },
  {
    id: 'T7',
    name: 'dirty',
    expected: [{ id: 'example-alpha', commit: C1 }],
    report: boxReport('box-a', [record('example-alpha', { commit: C1, dirty: true })]),
    status: 'drift',
    hosts: {
      ctm: host([], [], [{
        id: 'example-alpha',
        expected: { version: null, commit: C1 },
        actual: { version: null, commit: C1, dirty: true },
      }]),
      memda: host([], [], [{
        id: 'example-alpha',
        expected: { version: null, commit: C1 },
        actual: { version: null, commit: C1, dirty: true },
      }]),
    },
  },
  {
    id: 'T8',
    name: 'host split',
    expected: [{ id: 'example-alpha', commit: C1 }],
    report: rawReport('box-a', {
      ctm: inventory('ctm', [record('example-alpha', { commit: C1 })]),
      memda: inventory('memda', []),
      configHash: 'config-hash',
    }),
    status: 'drift',
    hosts: {
      ctm: empty,
      memda: host([{ id: 'example-alpha', fixable: false }]),
    },
  },
  {
    id: 'T9',
    name: 'memda unreachable',
    expected: [{ id: 'example-alpha', commit: C1 }],
    report: rawReport('box-a', {
      ctm: inventory('ctm', [record('example-alpha', { commit: C1 })]),
      memda: null,
      configHash: 'config-hash',
    }),
    status: 'parity',
    memdaUnreachable: true,
    hosts: { ctm: empty, memda: null },
  },
  {
    id: 'T10',
    name: 'old box without a plugins block',
    expected: [{ id: 'example-alpha', commit: C1 }],
    report: { instanceId: 'm-box-a', displayName: 'box-a' },
    status: 'unreported',
    hosts: { ctm: empty, memda: null },
  },
  {
    id: 'T11',
    name: 'no expectation',
    expected: null,
    report: boxReport('box-a', [record('example-alpha', { commit: C1 })]),
    status: 'no_expectation',
    hosts: { ctm: empty, memda: null },
  },
  {
    id: 'T12',
    name: 'unreachable',
    expected: [{ id: 'example-alpha', commit: C1 }],
    report: new Error('machine.state timed out'),
    status: 'unreachable',
    hosts: { ctm: empty, memda: null },
  },
];

for (const row of CASES) {
  test(`${row.id} ${row.name}: status and rows`, () => {
    const box = computeBoxDrift(row.expected, row.report, { machineId: 'm-box-a' });
    assert.equal(box.status, row.status, `${row.id} status`);
    assert.equal(box.machineId, 'm-box-a', `${row.id} machineId`);
    assert.deepEqual(box.hosts, row.hosts, `${row.id} host rows`);
    if ('memdaUnreachable' in row) {
      assert.equal(box.memdaUnreachable, row.memdaUnreachable, `${row.id} memdaUnreachable`);
    } else {
      assert.equal(box.memdaUnreachable, false, `${row.id} memdaUnreachable defaults false`);
    }
    assert.equal(box.pendingRestart, false, `${row.id} pendingRestart defaults false`);
    assert.equal(box.reconcile, null, `${row.id} reconcile defaults null`);
  });
}

// Every status in the frozen enum must have at least one table row, and no row may invent one.
test('the status enum is frozen and fully covered by the matrix', () => {
  assert.ok(Array.isArray(BOX_STATUSES));
  assert.ok(Object.isFrozen(BOX_STATUSES));
  const covered = new Set(CASES.map((row) => row.status));
  const missing = BOX_STATUSES.filter((status) => !covered.has(status));
  assert.deepEqual(missing, [], 'every BOX_STATUSES value has a table row');
  const unknown = [...covered].filter((status) => !BOX_STATUSES.includes(status));
  assert.deepEqual(unknown, [], 'every row status is a BOX_STATUSES value');
  assert.equal(new Set(BOX_STATUSES).size, BOX_STATUSES.length, 'no duplicate statuses');
});

// The pool key ignores report insertion order but moves when a row changes.
test('PoolDrift.key is order-stable and row-sensitive', () => {
  const expected = register([{ id: 'example-alpha', commit: C1 }]);
  const reportA = boxReport('box-a', [record('example-alpha', { commit: C1 }), record('example-gamma', { version: '2.0.0' })]);
  const reportB = boxReport('box-b', [record('example-alpha', { commit: C1 }), record('example-gamma', { version: '2.0.0' })]);
  const forward = new Map([['m-box-a', reportA], ['m-box-b', reportB]]);
  const reversed = new Map([['m-box-b', reportB], ['m-box-a', reportA]]);

  const first = computePoolDrift(expected, forward, { rev: 7 });
  const second = computePoolDrift(expected, reversed, { rev: 7 });
  assert.equal(first.key, second.key, 'key is identical for different insertion orders');
  assert.match(first.key, /^[0-9a-f]{64}$/, 'key is a sha256 hex digest');
  assert.equal(first.rev, 7);
  assert.equal(first.expected, expected, 'the register value is passed through');
  assert.deepEqual(first.boxes.map((b) => b.displayName), ['box-a', 'box-b'], 'boxes are sorted by displayName');

  const changed = new Map([
    ['m-box-a', reportA],
    ['m-box-b', boxReport('box-b', [record('example-alpha', { commit: C1 }), record('example-gamma', { version: '2.0.1' })])],
  ]);
  const third = computePoolDrift(expected, changed, { rev: 7 });
  assert.notEqual(third.key, first.key, 'a changed row changes the key');
});

test('a box without drift keys the same as a parity pool regardless of report order', () => {
  const expected = register([{ id: 'example-alpha', commit: C1 }]);
  const report = boxReport('box-a', [record('example-alpha', { commit: C1 })]);
  const pool = computePoolDrift(expected, new Map([['m-box-a', report]]));
  assert.equal(pool.boxes[0].status, 'parity');
  const again = computePoolDrift(expected, new Map([['m-box-a', report]]));
  assert.equal(pool.key, again.key);
});

test('missing rows are fixable exactly when the expected entry pins a spec', () => {
  const expected = register([
    { id: 'example-alpha', commit: C1, spec: 'example-alpha@1.0.0' },
    { id: 'example-beta', commit: C2 },
  ]);
  const report = boxReport('box-a', []);
  const box = computeBoxDrift(expected, report, { machineId: 'm-box-a' });
  assert.equal(box.status, 'drift');
  assert.deepEqual(box.hosts.ctm.missing, [
    { id: 'example-alpha', fixable: true },
    { id: 'example-beta', fixable: false },
  ]);
});

test('pendingRestart and reconcile pass through from the report', () => {
  const expected = register([{ id: 'example-alpha', commit: C1 }]);
  const reconcile = { at: 5, trigger: 'register', installed: ['example-alpha'], failed: [], needsSource: [], disabledExtras: [], pendingRestart: true };
  const report = rawReport('box-a', {
    ctm: inventory('ctm', [record('example-alpha', { commit: C1 })]),
    memda: inventory('memda', [record('example-alpha', { commit: C1 })]),
    configHash: 'config-hash',
    pendingRestart: true,
    reconcile,
  });
  const box = computeBoxDrift(expected, report, { machineId: 'm-box-a' });
  assert.equal(box.status, 'parity');
  assert.equal(box.pendingRestart, true);
  assert.deepEqual(box.reconcile, reconcile);
});

test('the { unreachable: true } marker is treated like an Error', () => {
  const expected = register([{ id: 'example-alpha', commit: C1 }]);
  const box = computeBoxDrift(expected, { unreachable: true }, { machineId: 'm-box-a' });
  assert.equal(box.status, 'unreachable');
});

test('a commit comparison is skipped when only one side carries a commit (version fallback)', () => {
  const expected = register([{ id: 'example-alpha', version: '1.0.0', commit: C1 }]);
  const report = boxReport('box-a', [record('example-alpha', { version: '1.0.1', commit: null })]);
  const box = computeBoxDrift(expected, report, { machineId: 'm-box-a' });
  assert.equal(box.status, 'drift');
  assert.deepEqual(box.hosts.ctm.mismatch, [{
    id: 'example-alpha',
    expected: { version: '1.0.0', commit: C1 },
    actual: { version: '1.0.1', commit: null, dirty: false },
  }]);
});

test('a disabled record counts as missing with its status', () => {
  const expected = register([{ id: 'example-alpha', commit: C1 }]);
  const report = boxReport('box-a', [record('example-alpha', { commit: C1, status: 'disabled' })]);
  const box = computeBoxDrift(expected, report, { machineId: 'm-box-a' });
  assert.deepEqual(box.hosts.ctm.missing, [{ id: 'example-alpha', status: 'disabled', fixable: false }]);
});

test('a present-but-empty expected set flags every active plugin as extra', () => {
  // Only absent/null is `no_expectation`; an empty register is a real "load nothing".
  const report = boxReport('box-a', [record('example-gamma', { version: '2.0.0' })]);
  const box = computeBoxDrift(register([]), report, { machineId: 'm-box-a' });
  assert.equal(box.status, 'drift');
  assert.deepEqual(box.hosts.ctm.extra, [{ id: 'example-gamma', version: '2.0.0', commit: null }]);
});

test('a malformed report does not throw and reads as unreported', () => {
  const box = computeBoxDrift(register([{ id: 'example-alpha', commit: C1 }]), undefined, { machineId: 'm-box-a' });
  assert.equal(box.status, 'unreported');
});

test('a bare expected array is accepted in place of the register object', () => {
  const report = boxReport('box-a', [record('example-alpha', { commit: C1 })]);
  const box = computeBoxDrift([{ id: 'example-alpha', commit: C1 }], report, { machineId: 'm-box-a' });
  assert.equal(box.status, 'parity');
});
