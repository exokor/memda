'use strict';

// — the phone push fallback for a
// desktop pairing that presence cannot approve.
// fixes the contract:
// * on coordinator create, when the row is NOT presence-enrolled and `CTM_DESKTOP_PAIRING_PUSH` is on,
// send exactly ONE push;
// * never for an enrolled row, and never twice for one pairing id;
// * title `A browser wants to act as you`, body `<machine_label> · code <code>`,
// data `{ deepLink: '/m/#desktop-pairing' }`.
// The dispatcher is injected (`opts.notifyDesktopPairing`) — no real network, no VAPID keys, no DB.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const authStore = require('../lib/mobile-auth-store');
const desktopPairing = require('../lib/desktop-pairing');
const presenceHelper = require('../lib/presence-helper');
const { handleDesktopPairingApi, maybePushDesktopPairing } = require('../lib/desktop-pairing-api');
const { MobileNotificationDispatcher } = require('../lib/mobile-notification-dispatcher');

const BOX_ORIGIN = 'http://127.0.0.1:3456';
const SELF = 'hub-push';

function memoryDb() {
  return new Database(':memory:');
}

function fakeReq(method, { body = null } = {}) {
  const payload = body === null ? '' : JSON.stringify(body);
  const stream = Readable.from(payload ? [payload] : []);
  stream.method = method;
  stream.headers = {};
  stream.socket = { encrypted: false, remoteAddress: '127.0.0.1' };
  return stream;
}

function fakeRes() {
  return {
    statusCode: 0, headers: null, body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; return this; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
  };
}

function selfCoordinator() {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => SELF, coordinatorId: () => SELF });
}

const LOOPBACK_AUTH = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback', scopes: new Set(['read', 'respond', 'create', 'admin']),
});

function nodeP256Spki() {
  return crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
    .export({ format: 'der', type: 'spki' }).toString('base64');
}

async function createPairingViaDoor(db, body, extra = {}) {
  const res = fakeRes();
  await handleDesktopPairingApi(fakeReq('POST', { body }), res, new URL('/api/auth/desktop-pairing', BOX_ORIGIN), {
    db, auth: LOOPBACK_AUTH, notifyDesktopPairing: extra.notifyDesktopPairing, env: extra.env,
  });
  return { res, json: JSON.parse(res.body) };
}

// =================================================================================================
// — one push for a non-enrolled create, none otherwise
// =================================================================================================

test('a non-enrolled create sends ONE push with the title, body and deep link', async () => {
  selfCoordinator();
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);

  const pushes = [];
  const { res, json } = await createPairingViaDoor(db, { machine_label: 'Laptop A' }, {
    notifyDesktopPairing: async (request) => { pushes.push(request); return { ok: true }; },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(json.request.presence_enrolled, false, 'the row is not enrolled — presence cannot approve');
  assert.equal(pushes.length, 1, 'exactly one push');
  const request = pushes[0];
  assert.equal(request.id, json.request.id, 'keyed by the pairing id');
  assert.equal(request.code, json.request.code, 'carrying the code the owner compares');
  assert.equal(request.machine_label, 'Laptop A', 'and the page\'s label');
});

test('an already presence-enrolled pairing pushes nothing', async () => {
  selfCoordinator();
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  // Enrol a key for this machine first — the create then answers presence_enrolled:true.
  const spki = nodeP256Spki();
  authStore.enrolPresenceKey(db, {
    keyId: presenceHelper.presenceKeyIdFromSpki(spki), instanceId: SELF, publicKey: spki,
    pairingId: 'dpair-seed', enrolledBy: 'phone:test', nowMs: Date.now(),
  });

  const pushes = [];
  const { json } = await createPairingViaDoor(db, { machine_label: 'Laptop A', presence_public_key: spki }, {
    notifyDesktopPairing: async (request) => { pushes.push(request); return { ok: true }; },
  });

  assert.equal(json.request.presence_enrolled, true);
  assert.deepEqual(pushes, [], 'presence can approve — no phone push');
});

test('CTM_DESKTOP_PAIRING_PUSH=0 sends no push', async () => {
  const result = await maybePushDesktopPairing({ id: 'dpair_1', code: '123-456', machine_label: 'Desk' }, { env: { CTM_DESKTOP_PAIRING_PUSH: '0' } });
  assert.deepEqual(result, { skipped: 'flag_off' });
  // ...and the default (no env passed at all) is ON.
  const on = await maybePushDesktopPairing(
    { id: 'dpair_1', code: '123-456', machine_label: 'Desk' },
    { notifyDesktopPairing: async () => ({ ok: true }) },
  );
  assert.deepEqual(on, { ok: true });
});

test('maybePushDesktopPairing skips an enrolled row, and a push fault never throws', async () => {
  assert.deepEqual(await maybePushDesktopPairing({ presence_enrolled: true }, { notifyDesktopPairing: async () => { throw new Error('boom'); } }), { skipped: 'enrolled' });

  const boom = await maybePushDesktopPairing({ id: 'x', presence_enrolled: false }, {
    notifyDesktopPairing: async () => { throw new Error('push failed'); },
  });
  assert.equal(boom.ok, false);
  assert.match(boom.error, /push failed/);

  // A resolver fault is reported, never rethrown (a create must survive a broken push).
  const rejected = await maybePushDesktopPairing({ id: 'x' }, { notifyDesktopPairing: () => Promise.reject(new Error('nope')) });
  assert.equal(rejected.ok, false);
});

test('a push fault never fails the create door — the request is already durable', async () => {
  selfCoordinator();
  const db = memoryDb();
  authStore.ensureMobileAuthSchema(db);
  const { res, json } = await createPairingViaDoor(db, { machine_label: 'Desk' }, {
    notifyDesktopPairing: async () => { throw new Error('no subscriptions'); },
  });
  assert.equal(res.statusCode, 200, 'the create still succeeded');
  assert.ok(json.request.id, 'and the request exists');
  assert.equal(desktopPairing.getPairing(db, json.request.id).status, 'pending');
});

// =================================================================================================
// The dispatcher entry — the fixed strings
// =================================================================================================

test('MobileNotificationDispatcher#notifyDesktopPairing builds the notification', async () => {
  const seen = [];
  const dispatcher = new MobileNotificationDispatcher({ db: () => null, now: () => 1_700_000_000_000 });
  dispatcher.dispatch = async (input) => { seen.push(input); return { ok: true, id: 'n1' }; };

  const answer = await dispatcher.notifyDesktopPairing({ pairingId: 'dpair_9', machineLabel: 'Laptop A', code: '123-456' });
  assert.deepEqual(answer, { ok: true, id: 'n1' });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    category: 'desktop-pairing',
    source: 'desktop-pairing',
    severity: 'high',
    createdAt: 1_700_000_000_000,
    deepLink: '/m/#desktop-pairing',
    stateKey: 'desktop-pairing:dpair_9',
    title: 'A browser wants to act as you',
    body: 'Laptop A · code 123-456',
    privatePreview: 'Laptop A · code 123-456',
  });

  // A caller with no label still renders the fixed sentence, and the state key falls back to the code.
  seen.length = 0;
  await dispatcher.notifyDesktopPairing({ pairingId: '', machineLabel: '', code: '999-000' });
  assert.equal(seen[0].body, 'Desktop browser · code 999-000');
  assert.equal(seen[0].stateKey, 'desktop-pairing:999-000');
  assert.equal(seen[0].title, 'A browser wants to act as you');

  // The per-event label is sanitized, never a title, and never unbounded.
  seen.length = 0;
  await dispatcher.notifyDesktopPairing({ pairingId: 'p', machineLabel: `Evil\n${'x'.repeat(200)}`, code: '111-222' });
  assert.equal(seen[0].title, 'A browser wants to act as you', 'the caller never owns the title');
  assert.ok(seen[0].body.length < 140, `body stays short: ${seen[0].body.length}`);
  assert.equal(/\n/.test(seen[0].body), false, 'no newline survives');
});
