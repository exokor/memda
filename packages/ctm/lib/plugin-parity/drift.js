'use strict';

// The pure
// desired-vs-actual diff. No I/O and no state — the caller hands in the expected register value and
// the machine.state reports it collected, and gets back a per-box drift verdict plus a content key.
// `node:crypto` is the only requirement on purpose: this module must stay trivially testable.
//
// Inputs (the shapes the collector produces):
//   expected: the pool register value `{ v:1, plugins:[{id, version?, commit?, spec?}], ... }`,
//             or the bare plugins array, or null/undefined when no expectation is set.
//   report:   a box's machine.state result `{ instanceId, displayName, plugins?: {...} }`, an
//             `Error`, or `{ unreachable:true }` for a box that timed out.
//   Inventory: `{ host, bootedAt, plugins:[{ id, name, version, commit, dirty, status, source }] }`.

const crypto = require('node:crypto');

const { effectiveHarness, HARNESS_HOSTS, harnessId } = require('./expected');

// The five per-box statuses. Frozen so a caller cannot grow the enum by accident; the drift
// test enumerates it and fails when a status has no table row.
const BOX_STATUSES = Object.freeze([
  'parity', 'drift', 'unreported', 'unreachable', 'no_expectation',
]);

const HOSTS = Object.freeze(['ctm', 'memda']);
const ACTIVE = 'active';

function emptyHostDrift() {
  return { missing: [], extra: [], mismatch: [] };
}

// The harness drift per host, one array per fact. `missing`/`extra` mirror the CTM host drift;
// `disabled` is an expected entry the box has but has switched off; `version` is an expected pinned
// version the box disagrees with.
function emptyHarnessHostDrift() {
  return { missing: [], disabled: [], extra: [], version: [] };
}

function emptyBoxHarness() {
  return { claude: emptyHarnessHostDrift(), codex: emptyHarnessHostDrift() };
}

/**
 * Comparison of the expected harness entries against the box's harness inventory, by
 * `${plugin}@${marketplace}` id. `fixable` on a missing row is true exactly when the entry names a
 * marketplace source to install from (always, for a validated entry).
 */
function harnessHostDrift(expectedList, inventory) {
  const records = Array.isArray(inventory) ? inventory : [];
  const byId = new Map();
  for (const record of records) {
    if (record && record.id != null) byId.set(record.id, record);
  }
  const expectedIds = new Set();
  const missing = [];
  const disabled = [];
  const version = [];
  for (const entry of Array.isArray(expectedList) ? expectedList : []) {
    const id = harnessId(entry);
    expectedIds.add(id);
    const record = byId.get(id);
    if (!record) {
      missing.push({ id, plugin: entry.plugin, marketplace: entry.marketplace.name, source: entry.marketplace.source, fixable: true });
      continue;
    }
    if (entry.enabled !== false && record.enabled === false) disabled.push({ id });
    if (entry.version && record.version && entry.version !== record.version) {
      version.push({ id, expected: entry.version, actual: record.version });
    }
  }
  const extra = [];
  for (const record of records) {
    if (!record || record.id == null || expectedIds.has(record.id)) continue;
    extra.push({ id: record.id, plugin: record.plugin ?? null, marketplace: record.marketplace ?? null });
  }
  const byIdOrder = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  missing.sort(byIdOrder);
  disabled.sort(byIdOrder);
  version.sort(byIdOrder);
  extra.sort(byIdOrder);
  return { missing, disabled, extra, version };
}

function harnessHasRows(host) {
  return host.missing.length > 0 || host.disabled.length > 0 || host.extra.length > 0 || host.version.length > 0;
}

function harnessDrift(expectedValue, reportPlugins, opts) {
  const expected = effectiveHarness(expectedValue, opts && opts.listHarnessPlugins);
  const inventory = reportPlugins && typeof reportPlugins === 'object' ? reportPlugins.harness : null;
  const out = {};
  let drifted = false;
  for (const host of HARNESS_HOSTS) {
    const actual = inventory && Array.isArray(inventory[host]) ? inventory[host] : [];
    out[host] = harnessHostDrift(expected[host], actual);
    if (harnessHasRows(out[host])) drifted = true;
  }
  return { harness: out, drifted };
}

// Accept either the register value (`{ plugins: [...] }`) or a bare entries array. A missing or
// null expectation — not an empty one — is what "no expectation" means.
function expectedEntries(expected) {
  if (Array.isArray(expected)) return expected;
  if (expected && Array.isArray(expected.plugins)) return expected.plugins;
  return null;
}

function isUnreachable(report) {
  if (report instanceof Error) return true;
  return Boolean(report) && typeof report === 'object' && report.unreachable === true;
}

function readIdentity(report) {
  if (!report || report instanceof Error) return {};
  return {
    machineId: report.instanceId ?? report.machineId ?? null,
    displayName: report.displayName ?? null,
  };
}

// One mismatch row per expected id, or null when the record agrees (or cannot be compared).
// Commit wins over version; a dirty work tree on an expected commit is drift on its own.
function mismatchFor(entry, record) {
  const expVersion = entry.version ?? null;
  const expCommit = entry.commit ?? null;
  const actVersion = record.version ?? null;
  const actCommit = record.commit ?? null;
  const actDirty = record.dirty === true;
  const commitsComparable = Boolean(expCommit) && Boolean(actCommit);
  const versionsComparable = Boolean(expVersion) && Boolean(actVersion);
  const commitDiffers = commitsComparable && expCommit !== actCommit;
  const versionDiffers = !commitsComparable && versionsComparable && expVersion !== actVersion;
  const dirtyOnExpectedCommit = Boolean(expCommit) && actDirty;
  if (!commitDiffers && !versionDiffers && !dirtyOnExpectedCommit) return null;
  return {
    id: entry.id,
    expected: { version: expVersion, commit: expCommit },
    actual: { version: actVersion, commit: actCommit, dirty: actDirty },
  };
}

// Compare ACTIVE records against the expected entries, by id. A failed/disabled record is
// missing and carries its status; `fixable` says whether the engine could install it (has a spec).
function hostDrift(entries, inventory) {
  const records = Array.isArray(inventory && inventory.plugins) ? inventory.plugins : [];
  const byId = new Map();
  for (const record of records) {
    if (record && record.id != null) byId.set(record.id, record);
  }
  const expectedIds = new Set();
  const missing = [];
  const mismatch = [];
  for (const entry of entries) {
    expectedIds.add(entry.id);
    const record = byId.get(entry.id);
    if (!record || record.status !== ACTIVE) {
      const row = { id: entry.id, fixable: Boolean(entry.spec) };
      if (record && (record.status === 'failed' || record.status === 'disabled')) row.status = record.status;
      missing.push(row);
      continue;
    }
    const row = mismatchFor(entry, record);
    if (row) mismatch.push(row);
  }
  const extra = [];
  for (const record of records) {
    if (!record || record.status !== ACTIVE || expectedIds.has(record.id)) continue;
    extra.push({ id: record.id, version: record.version ?? null, commit: record.commit ?? null });
  }
  const byIdOrder = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  missing.sort(byIdOrder);
  mismatch.sort(byIdOrder);
  extra.sort(byIdOrder);
  return { missing, extra, mismatch };
}

function hasRows(host) {
  return host.missing.length > 0 || host.extra.length > 0 || host.mismatch.length > 0;
}

// A box is drift when its CTM host drifts, or when a reachable Memda host drifts. A null Memda
// (unreachable) is reported but does NOT by itself drift the box.
function computeBoxDrift(expected, report, opts = {}) {
  const identity = readIdentity(report);
  const machineId = opts.machineId ?? identity.machineId ?? null;
  const displayName = identity.displayName ?? opts.displayName ?? machineId;
  const base = { machineId, displayName };
  const entries = expectedEntries(expected);
  if (!entries) {
    return {
      ...base, status: 'no_expectation', hosts: { ctm: emptyHostDrift(), memda: null }, harness: emptyBoxHarness(),
      memdaUnreachable: false, pendingRestart: false, reconcile: null,
    };
  }
  if (isUnreachable(report)) {
    return {
      ...base, status: 'unreachable', hosts: { ctm: emptyHostDrift(), memda: null }, harness: emptyBoxHarness(),
      memdaUnreachable: false, pendingRestart: false, reconcile: null,
    };
  }
  const plugins = report && !(report instanceof Error) ? report.plugins : null;
  if (!plugins || typeof plugins !== 'object') {
    return {
      ...base, status: 'unreported', hosts: { ctm: emptyHostDrift(), memda: null }, harness: emptyBoxHarness(),
      memdaUnreachable: false, pendingRestart: false, reconcile: null,
    };
  }
  const ctm = hostDrift(entries, plugins.ctm);
  const memdaUnreachable = plugins.memda == null;
  const memda = memdaUnreachable ? null : hostDrift(entries, plugins.memda);
  const harness = harnessDrift(expected, plugins, opts);
  const drifted = hasRows(ctm) || (memda !== null && hasRows(memda)) || harness.drifted;
  return {
    ...base,
    status: drifted ? 'drift' : 'parity',
    hosts: { ctm, memda },
    harness: harness.harness,
    memdaUnreachable,
    pendingRestart: plugins.pendingRestart === true,
    reconcile: plugins.reconcile ?? null,
  };
}

// One canonical row per drift fact, so the hash is stable under report insertion order and
// changes whenever any box, host or row changes. Boxes are already sorted by the caller.
function driftRows(boxes) {
  const rows = [];
  for (const box of boxes) {
    for (const hostName of HOSTS) {
      const host = box.hosts[hostName];
      if (!host) continue;
      for (const row of host.missing) {
        rows.push({ box: box.machineId, host: hostName, kind: 'missing', id: row.id, status: row.status ?? null, fixable: row.fixable });
      }
      for (const row of host.mismatch) {
        rows.push({ box: box.machineId, host: hostName, kind: 'mismatch', id: row.id, expected: row.expected, actual: row.actual });
      }
      for (const row of host.extra) {
        rows.push({ box: box.machineId, host: hostName, kind: 'extra', id: row.id, version: row.version ?? null, commit: row.commit ?? null });
      }
    }
    if (box.memdaUnreachable) rows.push({ box: box.machineId, host: 'memda', kind: 'unreachable' });
    if (box.status === 'unreachable') rows.push({ box: box.machineId, host: null, kind: 'unreachable' });
    if (box.status === 'unreported') rows.push({ box: box.machineId, host: null, kind: 'unreported' });
    const harness = box.harness;
    if (harness) {
      for (const hostName of HARNESS_HOSTS) {
        const host = harness[hostName];
        if (!host) continue;
        for (const row of host.missing) rows.push({ box: box.machineId, host: hostName, kind: 'harness_missing', id: row.id });
        for (const row of host.disabled) rows.push({ box: box.machineId, host: hostName, kind: 'harness_disabled', id: row.id });
        for (const row of host.version) rows.push({ box: box.machineId, host: hostName, kind: 'harness_version', id: row.id, expected: row.expected, actual: row.actual });
        for (const row of host.extra) rows.push({ box: box.machineId, host: hostName, kind: 'harness_extra', id: row.id });
      }
    }
  }
  rows.sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return rows;
}

// sha256 over the sorted drift rows.
function driftKey(boxes) {
  return crypto.createHash('sha256').update(JSON.stringify(driftRows(boxes))).digest('hex');
}

function boxCompare(a, b) {
  const an = a.displayName ?? '';
  const bn = b.displayName ?? '';
  if (an !== bn) return an < bn ? -1 : 1;
  const am = a.machineId ?? '';
  const bm = b.machineId ?? '';
  if (am !== bm) return am < bm ? -1 : 1;
  return 0;
}

// Diff every reported box against the register and return the pool view plus its key.
// `reports` is a Map<machineId, report|Error> (a plain object is also accepted for convenience).
function computePoolDrift(expected, reports, opts = {}) {
  // Pass the WHOLE value (a v2 value carries the harness lists; a bare array is normalised inside
  // `computeBoxDrift`). Passing only `expectedEntries(...)` would drop the harness block.
  const boxes = [];
  const iterable = reports instanceof Map ? reports.entries() : Object.entries(reports || {});
  for (const [machineId, report] of iterable) {
    boxes.push(computeBoxDrift(expected, report, { ...opts, machineId }));
  }
  boxes.sort(boxCompare);
  return { expected: expected ?? null, rev: opts.rev ?? null, boxes, key: driftKey(boxes) };
}

module.exports = { BOX_STATUSES, computeBoxDrift, computePoolDrift };
