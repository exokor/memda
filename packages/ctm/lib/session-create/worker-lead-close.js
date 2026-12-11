'use strict';

// When the USER closes a lead session, each
// of its TERMINAL workers is hidden at once through the one hide primitive (delegate-worker's
// retireWorkerLater -> _hideWorker, which destroys the session, retires the startup task and
// stamps hidden_at). A live worker keeps running with its parent link. Only server.js's
// user-close handler calls this; restart / shutdown teardown never does.

const mainDbCensus = require('../main-db-census');

async function hideTerminalWorkersOfLead(leadCtmSessionId, { dbModule, retireWorkerLater, now = Date.now } = {}) {
  const lead = String(leadCtmSessionId || '');
  if (!lead || !dbModule || typeof retireWorkerLater !== 'function') return 0;
  let rows = [];
  try {
    if (dbModule.getWorkerSession(lead)) return 0; // closing a worker hides nothing else
    rows = dbModule.listLiveWorkerSessions() || [];
  } catch (err) {
    console.warn(`[worker-lead-close] could not list workers of ${lead}:`, err && err.message);
    return 0;
  }
  let hidden = 0;
  const nowMs = typeof now === 'function' ? now() : Number(now);
  for (const row of rows) {
    if (!row || row.parent_ctm_session_id !== lead || !row.terminal_at || row.hidden_at) continue;
    retireWorkerLater(row.ctm_session_id, { hideAtMs: nowMs, now, reason: 'lead-close' });
    hidden += 1;
  }
  return hidden;
}

// The user-close handler may run inside a request zone: the DB reads/writes happen deferred,
// outside it, exactly like worker-notices' delivered mark.
function scheduleHideTerminalWorkersOfLead(leadCtmSessionId, deps) {
  mainDbCensus.runOutsideRequestZone(() => setImmediate(() => {
    hideTerminalWorkersOfLead(leadCtmSessionId, deps).catch((err) => {
      console.warn(`[worker-lead-close] hide of ${leadCtmSessionId}'s terminal workers failed:`, err && err.message);
    });
  }));
}

module.exports = { hideTerminalWorkersOfLead, scheduleHideTerminalWorkersOfLead };
