'use strict';

const { expect } = require('@playwright/test');

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function installPausedMobileClock(page) {
  const start = new Date('2026-10-14T12:00:00Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start);
  return start.getTime();
}

// Override only the raw verifier, after bootstrap when the fixture starts authenticated.
async function routeRawIdentityFailure(page, code, status = 401) {
  const handler = (route) => json(route, { error: 'unauthorized', auth_error: code }, status);
  await page.route('**/api/auth/me', handler);
  return handler;
}

async function blockOwnerMutations(page) {
  await routeRawIdentityFailure(page, 'owner_session_expired');
  const applied = await page.evaluate(async () => {
    const access = window.CTMMobilePrincipalAccess.getAccess();
    // This callback runs after the terminal raw verdict has actually latched mutation blocking.
    const verificationApplied = new Promise((resolve) => access.configure({ onAuthRequired: resolve }));
    const decision = access.handleAuthFailure({ status: 401, code: 'owner_session_expired' });
    if (!decision.verifying) throw new Error('fixture did not start owner identity verification');
    const failure = await verificationApplied;
    return { code: failure.code, ownerActive: access.isOwnerActive(), blocked: access.isMutationBlocked() };
  });
  expect(applied).toEqual({ code: 'owner_session_expired', ownerActive: true, blocked: true });
}

async function expectHealthyCatalog401(page, { routeMobileApi, mobileSessionRow, longPressWithTouch, getBaseURL }) {
  await page.setViewportSize({ width: 390, height: 844 });
  const routes = await routeMobileApi(page, {
    standupSessions: [{
      id: 'session-memda-coding', title: 'Memda Coding', agent: 'codex', provider: 'memda', modelProvider: 'deepseek', model: 'deepseek-v4-pro',
      project: '/fixture-project', branch: 'memda-coding', lane: 'running', status: 'running',
      actionLabel: 'Open', goal: 'Memda coding agent is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
    }],
  });
  let catalogRequests = 0;
  let verificationReads = 0;
  await page.route('**/api/models/coding-catalog**', (route) => {
    catalogRequests += 1;
    return json(route, { error: 'unauthorized', auth_error: 'token_revoked' }, 401);
  });
  await page.goto(`${getBaseURL()}/m/`);
  await mobileSessionRow(page, 'session-memda-coding').click();
  const identityBefore = await page.evaluate(() => window.__CTM_MOBILE_TEST__.principalSnapshot());
  await page.route('**/api/auth/me', (route) => {
    verificationReads += 1;
    return json(route, { auth: { authenticated: true, source: 'device-token', deviceId: 'device_phone',
      isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create'] } });
  });
  await longPressWithTouch(page, page.locator('#detail-send'));
  await page.locator('#send-model-option').click();
  await expect.poll(() => verificationReads).toBeGreaterThan(0);
  // The adapter records the authoritative answer immediately before applying its verdict.
  await expect.poll(() => page.evaluate(() => window.CTMAuthRecoveryTrace.createRecoveryTrace({ storage: sessionStorage })
    .read().some((entry) => entry.event === 'identity' && entry.status === 200 && entry.authenticated === true && entry.source === 'device-token'))).toBe(true);
  expect(catalogRequests).toBe(1);
  expect(new URL(page.url()).pathname).toBe('/m/');
  expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.principalSnapshot())).toEqual(identityBefore);
  expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
  expect(routes.logoutLocalRequests()).toBe(0);
}

async function queueThroughOwnerRevocation(page, routes) {
  await page.evaluate(() => {
    window.__CTM_DURABLE_OUTBOX_TEST__.abortNextOutboxWrite = true;
    // Hold the preceding write's abort acknowledgement at the real persistence boundary.
    window.__ownerEnqueueBlocker = window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.send_message', {
      session_id: 'session-waiting', text: 'Controlled persistence barrier',
    }).then(() => 'unexpected acceptance', error => error.message);
  });
  await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.heldAbortAcks.length)).toBeGreaterThan(0);
  const putsBeforeQueuedActions = await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.outboxPuts);
  await page.evaluate(() => {
    const mobile = window.__CTM_MOBILE_TEST__;
    // Both actions capture the authorized owner while the earlier write holds the chain.
    const first = mobile.enqueueRemoteAction('session.send_message', { session_id: 'session-waiting', text: 'First controlled queue action' });
    const second = mobile.enqueueRemoteAction('approval.respond', {
      session_id: 'session-waiting', approval_id: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', decision: 'allow',
    });
    window.__ownerQueuedOutcomes = Promise.allSettled([first, second]).then((results) =>
      results.map((result) => ({ status: result.status, code: result.reason?.code })));
  });
  try {
    await blockOwnerMutations(page);
    expect(routes.remoteMessages()).toBe(0);
  } finally {
    await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.releaseAbortAcks());
  }
  expect(await page.evaluate(() => window.__ownerEnqueueBlocker)).toBe('indexeddb_write_failed');
  const outcomes = await page.evaluate(() => window.__ownerQueuedOutcomes);
  expect(await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.outboxPuts)).toBe(putsBeforeQueuedActions);
  return outcomes;
}

async function refreshWhileEdgeBlocked(page, routes, ticketsAtBlock) {
  await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
  const blockedSnapshot = () => page.evaluate(() => ({
    principal: window.__CTM_MOBILE_TEST__.principalSnapshot(),
    ready: window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready,
    pathname: location.pathname,
    notice: document.querySelector('[data-edge-blocked-notice]')?.textContent,
    blockedUntil: window.__CTM_MOBILE_TEST__.wsReconnectState().blockedUntil,
    sockets: window.__fakeMobileSockets.length,
  }));
  const phoneAtBlock = await blockedSnapshot();
  const standupAtBlock = routes.standupRequests();
  // A completed healthy refresh must preserve the active edge block's connection verdict.
  await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh({ forceFull: true }));
  expect(routes.standupRequests()).toBeGreaterThan(standupAtBlock);
  await expect(page.locator('#connection-chip')).toContainText('Tunnel blocked');
  expect(await blockedSnapshot()).toEqual(phoneAtBlock);
  expect(routes.wsTicketRequests()).toBe(ticketsAtBlock);
  return async () => {
    await expect(page.locator('#connection-chip')).toContainText('Tunnel blocked');
    expect(await blockedSnapshot()).toEqual(phoneAtBlock);
  };
}

async function resumeHealthySocket(page, routes, initialSocketCount, unavailableIdentity) {
  expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId)).toBe('device_phone');
  await page.unroute('**/api/auth/me', unavailableIdentity);
  await page.evaluate(() => window.__CTM_MOBILE_TEST__.recoverMobileConnection('auth-lookup-restored'));
  await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(initialSocketCount);
  await expect(page.locator('#connection-chip')).toContainText(/Live|Verified/);
  expect(routes.logoutLocalRequests()).toBe(0);
}

module.exports = { installPausedMobileClock, routeRawIdentityFailure, blockOwnerMutations, expectHealthyCatalog401, queueThroughOwnerRevocation, refreshWhileEdgeBlocked, resumeHealthySocket };
