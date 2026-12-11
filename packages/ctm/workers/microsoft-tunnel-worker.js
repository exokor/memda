'use strict';

const { parentPort } = require('node:worker_threads');
const { checkMicrosoftDevTunnelAvailability, adoptOrReapTunnelHosts, loadManagedTunnelState } = require('../lib/microsoft-dev-tunnel-setup');

if (!parentPort) throw new Error('microsoft-tunnel-worker requires a parent port');

parentPort.on('message', async (message) => {
  if (!message || message.type !== 'recover') return;
  try {
    const result = await checkMicrosoftDevTunnelAvailability(message.options || {});
    // The singleton-by-census sweep runs on the HEALTHY path too: the spawn-side
    // gate in startMicrosoftDevTunnelHostAttempt never runs while the tracked
    // host is alive, so sibling orphans from earlier restarts (ppid 1) would
    // otherwise survive forever. Cheap (one ps under the state lock), runs on
    // every recovery tick; failures are reported, never fatal to the check.
    try {
      const state = loadManagedTunnelState(message.options || {});
      if (state && state.tunnel_id) {
        const sweep = await adoptOrReapTunnelHosts(state, message.options || {});
        if (!sweep.bypassed && sweep.reaped.length) result.singleton_reaped = sweep.reaped;
      }
    } catch (sweepErr) {
      result.singleton_sweep_error = String(sweepErr?.message || sweepErr); // REPORT: surfaced in the recovery result
    }
    parentPort.postMessage({ type: 'response', requestId: message.requestId, result });
  } catch (error) {
    parentPort.postMessage({
      type: 'response',
      requestId: message.requestId,
      error: { message: String(error?.message || error), code: String(error?.code || '') },
    });
  }
});
