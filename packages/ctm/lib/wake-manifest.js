'use strict';

function finiteInt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
}

function buildWakeManifest(options = {}) {
  const currentSession = typeof options.currentSession === 'function' ? options.currentSession : () => null;
  const requested = Array.isArray(options.requestedSessions) ? options.requestedSessions : [];
  const sessions = [];
  const seen = new Set();
  for (const request of requested) {
    const id = String(request?.id || '').slice(0, 160);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const current = currentSession(id) || {};
    const seq = finiteInt(current.seq);
    const epoch = finiteInt(current.epoch);
    // `dirty` gates ONLY on `seq` (_stateSyncSourceSeqBySession, a per-socket ROUTE fact) matching
    // the client's lastSeq — proven
    // delivery-independent, and a PTY restart resets seq so a real lifecycle change still shows
    // up here. `epoch` (_terminalLifecycleCounter) bumps on every turn boundary (12 call sites in
    // server.js), not on a lifecycle reset, and the client always reports epoch 0 (it has no
    // client-side equivalent of the server's per-turn counter) — gating dirty on epoch mismatch
    // made nearly every session report dirty on every tab wake, storming keyframes/attaches on
    // ordinary tab toggles. Keep `epoch` in the emitted entry for diagnostics only.
    sessions.push({
      id,
      seq,
      epoch,
      dirty: seq !== finiteInt(request.lastSeq) || current.dirty === true,
      status: String(current.status || 'unknown').slice(0, 40),
    });
    if (sessions.length >= 64) break;
  }
  return { type: 'wake-manifest', sessions };
}

module.exports = { buildWakeManifest };

