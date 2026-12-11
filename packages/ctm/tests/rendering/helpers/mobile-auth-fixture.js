'use strict';

/*
 * mobile-auth-fixture.js — the phone PWA specs' shared raw-identity terminal fixtures.
 *
 * One raw identity read is the thing that routes: `auth-recovery-policy.js` classifies a 401
 * from an action, a catalog load or a 4001/4004 socket close as `verify`, and the app then performs exactly
 * one `GET /api/auth/me`, whose verdict decides between reconnect, owner sign-in and device re-pairing. A spec
 * that wants the recovery branch must therefore answer that read itself: this harness origin is loopback, and
 * the real server answers loopback as an authenticated principal — it would silently keep the credential and
 * never route, which is what made these fixtures stale.
 *
 * Every helper takes the spec's OWN `page` and `json` route helper (and `expect`, when it waits) instead of
 * importing them, so a spec keeps its conventions and this module holds no browser state.
 */

const IDENTITY_PATH = '**/api/auth/me';
// The owner-terminal action URL is spec-only (there is no server route): it exists so a spec can drive the
// APP's own api() failure handling — `handleMobileAuthError` in app.js — instead of poking internal state.
const OWNER_TERMINAL_PATH = '**/api/auth/mobile-owner-terminal';

const IDENTITIES = {
  // No accepted credential was presented (the policy's canonical missing_token row).
  missingToken: { error: 'unauthorized', auth_error: 'missing_token' },
  // A definitive refusal of THIS device token — the one class that normally re-pairs.
  tokenRevoked: { error: 'unauthorized', auth_error: 'token_revoked' },
  // The owner session is terminal: the credential is gone, so owner sign-in is the only exit.
  ownerSessionExpired: { error: 'unauthorized', auth_error: 'owner_session_expired' },
};

// One raw identity read answered terminal. `gate` is consulted per request, so a spec can keep its boot read
// live and answer terminal only for the read that follows the failure under test.
function armTerminalIdentity(page, json, body, gate) {
  return page.route(IDENTITY_PATH, (route) => (!gate || gate() ? json(route, body, 401) : route.fallback()));
}

// The owner-terminal action: the 401 owner_session_expired the server sends for a dead owner session.
function armOwnerTerminalAction(page, json) {
  return page.route(OWNER_TERMINAL_PATH, (route) => json(route, { error: 'owner_session_expired' }, 401));
}

// Keep the phone on its page: `onAuthRequired` is the only navigation trigger for a terminal owner verdict.
async function suppressOwnerNavigation(page) {
  await page.evaluate(() => window.CTMMobilePrincipalAccess.getAccess().configure({ onAuthRequired() {} }));
}

// Drive the app's own api() failure path once; the caught 401 is the fixture.
async function driveOwnerTerminalAction(page) {
  await page.evaluate(async () => {
    try { await window.__CTM_MOBILE_TEST__.api('/api/auth/mobile-owner-terminal', { method: 'POST', body: {} }); } catch { /* the 401 is the fixture */ }
  });
}

// The block comes from the raw terminal verdict and never fences the credential itself.
async function awaitOwnerMutationBlocked(page, expect) {
  await expect.poll(() => page.evaluate(() => window.CTMMobilePrincipalAccess.getAccess().isMutationBlocked())).toBe(true);
  expect(await page.evaluate(() => window.CTMMobilePrincipalAccess.getAccess().isOwnerActive())).toBe(true);
}

// The whole blocked-owner setup: a 403 action denial only denies the action, so the block has to be produced
// by the raw terminal read the app performs after a real api() failure — through the app's own code path.
async function blockOwnerMutations(page, json, expect) {
  await suppressOwnerNavigation(page);
  await armOwnerTerminalAction(page, json);
  await armTerminalIdentity(page, json, IDENTITIES.ownerSessionExpired);
  await driveOwnerTerminalAction(page);
  await awaitOwnerMutationBlocked(page, expect);
}

module.exports = {
  IDENTITIES,
  armTerminalIdentity,
  blockOwnerMutations,
};
