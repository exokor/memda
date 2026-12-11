'use strict';

// The tri-state upload authority. A check that could not be ANSWERED is retryable and keeps the image; only a proven
// principal change is stale; every refusal is observable.
//
// The fixtures below are duplicated from tests/ctm-uploader.test.js on purpose: the upload test file is
// at its line cap, and a small local copy beats exporting internals from it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { createUploader, uploadRefusalDiagnostic, uploadFailureLine } = require('../public/js/ctm-uploader');
const Draft = require('../public/js/terminal-attachment-draft');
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
  // Lets a test answer the
  // private-state identity read with the server's real refusal (401) or an outage (503) verbatim.
  let identityOverride = null;
  const location = { origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test' };
  const window = {
    location, URL, Headers, Request,
    fetch: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
      calls.push({ url, init });
      if (url.pathname === '/api/fixture-cancel' && fixtureRequestHandler) {
        return fixtureRequestHandler(input, init);
      }
      if (url.pathname === '/api/auth/identity' && identityOverride) {
        return new Response(JSON.stringify(identityOverride.payload), { status: identityOverride.status });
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
    setIdentityResponse(value) { identityOverride = value; },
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

// The uploader only ever sees the frozen access facade (capture / isCurrent / verifyCurrent /
// principalOf / failureKind / whenReady), so this stub scripts those verdicts and pins exactly what
// the uploader does with each one. `state.current` is the lease the scope accepts, `state.captured`
// is what the upload captured at start, `state.ready` is what the next whenReady() yields.
function authorityStub(script = {}) {
  const leases = { old: Object.freeze({ id: 'old-lease' }), next: Object.freeze({ id: 'next-lease' }) };
  const principals = new Map([
    [leases.old, Object.freeze({ signature: 'principal-A', instanceId: 'instance-1' })],
    [leases.next, Object.freeze({ signature: script.nextSignature || 'principal-A', instanceId: 'instance-1' })],
  ]);
  const state = {
    captured: 'old', current: 'old', failureKind: 'unverified', verifyAnswers: [true], ready: 'old',
    onWait: null, ...script,
  };
  const calls = { verify: 0, wait: 0, waitArgs: [] };
  const access = Object.freeze({
    capture: () => (state.captured ? leases[state.captured] : null),
    isCurrent: lease => !!lease && !!state.current && lease === leases[state.current],
    verifyCurrent: async lease => {
      if (!lease || lease !== leases[state.current]) return false;
      calls.verify += 1;
      return state.verifyAnswers[Math.min(calls.verify - 1, state.verifyAnswers.length - 1)] !== false;
    },
    principalOf: lease => (lease && principals.get(lease)) || null,
    failureKind: () => (typeof state.failureKind === 'function' ? state.failureKind() : state.failureKind),
    whenReady: async opts => {
      calls.wait += 1;
      calls.waitArgs.push(opts);
      if (state.ready === 'never') return new Promise(resolve => setTimeout(() => resolve(null), opts.timeoutMs));
      if (typeof state.onWait === 'function') state.onWait(state);
      return state.ready === null ? null : leases[state.ready];
    },
  });
  return { state, calls, leases, access };
}

// Install a desktop access fixture plus the scripted private-state facade as the page-level globals
// the uploader reads, run `body`, then restore whatever was there before.
async function withScriptedRootAccess(csrf, script, body) {
  const owner = await ownerAccessFixture(csrf);
  const stub = authorityStub(script);
  owner.window.CTMRootPrivateAccess = stub.access;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    globalThis.window = owner.window;
    return await body(owner, stub);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
}

// Install a
// caller-built facade as the page-level root access, so a test can decide exactly when "the scope
// becomes current" (the real notify()) happens -- no clock and no elapsed-time assertion involved.
async function withRootAccess(csrf, access, body) {
  const owner = await ownerAccessFixture(csrf);
  owner.window.CTMRootPrivateAccess = access;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    globalThis.window = owner.window;
    return await body(owner);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
}

// A facade whose lease is CAPTURED at upload start while the scope is NOT current (the unverified
// window), with a `whenReady` the test resolves by hand. `notifyCurrent()` is the facade's real
// notify(): the scope is current again, every waiter gets the lease, and the next re-check answers.
// `modes` scripts each whenReady call in order: 'immediate' (resolves now with the lease or null) or
// 'manual' (pending until notifyCurrent()).
function manualReadyFacade() {
  const lease = Object.freeze({ id: 'wp7-lease' });
  const principal = Object.freeze({ signature: 'principal-A', instanceId: 'instance-1' });
  const state = { current: false, verified: false };
  const readyWaiters = [];
  const modes = [];
  const access = Object.freeze({
    capture: () => lease,
    isCurrent: () => state.current === true,
    verifyCurrent: async () => state.current === true && state.verified === true,
    principalOf: candidate => (candidate === lease ? principal : null),
    failureKind: () => 'unverified',
    whenReady: () => {
      const mode = modes.length ? modes.shift() : 'immediate';
      if (mode === 'manual') return new Promise(resolve => readyWaiters.push(resolve));
      return Promise.resolve(state.current ? lease : null);
    },
  });
  return {
    access, lease, state, modes,
    notifyCurrent() {
      state.current = true;
      while (readyWaiters.length) readyWaiters.shift()(lease);
    },
  };
}

const FORWARDED_DRAFT_URL = '/api/sessions/remote-1/image-drafts?provider=claude&ordinal=1&request_id=';

function draftUploader(owner, sent, extra = {}) {
  return createUploader({
    ownerAccess: owner.access, retryDelays: [0],
    transport: async request => { sent.push(request); return { status: 201, body: { accepted: request.requestId } }; },
    ...extra,
  });
}

test('an unanswered authority check waits for the scope and then uploads exactly once', async () => {
  const sent = [];
  await withScriptedRootAccess('fixture-unverified-csrf', { verifyAnswers: [false, true] }, async (owner, stub) => {
    const result = await draftUploader(owner, sent).upload({
      url: FORWARDED_DRAFT_URL + 'ac1a', method: 'POST',
      headers: { 'Content-Type': 'image/png' }, body: Buffer.from('pasted bytes'), requestId: 'ac1a',
    });
    assert.deepEqual(result, { accepted: 'ac1a' });
    assert.ok(stub.calls.verify >= 2, 'the identity read was answered false once, then true');
    assert.equal(stub.calls.wait, 1, 'the uploader waited for the scope instead of refusing');
    assert.ok(stub.calls.waitArgs[0].timeoutMs > 0, 'the wait is bounded by the remaining upload deadline');
    assert.equal(sent.length, 1, 'exactly one POST body is sent');
    assert.equal(sent[0].requestId, 'ac1a');
    assert.equal(sent[0].body.toString(), 'pasted bytes');
    assert.equal(new Headers(sent[0].headers).get('x-ctm-csrf'), 'fixture-unverified-csrf');
  });
});

test('a scope re-prepared with the SAME principal uploads on the new lease', async () => {
  const sent = [];
  await withScriptedRootAccess('fixture-rebind-csrf', {
    captured: 'old', current: null, failureKind: 'unverified', ready: 'next',
    onWait: state => { state.current = 'next'; },   // the recovery owner installs the fresh lease
  }, async (owner, stub) => {
    const result = await draftUploader(owner, sent).upload({
      url: FORWARDED_DRAFT_URL + 'ac1b', body: Buffer.from('rebound bytes'), requestId: 'ac1b',
    });
    assert.deepEqual(result, { accepted: 'ac1b' });
    assert.equal(stub.calls.wait, 1, 'the retired A lease sent the upload to the readiness wait');
    assert.ok(stub.calls.verify >= 1, 'the new lease is verified before the POST');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.toString(), 'rebound bytes');
  });
});

test('a scope re-prepared with a DIFFERENT principal refuses STALE and never POSTs', async () => {
  const sent = [];
  await withScriptedRootAccess('fixture-changed-csrf', {
    captured: 'old', current: null, failureKind: 'unverified', ready: 'next', nextSignature: 'principal-B',
    onWait: state => { state.current = 'next'; },
  }, async (owner, stub) => {
    const outcome = await observed(draftUploader(owner, sent).upload({
      url: FORWARDED_DRAFT_URL + 'ac1c', body: Buffer.from('changed bytes'), requestId: 'ac1c',
    }));
    assert.ok(isStaleUpload(outcome.error), 'a different principal is stale, exactly as before');
    assert.deepEqual(uploadRefusalDiagnostic(outcome.error), { kind: 'authority_changed', attempt: 0 });
    assert.equal(sent.length, 0, 'no POST is sent after the principal change is seen');
    assert.equal(stub.calls.wait, 1);
  });
});

test('unverified past the upload deadline rejects CTM_UPLOAD_UNVERIFIED, retryable, no POST', async () => {
  const sent = [];
  await withScriptedRootAccess('fixture-expired-csrf', { verifyAnswers: [false], failureKind: 'unverified', ready: 'never' }, async (owner, stub) => {
    const uploader = draftUploader(owner, sent, { retryDelays: [0, 0, 0], uploadDeadlineMs: 25 });
    const outcome = await observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'ac1e', body: Buffer.from('kept bytes'), requestId: 'ac1e',
    }));
    assert.equal(outcome.error?.code, 'CTM_UPLOAD_UNVERIFIED');
    assert.equal(outcome.error?.retryable, true);
    assert.equal(outcome.error?.status, 0);
    assert.deepEqual(uploadRefusalDiagnostic(outcome.error), { kind: 'authority_unverified', attempt: 0 });
    assert.equal(sent.length, 0, 'the image bytes stay in the draft: nothing reached transport');
    assert.ok(stub.calls.wait >= 1, 'the uploader waited for the scope before giving up');
    assert.ok(stub.calls.waitArgs.every(args => args.timeoutMs > 0 && args.timeoutMs <= 25),
      'every wait is bounded by the remaining upload deadline');
  });
});

test('a legacy root access without the verdict methods is still STALE', async () => {
  const owner = await ownerAccessFixture('fixture-legacy-csrf');
  const sent = [];
  const lease = Object.freeze({ id: 'legacy-lease' });
  owner.window.CTMRootPrivateAccess = {
    capture: () => lease, isCurrent: () => false, verifyCurrent: async () => false,
  };
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    globalThis.window = owner.window;
    const outcome = await observed(draftUploader(owner, sent).upload({
      url: FORWARDED_DRAFT_URL + 'legacy', body: Buffer.from('legacy bytes'), requestId: 'legacy',
    }));
    assert.ok(isStaleUpload(outcome.error), 'a missing failureKind() cannot prove unverified, so it fails closed');
    assert.equal(sent.length, 0);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('the refusal diagnostic names the reason on both refusal paths and nothing else', () => {
  assert.deepEqual(uploadRefusalDiagnostic({ code: 'CTM_UPLOAD_STALE', attempts: 2 }),
    { kind: 'authority_changed', attempt: 2 });
  assert.deepEqual(uploadRefusalDiagnostic({ code: 'CTM_UPLOAD_UNVERIFIED', attempts: 1 }),
    { kind: 'authority_unverified', attempt: 1 });
  assert.deepEqual(uploadRefusalDiagnostic({ code: 'CTM_UPLOAD_STALE' }), { kind: 'authority_changed', attempt: 0 });
  assert.equal(uploadRefusalDiagnostic({ code: 'CTM_UPLOAD_HTTP', status: 500, attempts: 1 }), null);
  assert.equal(uploadRefusalDiagnostic({ code: 'CTM_UPLOAD_CANCELED' }), null);
  assert.equal(uploadRefusalDiagnostic(new Error('network down')), null);
  assert.equal(uploadRefusalDiagnostic(null), null);
  assert.equal(uploadRefusalDiagnostic(undefined), null);
});

test('with the desktop opt-in a 503 identity answer keeps the private-state scope ready', async () => {
  const owner = await rootAuthorityFixture('fixture-ac2a-csrf');
  const lease = owner.rootLease;
  try {
    owner.setIdentityResponse({ status: 503, payload: { error: 'unavailable' } });
    assert.equal(await owner.rootAccess.verifyCurrent(lease), false, 'an answered 503 fails the operation');
    assert.equal(owner.rootAccess.capture(), lease, 'the ready desktop lease survives an answered 503');
    assert.equal(owner.runtime.snapshot().status, 'ready');
  } finally {
    owner.runtime.invalidate();
  }
});

test('a 401 identity answer or a principal mismatch still retires the desktop scope', async () => {
  const unauthorized = await rootAuthorityFixture('fixture-ac2b-csrf');
  try {
    unauthorized.setIdentityResponse({ status: 401, payload: { error: 'unauthorized' } });
    assert.equal(await unauthorized.rootAccess.verifyCurrent(unauthorized.rootLease), false);
    assert.equal(unauthorized.rootAccess.capture(), null, 'a 401 identity answer retires the desktop lease');
    assert.notEqual(unauthorized.runtime.snapshot().status, 'ready');
  } finally {
    unauthorized.runtime.invalidate();
  }

  const mismatched = await rootAuthorityFixture('fixture-ac2b-mismatch-csrf');
  try {
    mismatched.setRawOwnerIdentity('fixture-ac2b-other-owner', 7);
    assert.equal(await mismatched.rootAccess.verifyCurrent(mismatched.rootLease), false);
    assert.equal(mismatched.rootAccess.capture(), null, 'a principal mismatch retires the desktop lease');
    assert.notEqual(mismatched.runtime.snapshot().status, 'ready');
  } finally {
    mismatched.runtime.invalidate();
  }
});

// =============================================================================================
// An immediately-answered unverified verdict must not spin the identity read. The
// gate waits AT MOST ONCE per call and re-checks once; only the uploader's attempt loop, which backs
// off between attempts, may ask again.
// =============================================================================================

test('an immediately-answered unverified verdict cannot spin the identity read', async () => {
  // The scope is READY and whenReady() resolves at once with the same lease, so the only thing that
  // can bound the number of identity reads is the gate itself: one wait and one re-check per call.
  const counted = async (uploadDeadlineMs) => {
    const sent = [];
    let calls = null;
    await withScriptedRootAccess('fixture-spin-csrf', { verifyAnswers: [false], failureKind: 'unverified', ready: 'old' },
      async (owner, stub) => {
        const started = Date.now();
        const uploader = draftUploader(owner, sent, { retryDelays: [0, 0, 0, 0], uploadDeadlineMs });
        const outcome = await observed(uploader.upload({
          url: FORWARDED_DRAFT_URL + 'spin', body: Buffer.from('kept bytes'), requestId: 'spin',
        }));
        calls = { ...stub.calls, elapsed: Date.now() - started, error: outcome.error, sent: sent.length };
      });
    return calls;
  };
  const generous = await counted(60000);
  const cramped = await counted(50);

  assert.equal(generous.error?.code, 'CTM_UPLOAD_UNVERIFIED', 'an unanswerable check is retryable, not stale');
  assert.equal(generous.error?.retryable, true);
  assert.equal(generous.error?.status, 0);
  assert.equal(generous.sent, 0, 'the image bytes stay in the draft: nothing reached transport');
  // The elapsed-time assertion that stood here (`generous.elapsed < 5000`) is gone: test-timing-lint
  // a lint refuses a bound on a clock-tainted value. The equal verify counts below already prove the
  // identity read is O(gate) and not O(elapsed) -- a 60 s and a 50 ms deadline read exactly the same
  // number of times -- so nothing is lost by deleting it.
  // One wait + one re-check per gate CALL, and the pre-loop gates now add the uploader's own bounded
  // backoff (1 + retryDelays.length invocations, 2 identity reads each). The count is a function
  // of the code path, not of the 1200x difference between the two deadlines.
  const perGateBudget = 2 * (4 + 1);
  assert.ok(generous.verify <= perGateBudget,
    `verifyCurrent calls bounded by the gate, not by elapsed time (saw ${generous.verify}, budget ${perGateBudget})`);
  assert.equal(generous.verify, cramped.verify,
    'the identity-read count is identical for a 60 s and a 50 ms deadline (no elapsed-time spin)');
});

test('the attempt loop re-runs the gate after an unverified attempt and uploads once', async () => {
  const sent = [];
  // The gate runs at ctm-uploader.js:559/566 (upload start), :601 (outside the attempt try) and :620
  // (the first gate INSIDE the attempt try). Answers 1-3 are therefore true, answers 4-5 (the gate at
  // :620 and its single re-check) are false, so attempt 0 refuses unverified; the loop backs off
  // (retryDelays [0,0,0,0]) and attempt 1 re-runs the gate, which now answers true.
  await withScriptedRootAccess('fixture-late-true-csrf', {
    verifyAnswers: [true, true, true, false, false, true], failureKind: 'unverified', ready: 'old',
  }, async (owner, stub) => {
    const uploader = draftUploader(owner, sent, { retryDelays: [0, 0, 0, 0], uploadDeadlineMs: 60000 });
    const result = await uploader.upload({
      url: FORWARDED_DRAFT_URL + 'late', body: Buffer.from('late bytes'), requestId: 'late',
    });
    assert.deepEqual(result, { accepted: 'late' });
    assert.equal(stub.calls.wait, 1, 'exactly one bounded wait, inside the failing attempt');
    // O(attempts), not O(elapsed time): each gate costs one read, two when it is unanswerable.
    const readBudget = 4 * (4 + 1);
    assert.ok(stub.calls.verify <= readBudget,
      `verifyCurrent calls stay bounded by the attempts (saw ${stub.calls.verify}, budget ${readBudget})`);
    assert.equal(sent.length, 1, 'the retry delivered exactly one POST body');
    assert.equal(sent[0].body.toString(), 'late bytes');
  });
});

test('a refusal logs one diagnostic with the scope verdict, and a broken scope degrades to ""', async () => {
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warns.push(args); };
  try {
    await withScriptedRootAccess('fixture-diag-csrf', {
      captured: 'old', current: null, failureKind: 'changed', ready: null,
    }, async owner => {
      const outcome = await observed(draftUploader(owner, []).upload({
        url: FORWARDED_DRAFT_URL + 'diag', body: Buffer.from('x'), requestId: 'diag',
      }));
      assert.ok(isStaleUpload(outcome.error));
    });
    // Failure path of the added call: the scope's own failureKind() throws.
    await withScriptedRootAccess('fixture-diag-broken-csrf', {
      captured: 'old', current: null, ready: null,
      failureKind: () => { throw new Error('scope gone'); },
    }, async owner => {
      const outcome = await observed(draftUploader(owner, []).upload({
        url: FORWARDED_DRAFT_URL + 'diag-broken', body: Buffer.from('x'), requestId: 'diag-broken',
      }));
      assert.ok(isStaleUpload(outcome.error), 'a throwing failureKind() still fails closed to stale');
    });
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warns.length, 2, 'exactly one refusal report per refused upload');
  assert.ok(warns.every(args => args[0] === '[ctm-uploader] upload refused'));
  assert.deepEqual(warns.map(args => args[1]), [
    { kind: 'authority_changed', attempt: 0, scope: 'changed' },
    { kind: 'authority_changed', attempt: 0, scope: '' },
  ]);
  assert.ok(!/https?:|\/api\/|csrf|token=/i.test(JSON.stringify(warns)), 'no URL, token or owner data');
});

// =============================================================================================
// The gates BEFORE the attempt loop sit OUTSIDE the attempt try, so a single-shot
// unverified verdict there used to reject in 0 ms with no retry -- a real upload-start
// case, where the private-state scope is still coming up. They now back off with the uploader's own
// retryDelays (bounded, honouring the deadline and the caller's abort) and re-check; only a PROVEN
// change refuses at once. `random: () => 0` keeps the attempt loop's own jitter out of `waits`.
// =============================================================================================

test('an unverified verdict at upload start backs off, re-checks, and uploads once', async () => {
  const sent = [];
  const waits = [];
  // The first pre-loop gate (ctm-uploader.js:559) answers false twice -- its own one wait + re-check --
  // so it throws UNVERIFIED; the gate's backoff then waits retryDelays[0] and re-runs, and the gate
  // now answers true, so the upload proceeds to exactly one POST.
  await withScriptedRootAccess('fixture-d2a-csrf', {
    verifyAnswers: [false, false, true], failureKind: 'unverified', ready: 'old',
  }, async (owner, stub) => {
    const uploader = draftUploader(owner, sent, {
      retryDelays: [5, 5, 5], uploadDeadlineMs: 60000, random: () => 0,
      wait: async ms => { waits.push(ms); },
    });
    const result = await uploader.upload({
      url: FORWARDED_DRAFT_URL + 'd2a', body: Buffer.from('kept bytes'), requestId: 'd2a',
    });
    assert.deepEqual(result, { accepted: 'd2a' });
    assert.deepEqual(waits, [5], 'exactly one bounded backoff before the re-check that answered');
    assert.equal(sent.length, 1, 'the image reached transport exactly once');
    assert.equal(sent[0].body.toString(), 'kept bytes');
  });
});

test('a constant unverified verdict backs off in order and stays retryable, no POST', async () => {
  const sent = [];
  const waits = [];
  const delays = [10, 20, 30];
  await withScriptedRootAccess('fixture-d2b-csrf', {
    verifyAnswers: [false], failureKind: 'unverified', ready: 'old',
  }, async (owner, stub) => {
    const uploader = draftUploader(owner, sent, {
      retryDelays: delays, uploadDeadlineMs: 60000, random: () => 0,
      wait: async ms => { waits.push(ms); },
    });
    const outcome = await observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'd2b', body: Buffer.from('kept bytes'), requestId: 'd2b',
    }));
    assert.equal(outcome.error?.code, 'CTM_UPLOAD_UNVERIFIED', 'an unanswerable check stays retryable');
    assert.equal(outcome.error?.retryable, true);
    assert.equal(outcome.error?.status, 0);
    assert.equal(sent.length, 0, 'nothing reached transport');
    assert.deepEqual(waits, delays, "each backoff used the uploader's own retryDelays, in order");
    // 1 + retryDelays.length gate invocations, two identity reads each: bounded by the recheck count,
    // never by elapsed time.
    const readBudget = 2 * (delays.length + 1);
    assert.ok(stub.calls.verify <= readBudget,
      `verifyCurrent calls bounded by the rechecks (saw ${stub.calls.verify}, budget ${readBudget})`);
  });
});

test('a principal change during the backoff refuses STALE at once, no POST', async () => {
  const sent = [];
  const waits = [];
  let kindCalls = 0;
  // The first gate invocation reads 'unverified' twice (its own wait + re-check) and throws; the
  // backoff waits, then the re-run gate's first read now sees 'changed' -- a PROVEN principal change.
  const failureKinds = ['unverified', 'unverified', 'changed'];
  await withScriptedRootAccess('fixture-d2c-csrf', {
    verifyAnswers: [false], ready: 'old',
    failureKind: () => failureKinds[Math.min(kindCalls++, failureKinds.length - 1)],
  }, async (owner, stub) => {
    const uploader = draftUploader(owner, sent, {
      retryDelays: [10, 20, 30], uploadDeadlineMs: 60000, random: () => 0,
      wait: async ms => { waits.push(ms); },
    });
    const outcome = await observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'd2c', body: Buffer.from('kept bytes'), requestId: 'd2c',
    }));
    assert.ok(isStaleUpload(outcome.error), 'a proven change is CTM_UPLOAD_STALE, retryable false');
    assert.equal(sent.length, 0, 'nothing reached transport');
    assert.deepEqual(waits, [10], 'the change was detected during the backoff, after exactly one wait');
  });
});

test('the backoff stops at the upload deadline and clamps the last wait', async () => {
  const sent = [];
  const waits = [];
  let clock = 0;
  // The failure path of the added call: the deadline check and the `Math.min(delay, remaining)` clamp.
  // With deadlineAt = 15 ms: re-check 1 waits 10, re-check 2 is clamped to the 5 ms left, then the
  // re-check count still has budget but `remaining` is 0, so the gate gives up as UNVERIFIED.
  await withScriptedRootAccess('fixture-d2d-csrf', {
    verifyAnswers: [false], failureKind: 'unverified', ready: 'old',
  }, async (owner, stub) => {
    const uploader = draftUploader(owner, sent, {
      retryDelays: [10, 20, 30], uploadDeadlineMs: 15, random: () => 0,
      now: () => clock,
      wait: async ms => { waits.push(ms); clock += ms; },
    });
    const outcome = await observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'd2d', body: Buffer.from('kept bytes'), requestId: 'd2d',
    }));
    assert.equal(outcome.error?.code, 'CTM_UPLOAD_UNVERIFIED', 'past the deadline it stays retryable');
    assert.equal(outcome.error?.retryable, true);
    assert.equal(sent.length, 0, 'nothing reached transport');
    assert.deepEqual(waits, [10, 5], 'the second wait was clamped to the time left in the deadline');
    // Three gate invocations: two reads each, except the last, whose own bounded wait already sees the
    // expired deadline and returns without a second read.
    assert.equal(stub.calls.verify, 5, 'reads stop at the deadline');
  });
});

// =============================================================================================
// The held-mode
// attempt loop keeps OUR tri-state authority handling inside THEIR held structure. An UNVERIFIED
// verdict is retryable, so a held submission keeps retrying it on the held cadence until the check
// is answered (one POST); a PROVEN principal change is CTM_UPLOAD_STALE and breaks at once (no POST),
// even though held mode allows an unbounded attempt count. `random: () => 1` pins the held delay.
// =============================================================================================

test('held mode retries an unverified verdict then POSTs once; a principal change refuses STALE at once', async () => {
  const heldExtra = () => ({
    retryUntilMs: Date.now() + 60000, uploadDeadlineMs: 60000, random: () => 1,
  });

  // Phase A: the pre-loop gates answer current (reads 1-2) and the loop-top gate current (read 3);
  // the in-loop gate then answers unverified TWICE -- its own bounded wait plus re-check -- so it
  // throws CTM_UPLOAD_UNVERIFIED. The held loop retries that retryable verdict after the 1s held
  // delay, the check is now answered, and exactly one POST is sent.
  const sentA = [];
  const waitsA = [];
  await withScriptedRootAccess('fixture-held-a-csrf', {
    verifyAnswers: [true, true, true, false, false, true], failureKind: 'unverified', ready: 'old',
  }, async (owner, stub) => {
    const uploader = draftUploader(owner, sentA, { ...heldExtra(), wait: async ms => { waitsA.push(ms); } });
    const result = await uploader.upload({
      url: FORWARDED_DRAFT_URL + 'held-a', body: Buffer.from('held bytes'), requestId: 'held-a',
    });
    assert.deepEqual(result, { accepted: 'held-a' });
    assert.equal(sentA.length, 1, 'the recovered check POSTs exactly once');
    assert.equal(sentA[0].body.toString(), 'held bytes');
    assert.deepEqual(waitsA, [1000], 'the held cadence waited 1s before the answered attempt');
    assert.ok(stub.calls.wait >= 1, 'the unverified verdict first waited for the scope');
  });

  // Phase B: the same in-loop gate now answers a PROVEN change (read 4), so the loop must refuse
  // CTM_UPLOAD_STALE and break immediately -- held mode must not retry a non-retryable refusal.
  // Reads 5+ stay current, so dropping the non-retryable break would let attempt 1 reach transport
  // (this array makes the test a discriminator for that break, not just for the refusal code).
  const sentB = [];
  const waitsB = [];
  await withScriptedRootAccess('fixture-held-b-csrf', {
    verifyAnswers: [true, true, true, false, true], failureKind: 'changed', ready: 'old',
  }, async (owner) => {
    const uploader = draftUploader(owner, sentB, { ...heldExtra(), wait: async ms => { waitsB.push(ms); } });
    const outcome = await observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'held-b', body: Buffer.from('kept bytes'), requestId: 'held-b',
    }));
    assert.ok(isStaleUpload(outcome.error), 'a proven change is CTM_UPLOAD_STALE, retryable false');
    assert.equal(sentB.length, 0, 'nothing reached transport');
    assert.deepEqual(waitsB, [], 'held mode never retries a non-retryable refusal');
  });
});

// =============================================================================================
// One plain owner-facing line for a failed upload, never a code and never an all-caps token; a cancel
// shows nothing. The chip's short state is TerminalAttachmentDraft.statusText.
// =============================================================================================

const LINE_UNANSWERED = 'Image not sent — CTM didn\'t answer. Paste it again in a moment.';
const LINE_STALE = 'Image not sent — this page signed in as someone else. Reload the page, then paste it again.';
const LINE_TOO_LARGE = 'Image not sent — it is too large. Try a smaller image.';
const LINE_UNCONFIRMED = 'Image uploaded, but this tab could not confirm it. Reload the page to see it.';
const LINE_GENERIC = 'Image not sent — paste it again.';
const CODE_TOKEN = /CTM_|[A-Z_]{6,}/;

test('uploadFailureLine is one plain line per code, never a code or an all-caps token', () => {
  const cases = [
    [{ code: 'CTM_UPLOAD_UNVERIFIED', status: 0 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_NETWORK', status: 0 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_STALLED', status: 0 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_TIMEOUT', status: 0 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_HTTP', status: 0 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_HTTP', status: 429 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_HTTP', status: 502 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_HTTP', status: 503 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_HTTP', status: 504 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_HTTP', status: 500 }, LINE_UNANSWERED],
    [{ code: 'CTM_UPLOAD_STALE', status: 0 }, LINE_STALE],
    [{ code: 'CTM_UPLOAD_HTTP', status: 413 }, LINE_TOO_LARGE],
    [{ code: 'CTM_UPLOAD_TOO_LARGE', status: 0 }, LINE_TOO_LARGE],
    // The bytes are already in the provider draft; re-pasting would duplicate, so the line must
    // not read like the generic "paste it again" (both the real no-status shape and a 0 status).
    [{ code: 'CTM_UPLOAD_PUBLICATION_REJECTED' }, LINE_UNCONFIRMED],
    [{ code: 'CTM_UPLOAD_PUBLICATION_REJECTED', status: 0 }, LINE_UNCONFIRMED],
    [{ code: 'CTM_UPLOAD_HTTP', status: 400 }, LINE_GENERIC],
    [{ code: 'CTM_UPLOAD_HTTP', status: 401 }, LINE_GENERIC],
    [{ code: 'CTM_UPLOAD_HTTP', status: 403 }, LINE_GENERIC],
    [{ code: 'CTM_UPLOAD_HTTP', status: 409 }, LINE_GENERIC],
  ];
  for (const [error, expected] of cases) {
    const line = uploadFailureLine(error);
    assert.equal(line, expected, `${error.code} / status ${error.status}`);
    assert.ok(!CODE_TOKEN.test(line), `no code token in ${JSON.stringify(line)}`);
  }
  assert.equal(uploadFailureLine({ code: 'CTM_UPLOAD_CANCELED', status: 0 }), null, 'a cancel shows nothing');
});

test('a value the uploader never shapes still returns a plain string', () => {
  // The three index.html call sites hand uploadFailureLine whatever the catch bound; a bare Error, a
  // string, undefined and an error carrying only errorCode/httpStatus must all be safe and code-free.
  const shapes = [
    new Error('Upload owner access changed'),
    'Upload canceled',
    undefined,
    null,
    { errorCode: 'CTM_UPLOAD_STALE', httpStatus: 0 },
  ];
  for (const error of shapes) {
    const line = uploadFailureLine(error);
    assert.equal(typeof line, 'string', `a plain line for ${String(error)}`);
    assert.ok(!CODE_TOKEN.test(line), `no code token in ${JSON.stringify(line)}`);
  }
  // errorCode/httpStatus (the shape the chip re-derives from the persisted attachment) is honoured.
  assert.equal(uploadFailureLine({ errorCode: 'CTM_UPLOAD_STALE', httpStatus: 0 }), LINE_STALE);
  assert.equal(uploadFailureLine({ errorCode: 'CTM_UPLOAD_UNVERIFIED', httpStatus: 0 }), LINE_UNANSWERED);
});

test('a publication-rejected upload says the image is uploaded, never "paste it again"', () => {
  // _terminalRejectedUploadOutcome (public/js/terminal/runtime-12-b.js:215): the bytes ARE in the
  // provider draft; a re-paste would duplicate them. So this code must NOT fall through to the generic
  // line -- it gets its own row, and both the real no-status shape and an explicit status 0 hit it
  // (the raw error carries no status, and the chip re-derives from {code, status: undefined}).
  for (const error of [{ code: 'CTM_UPLOAD_PUBLICATION_REJECTED' }, { code: 'CTM_UPLOAD_PUBLICATION_REJECTED', status: 0 }]) {
    const line = uploadFailureLine(error);
    assert.equal(line, LINE_UNCONFIRMED, `${JSON.stringify(error)} gets the uploaded-but-unconfirmed line`);
    assert.notEqual(line, LINE_GENERIC, 'never the generic "paste it again" line');
    assert.ok(!CODE_TOKEN.test(line), 'no code token in the line');
    assert.match(line, /Reload/, 'names the way back to the true state');
    assert.doesNotMatch(line, /not sent/i, 'the image WAS sent -- the line must not claim otherwise');
  }
});

test('the chip short state for a failed upload is "Not sent", and the full line is re-derivable', () => {
  const draft = Draft.createDraft();
  const stale = Draft.addUploading(draft, { clientId: 'att_stale', filename: 'a.png' });
  Draft.markFailed(draft, stale.clientId, Object.assign(new Error('Upload owner access changed'),
    { code: 'CTM_UPLOAD_STALE', status: 0, retryable: false }));
  assert.equal(Draft.statusText(stale), 'Not sent', 'the chip shows the short state, not the raw message');
  assert.equal(stale.error, 'Upload owner access changed', 'the raw message stays on the attachment for reporting');
  assert.equal(stale.errorCode, 'CTM_UPLOAD_STALE');
  assert.ok(!CODE_TOKEN.test(Draft.statusText(stale)), 'no code token in the chip short state');
  // index.html renders this beside/under the chip (and in title); it is derived from the persisted code.
  assert.equal(uploadFailureLine({ code: stale.errorCode, status: stale.httpStatus }), LINE_STALE);

  const unverified = Draft.addUploading(draft, { clientId: 'att_unverified', filename: 'b.png' });
  Draft.markFailed(draft, unverified.clientId, { code: 'CTM_UPLOAD_UNVERIFIED', status: 0, retryable: true });
  assert.equal(Draft.statusText(unverified), 'Not sent');
  assert.equal(uploadFailureLine({ code: unverified.errorCode, status: unverified.httpStatus }), LINE_UNANSWERED);
});

// =============================================================================================
// The identity-wait
// chip phase (Defect B) and the wake-on-ready backoff (Defect C).
// =============================================================================================

test('the identity-wait phase is reported through onAuthorityWait and cleared on POST', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const phases = [];
  const manual = manualReadyFacade();
  manual.modes.push('immediate', 'manual');   // the gate's own bounded wait, then the backoff's ready-race
  const delayEntered = deferred();
  let releaseDelay = null;
  await withRootAccess('fixture-wp7b-csrf', manual.access, async owner => {
    const uploader = createUploader({
      ownerAccess: owner.access, retryDelays: [1000], uploadDeadlineMs: 600000, random: () => 0,
      wait: async ms => { delayEntered.resolve(ms); await new Promise(resolve => { releaseDelay = resolve; }); },
      transport: async request => { sent.push(request); return { status: 201, body: { accepted: request.requestId } }; },
    });
    const outcome = observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'wp7b', body: Buffer.from('wait bytes'), requestId: 'wp7b',
      onAuthorityWait: info => phases.push(info.waitingMs),
    }));
    assert.equal(await delayEntered.promise, 1000, 'the uploader entered its own retryDelays delay');
    assert.deepEqual(phases, [], 'nothing is reported before the threshold elapses');
    t.mock.timers.tick(10000);   // the named AUTHORITY_WAIT_CHIP_MS threshold, not real time
    assert.deepEqual(phases, [10000], 'the wait phase is reported once the threshold elapsed');
    manual.state.current = true;   // the scope is current again, so the identity read can answer
    manual.state.verified = true;
    releaseDelay();
    assert.deepEqual(await outcome, { value: { accepted: 'wp7b' } });
    assert.equal(sent.length, 1, 'the image reached transport exactly once');
    assert.deepEqual(phases, [10000, 0], 'the phase clears when the real POST starts');
  });
});

// When every /api/auth/identity response is held, the gate never REJECTS inside the window -- it is
// stuck INSIDE checkUploadAuthority -- so arming only on a rejection would leave the chip on
// "Uploading" for the whole wait. The wait must be reported from the gate's own start, with nothing
// to unblock it.
test('an identity read that never answers still reports the wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const phases = [];
  const lease = Object.freeze({ id: 'wp7b2-lease' });
  const principal = Object.freeze({ signature: 'principal-A', instanceId: 'instance-1' });
  let reads = 0;
  let answerFirstRead = null;
  const access = Object.freeze({
    capture: () => lease,
    isCurrent: () => true,
    // The FIRST identity read never answers on its own (the held response); later reads answer current.
    verifyCurrent: () => {
      reads += 1;
      if (reads === 1) return new Promise(resolve => { answerFirstRead = resolve; });
      return Promise.resolve(true);
    },
    principalOf: candidate => (candidate === lease ? principal : null),
    failureKind: () => 'unverified',
    whenReady: () => new Promise(() => {}),
  });
  await withRootAccess('fixture-wp7b2-csrf', access, async owner => {
    const uploader = createUploader({
      ownerAccess: owner.access, retryDelays: [0], uploadDeadlineMs: 600000, random: () => 0,
      transport: async request => { sent.push(request); return { status: 201, body: { accepted: request.requestId } }; },
    });
    const outcome = observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'wp7b2', body: Buffer.from('held bytes'), requestId: 'wp7b2',
      onAuthorityWait: info => phases.push(info.waitingMs),
    }));
    assert.equal(reads, 1, 'the first gate is already inside an unanswered identity read');
    assert.deepEqual(phases, [], 'nothing is reported before the threshold elapses');
    assert.equal(sent.length, 0, 'no POST while the identity read is unanswered');
    t.mock.timers.tick(10000);   // the named AUTHORITY_WAIT_CHIP_MS threshold, not real time
    assert.deepEqual(phases, [10000], 'the wait is reported while the check is STILL unanswered (no rejection needed)');
    answerFirstRead(true);   // the held identity read finally answers current
    assert.deepEqual(await outcome, { value: { accepted: 'wp7b2' } });
    assert.equal(sent.length, 1, 'the image reached transport exactly once');
    assert.deepEqual(phases, [10000, 0], 'the phase clears when the real POST starts');
  });
});

test('a backoff wakes the instant the scope becomes current, not after the delay', async () => {
  const sent = [];
  const waits = [];
  const manual = manualReadyFacade();
  manual.modes.push('immediate', 'manual');
  const delayEntered = deferred();
  await withRootAccess('fixture-wp7c-csrf', manual.access, async owner => {
    const uploader = draftUploader(owner, sent, {
      retryDelays: [60000], uploadDeadlineMs: 600000, random: () => 0,
      // The delay NEVER resolves: the only thing that can end the backoff is the ready signal. If the
      // upload still POSTs, the wake came from the scope becoming current, not from the delay elapsing.
      wait: async ms => { waits.push(ms); delayEntered.resolve(); return new Promise(() => {}); },
    });
    const outcome = observed(uploader.upload({
      url: FORWARDED_DRAFT_URL + 'wp7c', body: Buffer.from('wake bytes'), requestId: 'wp7c',
    }));
    await delayEntered.promise;
    assert.deepEqual(waits, [60000], 'the uploader entered its own retryDelays backoff');
    assert.equal(sent.length, 0, 'no POST while the identity check is unanswered');
    manual.state.verified = true;
    manual.notifyCurrent();   // the facade notifies: the scope is current again
    assert.deepEqual(await outcome, { value: { accepted: 'wp7c' } });
    assert.equal(sent.length, 1, 'the POST started on the notify, while the delay was still pending');
    assert.equal(sent[0].body.toString(), 'wake bytes');
  });
});
