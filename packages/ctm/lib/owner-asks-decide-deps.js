'use strict';

// The owner-ask DECIDER dependencies that
// must live OUTSIDE `lib/api/owner-asks.js`: that file sits at its 1500-line cap, so a new dependency
// is added here and spread onto an existing wiring line rather than growing the file. The helpers are
// the same lazy, guarded closures the inline form used (every reader is read per call, off the `S` it
// is handed), so the behaviour is identical to the inline form.

/**
 * The `resolveHuman` dep: a classifier-escalated `pending_review` approval is answered by the phone's
 * OWN resolver (`lib/human-approval-resolver.js` `resolveHumanApproval`, the `S._humanApprovalResolver`
 * the boot wires), which resolves it by `decisionRowId` — the id the runtime executor's shadow-episode
 * gate deliberately refuses (`approval_id_not_actionable`). Read lazily and guarded: a boot with no
 * resolver answers a `pending_review` as `unverified` rather than throwing, so the decider's own
 * fallback mapping still runs and no exception escapes.
 *
 * @param {object} S the server state object (`S._humanApprovalResolver` is read per call)
 * @returns {{resolveHuman: (args: object) => Promise<object>}}
 */
// The
// HUB-side write seam behind `decision:'decline'` for a REMOTE machine's permission ask. A decline on
// one machine is recorded ONCE in the pool-config register (`permissions.declined`, keyed by
// machine id) that lib/pool-config.js sweeps to every member — so the decline holds on the target after
// any restart and NO per-decision call is dialled to it (it may be offline). This module already
// exists because lib/api/owner-asks.js is at its line cap; the seam is the same lazy, guarded shape.
const { DECLINED_SETTING_KEY, withDeclinedRow } = require('@memda/shared/macos-permissions-ledger');

/** The CURRENT evidence kinds of `machine`'s permission ask for `rowId`, off the hub's own merged view. */
function _needKindsFromHub(S, machine, rowId) {
  try {
    const merged = S && S.ownerAskHub && typeof S.ownerAskHub.merged === 'function' ? S.ownerAskHub.merged() : null;
    const asks = merged && Array.isArray(merged.asks) ? merged.asks : [];
    const ask = asks.find((a) => a && a.kind === 'permission' && String(a.machine) === machine
      && a.ref && String(a.ref.rowId) === rowId);
    return ask && Array.isArray(ask.ref.needKinds) ? ask.ref.needKinds : [];
  } catch (error) {
    // REPORT: a broken merged() read records the decline with NO evidence kinds (the target re-asks once
    // it names a need) rather than failing the owner's click.
    try { console.warn(`[owner-asks] decline need-kinds lookup failed: ${(error && error.message) || error}`); } catch { /* expected: a broken console must not fail the write */ }
    return [];
  }
}

/** The read-modify-write of the register. Async: `setSetting` is an owner mutation (returns a Promise). */
async function _recordSyncedDecline(S, { machine, row, reason = '', needKinds = null } = {}) {
  const db = S && S.dbModule;
  if (!db || typeof db.getSetting !== 'function' || typeof db.setSetting !== 'function') {
    return { ok: false, error: 'owner_asks_unavailable' };
  }
  const id = String(machine == null ? '' : machine).trim();
  const rowId = String(row == null ? '' : row).trim();
  if (!id || !rowId) return { ok: false, error: 'invalid_decision' };
  const kinds = Array.isArray(needKinds) ? needKinds : _needKindsFromHub(S, id, rowId);
  let register = null;
  try { register = db.getSetting(DECLINED_SETTING_KEY, null); }
  catch (error) {
    // REPORT: an unreadable register reads as empty, so the write below still records this decline.
    try { console.warn(`[owner-asks] decline register read failed: ${(error && error.message) || error}`); } catch { /* expected: a broken console must not fail the write */ }
    register = null;
  }
  try { await db.setSetting(DECLINED_SETTING_KEY, withDeclinedRow(register, id, rowId, { reason, needKinds: kinds })); }
  catch { return { ok: false, error: 'decline_failed' }; /* expected: a failed write is a typed refusal, never a silent success */ }
  return { ok: true };
}

function ownerAskDeciderExtraDeps(S) {
  return {
    resolveHuman: (args) => (S && S._humanApprovalResolver
      ? S._humanApprovalResolver.resolveHumanApproval(args)
      : Promise.resolve({ ok: false, state: 'unverified', error: 'approval_unverified' })),
    // The `permission` decide branch's two seams. `permissionsService` is a lazy getter
    // (the service is published by server/parts/50-api-capabilities.js, which may settle after this
    // file is required). `markDirty` republishes the owning machine's own owner-ask set after a `check`
    // re-probe; `require('./owner-asks')` is the module holder the boot publishes (`setActiveOutbox`).
    permissionsService: () => (S ? S.permissionsService : null),
    markDirty: () => {
      const outbox = require('./owner-asks').activeOutbox();
      if (outbox && typeof outbox.markDirty === 'function') outbox.markDirty();
    },
    // The hub-side writer for a REMOTE machine's decline (lib/owner-asks-decide.js's
    // remote-decline branch reads it). `undefined` needKinds = look them up on the hub's merged view.
    recordSyncedDecline: (args) => _recordSyncedDecline(S, args),
  };
}

module.exports = { ownerAskDeciderExtraDeps };
