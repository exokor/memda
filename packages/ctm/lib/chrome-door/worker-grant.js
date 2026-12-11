'use strict';

// The delegate-side half of the chrome door. Given a worker about to be launched with
// `browser: true`, this module
//
//   1. mints the worker's capability token file (`tokens.ensure(workerSessionId)`) — the SHIM
//      reads it, and only the PATH ever reaches argv;
//   2. derives the worker's browser grant from its LEAD's live grant, either on the Chrome host
//      directly (`access.grantDerived`) or, on a box, through the `chrome.grant.derive` bridge op
//      (lib/hub-bridge-ops.js) with the LEAD as the op's caller session;
//   3. builds the `ctm-chrome` mount spec (lib/chrome-door/mount.js).
//
// A grant refusal NEVER blocks the launch: the worker still gets the mount and its first
// door call answers `chrome_grant_required` naming the lead; the caller records
// `browser: { granted:false, code }` on the delegate response. Only a token-store fault or a bridge
// throw is surfaced (and it too is caught by the caller and turned into `granted:false`).
//
// Everything is injectable so the integration test drives both lanes with stubs, never a real Chrome.

const codexMount = require('./mount');

/** This machine's own instance id — the SAME helper the bridge lane names "self" with. */
function _selfInstanceId() {
  try {
    return String(require('../hub-bridge').selfIdentity().instanceId || '');
  } catch {
    return ''; // REPORT via an empty id: the derivation still runs, keyed on this process's own store
  }
}

/**
 * Mint the worker's token FILE only. Kept separate from the grant so a derivation refusal still
 * leaves a token the mount can name.
 * @returns {Promise<{path:string}>}
 */
async function ensureWorkerToken(workerSessionId, deps = {}) {
  const store = deps.tokenStore || require('./tokens').chromeTokenStore(deps);
  return store.ensure(String(workerSessionId || ''));
}

/** Revoke a worker's token file at end of life. Never throws; returns whether a file went. */
async function revokeWorkerToken(workerSessionId, deps = {}) {
  try {
    const store = deps.tokenStore || require('./tokens').chromeTokenStore(deps);
    return await store.revoke(String(workerSessionId || ''));
  } catch (error) {
    // REPORT: a token file that could not be removed is a leak, but never a reason to fail the exit path.
    console.warn(`[chrome-door] token revoke failed for ${workerSessionId}: ${error && error.message ? error.message : error}`);
    return false;
  }
}

/** Host lane: this machine owns the Chrome, so derive straight through the access store. */
async function _deriveOnHost({ machineId, leadSessionId, workerSessionId, origins, mode, developer, ttlSec, deps }) {
  const access = deps.access || require('../hub-bridge-access');
  return access.grantDerived({ machineId, leadSessionId, workerSessionId, origins, mode, developer, ttlSec });
}

/** Box lane: frame `chrome.grant.derive` to the hub, caller = the LEAD session. */
async function _deriveOverBridge({ machineId, leadSessionId, workerSessionId, origins, mode, developer, ttlSec, deps }) {
  const call = deps.callBridge || ((options) => require('../hub-bridge-box').call(options));
  let reply = null;
  try {
    reply = await call({
      callerSessionId: String(leadSessionId || ''),
      op: 'chrome.grant.derive',
      args: {
        machineId,
        workerSessionId,
        origins,
        mode,
        developer,
        ttlSec,
      },
    });
  } catch (error) {
    // REPORT: the lane's contract is "never rejects"; a throw means the host is unreachable now, so
    // the derivation is refused (the worker still launches and answers chrome_grant_required later).
    return { ok: false, code: 'chrome_grant_required', message: `chrome.grant.derive lane failed: ${(error && error.message) || error}` };
  }
  if (!reply || reply.ok !== true) {
    const error = (reply && reply.error) || {};
    // The hub's own refusal for a caller with no browser tier is `hub_grant_required`; it is the
    // SAME fact the door spells `chrome_grant_required`, so normalize it to the door's vocabulary.
    const rawCode = String(error.code || '');
    const code = rawCode === 'hub_grant_required' ? 'chrome_grant_required' : (rawCode || 'chrome_grant_required');
    return { ok: false, code, message: String(error.message || 'chrome grant derivation failed') };
  }
  const result = reply.result || {};
  if (result.granted === true) return { ok: true, grant: result.grant };
  return { ok: false, code: String(result.code || 'chrome_grant_required'), message: String(result.message || '') };
}

/**
 * Build everything a `browser: true` worker needs. Never throws for a grant refusal; a token-store
 * fault DOES throw (the caller turns it into a setup failure), because a mount naming a token path the
 * shim cannot read would be worse than a refused launch.
 *
 * @param {{ workerSessionId: string, leadSessionId: string, origins?: string[], mode?: string,
 *           developer?: boolean, ttlSec?: number, repoRoot?: string, port?: number, nodePath?: string,
 *           machineId?: string, deps?: object }} input
 * @returns {Promise<{ mount: object, browser: { granted: boolean, code?: string, message?: string } }>}
 */
async function resolveWorkerChrome(input = {}) {
  const deps = input.deps || {};
  const workerSessionId = String(input.workerSessionId || '');
  const leadSessionId = String(input.leadSessionId || '');
  const { path: tokenPath } = await ensureWorkerToken(workerSessionId, deps);
  const mount = codexMount.buildChromeMount({
    repoRoot: input.repoRoot,
    tokenPath,
    port: input.port,
    nodePath: input.nodePath,
  });
  const isHost = typeof deps.isHost === 'function'
    ? deps.isHost() !== false
    : require('../hub-bridge-ops').isChromeHost() !== false;
  const machineId = input.machineId !== undefined ? String(input.machineId || '') : _selfInstanceId();
  let result;
  try {
    result = isHost
      ? await _deriveOnHost({ machineId, leadSessionId, workerSessionId, origins: input.origins, mode: input.mode, developer: input.developer, ttlSec: input.ttlSec, deps })
      : await _deriveOverBridge({ machineId, leadSessionId, workerSessionId, origins: input.origins, mode: input.mode, developer: input.developer, ttlSec: input.ttlSec, deps });
  } catch (error) {
    // REPORT: a malformed derivation request (grant_invalid) is refused, never a launch failure.
    result = { ok: false, code: (error && error.code) || 'chrome_grant_required', message: (error && error.message) || String(error) };
  }
  if (result && result.ok === true) {
    return { mount, browser: { granted: true } };
  }
  return { mount, browser: { granted: false, code: String((result && result.code) || 'chrome_grant_required'), message: String((result && result.message) || '') } };
}

module.exports = {
  resolveWorkerChrome,
  ensureWorkerToken,
  revokeWorkerToken,
};
