'use strict';
const S = require('../state');
const portkeyDisplay = require('./01-portkey-display');



function _credentialIdentityOf(brainApi, gatewayId) {
  const row = S.readGatewayRow(brainApi, gatewayId);
  if (row === undefined || row === null) return null;
  return S.gatewayCredentialIdentity(row);
}

function _identityChanged(baseline, current) {
  if (!baseline || !current) return false; // undetectable: never re-run blindly
  return current.hostKey !== baseline.hostKey
    || current.fingerprint !== baseline.fingerprint
    || current.enabled !== baseline.enabled;
}

async function _runResolution(args) {
  const { brainApi, gatewayId, reason = 'check', now = () => new Date(), onSettled = null } = args;
  const startedAt = new Date(now()).toISOString();
  const finish = (result) => {
    if (typeof onSettled === 'function') onSettled(result);
    return result;
  };

  const settleEarly = (status) => {
    const result = { status, chosen_host: null, changed_base_url: false, synced: false, attempts: [] };
    console.log(`[portkey-resolve] ${reason} gateway=${gatewayId} status=${status} host=- attempts=0`);
    return finish(result);
  };

  const row = S.readGatewayRow(brainApi, gatewayId);
  // Nothing is written for a row that is gone or turned off — a disabled
  // gateway must never be left showing "Checking the gateway…".
  if (!row || !S.isPortkeyGatewayCredentialRow(row)) return settleEarly('stale');
  if (row.enabled === 0 || row.enabled === false) return settleEarly('skipped_disabled');

  S.writeKeyScope(brainApi, gatewayId, {
    resolution: { status: 'running', reason, started_at: startedAt },
  }, startedAt, { restampCheckedAt: false });

  let result;
  try {
    // `reason` is defaulted HERE, so the run below must be told the defaulted
    // value — otherwise a caller that omitted it logs and records `undefined`.
    // `onSettled` is withheld and fired by `finish` below, after the record is
    // persisted.
    result = await portkeyDisplay.resolvePortkeyGatewayHost({ ...args, reason, onSettled: null });
  } catch (err) {
    // A throw inside the job is an outcome, not a route failure: record it as
    // the last attempt and carry on. It never reaches the caller as a
    // rejection (the routes do not await this at all).
    const message = err && err.message ? err.message : String(err);
    console.warn(`[portkey-resolve] ${reason} gateway=${gatewayId} threw: ${message}`);
    result = {
      status: 'unreachable',
      chosen_host: null,
      changed_base_url: false,
      synced: false,
      attempts: [{ host: '', verdict: 'unreachable', status: null, code: '', ms: 0, at: new Date(now()).toISOString(), message }],
    };
  }

  // R4a: EVERY run that wrote a `running` marker must close it — a 'stale'
  // run that wrote nothing used to strand the card in `resolving` forever
  // (and a process restart mid-run did the same). The stale record carries
  // the attempts it did make and nothing else: no base_url, no kv flag, no
  // key_scope FACT — hence restampCheckedAt:false, because a run that gave
  // up learned nothing about the credential.
  const finishedAt = new Date(now()).toISOString();
  const isStale = result.status === 'stale';
  if (result.status !== 'skipped_disabled') {
    S.writeKeyScope(brainApi, gatewayId, {
      resolution: {
        status: result.status,
        reason,
        started_at: startedAt,
        finished_at: finishedAt,
        chosen_host: result.chosen_host,
        attempts: result.attempts,
      },
    }, finishedAt, { restampCheckedAt: !isStale });
  }
  return finish(result);
}

function startResolution(args = {}) {
  const { brainApi, gatewayId, reason = 'check' } = args;
  if (!brainApi || !gatewayId) {
    return Promise.resolve({ status: 'stale', chosen_host: null, changed_base_url: false, synced: false, attempts: [] });
  }

  const current = S._runs.get(gatewayId);
  if (current) {
    if (S.CREDENTIAL_REASONS.has(reason)
      && _identityChanged(current.baseline, _credentialIdentityOf(brainApi, gatewayId))) {
      S._rerun.set(gatewayId, { ...args, reason });
    }
    return current.promise;
  }

  const baseline = _credentialIdentityOf(brainApi, gatewayId);
  const promise = (async () => {
    const result = await _runResolution(args);
    // Read the latch before the run leaves the map, so a caller that arrives
    // during this tick still coalesces onto this promise.
    const latched = S._rerun.get(gatewayId) || null;
    const followUp = latched || (result.status === 'stale' ? { ...args, reason } : null);
    S._rerun.delete(gatewayId);
    if (!followUp) return result;
    const second = await _runResolution(followUp);
    // Exactly one follow-up: anything armed during it is dropped on purpose
    // (the next write kicks its own run), so this can never become a chain.
    S._rerun.delete(gatewayId);
    return second;
  })().finally(() => { S._runs.delete(gatewayId); });

  S._runs.set(gatewayId, { promise, baseline });
  return promise;
}

// The in-flight run for this gateway, or null. Exported so a caller (and a
// test) can await settlement without inventing a second scheduling concept.
function resolutionInFlight(gatewayId) {
  const current = S._runs.get(gatewayId);
  return current ? current.promise : null;
}

// Await every resolution currently running. A settled run starts no new one
// by itself (there is no timer in this feature), so one pass over the map is
// enough — the loop only repeats for runs that were kicked while awaiting.
async function drainResolutions() {
  for (let pass = 0; pass < 10 && S._runs.size; pass += 1) {
    await Promise.allSettled(Array.from(S._runs.values()).map((run) => run.promise));
  }
}
exports._credentialIdentityOf = _credentialIdentityOf;
exports._identityChanged = _identityChanged;
exports._runResolution = _runResolution;
exports.startResolution = startResolution;
exports.resolutionInFlight = resolutionInFlight;
exports.drainResolutions = drainResolutions;
