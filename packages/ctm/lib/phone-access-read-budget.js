'use strict';

// The PLAN READ
// BUDGET — the parent deadline the hub's `GET /api/phone-access/plan` puts on every PULLED member,
// moved out of lib/phone-access.js (which is at its 1500-line cap) into a module of its own.
//
// Why a module and not a helper. Three things have to survive ACROSS plans, not just within one
// (lib/phone-access.js is reconstructed every call), so they need a home with a lifetime of its own:
//
//   single-flight  a read in flight for an instanceId is JOINED by the next plan rather than
//                      dialled again, so two plans 100 ms apart cost exactly one `peerCall`. This
//                      replaces the per-plan `_peerReads` WeakMap memo (which re-dialled every poll).
//   Budget         `read()` resolves within `PLAN_READ_BUDGET_MS`. The read is NOT cancelled —
//                      it keeps running to its own 8 s peer deadline, because its answer becomes the
//                      next plan's last-good rows (RFC 5861 stale-while-revalidate).
//   Last good      the newest successful answer per instanceId, filtered to rows whose `expiresAt`
//                      is still in the future, tagged with the `asOf` clock it was read at.
//
// The clock is injected (`now`) so a test can pin `asOf` and expiry; production passes
// lib/phone-access.js `_now`. The race reuses lib/concurrency-pool.js `withTimeout` — no new timer
// site, so nothing to register in release/ownership-registry.json.

const { withTimeout } = require('./concurrency-pool');

/** How long `buildPlan` waits for one pulled member before it answers from what it has. */
const PLAN_READ_BUDGET_MS = 1500;

/**
 * The last-good rows still worth showing — a row whose `expiresAt` is a positive finite
 * number in the past is dropped; a row with no expiry is kept (the plan's own rule, mirrored).
 * Pure: no clock of its own, so the caller passes the one it read.
 */
function _liveRows(rows, now) {
  const list = Array.isArray(rows) ? rows : [];
  return list.filter((row) => {
    const expiresAt = Number(row && row.expiresAt);
    return !(Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now);
  });
}

/**
 * The `createMemberReadBudget`. One instance owns the single-flight map and the last-good store;
 * lib/phone-access.js holds one for the process.
 *
 * @param {{now?: Function, budgetMs?: number}} [options] `now` is the injected clock (ms); `budgetMs`
 *        defaults to `PLAN_READ_BUDGET_MS`.
 * @returns {{
 *   read: (instanceId:string, startRead:Function) => Promise<
 *     {settled:true, result:{ok:true, facts:object, pending:object[]}|{ok:false, code:string}}
 *     | {settled:false, lastGood:{facts:object, pending:object[], asOf:number}|null}>,
 *   lastGood: (instanceId:string) => {facts:object, pending:object[], asOf:number}|null,
 *   noteGood: (instanceId:string, {facts:object, pending:object[]}) => true|null,
 *   reset: () => void,
 * }}
 */
function createMemberReadBudget({ now = Date.now, budgetMs = PLAN_READ_BUDGET_MS } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const parsed = Number(budgetMs);
  const budget = Number.isFinite(parsed) && parsed > 0 ? parsed : PLAN_READ_BUDGET_MS;
  const inFlight = new Map();   // instanceId -> the shared read promise (settles to the read's result)
  const lastGoodBy = new Map(); // instanceId -> {facts, pending, asOf}

  function lastGood(instanceId) {
    const entry = lastGoodBy.get(String(instanceId || ''));
    if (!entry) return null;
    return { facts: entry.facts, pending: _liveRows(entry.pending, clock()), asOf: entry.asOf };
  }

  /**
   * A PUSHED answer is an answer too.
   * lib/phone-access.js stores a fresh push here as soon as it uses one, so that when the push later
   * ages out (`PAIRING_PUSH_FRESH_MS`) the plan still has its rows to show (stale-while-revalidate, the
   * same store a pulled read feeds). Never starts a read and never touches the single-flight map.
   */
  function noteGood(instanceId, input) {
    const { facts, pending } = input && typeof input === 'object' ? input : {};
    const id = String(instanceId || '');
    if (!id || !facts || typeof facts !== 'object') return null;
    lastGoodBy.set(id, { facts, pending: Array.isArray(pending) ? pending : [], asOf: clock() });
    return true;
  }

  /** Start (and remember) the one read for `id`. Never rejects — a thrown read is a named refusal. */
  function start(id, startRead) {
    let running = null;
    running = Promise.resolve()
      .then(() => startRead())
      .then((result) => {
        // A successful read IS the new last-good (facts + rows + the clock it was read at).
        if (result && result.ok) lastGoodBy.set(id, { facts: result.facts, pending: result.pending, asOf: clock() });
        return result;
      })
      // REPORT: lib/phone-access-peer.js documents that `readPending` never throws, so a rejection is
      // an injected fake or a broken dep — still a transport refusal the plan must survive.
      .catch(() => ({ ok: false, code: 'peer_unreachable' }))
      .finally(() => { if (inFlight.get(id) === running) inFlight.delete(id); });
    inFlight.set(id, running);
    return running;
  }

  async function read(instanceId, startRead) {
    const id = String(instanceId || '');
    const running = inFlight.get(id) || start(id, startRead);
    // Race the shared read against the budget. `withTimeout` clears its own timer and never
    // cancels `running`; a timeout resolves to the sentinel, which we turn into the last-good answer.
    const settled = await withTimeout(running.then((result) => ({ settled: true, result })), budget, null);
    if (settled) return settled;
    return { settled: false, lastGood: lastGood(id) };
  }

  /** Tests only: forget every in-flight read and every stored last-good. */
  function reset() {
    inFlight.clear();
    lastGoodBy.clear();
  }

  return { read, lastGood, noteGood, reset };
}

// ---------------------------------------------------------------------------------------------
// The plan's row assembly — MOVED here, verbatim, from lib/phone-access.js (the file's
// 1500-line cap). These three are pure functions on values the plan already holds (a machine read's
// raw rows, the per-machine row groups, a `GET /api/reach/grants` body); none touches the budget.
// They live beside it only because the budget is what let lib/phone-access.js shed them at all —
// this move is the change that touched `_readAllMachines`/`buildPlan`, so it is the change that pays for
// the split. Behaviour is byte-for-byte what the capped file did.
// ---------------------------------------------------------------------------------------------

/**
 * The pending list for ONE machine: unexpired, undecided, stripped to its public fields, and
 * stamped with the machine the queue was read from (`instanceId`, `machineName`) plus the box's own
 * `origin`/`device_hint` — the two fields needed to name the target, and which the plan used to
 * drop. `isAnchor` is computed against the resolved anchor.
 *
 * The two channels carry DIFFERENT shapes: the local `GET /api/auth/pairing-requests` body is
 * RAW store rows (projected ONCE, here); the `phone_access.pending` op's `pending` array already IS
 * this function's output, so the peer branch MERGES it (lib/phone-access-peer.js `mergePendingRows`).
 *
 * @param {Array<object>} requests rows as `pairingRequestFromRow` shapes them
 * @param {object} machine one `_machines()` row
 * @param {string} anchorId the resolved anchor's instanceId ('' when there is none)
 * @param {string} [machineName] the holder's own name, when it answered with one
 * @param {number} [nowMs] the clock to test expiry against — the op lane passes its own injected one
 */
function pendingFromRequests(requests, machine, anchorId, machineName, nowMs) {
  if (!Array.isArray(requests)) return [];
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const name = String(machineName || machine.name || '');
  const out = [];
  for (const request of requests) {
    if (!request || typeof request !== 'object') continue;
    const requestId = String(request.id || '');
    if (!requestId) continue;
    if (request.approved_at != null || request.rejected_at != null) continue;
    const expiresAt = Number(request.expires_at) || 0;
    if (expiresAt && expiresAt <= now) continue;
    out.push({
      requestId,
      code: String(request.code || ''),
      label: String(request.label || ''),
      createdAt: Number(request.created_at) || 0,
      expiresAt,
      instanceId: machine.instanceId,
      machineName: name,
      origin: String(request.origin || ''),
      deviceHint: String(request.device_hint || ''),
      isAnchor: machine.instanceId === anchorId,
    });
  }
  return out;
}

/** One list from every machine's queue: oldest first, de-duplicated by (instanceId, requestId). */
function mergePendingRequests(groups) {
  const seen = new Set();
  const merged = [];
  for (const group of groups) {
    for (const entry of group) {
      const key = `${entry.instanceId}\u0000${entry.requestId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  }
  merged.sort((left, right) => left.createdAt - right.createdAt);
  return merged;
}

/** The live grant a member holds to the anchor, plus its dialer state, or null. */
function grantToAnchor(response, anchorInstanceId, now) {
  if (!response || response.status !== 200 || !response.json) return null;
  const grants = Array.isArray(response.json.grants) ? response.json.grants : [];
  const candidates = grants.filter((grant) => {
    if (!grant || String(grant.peerInstanceId || '') !== anchorInstanceId) return false;
    if (grant.revokedAt != null) return false;
    const expiresAt = Number(grant.expiresAt) || 0;
    return !expiresAt || expiresAt > now;
  });
  if (!candidates.length) return null;
  const newest = candidates.reduce((best, grant) => (
    Number(grant.createdAt || 0) >= Number(best.createdAt || 0) ? grant : best
  ), candidates[0]);
  const dialer = Array.isArray(response.json.dialer) ? response.json.dialer : [];
  const row = dialer.find((entry) => entry && String(entry.grantId || '') === String(newest.grantId || '')) || null;
  const scopes = Array.isArray(newest.scopes) ? newest.scopes.map((scope) => String(scope)) : [];
  return {
    grantId: String(newest.grantId || ''),
    scope: scopes.includes('drive') ? 'drive' : 'read',
    state: String((row && row.state) || 'connecting'),
  };
}

module.exports = {
  PLAN_READ_BUDGET_MS,
  createMemberReadBudget,
  pendingFromRequests,
  mergePendingRequests,
  grantToAnchor,
};
