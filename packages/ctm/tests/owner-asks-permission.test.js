'use strict';

// @test-inputs: ../lib/owner-asks-permission.js ../lib/owner-asks.js ../lib/owner-asks-decide.js ../lib/owner-asks-hub.js

// The `permission` owner-ask kind, end to end at the unit seam:
//
//   * One ask per missing REQUIRED row, the id keyed on the identity fingerprint,
//     dismissible per identity, cleared by a re-probe that reads `granted`, and one background
//     `snapshot({fresh:true})` per stale window however many readers ask for it.
//   * The decide branch — `open` opens the pane on the owning box (and reveals
//     `fda`), `check` is a fresh probe + a republish, a decision for another machine forwards unchanged,
//     and `allow`/`deny`/`choose` are refused `not_decidable` while `dismiss` still works.
//   * The HUB merge: a box's own frame carrying a permission item surfaces for that machine.
//
// Tier: unit. DI only — no server, no port, no db, no real clock, no sockets. Every service is a
// hand-written double and the refresh probe is awaited through microtasks alone.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const permissions = require('../lib/owner-asks-permission.js');
const macosPermissions = require('@memda/shared/macos-permissions');
const ownerAsks = require('../lib/owner-asks.js');
const { createOwnerAskDecider, validateDecideBody } = require('../lib/owner-asks-decide.js');
const { createOwnerAskHub } = require('../lib/owner-asks-hub.js');

const MACHINE = 'instance-box-0002';
const MACHINE_NAME = 'box-beta';
const OTHER = 'instance-other-0009';
const NOW = 1_700_000_000_000;
const FP = 'f74c45ac';
const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });

/** A darwin permissions snapshot: one REQUIRED+`denied` row (asks) and one optional `denied` row (never). */
function snapshotValue(overrides = {}) {
  return Object.assign({
    platform: 'darwin',
    identity: { kind: 'bundle', path: '/Applications/Memda.app', clientId: 'com.memda.app', fingerprint: FP },
    rows: [
      {
        id: 'fda', label: 'Full Disk Access', status: 'denied', required: true, unlocks: 'Reads files in other apps.',
        paneUrls: ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
      },
      { id: 'screen', label: 'Screen Recording', status: 'denied', required: false, unlocks: 'Sees other windows.', paneUrls: [] },
    ],
  }, overrides);
}

function row(overrides = {}) {
  return Object.assign({ id: 'fda', label: 'Full Disk Access', status: 'denied', required: true, unlocks: 'u', paneUrls: [] }, overrides);
}

/**
 * The `macos-permissions-service` seam the producer/decider read: `lastSnapshot()` (sync, the cached
 * `{value, ts}`) and `snapshot({fresh})`, plus `open`/`reveal`. `value` and `ts` are mutable so a test
 * can simulate a re-probe. `this` is used deliberately: both modules call these as methods.
 */
function serviceFor(value, overrides = {}) {
  const calls = { snapshots: 0, fresh: 0, opened: [], revealed: [] };
  const service = {
    calls, value, ts: NOW,
    lastSnapshot() { return this.value === null || this.value === undefined ? null : { value: this.value, ts: this.ts }; },
    snapshot() { calls.snapshots += 1; if (arguments[0] && arguments[0].fresh) calls.fresh += 1; return Promise.resolve(this.value); },
    open(rowId) { calls.opened.push(rowId); return Promise.resolve({ ok: true, opened: ['pane:' + rowId] }); },
    reveal(rowId) { calls.revealed.push(rowId); return Promise.resolve({ ok: true }); },
  };
  return Object.assign(service, overrides);
}

/** The item `permissionAsks` produces, for the decide-branch tests (kept beside the producer's shape). */
function permItem(overrides = {}) {
  return Object.assign({
    id: `permission:fda:${FP}`, kind: 'permission', machine: MACHINE, machineName: MACHINE_NAME,
    sessionId: '', sessionLabel: '', title: `Turn on Full Disk Access for Memda on ${MACHINE_NAME}`,
    detail: `u. A person must switch it on in System Settings on ${MACHINE_NAME}, or a device-management profile can grant it.`,
    createdAt: 0, expiresAt: null, dismissible: true, actions: ['open', 'check', 'dismiss'],
    ref: { rowId: 'fda', status: 'denied', identityKind: 'bundle', identityPath: '/Applications/Memda.app', clientId: 'com.memda.app', fingerprint: FP, paneUrls: [] },
  }, overrides);
}

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

// -------------------------------------------------------------------------------------------
// One item per missing REQUIRED row, the exact copy and ref
// -------------------------------------------------------------------------------------------

test('one item per missing REQUIRED row — id, kind, title, detail, actions and ref', () => {
  const service = serviceFor(snapshotValue());
  const items = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });

  assert.equal(items.length, 1, 'only the required+denied row asks; the optional row never does');
  const [item] = items;
  assert.equal(item.id, `permission:fda:${FP}`, 'the id carries the row and the identity fingerprint');
  assert.equal(item.kind, 'permission');
  assert.equal(item.machine, MACHINE);
  assert.equal(item.machineName, MACHINE_NAME);
  assert.equal(item.sessionId, '', 'a permission ask names no session');
  assert.equal(item.sessionLabel, '');
  assert.equal(item.title, `Turn on Full Disk Access for Memda on ${MACHINE_NAME}`);
  assert.equal(item.detail, `Reads files in other apps. A person must switch it on in System Settings on ${MACHINE_NAME}, or a device-management profile can grant it.`);
  assert.equal(item.dismissible, true);
  assert.deepEqual(item.actions, ['open', 'check', 'dismiss']);
  assert.deepEqual(item.ref, {
    rowId: 'fda', status: 'denied', identityKind: 'bundle', identityPath: '/Applications/Memda.app',
    clientId: 'com.memda.app', fingerprint: FP,
    paneUrls: ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
    // Additive grant facts. This identity has no DR/tier and the snapshot carries no host
    // facts, and a bundle with no DR is an unstable identity, so the profile refuses it.
    designatedRequirement: '', tier: undefined, hardwareUuid: '', mdmEnrolled: null, pppc: 'identity_unstable',
  });
  assert.equal(service.calls.snapshots, 0, 'a cache inside the window never probes');
  assert.equal(permissions.PERMISSION_ASK_REFRESH_MS, 120000, 'the window is two minutes');
});

test('a `not_determined` REQUIRED row asks too, and its status rides the ref', () => {
  const service = serviceFor(snapshotValue({ rows: [row({ status: 'not_determined' })] }));
  const items = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(items.length, 1);
  assert.equal(items[0].ref.status, 'not_determined');
});

// -------------------------------------------------------------------------------------------
// An Automation row
// macOS has not asked about yet carries the `request` action and copy that sends the owner to the
// consent dialog; a DENIED one names the real Automation pane row instead. Every other row is byte-for-
// byte unchanged (the sweep above).
// -------------------------------------------------------------------------------------------

/** An Automation snapshot row: the registry's own id/label/unlocks, with a chosen status. */
function automationRow(status) {
  const spec = macosPermissions.PERMISSIONS.find((p) => p.id === 'automation_messages');
  return { id: spec.id, label: spec.label, status, required: true, unlocks: spec.unlocks, paneUrls: spec.paneUrls };
}

test('an Automation `not_determined` row asks with `request`, NO dead `open`, and the plain "Ask macOS" copy', () => {
  const service = serviceFor(snapshotValue({ rows: [automationRow('not_determined')] }));
  const items = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.id, `permission:automation_messages:${FP}`, 'the id format is unchanged (row id + fingerprint)');
  assert.equal(item.title, `Allow Memda to control Messages on ${MACHINE_NAME}`);
  assert.deepEqual(item.actions, ['request', 'check', 'dismiss'], 'no dead Open while the row is not_determined');
  assert.equal(item.dismissible, true, 'the row stays dismissible');
  assert.equal(item.detail.includes('System Settings'), false, `the askable copy never names a switch that cannot exist: ${item.detail}`);
  assert.ok(item.detail.includes('Lets Memda send and relay iMessages through the Messages app.'), 'keeps what the row unlocks');
  assert.ok(item.detail.endsWith(`Click Ask macOS on ${MACHINE_NAME}, then choose OK in the dialog on ${MACHINE_NAME}'s screen.`), `unlocks + the exact click: ${item.detail}`);
});

test('a DENIED Automation row keeps [open, check, dismiss] and names Automation › Memda', () => {
  const service = serviceFor(snapshotValue({ rows: [automationRow('denied')] }));
  const [item] = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.deepEqual(item.actions, ['open', 'check', 'dismiss'], 'no request action for a row macOS already asked about');
  assert.equal(item.title, `Turn on Automation → Messages for Memda on ${MACHINE_NAME}`);
  assert.ok(item.detail.endsWith(`In System Settings › Privacy & Security › Automation › Memda, switch Messages on.`), item.detail);
});

test('every Automation row maps to its exact target app, and a non-automation row never gains request', () => {
  assert.deepEqual(permissions.AUTOMATION_ROWS, {
    automation_messages: 'Messages', automation_calendar: 'Calendar', automation_reminders: 'Reminders',
  });
  for (const [rowId, app] of Object.entries(permissions.AUTOMATION_ROWS)) {
    const spec = macosPermissions.PERMISSIONS.find((p) => p.id === rowId);
    const service = serviceFor(snapshotValue({ rows: [{ id: rowId, label: spec.label, status: 'not_determined', required: true, unlocks: spec.unlocks, paneUrls: [] }] }));
    const [item] = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
    assert.equal(item.title, `Allow Memda to control ${app} on ${MACHINE_NAME}`, rowId);
    assert.deepEqual(item.actions, ['request', 'check', 'dismiss'], rowId);
    assert.ok(item.detail.endsWith(`Click Ask macOS on ${MACHINE_NAME}, then choose OK in the dialog on ${MACHINE_NAME}'s screen.`), rowId);
    assert.equal(item.detail.includes('System Settings'), false, rowId);
  }
  // fda (required + not_determined) is NOT an Automation row: no request action.
  const fdaService = serviceFor(snapshotValue({ rows: [row({ status: 'not_determined' })] }));
  const [fdaItem] = permissions.permissionAsks({ service: fdaService, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.deepEqual(fdaItem.actions, ['open', 'check', 'dismiss']);
});

// -------------------------------------------------------------------------------------------
// The ref carries the coordinator's grant facts: designated requirement,
// signing tier, hardware UUID, MDM enrolment and PPPC eligibility. Additive; every existing key keeps
// its place (the test above still deep-equals the full ref).
// -------------------------------------------------------------------------------------------

// The laptop observed node designated requirement.
const NODE_DR = 'identifier "node" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */';
const NODE_IDENTITY = Object.freeze({
  kind: 'path', clientId: '/Users/x/.memda/notarized-node/bin/node',
  path: '/Users/x/.memda/notarized-node/bin/node', tier: 1, designatedRequirement: NODE_DR, fingerprint: 'node1234',
});

test('a tier-1 path identity with the Node.js-team DR is eligible, with tier + DR on the ref', () => {
  const [item] = permissions.permissionAsks({
    service: serviceFor(snapshotValue({ identity: { ...NODE_IDENTITY }, rows: [row()] })),
    machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });
  assert.equal(item.ref.tier, 1);
  assert.equal(item.ref.pppc, 'eligible');
  assert.equal(item.ref.designatedRequirement, NODE_DR);
  assert.equal(item.ref.hardwareUuid, '', 'no host facts on this snapshot: empty string, never undefined');
  assert.equal(item.ref.mdmEnrolled, null);
});

test('a tier-3 (cdhash) identity is identity_unstable', () => {
  const identity = { kind: 'path', path: '/opt/bin/node', clientId: '/opt/bin/node', tier: 3, designatedRequirement: 'cdhash H"ab"', fingerprint: 'fp3' };
  const [item] = permissions.permissionAsks({
    service: serviceFor(snapshotValue({ identity, rows: [row()] })),
    machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });
  assert.equal(item.ref.pppc, 'identity_unstable');
});

test('the ref carries the host facts, and no MDM server host or URL leaks into the item', () => {
  const value = snapshotValue({
    identity: { kind: 'path', path: '/usr/local/bin/node', clientId: '/usr/local/bin/node', tier: 2, designatedRequirement: NODE_DR, fingerprint: 'fp2' },
    rows: [row()],
    host: { hardwareUuid: 'A1B2C3D4-0000-1111-2222-333344445555', mdm: { enrolled: true, viaAde: true } },
  });
  const [item] = permissions.permissionAsks({ service: serviceFor(value), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(item.ref.hardwareUuid, 'A1B2C3D4-0000-1111-2222-333344445555');
  assert.equal(item.ref.mdmEnrolled, true);
  assert.equal(item.ref.pppc, 'eligible');
  const json = JSON.stringify(item);
  assert.equal(json.includes('example-mdm'), false, 'the MDM server host is never stored');
  assert.equal(json.includes('://'), false, 'no URL ever rides the ref');
});

test('probe (unlisted shapes): not_grantable, a bad machine slug, a partial host, and a runaway DR', () => {
  const identity = { ...NODE_IDENTITY, fingerprint: 'fp' };
  const asks = (over) => permissions.permissionAsks({
    service: serviceFor(snapshotValue({ identity, rows: [row()], ...over })),
    machine: over.machine || MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });

  // A row with no PPPC service (screen) is not grantable, but still asks.
  const [screen] = permissions.permissionAsks({
    service: serviceFor(snapshotValue({ identity, rows: [row({ id: 'screen', label: 'Screen Recording' })] })),
    machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });
  assert.equal(screen.ref.pppc, 'not_grantable');

  // A machine id with no slug characters cannot be targeted: identity_invalid, never a throw.
  const [bad] = asks({ machine: '!!!' });
  assert.equal(bad.ref.pppc, 'identity_invalid');

  // Host present but no mdm block → null; an explicit false stays false (never coerced to null).
  const [partial] = asks({ host: { hardwareUuid: 'fixture-uuid-1' } });
  assert.equal(partial.ref.hardwareUuid, 'fixture-uuid-1');
  assert.equal(partial.ref.mdmEnrolled, null);
  const [notEnrolled] = asks({ host: { hardwareUuid: '', mdm: { enrolled: false, viaAde: false } } });
  assert.equal(notEnrolled.ref.mdmEnrolled, false);

  // A runaway DR is bounded at 2000 chars.
  const longDR = `identifier "node" and ${'a'.repeat(5000)}`;
  const [bounded] = asks({ identity: { ...identity, designatedRequirement: longDR } });
  assert.equal(bounded.ref.designatedRequirement.length, 2000);
});

// -------------------------------------------------------------------------------------------
// non-required, unknown/unavailable/granted, non-darwin, and no snapshot never ask
// -------------------------------------------------------------------------------------------

test('a row that is not REQUIRED, or not `denied`/`not_determined`, never asks', () => {
  const shapes = [
    [row({ required: false })],
    [row({ status: 'unknown' })],
    [row({ status: 'unavailable' })],
    [row({ status: 'granted' })],
    [row({ required: 'true' })], // truthy but not === true: not a REQUIRED row
    [null, 'nonsense'],
  ];
  for (const rows of shapes) {
    const items = permissions.permissionAsks({
      service: serviceFor(snapshotValue({ rows })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
    });
    assert.deepEqual(items, [], JSON.stringify(rows));
  }
});

test('a non-darwin platform, no snapshot yet, and no service at all each answer []', () => {
  const linux = permissions.permissionAsks({
    service: serviceFor(snapshotValue({ platform: 'linux' })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });
  assert.deepEqual(linux, [], 'only darwin asks');

  const cold = permissions.permissionAsks({ service: serviceFor(null), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.deepEqual(cold, [], 'before the first snapshot there is nothing to ask');

  const absent = permissions.permissionAsks({ service: null, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.deepEqual(absent, [], 'an absent service never throws');
});

test('a non-bundle identity names the path basename, and a missing fingerprint is empty', () => {
  const service = serviceFor(snapshotValue({ identity: { kind: 'binary', path: '/usr/local/bin/memda', clientId: '', fingerprint: 'abc' } }));
  const [item] = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(item.title, `Turn on Full Disk Access for memda on ${MACHINE_NAME}`);
  assert.equal(item.id, 'permission:fda:abc');

  const noFp = serviceFor(snapshotValue({ identity: { kind: 'binary', path: '/opt/x' } }));
  const [orphan] = permissions.permissionAsks({ service: noFp, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(orphan.id, 'permission:fda:', 'no fingerprint: the id ends empty rather than inventing one');
});

// -------------------------------------------------------------------------------------------
// One background refresh per stale window, however many readers
// -------------------------------------------------------------------------------------------

test('1000 stale reads start exactly ONE refresh, and the cached value is still served', async () => {
  let release = null;
  let calls = 0;
  let refreshed = 0;
  const stale = { value: snapshotValue(), ts: NOW - permissions.PERMISSION_ASK_REFRESH_MS - 1 };
  const service = {
    lastSnapshot: () => ({ value: stale.value, ts: stale.ts }),
    snapshot: () => { calls += 1; return new Promise((resolve) => { release = resolve; }); },
  };
  const deps = { service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW, onRefreshed: () => { refreshed += 1; } };

  for (let i = 0; i < 1000; i += 1) {
    const items = permissions.permissionAsks(deps);
    assert.equal(items.length, 1, 'the cached value is served while the probe is in flight');
  }
  assert.equal(calls, 0, 'the probe starts on a microtask, never inline in the read');
  await flush();
  assert.equal(calls, 1, 'exactly one refresh for 1000 stale reads');
  assert.equal(refreshed, 0, 'onRefreshed fires only once the probe RESOLVES');

  release(snapshotValue());
  await flush();
  assert.equal(refreshed, 1, 'the resolved probe republishes exactly once');
  permissions.permissionAsks(deps);
  await flush();
  assert.equal(calls, 2, 'once it settles the guard releases, so the next stale read retries');
});

test('a rejected refresh is reported once and the next stale read retries', async () => {
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    let calls = 0;
    let refreshed = 0;
    const service = {
      lastSnapshot: () => ({ value: snapshotValue(), ts: NOW - permissions.PERMISSION_ASK_REFRESH_MS - 1 }),
      snapshot: async () => { calls += 1; throw new Error('probe boom'); },
    };
    const deps = { service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW, onRefreshed: () => { refreshed += 1; } };
    for (let i = 0; i < 5; i += 1) {
      assert.equal(permissions.permissionAsks(deps).length, 1);
    }
    await flush();
    assert.equal(calls, 1, 'one probe for the burst');
    assert.equal(refreshed, 0, 'a rejected probe never republishes');
    assert.equal(warnings.length, 1, 'reported exactly once');
    assert.match(warnings[0], /permission refresh failed: probe boom/);

    permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
    await flush();
    assert.equal(calls, 2, 'the next stale read retries');
    assert.equal(warnings.length, 2);
  } finally {
    console.warn = realWarn;
  }
});

// -------------------------------------------------------------------------------------------
// Through the real outbox: dismiss per identity, clear on `granted`
// -------------------------------------------------------------------------------------------

function outboxFor(service) {
  return ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => MACHINE,
    selfName: () => MACHINE_NAME,
    sources: { permission: () => permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW }) },
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    log: () => {},
  });
}

test('a dismissed permission id stays hidden; a NEW identity fingerprint shows a new ask', () => {
  const service = serviceFor(snapshotValue());
  const outbox = outboxFor(service);
  try {
    assert.equal(outbox.snapshot().asks.length, 1);
    assert.equal(outbox.snapshot().asks[0].id, `permission:fda:${FP}`);

    assert.equal(outbox.dismiss(`permission:fda:${FP}`), true);
    assert.deepEqual(outbox.snapshot().asks, [], 'the dismissal hides it');
    assert.deepEqual(outbox.snapshot().asks, [], 'and keeps hiding it on the same identity');

    // A re-probe that finds a DIFFERENT identity is a different ask: the old dismissal cannot silence it.
    service.value = snapshotValue({ identity: { kind: 'bundle', path: '/Applications/Memda.app', clientId: 'com.memda.app', fingerprint: 'ffff9999' } });
    const asks = outbox.snapshot().asks;
    assert.equal(asks.length, 1);
    assert.equal(asks[0].id, 'permission:fda:ffff9999');
  } finally {
    outbox.stop();
  }
});

test('a re-probe that reads `granted` clears the item with no dismissal', () => {
  const service = serviceFor(snapshotValue());
  const outbox = outboxFor(service);
  try {
    assert.equal(outbox.snapshot().asks.length, 1);
    service.value = snapshotValue({ rows: [row({ status: 'granted' }), snapshotValue().rows[1]] });
    assert.deepEqual(outbox.snapshot().asks, [], 'granted: nothing is missing, so nothing asks');
    // Nothing was written to the dismissal set — flipping back shows the ask again (no stale hide).
    service.value = snapshotValue();
    assert.equal(outbox.snapshot().asks.length, 1);
  } finally {
    outbox.stop();
  }
});

// -------------------------------------------------------------------------------------------
// `open` runs on the owning box
// -------------------------------------------------------------------------------------------

test('open calls service.open(rowId), reveals fda, and answers 200 opened with the machine', async () => {
  const service = serviceFor(snapshotValue());
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => {} });
  const answer = await decide({ item: permItem(), decision: 'open' });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'opened', opened: ['pane:fda'], machine: MACHINE } });
  assert.deepEqual(service.calls.opened, ['fda']);
  assert.deepEqual(service.calls.revealed, ['fda'], 'fda also reveals the app in Finder');
});

test('a non-fda row opens without a reveal', async () => {
  const service = serviceFor(snapshotValue());
  const decide = permissions.createPermissionDecider({ permissionsService: service });
  const answer = await decide({ item: permItem({ ref: { rowId: 'screen' } }), decision: 'open' });
  assert.equal(answer.status, 200);
  assert.deepEqual(service.calls.revealed, []);
});

test('an open failure — returned or thrown — is a 502 open_failed, never a throw', async () => {
  const refused = serviceFor(snapshotValue(), { open: async () => ({ ok: false, error: 'nope' }) });
  assert.deepEqual(await permissions.createPermissionDecider({ permissionsService: refused })({ item: permItem(), decision: 'open' }),
    { status: 502, payload: { ok: false, error: 'open_failed' } });

  const warn = console.warn; console.warn = () => {};
  try {
    const throwing = serviceFor(snapshotValue(), { open: async () => { throw new Error('boom'); } });
    assert.deepEqual(await permissions.createPermissionDecider({ permissionsService: throwing })({ item: permItem(), decision: 'open' }),
      { status: 502, payload: { ok: false, error: 'open_failed' } });
  } finally { console.warn = warn; }
});

// -------------------------------------------------------------------------------------------
// `check` IS a fresh probe + a republish
// -------------------------------------------------------------------------------------------

test('check re-probes fresh, republishes, and maps the status to granted / still_missing', async () => {
  const service = serviceFor(snapshotValue({ rows: [row({ status: 'granted' })] }));
  const marks = [];
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => marks.push(1) });

  assert.deepEqual(await decide({ item: permItem(), decision: 'check' }),
    { status: 200, payload: { ok: true, state: 'granted', status: 'granted' } });
  assert.equal(service.calls.fresh, 1, 'the check IS a fresh probe');
  assert.equal(marks.length, 1, 'and it republishes the owning machine set');

  service.value = snapshotValue({ rows: [row({ status: 'denied' })] });
  assert.deepEqual(await decide({ item: permItem(), decision: 'check' }),
    { status: 200, payload: { ok: true, state: 'still_missing', status: 'denied' } });

  service.value = snapshotValue({ rows: [] });
  assert.deepEqual(await decide({ item: permItem(), decision: 'check' }),
    { status: 200, payload: { ok: true, state: 'still_missing', status: 'unknown' } }, 'a vanished row is still missing');
});

test('a fresh check that reads granted calls service.recordVerified() exactly once', async () => {
  const verified = [];
  const service = serviceFor(snapshotValue({ rows: [row({ status: 'granted' })] }), { recordVerified: async () => { verified.push(1); } });
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => {} });
  assert.deepEqual(await decide({ item: permItem(), decision: 'check' }),
    { status: 200, payload: { ok: true, state: 'granted', status: 'granted' } });
  assert.equal(verified.length, 1, 'the ledger write happens on the granted check');
  // A still-missing row never writes the ledger.
  service.value = snapshotValue({ rows: [row({ status: 'denied' })] });
  await decide({ item: permItem(), decision: 'check' });
  assert.equal(verified.length, 1, 'a denied re-probe writes nothing');
});

test('a missing or throwing recordVerified() never turns a granted check into a failure', async () => {
  // No recordVerified at all (an older/bare service): the check still answers granted.
  const bare = serviceFor(snapshotValue({ rows: [row({ status: 'granted' })] }));
  assert.deepEqual(await permissions.createPermissionDecider({ permissionsService: bare, markDirty: () => {} })({ item: permItem(), decision: 'check' }),
    { status: 200, payload: { ok: true, state: 'granted', status: 'granted' } });
  // A throwing recordVerified is reported once and swallowed — never a 5xx for a good probe.
  const warns = [];
  const warn = console.warn; console.warn = (...args) => warns.push(args.join(' '));
  try {
    const boom = serviceFor(snapshotValue({ rows: [row({ status: 'granted' })] }), { recordVerified: async () => { throw new Error('ledger down'); } });
    assert.deepEqual(await permissions.createPermissionDecider({ permissionsService: boom, markDirty: () => {} })({ item: permItem(), decision: 'check' }),
      { status: 200, payload: { ok: true, state: 'granted', status: 'granted' } });
  } finally { console.warn = warn; }
  assert.ok(warns.some((line) => line.includes('permission refresh failed') || line.includes('ledger down')), 'the failure is reported');
});

test('a failing re-probe is a 502 check_failed and republishes nothing', async () => {
  const service = serviceFor(snapshotValue(), { snapshot: async () => { throw new Error('probe down'); } });
  const marks = [];
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => marks.push(1) });
  const warn = console.warn; console.warn = () => {};
  try {
    assert.deepEqual(await decide({ item: permItem(), decision: 'check' }), { status: 502, payload: { ok: false, error: 'check_failed' } });
  } finally { console.warn = warn; }
  assert.equal(marks.length, 0, 'nothing to republish when the probe failed');
});

// -------------------------------------------------------------------------------------------
// allow/deny/choose refused, dismiss still works, and the body validator
// -------------------------------------------------------------------------------------------

test('validateDecideBody now accepts open and check; an unknown decision is still refused', () => {
  // Before the fix these two fell through to `invalid_decision`; the branch's own refusal (400
  // `not_decidable`) is what keeps allow/deny/choose off a permission item — see the decider tests.
  for (const decision of ['open', 'check', 'request', 'allow', 'deny']) {
    assert.equal(validateDecideBody({ machine: MACHINE, id: `permission:fda:${FP}`, decision }), null, decision);
  }
  for (const decision of ['wat', '']) {
    assert.deepEqual(validateDecideBody({ machine: MACHINE, id: `permission:fda:${FP}`, decision }),
      { status: 400, payload: { ok: false, error: 'invalid_decision' } }, decision);
  }
});

test('the decider refuses allow/deny/choose with 400 not_decidable; unwired service is 503', async () => {
  let held = null;
  const lazy = permissions.createPermissionDecider({ permissionsService: () => held });
  assert.deepEqual(await lazy({ item: permItem(), decision: 'open' }),
    { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } }, 'a lazy getter that has not resolved yet');

  held = serviceFor(snapshotValue());
  for (const decision of ['allow', 'deny', 'choose']) {
    assert.deepEqual(await lazy({ item: permItem(), decision }),
      { status: 400, payload: { ok: false, error: 'not_decidable' } }, decision);
  }
  assert.equal((await lazy({ item: permItem(), decision: 'open' })).status, 200, 'and open works once the service exists');

  const bare = { lastSnapshot: () => null, snapshot: async () => snapshotValue() };
  assert.deepEqual(await permissions.createPermissionDecider({ permissionsService: bare })({ item: permItem(), decision: 'open' }),
    { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } }, 'a service without open() is unavailable');
});

// -------------------------------------------------------------------------------------------
// "Ask macOS"
// runs the helper consent request on the box that OWNS the ask, then re-probes FRESH; the ask clears
// only when that probe reads `granted`, never on the request's own answer.
// -------------------------------------------------------------------------------------------

/** The `request`-capable fake: `request()` flips `value` to the post-request snapshot the decider's own
 *  fresh probe then reads. Records every call. */
function automationService({ requestResult = { ok: true, status: 'granted' }, afterRows = null } = {}) {
  const calls = { snapshots: 0, fresh: 0, requests: [], verified: 0, opened: [] };
  const service = {
    calls,
    value: snapshotValue({ rows: [automationRow('not_determined')] }),
    ts: NOW,
    lastSnapshot() { return { value: this.value, ts: this.ts }; },
    snapshot(arguments_) { calls.snapshots += 1; if (arguments_ && arguments_.fresh) calls.fresh += 1; return Promise.resolve(this.value); },
    request(rowId) { calls.requests.push(rowId); this.value = snapshotValue({ rows: afterRows || [automationRow('granted')] }); return Promise.resolve(requestResult); },
    recordVerified() { calls.verified += 1; return Promise.resolve({ written: true }); },
    open(rowId) { calls.opened.push(rowId); return Promise.resolve({ ok: true, opened: ['pane:' + rowId] }); },
  };
  return service;
}

/** The automation ask item (kept beside the producer's own shape above). */
function automationItem(overrides = {}) {
  return permItem(Object.assign({
    actions: ['request', 'check', 'dismiss'],
    ref: { rowId: 'automation_messages', status: 'not_determined', identityKind: 'bundle', fingerprint: FP },
  }, overrides));
}

test('(reproduction): request → request(automation_messages) once, fresh probe reads granted, ask clears', async () => {
  const service = automationService();
  const marks = [];
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => marks.push(1) });

  const items = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(items.length, 1, 'the not_determined Automation row asks with request in its actions');
  assert.deepEqual(items[0].actions, ['request', 'check', 'dismiss']);

  const answer = await decide({ item: items[0], decision: 'request' });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'granted', status: 'granted', helperStatus: 'granted', ms: answer.payload.ms } });
  assert.ok(Number.isFinite(answer.payload.ms) && answer.payload.ms >= 0, 'the payload carries the elapsed ms');
  assert.deepEqual(service.calls.requests, ['automation_messages'], 'the helper request ran exactly once, on the row');
  assert.equal(service.calls.fresh, 1, 'and it re-probed FRESH');
  assert.equal(service.calls.verified, 1, 'a granted fresh probe writes the ledger');
  assert.equal(marks.length, 1, 'and republishes the owning machine set');
  assert.deepEqual(permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW }), [],
    'the next producer round has no item for the row');
});

test('the request maps denied / app_not_running / unavailable / still_missing from the fresh probe', async () => {
  const cases = [
    [{ requestResult: { ok: false, status: 'denied' }, afterRows: [automationRow('denied')] },
      { ok: true, state: 'denied', status: 'denied', helperStatus: 'denied' }],
    [{ requestResult: { ok: false, status: 'unknown', error: 'app_not_running' }, afterRows: [automationRow('not_determined')] },
      { ok: true, state: 'app_not_running', status: 'not_determined', helperStatus: 'unknown', error: 'app_not_running' }],
    [{ requestResult: { ok: false, status: 'unavailable', error: 'helper_missing' }, afterRows: [automationRow('unavailable')] },
      { ok: true, state: 'unavailable', status: 'unavailable', helperStatus: 'unavailable', error: 'helper_missing' }],
    [{ requestResult: { ok: false, status: 'not_determined' }, afterRows: [automationRow('not_determined')] },
      { ok: true, state: 'still_missing', status: 'not_determined', helperStatus: 'not_determined' }],
  ];
  for (const [opts, expected] of cases) {
    const service = automationService(opts);
    const answer = await permissions.createPermissionDecider({ permissionsService: service })({ item: automationItem(), decision: 'request' });
    assert.equal(answer.status, 200, JSON.stringify(expected));
    assert.ok(Number.isFinite(answer.payload.ms), `${JSON.stringify(expected)}: ms is the one payload field a fixture cannot pin`);
    assert.deepEqual({ ...answer.payload, ms: null }, { ...expected, ms: null }, JSON.stringify(expected));
    assert.equal(service.calls.verified, 0, 'nothing is written to the ledger unless the probe read granted');
  }
});

test('a request that throws is a 502 request_failed, never a throw, and republishes nothing', async () => {
  const service = automationService();
  service.request = async () => { throw new Error('helper exploded'); };
  const marks = [];
  const warn = console.warn; console.warn = () => {};
  try {
    assert.deepEqual(await permissions.createPermissionDecider({ permissionsService: service, markDirty: () => marks.push(1) })({ item: automationItem(), decision: 'request' }),
      { status: 502, payload: { ok: false, error: 'request_failed' } });
  } finally { console.warn = warn; }
  assert.equal(marks.length, 0);
});

test('request on a non-Automation row or a service without request() is 400 not_decidable and calls nothing', async () => {
  const requests = [];
  const service = serviceFor(snapshotValue({ rows: [automationRow('not_determined')] }), {
    request: async (rowId) => { requests.push(rowId); return { ok: true, status: 'granted' }; },
  });
  const decide = permissions.createPermissionDecider({ permissionsService: service });
  for (const rowId of ['fda', 'screen', 'calendars']) {
    assert.deepEqual(await decide({ item: permItem({ ref: { rowId } }), decision: 'request' }),
      { status: 400, payload: { ok: false, error: 'not_decidable' } }, rowId);
  }
  assert.deepEqual(requests, [], 'nothing was requested for a non-Automation row');
  // A service with NO request() at all is still 400, never a 5xx and never a call.
  const bare = serviceFor(snapshotValue());
  assert.deepEqual(await permissions.createPermissionDecider({ permissionsService: bare })({ item: automationItem(), decision: 'request' }),
    { status: 400, payload: { ok: false, error: 'not_decidable' } });
});

test('check still calls snapshot({fresh:true}) and maps granted / still_missing', async () => {
  const service = serviceFor(snapshotValue({ rows: [row({ status: 'granted' })] }));
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => {} });
  assert.deepEqual(await decide({ item: permItem(), decision: 'check' }),
    { status: 200, payload: { ok: true, state: 'granted', status: 'granted' } });
  assert.equal(service.calls.fresh, 1, 'check IS a fresh probe');
});

// -------------------------------------------------------------------------------------------
// Through the REAL decider (the wiring: one branch in _decideLocalAsk)
// -------------------------------------------------------------------------------------------

function deciderFor({ service, asks = [], overrides = {} } = {}) {
  const calls = { forwarded: [], dismissed: [], markDirty: 0 };
  const decider = createOwnerAskDecider({
    selfInstanceId: () => MACHINE,
    ownerAuthOf: () => ({ ok: true, client: 'browser:cors' }),
    localSnapshot: () => ({ machine: MACHINE, asks }),
    merged: () => ({ at: 0, machines: [], asks: [] }),
    catalog: { resolveForwardTarget: () => ({ ok: false, status: 503, body: { code: 'machine_unreachable' } }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'opened' }) };
    },
    mintOwnerAssert: () => 'assert-1',
    dismissAsk: (id, fingerprint, sessionId) => calls.dismissed.push({ id, fingerprint, sessionId }),
    permissionsService: service,
    markDirty: () => { calls.markDirty += 1; },
    ...overrides,
  });
  return { decider, calls };
}

test('(wiring): a local permission item reaches the branch for open/check/dismiss', async () => {
  const service = serviceFor(snapshotValue({ rows: [row({ status: 'granted' })] }));
  const item = permItem();
  const { decider, calls } = deciderFor({ service, asks: [item] });

  const opened = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'open' } });
  assert.equal(opened.status, 200);
  assert.equal(opened.payload.state, 'opened');
  assert.deepEqual(service.calls.opened, ['fda']);

  const checked = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'check' } });
  assert.equal(checked.payload.state, 'granted');
  assert.equal(calls.markDirty, 1, 'a check republishes through the injected markDirty');

  const dismissed = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'dismiss' } });
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.payload.state, 'dismissed', 'dismiss is handled before the permission branch');
  assert.deepEqual(calls.dismissed, [{ id: item.id, fingerprint: '', sessionId: '' }]);

  for (const decision of ['allow', 'deny']) {
    const answer = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision } });
    assert.equal(answer.status, 400, decision);
    assert.equal(answer.payload.error, 'not_decidable');
  }
  const choose = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'choose', value: '1' } });
  assert.equal(choose.status, 400);
  assert.equal(choose.payload.error, 'not_decidable');
});

// -------------------------------------------------------------------------------------------
// SECURITY — `open`/`check` belong to the permission kind ALONE
//
// `validateDecideBody` accepts open/check for EVERY kind (they are legitimate permission verbs), so the
// guard must live on the kind branch. Without it, `_decideApproval`'s `decision === 'deny' ? 'deny' : 'allow'`
// reads an `open` on an approval item as APPROVE, and `_decideAccess`'s non-deny path GRANTS access.
// -------------------------------------------------------------------------------------------

test('SECURITY: open/check on an approval or an access item is 400 not_decidable — never an approve or a grant', async () => {
  const service = serviceFor(snapshotValue());
  const approvalItem = {
    id: 'approval:req-1', kind: 'approval', machine: MACHINE, machineName: MACHINE_NAME,
    sessionId: 'sess-1', sessionLabel: 'lead', title: 'Run it?', detail: 'd',
    createdAt: 1, expiresAt: null, dismissible: true, actions: ['open'],
    ref: { approvalId: 'appr-1', attentionKind: 'approval' },
  };
  // The SECOND approval sub-path: a `pending_review` is answered through `resolveHuman`, not the executor.
  const pendingReviewItem = Object.assign({}, approvalItem, {
    id: 'approval:req-2', ref: { approvalId: 'appr-2', attentionKind: 'pending_review' },
  });
  const accessItem = {
    id: 'access:0a1b2c3d-1111-4222-8333-000000000001', kind: 'access', machine: MACHINE, machineName: MACHINE_NAME,
    sessionId: 'sess-1', sessionLabel: '', title: 'Allow read', detail: 'd',
    createdAt: 2, expiresAt: null, dismissible: true, actions: ['open'],
    ref: { pendingId: 'pending-1', callerMachine: MACHINE, callerSessionId: 'sess-1', tier: 'read', doorAsk: false },
  };
  const spied = { execute: 0, resolveHuman: 0, grantGrants: 0, denyPending: 0 };
  const { decider } = deciderFor({
    service,
    asks: [approvalItem, pendingReviewItem, accessItem],
    overrides: {
      execute: async () => { spied.execute += 1; return { ok: true, state: 'resolved' }; },
      resolveHuman: async () => { spied.resolveHuman += 1; return { ok: true, state: 'resolved' }; },
      grantGrants: async () => { spied.grantGrants += 1; return {}; },
      denyPending: () => { spied.denyPending += 1; return true; },
    },
  });

  for (const item of [approvalItem, pendingReviewItem, accessItem]) {
    // `request` joins `open`/`check` in the same guard — it is a
    // permission-kind verb, so on any other kind it is refused before the verb branches below can read it.
    for (const decision of ['open', 'check', 'request']) {
      const answer = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision } });
      assert.equal(answer.status, 400, `${item.kind} + ${decision} must be refused`);
      assert.deepEqual(answer.payload, { ok: false, error: 'not_decidable' }, `${item.kind} + ${decision}`);
    }
  }
  assert.deepEqual(spied, { execute: 0, resolveHuman: 0, grantGrants: 0, denyPending: 0 },
    'no approval was approved, no pending_review resolved, and no access granted');
});

test('`request` on the remaining non-permission kinds is 400 not_decidable, and nothing runs', async () => {
  // The three kinds the test above does not carry (grant/question/choice) plus machine_join, whose
  // own branch answers non-allow/deny with the same refusal. Every one must refuse `request` unrun.
  const service = serviceFor(snapshotValue());
  const items = [
    { id: 'grant:g-1', kind: 'grant', machine: MACHINE, machineName: MACHINE_NAME, sessionId: '', sessionLabel: '', title: 'g', detail: '', createdAt: 5, expiresAt: null, dismissible: true, actions: [], ref: { grantId: 'g-1' } },
    { id: 'question:q-1', kind: 'question', machine: MACHINE, machineName: MACHINE_NAME, sessionId: '', sessionLabel: '', title: 'q', detail: '', createdAt: 6, expiresAt: null, dismissible: true, actions: [], ref: { questionId: 'q-1' } },
    { id: 'choice:sess-1', kind: 'choice', machine: MACHINE, machineName: MACHINE_NAME, sessionId: '', sessionLabel: '', title: 'c', detail: '', createdAt: 7, expiresAt: null, dismissible: true, actions: [], ref: {} },
    { id: 'machine_join:mj-1', kind: 'machine_join', machine: MACHINE, machineName: MACHINE_NAME, sessionId: '', sessionLabel: '', title: 'j', detail: '', createdAt: 8, expiresAt: null, dismissible: true, actions: [], ref: { requestId: 'mj-1' } },
  ];
  const spied = { execute: 0, grantGrants: 0, approve: 0, deny: 0 };
  const { decider, calls } = deciderFor({
    service, asks: items,
    overrides: {
      execute: async () => { spied.execute += 1; return { ok: true, state: 'resolved' }; },
      grantGrants: async () => { spied.grantGrants += 1; return {}; },
      machineJoin: { approve: async () => { spied.approve += 1; return {}; }, deny: async () => { spied.deny += 1; return {}; } },
    },
  });
  for (const item of items) {
    const answer = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'request' } });
    assert.equal(answer.status, 400, item.kind);
    assert.deepEqual(answer.payload, { ok: false, error: 'not_decidable' }, item.kind);
  }
  assert.equal(calls.forwarded.length, 0, 'nothing was forwarded');
  assert.deepEqual(spied, { execute: 0, grantGrants: 0, approve: 0, deny: 0 },
    'no executor, grant or machine-join approve/deny ran for a request');
});

test('SECURITY: the same guard is at `_decideLocalAsk` — allow/deny/choose still reach their own branches untouched', async () => {
  // A control: the guard must not swallow the REAL verbs. `dismiss` on the approval still resolves,
  // and `allow` on the approval still reaches the executor (200), proving `open`/`check` alone changed.
  const service = serviceFor(snapshotValue());
  const item = {
    id: 'approval:req-3', kind: 'approval', machine: MACHINE, machineName: MACHINE_NAME,
    sessionId: 'sess-3', sessionLabel: 'lead', title: 'Run it?', detail: 'd',
    createdAt: 3, expiresAt: null, dismissible: true, actions: ['open', 'dismiss'],
    ref: { approvalId: 'appr-3', attentionKind: 'approval' },
  };
  const spied = { execute: 0 };
  const { decider, calls } = deciderFor({
    service, asks: [item],
    overrides: { execute: async () => { spied.execute += 1; return { ok: true, state: 'resolved' }; } },
  });
  const allowed = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'allow' } });
  assert.equal(allowed.status, 200, 'allow still resolves an approval');
  assert.equal(spied.execute, 1, 'the executor ran for a real allow');
  const dismissed = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'dismiss' } });
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.payload.state, 'dismissed', 'dismiss is still handled ahead of the guard');
  assert.equal(calls.dismissed.length, 1);
});

test('probe (unlisted shapes): case/whitespace verb variants normalise into the same refusal, and a REMOTE open never acts here', async () => {
  const service = serviceFor(snapshotValue());
  const item = {
    id: 'approval:req-4', kind: 'approval', machine: MACHINE, machineName: MACHINE_NAME,
    sessionId: 'sess-4', sessionLabel: '', title: 't', detail: 'd',
    createdAt: 4, expiresAt: null, dismissible: true, actions: ['open'], ref: { approvalId: 'appr-4' },
  };
  const spied = { execute: 0, grantGrants: 0 };
  // `_decideAdmitted` lower-cases the decision and `_text` trims it, so 'OPEN', 'Check' and '  open  '
  // all arrive at the guard as `open`/`check` — none may slip past into `_decideApproval`/`_decideAccess`.
  const { decider: local } = deciderFor({
    service, asks: [item],
    overrides: {
      execute: async () => { spied.execute += 1; return { ok: true, state: 'resolved' }; },
      grantGrants: async () => { spied.grantGrants += 1; return {}; },
    },
  });
  for (const raw of ['OPEN', 'Check', '  open  ']) {
    const answer = await local.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: raw } });
    assert.equal(answer.status, 400, JSON.stringify(raw));
    assert.equal(answer.payload.error, 'not_decidable', JSON.stringify(raw));
  }
  assert.equal(spied.execute, 0, 'no case variant approved the approval');
  assert.equal(spied.grantGrants, 0, 'no case variant granted access');

  // A body naming ANOTHER machine is forwarded verbatim (the owning box decides); THIS box must still
  // not execute it. On an old box the body dies at `validateDecideBody` (400 invalid_decision); on a
  // current box at the same guard. Either way: no local action.
  const { decider: remote, calls: remoteCalls } = deciderFor({
    service, asks: [],
    overrides: {
      execute: async () => { spied.execute += 1; return { ok: true, state: 'resolved' }; },
      catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'box-gamma', machine: { instanceId: OTHER, url: 'http://box-gamma.test' }, proxy: {} }) },
    },
  });
  const forwarded = await remote.decide({ req: REQ, body: { machine: OTHER, id: item.id, decision: 'open' } });
  assert.equal(forwarded.status, 200);
  assert.equal(remoteCalls.forwarded.length, 1, 'forwarded to the owning box');
  assert.equal(spied.execute, 0, 'this box never approves a remote open');
  assert.equal(spied.grantGrants, 0, 'this box never grants a remote open');
});

test('a decide naming ANOTHER machine forwards it; nothing opens locally', async () => {
  const service = serviceFor(snapshotValue());
  const { decider, calls } = deciderFor({
    service, asks: [],
    overrides: {
      catalog: {
        resolveForwardTarget: () => ({ ok: true, machineName: 'box-gamma', machine: { instanceId: OTHER, url: 'http://box-gamma.test' }, proxy: {} }),
      },
    },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: OTHER, id: `permission:fda:${FP}`, decision: 'open' } });
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.state, 'opened');
  assert.equal(calls.forwarded.length, 1, 'forwarded to the owning machine');
  const sent = calls.forwarded[0];
  assert.equal(sent.machine.instanceId, OTHER);
  assert.equal(sent.pathname, '/api/owner-asks/decide');
  assert.equal(JSON.parse(sent.body).decision, 'open');
  assert.deepEqual(service.calls.opened, [], 'this machine never opens the pane for another box');
});

// -------------------------------------------------------------------------------------------
// The HUB merge — a box's own frame carrying a permission item surfaces for that machine
// -------------------------------------------------------------------------------------------

test('hub merge: a permission item framed by a box shows for that machine', () => {
  const item = permItem();
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self-hub',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => NOW,
    log: () => {},
  });
  assert.equal(hub.noteFrame(MACHINE, {
    type: 'owner-asks', machine: MACHINE, machineName: MACHINE_NAME, bootId: 'boot-1', seq: 1, at: NOW, asks: [item], truncated: false,
  }), true);

  const merged = hub.merged();
  assert.equal(merged.asks.length, 1);
  assert.equal(merged.asks[0].id, item.id);
  assert.equal(merged.asks[0].kind, 'permission');
  assert.deepEqual(merged.asks[0].actions, ['open', 'check', 'dismiss']);
  assert.equal(merged.machines[0].machine, MACHINE);
  assert.equal(merged.machines[0].machineName, MACHINE_NAME);
});

test('a box frame carrying the new ref keys keeps them verbatim in merged()', () => {
  // The hub is the transport: the coordinator reads these keys off merged() with no new relay op.
  const ref = {
    rowId: 'fda', status: 'denied', identityKind: 'path', identityPath: '/Users/x/.memda/notarized-node/bin/node',
    clientId: '/Users/x/.memda/notarized-node/bin/node', fingerprint: FP, paneUrls: [],
    designatedRequirement: 'identifier "node" and anchor apple generic', tier: 1,
    hardwareUuid: 'A1B2C3D4-0000-1111-2222-333344445555', mdmEnrolled: true, pppc: 'eligible',
  };
  const item = permItem({ ref });
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self-hub',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => NOW,
    log: () => {},
  });
  assert.equal(hub.noteFrame(MACHINE, {
    type: 'owner-asks', machine: MACHINE, machineName: MACHINE_NAME, bootId: 'boot-1', seq: 1, at: NOW, asks: [item], truncated: false,
  }), true);

  const merged = hub.merged();
  assert.equal(merged.asks.length, 1);
  assert.deepEqual(merged.asks[0].ref, ref, 'every ref key survives the hub merge');
  assert.equal(merged.asks[0].ref.pppc, 'eligible');
  assert.equal(merged.asks[0].ref.mdmEnrolled, true);
  assert.equal(JSON.stringify(merged).includes('://'), false, 'no URL is fabricated by the merge');
});

// -------------------------------------------------------------------------------------------
// Probes — three unlisted shapes: broken rows, a blank ref, and hostile text
// -------------------------------------------------------------------------------------------

test('probe: a non-array rows list, a blank ref and hostile text never throw and stay bounded', async () => {
  assert.deepEqual(permissions.permissionAsks({
    service: serviceFor(snapshotValue({ rows: 'nope' })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  }), [], 'rows that is not an array contributes nothing');

  const hostile = permissions.permissionAsks({
    service: serviceFor(snapshotValue({ rows: [row({ label: '<img src=x onerror=alert(1)>' })] })),
    machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });
  assert.ok(hostile[0].title.includes('<img src=x onerror=alert(1)>'), 'carried as plain text and escaped by the renderer');

  const decide = permissions.createPermissionDecider({ permissionsService: serviceFor(snapshotValue()) });
  const blank = await decide({ item: { kind: 'permission', machine: MACHINE }, decision: 'check' });
  assert.equal(blank.status, 200);
  assert.equal(blank.payload.status, 'unknown', 'an item with no ref resolves no row');

  const empty = await permissions.createPermissionDecider()({ item: permItem(), decision: 'check' });
  assert.deepEqual(empty, { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } }, 'a decider with no service');
});

// -------------------------------------------------------------------------------------------
// `createdAt` is a REAL first-sighting time, never the epoch 0 the renderer read as ~20793d
// -------------------------------------------------------------------------------------------

test('createdAt is the wall clock of the first sighting, stable while the id stays missing', () => {
  let clock = NOW;
  const service = serviceFor(snapshotValue());
  const now = () => clock;
  const first = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now });
  assert.equal(first.length, 1);
  assert.equal(first[0].createdAt, NOW, 'the first sighting stamps now()');
  assert.ok(first[0].createdAt > 0, 'never the epoch 0 the renderer read as ~20793 days');

  clock = NOW + 30000;
  const second = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now });
  assert.equal(second[0].createdAt, NOW, 'unchanged while the id keeps being emitted');

  // A new identity fingerprint is a new id — its own first sighting.
  service.value = snapshotValue({ identity: { kind: 'bundle', path: '/Applications/Memda.app', clientId: 'com.memda.app', fingerprint: 'ffff9999' } });
  clock = NOW + 45000;
  const third = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now });
  assert.equal(third[0].createdAt, NOW + 45000, 'a new id is a fresh sighting');
});

test('a fresh service starts fresh, and an id the service stops emitting is forgotten', () => {
  const service = serviceFor(snapshotValue());
  assert.equal(permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW })[0].createdAt, NOW);

  // Boundedness: while the id is not emitted it is pruned, so its return is a NEW sighting.
  service.value = snapshotValue({ rows: [] });
  assert.deepEqual(permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW + 1000 }), []);
  service.value = snapshotValue();
  assert.equal(permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW + 2000 })[0].createdAt, NOW + 2000,
    'the id was pruned while missing, so its reappearance is a fresh sighting');

  // A DIFFERENT service object never inherits the first one's map (WeakMap keyed by service).
  const fresh = permissions.permissionAsks({ service: serviceFor(snapshotValue()), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW + 500000 });
  assert.equal(fresh[0].createdAt, NOW + 500000, 'a fresh service starts fresh');
});

// -------------------------------------------------------------------------------------------
// Copy integrity across EVERY registry row × bundle / path / empty-path identity
// -------------------------------------------------------------------------------------------

const REGISTRY = macosPermissions.PERMISSIONS;
const REGISTRY_ROWS = REGISTRY.map((p) => ({ id: p.id, label: p.label, status: 'denied', required: true, unlocks: p.unlocks, paneUrls: p.paneUrls }));
const automationIds = new Set(Object.keys(permissions.AUTOMATION_ROWS));

test('no empty interpolation in any title or detail, for every registry row and identity shape', () => {
  const identities = [
    { kind: 'bundle', path: '/Users/x/Applications/Memda.app', clientId: 'com.memda.app', fingerprint: 'b1' },
    { kind: 'path', path: '/Users/x/.memda/notarized-node/bin/node', clientId: '/Users/x/.memda/notarized-node/bin/node', fingerprint: 'p1' },
    { kind: 'path', path: '', clientId: '', fingerprint: 'p0' },
  ];
  assert.ok(REGISTRY.length >= 5, 'the registry really has rows to sweep');
  for (const identity of identities) {
    const service = serviceFor(snapshotValue({ identity, rows: REGISTRY_ROWS }));
    const items = permissions.permissionAsks({ service, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
    assert.equal(items.length, REGISTRY.length, `every required+denied row asks (${identity.kind})`);
    for (const item of items) {
      for (const field of [item.title, item.detail]) {
        assert.ok(!field.includes('  '), `double space in ${JSON.stringify(field)}`);
        assert.ok(!field.includes('undefined'), `'undefined' in ${JSON.stringify(field)}`);
        assert.ok(!field.includes('null'), `'null' in ${JSON.stringify(field)}`);
        assert.ok(!field.includes(' ()'), `' ()' in ${JSON.stringify(field)}`);
        assert.ok(!field.includes('with  '), `'with  ' in ${JSON.stringify(field)}`);
      }
      // An Automation row's copy names its own Automation pane row and
      // never the generic "switch it on in System Settings … grant it." sentence; every other row keeps
      // that trailing sentence byte for byte.
      if (automationIds.has(item.ref.rowId)) {
        assert.ok(/In System Settings › Privacy & Security › Automation › .+, switch (Messages|Calendar|Reminders) on\.$/.test(item.detail),
          `an Automation row names its Automation pane row: ${JSON.stringify(item.detail)}`);
      } else {
        assert.ok(item.detail.endsWith('grant it.'), `detail must end with the trailing sentence: ${JSON.stringify(item.detail)}`);
      }
      assert.ok(item.createdAt > 0, 'and every item still carries a real createdAt');
    }
    if (identity.kind === 'bundle') {
      for (const item of items) {
        const source = REGISTRY_ROWS.find((r) => r.id === item.ref.rowId);
        assert.ok(item.detail.includes(source.unlocks), 'a bundle identity carries the registry unlocks verbatim');
      }
    }
  }

  // The longest registry copy (fda, ~390 chars) survives intact — the 200-char cap is gone.
  const fda = REGISTRY.find((p) => p.id === 'fda');
  assert.ok(fda.unlocks.length > 200, 'the fda copy is longer than the old 200-char cap');
  const bundleItems = permissions.permissionAsks({
    service: serviceFor(snapshotValue({ rows: [{ id: 'fda', label: fda.label, status: 'denied', required: true, unlocks: fda.unlocks, paneUrls: [] }] })),
    machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });
  assert.ok(bundleItems[0].detail.includes(fda.unlocks), 'the whole fda copy is present, not cut at 200');
});

// -------------------------------------------------------------------------------------------
// A path identity names the BINARY (never the Memda prose), with its exact path
// -------------------------------------------------------------------------------------------

test('a path identity names the binary and its path in title and body, and never says Memda', () => {
  // The observed notarized-node box identity (names faked): kind `path`, the binary is named "node".
  const identity = {
    kind: 'path', clientId: '/Users/x/.memda/notarized-node/bin/node',
    path: '/Users/x/.memda/notarized-node/bin/node', tier: 2, fingerprint: '4558d1ddf0cfdd8d',
  };
  const fda = REGISTRY.find((p) => p.id === 'fda');
  const rows = [{ id: 'fda', label: fda.label, status: 'denied', required: true, unlocks: fda.unlocks, paneUrls: fda.paneUrls }];
  const [item] = permissions.permissionAsks({ service: serviceFor(snapshotValue({ identity, rows })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });

  assert.equal(item.title, `Turn on Full Disk Access for node on ${MACHINE_NAME}`);
  assert.ok(item.detail.includes('/Users/x/.memda/notarized-node/bin/node'), 'names the exact binary path');
  assert.ok(item.detail.includes('node'), 'names the binary');
  assert.ok(item.detail.includes('In System Settings > Privacy & Security > Full Disk Access'), 'the pane is the row label');
  assert.doesNotMatch(item.detail, /\bMemda\b/, 'the Memda-specific unlocks copy is NOT used for a path identity');
  assert.ok(!item.detail.includes(fda.unlocks), 'and the whole unlocks copy is absent');
  assert.ok(item.detail.endsWith('grant it.'));

  // Empty path: the parenthetical and the Cmd-Shift-G clause are omitted, never a dangling slot.
  const [empty] = permissions.permissionAsks({
    service: serviceFor(snapshotValue({ identity: { kind: 'path', path: '', clientId: '', fingerprint: 'p0' }, rows })),
    machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  });
  assert.match(empty.title, /for this app on /);
  assert.ok(!empty.detail.includes('Cmd-Shift-G'), 'no Cmd-Shift-G clause without a path');
  assert.ok(!empty.detail.includes('()'), 'no empty parenthetical');
});

test('probe (unlisted shapes): a missing identity, an undefined/null/non-string path never interpolate an empty slot', () => {
  const shapes = [
    { identity: {}, rows: [row()] }, // no identity fields at all
    { identity: { kind: 'path' }, rows: [row()] }, // path undefined
    { identity: { kind: 'path', path: 123 }, rows: [row()] }, // path not a string
    { identity: { kind: 'bundle', path: null }, rows: [row()] }, // null path, bundle identity
  ];
  for (const { identity, rows } of shapes) {
    const items = permissions.permissionAsks({ service: serviceFor(snapshotValue({ identity, rows })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
    assert.equal(items.length, 1, JSON.stringify(identity));
    assert.ok(items[0].createdAt > 0, 'a real createdAt even for an odd identity');
    for (const field of [items[0].title, items[0].detail]) {
      assert.ok(!field.includes('  '), `double space: ${JSON.stringify(field)}`);
      assert.ok(!field.includes('undefined'), `undefined: ${JSON.stringify(field)}`);
      assert.ok(!field.includes('null'), `null: ${JSON.stringify(field)}`);
      assert.ok(!field.includes(' ()'), `empty paren: ${JSON.stringify(field)}`);
    }
    assert.ok(items[0].detail.endsWith('grant it.'), `ends with the trailing sentence: ${JSON.stringify(items[0].detail)}`);
  }
});

// ===========================================================================================
// The need EVIDENCE on the card, the per-Mac DECLINE that silences it, and the one quiet line.
// ===========================================================================================

const NEED_IMESSAGE = "Memda's Messages reader is on, and macOS blocks it from ~/Library/Messages.";

test('the card body LEADS with "Needed because: …" naming the evidence, once per need', () => {
  const rows = [row({
    required: true, status: 'denied',
    needs: [
      { kind: 'imessage', text: NEED_IMESSAGE },
      { kind: 'network_sessions', text: '2 session(s) work in folders on a network or cloud drive (e.g. ~/Library/CloudStorage/Dropbox/…).' },
    ],
  })];
  const [item] = permissions.permissionAsks({ service: serviceFor(snapshotValue({ rows })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.ok(item.detail.startsWith('Needed because: '), item.detail);
  assert.ok(item.detail.includes(NEED_IMESSAGE), 'the Messages sentence is there verbatim');
  assert.ok(item.detail.includes('2 session(s) work in folders on a network or cloud drive'), 'and the network sentence');
  assert.ok(item.detail.includes('A person must switch it on in System Settings'), 'and the action the row always carried');
  assert.equal(item.detail.indexOf('Needed because'), 0, 'the evidence leads the body, it is not appended');
  assert.ok(!item.detail.includes('  '), 'the join is a single space');
});

test('a row with no needs keeps its EXACT earlier copy (no "Needed because:")', () => {
  const [item] = permissions.permissionAsks({ service: serviceFor(snapshotValue()), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(item.detail, `Reads files in other apps. A person must switch it on in System Settings on ${MACHINE_NAME}, or a device-management profile can grant it.`);
  assert.doesNotMatch(item.detail, /Needed because/);
});

test('a declined row asks nothing; a NEW need kind is new evidence and raises it again', () => {
  const covered = row({ needs: [{ kind: 'imessage', text: NEED_IMESSAGE }], declined: { at: 't0', needKinds: ['imessage'] } });
  assert.deepEqual(permissions.permissionAsks({
    service: serviceFor(snapshotValue({ rows: [covered] })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  }), [], 'every current need kind was declined, so the ask stays shut');

  const grown = row({
    needs: [{ kind: 'imessage', text: NEED_IMESSAGE }, { kind: 'network_sessions', text: '1 session(s) work in folders on a network or cloud drive.' }],
    declined: { at: 't0', needKinds: ['imessage'] },
  });
  const raised = permissions.permissionAsks({ service: serviceFor(snapshotValue({ rows: [grown] })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
  assert.equal(raised.length, 1, 'the need kind the decline never saw re-raises the ask');

  // A row with NO needs and a decline (or a garbage decline) is still suppressed — nothing new to see.
  const emptyDeclined = row({ declined: { at: 't0', needKinds: [] } });
  assert.deepEqual(permissions.permissionAsks({
    service: serviceFor(snapshotValue({ rows: [emptyDeclined] })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  }), []);
  const garbage = row({ declined: 'nope' });
  assert.equal(permissions.permissionAsks({
    service: serviceFor(snapshotValue({ rows: [garbage] })), machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW,
  }).length, 1, 'a corrupt decline is never evidence of a decline');
});

test('permissionNotes is ONE quiet line per declined row — same payload, never an ask', () => {
  const value = snapshotValue({
    rows: [
      row({ id: 'fda', status: 'denied', required: true, declined: { at: 't0', needKinds: ['imessage'] } }),
      row({ id: 'screen', status: 'denied', required: false, declined: { at: 't0', needKinds: [] } }),
      row({ id: 'calendars', status: 'granted', required: true, declined: { at: 't0', needKinds: ['imessage'] } }),
    ],
  });
  const service = serviceFor(value);
  const notes = permissions.permissionNotes({ service, machine: MACHINE });
  assert.equal(notes.length, 2, 'one per declined row that is NOT granted');
  assert.deepEqual(notes[0], { machine: MACHINE, rowId: 'fda', text: permissions.PERMISSION_NOTE_TEXT });
  assert.deepEqual(notes[1], { machine: MACHINE, rowId: 'screen', text: permissions.PERMISSION_NOTE_TEXT });
  assert.equal(permissions.PERMISSION_NOTE_TEXT, 'Messages history and network-drive sessions are not read on this Mac (no Full Disk Access)');
  // The note carries no ask shape at all: no id/kind/actions/ref — the surfaces that render ASKS cannot
  // pick one up by accident.
  for (const note of notes) {
    assert.deepEqual(Object.keys(note).sort(), ['machine', 'rowId', 'text']);
    assert.equal(note.kind, undefined);
    assert.equal(note.actions, undefined);
  }
  // Off macOS, with no snapshot, or with no service: no notes (and no throw).
  assert.deepEqual(permissions.permissionNotes({ service: serviceFor(snapshotValue({ platform: 'linux' })), machine: MACHINE }), []);
  assert.deepEqual(permissions.permissionNotes({ service: null, machine: MACHINE }), []);
  assert.deepEqual(permissions.permissionNotes({ service: serviceFor(null), machine: MACHINE }), []);
  assert.deepEqual(permissions.permissionNotes({}), []);
});

test('the hub carries a declined machine’s quiet line on its machine entry — and no ask', () => {
  const hub = createOwnerAskHub({
    selfInstanceId: () => MACHINE,
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => NOW,
    log: () => {},
    // The box's own reader: the same `permissionNotes` payload its frame would carry.
    permissionNotesFor: (machine) => permissions.permissionNotes({
      service: serviceFor(snapshotValue({ rows: [row({ declined: { at: 't0', needKinds: ['imessage'] } })] })),
      machine,
    }),
  });
  assert.equal(hub.noteFrame(OTHER, {
    type: 'owner-asks', machine: OTHER, machineName: 'box-gamma', bootId: 'b', seq: 1, at: NOW, asks: [], truncated: false,
  }), true);
  const merged = hub.merged();
  const entry = merged.machines.find((m) => m.machine === OTHER);
  assert.deepEqual(entry.permissionNotes, [{ machine: OTHER, rowId: 'fda', text: permissions.PERMISSION_NOTE_TEXT }]);
  assert.deepEqual(merged.asks, [], 'the quiet line is NOT an ask — nothing appears in the inbox');
  // A hub with no reader (an earlier boot) keeps the exact shape it had: no key at all.
  const bare = createOwnerAskHub({
    selfInstanceId: () => MACHINE, localSnapshot: () => null, catalogRows: () => [],
    broadcastToBrowsers: () => {}, now: () => NOW, log: () => {},
  });
  bare.noteFrame(OTHER, { type: 'owner-asks', machine: OTHER, machineName: 'box-gamma', bootId: 'b', seq: 1, at: NOW, asks: [], truncated: false });
  assert.equal('permissionNotes' in bare.merged().machines.find((m) => m.machine === OTHER), false);
});

test('a frame that carries permissionNotes keeps them, deduped against the reader', () => {
  const note = { machine: OTHER, rowId: 'fda', text: permissions.PERMISSION_NOTE_TEXT };
  const hub = createOwnerAskHub({
    selfInstanceId: () => MACHINE, localSnapshot: () => null, catalogRows: () => [],
    broadcastToBrowsers: () => {}, now: () => NOW, log: () => {},
    permissionNotesFor: () => [{ ...note }],
  });
  hub.noteFrame(OTHER, {
    type: 'owner-asks', machine: OTHER, machineName: 'box-gamma', bootId: 'b', seq: 1, at: NOW, asks: [], truncated: false,
    permissionNotes: [note],
  });
  assert.deepEqual(hub.merged().machines.find((m) => m.machine === OTHER).permissionNotes, [note]);
  // A throwing reader leaves the frame's own note in place and never breaks merged().
  const logs = [];
  const brittle = createOwnerAskHub({
    selfInstanceId: () => MACHINE, localSnapshot: () => null, catalogRows: () => [],
    broadcastToBrowsers: () => {}, now: () => NOW, log: (line) => logs.push(line),
    permissionNotesFor: () => { throw new Error('reader boom'); },
  });
  brittle.noteFrame(OTHER, {
    type: 'owner-asks', machine: OTHER, machineName: 'box-gamma', bootId: 'b', seq: 1, at: NOW, asks: [], truncated: false,
    permissionNotes: [note],
  });
  assert.deepEqual(brittle.merged().machines.find((m) => m.machine === OTHER).permissionNotes, [note]);
  const garbage = createOwnerAskHub({
    selfInstanceId: () => MACHINE, localSnapshot: () => null, catalogRows: () => [],
    broadcastToBrowsers: () => {}, now: () => NOW, log: () => {},
    permissionNotesFor: () => 'nope',
  });
  garbage.noteFrame(OTHER, {
    type: 'owner-asks', machine: OTHER, machineName: 'box-gamma', bootId: 'b', seq: 1, at: NOW, asks: [], truncated: false,
    permissionNotes: ['x', null],
  });
  assert.equal('permissionNotes' in garbage.merged().machines.find((m) => m.machine === OTHER), false, 'only note OBJECTS survive');
});

test('the permission branch of the decider declines on the OWNING box and republishes', async () => {
  const declines = [];
  let dirty = 0;
  const service = serviceFor(snapshotValue(), {
    decline: async (rowId) => { declines.push(rowId); return { ok: true, rowId, needKinds: ['imessage'], at: 't0' }; },
  });
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => { dirty += 1; } });
  const item = permItem();

  const answer = await decide({ item, decision: 'decline' });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'declined' } });
  assert.deepEqual(declines, ['fda'], 'the row id comes off the item ref');
  assert.equal(dirty, 1, 'the owning machine republishes so every hub re-reads');
});

test('a decline that cannot be recorded is a typed failure, never a silent success', async () => {
  const item = permItem();
  // No service / a service with no decline(): 503 — the caller must not believe the ask was silenced.
  assert.deepEqual(await permissions.createPermissionDecider()({ item, decision: 'decline' }),
    { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } });
  // A refusal from the service (unknown row / no ledger) is a 400 carrying the service's own error.
  const refused = permissions.createPermissionDecider({ permissionsService: serviceFor(snapshotValue(), { decline: async () => ({ ok: false, error: 'unknown_permission' }) }) });
  assert.deepEqual(await refused({ item, decision: 'decline' }), { status: 400, payload: { ok: false, error: 'unknown_permission' } });
  const bare = permissions.createPermissionDecider({ permissionsService: serviceFor(snapshotValue(), { decline: async () => ({ ok: false }) }) });
  assert.deepEqual(await bare({ item, decision: 'decline' }), { status: 400, payload: { ok: false, error: 'decline_failed' } });
  // A THROWING decline is a 502 and never escapes.
  let dirty = 0;
  const thrown = permissions.createPermissionDecider({
    permissionsService: serviceFor(snapshotValue(), { decline: async () => { throw new Error('disk on fire'); } }),
    markDirty: () => { dirty += 1; },
  });
  assert.deepEqual(await thrown({ item, decision: 'decline' }), { status: 502, payload: { ok: false, error: 'decline_failed' } });
  assert.equal(dirty, 0, 'a failed decline republishes nothing');
});

// ===========================================================================================
// The decline is REACHABLE end to end:
// the route accepts it for a permission ask, the box's frame carries the quiet line, and the
// hub records a REMOTE machine's decline in the pool register without dialling that Mac.
// ===========================================================================================

test('`decline` is accepted for a permission ask and 400 invalid_decision for every other kind', () => {
  // The card's Dismiss posts `{machine,id,decision:'decline'}` where the id is
  // `permission:<row>:<identity-fingerprint>`. Before this change `validateDecideBody` allowed only
  // allow/deny/open/check (+choose/dismiss), so this exact body answered 400 `invalid_decision` and the
  // `decline` branch below was unreachable. The predicate is the id's own prefix, not the decision.
  assert.equal(permissions.isPermissionAskId(`permission:fda:${FP}`), true, 'a permission id is a permission id');

  // Accepted: the permission id alone.
  assert.equal(validateDecideBody({ machine: MACHINE, id: `permission:fda:${FP}`, decision: 'decline' }), null);
  // Case/whitespace: the validator lower-cases, so the card's raw verb reaches the branch either way.
  assert.equal(validateDecideBody({ machine: MACHINE, id: `permission:fda:${FP}`, decision: 'DECLINE' }), null);
  assert.equal(validateDecideBody({ machine: MACHINE, id: `permission:fda:${FP}`, decision: '  decline  ' }), null);

  // Refused, exactly as before: every non-permission id keeps its own 400. (A blank id is refused
  // one step EARLIER, by the `id_required` guard — that ordering predates this change and must not move.)
  for (const id of ['approval:req-1', 'access:0a1b2c3d-1111-4222-8333-000000000001', 'question:q-1', 'machine_join:mj-1', 'nope', '']) {
    const expected = id ? 'invalid_decision' : 'id_required';
    assert.equal(permissions.isPermissionAskId(id), false, id || '(empty id)');
    assert.deepEqual(validateDecideBody({ machine: MACHINE, id, decision: 'decline' }),
      { status: 400, payload: { ok: false, error: expected } }, `decline on ${id || '(empty id)'}`);
    assert.deepEqual(validateDecideBody({ machine: MACHINE, id, decision: 'Decline' }),
      { status: 400, payload: { ok: false, error: expected } }, `case variant on ${id || '(empty id)'}`);
  }

  // The guard is `decline`-only: the other verbs are untouched for every kind.
  assert.equal(validateDecideBody({ machine: MACHINE, id: `permission:fda:${FP}`, decision: 'open' }), null);
  assert.equal(validateDecideBody({ machine: MACHINE, id: `permission:fda:${FP}`, decision: 'allow' }), null);
  assert.equal(validateDecideBody({ machine: MACHINE, id: 'approval:req-1', decision: 'allow' }), null);
  assert.equal(validateDecideBody({ machine: MACHINE, id: 'approval:req-1', decision: 'dismiss' }), null);
});

test('the box frame carries one permissionNotes line per declined, non-granted row — absent otherwise', () => {
  const declined = serviceFor(snapshotValue({
    rows: [
      row({ id: 'fda', status: 'denied', required: true, declined: { at: 't0', needKinds: ['imessage'] } }),
      row({ id: 'screen', status: 'denied', required: false, declined: { at: 't0', needKinds: [] } }),
      row({ id: 'calendars', status: 'granted', required: true, declined: { at: 't0', needKinds: ['imessage'] } }),
    ],
  }));
  const outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => MACHINE, selfName: () => MACHINE_NAME,
    sources: { permission: () => permissions.permissionAsks({ service: declined, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW }) },
    permissionNotes: () => permissions.permissionNotes({ service: declined, machine: MACHINE }),
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, log: () => {},
  });
  try {
    const frame = outbox.snapshot();
    assert.deepEqual(frame.permissionNotes, [
      { machine: MACHINE, rowId: 'fda', text: permissions.PERMISSION_NOTE_TEXT },
      { machine: MACHINE, rowId: 'screen', text: permissions.PERMISSION_NOTE_TEXT },
    ], 'the frame carries the quiet line the hub renders; the granted row never gets one');
    assert.deepEqual(frame.asks, [], 'a declined row asks nothing — the line is its only trace');
  } finally {
    outbox.stop();
  }

  // A box with no reader (an earlier build) keeps the exact frame it had: no key at all.
  const bare = outboxFor(serviceFor(snapshotValue()));
  try {
    assert.equal('permissionNotes' in bare.snapshot(), false, 'no reader => no field');
  } finally {
    bare.stop();
  }
  // A reader that answers nothing is "no field" too — never a `permissionNotes: []` hole.
  const empty = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => MACHINE, selfName: () => MACHINE_NAME,
    sources: { permission: () => [] }, permissionNotes: () => [],
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, log: () => {},
  });
  try {
    assert.equal('permissionNotes' in empty.snapshot(), false, 'an empty reader omits the field, it does not send []');
  } finally {
    empty.stop();
  }
});

test('the hub dedupes a machine’s frame notes against its reader — one line, never two', () => {
  const note = { machine: MACHINE, rowId: 'fda', text: permissions.PERMISSION_NOTE_TEXT };
  const hub = createOwnerAskHub({
    selfInstanceId: () => MACHINE,
    // This machine's frame arrives through localSnapshot() carrying the same note AND the reader adds it.
    localSnapshot: () => ({ machine: MACHINE, machineName: MACHINE_NAME, bootId: 'b', seq: 1, at: NOW, asks: [], truncated: false, permissionNotes: [{ ...note }] }),
    catalogRows: () => [], broadcastToBrowsers: () => {}, now: () => NOW, log: () => {},
    permissionNotesFor: () => [{ ...note }],
  });
  const entry = hub.merged().machines.find((m) => m.machine === MACHINE);
  assert.deepEqual(entry.permissionNotes, [note], 'deduped by machine|rowId, not doubled');
});

test('wiring: a REMOTE decline is recorded in the register and the member is NEVER dialled', async () => {
  const recorded = [];
  const { decider, calls } = deciderFor({
    service: serviceFor(snapshotValue()), asks: [],
    overrides: { recordSyncedDecline: async (args) => { recorded.push(args); return { ok: true }; } },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: OTHER, id: `permission:fda:${FP}`, decision: 'decline', reason: 'not on the box-a' } });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'declined', machine: OTHER } });
  assert.deepEqual(recorded, [{ machine: OTHER, row: 'fda', reason: 'not on the box-a' }], 'one write, keyed by machine + row');
  assert.deepEqual(calls.forwarded, [], 'no per-decision call is made to the member — it may be offline');

  // A LOCAL decline takes the box's own ledger path and must NOT write the synced register.
  const local = deciderFor({
    service: serviceFor(snapshotValue(), { decline: async (rowId) => ({ ok: true, rowId, needKinds: ['imessage'], at: 't0' }) }),
    asks: [permItem()],
    overrides: { recordSyncedDecline: async (args) => { recorded.push(args); return { ok: true }; } },
  });
  const onBox = await local.decider.decide({ req: REQ, body: { machine: MACHINE, id: `permission:fda:${FP}`, decision: 'decline' } });
  assert.deepEqual(onBox, { status: 200, payload: { ok: true, state: 'declined' } }, 'the local branch keeps its own answer shape');
  assert.equal(recorded.length, 1, 'the local path wrote no register entry');
});

test('failure paths: an unwired seam is 503, a throw is 502, a refusal is 400, and a non-permission id never reaches it', async () => {
  // No seam wired => "not wired", the same 503 the local branch gives for an absent service.
  const bare = deciderFor({ asks: [] });
  assert.deepEqual(await bare.decider.decide({ req: REQ, body: { machine: OTHER, id: `permission:fda:${FP}`, decision: 'decline' } }),
    { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } });

  // A throwing writer never escapes the route.
  const warn = console.warn; console.warn = () => {};
  try {
    const thrown = deciderFor({ asks: [], overrides: { recordSyncedDecline: async () => { throw new Error('register on fire'); } } });
    assert.deepEqual(await thrown.decider.decide({ req: REQ, body: { machine: OTHER, id: `permission:fda:${FP}`, decision: 'decline' } }),
      { status: 502, payload: { ok: false, error: 'decline_failed' } });
  } finally { console.warn = warn; }

  // A writer refusal carries its own error code; a refusal with no code is the generic one.
  const refused = deciderFor({ asks: [], overrides: { recordSyncedDecline: async () => ({ ok: false, error: 'register_full' }) } });
  assert.deepEqual(await refused.decider.decide({ req: REQ, body: { machine: OTHER, id: `permission:fda:${FP}`, decision: 'decline' } }),
    { status: 400, payload: { ok: false, error: 'register_full' } });

  // A NON-permission id dies at validation, before the seam: nothing written, nothing dialled.
  let wrote = 0;
  const guard = deciderFor({ asks: [], overrides: { recordSyncedDecline: async () => { wrote += 1; return { ok: true }; } } });
  assert.deepEqual(await guard.decider.decide({ req: REQ, body: { machine: OTHER, id: 'approval:req-9', decision: 'decline' } }),
    { status: 400, payload: { ok: false, error: 'invalid_decision' } });
  assert.equal(wrote, 0, 'the register is never touched for a non-permission id');
  assert.deepEqual(guard.calls.forwarded, [], 'and nothing is forwarded');
});

test('probe (unlisted shapes): a bare permission id, a blank machine, and a runaway reason stay bounded', async () => {
  const recorded = [];
  const { decider } = deciderFor({ asks: [], overrides: { recordSyncedDecline: async (args) => { recorded.push(args); return { ok: true }; } } });

  // `permission:fda` (no fingerprint) is still a permission ask: the row resolves, the write proceeds.
  assert.deepEqual(await decider.decide({ req: REQ, body: { machine: OTHER, id: 'permission:fda', decision: 'decline' } }),
    { status: 200, payload: { ok: true, state: 'declined', machine: OTHER } });
  assert.equal(recorded[0].row, 'fda');

  // A reason over the 300-char cap is truncated, never rejected.
  const longReason = 'x'.repeat(1000);
  await decider.decide({ req: REQ, body: { machine: OTHER, id: `permission:screen:${FP}`, decision: 'decline', reason: longReason } });
  assert.equal(recorded[1].reason.length, permissions.DECLINE_REASON_MAX, 'bounded at 300');
  assert.equal(permissions.DECLINE_REASON_MAX, 300);

  // A machine over the 160-char id cap is truncated to the same bound the forward path uses.
  await decider.decide({ req: REQ, body: { machine: 'm'.repeat(400), id: `permission:fda:${FP}`, decision: 'decline' } });
  assert.equal(recorded[2].machine.length, 160, 'the machine id is bounded, never unbounded');

  // The prefix must LEAD the id; a later occurrence never matches…
  assert.equal(permissions.isPermissionAskId('approval:permission:fda'), false);
  // …but `_text` trims first, so surrounding whitespace still normalises into the permission shape.
  assert.equal(permissions.isPermissionAskId(' permission:fda:x'), true, 'trimmed, so whitespace does not evade the prefix');
  assert.equal(permissions.isPermissionAskId('nope'), false);
});

// The request map (probe first) carries the helper's own status + elapsed ms; every decision writes one decide line; the copy test above is the other half.
function requestMapService({ helper = { ok: true, status: 'granted' }, probe = [automationRow('granted')] } = {}) { return automationService({ requestResult: helper, afterRows: probe }); }
const DECIDE_ROW_SHAPE = /^\[owner-asks\] permission decide row=(\S+) decision=(\S+) state=(\S+) helper=(\S+) error=(\S+) ms=(\d+)$/;
async function decideOnce(service, decision, log = []) { let n = 0; // one decision on a fresh fake, on a clock that ticks 7 ms
  return { answer: await permissions.createPermissionDecider({ permissionsService: service, now: () => (n++ === 0 ? NOW : NOW + 7), log: (l) => log.push(l) })({ item: automationItem(), decision }), log };
}
// map: helper result, post-request probe rows, expected state (the last four rows probe shapes the map does not name).
test('the request map row by row (probe first), with helperStatus, ms and one decide line each', async () => {
  const map = [[{ status: 'granted' }, [automationRow('granted')], 'granted'], [{ status: 'denied' }, [automationRow('denied')], 'denied'],
    [{ status: 'unknown', error: 'app_not_running' }, [automationRow('not_determined')], 'app_not_running'],
    [{ status: 'unavailable', error: 'helper_missing' }, [automationRow('unavailable')], 'unavailable'],
    [{ status: 'unknown' }, [automationRow('not_determined')], 'no_answer'], [{ status: 'denied' }, [automationRow('not_determined')], 'no_prompt'],
    [{ status: 'osstatus_1743' }, [automationRow('not_determined')], 'no_prompt'], [{ status: 'not_determined' }, [automationRow('not_determined')], 'still_missing'],
    [{ status: 'osstatus_1743' }, [automationRow('denied')], 'denied'], [{ status: 'osstatus_9999' }, [automationRow('not_determined')], 'no_prompt'],
    [{ status: 'not_determined' }, [], 'still_missing'], [{ status: 42 }, [automationRow('not_determined')], 'still_missing'], ];
  for (const [helper, probe, state] of map) {
    const service = requestMapService({ helper, probe }); const label = `${helper.status}+${probe.length ? probe[0].status : 'no-row'}`;
    // One comparison for the payload (state, helper status, injected 7 ms delta) + the ledger rule (written ONLY for a granted probe read) + the decide line: exactly one, shaped, path-free.
    const { answer, log } = await decideOnce(service, 'request'); assert.equal(answer.status, 200, label);
    assert.deepEqual([answer.payload.state, answer.payload.helperStatus, answer.payload.ms, service.calls.verified], [state, String(helper.status), 7, state === 'granted' ? 1 : 0], label);
    assert.equal(log.length, 1, label); assert.match(log[0], DECIDE_ROW_SHAPE, label); assert.equal(log[0].includes('/'), false, `${label}: ${log[0]}`);
  }
});
// One decide line per request/open/check/decline (a refused verb writes none); a THROWING helper is still one decision (its 502 line rides along) and a THROWING logger is swallowed by the added `_logDecide`.
test('exactly one decide line per request/open/check/decline — none for a refused verb, one even when the helper throws', async () => {
  const log = []; const service = requestMapService({}); service.decline = async (rowId) => ({ ok: true, rowId });
  const decide = permissions.createPermissionDecider({ permissionsService: service, markDirty: () => {}, log: (l) => log.push(l) }); const item = automationItem();
  for (const decision of ['request', 'open', 'check', 'decline', 'allow']) await decide({ item, decision });
  assert.deepEqual(log.map((l) => /decision=(\S+)/.exec(l)[1]), ['request', 'open', 'check', 'decline'], 'one line per real verb; a refused verb logs nothing');
  assert.ok(log.every((l) => DECIDE_ROW_SHAPE.test(l) && l.includes('row=automation_messages') && !l.includes('/')), 'every line is decide-shaped, on the row, path-free');
  assert.match(log[0], /decision=request state=granted helper=granted error=- ms=\d+$/); assert.match(log[1], /state=opened helper=- error=- ms=\d+$/); assert.match(log[2], /state=granted helper=- error=- ms=\d+$/);
  const broken = automationService(); broken.request = async () => { throw new Error('helper exploded'); }; const quiet = requestMapService({}); const warn = console.warn; console.warn = () => {}; // the failing seam
  try { // and the failing logger — both must resolve: the decide line rides the 502, and the added `_logDecide` swallows it
    const { answer, log: threw } = await decideOnce(broken, 'request');
    const fine = await permissions.createPermissionDecider({ permissionsService: quiet, log: () => { throw new Error('logger down'); } })({ item, decision: 'request' });
    assert.deepEqual([answer.status, threw.length, /error=request_failed/.test(threw[0]), fine.status], [502, 1, true, 200]);
  } finally { console.warn = warn; }
});
