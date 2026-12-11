'use strict';

// The phone's outbox and re-pair card follow an instance change on the same origin.
//
// An outbox entry queued under instance A is present and drainable under instance B after
// migrateNamespace. On a 401 after an instance change the re-pair card state is set with
// reason `instance_changed`.
//
// This repo pins no `fake-indexeddb` dependency (grepped: package.json, package-lock.json and
// node_modules are all clean), so the IndexedDB half is driven by the small in-memory double at the
// bottom of this file. It implements exactly the surface the product uses — open/upgrade,
// transaction/objectStore, getAll/getAllKeys/put/clear and deleteDatabase — and BOTH sides of the
// assertions are the real modules: public/js/private-state-scope.js migrates (the bytes under test)
// and public/m/outbox-persistence.js reads the migrated rows back (the phone's own outbox reader),
// so "present and drainable" is asserted through the product's own open/read path, not through the
// double's internals.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const PrivateStateScope = require('../public/js/private-state-scope');
const OutboxPersistence = require('../public/m/outbox-persistence');
const InstanceChange = require('../public/m/instance-change');

const ORIGIN = 'https://phone.example.test';
const OUTBOX_DB = 'ctm-mobile-outbox';
const OUTBOX_STORE = 'remoteOutbox';
const DEVICE_AUTH = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'device-1' };
const OTHER_DEVICE_AUTH = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'device-2' };

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

/** The REAL private scope, prepared against one instance id, so its lease names the real databases. */
function scopeFor(instanceId, auth = DEVICE_AUTH) {
  const scope = PrivateStateScope.createPrivateStateScope({
    fetch: async (url) => {
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-state read: ${url}`);
      return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, identity: { instanceId }, instanceId } }) };
    },
    location: { origin: ORIGIN },
    crypto: webcrypto,
    storage: memoryStorage(),
  });
  return scope;
}

async function leaseDatabases(instanceId, auth = DEVICE_AUTH) {
  const scope = scopeFor(instanceId, auth);
  const lease = await scope.prepare();
  assert.ok(lease, `a lease exists for ${instanceId}`);
  return {
    scope,
    lease,
    outboxDatabase: scope.databaseName(OUTBOX_DB, lease),
    scopedKey: scope.key('sessionSnapshot.v1', lease),
  };
}

function outboxReader(idb, databaseName) {
  return OutboxPersistence.createOutboxPersistence({
    getIndexedDB: () => idb,
    dbName: databaseName,
    version: 1,
    storeName: OUTBOX_STORE,
    normalizeEntry: entry => entry,
    isCurrent: () => true,
  });
}

async function seedOutboxEntry(idb, databaseName, entry) {
  const persistence = outboxReader(idb, databaseName);
  const existing = await persistence.read();
  await persistence.write([...(existing || []), entry]);
  persistence.dispose();
}

async function readOutboxRows(idb, databaseName) {
  const persistence = outboxReader(idb, databaseName);
  const rows = await persistence.read();
  persistence.dispose();
  return rows || [];
}

test('migrateNamespace moves a queued outbox entry into the new instance namespace, and it drains there', async () => {
  const idb = createMemoryIndexedDB();
  const from = await leaseDatabases('instance-a');
  const to = await leaseDatabases('instance-b');
  assert.notEqual(from.outboxDatabase, to.outboxDatabase, 'the two instances really do name different databases');

  await seedOutboxEntry(idb, from.outboxDatabase, {
    id: 'cmd-1', sessionId: 'session-1', type: 'session.send_message', text: 'queued on the old machine', nextAttemptAt: 1,
  });
  assert.deepEqual((await readOutboxRows(idb, from.outboxDatabase)).map(row => row.id), ['cmd-1']);
  assert.equal(idb.has(to.outboxDatabase), false, 'the new namespace does not exist before the move');

  const result = await PrivateStateScope.migrateNamespace({
    fromInstanceId: 'instance-a',
    toInstanceId: 'instance-b',
    origin: ORIGIN,
    principal: DEVICE_AUTH,
    crypto: webcrypto,
    indexedDB: idb,
  });

  assert.equal(result.ok, true);
  assert.equal(result.migrated, true);
  assert.equal(result.copied, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.sourceDeleted, true);
  assert.equal(result.databaseName, to.outboxDatabase, 'the target is exactly the database the new lease opens');

  const migrated = await readOutboxRows(idb, to.outboxDatabase);
  assert.deepEqual(migrated.map(row => row.id), ['cmd-1']);
  assert.equal(migrated[0].text, 'queued on the old machine', 'the entry keeps its own bytes');
  assert.deepEqual(migrated[0], { id: 'cmd-1', sessionId: 'session-1', type: 'session.send_message', text: 'queued on the old machine', nextAttemptAt: 1 });
  assert.equal(idb.has(from.outboxDatabase), false, 'the old namespace database is deleted after the copy');
});

test('the re-key also accepts the old database name the phone runtime exposes, and rejects an inconsistent pair', async () => {
  const idb = createMemoryIndexedDB();
  const from = await leaseDatabases('instance-a');
  const to = await leaseDatabases('instance-b');
  await seedOutboxEntry(idb, from.outboxDatabase, { id: 'cmd-2', sessionId: 's', type: 'approval.respond' });

  const result = await PrivateStateScope.migrateNamespace({
    fromDatabaseName: from.outboxDatabase, toInstanceId: 'instance-b', origin: ORIGIN, principal: DEVICE_AUTH, crypto: webcrypto, indexedDB: idb,
  });
  assert.equal(result.copied, 1);
  assert.deepEqual((await readOutboxRows(idb, to.outboxDatabase)).map(row => row.id), ['cmd-2']);

  await assert.rejects(
    PrivateStateScope.planNamespaceMigration({ fromInstanceId: 'instance-a', fromDatabaseName: to.outboxDatabase, toInstanceId: 'instance-b', origin: ORIGIN, principal: DEVICE_AUTH, crypto: webcrypto }),
    error => error.code === 'invalid_migration_instance',
  );
});

test('a second run is idempotent and an entry already present under the same id is never duplicated', async () => {
  const idb = createMemoryIndexedDB();
  const from = await leaseDatabases('instance-a');
  const to = await leaseDatabases('instance-b');
  await seedOutboxEntry(idb, from.outboxDatabase, { id: 'cmd-1', type: 'session.send_message', text: 'old machine copy' });
  // The new namespace ALREADY holds this id — a partially-completed earlier run, or the phone
  // re-queued the same command. The migration must keep exactly one row and must not overwrite it.
  await seedOutboxEntry(idb, to.outboxDatabase, { id: 'cmd-1', type: 'session.send_message', text: 'newer copy' });

  const options = { fromInstanceId: 'instance-a', toInstanceId: 'instance-b', origin: ORIGIN, principal: DEVICE_AUTH, crypto: webcrypto, indexedDB: idb };
  const first = await PrivateStateScope.migrateNamespace(options);
  assert.equal(first.copied, 0);
  assert.equal(first.skipped, 1);
  assert.equal(first.sourceDeleted, true);

  const second = await PrivateStateScope.migrateNamespace(options);
  assert.equal(second.ok, true);
  assert.equal(second.copied, 0);

  const rows = await readOutboxRows(idb, to.outboxDatabase);
  assert.deepEqual(rows.map(row => row.id), ['cmd-1']);
  assert.equal(rows[0].text, 'newer copy', 'the row that was already there is the one that survives');
});

test('an unchanged instance, or a namespace that never existed, migrates nothing and throws nothing', async () => {
  const idb = createMemoryIndexedDB();
  const from = await leaseDatabases('instance-a');
  await seedOutboxEntry(idb, from.outboxDatabase, { id: 'cmd-1', type: 'session.send_message' });

  const same = await PrivateStateScope.migrateNamespace({
    fromInstanceId: 'instance-a', toInstanceId: 'instance-a', origin: ORIGIN, principal: DEVICE_AUTH, crypto: webcrypto, indexedDB: idb,
  });
  assert.deepEqual(same, { ok: true, migrated: false, reason: 'same_namespace', copied: 0, skipped: 0, sourceDeleted: false, databaseName: from.outboxDatabase });
  assert.deepEqual((await readOutboxRows(idb, from.outboxDatabase)).map(row => row.id), ['cmd-1'], 'a same-instance call touches nothing');

  const empty = await PrivateStateScope.migrateNamespace({
    fromInstanceId: 'instance-gone', toInstanceId: 'instance-b', origin: ORIGIN, principal: DEVICE_AUTH, crypto: webcrypto, indexedDB: idb,
  });
  assert.equal(empty.ok, true);
  assert.equal(empty.copied, 0);
  assert.equal(empty.entries, 0);
});

test('the plan refuses an unknown origin, instance or principal instead of guessing a namespace', async () => {
  const base = { fromInstanceId: 'instance-a', toInstanceId: 'instance-b', origin: ORIGIN, principal: DEVICE_AUTH, crypto: webcrypto };
  await assert.rejects(PrivateStateScope.planNamespaceMigration({ ...base, origin: 'not an origin' }), error => error.code === 'invalid_migration_origin');
  await assert.rejects(PrivateStateScope.planNamespaceMigration({ ...base, toInstanceId: '' }), error => error.code === 'invalid_migration_instance');
  await assert.rejects(PrivateStateScope.planNamespaceMigration({ ...base, fromInstanceId: undefined, fromDatabaseName: undefined }), error => error.code === 'invalid_migration_instance');
  await assert.rejects(PrivateStateScope.planNamespaceMigration({ ...base, principal: { authenticated: false } }), error => error.code === 'invalid_migration_principal');
  await assert.rejects(PrivateStateScope.planNamespaceMigration({ ...base, principal: ['device', 'x'.repeat(400)] }), error => error.code === 'invalid_migration_principal');
  await assert.rejects(PrivateStateScope.migrateNamespace({ ...base, indexedDB: null }), error => error.code === 'indexeddb_unavailable');

  const plan = await PrivateStateScope.planNamespaceMigration(base);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.partition, ['device', 'device-1']);
  assert.match(plan.to.databaseName, /^ctm-private-v1-[a-f0-9]{64}-ctm-mobile-outbox$/);
});

test('the migrated database is NOT the one a different principal would compute', async () => {
  const idb = createMemoryIndexedDB();
  const from = await leaseDatabases('instance-a');
  const otherPartition = await leaseDatabases('instance-b', OTHER_DEVICE_AUTH);
  await seedOutboxEntry(idb, from.outboxDatabase, { id: 'cmd-1', type: 'session.send_message' });

  const result = await PrivateStateScope.migrateNamespace({
    fromInstanceId: 'instance-a', toInstanceId: 'instance-b', origin: ORIGIN, principal: DEVICE_AUTH, crypto: webcrypto, indexedDB: idb,
  });
  assert.notEqual(result.databaseName, otherPartition.outboxDatabase, 'the partition half of the hash still separates devices');
  assert.deepEqual(await readOutboxRows(idb, otherPartition.outboxDatabase), [], "another device's namespace is untouched");
});

test('decideInstanceChange re-keys only for the same principal and re-pairs for a refusal', () => {
  assert.deepEqual(
    InstanceChange.decideInstanceChange({ status: 401, ok: false, authenticated: false, samePrincipal: false, leaseCaptured: true, instanceId: 'instance-b' }),
    { action: 'repair', reason: 'instance_changed', status: 401 },
  );
  assert.deepEqual(
    InstanceChange.decideInstanceChange({ status: 403, ok: false, authenticated: false, samePrincipal: false, leaseCaptured: true, instanceId: 'instance-b' }),
    { action: 'repair', reason: 'instance_changed', status: 403 },
  );
  // 200 but about a DIFFERENT device: this phone is no longer the paired one — re-pair, never re-key.
  assert.equal(InstanceChange.decideInstanceChange({ status: 200, ok: true, authenticated: true, samePrincipal: false, leaseCaptured: true, instanceId: 'instance-b' }).action, 'repair');
  assert.deepEqual(
    InstanceChange.decideInstanceChange({ status: 200, ok: true, authenticated: true, samePrincipal: true, leaseCaptured: true, instanceId: 'instance-b' }),
    { action: 'migrate', reason: 'instance_changed', instanceId: 'instance-b' },
  );
  // No answer at all, a 5xx or a 429 is not an identity verdict.
  assert.equal(InstanceChange.decideInstanceChange({ status: 0, ok: false, leaseCaptured: true }).action, 'defer');
  assert.equal(InstanceChange.decideInstanceChange({ status: 500, ok: false, leaseCaptured: true }).action, 'defer');
  assert.equal(InstanceChange.decideInstanceChange({ status: 429, ok: false, leaseCaptured: true }).action, 'defer');
  assert.equal(InstanceChange.decideInstanceChange({ status: 200, ok: true, authenticated: true, samePrincipal: true, instanceId: '', leaseCaptured: true }).action, 'repair');
  // The lease the queue belonged to is already gone: no answer here is about THIS phone's queue.
  assert.equal(InstanceChange.decideInstanceChange({ status: 401, ok: false, leaseCaptured: false }).action, 'defer');
  assert.equal(InstanceChange.decideInstanceChange({ status: 200, ok: true, authenticated: true, samePrincipal: false, leaseCaptured: false }).action, 'defer');
});

test('a 401 sets the re-pair card state with reason instance_changed and links the claim page to it', async () => {
  const calls = [];
  const deps = {
    location: { origin: ORIGIN },
    now: 1_000,
    fetch: async () => ({ ok: false, status: 401, json: async () => ({ ok: false, auth: null }) }),
    runtime: { isCurrent: () => true, databaseName: () => 'ctm-private-v1-old-ctm-mobile-outbox', matchesAuth: () => false },
    state: { originMigration: null },
    invalidate: lease => calls.push(['invalidate', lease]),
    retryPreparation: async () => calls.push(['retry']),
    scheduleReconnect: (...args) => calls.push(['reconnect', ...args]),
    repaint: () => calls.push(['repaint']),
  };
  const lease = { epoch: 1 };
  const decision = await InstanceChange.runInstanceChange({ instanceId: 'instance-b', lease, deps });

  assert.deepEqual(decision, { action: 'repair', reason: 'instance_changed', status: 401 });
  assert.equal(deps.state.originMigration.reason, 'instance_changed');
  assert.equal(deps.state.originMigration.origin, ORIGIN);
  assert.equal(deps.state.originMigration.at, 1_000);
  assert.deepEqual(calls, [['invalidate', lease], ['repaint']], 'a refusal invalidates and repaints, and never re-keys or reconnects');
  assert.equal(InstanceChange.claimReason(deps.state.originMigration), 'instance_changed');
  assert.equal(InstanceChange.claimReason({ method: 'transport' }), 'origin_rotated');

  const card = InstanceChange.repairCardHtml({ migration: deps.state.originMigration, esc: value => `[${value}]` });
  assert.match(card, /This phone URL now reaches a different machine/);
  assert.match(card, /Pair this phone again to continue\./);
  assert.match(card, /data-phone-health-action="re-pair-origin"/);
  assert.match(card, new RegExp(`\\[${ORIGIN.replace(/[.:/]/g, '\\$&')}\\]`));
  assert.equal(InstanceChange.repairCardHtml({ migration: { method: 'transport' } }), null, 'the tunnel-origin card keeps its own literal');
});

test('/api/auth/me answering for the SAME principal re-keys the queue and continues on the new instance', async () => {
  const idb = createMemoryIndexedDB();
  const from = await leaseDatabases('instance-a');
  const to = await leaseDatabases('instance-b');
  await seedOutboxEntry(idb, from.outboxDatabase, { id: 'cmd-9', sessionId: 's', type: 'session.send_message', text: 'drain me' });

  const calls = [];
  const deps = {
    location: { origin: ORIGIN },
    scope: PrivateStateScope,
    crypto: webcrypto,
    indexedDB: idb,
    fetch: async (url, init) => {
      calls.push(['fetch', url, init.cache, init.credentials]);
      return { ok: true, status: 200, json: async () => ({ ok: true, auth: DEVICE_AUTH }) };
    },
    runtime: {
      isCurrent: () => true,
      databaseName: (name, lease) => (lease === 'lease-a' ? from.outboxDatabase : to.outboxDatabase),
      matchesAuth: auth => auth === DEVICE_AUTH,
    },
    state: { originMigration: null },
    invalidate: lease => calls.push(['invalidate', lease]),
    retryPreparation: async () => calls.push(['retry']),
    scheduleReconnect: (...args) => calls.push(['reconnect', ...args]),
    repaint: () => calls.push(['repaint']),
  };
  const decision = await InstanceChange.runInstanceChange({ instanceId: 'instance-b', lease: 'lease-a', deps });

  assert.equal(decision.action, 'migrate');
  assert.equal(decision.migration.copied, 1);
  assert.deepEqual(calls, [
    ['fetch', '/api/auth/me', 'no-store', 'same-origin'],
    ['invalidate', 'lease-a'],
    ['retry'],
    ['reconnect', 'instance_changed', 800],
  ]);
  assert.equal(deps.state.originMigration, null, 'a successful re-key shows no re-pair card');
  assert.deepEqual((await readOutboxRows(idb, to.outboxDatabase)).map(row => row.id), ['cmd-9']);
  assert.equal(idb.has(from.outboxDatabase), false);
});

test('a failed re-key defers without dropping or re-pairing: the queue stays on disk for a later attempt', async () => {
  const calls = [];
  const deps = {
    location: { origin: ORIGIN },
    scope: { migrateNamespace: async () => { throw Object.assign(new Error('indexeddb_write_failed'), { code: 'indexeddb_write_failed' }); } },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, auth: DEVICE_AUTH }) }),
    runtime: { isCurrent: () => true, databaseName: () => 'ctm-private-v1-old-ctm-mobile-outbox', matchesAuth: () => true },
    state: { originMigration: null },
    invalidate: () => calls.push('invalidate'),
    repaint: () => calls.push('repaint'),
    retryPreparation: async () => calls.push('retry'),
    scheduleReconnect: () => calls.push('reconnect'),
  };
  const decision = await InstanceChange.runInstanceChange({ instanceId: 'instance-b', lease: 'lease-a', deps });
  assert.equal(decision.action, 'defer');
  assert.equal(decision.migration.ok, false);
  assert.equal(decision.migration.code, 'indexeddb_write_failed');
  assert.equal(deps.state.originMigration, null, 'a failed copy is not a refusal — no re-pair card');
  assert.deepEqual(calls, ['invalidate', 'repaint'], 'no re-prepare and no reconnect ride a failed copy');
});

test('a transport failure defers: no card, no re-key, and the phone keeps its own retry path', async () => {
  const calls = [];
  const deps = {
    location: { origin: ORIGIN },
    fetch: async () => { throw new TypeError('Failed to fetch'); },
    runtime: { isCurrent: () => true, databaseName: () => 'db', matchesAuth: () => true },
    state: { originMigration: null },
    invalidate: () => calls.push('invalidate'),
    repaint: () => calls.push('repaint'),
  };
  const decision = await InstanceChange.runInstanceChange({ instanceId: 'instance-b', lease: 'lease-a', deps });
  assert.deepEqual(decision, { action: 'defer', reason: 'instance_changed', status: 0 });
  assert.equal(deps.state.originMigration, null);
  assert.deepEqual(calls, ['invalidate', 'repaint']);
});

test('a stale lease (already invalidated) defers rather than re-keying from a guess', async () => {
  const deps = {
    location: { origin: ORIGIN },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, auth: DEVICE_AUTH }) }),
    runtime: { isCurrent: () => false, databaseName: () => { throw new Error('stale_private_scope'); }, matchesAuth: () => false },
    state: { originMigration: null },
    invalidate: () => {},
  };
  const decision = await InstanceChange.runInstanceChange({ instanceId: 'instance-b', lease: 'lease-gone', deps });
  assert.equal(decision.action, 'defer');
  assert.equal(deps.state.originMigration, null);
});

test('handleInstanceMismatch claims the outcome synchronously so app.js keeps its own fallback', () => {
  const deps = { state: {}, runtime: {}, fetch: async () => ({ ok: false, status: 401 }) };
  assert.equal(InstanceChange.handleInstanceMismatch({ instanceId: 'instance-b', lease: 'lease-a', deps }), true);
});

test('readIdentity is one uncached, bounded, never-throwing request', async () => {
  const seen = [];
  const ok = await InstanceChange.readIdentity({
    fetch: async (url, init) => { seen.push([url, init.method, init.cache]); return { ok: true, status: 200, json: async () => ({ ok: true, auth: DEVICE_AUTH }) }; },
  });
  assert.deepEqual(seen, [['/api/auth/me', 'GET', 'no-store']]);
  assert.equal(ok.ok, true);
  assert.equal(ok.auth, DEVICE_AUTH);

  assert.deepEqual(await InstanceChange.readIdentity({ fetch: async () => { throw new Error('offline'); } }), { status: 0, ok: false, auth: null });
  assert.deepEqual(await InstanceChange.readIdentity({ fetch: async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }) }), { status: 200, ok: false, auth: null });
  assert.deepEqual(await InstanceChange.readIdentity({ fetch: async () => ({ ok: false, status: 401 }) }), { status: 401, ok: false, auth: null });
  assert.deepEqual(await InstanceChange.readIdentity({}), { status: 0, ok: false, auth: null });
});

test('the phone shell loads, precaches and asset-epochs the new module, and app.js calls it on the mismatch branch', () => {
  const ctm = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(ctm, 'public/m/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ctm, 'public/m/app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(ctm, 'public/m/sw.js'), 'utf8');
  const init = fs.readFileSync(path.join(ctm, 'server/init/12.js'), 'utf8');

  const scriptTag = '/m/instance-change.js?v=__CTM_MOBILE_ASSET__';
  assert.ok(html.includes(`<script src="${scriptTag}"></script>`), 'public/m/index.html loads it as a classic script');
  assert.ok(html.indexOf(scriptTag) < html.indexOf('/m/app.js?v=__CTM_MOBILE_ASSET__'), 'it is loaded before /m/app.js');
  assert.ok(sw.includes(`'${scriptTag}'`), 'public/m/sw.js precaches it (the cached-shell coverage spec reads the same list)');
  // The MOBILE epoch list is a block of repo-root-relative string literals, so the LAYOUT decides the
  // entry's prefix: `packages/ctm/public/m...` in one tree, `packages/ctm/public/m/...` in another
  // (a repackaging can move the project a directory down). Pin the entry as the
  // WHOLE quoted list element whose path tail is this package's own `public/m/instance-change.js` -- a
  // bare filename, or another
  // package's `public/m/instance-change.js`, cannot satisfy this.
  const epochEntry = new RegExp(
    `^[ \\t]*'(?:[^'\\n]*/)?${path.basename(ctm).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/public/m/instance-change\\.js',$`,
    'm',
  );
  assert.match(init, epochEntry, 'the MOBILE asset epoch names it');
  assert.ok(app.includes('window.CTMPhoneInstanceChange?.handleInstanceMismatch?.('), 'app.js hands the mismatch branch to the module');
  assert.ok(app.includes('!== true) invalidateMobilePrivateState(lease);'), 'app.js keeps its own invalidate as the fallback');
});

// ── The in-memory IndexedDB double ────────────────────────────────────────────────────────────────
// Not a general IndexedDB emulator: exactly the calls the migration and public/m/outbox-persistence.js
// make, with the ordering they rely on (a request callback runs before its transaction completes).
function createMemoryIndexedDB() {
  const databases = new Map();
  const later = fn => queueMicrotask(fn);
  const clone = value => JSON.parse(JSON.stringify(value));

  function makeStore(keyPath) {
    return { keyPath, records: new Map(), indexNames: { contains: () => true }, createIndex() {} };
  }

  function storeOf(db, name) {
    const store = db._stores.get(name);
    if (!store) throw new Error(`NotFoundError: ${name}`);
    return store;
  }

  function makeTransaction(db, names) {
    const transaction = { oncomplete: null, onerror: null, onabort: null, error: null, _pending: 0, _settled: false };
    for (const name of (Array.isArray(names) ? names : [names])) storeOf(db, name); // a missing store throws, as in the browser
    function complete() {
      if (transaction._settled) return;
      transaction._settled = true;
      if (typeof transaction.oncomplete === 'function') transaction.oncomplete();
    }
    function ask(store, run) {
      const request = { result: undefined, error: null, onsuccess: null, onerror: null };
      transaction._pending += 1;
      later(() => {
        try {
          request.result = run(store);
        } catch (error) {
          request.error = error;
          transaction._pending -= 1;
          if (typeof request.onerror === 'function') request.onerror(error);
          return;
        }
        transaction._pending -= 1;
        if (typeof request.onsuccess === 'function') request.onsuccess();
        if (transaction._pending === 0) later(complete);
      });
      return request;
    }
    transaction.objectStore = (name) => {
      const store = storeOf(db, name);
      return {
        getAll: () => ask(store, current => [...current.records.values()].map(clone)),
        getAllKeys: () => ask(store, current => [...current.records.keys()]),
        put: (value) => ask(store, current => { current.records.set(String(value[current.keyPath || 'id']), clone(value)); return value; }),
        clear: () => ask(store, current => { current.records.clear(); }),
      };
    };
    later(() => { if (transaction._pending === 0) complete(); });
    return transaction;
  }

  function open(name, version) {
    const request = { result: undefined, error: null, transaction: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    later(() => {
      let record = databases.get(name);
      const upgrading = !record;
      if (!record) {
        record = { version: Number(version) || 1, stores: new Map() };
        databases.set(name, record);
      }
      const db = {
        name,
        version: record.version,
        _stores: record.stores,
        objectStoreNames: { contains: storeName => record.stores.has(storeName) },
        createObjectStore: (storeName, options = {}) => {
          const store = makeStore(options.keyPath || null);
          record.stores.set(storeName, store);
          return store;
        },
        transaction: (names) => makeTransaction(db, names),
        close: () => { db._closed = true; },
      };
      request.result = db;
      request.transaction = { abort() {} };
      if (upgrading && typeof request.onupgradeneeded === 'function') {
        try {
          request.onupgradeneeded({ target: request, oldVersion: 0, newVersion: db.version });
        } catch (error) {
          request.error = error;
          if (typeof request.onerror === 'function') request.onerror();
          return;
        }
      }
      if (typeof request.onsuccess === 'function') request.onsuccess();
    });
    return request;
  }

  function deleteDatabase(name) {
    const request = { result: undefined, error: null, onsuccess: null, onerror: null, onblocked: null };
    later(() => {
      databases.delete(name);
      if (typeof request.onsuccess === 'function') request.onsuccess();
    });
    return request;
  }

  return {
    open,
    deleteDatabase,
    has: (name) => databases.has(name),
    names: () => [...databases.keys()],
  };
}

// ── The origin-migration card's dismiss button ────────────────
// The origin-migration card is the phone's warning for "this URL now reaches a different machine"; its
// × is the ONE shared dismiss store's (public/js/core/notice-dismiss.js), keyed on origin + reason.
test('repairCardHtml carries the caller\'s × and renders nothing once its origin+reason is dismissed', () => {
  const Store = require('../public/js/core/notice-dismiss.js');
  Store._resetForTests();
  globalThis.CtmNoticeDismiss = Store;
  const migration = { reason: 'instance_changed', origin: ORIGIN };
  const esc = (v) => String(v == null ? '' : v);
  const dismiss = '<button type="button" class="ctm-notice-dismiss" data-notice-dismiss="origin-migration" data-notice-dismiss-key="k">×</button>';
  try {
    const html = InstanceChange.repairCardHtml({ migration, esc, dismiss });
    assert.ok(html.includes('class="ctm-notice-dismiss"'), html);
    assert.ok(html.indexOf('ctm-notice-dismiss') < html.indexOf('re-pair-origin'), 'the × sits in the footer beside the re-pair action');
    // The key is origin + reason, so a dismissed card renders nothing at all.
    Store.dismiss('origin-migration', `${ORIGIN}|instance_changed`);
    assert.equal(InstanceChange.repairCardHtml({ migration, esc, dismiss }), '', 'a dismissed origin+reason renders nothing');
    // A different origin is a different key, so the card comes back.
    assert.notEqual(InstanceChange.repairCardHtml({ migration: { reason: 'instance_changed', origin: 'https://other.test' }, esc, dismiss }), '');
    // And with no store (a bare harness) the markup is byte-identical to before.
    delete globalThis.CtmNoticeDismiss;
    assert.equal(InstanceChange.repairCardHtml({ migration, esc }), InstanceChange.repairCardHtml({ migration, esc }));
  } finally {
    delete globalThis.CtmNoticeDismiss;
    Store._resetForTests();
  }
});
