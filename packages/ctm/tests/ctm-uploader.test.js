'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { createUploader, shouldRetryStatus, isRetryableBodyCode, isRetryableFailure } = require('../public/js/ctm-uploader');
const { createDesktopOwnerAccess } = require('../public/js/desktop-auth-bootstrap');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function observed(promise) {
  return promise.then(value => ({ value }), error => ({ error }));
}

function isStaleUpload(error) {
  return !!error && ['owner_access_stale', 'CTM_UPLOAD_STALE'].includes(error.code) && error.retryable === false;
}

async function ownerAccessFixture(csrfToken = 'upload-csrf', desktopOptions = {}) {
  const calls = [];
  let currentCsrfToken = csrfToken;
  let currentSessionId = 'owner-session';
  let rootOwnerSessionId = currentSessionId;
  let rootOwnerGeneration = 1;
  let nextAuthReadHold = null;
  let fixtureRequestHandler = null;
  const location = { origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test' };
  const window = {
    location, URL, Headers, Request,
    fetch: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
      calls.push({ url, init });
      if (url.pathname === '/api/fixture-cancel' && fixtureRequestHandler) {
        return fixtureRequestHandler(input, init);
      }
      const payload = url.pathname === '/api/auth/owner/status'
        ? { configured: true }
        : url.pathname === '/api/auth/me'
          ? { auth: {
            authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
            principal: { kind: 'owner' }, ownerSessionId: rootOwnerSessionId, ownerGeneration: rootOwnerGeneration,
          } }
          : url.pathname === '/api/auth/owner/session'
            ? { csrfToken: currentCsrfToken, sessionId: currentSessionId }
            : url.pathname === '/api/auth/ws-ticket'
              ? { ticket: 'upload-ticket' }
              : url.pathname === '/api/auth/identity'
                ? { ok: true, auth: {
                  authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
                  principal: { kind: 'owner' }, ownerSessionId: rootOwnerSessionId, ownerGeneration: rootOwnerGeneration,
                },
                manifest: { ok: true, instanceId: 'uploader-root-instance', identity: { instanceId: 'uploader-root-instance' } } }
                : {};
      const response = new Response(JSON.stringify(payload), { status: 200 });
      if (url.pathname === '/api/auth/identity' && nextAuthReadHold) {
        const hold = nextAuthReadHold;
        nextAuthReadHold = null;
        const originalJson = response.json.bind(response);
        response.json = async () => {
          hold.entered.resolve();
          await hold.release.promise;
          return originalJson();
        };
      }
      return response;
    },
  };
  const access = createDesktopOwnerAccess({ ...desktopOptions, window, legacyToken: 'legacy-upload-token' });
  window.DesktopOwnerAccess = access;
  await access.prepareDesktopAccess();
  return {
    access, calls, window,
    setOwnerSession({ csrfToken: nextCsrfToken, sessionId: nextSessionId }) {
      currentCsrfToken = String(nextCsrfToken);
      currentSessionId = String(nextSessionId);
    },
    setRawOwnerIdentity(ownerSessionId, ownerGeneration) {
      rootOwnerSessionId = String(ownerSessionId);
      rootOwnerGeneration = Number(ownerGeneration);
    },
    setFixtureRequestHandler(handler) {
      fixtureRequestHandler = handler;
    },
    holdNextAuthRead() {
      const hold = { entered: deferred(), release: deferred() };
      nextAuthReadHold = hold;
      return hold;
    },
  };
}

async function rootAuthorityFixture(csrfToken = 'fixture-root-csrf-A', desktopOptions = {}) {
  const owner = await ownerAccessFixture(csrfToken, desktopOptions);
  const localValues = new Map();
  owner.window.crypto = webcrypto;
  owner.window.localStorage = {
    getItem: key => localValues.has(String(key)) ? localValues.get(String(key)) : null,
    setItem: (key, value) => localValues.set(String(key), String(value)),
    removeItem: key => localValues.delete(String(key)),
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: owner.window,
    desktopAccess: owner.access,
    scopeApi: PrivateStateScope,
  });
  const rootAccess = runtime.createAccessFacade();
  owner.window.CTMRootPrivateAccess = rootAccess;
  const lease = await runtime.prepare();
  assert.ok(lease, 'the real Root runtime prepares a genuine private owner lease');
  assert.equal(rootAccess.capture(), lease);
  assert.equal(runtime.isCurrent(lease), true);
  return { ...owner, runtime, rootAccess, rootLease: lease };
}

async function rootFetchErrorFixture(csrfToken) {
  let retryableCallbackCount = 0;
  let runtime = null;
  const owner = await rootAuthorityFixture(csrfToken, {
    onRetryableFailure: () => {
      retryableCallbackCount += 1;
      runtime?.invalidate();
    },
  });
  runtime = owner.runtime;
  assert.equal(retryableCallbackCount, 0, 'actual Desktop and Root preparation succeeds without an auth-retry callback');
  return { ...owner, getRetryableCallbackCount: () => retryableCallbackCount };
}

async function prepareRootOwnerB(owner, { csrfToken, rootSessionId, rootGeneration }) {
  owner.setOwnerSession({ csrfToken, sessionId: rootSessionId });
  owner.setRawOwnerIdentity(rootSessionId, rootGeneration);
  await owner.access.prepareDesktopAccess();
  const lease = await owner.runtime.prepare();
  assert.ok(lease, 'desktop reprepare plus actual Root prepare establishes owner B');
  assert.equal(owner.rootAccess.capture(), lease);
  assert.equal(owner.runtime.isCurrent(lease), true);
  assert.equal(await owner.rootAccess.verifyCurrent(lease), true);
  return lease;
}

async function deviceAccessFixture() {
  const calls = [];
  const location = { origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test' };
  // The raw identity read (`GET /api/auth/me`) is the CREDENTIAL channel: it starts out proving the
  // device, and a test can flip it to the server's actual refusal before driving an action failure, so
  // the two channels stay distinguishable (an action 401 is ambiguous; only this read decides).
  let rawIdentity = null;
  const window = {
    location, URL, Headers, Request,
    fetch: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
      calls.push({ url, init });
      if (url.pathname === '/api/auth/me' && rawIdentity) {
        const override = rawIdentity;
        return {
          ok: override.status >= 200 && override.status < 300,
          status: override.status,
          json: async () => override.payload,
        };
      }
      const payload = url.pathname === '/api/auth/owner/status'
        ? { configured: true }
        : url.pathname === '/api/auth/me'
          ? { auth: { authenticated: true, source: 'device-token', deviceId: 'upload-device' } }
          : url.pathname === '/api/auth/ws-ticket'
            ? { ticket: 'device-upload-ticket' }
            : {};
      return { ok: true, status: 200, json: async () => payload };
    },
  };
  const access = createDesktopOwnerAccess({ window, legacyToken: 'legacy-upload-token' });
  window.DesktopOwnerAccess = access;
  await access.prepareDesktopAccess();
  return {
    access, calls, window,
    setRawIdentity(value) { rawIdentity = value; },
  };
}

test('retry policy retries only network, 429, 502, 503, and 504', () => {
  assert.equal(shouldRetryStatus(0), true);
  assert.equal(shouldRetryStatus(429), true);
  assert.equal(shouldRetryStatus(502), true);
  assert.equal(shouldRetryStatus(503), true);
  assert.equal(shouldRetryStatus(504), true);
  assert.equal(shouldRetryStatus(500), false);
  assert.equal(shouldRetryStatus(501), false);
  assert.equal(shouldRetryStatus(505), false);
  assert.equal(shouldRetryStatus(400), false);
  assert.equal(shouldRetryStatus(413), false);
});

test('uploader owner preparation preserves upload body and idempotency while stripping only captured auth', async () => {
  const owner = await ownerAccessFixture();
  const sent = [];
  const body = Buffer.from('attachment bytes');
  const uploader = createUploader({
    ownerAccess: owner.access, retryDelays: [0],
    transport: async request => { sent.push(request); return { status: 201, body: { accepted: true } }; },
  });
  await uploader.upload({
    url: '/api/mobile/attachments/upload?token=legacy-upload-token&keep=1',
    method: 'POST', headers: { Authorization: 'Bearer legacy-upload-token', 'X-Upload-Metadata': 'kept' },
    body, requestId: 'upload-id-1',
  });

  const request = sent[0];
  const url = new URL(request.url, owner.window.location.origin);
  assert.equal(url.pathname, '/api/mobile/attachments/upload');
  assert.equal(url.searchParams.has('token'), false);
  assert.equal(url.searchParams.get('keep'), '1');
  assert.equal(request.method, 'POST');
  assert.equal(request.body, body);
  assert.equal(request.requestId, 'upload-id-1');
  assert.equal(new Headers(request.headers).get('x-ctm-csrf'), 'upload-csrf');
  assert.equal(new Headers(request.headers).has('authorization'), false);
  assert.equal(new Headers(request.headers).get('x-upload-metadata'), 'kept');

  await uploader.upload({
    url: '/api/mobile/attachments/upload',
    headers: { Authorization: 'Bearer deliberate-caller-token' }, body, requestId: 'upload-id-explicit',
  });
  assert.equal(new Headers(sent[1].headers).get('authorization'), 'Bearer deliberate-caller-token');
  assert.equal(new Headers(sent[1].headers).get('x-ctm-csrf'), 'upload-csrf');

  await uploader.upload({
    url: 'https://foreign.example.test/api/upload?token=legacy-upload-token',
    headers: { Authorization: 'Bearer legacy-upload-token' }, body, requestId: 'upload-id-2',
  });
  const foreign = sent[2];
  assert.equal(foreign.url, 'https://foreign.example.test/api/upload?token=legacy-upload-token');
  assert.equal(new Headers(foreign.headers).has('x-ctm-csrf'), false);
  assert.equal(new Headers(foreign.headers).get('authorization'), 'Bearer legacy-upload-token');
});

test('shared uploader resolves the current window owner access for each attempt', async () => {
  const firstOwner = await ownerAccessFixture('csrf-first');
  const nextOwner = await ownerAccessFixture('csrf-next');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const sent = [];
  try {
    globalThis.window = firstOwner.window;
    const uploader = createUploader({
      retryDelays: [0],
      transport: async request => { sent.push(request); return { status: 201, body: {} }; },
    });
    await uploader.upload({ url: '/api/mobile/attachments/upload', body: Buffer.from('first') });
    globalThis.window = nextOwner.window;
    await uploader.upload({ url: '/api/mobile/attachments/upload', body: Buffer.from('second') });
    assert.deepEqual(sent.map((request) => new Headers(request.headers).get('x-ctm-csrf')), ['csrf-first', 'csrf-next']);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('queued owner A upload stays bound to A when the current window changes to B', async () => {
  const ownerA = await ownerAccessFixture('fixture-upload-csrf-A');
  const ownerB = await ownerAccessFixture('fixture-upload-csrf-B');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const sent = [];
  let firstOutcome;
  let queuedOutcome;
  let freshOutcome;
  let firstPromise;
  let queuedPromise;
  let freshPromise;

  try {
    globalThis.window = ownerA.window;
    const uploader = createUploader({
      maxParallel: 1,
      retryDelays: [0],
      transport: request => {
        sent.push(request);
        if (request.requestId === 'queued-race-A-first') {
          firstStarted.resolve();
          return releaseFirst.promise;
        }
        return Promise.resolve({ status: 201, body: { accepted: request.requestId } });
      },
    });
    firstPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture A active'), requestId: 'queued-race-A-first',
    });
    firstOutcome = observed(firstPromise);
    await firstStarted.promise;
    queuedPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture A queued'), requestId: 'queued-race-A-second',
    });
    queuedOutcome = observed(queuedPromise);
    assert.equal(uploader.getStatus().queued, 1, 'second A upload is queued while A transport is held');

    globalThis.window = ownerB.window;
    releaseFirst.resolve({ status: 201, body: { accepted: 'queued-race-A-first' } });
    const [first, queued] = await Promise.all([firstOutcome, queuedOutcome]);
    freshPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture B fresh'), requestId: 'queued-race-B-fresh',
    });
    freshOutcome = observed(freshPromise);
    const fresh = await freshOutcome;

    assert.ok(isStaleUpload(first.error), 'retired active A completion rejects without publishing into B');
    assert.ok(isStaleUpload(queued.error), 'queued A rejects terminally after the global access changes');
    assert.equal(fresh.value?.accepted, 'queued-race-B-fresh');
    assert.equal(sent.length, 2, 'stale queued A never starts a second transport');
    assert.ok(sent[0].requestId === 'queued-race-A-first'
      && new Headers(sent[0].headers).get('x-ctm-csrf') === 'fixture-upload-csrf-A',
    'first A request carries only A authority');
    assert.ok(sent[1].requestId === 'queued-race-B-fresh'
      && new Headers(sent[1].headers).get('x-ctm-csrf') === 'fixture-upload-csrf-B',
    'fresh B request carries B authority');
  } finally {
    releaseFirst.resolve({ status: 201, body: { accepted: 'fixture cleanup' } });
    globalThis.window = ownerB.window;
    await Promise.all([firstOutcome, queuedOutcome, freshOutcome].filter(Boolean));
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('owner A retry does not recapture a reprepared same access object during retry wait', async () => {
  const owner = await ownerAccessFixture('fixture-upload-retry-csrf-A');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const retryWaitEntered = deferred();
  const releaseRetryWait = deferred();
  const sent = [];
  let aOutcome;
  let freshOutcome;
  let aPromise;
  let freshPromise;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      retryDelays: [0, 25],
      random: () => 1,
      wait: async milliseconds => {
        retryWaitEntered.resolve(milliseconds);
        await releaseRetryWait.promise;
      },
      transport: async request => {
        sent.push(request);
        if (request.requestId === 'same-access-retry-A' && sent.filter(item => item.requestId === request.requestId).length === 1) {
          return { status: 503, body: { error: 'fixture retryable response' } };
        }
        return { status: 201, body: { accepted: request.requestId } };
      },
    });
    aPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture A retry'), requestId: 'same-access-retry-A',
    });
    aOutcome = observed(aPromise);
    await retryWaitEntered.promise;
    assert.equal(sent.length, 1, 'A first attempt has received 503 before retry wait begins');

    owner.setOwnerSession({ csrfToken: 'fixture-upload-retry-csrf-B', sessionId: 'fixture-owner-session-B' });
    await owner.access.prepareDesktopAccess();
    releaseRetryWait.resolve();
    const retriedA = await aOutcome;

    freshPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture B fresh'), requestId: 'same-access-fresh-B',
    });
    freshOutcome = observed(freshPromise);
    const freshB = await freshOutcome;

    assert.ok(isStaleUpload(retriedA.error), 'A retries as a terminal stale upload after its access is reprepared');
    assert.equal(sent.length, 2, 'A does not issue a second request with B authority');
    assert.ok(sent[0].requestId === 'same-access-retry-A'
      && new Headers(sent[0].headers).get('x-ctm-csrf') === 'fixture-upload-retry-csrf-A',
    'initial A attempt carries A authority');
    assert.ok(freshB.value?.accepted === 'same-access-fresh-B'
      && sent[1].requestId === 'same-access-fresh-B'
      && new Headers(sent[1].headers).get('x-ctm-csrf') === 'fixture-upload-retry-csrf-B',
    'fresh upload after reprepare carries B authority');
  } finally {
    releaseRetryWait.resolve();
    globalThis.window = owner.window;
    await Promise.all([aOutcome, freshOutcome].filter(Boolean));
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('held owner A 403 response cannot apply auth failure to a reprepared current B session', async () => {
  const owner = await ownerAccessFixture('fixture-upload-denial-csrf-A');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const sent = [];
  let aOutcome;
  let freshOutcome;
  let aPromise;
  let freshPromise;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      retryDelays: [0],
      transport: request => {
        sent.push(request);
        if (request.requestId === 'held-owner-A-403') {
          firstStarted.resolve();
          return releaseFirst.promise;
        }
        return Promise.resolve({ status: 201, body: { accepted: request.requestId } });
      },
    });
    aPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture A denied'), requestId: 'held-owner-A-403',
    });
    aOutcome = observed(aPromise);
    await firstStarted.promise;

    owner.setOwnerSession({ csrfToken: 'fixture-upload-denial-csrf-B', sessionId: 'fixture-owner-session-B' });
    await owner.access.prepareDesktopAccess();
    releaseFirst.resolve({ status: 403, body: { error: 'csrf_origin_invalid' } });
    const deniedA = await aOutcome;
    assert.ok(isStaleUpload(deniedA.error), 'A response is stale after B prepares');
    assert.equal(owner.access.isMutationBlocked(), false, 'A cannot block B through the mutable access object');

    freshPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture B fresh'), requestId: 'held-owner-B-fresh',
    });
    freshOutcome = observed(freshPromise);
    const freshB = await freshOutcome;
    assert.equal(freshB.value?.accepted, 'held-owner-B-fresh');
    assert.equal(sent.length, 2, 'stale A response caused no retry or extra mutation transport');
    assert.ok(sent[0].requestId === 'held-owner-A-403'
      && new Headers(sent[0].headers).get('x-ctm-csrf') === 'fixture-upload-denial-csrf-A',
    'held first attempt carried A authority');
    assert.ok(sent[1].requestId === 'held-owner-B-fresh'
      && new Headers(sent[1].headers).get('x-ctm-csrf') === 'fixture-upload-denial-csrf-B',
    'fresh B upload carries B authority');
  } finally {
    releaseFirst.resolve({ status: 403, body: { error: 'csrf_origin_invalid' } });
    globalThis.window = owner.window;
    await Promise.all([aOutcome, freshOutcome].filter(Boolean));
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('uploader rejects A after genuine Root verification detects raw auth change during normalization', async () => {
  const owner = await rootAuthorityFixture('fixture-root-normalize-csrf-A');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const normalizationEntered = deferred();
  const releaseNormalization = deferred();
  const sent = [];
  const leaseA = owner.rootLease;
  let aOutcome;
  let freshOutcome;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      retryDelays: [0],
      transport: async request => {
        sent.push(request);
        return { status: 201, body: { accepted: request.requestId } };
      },
    });
    const aPromise = uploader.upload({
      url: '/api/mobile/attachments/upload',
      body: Buffer.from('fixture A normalized attachment'),
      requestId: 'root-normalize-A',
      normalize: async body => {
        normalizationEntered.resolve();
        await releaseNormalization.promise;
        return { body };
      },
    });
    aOutcome = observed(aPromise);
    await normalizationEntered.promise;

    owner.setRawOwnerIdentity('fixture-root-owner-B', 2);
    assert.equal(owner.rootAccess.capture(), leaseA,
      'raw auth change alone leaves A lease installed before uploader verification');
    assert.equal(owner.runtime.isCurrent(leaseA), true,
      'Root currentness alone is not fresh raw auth verification');
    assert.equal(owner.access.isOwnerActive(), true, 'Desktop A epoch remains installed');
    releaseNormalization.resolve();
    const staleA = await aOutcome;

    assert.ok(isStaleUpload(staleA.error), 'A rejects terminally after Root verification sees raw B');
    assert.equal(sent.length, 0, 'normalized A never reaches transport after raw auth replacement');
    await prepareRootOwnerB(owner, {
      csrfToken: 'fixture-root-normalize-csrf-B',
      rootSessionId: 'fixture-root-owner-B', rootGeneration: 2,
    });
    const fresh = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture B attachment'), requestId: 'root-normalize-B',
    });
    freshOutcome = observed(fresh);
    const freshB = await freshOutcome;
    assert.ok(freshB.value?.accepted === 'root-normalize-B'
      && sent.length === 1
      && sent[0].requestId === 'root-normalize-B'
      && new Headers(sent[0].headers).get('x-ctm-csrf') === 'fixture-root-normalize-csrf-B',
    'fresh B succeeds with the genuinely prepared B desktop context');
  } finally {
    releaseNormalization.resolve();
    await Promise.all([aOutcome, freshOutcome].filter(Boolean));
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('uploader rechecks genuine Root raw identity after an onChange callback before transport', async () => {
  const owner = await rootAuthorityFixture('fixture-root-progress-csrf-A');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const sent = [];
  const leaseA = owner.rootLease;
  let rawChanged = false;
  let rootLeaseStayedCurrent = false;
  let aOutcome;
  let freshOutcome;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      retryDelays: [0],
      transport: async request => {
        sent.push(request);
        return { status: 201, body: { accepted: request.requestId } };
      },
    });
    const aPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture A callback mutation'), requestId: 'root-callback-A',
      onChange: state => {
        if (state.status !== 'uploading' || rawChanged) return;
        rawChanged = true;
        owner.setRawOwnerIdentity('fixture-root-callback-B', 2);
        rootLeaseStayedCurrent = owner.rootAccess.capture() === leaseA && owner.runtime.isCurrent(leaseA);
      },
    });
    aOutcome = observed(aPromise);
    const staleA = await aOutcome;

    assert.equal(rootLeaseStayedCurrent, true,
      'onChange raw auth mutation does not itself retire the genuine Root lease');
    assert.ok(isStaleUpload(staleA.error), 'fresh Root verification after callback rejects A');
    assert.equal(sent.length, 0, 'A is stopped before dispatch after the uploading callback');
    await prepareRootOwnerB(owner, {
      csrfToken: 'fixture-root-progress-csrf-B',
      rootSessionId: 'fixture-root-callback-B', rootGeneration: 2,
    });
    const fresh = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture B callback recovery'), requestId: 'root-callback-B',
    });
    freshOutcome = observed(fresh);
    const freshB = await freshOutcome;
    assert.ok(freshB.value?.accepted === 'root-callback-B'
      && sent.length === 1
      && sent[0].requestId === 'root-callback-B'
      && new Headers(sent[0].headers).get('x-ctm-csrf') === 'fixture-root-progress-csrf-B',
    'fresh B succeeds with its actual prepared desktop credentials');
  } finally {
    await Promise.all([aOutcome, freshOutcome].filter(Boolean));
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('uploader rejects a successful A response after genuine Root auth changes and suppresses completion callbacks', async () => {
  const owner = await rootAuthorityFixture('fixture-root-response-csrf-A');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const transportEntered = deferred();
  const releaseTransport = deferred();
  const sent = [];
  const statesAfterRawChange = [];
  const leaseA = owner.rootLease;
  let rawChanged = false;
  let rootLeaseStayedCurrent = false;
  let aOutcome;
  let freshOutcome;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      retryDelays: [0],
      transport: request => {
        sent.push(request);
        if (request.requestId === 'root-response-A') {
          transportEntered.resolve();
          return releaseTransport.promise;
        }
        return Promise.resolve({ status: 201, body: { accepted: request.requestId } });
      },
    });
    const aPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture A held response'), requestId: 'root-response-A',
      onChange: state => { if (rawChanged) statesAfterRawChange.push(state.status); },
    });
    aOutcome = observed(aPromise);
    await transportEntered.promise;

    owner.setRawOwnerIdentity('fixture-root-response-B', 2);
    rawChanged = true;
    rootLeaseStayedCurrent = owner.rootAccess.capture() === leaseA && owner.runtime.isCurrent(leaseA);
    assert.equal(rootLeaseStayedCurrent, true,
      'raw auth change leaves A lease installed until Root verification');
    releaseTransport.resolve({ status: 201, body: { accepted: 'root-response-A' } });
    const staleA = await aOutcome;

    assert.ok(isStaleUpload(staleA.error), 'A success response is rejected after Root detects B');
    assert.deepEqual(statesAfterRawChange, [], 'A publishes no ready, failed, or canceled state after B takes over');
    assert.equal(sent.length, 1, 'the stale success has no retry or additional mutation');
    await prepareRootOwnerB(owner, {
      csrfToken: 'fixture-root-response-csrf-B',
      rootSessionId: 'fixture-root-response-B', rootGeneration: 2,
    });
    const fresh = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('fixture B response recovery'), requestId: 'root-response-B',
    });
    freshOutcome = observed(fresh);
    const freshB = await freshOutcome;
    assert.ok(freshB.value?.accepted === 'root-response-B'
      && sent.length === 2
      && sent[1].requestId === 'root-response-B'
      && new Headers(sent[1].headers).get('x-ctm-csrf') === 'fixture-root-response-csrf-B',
    'fresh B succeeds after desktop and Root are genuinely prepared');
  } finally {
    releaseTransport.resolve({ status: 201, body: { accepted: 'fixture cleanup' } });
    await Promise.all([aOutcome, freshOutcome].filter(Boolean));
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('actual owner fetch treats a caller-signal AbortError as cancellation, not auth failure', async () => {
  const owner = await rootFetchErrorFixture('fixture-abort-csrf');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const controller = new AbortController();
  const requestEntered = deferred();
  const abortError = new DOMException('The operation was aborted', 'AbortError');
  const leaseA = owner.rootLease;
  let requestOutcome;

  try {
    globalThis.window = owner.window;
    owner.setFixtureRequestHandler((_input, init) => {
      requestEntered.resolve(init);
      return new Promise((resolve, reject) => {
        const rejectOnAbort = () => reject(abortError);
        init.signal.addEventListener('abort', rejectOnAbort, { once: true });
        if (init.signal.aborted) rejectOnAbort();
      });
    });
    const request = owner.window.fetch('/api/fixture-cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: controller.signal,
    });
    requestOutcome = observed(request);
    const nativeInit = await requestEntered.promise;
    assert.equal(nativeInit.signal, controller.signal, 'actual owner fetch forwards the caller-owned signal');
    assert.equal(owner.rootAccess.capture(), leaseA);
    assert.equal(owner.runtime.isCurrent(leaseA), true);
    assert.equal(owner.getRetryableCallbackCount(), 0);

    controller.abort();
    const outcome = await requestOutcome;
    assert.equal(outcome.error, abortError, 'the actual wrapped fetch preserves native abort error identity');
    assert.equal(outcome.error.name, 'AbortError');
    assert.equal(outcome.error.code, 20, 'WebIDL AbortError carries legacy DOMException code 20');
    assert.equal(controller.signal.aborted, true);
    assert.equal(owner.getRetryableCallbackCount(), 0, 'caller cancellation is not reported as retryable auth failure');
    assert.equal(owner.rootAccess.capture(), leaseA, 'cancellation does not invalidate the genuine Root lease');
    assert.equal(owner.runtime.isCurrent(leaseA), true);
  } finally {
    controller.abort();
    if (requestOutcome) await requestOutcome;
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('actual owner fetch still reports a non-abort network TypeError as retryable auth failure', async () => {
  const owner = await rootFetchErrorFixture('fixture-network-error-csrf');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const networkError = new TypeError('fetch failed');
  const leaseA = owner.rootLease;
  let requestOutcome;

  try {
    globalThis.window = owner.window;
    owner.setFixtureRequestHandler(() => Promise.reject(networkError));
    requestOutcome = observed(owner.window.fetch('/api/fixture-cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }));
    const outcome = await requestOutcome;
    assert.equal(outcome.error, networkError, 'the wrapped fetch preserves the original network error');
    assert.equal(outcome.error.name, 'TypeError');
    assert.equal(owner.getRetryableCallbackCount(), 1, 'non-abort status-0 failures remain retryable auth failures');
    assert.equal(owner.runtime.isCurrent(leaseA), false, 'the actual configured callback retired the genuine Root lease');
    assert.equal(owner.rootAccess.capture(), null);
  } finally {
    if (requestOutcome) await requestOutcome;
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('actual owner fetch does not ignore AbortError when its supplied signal was not aborted', async () => {
  const owner = await rootFetchErrorFixture('fixture-unowned-abort-csrf');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const controller = new AbortController();
  const abortError = new DOMException('The operation was aborted', 'AbortError');
  const leaseA = owner.rootLease;
  let requestOutcome;

  try {
    globalThis.window = owner.window;
    owner.setFixtureRequestHandler(() => Promise.reject(abortError));
    requestOutcome = observed(owner.window.fetch('/api/fixture-cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: controller.signal,
    }));
    const outcome = await requestOutcome;
    assert.equal(controller.signal.aborted, false, 'the caller did not cancel this request');
    assert.equal(outcome.error, abortError, 'the actual wrapped fetch preserves the unusual error identity');
    assert.equal(outcome.error.name, 'AbortError');
    assert.equal(owner.getRetryableCallbackCount(), 1, 'an AbortError without caller cancellation remains a status-0 network failure');
    assert.equal(owner.runtime.isCurrent(leaseA), false, 'the actual configured callback retires the genuine Root lease');
    assert.equal(owner.rootAccess.capture(), null);
  } finally {
    controller.abort();
    if (requestOutcome) await requestOutcome;
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('uploader cancellation during fresh Root proof after uploading never dispatches when proof releases', async () => {
  const owner = await rootAuthorityFixture('fixture-root-cancel-proof-csrf');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const controller = new AbortController();
  const sent = [];
  const holdCreated = deferred();
  let authHold;
  let uploadOutcome;
  let uploadPromise;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      retryDelays: [0], attemptTimeoutMs: 1000, stallTimeoutMs: 1000,
      transport: async request => {
        sent.push(request);
        return { status: 201, body: { accepted: request.requestId } };
      },
    });
    uploadPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('held Root proof'),
      requestId: 'root-proof-cancel', signal: controller.signal,
      onChange: state => {
        if (state.status === 'uploading' && !authHold) {
          authHold = owner.holdNextAuthRead();
          holdCreated.resolve(authHold);
        }
      },
    });
    uploadOutcome = observed(uploadPromise);
    await holdCreated.promise;
    await authHold.entered.promise;
    assert.equal(owner.rootAccess.capture(), owner.rootLease,
      'the genuine A lease remains installed while fresh raw-auth verification is held');
    assert.equal(owner.runtime.isCurrent(owner.rootLease), true);

    controller.abort();
    authHold.release.resolve();
    const outcome = await uploadOutcome;
    assert.equal(outcome.error?.code, 'CTM_UPLOAD_CANCELED');
    assert.equal(sent.length, 0, 'canceled work never dispatches after the held proof releases');
  } finally {
    authHold?.release.resolve();
    if (uploadOutcome) await uploadOutcome;
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('uploader timeout during fresh Root proof after uploading never dispatches when proof releases', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const owner = await rootAuthorityFixture('fixture-root-timeout-proof-csrf');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const sent = [];
  const holdCreated = deferred();
  let authHold;
  let uploadOutcome;
  let uploadPromise;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      retryDelays: [0], attemptTimeoutMs: 5, stallTimeoutMs: 50,
      transport: async request => {
        sent.push(request);
        return { status: 201, body: { accepted: request.requestId } };
      },
    });
    uploadPromise = uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('held Root proof'),
      requestId: 'root-proof-timeout',
      onChange: state => {
        if (state.status === 'uploading' && !authHold) {
          authHold = owner.holdNextAuthRead();
          holdCreated.resolve(authHold);
        }
      },
    });
    uploadOutcome = observed(uploadPromise);
    await holdCreated.promise;
    await authHold.entered.promise;
    assert.equal(owner.rootAccess.capture(), owner.rootLease,
      'the genuine A lease remains installed while fresh raw-auth verification is held');
    assert.equal(owner.runtime.isCurrent(owner.rootLease), true);

    t.mock.timers.tick(5);
    authHold.release.resolve();
    const outcome = await uploadOutcome;
    assert.equal(outcome.error?.code, 'CTM_UPLOAD_TIMEOUT');
    assert.equal(outcome.error?.attempts, 1);
    assert.equal(sent.length, 0, 'timed-out work never dispatches after the held proof releases');
  } finally {
    authHold?.release.resolve();
    if (uploadOutcome) await uploadOutcome;
    owner.runtime.invalidate();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('owner 403 csrf_origin_invalid is an action denial: the principal stays usable and nothing is replayed', async () => {
  const owner = await ownerAccessFixture();
  const sent = [];
  const contextBefore = owner.access.captureRequestContext();
  const uploader = createUploader({
    ownerAccess: owner.access, maxParallel: 1, retryDelays: [0, 0],
    transport: async request => {
      sent.push(request);
      return sent.length === 1
        ? { status: 403, body: { error: 'csrf_origin_invalid' } }
        : { status: 201, body: { accepted: true } };
    },
  });
  // The response body carries no `code`, so the uploader reports its own generic code with the
  // server's reason as the message — the status/attempt count belong to that one real response.
  await assert.rejects(uploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('denied'), requestId: 'owner-denied',
  }), error => error.status === 403 && error.code === 'CTM_UPLOAD_HTTP'
    && error.message === 'csrf_origin_invalid' && error.attempts === 1 && error.retryable === false);
  assert.equal(owner.access.isMutationBlocked(), false, 'a 403 action denial never fences the owner credential');
  assert.equal(owner.access.getPrincipalKind(), 'owner');
  assert.equal(contextBefore.isCurrent(), true, 'the same owner principal and CSRF context remain current');
  assert.equal(sent.length, 1, 'the denied upload was not replayed');
  assert.deepEqual(await uploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('later'), requestId: 'owner-later',
  }), { accepted: true });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(request => request.requestId), ['owner-denied', 'owner-later']);
});

test('device uploader preserves body and idempotency while stripping only captured auth', async () => {
  const device = await deviceAccessFixture();
  const sent = [];
  const body = Buffer.from('device attachment bytes');
  const uploader = createUploader({
    ownerAccess: device.access, retryDelays: [0],
    transport: async request => { sent.push(request); return { status: 201, body: { accepted: true } }; },
  });
  await uploader.upload({
    url: '/api/mobile/attachments/upload?token=legacy-upload-token&keep=device',
    method: 'POST',
    headers: { Authorization: 'Bearer legacy-upload-token', 'X-Upload-Metadata': 'device-kept' },
    body, requestId: 'device-upload-id-1',
  });

  assert.equal(device.access.getPrincipalKind(), 'device');
  const request = sent[0];
  const url = new URL(request.url, device.window.location.origin);
  assert.equal(url.searchParams.has('token'), false);
  assert.equal(url.searchParams.get('keep'), 'device');
  assert.equal(request.method, 'POST');
  assert.equal(request.body, body);
  assert.equal(request.requestId, 'device-upload-id-1');
  assert.equal(new Headers(request.headers).has('x-ctm-csrf'), false);
  assert.equal(new Headers(request.headers).has('authorization'), false);
  assert.equal(new Headers(request.headers).get('x-upload-metadata'), 'device-kept');

  await uploader.upload({
    url: 'https://foreign.example.test/api/upload?token=legacy-upload-token',
    headers: { Authorization: 'Bearer legacy-upload-token' }, body, requestId: 'device-upload-id-2',
  });
  assert.equal(new Headers(sent[1].headers).get('authorization'), 'Bearer legacy-upload-token');
  assert.equal(new Headers(sent[1].headers).has('x-ctm-csrf'), false);
  assert.equal(sent[1].url, 'https://foreign.example.test/api/upload?token=legacy-upload-token');
});

test('device per-action denial permits a later upload while revoked device auth blocks new work', async () => {
  const device = await deviceAccessFixture();
  const sent = [];
  const uploader = createUploader({
    ownerAccess: device.access, retryDelays: [0, 0], maxParallel: 1,
    transport: async request => {
      sent.push(request);
      return sent.length === 1
        ? { status: 403, body: { error: 'step_up_required' } }
        : { status: 201, body: { accepted: true } };
    },
  });
  await assert.rejects(uploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('denied'), requestId: 'device-denied',
  }), error => error.status === 403 && error.retryable === false && error.attempts === 1);
  assert.equal(device.access.isMutationBlocked(), false);
  assert.deepEqual(await uploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('later'), requestId: 'device-later',
  }), { accepted: true });
  assert.equal(sent.length, 2);

  // The credential channel, not the action: the server now refuses the RAW identity read. An action
  // 401 is only ambiguous, so the failure routes through the principal-access owner for ONE raw read,
  // and only that read's definitive refusal fences the principal. The await below is the causal
  // barrier — it joins the same single-flight read the action failure started, whose application runs
  // before this continuation — so nothing here depends on a sleep or on a synchronous queue drain.
  device.setRawIdentity({ status: 401, payload: { error: 'device_token_revoked' } });
  const terminalTransport = async request => {
    sent.push(request);
    return { status: 401, body: { error: 'device_token_revoked' } };
  };
  const terminalUploader = createUploader({
    ownerAccess: device.access, retryDelays: [0, 0], maxParallel: 1,
    transport: terminalTransport,
  });
  await assert.rejects(terminalUploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('terminal'), requestId: 'device-terminal-1',
  }), error => error.status === 401 && error.retryable === false && error.attempts === 1);
  // No assertion on the fence BEFORE the read resolves: the action failure only starts the read, and
  // demanding a synchronous verdict there would be exactly the unverified-drain assumption above.
  const verified = await device.access.verifyIdentity();
  assert.equal(verified.status, 401);
  assert.deepEqual(verified.verdict, { kind: 'terminal', code: 'token_revoked' });
  assert.equal(device.access.isMutationBlocked(), true, 'only the raw read\'s definitive refusal fences the principal');
  assert.equal(sent.length, 3, 'exactly the three attempted uploads reached transport');
  await assert.rejects(terminalUploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('fenced'), requestId: 'device-terminal-2',
  }), error => error.status === 403 && error.code === 'device_auth_required');
  assert.equal(sent.length, 3, 'a fenced device credential never starts another transport');
});

test('device uploader treats insufficient_scope as an action denial', async () => {
  const device = await deviceAccessFixture();
  const sent = [];
  const uploader = createUploader({
    ownerAccess: device.access, retryDelays: [0, 0], maxParallel: 1,
    transport: async request => {
      sent.push(request);
      return sent.length === 1
        ? { status: 403, body: { error: 'insufficient_scope' } }
        : { status: 201, body: { accepted: true } };
    },
  });

  await assert.rejects(uploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('read-only device'), requestId: 'insufficient-scope',
  }), error => error.status === 403 && error.attempts === 1);
  assert.equal(device.access.isMutationBlocked(), false);
  assert.deepEqual(await uploader.upload({
    url: '/api/mobile/attachments/upload', body: Buffer.from('independent action'), requestId: 'after-scope-denial',
  }), { accepted: true });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(request => request.requestId), ['insufficient-scope', 'after-scope-denial']);
});

test('owner per-action 403 stops that upload but permits a later independent upload', async () => {
  const owner = await ownerAccessFixture();
  const sent = [];
  const uploader = createUploader({
    ownerAccess: owner.access, retryDelays: [0, 0],
    transport: async request => {
      sent.push(request);
      return sent.length === 1
        ? { status: 403, body: { error: 'owner_action_denied' } }
        : { status: 201, body: { accepted: true } };
    },
  });
  await assert.rejects(uploader.upload({ url: '/api/mobile/attachments/upload', body: Buffer.from('denied') }), error => (
    error.status === 403 && error.retryable === false && error.attempts === 1
  ));
  assert.equal(owner.access.isMutationBlocked(), false);
  assert.equal(sent.length, 1, '403 was not automatically retried');
  assert.deepEqual(await uploader.upload({ url: '/api/mobile/attachments/upload', body: Buffer.from('later') }), { accepted: true });
  assert.equal(sent.length, 2);
});

test('uploader preserves server error contracts and terminal attempt count', async () => {
  const states = [];
  let calls = 0;
  const uploader = createUploader({
    retryDelays: [0, 0, 0],
    transport: async () => {
      calls += 1;
      return {
        status: 501,
        body: { error: 'Request-zone invariant violated', code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN' },
      };
    },
  });
  await assert.rejects(() => uploader.upload({
    url: '/upload', body: Buffer.from('x'), onChange: state => states.push(state),
  }), error => error?.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN'
    && error?.status === 501 && error?.attempts === 1 && error?.retryable === false);
  assert.equal(calls, 1);
  assert.equal(states.at(-1).code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
  assert.equal(states.at(-1).attempts, 1);
});

test('uploader parses Retry-After and carries it into the retry delay contract', async () => {
  const observed = [];
  let calls = 0;
  const uploader = createUploader({
    retryDelays: [0, 0],
    wait: async ms => { observed.push(ms); },
    transport: async () => {
      calls += 1;
      if (calls === 1) return { status: 503, retryAfter: '2', body: { error: 'busy', code: 'CTM_UPLOAD_BUSY' } };
      return { status: 201, body: { filename: 'ok.png' } };
    },
  });
  assert.equal((await uploader.upload({ url: '/upload', body: Buffer.from('x') })).filename, 'ok.png');
  assert.deepEqual(observed, [2000]);
});

test('uploader retries a transient failure with the same idempotency key', async () => {
  const calls = [];
  const states = [];
  const uploader = createUploader({
    retryDelays: [0, 0],
    transport: async request => {
      calls.push(request);
      if (calls.length === 1) return { status: 503, body: { error: 'busy' } };
      return { status: 201, body: { filename: 'ok.png' } };
    },
  });
  const result = await uploader.upload({
    url: '/api/images/upload', body: Buffer.from('x'), requestId: 'request-1',
    onChange: state => states.push(state.status),
  });
  assert.equal(result.filename, 'ok.png');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].requestId, 'request-1');
  assert.equal(calls[1].requestId, 'request-1');
  assert.equal(states.at(-1), 'ready');
});

test('settled upload ignores its captured late progress callback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const owner = await ownerAccessFixture('fixture-late-progress-csrf');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const states = [];
  let lateProgress;
  let uploadOutcome;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      ownerAccess: owner.access, retryDelays: [0],
      transport: async request => {
        lateProgress = request.onProgress;
        return { status: 201, body: { accepted: 'late-progress-once' } };
      },
    });
    uploadOutcome = observed(uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('settled progress'),
      requestId: 'late-progress-once', onChange: state => states.push(state),
    }));
    const outcome = await uploadOutcome;
    assert.deepEqual(outcome.value, { accepted: 'late-progress-once' });
    assert.equal(typeof lateProgress, 'function', 'capture the original transport callback');
    const settledStates = states.map(state => ({
      status: state.status, attempt: state.attempt, progress: state.progress,
    }));

    lateProgress(0.5);

    assert.deepEqual(states.map(state => ({
      status: state.status, attempt: state.attempt, progress: state.progress,
    })), settledStates, 'late progress cannot publish state after the upload has settled');
    assert.equal(states.at(-1).status, 'ready');
  } finally {
    if (uploadOutcome) await uploadOutcome;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('settled earlier retry progress cannot overwrite the active retry state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const owner = await ownerAccessFixture('fixture-retry-late-progress-csrf');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const retryWaitEntered = deferred();
  const releaseRetryWait = deferred();
  const secondAttemptEntered = deferred();
  const releaseSecondAttempt = deferred();
  const states = [];
  let firstProgress;
  let transportCount = 0;
  let uploadOutcome;

  try {
    globalThis.window = owner.window;
    const uploader = createUploader({
      ownerAccess: owner.access,
      retryDelays: [0, 1], random: () => 1,
      wait: async milliseconds => {
        retryWaitEntered.resolve(milliseconds);
        await releaseRetryWait.promise;
      },
      transport: request => {
        transportCount += 1;
        if (transportCount === 1) {
          firstProgress = request.onProgress;
          return Promise.resolve({ status: 503, body: { error: 'fixture retryable response' } });
        }
        secondAttemptEntered.resolve(request);
        return releaseSecondAttempt.promise;
      },
    });
    uploadOutcome = observed(uploader.upload({
      url: '/api/mobile/attachments/upload', body: Buffer.from('retry progress'),
      requestId: 'retry-late-progress', onChange: state => states.push(state),
    }));
    await retryWaitEntered.promise;
    assert.equal(transportCount, 1, 'the first captured callback belongs to a settled 503 attempt');

    releaseRetryWait.resolve();
    await secondAttemptEntered.promise;
    assert.equal(transportCount, 2, 'the second real transport attempt is active and held');
    assert.equal(states.at(-1).status, 'uploading');
    assert.equal(states.at(-1).attempt, 2);
    const activeRetryStates = states.map(state => ({
      status: state.status, attempt: state.attempt, progress: state.progress,
    }));

    firstProgress(1 / 3);

    assert.deepEqual(states.map(state => ({
      status: state.status, attempt: state.attempt, progress: state.progress,
    })), activeRetryStates, 'old attempt progress cannot overwrite current attempt state');
    releaseSecondAttempt.resolve({ status: 201, body: { accepted: 'retry-late-progress' } });
    const outcome = await uploadOutcome;
    assert.deepEqual(outcome.value, { accepted: 'retry-late-progress' });
    assert.equal(states.at(-1).status, 'ready');
  } finally {
    releaseRetryWait.resolve();
    releaseSecondAttempt.resolve({ status: 201, body: { accepted: 'fixture cleanup' } });
    if (uploadOutcome) await uploadOutcome;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('uploader converts a stalled attempt into a visible retryable failure', async () => {
  const uploader = createUploader({
    attemptTimeoutMs: 50,
    stallTimeoutMs: 10,
    retryDelays: [0],
    transport: () => new Promise(() => {}),
  });
  const states = [];
  await assert.rejects(
    () => uploader.upload({ url: '/upload', body: Buffer.from('x'), onChange: state => states.push(state) }),
    error => error && error.code === 'CTM_UPLOAD_STALLED',
  );
  assert.equal(states.at(-1).status, 'failed');
  assert.equal(states.at(-1).retryable, true);
});

// Once the browser has handed the whole body to the
// socket (progress reached 1.0), "no progress for stallTimeoutMs" no longer means the upload is stuck
// -- there is nothing left to send and the request is merely waiting for the reply. The stall watchdog
// must not fire, abort, and re-send the whole body while the attempt ceiling is what legitimately
// bounds the wait.
test('fully sent body waits out a slow reply on one attempt without stalling or re-sending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const states = [];
  const uploader = createUploader({
    stallTimeoutMs: 10000,
    attemptTimeoutMs: 30000,
    retryDelays: [0],
    transport: request => {
      calls.push(request);
      request.onProgress(0.5);
      request.onProgress(1);
      return new Promise(resolve => {
        setTimeout(() => resolve({ status: 200, body: { ok: true } }), 12000);
      });
    },
  });
  const promise = uploader.upload({
    url: '/upload', body: Buffer.from('x'), requestId: 'slow-reply',
    onChange: state => states.push(state),
  });
  const outcome = promise.then(value => ({ value }), error => ({ error }));
  t.mock.timers.tick(12000);
  const settled = await outcome;
  assert.deepEqual(settled.value, { ok: true }, 'the reply is accepted once the link returns');
  assert.equal(calls.length, 1, 'the fully sent body is handed to the transport exactly once');
  assert.equal(states.some(state => state.code === 'CTM_UPLOAD_STALLED'),
    false, 'no stall is reported once the body is fully sent');
  assert.equal(states.at(-1).status, 'ready');
});

// A fully sent body whose reply never comes is bounded by the attempt ceiling alone (the
// retryable CTM_UPLOAD_TIMEOUT the ceiling already raises), never by a spurious stall.
test('fully sent body whose reply never arrives fails at the attempt ceiling, not the stall', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const uploader = createUploader({
    stallTimeoutMs: 10000,
    attemptTimeoutMs: 30000,
    retryDelays: [0],
    transport: request => {
      calls.push(request);
      request.onProgress(1);
      return new Promise(() => {});
    },
  });
  const promise = uploader.upload({ url: '/upload', body: Buffer.from('x'), requestId: 'ceiling-only' });
  const outcome = promise.then(value => ({ value }), error => ({ error }));
  t.mock.timers.tick(30000);
  const settled = await outcome;
  assert.equal(settled.error?.code, 'CTM_UPLOAD_TIMEOUT', 'the ceiling code bounds the wait for the reply');
  assert.equal(settled.error?.retryable, true);
  assert.equal(calls.length, 1);
});

test('uploader exposes normalization as a visible state and sends the normalized body', async () => {
  const states = [];
  let sentBody = null;
  const uploader = createUploader({
    retryDelays: [0],
    transport: async request => {
      sentBody = request.body;
      return { status: 201, body: { filename: 'normalized.png' } };
    },
  });
  await uploader.upload({
    url: '/upload', body: Buffer.from('raw'),
    normalize: async () => ({ body: Buffer.from('normalized') }),
    onChange: state => states.push(state.status),
  });
  assert.deepEqual(states, ['queued', 'normalizing', 'uploading', 'ready']);
  assert.equal(sentBody.toString(), 'normalized');
});

test('normalization failure is visible and never auto-retried', async () => {
  const states = [];
  let transportCalls = 0;
  const uploader = createUploader({
    transport: async () => { transportCalls += 1; return { status: 201, body: {} }; },
  });
  await assert.rejects(() => uploader.upload({
    url: '/upload', body: Buffer.from('raw'),
    normalize: async () => { throw new Error('decode failed'); },
    onChange: state => states.push(state),
  }), error => error?.code === 'CTM_UPLOAD_NORMALIZE' && error?.retryable === false);
  assert.equal(transportCalls, 0);
  assert.equal(states.at(-1).status, 'failed');
  assert.equal(states.at(-1).retryable, false);
});

test('attempt timeout remains retryable when abort synchronously rejects the transport', async () => {
  let calls = 0;
  const uploader = createUploader({
    attemptTimeoutMs: 10,
    stallTimeoutMs: 100,
    retryDelays: [0, 0],
    transport: request => {
      calls += 1;
      if (calls === 2) return Promise.resolve({ status: 201, body: { filename: 'retry.png' } });
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(Object.assign(new Error('Upload canceled'), {
          code: 'CTM_UPLOAD_CANCELED', retryable: false,
        })), { once: true });
      });
    },
  });
  const result = await uploader.upload({ url: '/upload', body: Buffer.from('x') });
  assert.equal(result.filename, 'retry.png');
  assert.equal(calls, 2);
});

test('a queued upload canceled before admission never reaches transport', async () => {
  const controller = new AbortController();
  controller.abort();
  const states = [];
  let transportCalls = 0;
  const uploader = createUploader({
    transport: async () => { transportCalls += 1; return { status: 201, body: {} }; },
  });
  await assert.rejects(() => uploader.upload({
    url: '/upload', body: Buffer.from('x'), signal: controller.signal,
    onChange: state => states.push(state.status),
  }), error => error?.code === 'CTM_UPLOAD_CANCELED');
  assert.equal(transportCalls, 0);
  assert.deepEqual(states, ['queued', 'canceled']);
});

test('canceling an active transport settles even when the transport ignores abort', async () => {
  const controller = new AbortController();
  const states = [];
  const uploader = createUploader({
    attemptTimeoutMs: 1000,
    stallTimeoutMs: 1000,
    retryDelays: [0],
    transport: () => new Promise(() => {}),
  });
  const upload = uploader.upload({
    url: '/upload', body: Buffer.from('x'), signal: controller.signal,
    onChange: state => states.push(state.status),
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(upload, error => error?.code === 'CTM_UPLOAD_CANCELED');
  assert.deepEqual(states, ['queued', 'uploading', 'canceled']);
});

test('canceling during retry delay emits canceled instead of escaping the state machine', async () => {
  const controller = new AbortController();
  const states = [];
  let calls = 0;
  const uploader = createUploader({
    retryDelays: [0, 1000],
    random: () => 1,
    transport: async () => {
      calls += 1;
      return { status: 503, body: { error: 'busy' } };
    },
  });
  const upload = uploader.upload({
    url: '/upload', body: Buffer.from('x'), signal: controller.signal,
    onChange: state => states.push(state.status),
  });
  while (calls === 0) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(upload, error => error?.code === 'CTM_UPLOAD_CANCELED');
  assert.equal(calls, 1);
  assert.equal(states.at(-1), 'canceled');
});

// Parallel uploads must never scramble which
// ordinal a given attachment ends up delivered with, even though completion order can
// legitimately differ from submission order once uploads run concurrently (maxParallel).
// Ordinal correctness in the real client comes from the draft row (assigned at STAGING
// time, before any upload starts, and carried in the upload request itself) rather than
// from completion order -- this test proves that property holds through a scrambled-finish
// concurrent batch using a fake, timer-driven transport (no real network/DOM needed).
test('concurrent batch preserves per-item ordinal through out-of-order completion', async () => {
  const requestsSeen = [];
  const uploader = createUploader({
    maxParallel: 3,
    retryDelays: [0],
    transport: (request) => new Promise((resolve) => {
      requestsSeen.push({ requestId: request.requestId, ordinal: request.body.ordinal });
      // Deliberately finish out of submission order: later-submitted items finish first.
      const delayMs = [40, 5, 25, 0, 15][request.body.ordinal - 1];
      setTimeout(() => resolve({
        status: 201,
        body: { attachmentId: 'att-' + request.body.ordinal, ordinal: request.body.ordinal },
      }), delayMs);
    }),
  });

  const staged = [1, 2, 3, 4, 5].map((ordinal) => ({
    requestId: 'req-' + ordinal,
    body: { ordinal },
  }));

  // Kick off every upload at once (the parallel path) rather than a sequential
  // for-await loop -- CTMUploader's own maxParallel queue is what bounds concurrency.
  const results = await Promise.all(staged.map((item) => uploader.upload({
    url: '/api/sessions/s1/image-drafts', body: item.body, requestId: item.requestId,
  })));

  // Every result's ordinal matches the ordinal of the ITEM THAT PRODUCED IT, regardless
  // of how the fake transport reordered completion.
  results.forEach((result, index) => {
    assert.equal(result.ordinal, index + 1, `result ${index} kept its own ordinal`);
    assert.equal(result.attachmentId, 'att-' + (index + 1));
  });

  // The uploader never exceeded maxParallel in-flight requests at admission time.
  assert.equal(requestsSeen.length, 5);
  const ordinalsSeenInOrder = requestsSeen.map((r) => r.ordinal);
  assert.deepEqual(ordinalsSeenInOrder, [1, 2, 3, 4, 5], 'admission (queue order) still matches submission order');
});

test('shared uploader caps concurrency at three and preserves FIFO admission', async () => {
  const started = [];
  const releases = [];
  const uploader = createUploader({
    maxParallel: 3,
    retryDelays: [0],
    transport: request => new Promise(resolve => {
      started.push(request.requestId);
      releases.push(() => resolve({ status: 201, body: { requestId: request.requestId } }));
    }),
  });
  const uploads = Array.from({ length: 5 }, (_, index) => uploader.upload({
    url: '/upload', body: Buffer.from('x'), requestId: `request-${index}`,
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['request-0', 'request-1', 'request-2']);
  releases.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['request-0', 'request-1', 'request-2', 'request-3']);
  while (releases.length) releases.shift()();
  await new Promise(resolve => setImmediate(resolve));
  while (releases.length) releases.shift()();
  await Promise.all(uploads);
  assert.deepEqual(started, ['request-0', 'request-1', 'request-2', 'request-3', 'request-4']);
});

// ---------------------------------------------------------------------------------------------
// A held submission's uploader keeps
// retrying a restarting/slow machine until an absolute deadline, backing off 1s->2s->5s->10s.
function heldUploader(transport, waits, retryDelays = [0]) {
  return createUploader({ retryDelays, random: () => 1, wait: async ms => { if (waits) waits.push(ms); }, transport });
}
const held503 = code => ({ status: 503, body: { error: 'retry', code } });
const held400 = () => ({ status: 400, body: { code: 'bad_request' } });
const is400 = error => error && error.status === 400 && error.retryable === false;

test('machine_restarting / auth_store_busy / machine_slow bodies count as retryable', () => {
  for (const code of ['machine_restarting', 'auth_store_busy', 'machine_slow']) assert.equal(isRetryableBodyCode(code), true, code);
  assert.equal(isRetryableBodyCode('bad_request'), false);
  assert.equal(isRetryableBodyCode(undefined), false);
  assert.equal(isRetryableFailure(400, 'machine_restarting'), true, 'a body code retries even when the status alone would not');
  assert.equal(isRetryableFailure(503, undefined), true);
  assert.equal(isRetryableFailure(429, 'anything'), true);
  assert.equal(isRetryableFailure(400, undefined), false);
});

test('retryUntilMs keeps retrying past the default policy, backing off 1s->2s->5s', async () => {
  const waits = [];
  let calls = 0;
  const uploader = heldUploader(async () => { calls += 1; return calls <= 3 ? held503('machine_restarting') : { status: 201, body: { filename: 'ok.png' } }; }, waits);
  const result = await uploader.upload({ url: '/api/sessions/s/image-drafts', body: Buffer.from('x'), requestId: 'held-1', retryUntilMs: Date.now() + 60000 });
  assert.equal(result.filename, 'ok.png');
  assert.equal(calls, 4, 'kept retrying past the one default try');
  assert.deepEqual(waits, [1000, 2000, 5000], 'the first attempt is immediate; backoff 1s, 2s, 5s');
});

test('the held backoff caps at 10s and a non-retryable status stops the loop', async () => {
  const waits = [];
  let calls = 0;
  const uploader = heldUploader(async () => { calls += 1; return calls <= 5 ? held503('machine_slow') : held400(); }, waits);
  await assert.rejects(() => uploader.upload({ url: '/upload', body: Buffer.from('x'), retryUntilMs: Date.now() + 600000 }), is400);
  assert.deepEqual(waits, [1000, 2000, 5000, 10000, 10000], 'the backoff caps at 10s');
  assert.equal(calls, 6, 'one transport attempt per wait, then the non-retryable stop');
});

test('no retryUntilMs keeps the fixed-try policy; a non-retryable or expired deadline waits never/mutates nothing', async () => {
  const noWait = [];
  let plain = 0;
  const fixed = heldUploader(async () => { plain += 1; return held503(); }, noWait, [0, 0]);
  await assert.rejects(() => fixed.upload({ url: '/upload', body: Buffer.from('x') }));
  assert.equal(plain, 2, 'exactly the configured tries without a deadline');
  let bad = 0;
  const sentinel = heldUploader(async () => { bad += 1; return held400(); }, noWait, [0, 0, 0]);
  await assert.rejects(() => sentinel.upload({ url: '/upload', body: Buffer.from('x'), retryUntilMs: Date.now() + 60000 }), is400);
  assert.equal(bad, 1, 'a non-retryable error is never retried');
  let late = 0;
  const past = heldUploader(async () => { late += 1; return held503(); }, noWait, [0, 0, 0]);
  await assert.rejects(() => past.upload({ url: '/upload', body: Buffer.from('x'), retryUntilMs: Date.now() - 1000 }));
  assert.equal(late, 1, 'an already-expired deadline makes exactly one attempt');
  assert.deepEqual(noWait, [], 'no path here waited');
});
