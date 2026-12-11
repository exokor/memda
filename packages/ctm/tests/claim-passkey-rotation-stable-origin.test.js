'use strict';

// A phone was paired at the box's held phone alias. Pairing at
// the box's own relay name was approved, then begin-passkey refused it as an origin rotation and the
// claim page ended in a Retry that can never work. The refusal stays (one identity at the stable
// URL), but while this box still serves the paired origin, the 409 names it as `stable_origin` so the
// page can send the phone there. A fake readStore keeps this a pure unit test (no database).

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { handleMobileAuthApi } = require('../lib/mobile-auth-api');

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1';
const BOX = 'https://box.example.com';
const ALIAS = 'https://alias.example.com';

function beginRequest() {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = { host: 'box.example.com', origin: BOX, 'content-type': 'application/json', 'user-agent': UA };
  req.socket = { remoteAddress: '203.0.113.7', encrypted: true };
  req.destroy = () => {};
  process.nextTick(() => {
    req.emit('data', Buffer.from(JSON.stringify({ claim: 'claim_new', secret: 'secret_new' })));
    req.emit('end');
  });
  return req;
}

function response() {
  return {
    statusCode: 0,
    body: '',
    writeHead(status) { this.statusCode = status; },
    end(body) { this.body = body || ''; },
  };
}

// The same phone (label + browser) already holds ONE passkey, for the alias origin.
function fakeReadStore() {
  const calls = [];
  const answers = {
    verifyDeviceClaimSecret: { id: 'claim_new', label: 'Owner iPhone', scopes: ['read', 'respond'], origin: BOX, expires_at: Date.now() + 600000 },
    listClaimRecoveryCredentials: [],
    listActiveDeviceProfiles: [{ id: 'device_alias', label: 'Owner iPhone', last_used_ua: UA }],
    listCredentialsForDevice: [{ credential_id: 'cred_alias', rp_id: 'alias.example.com', origin: ALIAS }],
  };
  const readStore = async (method) => {
    calls.push(method);
    if (!Object.prototype.hasOwnProperty.call(answers, method)) throw new Error('unexpected store read: ' + method);
    return answers[method];
  };
  return { readStore, calls };
}

async function begin(validatePairingOrigin) {
  const res = response();
  const { readStore } = fakeReadStore();
  const handled = await handleMobileAuthApi(beginRequest(), res, new URL(BOX + '/api/auth/claim/begin-passkey'), {
    db: {}, auth: null, readStore, validatePairingOrigin,
  });
  assert.equal(handled, true);
  return { status: res.statusCode, payload: JSON.parse(res.body) };
}

test('a rotation refusal names the paired origin while this box still serves it', async () => {
  const served = new Set([ALIAS, BOX]);
  const { status, payload } = await begin(async (origin) => ({ ok: served.has(origin) }));
  assert.equal(status, 409);
  assert.equal(payload.error, 'phone_origin_rotation_required');
  assert.equal(payload.stable_origin, ALIAS);
});

test('a rotation refusal names nothing once the paired origin is no longer served (a real rotation)', async () => {
  const { status, payload } = await begin(async (origin) => ({ ok: origin === BOX }));
  assert.equal(status, 409);
  assert.equal(payload.error, 'phone_origin_rotation_required');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'stable_origin'), false);
});

test('an unreadable origin check names nothing and the refusal stands', async () => {
  const { status, payload } = await begin(async () => { throw new Error('health read failed'); });
  assert.equal(status, 409);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'stable_origin'), false);
});

test('without a validator (loopback/tests) the refusal names nothing', async () => {
  const { status, payload } = await begin(undefined);
  assert.equal(status, 409);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'stable_origin'), false);
});
