'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const authStore = require('../lib/mobile-auth-store');
const tempDb = require('../tests/helpers/temp-db');
const {
  claimWebAuthnOrigin,
  handleMobileAuthApi,
  isMobileAuthPublicEndpoint,
  isSecureWebAuthnOrigin,
  requestWebAuthnOrigin,
  rpIdFromOrigin,
  stepUpCookie,
  tokenCookie,
} = require('../lib/mobile-auth-api');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-auth-api-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  authStore.ensureMobileAuthSchema(db);
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function jsonRequest(method, body = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { host: 'localhost:3456', 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1', encrypted: false };
  req.destroy = () => {};
  process.nextTick(() => {
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function jsonResponse() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
    },
    end(body) {
      this.body = body || '';
    },
  };
  return res;
}

test('claim endpoints are public because their claim secret is the authenticator', () => {
  assert.equal(isMobileAuthPublicEndpoint('POST', '/api/auth/claim/begin-passkey'), true);
  assert.equal(isMobileAuthPublicEndpoint('POST', '/api/auth/claim/finish'), true);
  assert.equal(isMobileAuthPublicEndpoint('POST', '/api/auth/pairing-requests'), true);
  assert.equal(isMobileAuthPublicEndpoint('POST', '/api/auth/pairing-requests/pair_123/poll'), true);
  assert.equal(isMobileAuthPublicEndpoint('POST', '/api/auth/logout-local'), true);
  assert.equal(isMobileAuthPublicEndpoint('GET', '/api/auth/me'), false);
});

test('WebAuthn origin helpers allow HTTPS and localhost dev only', () => {
  assert.equal(isSecureWebAuthnOrigin('https://example-host.tail0000.ts.net:3456'), true);
  assert.equal(isSecureWebAuthnOrigin('http://localhost:3456'), true);
  assert.equal(isSecureWebAuthnOrigin('http://127.0.0.1:3456'), true);
  assert.equal(isSecureWebAuthnOrigin('http://100.64.0.1:3456'), false);
  assert.equal(rpIdFromOrigin('https://example-host.tail0000.ts.net:3456'), 'example-host.tail0000.ts.net');
});

test('WebAuthn origin prefers browser Origin header over local tunnel hop', () => {
  const req = {
    headers: {
      host: 'localhost:3456',
      origin: 'https://example7-3456.use.devtunnels.ms',
      'x-forwarded-proto': 'https',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(req), 'https://example7-3456.use.devtunnels.ms');
  assert.equal(rpIdFromOrigin(requestWebAuthnOrigin(req)), 'example7-3456.use.devtunnels.ms');
});

test('WebAuthn origin falls back to request origin when Origin header is absent', () => {
  const req = {
    headers: { host: 'ctm.example.com', 'x-forwarded-proto': 'https' },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(req), 'https://ctm.example.com');
});

test('WebAuthn origin falls back to HTTPS devtunnel origin when Safari omits Origin', () => {
  const directTunnelReq = {
    headers: { host: 'example7-3456.use.devtunnels.ms' },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(directTunnelReq), 'https://example7-3456.use.devtunnels.ms');
  assert.equal(rpIdFromOrigin(requestWebAuthnOrigin(directTunnelReq)), 'example7-3456.use.devtunnels.ms');

  const forwardedTunnelReq = {
    headers: {
      host: 'localhost:3456',
      'x-forwarded-host': 'example7-3456.use.devtunnels.ms',
      'x-forwarded-proto': 'https',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(forwardedTunnelReq), 'https://example7-3456.use.devtunnels.ms');
  assert.equal(rpIdFromOrigin(requestWebAuthnOrigin(forwardedTunnelReq)), 'example7-3456.use.devtunnels.ms');
});

test('WebAuthn origin recovers public devtunnel origin after devtunnel rewrites Origin to localhost', () => {
  const req = {
    headers: {
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
      'x-forwarded-host': 'example7-3456.use.devtunnels.ms',
      'x-forwarded-proto': 'https',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(req), 'https://example7-3456.use.devtunnels.ms');
  assert.equal(rpIdFromOrigin(requestWebAuthnOrigin(req)), 'example7-3456.use.devtunnels.ms');
});

test('WebAuthn origin accepts Referer when browser omits Origin', () => {
  const req = {
    headers: {
      host: 'localhost:3456',
      referer: 'https://example7-3456.use.devtunnels.ms/m/claim?claim=redacted',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  assert.equal(requestWebAuthnOrigin(req), 'https://example7-3456.use.devtunnels.ms');
});

test('claim WebAuthn origin falls back to the persisted QR origin when tunnel headers are stripped', () => {
  const req = {
    headers: {
      host: '127.0.0.1:4593',
      'x-forwarded-proto': 'https',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  const decision = claimWebAuthnOrigin(req, {
    origin: 'https://example7-3456.use.devtunnels.ms',
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.origin, 'https://example7-3456.use.devtunnels.ms');
  assert.equal(rpIdFromOrigin(decision.origin), 'example7-3456.use.devtunnels.ms');
});

test('claim WebAuthn origin rejects a stale QR used from a different public tunnel', () => {
  const req = {
    headers: {
      host: '127.0.0.1:4593',
      origin: 'https://new-tunnel-3456.use.devtunnels.ms',
    },
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  };
  const decision = claimWebAuthnOrigin(req, {
    origin: 'https://old-tunnel-3456.use.devtunnels.ms',
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'claim_origin_mismatch');
});


test('device claim creation rejects an origin that has not passed phone-access health checks', async () => {
  const { db, dir } = initTempDb();
  try {
    const req = jsonRequest('POST', { origin: 'https://broken.example.com', label: 'Phone' });
    const res = jsonResponse();
    const handled = await handleMobileAuthApi(
      req,
      res,
      new URL('http://localhost:3456/api/auth/device-claims'),
      {
        db,
        auth: { deviceId: 'loopback' },
        validatePairingOrigin: async () => ({ ok: false, code: 'phone_origin_unhealthy', error: 'This phone URL is not reachable yet.' }),
      },
    );
    assert.equal(handled, true);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(JSON.parse(res.body), {
      ok: false,
      error: 'phone_origin_unhealthy',
      message: 'This phone URL is not reachable yet.',
    });
  } finally {
    closeTempDb(dir);
  }
});

test('device claim creation proceeds after the selected origin is verified pairable', async () => {
  const { db, dir } = initTempDb();
  try {
    const origin = 'https://ready.example.com';
    const req = jsonRequest('POST', { origin, label: 'Phone' });
    const res = jsonResponse();
    await handleMobileAuthApi(req, res, new URL('http://localhost:3456/api/auth/device-claims'), {
      db,
      auth: { deviceId: 'loopback' },
      validatePairingOrigin: async (candidate) => ({ ok: candidate === origin }),
    });
    assert.equal(res.statusCode, 200);
    assert.match(JSON.parse(res.body).claim.claimUrl, /^https:\/\/ready\.example\.com\/m\/claim\?/);
  } finally {
    closeTempDb(dir);
  }
});

test('phone-initiated pairing request needs loopback Mac approval before claim URL is issued', async () => {
  const { db, dir } = initTempDb();
  try {
    const createReq = jsonRequest('POST', { label: 'Phone Safari', scopes: ['read', 'respond'] });
    createReq.headers.host = 'ctm.example.com';
    createReq.headers.origin = 'https://ctm.example.com';
    createReq.socket.remoteAddress = '10.0.0.21';
    const createRes = jsonResponse();
    const created = await handleMobileAuthApi(
      createReq,
      createRes,
      new URL('https://ctm.example.com/api/auth/pairing-requests'),
      { db, auth: null },
    );

    assert.equal(created, true);
    assert.equal(createRes.statusCode, 200);
    const createPayload = JSON.parse(createRes.body);
    assert.equal(createPayload.ok, true);
    assert.equal(createPayload.request.status, 'pending');
    assert.match(createPayload.request.code, /^\d{6}$/);
    assert.ok(createPayload.secret);

    const pendingPollReq = jsonRequest('POST', { secret: createPayload.secret });
    const pendingPollRes = jsonResponse();
    await handleMobileAuthApi(
      pendingPollReq,
      pendingPollRes,
      new URL(`https://ctm.example.com/api/auth/pairing-requests/${encodeURIComponent(createPayload.request.id)}/poll`),
      { db, auth: null },
    );
    const pendingPayload = JSON.parse(pendingPollRes.body);
    assert.equal(pendingPayload.status, 'pending');
    assert.equal(pendingPayload.claim, undefined);

    const listReq = jsonRequest('GET');
    const listRes = jsonResponse();
    await handleMobileAuthApi(
      listReq,
      listRes,
      new URL('http://localhost:3456/api/auth/pairing-requests'),
      { db, auth: { deviceId: 'loopback' } },
    );
    const listPayload = JSON.parse(listRes.body);
    assert.equal(listPayload.requests.length, 1);
    assert.equal(listPayload.requests[0].code, createPayload.request.code);

    const approveReq = jsonRequest('POST', { label: 'Owner iPhone', scopes: ['read', 'respond', 'create'] });
    const approveRes = jsonResponse();
    await handleMobileAuthApi(
      approveReq,
      approveRes,
      new URL(`http://localhost:3456/api/auth/pairing-requests/${encodeURIComponent(createPayload.request.id)}/approve`),
      { db, auth: { deviceId: 'loopback' } },
    );
    assert.equal(approveRes.statusCode, 200);

    const approvedPollReq = jsonRequest('POST', { secret: createPayload.secret });
    const approvedPollRes = jsonResponse();
    await handleMobileAuthApi(
      approvedPollReq,
      approvedPollRes,
      new URL(`https://ctm.example.com/api/auth/pairing-requests/${encodeURIComponent(createPayload.request.id)}/poll`),
      { db, auth: null },
    );
    const approvedPayload = JSON.parse(approvedPollRes.body);
    assert.equal(approvedPayload.status, 'approved');
    assert.match(approvedPayload.claim.claimUrl, /^https:\/\/ctm\.example\.com\/m\/claim\?/);
    const claimUrl = new URL(approvedPayload.claim.claimUrl);
    const claim = authStore.verifyDeviceClaimSecret(db, claimUrl.searchParams.get('claim'), claimUrl.searchParams.get('secret'));
    assert.equal(claim.label, 'Owner iPhone');
    assert.deepEqual(claim.scopes, ['read', 'respond', 'create']);
  } finally {
    closeTempDb(dir);
  }
});

test('request-time auth reads use the asynchronous read facade', async () => {
  const { db, dir } = initTempDb();
  const calls = [];
  try {
    const req = jsonRequest('GET');
    const res = jsonResponse();
    const handled = await handleMobileAuthApi(
      req,
      res,
      new URL('http://localhost:3456/api/auth/pairing-requests'),
      {
        db,
        auth: { deviceId: 'loopback' },
        readStore: async (method, ...args) => {
          calls.push({ method, args });
          return [];
        },
      },
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body).requests, []);
    assert.deepEqual(calls.map((entry) => entry.method), ['listPairingRequests']);
  } finally {
    closeTempDb(dir);
  }
});

test('claim passkey begin reuses an existing same-phone credential before creating a new passkey', async () => {
  const { db, dir } = initTempDb();
  const oldEnv = process.env.CTM_AUTH_TEST_WEBAUTHN;
  process.env.CTM_AUTH_TEST_WEBAUTHN = '1';
  try {
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1';
    const firstClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const firstIssued = authStore.finishDeviceClaim(db, {
      claimId: firstClaim.id,
      secret: firstClaim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-recover-api', publicKey: Buffer.from('test-public-key'), counter: 0, transports: ['internal'] },
      userAgent: ua,
    });
    const secondClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond', 'create'],
      origin: 'https://ctm.example.com',
    });

    const beginReq = jsonRequest('POST', { claim: secondClaim.id, secret: secondClaim.secret });
    beginReq.headers.host = 'ctm.example.com';
    beginReq.headers.origin = 'https://ctm.example.com';
    beginReq.headers['user-agent'] = ua;
    beginReq.socket.encrypted = true;
    const beginRes = jsonResponse();
    await handleMobileAuthApi(
      beginReq,
      beginRes,
      new URL('https://ctm.example.com/api/auth/claim/begin-passkey'),
      { db, auth: null },
    );

    assert.equal(beginRes.statusCode, 200);
    const beginPayload = JSON.parse(beginRes.body);
    assert.equal(beginPayload.mode, 'recover');
    assert.equal(beginPayload.options.allowCredentials.length, 1);
    assert.equal(beginPayload.options.allowCredentials[0].id, 'cred-recover-api');

    const finishReq = jsonRequest('POST', {
      claim: secondClaim.id,
      secret: secondClaim.secret,
      mode: 'recover',
      challenge: beginPayload.options.challenge,
      testCredential: { id: 'cred-recover-api', counter: 3 },
    });
    finishReq.headers.host = 'ctm.example.com';
    finishReq.headers.origin = 'https://ctm.example.com';
    finishReq.headers['user-agent'] = ua;
    finishReq.socket.encrypted = true;
    const finishRes = jsonResponse();
    await handleMobileAuthApi(
      finishReq,
      finishRes,
      new URL('https://ctm.example.com/api/auth/claim/finish'),
      { db, auth: null },
    );

    assert.equal(finishRes.statusCode, 200);
    const finishPayload = JSON.parse(finishRes.body);
    assert.equal(finishPayload.mode, 'recover');
    assert.equal(finishPayload.device.id, firstIssued.device.id);
    assert.deepEqual(finishPayload.device.scopes, ['read', 'respond', 'create']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_credentials').get().n, 1);
    assert.match(finishRes.headers['Set-Cookie'], /^ctm_token=/);
  } finally {
    if (oldEnv == null) delete process.env.CTM_AUTH_TEST_WEBAUTHN;
    else process.env.CTM_AUTH_TEST_WEBAUTHN = oldEnv;
    closeTempDb(dir);
  }
});

test('claim passkey begin refuses to create duplicate passkeys for the same phone on a new origin', async () => {
  const { db, dir } = initTempDb();
  try {
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1';
    const oldClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://old.example.com',
    });
    authStore.finishDeviceClaim(db, {
      claimId: oldClaim.id,
      secret: oldClaim.secret,
      rpId: 'old.example.com',
      origin: 'https://old.example.com',
      credential: { id: 'cred-old-origin', publicKey: Buffer.from('test-public-key'), counter: 0 },
      userAgent: ua,
    });
    const newClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://new.example.com',
    });

    const req = jsonRequest('POST', { claim: newClaim.id, secret: newClaim.secret });
    req.headers.host = 'new.example.com';
    req.headers.origin = 'https://new.example.com';
    req.headers['user-agent'] = ua;
    req.socket.encrypted = true;
    const res = jsonResponse();
    await handleMobileAuthApi(
      req,
      res,
      new URL('https://new.example.com/api/auth/claim/begin-passkey'),
      { db, auth: null },
    );

    assert.equal(res.statusCode, 409);
    const payload = JSON.parse(res.body);
    assert.equal(payload.error, 'phone_origin_rotation_required');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_credentials').get().n, 1);
  } finally {
    closeTempDb(dir);
  }
});

test('device claim PATCH updates unclaimed scopes through the API', async () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const req = jsonRequest('PATCH', { scopes: ['read', 'respond', 'create'] });
    const res = jsonResponse();
    const handled = await handleMobileAuthApi(
      req,
      res,
      new URL(`http://localhost:3456/api/auth/device-claims/${encodeURIComponent(claim.id)}`),
      { db, auth: { deviceId: 'loopback' } },
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.claim.scopes, ['read', 'respond', 'create']);
    assert.deepEqual(authStore.verifyDeviceClaimSecret(db, claim.id, claim.secret).scopes, ['read', 'respond', 'create']);
  } finally {
    closeTempDb(dir);
  }
});

test('device claim PATCH updates label and issued token keeps that label', async () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const req = jsonRequest('PATCH', { label: 'Test iPhone', scopes: ['read'] });
    const res = jsonResponse();
    const handled = await handleMobileAuthApi(
      req,
      res,
      new URL(`http://localhost:3456/api/auth/device-claims/${encodeURIComponent(claim.id)}`),
      { db, auth: { deviceId: 'loopback' } },
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.ok, true);
    assert.equal(payload.claim.label, 'Test iPhone');
    assert.deepEqual(payload.claim.scopes, ['read']);

    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-label-update', publicKey: Buffer.from('test-public-key') },
    });
    assert.equal(issued.device.label, 'Test iPhone');
    assert.deepEqual(issued.device.scopes, ['read']);
  } finally {
    closeTempDb(dir);
  }
});

test('device PATCH persists paired phone label through the API', async () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-device-rename', publicKey: Buffer.from('test-public-key') },
    });

    const req = jsonRequest('PATCH', { label: 'Travel iPhone' });
    const res = jsonResponse();
    const handled = await handleMobileAuthApi(
      req,
      res,
      new URL(`http://localhost:3456/api/auth/devices/${encodeURIComponent(issued.device.id)}`),
      { db, auth: { deviceId: 'loopback' } },
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.ok, true);
    assert.equal(payload.device.label, 'Travel iPhone');
    assert.equal(authStore.getDeviceToken(db, issued.device.id).label, 'Travel iPhone');
  } finally {
    closeTempDb(dir);
  }
});

test('device list API includes authorization and connection status', async () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-device-list', publicKey: Buffer.from('test-public-key') },
    });
    db.prepare('UPDATE ctm_device_tokens SET last_used_ua = ? WHERE id = ?')
      .run('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1', issued.device.id);

    const req = jsonRequest('GET');
    const res = jsonResponse();
    const handled = await handleMobileAuthApi(
      req,
      res,
      new URL('http://localhost:3456/api/auth/devices'),
      { db, auth: { deviceId: 'loopback' }, connectedDeviceIds: () => [issued.device.id] },
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.ok, true);
    assert.equal(payload.authorized_device_count, 1);
    assert.equal(payload.connected_device_count, 1);
    assert.equal(payload.devices[0].id, issued.device.id);
    assert.equal(payload.devices[0].authorization_status, 'authorized');
    assert.equal(payload.devices[0].connection_status, 'connected');
    assert.equal(payload.devices[0].connected_now, true);
    assert.equal(payload.devices[0].device_hint, 'iPhone Safari');
    assert.deepEqual(payload.devices[0].credential_origins, ['https://ctm.example.com']);
  } finally {
    closeTempDb(dir);
  }
});

test('tokenCookie sets Secure only for HTTPS pairing', () => {
  assert.match(tokenCookie('tok', true), /HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(tokenCookie('tok', false), /; Secure;/);
  assert.match(tokenCookie('tok', false), /SameSite=Lax/);
});

test('logout-local clears local auth cookies without requiring a valid token', async () => {
  const { db, dir } = initTempDb();
  try {
    const req = jsonRequest('POST');
    req.socket.encrypted = true;
    const res = jsonResponse();
    const handled = await handleMobileAuthApi(
      req,
      res,
      new URL('https://ctm.example.com/api/auth/logout-local'),
      { db, auth: null },
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true });
    assert.equal(Object.keys(res.headers).some((name) => name.toLowerCase() === 'clear-site-data'), false);
    assert.ok(Array.isArray(res.headers['Set-Cookie']));
    assert.match(res.headers['Set-Cookie'][0], /^ctm_token=; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=0$/);
    assert.match(res.headers['Set-Cookie'][1], /^ctm_step_up=; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=0$/);
  } finally {
    closeTempDb(dir);
  }
});

test('stepUpCookie is short-lived and uses the dedicated step-up cookie name', () => {
  assert.match(stepUpCookie('step', true), /^ctm_step_up=step; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/);
  assert.doesNotMatch(stepUpCookie('step', false), /; Secure;/);
  assert.match(stepUpCookie('step', false, 30), /Max-Age=30$/);
});

test('ctm_token cookie lifetime tracks the server-side absolute cap, not a flat year', () => {
  const { tokenCookie } = require('../lib/mobile-auth-api');
  const authStore = require('../lib/mobile-auth-store');
  const cookie = tokenCookie('tok', true);
  const maxAge = Number((cookie.match(/Max-Age=(\d+)/) || [])[1]);
  assert.equal(maxAge, Math.floor(authStore.deviceTokenAbsoluteMaxMs() / 1000));
  // The server hard-rejects the token at the cap, so a longer cookie would only
  // guarantee a stale-cookie 401 after that.
  assert.ok(maxAge <= 90 * 24 * 60 * 60);
});

test('Microsoft owner runtime is exported for server and route integration', () => {
  const runtime = require('../lib/microsoft-owner-runtime');
  assert.equal(typeof runtime.createMicrosoftOwnerRuntime, 'function');
});

test('Microsoft owner runtime creates enrollment candidates, binds by generation, and issues revocable owner sessions', async () => {
  const ownerStore = require('../lib/owner-auth-store');
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const { isLocalOrVerifiedOwnerRequest, validateOwnerWebSocketTicket } = require('../lib/microsoft-owner-server');
  const { publicAuthContext } = require('../lib/auth-context');
  const { dir } = initTempDb();
  const db = dbModule.getDomainDb('core');
  let nowMs = 1_800_000_000_000;
  let requestBody = {};
  let identitySubject = 'owner-subject-primary';
  let oidcFailureCode = '';
  const lifecycleEvents = [];
  const origin = 'https://owner.example';
  const instanceId = 'instance-owner-runtime-test';
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0',
    tenantId: '9188040d-6c67-4c5b-b112-36a304b66dad',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId,
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperties(ownerConfig, {
    clientSecret: { value: 'private-owner-client-secret', enumerable: false },
    fingerprint: { value: 'f'.repeat(64), enumerable: false },
  });

  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/test/private-owner-secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    createOidcAdapter: async (suppliedConfig) => {
      assert.equal(suppliedConfig, ownerConfig);
      assert.equal(Object.keys(suppliedConfig).includes('clientSecret'), false);
      return {
        authorizationUrl({ state, nonce, codeChallenge }) {
          const url = new URL('https://login.microsoftonline.com/authorize');
          url.searchParams.set('state', state);
          url.searchParams.set('nonce', nonce);
          url.searchParams.set('code_challenge', codeChallenge);
          url.searchParams.set('code_challenge_method', 'S256');
          return url.href;
        },
        async redeemCallback({ callbackUrl, state, nonce, codeVerifier }) {
          assert.equal(new URL(callbackUrl).origin, origin);
          assert.ok(state);
          assert.ok(nonce);
          assert.ok(codeVerifier.length >= 43);
          if (oidcFailureCode) {
            const error = new Error('Fixture provider rejection');
            error.code = oidcFailureCode;
            throw error;
          }
          return {
            issuer: ownerConfig.issuer,
            subject: identitySubject,
            tenantId: ownerConfig.tenantId,
            clientId: ownerConfig.clientId,
            authenticatedAt: nowMs,
            displayLabel: '  Owner\u0000 Primary  ',
          };
        },
      };
    },
    readStore: (method, args) => ownerStore.readOwnerAuthStore(db, method, args).value,
    mutateStore: (action, args) => {
      const result = ownerStore.runOwnerAuthMutation(db, action, args);
      if (action === 'completeOwnerLogin' && result?.kind === 'owner') {
        assert.equal(lifecycleEvents.some((event) => event.operation === 'issuance'
          && event.outcome === 'success' && event.sessionHash === require('node:crypto')
            .createHash('sha256').update(result.session.sessionId).digest('hex').slice(0, 16)), false,
        'owner issuance success is not audited before its store transaction returns');
      }
      return result;
    },
    isLocalhost: () => true,
    legacyAuthenticate: async () => ({ authenticated: false, isLoopback: false }),
    now: () => nowMs,
    readJsonRequestBody: async () => requestBody,
    purgeOwnerTickets: () => {},
    audit: (event) => lifecycleEvents.push(event),
  });

  function localReq(method, path) {
    return {
      method,
      headers: { host: 'localhost:3456', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      url: path,
    };
  }

  async function startLogin({ enrollmentId, returnTo } = {}) {
    const startUrl = new URL('/api/auth/microsoft/start', origin);
    if (enrollmentId) startUrl.searchParams.set('enrollmentId', enrollmentId);
    if (returnTo) startUrl.searchParams.set('return_to', returnTo);
    const req = {
      method: 'GET',
      headers: {
        host: new URL(origin).host,
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'cross-site',
      },
      socket: { remoteAddress: '203.0.113.10' },
    };
    const res = jsonResponse();
    await runtime.handlePublic(req, res, startUrl);
    assert.equal(res.statusCode, 303);
    const authorization = new URL(res.headers.Location);
    const transactionCookie = String(res.headers['Set-Cookie']).split(';', 1)[0];
    assert.match(transactionCookie, /^__Host-ctm_owner_tx=[A-Za-z0-9_-]+$/u);
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    return { state: authorization.searchParams.get('state'), transactionCookie };
  }

  async function finishLogin(flow) {
    const callbackUrl = new URL('/api/auth/microsoft/callback', origin);
    callbackUrl.searchParams.set('state', flow.state);
    callbackUrl.searchParams.set('code', 'fake-opaque-code');
    const req = {
      method: 'GET',
      headers: {
        host: new URL(origin).host,
        cookie: flow.transactionCookie,
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'cross-site',
      },
      socket: { remoteAddress: '203.0.113.10' },
    };
    const res = jsonResponse();
    await runtime.handlePublic(req, res, callbackUrl);
    return res;
  }

  try {
    const init = await runtime.initialize();
    assert.equal(init.ready, true);
    assert.equal(init.bound, false);
    const publicStatusResponse = jsonResponse();
    await runtime.handlePublic(
      {
        method: 'GET',
        headers: { host: new URL(origin).host },
        socket: { remoteAddress: '203.0.113.10' },
      },
      publicStatusResponse,
      new URL('/api/auth/owner/status', origin),
    );
    assert.deepEqual(JSON.parse(publicStatusResponse.body), {
      enabled: true,
      loginAvailable: false,
      state: 'unbound',
    });
    assert.equal(Object.hasOwn(JSON.parse(publicStatusResponse.body), 'instanceId'), false);

    // The initial configured binding has generation 0. Setup must pass that exact CAS value.
    requestBody = { expectedGeneration: '0' };
    const stringGenerationResponse = jsonResponse();
    await runtime.handleApi(
      localReq('POST', '/api/setup/microsoft-owner/enrollment'),
      stringGenerationResponse,
      new URL('/api/setup/microsoft-owner/enrollment', 'http://localhost:3456'),
    );
    assert.equal(stringGenerationResponse.statusCode, 400);

    requestBody = { expectedGeneration: 0 };
    const enrollmentResponse = jsonResponse();
    await runtime.handleApi(
      localReq('POST', '/api/setup/microsoft-owner/enrollment'),
      enrollmentResponse,
      new URL('/api/setup/microsoft-owner/enrollment', 'http://localhost:3456'),
    );
    assert.equal(enrollmentResponse.statusCode, 201);
    const enrollment = JSON.parse(enrollmentResponse.body);
    assert.equal(enrollment.enrollmentId.startsWith('enroll_'), true);
    const enrollmentStart = new URL(enrollment.startUrl);
    assert.equal(enrollmentStart.pathname, '/api/auth/microsoft/start');

    const wrongStateFlow = await startLogin({ enrollmentId: enrollment.enrollmentId });
    const wrongStateResponse = await finishLogin({ ...wrongStateFlow, state: `${wrongStateFlow.state}-changed` });
    assert.equal(wrongStateResponse.statusCode, 303);
    const wrongStateTarget = new URL(wrongStateResponse.headers.Location);
    assert.equal(wrongStateTarget.origin, origin);
    assert.equal(wrongStateTarget.pathname, '/owner-login.html');
    assert.equal(wrongStateTarget.searchParams.get('code'), 'owner_transaction_invalid');
    assert.equal(wrongStateTarget.searchParams.has('state'), false);
    assert.equal(String(wrongStateResponse.headers['Set-Cookie']).includes('__Host-ctm_owner='), false);

    const wrongCookieFlow = await startLogin({ enrollmentId: enrollment.enrollmentId });
    const wrongCookieResponse = await finishLogin({
      ...wrongCookieFlow,
      transactionCookie: '__Host-ctm_owner_tx=wrong-browser',
    });
    assert.equal(wrongCookieResponse.statusCode, 303);
    const wrongCookieTarget = new URL(wrongCookieResponse.headers.Location);
    assert.equal(wrongCookieTarget.origin, origin);
    assert.equal(wrongCookieTarget.pathname, '/owner-login.html');
    assert.equal(wrongCookieTarget.searchParams.get('code'), 'owner_transaction_invalid');
    assert.equal(wrongCookieTarget.searchParams.has('state'), false);

    const candidateRes = await finishLogin(await startLogin({ enrollmentId: enrollment.enrollmentId }));
    assert.equal(candidateRes.statusCode, 303);
    assert.match(candidateRes.headers.Location, /^\/owner-pending\.html\?candidate=/u);
    assert.equal(String(candidateRes.headers['Set-Cookie']).includes('__Host-ctm_owner='), false);

    const candidatesResponse = jsonResponse();
    await runtime.handleApi(
      localReq('GET', '/api/setup/microsoft-owner/candidates'),
      candidatesResponse,
      new URL('/api/setup/microsoft-owner/candidates', 'http://localhost:3456'),
    );
    const candidatesPayload = JSON.parse(candidatesResponse.body);
    assert.equal(candidatesPayload.binding.generation, 0);
    assert.equal(candidatesPayload.binding.active, false);
    assert.equal(candidatesPayload.candidates.length, 1);
    assert.match(candidatesPayload.candidates[0].identityFingerprint, /^[a-f0-9]{64}$/u);
    assert.equal(Object.hasOwn(candidatesPayload.candidates[0], 'subject'), false);

    requestBody = {
      expectedGeneration: candidatesPayload.binding.generation + 1,
      enrollmentId: candidatesPayload.candidates[0].enrollmentId,
      candidateId: candidatesPayload.candidates[0].candidateId,
    };
    const casConflictResponse = jsonResponse();
    await runtime.handleApi(
      localReq('POST', '/api/setup/microsoft-owner/bind'),
      casConflictResponse,
      new URL('/api/setup/microsoft-owner/bind', 'http://localhost:3456'),
    );
    assert.equal(casConflictResponse.statusCode, 409);
    assert.equal(JSON.parse(casConflictResponse.body).code, 'owner_generation_conflict');

    requestBody = {
      expectedGeneration: candidatesPayload.binding.generation,
      enrollmentId: candidatesPayload.candidates[0].enrollmentId,
      candidateId: candidatesPayload.candidates[0].candidateId,
    };
    const bindResponse = jsonResponse();
    await runtime.handleApi(
      localReq('POST', '/api/setup/microsoft-owner/bind'),
      bindResponse,
      new URL('/api/setup/microsoft-owner/bind', 'http://localhost:3456'),
    );
    assert.equal(bindResponse.statusCode, 200);
    assert.deepEqual(JSON.parse(bindResponse.body), { bound: true, generation: 1 });

    for (const [providerCode, publicCode] of [
      ['owner_oidc_invalid_response', 'owner_transaction_invalid'],
      ['owner_oidc_unavailable', 'owner_auth_unavailable'],
    ]) {
      oidcFailureCode = providerCode;
      const failedProviderFlow = await startLogin();
      const failedProviderResponse = await finishLogin(failedProviderFlow);
      assert.equal(failedProviderResponse.statusCode, 303);
      const target = new URL(failedProviderResponse.headers.Location);
      assert.equal(target.origin, origin);
      assert.equal(target.pathname, '/owner-login.html');
      assert.equal(target.searchParams.get('code'), publicCode);
      assert.equal(target.searchParams.has('state'), false);
      assert.equal(String(failedProviderResponse.headers['Set-Cookie']).includes('__Host-ctm_owner='), false);
      const stateHash = require('node:crypto').createHash('sha256').update(failedProviderFlow.state).digest('hex');
      const transaction = db.prepare('SELECT status, nonce, code_verifier FROM ctm_owner_oidc_transactions WHERE state_hash = ?').get(stateHash);
      assert.deepEqual(transaction, { status: 'failed', nonce: null, code_verifier: null });
    }
    oidcFailureCode = '';
    identitySubject = 'owner-subject-wrong';
    const wrongAccountResponse = await finishLogin(await startLogin());
    assert.equal(wrongAccountResponse.statusCode, 303);
    const wrongAccountLocation = new URL(wrongAccountResponse.headers.Location);
    assert.equal(wrongAccountLocation.pathname, '/owner-login.html');
    assert.equal(wrongAccountLocation.searchParams.get('code'), 'owner_wrong_account');
    assert.equal(String(wrongAccountResponse.headers['Set-Cookie']).includes('__Host-ctm_owner='), false);
    assert.match(wrongAccountResponse.headers['Referrer-Policy'], /no-referrer/u);

    identitySubject = 'owner-subject-primary';
    const firstOwnerResponse = await finishLogin(await startLogin({ returnTo: '/setup.html' }));
    assert.equal(firstOwnerResponse.statusCode, 303);
    assert.equal(firstOwnerResponse.headers.Location, '/setup.html');
    const firstCookies = firstOwnerResponse.headers['Set-Cookie'];
    assert.ok(Array.isArray(firstCookies));
    const firstOwnerCookie = firstCookies.find((value) => value.startsWith('__Host-ctm_owner=')).split(';', 1)[0];
    assert.ok(firstCookies.some((value) => value.startsWith('ctm_token=;') && value.endsWith('Max-Age=0')));
    assert.match(firstCookies.find((value) => value.startsWith('__Host-ctm_owner=')), /Secure; HttpOnly; SameSite=Lax; Path=\//u);

    const firstAuth = await runtime.authenticateRequest(
      { headers: { cookie: firstOwnerCookie } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(firstAuth.authenticated, true);
    assert.equal(firstAuth.isLoopback, false);
    assert.equal(firstAuth.source, 'microsoft-owner-session');
    assert.deepEqual(firstAuth.principal, { kind: 'owner' });
    assert.deepEqual(Array.from(firstAuth.scopes).sort(), ['admin', 'create', 'read', 'respond']);
    assert.equal(firstAuth.stepUpFresh, false);
    assert.equal(Object.keys(firstAuth).includes('csrfToken'), false);
    assert.equal(JSON.stringify(firstAuth).includes(firstOwnerCookie.split('=')[1]), false);
    const duplicateCookieAuth = await runtime.authenticateRequest({
      headers: { cookie: `${firstOwnerCookie}; ${firstOwnerCookie}` },
    }, new URL('/api/auth/owner/session', origin));
    assert.equal(duplicateCookieAuth.authenticated, false);
    assert.equal(duplicateCookieAuth.failureStatus, 401);
    const mixedCredentialUrl = new URL('/api/auth/owner/session?token=legacy-token', origin);
    const mixedCredentialAuth = await runtime.authenticateRequest({ headers: { cookie: firstOwnerCookie } }, mixedCredentialUrl);
    assert.equal(mixedCredentialAuth.authenticated, false);
    const emptyLegacyParameterAuth = await runtime.authenticateRequest(
      { headers: { cookie: firstOwnerCookie } }, new URL('/api/auth/owner/session?token=', origin),
    );
    assert.equal(emptyLegacyParameterAuth.authenticated, true, 'empty legacy URL decoration is not a bearer credential');
    const duplicateMixedAuth = await runtime.authenticateRequest(
      { headers: { cookie: firstOwnerCookie } }, new URL('/api/auth/owner/session?token=&token=other', origin),
    );
    assert.equal(duplicateMixedAuth.authenticated, false, 'duplicate syntax cannot conceal a conflicting credential');
    const projectedAuth = publicAuthContext(firstAuth);
    assert.equal(Object.hasOwn(projectedAuth, 'csrfToken'), false);
    assert.equal(Object.hasOwn(projectedAuth, 'instanceId'), false);

    const sessionResponse = jsonResponse();
    await runtime.handleApi({
      ...localReq('GET', '/api/auth/owner/session'),
      headers: { host: new URL(origin).host, cookie: firstOwnerCookie },
      ctmAuth: firstAuth,
    }, sessionResponse, new URL('/api/auth/owner/session', origin));
    assert.equal(sessionResponse.statusCode, 200);
    const sessionPayload = JSON.parse(sessionResponse.body);
    assert.equal(typeof sessionPayload.csrfToken, 'string');
    assert.equal(sessionPayload.instanceId, instanceId);
    assert.match(sessionResponse.headers['Referrer-Policy'], /no-referrer/u);

    const badActivityResponse = jsonResponse();
    await runtime.handleApi({
      ...localReq('POST', '/api/auth/owner/activity'),
      headers: {
        host: new URL(origin).host,
        origin,
        cookie: firstOwnerCookie,
        'sec-fetch-site': 'same-origin',
        'x-ctm-csrf': 'wrong',
      },
      ctmAuth: firstAuth,
    }, badActivityResponse, new URL('/api/auth/owner/activity', origin));
    assert.equal(badActivityResponse.statusCode, 403);

    const badOriginResponse = jsonResponse();
    await runtime.handleApi({
      ...localReq('POST', '/api/auth/owner/activity'),
      headers: {
        host: new URL(origin).host,
        origin: 'https://attacker.example',
        cookie: firstOwnerCookie,
        'sec-fetch-site': 'cross-site',
        'x-ctm-csrf': sessionPayload.csrfToken,
      },
      ctmAuth: firstAuth,
    }, badOriginResponse, new URL('/api/auth/owner/activity', origin));
    assert.equal(badOriginResponse.statusCode, 403);

    const activityResponse = jsonResponse();
    await runtime.handleApi({
      ...localReq('POST', '/api/auth/owner/activity'),
      headers: {
        host: new URL(origin).host,
        origin,
        cookie: firstOwnerCookie,
        'sec-fetch-site': 'same-origin',
        'x-ctm-csrf': sessionPayload.csrfToken,
      },
      ctmAuth: firstAuth,
    }, activityResponse, new URL('/api/auth/owner/activity', origin));
    assert.equal(activityResponse.statusCode, 204);

    const secondOwnerResponse = await finishLogin(await startLogin());
    const secondOwnerCookie = secondOwnerResponse.headers['Set-Cookie']
      .find((value) => value.startsWith('__Host-ctm_owner=')).split(';', 1)[0];
    const secondAuth = await runtime.authenticateRequest(
      { headers: { cookie: secondOwnerCookie } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(secondAuth.authenticated, true);

    const ownerTicket = {
      sessionId: firstAuth.ownerSessionId,
      generation: firstAuth.ownerGeneration,
      absoluteExpiresAt: firstAuth.expiresAt,
      idleExpiresAt: firstAuth.idleExpiresAt,
      ticketExpiresAt: nowMs + 10_000,
      origin,
    };
    assert.equal(validateOwnerWebSocketTicket(ownerTicket, firstAuth, origin, nowMs).ok, true);
    assert.equal(validateOwnerWebSocketTicket(ownerTicket, secondAuth, origin, nowMs).code, 'owner_session_invalid');
    assert.equal(validateOwnerWebSocketTicket(ownerTicket, firstAuth, 'https://attacker.example', nowMs).code, 'owner_origin_not_allowed');
    assert.equal(isLocalOrVerifiedOwnerRequest({
      method: 'GET', url: '/api/debug/clients', ctmAuth: firstAuth,
    }, { isLocalhost: () => false }), true);
    assert.equal(isLocalOrVerifiedOwnerRequest({
      method: 'GET', url: '/api/permissions/doctor', ctmAuth: firstAuth,
    }, { isLocalhost: () => false }), true);
    assert.equal(isLocalOrVerifiedOwnerRequest({
      method: 'POST', url: '/api/permissions/memda-register', ctmAuth: firstAuth,
    }, { isLocalhost: () => false }), false);
    assert.equal(isLocalOrVerifiedOwnerRequest({
      method: 'GET', url: '/api/debug/clients', headers: { 'x-ctm-principal': 'owner' },
    }, { isLocalhost: () => false }), false);

    requestBody = { allSessions: true };
    const logoutResponse = jsonResponse();
    await runtime.handleApi({
      ...localReq('POST', '/api/auth/microsoft/logout'),
      headers: {
        host: new URL(origin).host,
        origin,
        cookie: firstOwnerCookie,
        'sec-fetch-site': 'same-origin',
        'x-ctm-csrf': sessionPayload.csrfToken,
      },
      ctmAuth: firstAuth,
    }, logoutResponse, new URL('/api/auth/microsoft/logout', origin));
    assert.equal(logoutResponse.statusCode, 204);
    assert.match(logoutResponse.headers['Set-Cookie'], /^__Host-ctm_owner=;.*Max-Age=0$/u);
    for (const cookie of [firstOwnerCookie, secondOwnerCookie]) {
      const afterLogout = await runtime.authenticateRequest(
        { headers: { cookie } },
        new URL('/api/auth/owner/session', origin),
      );
      assert.equal(afterLogout.authenticated, false);
      assert.equal(afterLogout.failureStatus, 401);
    }
    requestBody = { expectedGeneration: 1 };
    const unbindResponse = jsonResponse();
    await runtime.handleApi(
      localReq('DELETE', '/api/setup/microsoft-owner/binding'),
      unbindResponse,
      new URL('/api/setup/microsoft-owner/binding', 'http://localhost:3456'),
    );
    assert.equal(unbindResponse.statusCode, 200);
    for (const operation of ['issuance', 'activity', 'revoke', 'bind', 'unbind']) {
      assert.ok(lifecycleEvents.some((event) => event.operation === operation && event.outcome === 'success'),
        `successful ${operation} is audited after its store confirmation`);
    }
    assert.ok(lifecycleEvents.some((event) => event.operation === 'issuance' && event.outcome === 'failure'));
    assert.ok(lifecycleEvents.some((event) => event.operation === 'bind' && event.outcome === 'failure'
      && event.code === 'owner_generation_conflict'));
    assert.equal(JSON.stringify(lifecycleEvents).includes('private-owner-client-secret'), false);
    assert.equal(JSON.stringify(lifecycleEvents).includes('/test/private-owner-secret'), false);
    assert.equal(JSON.stringify(lifecycleEvents).includes('owner-subject-primary'), false);
    assert.ok(lifecycleEvents.every((event) => Object.keys(event).every((key) =>
      ['event', 'operation', 'outcome', 'generation', 'sessionHash', 'code'].includes(key))));
  } finally {
    runtime.dispose();
    closeTempDb(dir);
  }
});

test('Microsoft owner initialization leaves empty configuration legacy-ready without probing owner authority', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  let originLookups = 0;
  let identityLookups = 0;
  let reads = 0;
  let mutations = 0;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => false,
    loadSettings: async () => ({ clientId: '', clientSecretFile: '' }),
    resolveCanonicalOrigin: () => { originLookups += 1; return ''; },
    getDurableInstanceId: () => { identityLookups += 1; return ''; },
    readStore: async () => { reads += 1; return null; },
    mutateStore: async () => { mutations += 1; return null; },
  });
  try {
    const status = await runtime.initialize();
    assert.deepEqual({ configured: status.configured, ready: status.ready, bound: status.bound }, {
      configured: false, ready: true, bound: false,
    });
    assert.equal(originLookups, 0);
    assert.equal(identityLookups, 0);
    assert.equal(reads, 0);
    assert.equal(mutations, 0);
  } finally {
    runtime.dispose();
  }
});

test('Microsoft owner partial configuration remains unavailable without probing identity or storage', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  let originLookups = 0;
  let identityLookups = 0;
  let reads = 0;
  let mutations = 0;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: 'configured-client', clientSecretFile: '' }),
    resolveCanonicalOrigin: () => { originLookups += 1; return 'https://owner.example'; },
    getDurableInstanceId: () => { identityLookups += 1; return 'instance'; },
    readStore: async () => { reads += 1; return null; },
    mutateStore: async () => { mutations += 1; return null; },
  });
  try {
    const status = await runtime.initialize();
    assert.deepEqual({ configured: status.configured, ready: status.ready, reason: status.reason }, {
      configured: true, ready: false, reason: 'owner_auth_unavailable',
    });
    assert.equal(originLookups, 0);
    assert.equal(identityLookups, 0);
    assert.equal(reads, 0);
    assert.equal(mutations, 0);
  } finally {
    runtime.dispose();
  }
});

test('Microsoft owner enrollment rejects remote transport before body parsing or store mutation', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const origin = 'https://owner.example';
  const config = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-remote-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(config, 'fingerprint', { value: 'e'.repeat(64), enumerable: false });
  const actions = [];
  let bodyReads = 0;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: config.clientId, clientSecretFile: '/secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => config.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config }),
    readStore: async () => null,
    mutateStore: async (action) => {
      actions.push(action);
      return action === 'reconcileOwnerConfig' ? { binding: { active: false, generation: 0 }, revokedSessionIds: [] } : null;
    },
    isLocalhost: () => false,
    now: () => 1_800_000_000_000,
    readJsonRequestBody: async () => { bodyReads += 1; return { expectedGeneration: 0 }; },
  });
  try {
    await runtime.initialize();
    const res = jsonResponse();
    await runtime.handleApi({
      method: 'POST',
      url: '/api/setup/microsoft-owner/enrollment',
      headers: { host: 'owner.example', 'content-type': 'application/json' },
      socket: { remoteAddress: '203.0.113.20' },
    }, res, new URL('/api/setup/microsoft-owner/enrollment', origin));
    assert.equal(res.statusCode, 403);
    assert.equal(bodyReads, 0);
    assert.deepEqual(actions, ['reconcileOwnerConfig']);
  } finally {
    runtime.dispose();
  }
});

test('failed owner revocation blocks a closing session socket without canceling dispatched work', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const nowMs = 1_800_000_000_000;
  const origin = 'https://owner.example';
  const token = 'fixture-owner-token';
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-admission-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'a'.repeat(64), enumerable: false });
  const session = {
    ok: true,
    sessionId: 'owner_session_admission_test',
    generation: 4,
    csrfToken: 'fixture-csrf-token',
    displayLabel: 'Admission Test Owner',
    expiresAt: nowMs + 600_000,
    idleExpiresAt: nowMs + 300_000,
    instanceId: ownerConfig.instanceId,
    origin,
  };
  let requestBody = {};
  let resolveReadCount = 0;
  let holdResolveReadAt = 0;
  let releaseInitialSocketRead;
  let initialSocketReadStarted;
  let markJobDispatched;
  let finishJob;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/owner-secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => ownerConfig.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    readStore: async (method, args) => {
      assert.equal(method, 'resolveOwnerSession');
      assert.equal(args[0].token, token);
      resolveReadCount += 1;
      if (resolveReadCount === holdResolveReadAt) {
        holdResolveReadAt = 0;
        initialSocketReadStarted();
        return new Promise((resolve) => { releaseInitialSocketRead = () => resolve(session); });
      }
      return session;
    },
    mutateStore: async (action, args) => {
      if (action === 'reconcileOwnerConfig') return { binding: { active: true, generation: 4 }, revokedSessionIds: [] };
      if (action === 'revokeOwnerSessions') {
        throw Object.assign(new Error('revocation worker unavailable'), { code: 'owner_auth_unavailable' });
      }
      throw Object.assign(new Error('unexpected mutation'), { code: 'owner_auth_unavailable' });
    },
    isLocalhost: () => false,
    now: () => nowMs,
    readJsonRequestBody: async () => requestBody,
    purgeOwnerTickets: () => {},
  });

  try {
    await runtime.initialize();
    const ownerCookie = `__Host-ctm_owner=${token}`;
    const auth = await runtime.authenticateRequest(
      { headers: { cookie: ownerCookie } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(auth.authenticated, true);

    const dispatched = new Promise((resolve) => { markJobDispatched = resolve; });
    let jobCompleted = false;
    const runningJob = runtime.runAction(auth, { wsType: 'input' }, () => {
      markJobDispatched();
      return new Promise((resolve) => {
        finishJob = (value) => { jobCompleted = true; resolve(value); };
      });
    });
    await dispatched;

    const ws = {
      readyState: 1,
      sent: 0,
      closed: 0,
      send() { this.sent += 1; },
      close() { this.closed += 1; this.readyState = 3; },
    };
    const socketReadStarted = new Promise((resolve) => { initialSocketReadStarted = resolve; });
    // One private check admits the attach action; the next is the socket controller's
    // initial revalidation, after its send guard and session index are installed.
    holdResolveReadAt = resolveReadCount + 2;
    const pendingAttach = runtime.attachSocket(ws, auth);
    await socketReadStarted;

    requestBody = { allSessions: false };
    const logoutResponse = jsonResponse();
    await runtime.handleApi({
      method: 'POST',
      headers: {
        host: new URL(origin).host,
        origin,
        cookie: ownerCookie,
        'sec-fetch-site': 'same-origin',
        'x-ctm-csrf': session.csrfToken,
      },
      ctmAuth: auth,
      socket: { remoteAddress: '203.0.113.7' },
    }, logoutResponse, new URL('/api/auth/microsoft/logout', origin));
    assert.equal(logoutResponse.statusCode, 503);
    assert.equal(JSON.parse(logoutResponse.body).retryable, true);
    assert.equal(jobCompleted, false);
    assert.equal(ws.closed, 1, 'logout failure closes the socket already registered for initial validation');

    const stillValidCookie = await runtime.authenticateRequest(
      { headers: { cookie: ownerCookie } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(stillValidCookie.authenticated, true, 'the simulated store failure leaves the DB cookie row readable');
    const newWs = {
      readyState: 1,
      sent: 0,
      closed: 0,
      send() { this.sent += 1; },
      close() { this.closed += 1; this.readyState = 3; },
    };
    assert.equal(await runtime.attachSocket(newWs, stillValidCookie), false);
    assert.equal(runtime.socketFailure(newWs).code, 'owner_session_revoked');
    assert.equal(newWs.sent, 0);
    releaseInitialSocketRead();
    assert.equal(await pendingAttach, false);
    assert.equal(ws.sent, 0, 'no protected output may escape a rejected initial socket admission');

    finishJob('completed-after-revocation-attempt');
    assert.equal(await runningJob, 'completed-after-revocation-attempt');
    assert.equal(jobCompleted, true, 'already-dispatched work is allowed to finish');
  } finally {
    runtime.dispose();
  }
});

test('all-session logout fences held admissions and revokes without a 512-session fanout cap', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const origin = 'https://owner.example';
  const nowMs = 1_800_000_000_000;
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-global-fence-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'b'.repeat(64), enumerable: false });
  const sessions = new Map();
  for (let index = 0; index < 513; index += 1) {
    const token = `owner-token-${index}`;
    sessions.set(token, {
      ok: true,
      sessionId: `owner_session_${index}`,
      generation: 1,
      csrfToken: `csrf-${index}`,
      displayLabel: `Owner ${index}`,
      expiresAt: nowMs + 600_000,
      idleExpiresAt: nowMs + 300_000,
      instanceId: ownerConfig.instanceId,
      origin,
    });
  }
  let holdToken = '';
  let signalHeldValidation;
  let releaseHeldValidation;
  let startRevocation;
  let commitRevocation;
  let revokeCalls = 0;
  let revoked = false;
  let dispatchBegan = false;
  let requestBody = {};
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => ownerConfig.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    readStore: async (method, args) => {
      assert.equal(method, 'resolveOwnerSession');
      const token = args[0].token;
      const stored = sessions.get(token);
      if (!stored || revoked) return { ok: false, code: 'revoked' };
      const snapshot = { ...stored };
      if (token === holdToken) {
        holdToken = '';
        signalHeldValidation();
        return new Promise((resolve) => { releaseHeldValidation = () => resolve(snapshot); });
      }
      return snapshot;
    },
    mutateStore: async (action, args) => {
      if (action === 'reconcileOwnerConfig') return { binding: { active: true, generation: 1 }, revokedSessionIds: [] };
      if (action === 'revokeOwnerSessions' && args[0].allSessions === true) {
        revokeCalls += 1;
        startRevocation();
        return new Promise((resolve) => {
          commitRevocation = () => {
            revoked = true;
            resolve({ revokedSessionIds: Array.from(sessions.values(), (session) => session.sessionId) });
          };
        });
      }
      throw Object.assign(new Error('unexpected owner mutation'), { code: 'owner_auth_unavailable' });
    },
    isLocalhost: () => false,
    now: () => nowMs,
    readJsonRequestBody: async () => requestBody,
    purgeOwnerTickets: () => {},
  });
  try {
    await runtime.initialize();
    const cookie = (index) => `__Host-ctm_owner=owner-token-${index}`;
    const historicalAuths = [];
    for (let index = 0; index < 513; index += 1) {
      historicalAuths.push(await runtime.authenticateRequest(
        { headers: { cookie: cookie(index) } },
        new URL('/api/auth/owner/session', origin),
      ));
    }
    const firstAuth = historicalAuths[0];
    const lastAuth = historicalAuths[512];

    const ws = new EventEmitter();
    ws.readyState = 1;
    let protectedSends = 0;
    ws.send = () => { protectedSends += 1; };
    ws.close = (code, reason) => { ws.readyState = 3; ws.closeCode = code; ws.closeReason = reason; ws.emit('close'); };
    assert.equal(await runtime.attachSocket(ws, lastAuth), true);

    const heldValidation = new Promise((resolve) => { signalHeldValidation = resolve; });
    holdToken = 'owner-token-512';
    const pendingB = runtime.runAction(lastAuth, { wsType: 'input' }, () => {
      dispatchBegan = true;
    });
    await heldValidation;
    assert.equal(dispatchBegan, false);

    let revokeStarted;
    const revokeReady = new Promise((resolve) => { revokeStarted = resolve; });
    startRevocation = revokeStarted;
    requestBody = { allSessions: true };
    const logoutResponse = jsonResponse();
    const logout = runtime.handleApi({
      method: 'POST',
      headers: {
        host: new URL(origin).host,
        origin,
        cookie: cookie(0),
        'sec-fetch-site': 'same-origin',
        'x-ctm-csrf': 'csrf-0',
      },
      ctmAuth: firstAuth,
      socket: { remoteAddress: '203.0.113.8' },
    }, logoutResponse, new URL('/api/auth/microsoft/logout', origin));
    const raceResult = await Promise.race([
      revokeReady.then(() => 'revocation-started'),
      logout.then(() => 'logout-returned'),
    ]);
    assert.equal(raceResult, 'revocation-started', 'global revocation is attempted despite more than 512 historical sessions');

    const newAuthDuringTransition = await runtime.authenticateRequest(
      { headers: { cookie: ' __Host-ctm_owner=owner-token-511' } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(newAuthDuringTransition.failureStatus, 503);
    commitRevocation();
    await logout;
    assert.equal(logoutResponse.statusCode, 204);
    assert.equal(revokeCalls, 1);
    assert.equal(ws.readyState, 3);
    ws.send('protected-after-logout');
    assert.equal(protectedSends, 0);

    releaseHeldValidation();
    await assert.rejects(pendingB);
    assert.equal(dispatchBegan, false, 'an admission from the prior global epoch cannot dispatch after revocation commit');
  } finally {
    runtime.dispose();
  }
});

test('Microsoft owner initialization retries after cooldown through status with one in-flight reconciliation', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const origin = 'https://owner-retry.example';
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-retry-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'e'.repeat(64), enumerable: false });
  let nowMs = 1_800_000_000_000;
  let reconcileCalls = 0;
  let signalRetryStarted;
  let releaseRetry;
  const retryStarted = new Promise((resolve) => { signalRetryStarted = resolve; });
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => ownerConfig.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    readStore: async () => null,
    mutateStore: async (action) => {
      if (action !== 'reconcileOwnerConfig') throw new Error(`unexpected owner mutation: ${action}`);
      reconcileCalls += 1;
      if (reconcileCalls === 1) throw Object.assign(new Error('transient reconcile failure'), { code: 'owner_auth_unavailable' });
      signalRetryStarted();
      return new Promise((resolve) => { releaseRetry = () => resolve({ binding: { active: true, generation: 4 }, revokedSessionIds: [] }); });
    },
    now: () => nowMs,
  });

  try {
    const failed = await runtime.initialize();
    assert.equal(failed.ready, false);
    assert.equal(reconcileCalls, 1);

    const cooldownStatus = jsonResponse();
    await runtime.handlePublic({ method: 'GET', headers: { host: new URL(origin).host } }, cooldownStatus,
      new URL('/api/auth/owner/status', origin));
    assert.equal(cooldownStatus.statusCode, 503);
    assert.equal(reconcileCalls, 1, 'cooldown status does not immediately retry the failed reconciliation');

    nowMs += 5_000;
    const recoveredStatus = jsonResponse();
    const recovery = runtime.handlePublic({ method: 'GET', headers: { host: new URL(origin).host } }, recoveredStatus,
      new URL('/api/auth/owner/status', origin));
    await retryStarted;
    const concurrentInitialize = runtime.initialize();
    const unavailableDuringRetry = await runtime.authenticateRequest(
      { headers: { cookie: '__Host-ctm_owner=unavailable-during-retry' } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(unavailableDuringRetry.failureStatus, 503);
    assert.equal(reconcileCalls, 2, 'concurrent callers share the active retry');
    releaseRetry();
    const [handled, status] = await Promise.all([recovery, concurrentInitialize]);
    assert.equal(handled, true);
    assert.equal(status.ready, true);
    assert.equal(runtime.status().ready, true);
    assert.equal(recoveredStatus.statusCode, 200);
  } finally {
    runtime.dispose();
  }
});

test('Microsoft owner status can recover a settings failure before the pinned origin is loaded', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const origin = 'https://owner-settings-retry.example';
  let clock = 1_800_000_000_000;
  let loads = 0;
  const config = {
    clientId: '00000000-0000-4000-8000-000000000123',
    canonicalOrigin: origin,
    instanceId: 'settings-retry-instance',
    fingerprint: 'f'.repeat(64),
  };
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => {
      loads += 1;
      if (loads === 1) throw new Error('temporary settings read failure');
      return { clientId: config.clientId, clientSecretFile: '/private/fixture-secret' };
    },
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => config.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config }),
    readStore: async () => null,
    mutateStore: async () => ({ binding: { active: true, generation: 1 }, revokedSessionIds: [] }),
    now: () => clock,
  });
  try {
    assert.equal((await runtime.initialize()).ready, false);
    assert.equal(runtime.status().origin, '');
    clock += 5_000;
    const response = jsonResponse();
    await runtime.handlePublic({ method: 'GET', headers: { host: new URL(origin).host } }, response,
      new URL('/api/auth/owner/status', origin));
    assert.equal(response.statusCode, 200);
    assert.equal(loads, 2);
    assert.equal(runtime.status().ready, true);
  } finally {
    runtime.dispose();
  }
});

test('Microsoft owner public start limits trusted transport clients and process allocation before OIDC', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const { createOwnerPublicAuthAdmission } = require('../lib/owner-public-auth-admission');
  const origin = 'https://owner-limit.example';
  const nowMs = 1_800_000_000_000;
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-limit-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'f'.repeat(64), enumerable: false });
  const limiter = createOwnerPublicAuthAdmission({
    now: () => nowMs,
    clientKey: (req) => req.socket.remoteAddress,
    clientLimit: 1,
    processLimit: 2,
    windowMs: 60_000,
    maxClients: 4,
  });
  let oidcCalls = 0;
  let authorizationCalls = 0;
  let transactionAllocations = 0;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => ownerConfig.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    createOidcAdapter: () => {
      oidcCalls += 1;
      return { authorizationUrl: () => {
        authorizationCalls += 1;
        return 'https://login.microsoftonline.com/authorize';
      } };
    },
    readStore: async () => null,
    mutateStore: async (action) => {
      if (action === 'reconcileOwnerConfig') return { binding: { active: true, generation: 1 }, revokedSessionIds: [] };
      if (action === 'cleanupOwnerArtifacts') return { deleted: 0 };
      if (action === 'createOidcTransaction') {
        transactionAllocations += 1;
        return { id: `owner_limit_transaction_${transactionAllocations}` };
      }
      throw new Error(`unexpected owner mutation: ${action}`);
    },
    now: () => nowMs,
    publicAuthAdmission: limiter,
    publicAuthClientKey: (req) => req.socket.remoteAddress,
  });

  const start = async (remoteAddress, forwardedFor) => {
    const response = jsonResponse();
    await runtime.handlePublic({
      method: 'GET',
      headers: {
        host: new URL(origin).host,
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'cross-site',
        'x-forwarded-for': forwardedFor,
      },
      socket: { remoteAddress },
    }, response, new URL('/api/auth/microsoft/start', origin));
    return response;
  };

  try {
    await runtime.initialize();
    const firstClientStart = await start('203.0.113.10', '203.0.113.99');
    assert.equal(firstClientStart.statusCode, 303);
    const sameTransportWithForgedForward = await start('203.0.113.10', '203.0.113.11');
    assert.equal(sameTransportWithForgedForward.statusCode, 429);
    assert.equal(sameTransportWithForgedForward.headers['Cache-Control'], 'no-store');
    assert.equal(sameTransportWithForgedForward.headers['Referrer-Policy'], 'no-referrer');
    assert.equal(sameTransportWithForgedForward.headers['Retry-After'], '60');
    const secondClientStart = await start('203.0.113.11', '203.0.113.10');
    assert.equal(secondClientStart.statusCode, 303, 'forwarded headers do not merge transport clients');
    const processLimitedStart = await start('203.0.113.12', '203.0.113.10');
    assert.equal(processLimitedStart.statusCode, 429, 'the independent process bucket bounds aggregate OIDC allocation');
    assert.equal(oidcCalls, 1, 'the OIDC adapter remains singleflight and memoized');
    assert.equal(authorizationCalls, 2, 'rate-limited requests are rejected before requesting an authorization URL');
    assert.equal(transactionAllocations, 2);
  } finally {
    runtime.dispose();
  }
});

test('Microsoft owner bind fences old admissions, serializes global transitions, and keeps uncertain revocation closed', async () => {
  const { EventEmitter } = require('node:events');
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const origin = 'https://owner-transition.example';
  const nowMs = 1_800_000_000_000;
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-transition-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'a'.repeat(64), enumerable: false });
  const session = {
    ok: true,
    sessionId: 'owner_session_transition',
    generation: 1,
    csrfToken: 'private-transition-csrf',
    displayLabel: 'Transition owner',
    expiresAt: nowMs + 600_000,
    idleExpiresAt: nowMs + 300_000,
    instanceId: ownerConfig.instanceId,
    origin,
  };
  let requestBody = {};
  let holdValidation = false;
  let signalValidation;
  let releaseValidation;
  let signalBind;
  let releaseBind;
  const validationHeld = new Promise((resolve) => { signalValidation = resolve; });
  const bindStarted = new Promise((resolve) => { signalBind = resolve; });
  let bindCalls = 0;
  let unbindCalls = 0;
  let revokeCalls = 0;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => ownerConfig.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    readStore: async (method, args) => {
      assert.equal(method, 'resolveOwnerSession');
      if (args[0].token !== 'owner-transition-token') return { ok: false, code: 'missing' };
      if (holdValidation) {
        holdValidation = false;
        signalValidation();
        return new Promise((resolve) => { releaseValidation = () => resolve({ ...session }); });
      }
      return { ...session };
    },
    mutateStore: async (action, args) => {
      if (action === 'reconcileOwnerConfig') return { binding: { active: true, generation: 1 }, revokedSessionIds: [] };
      if (action === 'bindOwnerCandidate') {
        bindCalls += 1;
        signalBind();
        return new Promise((resolve) => { releaseBind = () => {
          session.generation = 2;
          resolve({ binding: { active: true, generation: 2 }, revokedSessionIds: [] });
        }; });
      }
      if (action === 'unbindOwner') {
        unbindCalls += 1;
        return { binding: { active: false, generation: 3 }, revokedSessionIds: [] };
      }
      if (action === 'revokeOwnerSessions' && args[0].allSessions === true) {
        revokeCalls += 1;
        throw Object.assign(new Error('uncertain owner write'), { code: 'owner_auth_unavailable' });
      }
      throw new Error(`unexpected owner mutation: ${action}`);
    },
    isLocalhost: () => true,
    now: () => nowMs,
    readJsonRequestBody: async () => requestBody,
    purgeOwnerTickets: () => {},
  });
  try {
    await runtime.initialize();
    const auth = await runtime.authenticateRequest(
      { headers: { cookie: '__Host-ctm_owner=owner-transition-token' } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(auth.authenticated, true);
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.send = () => {};
    socket.close = () => { socket.readyState = 3; socket.emit('close'); };
    assert.equal(await runtime.attachSocket(socket, auth), true);

    let dispatchBegan = false;
    holdValidation = true;
    const pendingAdmission = runtime.runAction(auth, { wsType: 'input' }, () => { dispatchBegan = true; });
    await validationHeld;

    requestBody = { expectedGeneration: 1, enrollmentId: 'enroll_transition', candidateId: 'candidate_transition' };
    const bindResponse = jsonResponse();
    const bind = runtime.handleApi({
      method: 'POST', headers: { host: 'localhost:3456', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
    }, bindResponse, new URL('/api/setup/microsoft-owner/bind', 'http://localhost:3456'));
    await bindStarted;

    const authDuringBind = await runtime.authenticateRequest(
      { headers: { cookie: '__Host-ctm_owner=owner-transition-token' } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(authDuringBind.failureStatus, 503);
    const newSocket = new EventEmitter();
    newSocket.readyState = 1;
    newSocket.send = () => {};
    newSocket.close = () => { newSocket.readyState = 3; };
    assert.equal(await runtime.attachSocket(newSocket, auth), false);
    assert.equal(runtime.socketFailure(newSocket).status, 503);
    await assert.rejects(runtime.runAction(auth, { wsType: 'input' }, () => {}), { code: 'owner_auth_unavailable' });

    requestBody = { expectedGeneration: 2 };
    const unbindResponse = jsonResponse();
    await runtime.handleApi({
      method: 'DELETE', headers: { host: 'localhost:3456', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
    }, unbindResponse, new URL('/api/setup/microsoft-owner/binding', 'http://localhost:3456'));
    assert.equal(unbindResponse.statusCode, 503);
    assert.equal(unbindCalls, 0, 'a concurrent unbind cannot clear the active bind transition');

    releaseBind();
    await bind;
    assert.equal(bindResponse.statusCode, 200);
    assert.equal(bindCalls, 1);
    assert.equal(socket.readyState, 3, 'committed global binding closes every owned socket');
    releaseValidation();
    await assert.rejects(pendingAdmission);
    assert.equal(dispatchBegan, false, 'a pre-transition validation cannot dispatch after bind commits');

    const freshAuth = await runtime.authenticateRequest(
      { headers: { cookie: '__Host-ctm_owner=owner-transition-token' } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(freshAuth.authenticated, true);
    requestBody = { allSessions: true };
    const invalidCookieLogout = jsonResponse();
    await runtime.handleApi({
      method: 'POST',
      headers: {
        host: new URL(origin).host, origin, cookie: '__Host-ctm_owner=invalid-token',
        'sec-fetch-site': 'same-origin',
      },
      socket: { remoteAddress: '203.0.113.20' },
    }, invalidCookieLogout, new URL('/api/auth/microsoft/logout', origin));
    assert.equal(invalidCookieLogout.statusCode, 204);
    assert.equal(revokeCalls, 0, 'an invalid cookie can clear itself but cannot trigger global revocation');
    const logoutResponse = jsonResponse();
    await runtime.handleApi({
      method: 'POST',
      headers: {
        host: new URL(origin).host, origin, cookie: '__Host-ctm_owner=owner-transition-token',
        'sec-fetch-site': 'same-origin', 'x-ctm-csrf': 'private-transition-csrf',
      },
      ctmAuth: freshAuth,
      socket: { remoteAddress: '203.0.113.20' },
    }, logoutResponse, new URL('/api/auth/microsoft/logout', origin));
    assert.equal(logoutResponse.statusCode, 503);
    assert.equal(revokeCalls, 1);
    const unavailableAfterUncertainWrite = await runtime.authenticateRequest(
      { headers: { cookie: '__Host-ctm_owner=owner-transition-token' } },
      new URL('/api/auth/owner/session', origin),
    );
    assert.equal(unavailableAfterUncertainWrite.failureStatus, 503);
    assert.equal(runtime.status().ready, false);
  } finally {
    runtime.dispose();
  }
});

test('uncertain local bind and unbind immediately fence all protected socket output', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  for (const [method, pathname] of [
    ['POST', '/api/setup/microsoft-owner/bind'],
    ['DELETE', '/api/setup/microsoft-owner/binding'],
  ]) {
    const origin = 'https://owner-uncertain-binding.example';
    const timestamp = 1_800_000_000_000;
    const config = {
      clientId: '00000000-0000-4000-8000-000000000123',
      canonicalOrigin: origin, instanceId: 'uncertain-binding-instance', fingerprint: 'a'.repeat(64),
    };
    const session = {
      ok: true, sessionId: 'uncertain-binding-session', generation: 1,
      csrfToken: 'fixture-csrf', expiresAt: timestamp + 600_000, idleExpiresAt: timestamp + 300_000,
    };
    let purgedAll = 0;
    const runtime = createMicrosoftOwnerRuntime({
      isConfigured: () => true,
      loadSettings: async () => ({ clientId: config.clientId, clientSecretFile: '/private/fixture-secret' }),
      resolveCanonicalOrigin: () => origin,
      getDurableInstanceId: () => config.instanceId,
      loadOwnerConfig: async () => ({ ok: true, config }),
      readStore: async () => ({ ...session }),
      mutateStore: async (action) => {
        if (action === 'reconcileOwnerConfig') return { binding: { active: true, generation: 1 }, revokedSessionIds: [] };
        throw Object.assign(new Error('uncertain durable write'), { code: 'owner_auth_unavailable' });
      },
      isLocalhost: () => true,
      now: () => timestamp,
      readJsonRequestBody: async () => ({ expectedGeneration: 1, enrollmentId: 'fixture-enrollment', candidateId: 'fixture-candidate' }),
      purgeOwnerTickets: (ids) => { if (ids === null) purgedAll += 1; },
    });
    try {
      await runtime.initialize();
      const auth = await runtime.authenticateRequest({ headers: { cookie: '__Host-ctm_owner=fixture-owner-token' } },
        new URL('/api/auth/owner/session', origin));
      let output = 0;
      const socket = new EventEmitter();
      socket.readyState = 1;
      socket.send = () => { output += 1; };
      socket.close = () => { socket.readyState = 3; socket.emit('close'); };
      assert.equal(await runtime.attachSocket(socket, auth), true);
      const response = jsonResponse();
      await runtime.handleApi({ method, headers: { host: 'localhost' } }, response, new URL(pathname, 'http://localhost'));
      assert.equal(response.statusCode, 503);
      assert.equal(runtime.status().ready, false);
      socket.send('protected-output-after-uncertain-write');
      assert.equal(socket.readyState, 3, pathname);
      assert.equal(output, 0, pathname);
      assert.equal(purgedAll, 1, pathname);
    } finally { runtime.dispose(); }
  }
});

test('owner ticket purge and lifecycle audit projections preserve separate device authority and redact secrets', () => {
  const { purgeOwnerTickets } = require('../lib/microsoft-owner-server');
  const { ownerLifecycleDetails, createOwnerLifecycleAudit } = require('../lib/owner-auth-audit');
  const records = new Map([
    ['device-ticket', { auth: { deviceId: 'fixture-device' } }],
    ['owner-a', { owner: { sessionId: 'fixture-a' } }],
    ['owner-b', { owner: { sessionId: 'fixture-b' } }],
  ]);
  assert.equal(purgeOwnerTickets(records, ['fixture-a']), 1);
  assert.equal(records.has('owner-b'), true);
  assert.equal(purgeOwnerTickets(records, null), 1);
  assert.deepEqual(Array.from(records.keys()), ['device-ticket']);
  const event = {
    event: 'microsoft_owner_lifecycle', operation: 'bind', outcome: 'success', generation: 2,
    sessionHash: 'a'.repeat(16), code: 'owner_auth_ready',
    cookie: 'fixture-private-cookie', csrfToken: 'fixture-private-csrf', subject: 'fixture-private-subject',
  };
  const safe = ownerLifecycleDetails(event);
  assert.deepEqual(Object.keys(safe), ['event', 'operation', 'outcome', 'generation', 'sessionHash', 'code']);
  let emitted;
  createOwnerLifecycleAudit((value) => { emitted = value; })(event);
  assert.deepEqual(emitted.ownerLifecycle, safe);
  assert.equal(emitted.decision.ok, true);
  assert.equal(ownerLifecycleDetails({ event: 'arbitrary' }), null);
  assert.equal(JSON.stringify(emitted).includes('fixture-private'), false);
});

test('owner auth-me and ticket handlers set private-response headers and project no session secrets', () => {
  const accessApi = require('../lib/api/access');
  const { publicAuthContext } = require('../lib/auth-context');
  const auth = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner_session_api_headers',
    ownerGeneration: 2,
    ownerExpiresAt: 1900000000000,
    ownerIdleExpiresAt: 1899999900000,
    displayLabel: 'Owner Header Test',
    deviceId: 'owner:owner_session_api_headers',
    scopes: new Set(['admin', 'read']),
    stepUpFresh: false,
    csrfToken: 'private-csrf-value',
    ownerCookie: 'private-cookie-value',
  };
  accessApi.configure({
    createWsAuthTicket: () => ({ ticket: 'opaque-ws-ticket', expiresAt: 1900000000000 }),
    getTokenFromCookie: () => null,
    publicAuthContext,
  });

  const authMeResponse = jsonResponse();
  accessApi.handleAuthMe({ headers: {}, ctmAuth: auth }, authMeResponse);
  assert.equal(authMeResponse.statusCode, 200);
  assert.equal(authMeResponse.headers['Cache-Control'], 'no-store');
  assert.equal(authMeResponse.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(authMeResponse.body.includes('private-csrf-value'), false);
  assert.equal(authMeResponse.body.includes('private-cookie-value'), false);

  const ticketResponse = jsonResponse();
  accessApi.handleWsTicket({ ctmAuth: auth }, ticketResponse);
  assert.equal(ticketResponse.statusCode, 200);
  assert.equal(ticketResponse.headers['Cache-Control'], 'no-store');
  assert.equal(ticketResponse.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(JSON.parse(ticketResponse.body).ticket, 'opaque-ws-ticket');
});

test('permission doctor and debug clients accept only loopback or manifest-approved owner capability', async () => {
  const { isLocalOrVerifiedOwnerRequest } = require('../lib/microsoft-owner-server');
  const permissionsApi = require('../lib/api/permissions');
  const miscOpsApi = require('../lib/api/misc-ops');
  const auth = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner_session_local_human',
    ownerGeneration: 1,
    ownerExpiresAt: 1900000000000,
    ownerIdleExpiresAt: 1899999900000,
    scopes: new Set(['admin', 'read']),
    stepUpFresh: false,
  };
  const localOrOwner = (req) => isLocalOrVerifiedOwnerRequest(req, {
    isLocalhost: (request) => request.loopback === true,
  });
  const sendJson = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  permissionsApi.configure({
    isLocalOrVerifiedOwner: localOrOwner,
    buildPermissionBridgeDoctor: async () => ({ ok: true }),
    sendJsonResponse: sendJson,
  });
  miscOpsApi.configure({
    isLocalOrVerifiedOwner: localOrOwner,
    isLocalhost: (req) => req.loopback === true,
    wss: { clients: new Set() },
    clientBuildDiagnosticDetails: () => ({}),
    attachedSessionIds: () => [],
    _runCtmDbWorkerOp: async (op, payload) => {
      assert.equal(op, 'runDbMutation');
      assert.equal(payload.action, 'redriveConversationSourceDebt');
      return 1;
    },
    _clearConversationFreshnessDebt: () => {},
    requestTargetedConversationImport: async () => {},
    requestConversationImport: () => {},
  });

  const doctorResponse = jsonResponse();
  await permissionsApi.handleDoctor({ method: 'GET', url: '/api/permissions/doctor', ctmAuth: auth }, doctorResponse);
  assert.equal(doctorResponse.statusCode, 200);

  const debugResponse = jsonResponse();
  miscOpsApi.handleDebugClients({ method: 'GET', url: '/api/debug/clients', ctmAuth: auth }, debugResponse);
  assert.equal(debugResponse.statusCode, 200);

  const forged = { method: 'GET', url: '/api/permissions/doctor', headers: { 'x-ctm-principal': 'owner' } };
  assert.equal(localOrOwner(forged), false);
  assert.equal(localOrOwner({ method: 'GET', url: '/api/permissions/doctor', loopback: true }), true);

  const maintenanceResponse = jsonResponse();
  await miscOpsApi.handleConversationDebtRedrive(
    { method: 'POST', url: '/api/conversation/debt/redrive', ctmAuth: auth, loopback: false },
    maintenanceResponse,
    new URL('http://localhost/api/conversation/debt/redrive?source=fixture'),
  );
  assert.equal(maintenanceResponse.statusCode, 200);
  assert.equal(JSON.parse(maintenanceResponse.body).changed, 1);
  const deniedResponse = jsonResponse();
  await miscOpsApi.handleConversationDebtRedrive(
    { method: 'POST', url: '/api/conversation/debt/redrive', loopback: false },
    deniedResponse,
    new URL('http://localhost/api/conversation/debt/redrive?source=fixture'),
  );
  assert.equal(deniedResponse.statusCode, 403);
});

test('Microsoft owner artifact cleanup uses its bounded mutation after readiness and login start', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const origin = 'https://owner-cleanup.example';
  const nowMs = 1_800_000_123_000;
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-cleanup-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    transactionTtlMs: 120_000, /* fake-clock: an owner TTL read only against this runtime's injected now() (lib/microsoft-owner-runtime.js); no real timer */
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'c'.repeat(64), enumerable: false });
  const mutations = [];
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/owner-secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => ownerConfig.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    createOidcAdapter: async () => ({ authorizationUrl: () => 'https://login.microsoftonline.com/authorize' }),
    readStore: async () => null,
    mutateStore: async (action, args) => {
      mutations.push({ action, args });
      if (action === 'reconcileOwnerConfig') return { binding: { active: true, generation: 1 }, revokedSessionIds: [] };
      if (action === 'cleanupOwnerArtifacts') return { deleted: 0 };
      if (action === 'createOidcTransaction') return { id: 'owner_cleanup_transaction' };
      throw new Error(`unexpected owner mutation: ${action}`);
    },
    isLocalhost: () => false,
    now: () => nowMs,
  });

  try {
    const status = await runtime.initialize();
    assert.equal(status.ready, true);
    const startupCleanup = await runtime.cleanupArtifacts();
    assert.equal(startupCleanup.ok, true, 'the startup ready hook can clean owner artifacts');
    const cleanupCalls = () => mutations.filter((entry) => entry.action === 'cleanupOwnerArtifacts');
    assert.equal(cleanupCalls().length, 1, 'ready startup cleanup uses the bounded owner mutation');
    assert.deepEqual(cleanupCalls()[0].args, [{ now: nowMs, limit: 256 }]);

    const response = jsonResponse();
    await runtime.handlePublic({
      method: 'GET',
      headers: {
        host: new URL(origin).host,
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'cross-site',
      },
      socket: { remoteAddress: '203.0.113.19' },
    }, response, new URL('/api/auth/microsoft/start', origin));
    assert.equal(response.statusCode, 303);
    assert.equal(cleanupCalls().length, 2, 'login start also cleans before creating a transaction');
    assert.deepEqual(cleanupCalls()[1].args, [{ now: nowMs, limit: 256 }]);
    assert.equal(mutations.some((entry) => entry.action === 'recordOwnerActivity'), false);
  } finally {
    runtime.dispose();
  }
});

test('Microsoft owner artifact cleanup skips unavailable states and sanitizes maintenance errors', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  let releaseSettings;
  const initializing = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: () => new Promise((resolve) => { releaseSettings = resolve; }),
    readStore: async () => null,
    mutateStore: async () => { throw new Error('must not mutate during initialization'); },
  });
  const initPending = initializing.initialize();
  try {
    assert.equal((await initializing.cleanupArtifacts()).skipped, true);
    releaseSettings({ clientId: '', clientSecretFile: '' });
    await initPending;
    assert.equal((await initializing.cleanupArtifacts()).skipped, true, 'unset owner configuration is a no-op');
  } finally {
    initializing.dispose();
  }

  const origin = 'https://owner-cleanup-error.example';
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/consumers/v2.0',
    tenantId: 'consumers',
    clientId: '00000000-0000-4000-8000-000000000123',
    instanceId: 'instance-owner-cleanup-error-test',
    canonicalOrigin: origin,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    sessionAbsoluteMs: 1_200_000,
    sessionIdleMs: 300_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'd'.repeat(64), enumerable: false });
  const audit = [];
  let cleanupCalls = 0;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/owner-secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => ownerConfig.instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    readStore: async () => null,
    mutateStore: async (action) => {
      if (action === 'reconcileOwnerConfig') return { binding: { active: true, generation: 1 }, revokedSessionIds: [] };
      if (action === 'cleanupOwnerArtifacts') {
        cleanupCalls += 1;
        throw new Error('private owner identity and token must not be reported');
      }
      return null;
    },
    audit: (event) => audit.push(event),
  });
  try {
    await runtime.initialize();
    await runtime.cleanupArtifacts();
    assert.equal(cleanupCalls, 1, 'startup attempts one bounded cleanup');
    assert.equal((await runtime.cleanupArtifacts()).code, 'owner_auth_unavailable');
    assert.equal(cleanupCalls, 2);
    assert.equal(JSON.stringify(audit).includes('private owner identity'), false);
    assert.ok(audit.every((event) => event.code === 'owner_auth_unavailable'));
    runtime.dispose();
    assert.equal((await runtime.cleanupArtifacts()).skipped, true, 'disposed runtimes cannot clean owner artifacts');
    assert.equal(cleanupCalls, 2);
  } finally {
    runtime.dispose();
  }
});
