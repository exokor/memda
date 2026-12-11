'use strict';
// The hub's Queue panel
// POSTs /api/queues for a session in auto mode with more than one pending item. The queue engine is
// per-host state with PTY send functions (server.js setOnQueueCreated only wires a send function
// when the id is in this instance's sessions Map), so a session that runs on another machine (a
// "mirror" viewed through the hub) would get a hub-local queue whose items are marked sent with
// nothing delivered. Refuse honestly with a typed 409 instead of losing the items silently.
// Forwarding the queue engine to the owning box is a separate design, not this guard's job.

/**
 * The refusal for a session that runs on another machine, or null when the id is local/unknown.
 *
 * @param {string} sessionId
 * @param {{getMirrorSessionMachine?: Function, catalogDeps?: object}} [deps] test seam; production
 *   callers pass nothing and get lib/remote-machine-catalog.js's read seam.
 * @returns {null | {status: number, body: {ok: boolean, code: string, error: string, machine: string, machineName: string}}}
 */
function queueRemoteRefusal(sessionId, deps = {}) {
  const lookup = typeof deps.getMirrorSessionMachine === 'function'
    ? deps.getMirrorSessionMachine
    : require('./remote-machine-catalog').getMirrorSessionMachine;
  let mirror = null;
  try {
    mirror = lookup(String(sessionId || ''), deps.catalogDeps || {});
  } catch (e) {
    // REPORT: a lookup fault must keep today's behaviour (the queue is created) rather than turn a
    // catalog problem into a hard failure of the whole POST.
    console.warn('[queue-remote-guard] mirror lookup failed: ' + ((e && e.message) || e));
    return null;
  }
  if (!mirror || !mirror.machineInstanceId) return null;
  return {
    status: 409,
    body: {
      ok: false,
      code: 'queue_remote_session_unsupported',
      error: 'Auto queue is not available for sessions on another machine yet',
      machine: String(mirror.machineInstanceId),
      machineName: mirror.machineName == null ? '' : String(mirror.machineName),
    },
  };
}

module.exports = { queueRemoteRefusal };
