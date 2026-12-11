'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');



// Go-Live acceptance runner.
//
// This module composes NO tunnel/auth/Tailscale logic of its own — it re-runs the
// same acceptance semantics the outside-LAN runbook's checklist covers, but
// as an in-product, callable-by-anyone (wizard, agent, cron) function. Every probe
// is injected through `ctx` so this file never requires server.js/db.js and never
// touches real network/DB state unless the caller wires that in.
//
// Contract: `runGoliveAcceptance(ctx)` NEVER throws. Each check runs independently,
// wrapped in its own try/catch plus a bounded per-check timeout; a crash or a
// hang in one check fails only that check and the run continues. `complete`
// means every required check passed. `ok` additionally requires no optional or
// required check to fail.




{ const __split_t = require('../../golive-evidence'); S.requiredCheckIdsFor = __split_t.requiredCheckIdsFor; S.wanAcceptanceOutcome = __split_t.wanAcceptanceOutcome; S.acceptanceStepResult = __split_t.acceptanceStepResult; }



S.CHECK_IDS = Object.freeze([
  'public_unauth_api_rejected',
  'public_static_bootstrap_ok',
  'public_ws_ticket_required',
  'instance_identity_match',
  'scoped_token_limits',
  'revocation_closes_access',
  'private_path_alive',
  'wan_exposure_scan',
]);

S.CHECKS = Object.freeze([
  { id: 'public_unauth_api_rejected', title: 'Public API rejects unauthenticated requests', run: (ctx, timeoutMs) => functions1.checkPublicUnauthApiRejected(ctx, timeoutMs) },
  { id: 'public_static_bootstrap_ok', title: 'Public static/bootstrap surface loads', run: (ctx, timeoutMs) => functions1.checkPublicStaticBootstrapOk(ctx, timeoutMs) },
  { id: 'public_ws_ticket_required', title: 'WebSocket upgrade without a ticket is rejected', run: (ctx, timeoutMs) => functions1.checkPublicWsTicketRequired(ctx, timeoutMs) },
  { id: 'instance_identity_match', title: 'Local instance identity matches the pinned instance id', run: (ctx) => functions1.checkInstanceIdentityMatch(ctx) },
  { id: 'scoped_token_limits', title: 'Scoped device token can read but not administer', run: (ctx, timeoutMs) => functions1.checkScopedTokenLimits(ctx, timeoutMs) },
  { id: 'revocation_closes_access', title: 'Revoking a device promptly closes its access', run: (ctx, timeoutMs) => functions1.checkRevocationClosesAccess(ctx, timeoutMs) },
  { id: 'private_path_alive', title: 'Private admin path answers /livez', run: (ctx, timeoutMs) => functions1.checkPrivatePathAlive(ctx, timeoutMs) },
  { id: 'wan_exposure_scan', title: 'External WAN exposure scan', run: (ctx, timeoutMs) => functions1.checkWanExposureScan(ctx, timeoutMs) },
]);

S.__module.exports = {
  runGoliveAcceptance: functions1.runGoliveAcceptance,
  CHECK_IDS: S.CHECK_IDS,
  redactSecrets: functions1.redactSecrets,
  acceptanceStepResult: S.acceptanceStepResult,
};