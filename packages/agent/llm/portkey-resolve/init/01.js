'use strict';
const S = require('../state');
const portkeyDisplay = require('../parts/01-portkey-display');
const credentialIdentity = require('../parts/02-credential-identity');
const RESOLVE_MAX_HOSTS = 3;
const RESOLVE_PER_HOST_TIMEOUT_MS = 5000;



// Closed-allow-list host resolution for one Portkey gateway row.
//
// The user gives us a key and (optionally) a URL; the server works out WHICH
// data-plane host that key actually belongs to, instead of leaving a 033
// ("wrong data plane") on the card forever. The candidate set is CLOSED and
// the reason is a credential-leak one, not a tidiness one: a /v1/models probe
// carries the full gateway API key in `x-portkey-api-key`, so sending it to a
// host the user never named hands that key to whoever owns the host (the
// axios GHSA-jr5f-v2jv-69x6 class). Therefore:
//   * candidates are only (1) this row's user-set URL, (2) an https base_url
//     the user already typed on ANOTHER portkey_gateway row of this registry,
//     (3) the public default https://api.portkey.ai/v1 — never DNS, never a
//     pattern, never a host named by an upstream response;
//   * https only (portkeyHostKey throws on anything else, which drops it);
//   * `redirect: 'manual'` — a 3xx is a verdict, never a second request;
//   * every probe target is persisted in key_scope.resolution, so the user can
//     read in Diagnostics exactly where their key was sent.
//
// Require direction: this module requires ./portkey-sync (probe, key_scope,
// stale guard, scoped sync). portkey-sync must therefore NOT require this
// module — lint/dependency-rules.json's cycle ceiling is 0 — so the sync's
// "033 seen, go resolve" hook is a registration (setResolutionStarter, armed
// at the bottom of this file) rather than an import. The same one-way rule is
// why the credential writer that persists a winning base_url is injected by
// http/model-gateways.js (setGatewayCredentialWriter) instead of imported: the
// row writer lives with the routes, and llm/ never reaches into http/.
{ const __split_t = require('../../portkey-sync'); S.listPortkeyCatalogModels = __split_t.listPortkeyCatalogModels; S.writeKeyScope = __split_t.writeKeyScope; S.readGatewayRow = __split_t.readGatewayRow; S.makeStaleRunGuard = __split_t.makeStaleRunGuard; S.portkeyPlaneError = __split_t.portkeyPlaneError; S.syncPortkeyGateways = __split_t.syncPortkeyGateways; S.setResolutionStarter = __split_t.setResolutionStarter; S.gatewayCredentialIdentity = __split_t.gatewayCredentialIdentity; S.isPortkeyGatewayCredentialRow = __split_t.isPortkeyGatewayCredentialRow; }
{ const __split_t = require('../../portkey'); S.portkeyHostKey = __split_t.portkeyHostKey; S.normalizePortkeyBaseUrl = __split_t.normalizePortkeyBaseUrl; S.defaultPortkeyBaseUrl = __split_t.defaultPortkeyBaseUrl; }




// The single credential writer (http/model-gateways.js's
// _writePortkeyGatewayCredential) injected across the llm/ -> http/ boundary;
// see this file's header for why it is not a require.
S._credentialWriter = null;

// Two concurrent resolutions for the same gateway are ONE run. The map
// holds the in-flight run for exactly as long as it lasts; every caller that
// arrives meanwhile gets that same promise back.
//
// "the same promise" was a trap for the one caller that matters — the
// PATCH that CHANGED the credential under the run. That run is already doomed
// (the stale guard stops it writing), so handing its promise to the PATCH
// meant the new credential was never resolved at all. A colliding caller now
// arms a latch, and exactly ONE follow-up run starts when the current one
// settles; the promise every caller holds resolves with that follow-up's
// result. Two latch triggers, and no others:
//   (a) the colliding call is a credential-changing write ('create' | 'patch'
//       | 'enable') AND the row's identity really differs from the one this
//       run started on — 20 identical PATCHes are still ONE pass;
//   (b) the run ends 'stale', whoever caused it: something changed under it,
//       so the row has not been resolved against its current credential.
// One follow-up, never a chain: the follow-up does not arm another.
S._runs = new Map();
S._rerun = new Map();
S.CREDENTIAL_REASONS = new Set(['create', 'patch', 'enable']);

// Arm the sync's "033 seen" hook (see the header comment). Requiring this
// module is what turns it on; there is exactly one starter.
S.setResolutionStarter(credentialIdentity.startResolution);

S.__module.exports = {
  RESOLVE_MAX_HOSTS,
  RESOLVE_PER_HOST_TIMEOUT_MS,
  candidateHostsFor: portkeyDisplay.candidateHostsFor,
  classifyProbe: portkeyDisplay.classifyProbe,
  portkeyDisplayHost: portkeyDisplay.portkeyDisplayHost,
  resolvePortkeyGatewayHost: portkeyDisplay.resolvePortkeyGatewayHost,
  startResolution: credentialIdentity.startResolution,
  resolutionInFlight: credentialIdentity.resolutionInFlight,
  drainResolutions: credentialIdentity.drainResolutions,
  setGatewayCredentialWriter: portkeyDisplay.setGatewayCredentialWriter,
};