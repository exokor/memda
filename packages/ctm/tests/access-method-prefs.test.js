'use strict';

// @test-inputs: ../lib/access-method-prefs.js ../lib/migrations/v101-access-method-prefs.js ../lib/lan-pairing-window.js ../lib/lan-listener.js ../db.js ../db/parts/05-migrate-to.js ../lib/db-domain-tables.js ../lib/db-schema-source-files.js

// The per-box
// access-method preference store, its change ledger, and the two runtime readers it gates.
//
//   With no row, the LAN listener and mDNS behave exactly as before
//   set('lan_listener', false) stops a serving LAN listener within one reconcile; true reopens it
//   set('mdns', false) stops the advertiser while the listener keeps serving
//   Each set appends one access_method_changes row with from_json / to_json
//   outbound-only on still wins over pref=true
//
// Tier: UNIT. A real cloned temp DB (tests/helpers/temp-db.js, one initDb per file) is driven
// in-process through the db module's `dbFor` resolver — the same shape the boot hands the store
// (`S.dbModule`). The LAN listener's two seams (currentLanListeners/startLanListeners) are stubbed the
// way tests/outbound-only-listeners.test.js stubs them, so no port is ever bound, no child process is
// spawned and no real interval keeps the loop alive (close() runs in every case).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('./helpers/temp-db');
const {
  createAccessMethodPrefs, createPrefGatedAdvertiser, prefAllows, subscribeMethod, isValidMethodId, MAX_LEDGER_ROWS,
} = require('../lib/access-method-prefs');
const lanListener = require('../lib/lan-listener');
const lanWindow = require('../lib/lan-pairing-window');
const db = require(path.join(__dirname, '..', 'db.js'));

const LOOPBACK = [127, 0, 0, 1].join('.');
const ROWS = Object.freeze([{
  ip: LOOPBACK,
  port: 34567,
  url: `https://${LOOPBACK}:34567`,
  fingerprint: 'a'.repeat(64),
  spki: 'b'.repeat(64),
}]);

let dir = null;
let clock = 1_000_000;
const now = () => clock;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-access-method-prefs-'));
  tempDb.cloneDb(dir, { dbModule: db });
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function handle() {
  return db.dbFor('access_method_prefs');
}

function reset() {
  handle().exec('DELETE FROM access_method_prefs; DELETE FROM access_method_changes;');
}

function freshStore(extra = {}) {
  reset();
  return createAccessMethodPrefs({ db, now, ...extra });
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

/** Stub the two listener seams; returns { restore, starts() }. */
function stubListener() {
  const realCurrent = lanListener.currentLanListeners;
  const realStart = lanListener.startLanListeners;
  let live = [];
  let starts = 0;
  lanListener.currentLanListeners = () => live;
  lanListener.startLanListeners = async () => {
    starts += 1;
    live = ROWS.map((row) => ({ ...row }));
    return { stop: async () => { live = []; } };
  };
  return {
    starts: () => starts,
    restore() {
      lanListener.currentLanListeners = realCurrent;
      lanListener.startLanListeners = realStart;
    },
  };
}

/** A fake advertiser: counts starts/stops and remembers which advertisement is live. */
function fakeAdvertiser() {
  const log = [];
  let live = 0;
  return {
    log,
    live: () => live,
    start(rows) {
      live += 1;
      log.push(`start:${rows[0].port}`);
      return { stop() { live -= 1; log.push('stop'); } };
    },
  };
}

/** The boot wiring of server/init/06.js, with every seam a fake. */
function wiredWindow(prefs, { outboundOnly = () => false } = {}) {
  const advertiser = fakeAdvertiser();
  const gate = createPrefGatedAdvertiser({ prefs, method: 'mdns', start: advertiser.start });
  const window = lanWindow.createLanPairingWindow({
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => true,
    offersLive: () => false,
    outboundOnly,
    subscribeOutboundOnly: () => () => {},
    onServing: gate.onServing,
    onClosed: gate.onClosed,
    prefAllowsLan: () => prefAllows(prefs, 'lan_listener'),
    subscribePrefs: (fn) => subscribeMethod(prefs, 'lan_listener', fn),
    logger: { warn() {} },
  });
  return { window, gate, advertiser };
}

// ── schema ────────────────────────────────────────────────────────────────────────────────────────

test('the boot ensures catalog created both tables and the (method, at) ledger index', () => {
  const names = handle().prepare("SELECT name FROM sqlite_master WHERE name LIKE '%access_method%' AND name NOT LIKE 'sqlite_autoindex_%'").all()
    .map((row) => row.name).sort();
  assert.deepEqual(names, ['access_method_changes', 'access_method_prefs', 'idx_access_method_changes_method_at']);
});

test('method ids are validated against the closed set', () => {
  for (const id of ['outbound_only', 'tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel', 'ssh_forward:box-a.local_1']) {
    assert.equal(isValidMethodId(id), true, id);
  }
  for (const id of ['', 'LAN', 'ssh_forward:', 'ssh_forward:a b', `ssh_forward:${'x'.repeat(129)}`, 'mdns ', null, 7]) {
    assert.equal(isValidMethodId(id), false, String(id));
  }
  const prefs = freshStore();
  assert.throws(() => prefs.get('nope'), TypeError);
  assert.throws(() => prefs.set('nope', true), TypeError);
  assert.throws(() => prefs.set('mdns', 'yes'), TypeError);
  assert.throws(() => prefs.recordChange({ method: 'nope' }), TypeError);
});

// ────────────────────────────────────────────────────────────────────────────────────────────

test('with no row, get() is null and the LAN listener and mDNS behave exactly as before', async () => {
  const prefs = freshStore();
  assert.equal(prefs.get('lan_listener'), null);
  assert.equal(prefs.get('mdns'), null);
  assert.equal(prefAllows(prefs, 'lan_listener'), true, 'no row is today\'s rule');
  assert.equal(prefAllows(null, 'mdns'), true, 'no store is today\'s rule');
  assert.equal(prefAllows({ get() { throw new Error('db closed'); } }, 'mdns'), true, 'an unreadable store is today\'s rule');
  const stub = stubListener();
  const { window, advertiser } = wiredWindow(prefs);
  try {
    assert.equal((await window.reconcile()).serving, true, 'a pooled machine serves with no preference');
    assert.equal(advertiser.live(), 1, 'and advertises, as before');
    assert.deepEqual(advertiser.log, ['start:34567']);
  } finally {
    await window.close();
    stub.restore();
  }
  assert.equal(advertiser.live(), 0, 'the advertisement dies with the listener');
});

// ────────────────────────────────────────────────────────────────────────────────────────────

test('set(lan_listener, false) stops a serving listener within one reconcile; true reopens it', async () => {
  const prefs = freshStore();
  const stub = stubListener();
  const { window, advertiser } = wiredWindow(prefs);
  try {
    assert.equal((await window.reconcile()).serving, true);
    prefs.set('lan_listener', false, { by: 'owner' });
    await flush();
    assert.equal(window.state().serving, false, 'the preference change alone stopped the listener (no restart)');
    assert.equal(advertiser.live(), 0, 'mDNS followed the listener down');
    assert.equal((await window.reconcile()).serving, false, 'a later reconcile keeps it closed');

    prefs.set('lan_listener', true, { by: 'owner' });
    await flush();
    assert.equal(window.state().serving, true, 'true reopens it');
    assert.equal(advertiser.live(), 1, 'and mDNS comes back with it');
    assert.equal(stub.starts(), 2);
  } finally {
    await window.close();
    stub.restore();
  }
});

// ────────────────────────────────────────────────────────────────────────────────────────────

test('set(mdns, false) stops the advertiser while the listener keeps serving; true restarts it', async () => {
  const prefs = freshStore();
  const stub = stubListener();
  const { window, advertiser } = wiredWindow(prefs);
  try {
    await window.reconcile();
    assert.equal(advertiser.live(), 1);
    prefs.set('mdns', false);
    await flush();
    assert.equal(advertiser.live(), 0, 'the advertiser stopped');
    assert.equal(window.state().serving, true, 'the listener keeps serving');
    assert.equal(stub.starts(), 1, 'the listener was not restarted');

    prefs.set('mdns', true);
    await flush();
    assert.equal(advertiser.live(), 1, 'true restarts the advertiser from the last serving rows');
    assert.deepEqual(advertiser.log, ['start:34567', 'stop', 'start:34567']);
  } finally {
    await window.close();
    stub.restore();
  }
});

test('with mdns=false stored, a window that opens later never advertises', async () => {
  const prefs = freshStore();
  prefs.set('mdns', false);
  const stub = stubListener();
  const { window, advertiser } = wiredWindow(prefs);
  try {
    assert.equal((await window.reconcile()).serving, true);
    assert.equal(advertiser.live(), 0);
    assert.deepEqual(advertiser.log, []);
  } finally {
    await window.close();
    stub.restore();
  }
});

test('an mdns=true while the listener is closed starts nothing', () => {
  const prefs = freshStore();
  const advertiser = fakeAdvertiser();
  const gate = createPrefGatedAdvertiser({ prefs, start: advertiser.start });
  try {
    prefs.set('mdns', false);
    prefs.set('mdns', true);
    assert.deepEqual(advertiser.log, [], 'no serving rows, nothing to advertise');
  } finally {
    gate.close();
  }
});

// ── isAdvertising (deps.mdnsAdvertising) ──────────────────────────────────────────────

test('isAdvertising() reports whether the gate currently holds a live advertiser', async () => {
  const prefs = freshStore();
  const stub = stubListener();
  const { window, gate } = wiredWindow(prefs);
  try {
    assert.equal(gate.isAdvertising(), false, 'closed before the window serves');
    await window.reconcile();
    assert.equal(gate.isAdvertising(), true, 'serving with no stored false');
    prefs.set('mdns', false);
    await flush();
    assert.equal(gate.isAdvertising(), false, 'a stored false stops advertising');
    prefs.set('mdns', true);
    await flush();
    assert.equal(gate.isAdvertising(), true, 'true restarts it');
  } finally {
    await window.close();
    stub.restore();
  }
  assert.equal(gate.isAdvertising(), false, 'close() releases the advertiser');
});

// ────────────────────────────────────────────────────────────────────────────────────────────

test('each set appends one access_method_changes row with from_json / to_json', () => {
  const prefs = freshStore();
  clock = 2_000_000;
  const first = prefs.set('lan_listener', false, { by: 'owner-desktop' });
  clock = 2_000_100;
  const second = prefs.set('lan_listener', true, { by: 'owner-phone', revertDeadline: 2_060_100 });
  clock = 2_000_200;
  const third = prefs.set('lan_listener', true);

  const raw = handle().prepare('SELECT * FROM access_method_changes ORDER BY at ASC').all();
  assert.equal(raw.length, 3, 'one row per set');
  assert.deepEqual(raw.map((row) => [row.id, row.method, row.from_json, row.to_json, row.by]), [
    [first, 'lan_listener', null, '{"enabled":false}', 'owner-desktop'],
    [second, 'lan_listener', '{"enabled":false}', '{"enabled":true}', 'owner-phone'],
    [third, 'lan_listener', '{"enabled":true}', '{"enabled":true}', null],
  ]);
  assert.equal(raw[1].revert_deadline, 2_060_100);
  const pref = handle().prepare('SELECT * FROM access_method_prefs').all();
  assert.deepEqual(pref, [{ method: 'lan_listener', enabled: 1, updated_at: 2_000_200 }]);

  const listed = prefs.listChanges();
  assert.deepEqual(listed.map((row) => row.id), [third, second, first], 'newest first');
  assert.deepEqual(listed[2].from, null);
  assert.deepEqual(listed[2].to, { enabled: false });
  assert.equal(prefs.listChanges(1).length, 1);
});

test('set() carries `reverts`, so a prefs-backed rollback names the change it undoes', () => {
  const prefs = freshStore();
  clock = 6_000_000;
  const original = prefs.set('mdns', false, { by: 'owner' });
  clock = 6_000_100;
  const undo = prefs.set('mdns', true, { by: 'rollback', reverts: original });
  clock = 6_000_200;
  const forward = prefs.set('mdns', false);

  const raw = handle().prepare('SELECT * FROM access_method_changes ORDER BY at ASC').all();
  assert.deepEqual(raw.map((row) => row.reverts), [null, original, null],
    'the rollback row names the change it undoes; a forward set names nothing');
  const rows = prefs.listChanges(20);
  assert.equal(rows.find((row) => row.id === undo).reverts, original, 'the link survives the list projection');
  assert.equal(rows.find((row) => row.id === forward).reverts, null, 'absent reverts is null, never "undefined"');
});

test('pendingReverts / markConfirmed / markReverted and recordChange', () => {
  const prefs = freshStore();
  clock = 3_000_000;
  const a = prefs.set('mdns', false, { revertDeadline: 3_060_000 });
  const b = prefs.recordChange({ method: 'tailnet_bind', from: { host: 'loopback' }, to: { host: 'tailnet' }, by: 'owner', revertDeadline: 3_030_000 });
  const c = prefs.recordChange({ method: 'mdns', from: { enabled: false }, to: { enabled: true }, reverts: a });
  assert.deepEqual(prefs.pendingReverts().map((row) => row.id), [b, a], 'soonest deadline first');
  assert.equal(prefs.listChanges()[0].reverts, a);
  assert.equal(prefs.listChanges().find((row) => row.id === c).revertDeadline, null);

  assert.equal(prefs.markConfirmed(b), true);
  assert.equal(prefs.markConfirmed(b), false, 'a decided row cannot be decided twice');
  assert.equal(prefs.markReverted(b), false);
  assert.equal(prefs.markReverted(a), true);
  assert.equal(prefs.markReverted('missing'), false);
  assert.deepEqual(prefs.pendingReverts(), []);
  const rowB = prefs.listChanges().find((row) => row.id === b);
  assert.equal(rowB.confirmedAt, 3_000_000);
  assert.equal(rowB.revertedAt, null);
  assert.equal(prefs.get('tailnet_bind'), null, 'recordChange never writes a pref row');
});

test('the ledger is bounded and never drops a pending revert', () => {
  const prefs = freshStore();
  clock = 4_000_000;
  const pending = prefs.recordChange({ method: 'relay', to: { enabled: true }, revertDeadline: 9_000_000 });
  const insert = handle().prepare('INSERT INTO access_method_changes (id, at, method) VALUES (?, ?, ?)');
  handle().transaction(() => {
    for (let i = 0; i < MAX_LEDGER_ROWS + 5; i += 1) insert.run(`filler-${i}`, 4_000_001 + i, 'mdns');
  })();
  clock = 5_000_000;
  prefs.set('mdns', true);
  const count = handle().prepare('SELECT COUNT(*) AS n FROM access_method_changes').get().n;
  assert.equal(count, MAX_LEDGER_ROWS + 1, 'newest rows kept, plus the one pending revert');
  assert.deepEqual(prefs.pendingReverts().map((row) => row.id), [pending]);
});

test('onChange: listeners hear every set, a throwing listener is reported, unsubscribe works', () => {
  const warnings = [];
  const prefs = freshStore({ logger: { warn: (...args) => warnings.push(args.join(' ')) } });
  const heard = [];
  prefs.onChange(() => { throw new Error('listener boom'); });
  const off = prefs.onChange((event) => heard.push(event));
  const id = prefs.set('relay', false);
  assert.deepEqual(heard, [{ method: 'relay', enabled: false, previous: null, changeId: id }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /change listener failed: listener boom/);
  assert.equal(prefs.get('relay'), false, 'a throwing listener never undoes the committed write');
  off();
  prefs.set('relay', true);
  assert.equal(heard.length, 1);
});

// ────────────────────────────────────────────────────────────────────────────────────────────

test('outbound-only on still wins over pref=true (and keeps the stored preference)', async () => {
  const prefs = freshStore();
  prefs.set('lan_listener', true);
  prefs.set('mdns', true);
  let inForce = true;
  const stub = stubListener();
  const { window, advertiser } = wiredWindow(prefs, { outboundOnly: () => inForce });
  try {
    assert.equal((await window.reconcile()).serving, false, 'outbound-only blocks the listener');
    assert.equal(stub.starts(), 0, 'nothing was ever started');
    assert.equal(advertiser.live(), 0, 'and nothing advertises');
    prefs.set('lan_listener', true);
    await flush();
    assert.equal(window.state().serving, false, 'a preference change cannot reopen it');
    assert.equal(prefs.get('lan_listener'), true, 'the stored preference is kept, not erased');

    inForce = false;
    assert.equal((await window.reconcile()).serving, true, 'outbound-only off restores the preference');
  } finally {
    await window.close();
    stub.restore();
  }
});
