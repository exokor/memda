'use strict';

// Restart/resume: the single boot dial of a surviving host, plus the failure vocabulary
// shared by the boot reconcile and the per-task adopt. session-host-manager.js and server.js
// are frozen-size files, so the logic lives here.

const { endpointFromRecord } = require('@memda/shared/platform/local-endpoint.js');

// Reasons that prove the host can never be adopted by this CTM; every other failure
// (timeout, dial error, bad reply) is transient and must not kill the host.
const INCOMPATIBLE_DIAL_REASONS = Object.freeze(['floor-version-mismatch', 'host-closure-missing']);

function classifyDialFailure(err) {
  if (err && err.code === 'HOST_INCOMPATIBLE' && err.compatibilityReason) return String(err.compatibilityReason);
  if (err && err.code === 'ADOPT_NO_STATE') return 'bad-state-reply';
  return /timed out/i.test(String(err && err.message)) ? 'dial-timeout' : 'dial-error';
}

// Exactly ONE stall-credited dial. Resolves { ok:true, state, decision, conn } or { ok:false, reason }.
//
// The record's endpoint (endpointFromRecord -- so a record written before this change,
// `socketPath` with no `endpoint`, still dials) is what is dialed, and a record that names no endpoint
// at all refuses with `no-endpoint`. On a win32 pipe the seam's connectEndpoint runs the mutual
// handshake; on 'unix' the dial is byte-identical to before.
async function dialHostState({ dial, record, isProcessAlive, timeoutMs, serverBootId, onFrame }) {
  const endpoint = record ? endpointFromRecord(record) : null;
  if (!record || !record.hostId || !endpoint || !endpoint.address) return { ok: false, reason: 'no-endpoint' };
  if (!isProcessAlive(record.pid)) return { ok: false, reason: 'pid-dead' };
  let state = null;
  let decision = null;
  let conn;
  try {
    conn = await dial(endpoint, {
      serverBootId, timeoutMs, onFrame,
      onState: (msg, compatibility) => { state = msg; decision = compatibility; },
    });
  } catch (err) {
    return { ok: false, reason: classifyDialFailure(err) };
  }
  if (!Array.isArray(state && state.sessions)) {
    try { conn.destroy(); } catch { /* expected: already gone */ }
    return { ok: false, reason: 'bad-state-reply' };
  }
  return { ok: true, state, decision, conn };
}

// adoptHost with one retry for transient dial failures (never for an incompatible host).
async function adoptHostWithRetry(manager, record) {
  try {
    return await manager.adoptHost({ record });
  } catch (first) {
    if (INCOMPATIBLE_DIAL_REASONS.includes(classifyDialFailure(first))) throw first;
    return manager.adoptHost({ record });
  }
}

// Retire ONE session on an adopted host over its control connection and await the host's
// 'shutdown-session-ack' (bounded). waiters: Map<sessionId, resolve(true)> fed by the router.
async function shutdownHostSession({ conn, waiters, write, sessionId, timeoutMs = 1500 }) {
  if (!conn || conn.destroyed) return false;
  const key = String(sessionId);
  const acked = new Promise((resolve) => { waiters.set(key, resolve); });
  write(conn, { type: 'shutdown-session', sessionId: key, intent: 'user' });
  let timer;
  const ok = await Promise.race([acked, new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
  clearTimeout(timer);
  waiters.delete(key);
  return ok === true;
}

module.exports = { shutdownHostSession, INCOMPATIBLE_DIAL_REASONS, classifyDialFailure, dialHostState, adoptHostWithRetry };
