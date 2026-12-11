'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');



// CTM Go-Live Wizard plan.
//
// This module is a server-side, resumable state machine over a FIXED step
// graph. It contains NO tunnel/auth/Tailscale logic of its own — every step's
// verify()/run() composes collaborator functions supplied through dependency
// injection (`deps`), so this file never requires server.js or db.js and never
// touches a live subsystem except through what the caller wires in.
//
// Verify-on-read: every getPlan() call recomputes each step's status from
// live probes. The persisted state file (`<dataDir>/golive-state.json`) stores
// ONLY user confirmations (router_check), skip reasons, remembered values (the
// first-seen pinned instance id), and a bounded per-step evidence history —
// never a trusted "done" flag. Backup freshness is recomputed
// straight from the backups directory on disk for the same reason.



{ const __split_t = require('../../../atomic-write'); S.atomicWriteFileSync = __split_t.atomicWriteFileSync; }

S.STEP_IDS = Object.freeze([
  'preflight',
  'router_check',
  'identity_lock',
  'private_path',
  'tunnel_signin',
  'tunnel_create',
  'origin_lock',
  'pair_passkey',
  'acceptance',
]);

S.STEP_TITLES = Object.freeze({
  preflight: 'Preflight & snapshot',
  router_check: 'Router check',
  identity_lock: 'Instance identity lock',
  private_path: 'Private admin path (Tailscale)',
  tunnel_signin: 'Tunnel sign-in',
  tunnel_create: 'Create tunnel & supervise',
  origin_lock: 'Lock the origin',
  pair_passkey: 'Pair your device & passkey',
  acceptance: 'Acceptance run',
});

// The method-specific title for the tunnel_signin step. The self-hosted relay
// (`memda`) has no device-code ceremony — the operator pastes the enrollment code the relay
// issued — so the step says so. Every other method keeps the shared title.


S.STATUSES = new Set(['pending', 'running', 'user_action', 'verified', 'failed', 'skipped']);


S.GOLIVE_SNAPSHOT_FRESH_MS = 24 * 60 * 60 * 1000;


// ---------------------------------------------------------------------------
// Step registry
// ---------------------------------------------------------------------------

S.STEP_HANDLERS = Object.freeze({
  preflight: { verify: functions1.verifyPreflight, run: functions1.runPreflight },
  router_check: { verify: functions1.verifyRouterCheck, run: functions1.runRouterCheck },
  identity_lock: { verify: functions1.verifyIdentityLock, run: functions1.runIdentityLock },
  private_path: { verify: functions1.verifyPrivatePath, run: functions1.runPrivatePath },
  tunnel_signin: { verify: functions1.verifyTunnelSignin, run: functions1.runTunnelSignin },
  tunnel_create: { verify: functions1.verifyTunnelCreate, run: functions1.runTunnelCreate },
  origin_lock: { verify: functions1.verifyOriginLock, run: functions1.runOriginLock },
  pair_passkey: { verify: functions1.verifyPairPasskey, run: functions1.runPairPasskey },
  acceptance: { verify: functions1.verifyAcceptance, run: functions1.runAcceptance },
});

S.__module.exports = {
  STEP_IDS: S.STEP_IDS,
  STEP_TITLES: S.STEP_TITLES,
  createGolivePlan: functions1.createGolivePlan,
  redactGolivePlanSteps: functions1.redactGolivePlanSteps,
  golivenBackupsDir: functions1.golivenBackupsDir,
  listGoliveSnapshots: functions1.listGoliveSnapshots,
  snapshotTimestampMs: functions1.snapshotTimestampMs,
  isoToSnapshotName: functions1.isoToSnapshotName,
};