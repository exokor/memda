'use strict';

// clears caused by the CLI itself (pty-activity, provider-ready-frame, pty-resumed, attached-pty-activity) do not retire the user notice; a user action or staleness does
const USER_RETIRED = new Set(['input', 'terminal-submit', 'terminal-control', 'stale']);

//
//
// After a primary restart the browser can reconnect before the restore
// loop inserts its session into `sessions` (the boot preamble waits on a 15 s launch-plan
// timeout -- a separate task). Its reconnect inventory hits `handleTerminalBootstrap` ->
// `session-not-found` (retryable), the client retries once, gives up, and nothing
// re-requests when the session is adopted 3 s later; the adopted host also never receives
// the session's visibility because `_pushStateSyncVisibleToWorker` only iterates sessions
// present at push time and dedupes on a set-level key this module must NOT touch.
//
// an id the restore loop has not reached yet (`_restorePendingIds`) is a NON-terminal
// "restore-starting" (like a 503, not a 404) -- `session-not-found` is reserved for ids
// outside the startup set.: the moment the loop inserts the session, every socket
// retained for that id (`_restoreAwaitingSockets`) gets pushed into `session.clients` and a
// `session-wake-ready phase:'restored'` liveness signal -- level-triggered, not edge-
// triggered: a socket that joined the wait AFTER the loop started still gets word the moment
// insertion happens.: the same insertion also pushes per-session visibility
// unconditionally
//
//
//
// Pure bookkeeping only -- no timers, no session-map access beyond what callers pass in --
// so it is unit-testable without booting server.js. All wire/side-effecting behavior is
// injected: `wsSend` (server.js `_wsSend`), `sendStateSyncVisibility` (`_sendStateSyncVisibility`),
// `recordClientAttachDiagnostic` (`_recordClientAttachDiagnostic`), `sendTerminalBootstrapFailed`
//

function createRestoreWindowVerdict({
  wsSend, sendStateSyncVisibility, recordClientAttachDiagnostic, sendTerminalBootstrapFailed,
  // Second mode. The SAME start path a live wake uses
  // (`server/parts/26-record-lifecycle.js` `_wakeLifecycleSession`, wired by name in
  // `server/init/11.js`), replayed for a wake that arrived during the restore window. Optional:
  // a partial configure()/test that never holds a wake does not need it, and a held wake whose
  // replay dep is missing is simply never run
  //
  wakeLifecycleSession,
}) {
  if (typeof wsSend !== 'function') throw new TypeError('restore-window-verdict: wsSend is required');
  if (typeof sendStateSyncVisibility !== 'function') {
    throw new TypeError('restore-window-verdict: sendStateSyncVisibility is required');
  }
  if (typeof recordClientAttachDiagnostic !== 'function') {
    throw new TypeError('restore-window-verdict: recordClientAttachDiagnostic is required');
  }
  if (typeof sendTerminalBootstrapFailed !== 'function') {
    throw new TypeError('restore-window-verdict: sendTerminalBootstrapFailed is required');
  }

  // ids of `_startupTasks` the restore loop has not yet inserted into `sessions`.
  const restorePendingIds = new Set();
  // id -> Set<ws> retained while answered restore-starting for that id.
  const restoreAwaitingSockets = new Map();
  // Id -> Array<{ws, clientKind}> -- a `wake` the box HELD (not refused) for an
  // id the restore loop has not reached yet. The SAME race terminal-bootstrap resolves through
  // `restoreAwaitingSockets`, for the second caller: the hub sends `wake` exactly once per
  // viewer-link open (`lib/remote-machine-link-helpers.js` bundle), so a refusal here parks the hub
  // view with no click to recover. Bounded: at most one entry per (id, socket); event-driven only
  // (replayed at the announce seam, refused once at restore end) -- no timer, no poll, no retry.
  const restoreHeldWakes = new Map();

  // filled from `_startupTasks` ids before the loop starts, and re-filled if the list
  // is refreshed (server.js's Memda activity backfill can reorder/replace `_startupTasks`
  // before the loop begins) -- always a full replace, never an incremental add, so a task
  // dropped from a refreshed list cannot linger here as a phantom pending id.
  function fillRestorePendingIds(ids) {
    restorePendingIds.clear();
    for (const rawId of ids || []) {
      const id = String(rawId || '');
      if (id) restorePendingIds.add(id);
    }
  }

  // the verdict: true only while the restore loop is actually running AND this id is one
  // it still owes an insertion. An id outside the startup set (never pending) or a request
  // arriving once the loop has finished (`restoreInProgress === false`) both fall through
  // unchanged to the caller's ordinary session-not-found reply.
  function restoreWindowPending(id, restoreInProgress) {
    return restoreInProgress === true && restorePendingIds.has(String(id || ''));
  }

  // retain the requesting socket so the announce can reach it later. Only an open
  // socket is worth retaining -- one that is already closing/closed can never receive the
  // later wake-ready, and retaining it would just be a leak for to clean up for nothing.
  function retainRestoreAwaitingSocket(id, ws) {
    const key = String(id || '');
    if (!key || !ws || ws.readyState !== 1) return false;
    let sockets = restoreAwaitingSockets.get(key);
    if (!sockets) {
      sockets = new Set();
      restoreAwaitingSockets.set(key, sockets);
    }
    sockets.add(ws);
    return true;
  }

  // Hold a `wake` for a restore-window-pending id instead of refusing it. Only an
  // open socket is worth holding (a closed one can never receive the later result), and at most one
  // entry per (id, socket) keeps the structure bounded -- a re-sent wake for the same pair is a
  // no-op, never a second held wake.
  function retainRestoreWake(id, ws, opts) {
    const key = String(id || '');
    if (!key || !ws || ws.readyState !== 1) return false;
    let held = restoreHeldWakes.get(key);
    if (!held) {
      held = [];
      restoreHeldWakes.set(key, held);
    }
    if (held.some((entry) => entry.ws === ws)) return false;
    held.push({ ws, clientKind: String((opts && opts.clientKind) || '') });
    return true;
  }

  // The FINAL wake result, byte-for-byte the reply `handleWake` sends for a session it did reach
  // (lib/ws/lifecycle.js): `started`, or `failed` carrying the restore side's recorded failure when
  // there is one. Kept here so the held wake's reply cannot drift from the live path's.
  function wakeResultPayload(id, started, session) {
    const failure = started ? null : session && session._lastRestoreFailure;
    return {
      type: 'session-lifecycle-result', action: 'wake', id, ok: started === true, status: started === true ? 'started' : 'failed',
      ...(failure ? { code: failure.githubCode || failure.code, error: failure.message } : {}),
    };
  }

  // the session this wake was held for is now restored -- run the same start path and send the
  // one final result to the socket (if still open). Called from the announce seam below; the entry is
  // removed first so exactly one result can ever be sent per held wake.
  function _replayHeldWakes(session, key) {
    const held = restoreHeldWakes.get(key);
    if (!held) return;
    restoreHeldWakes.delete(key);
    if (typeof wakeLifecycleSession !== 'function') return;
    for (const { ws, clientKind } of held) {
      if (!ws || ws.readyState !== 1) continue; // closed before the restore -- no send
      Promise.resolve()
        .then(() => wakeLifecycleSession(key, { source: 'remote-activate', clientKind }))
        .then((started) => {
          if (!ws || ws.readyState !== 1) return;
          wsSend(ws, wakeResultPayload(key, started === true, session), { class: 'interactive', channel: 'lifecycle', sessionId: key });
        })
        .catch((error) => {
          if (!ws || ws.readyState !== 1) return;
          wsSend(ws, { type: 'session-lifecycle-result', action: 'wake', id: key, ok: false, status: 'failed', error: error.message }, { class: 'interactive', channel: 'lifecycle', sessionId: key });
        });
    }
  }

  // `source:'revived'` additionally carries `interruption: { interrupted, kind }` from the
  // task's `_restoreInterruption`; every other source's wire shape is unchanged.
  function wakeReadyPayload(session, key, source) {
    const payload = { type: 'session-wake-ready', id: key, phase: 'restored', source };
    if (source === 'revived') {
      const info = (session && session._restoreInterruption) || {};
      payload.interruption = { interrupted: info.interrupted === true && !(session._restoreInterruptionClearedAt && USER_RETIRED.has(String(session._restoreInterruptionClearedBy || 'input'))), kind: String(info.reason || info.lastEventKind || ''), at: Number(info.observedAt) || 0 };
    }
    return payload;
  }

  // +, called immediately after each restore-loop `sessions.set`: announce
  // liveness to every retained socket for this id, then push visibility unconditionally.
  // `source` is one of 'deferred-placeholder' 'adopted' 'create-rollback' 'revived'.
  function announceRestoredSessionLive(session, id, source) {
    if (session) session._restoreWakeSource = source; // the verdict is a level a late socket can ask for
    const key = String(id || '');
    const sockets = restoreAwaitingSockets.get(key);
    restoreAwaitingSockets.delete(key);
    restorePendingIds.delete(key);
    if (session && sockets && sockets.size) {
      if (!Array.isArray(session.clients)) session.clients = [];
      for (const ws of sockets) {
        // A socket that closed while awaiting the announce is dropped without a send --
        // already removes it from `restoreAwaitingSockets` on close, but a socket that
        // closed between the removal and this iteration (same tick) is guarded here too.
        if (!ws || ws.readyState !== 1) continue;
        if (!session.clients.includes(ws)) {
          session.clients.push(ws);
          recordClientAttachDiagnostic(session, key, ws);
        }
        wsSend(ws, wakeReadyPayload(session, key, source), {
          class: 'interactive', channel: 'lifecycle', sessionId: key,
        });
      }
    }
    // A revived session is announced to every attached client too -- the chip must reach
    // a tab that was open before the restore loop got to this session, not only a retained awaiting socket.
    if (session && source === 'revived' && Array.isArray(session.clients)) {
      for (const ws of session.clients) {
        if (!ws || ws.readyState !== 1 || (sockets && sockets.has(ws))) continue;
        wsSend(ws, wakeReadyPayload(session, key, source), { class: 'interactive', channel: 'lifecycle', sessionId: key });
      }
    }
    // A `wake` held for this id is answered now -- the session is restored, so the
    // held entry runs the same start path and gets the same final result a live wake would. Placed
    // after the per-socket liveness sends so a retained bootstrap socket and a held wake for the
    // same id each get their own frame.
    _replayHeldWakes(session, key);
    // unconditional per-session push at every insertion site. The set-level
    // `_stateSyncVisibleKey` dedupe (server.js's `_pushStateSyncVisibleToWorker`) is a
    // separate mechanism this call deliberately bypasses --, do not touch that key.
    sendStateSyncVisibility(key);
  }

  // a socket that attaches after the announce gets the revived verdict replayed (adopted/placeholder/rollback
  // clients converge through the sessions list, so nothing is replayed for them).
  function replayRestoreWakeVerdict(session, id, ws) {
    if (!session || session._restoreWakeSource !== 'revived' || !ws || ws.readyState !== 1) return false;
    const key = String(id || '');
    wsSend(ws, wakeReadyPayload(session, key, 'revived'), { class: 'interactive', channel: 'lifecycle', sessionId: key });
    return true;
  }

  // restore-end cleanup. Any id still pending here means the startup task for it was
  // skipped or failed to reach a `sessions.set` -- its retained sockets get the terminal
  // `session-not-found`, but retryable stays true (a manual Retry after the failure is still
  // meaningful; this is not the same terminal case as an id outside the startup set).
  function clearAtRestoreEnd() {
    for (const [id, sockets] of restoreAwaitingSockets) {
      for (const ws of sockets) {
        if (!ws || ws.readyState !== 1) continue;
        sendTerminalBootstrapFailed(ws, id, 'session-not-found', true);
      }
    }
    // The restore window closed without this id reaching `sessions` -- answer each held
    // wake with the EXISTING refusal (the same wire bytes and diagnostic line the immediate refusal
    // sends in lib/ws/lifecycle.js) rather than leaving it unanswered forever. Exactly one per held
    // wake; the structure is emptied so nothing lingers past this restore.
    for (const [id, held] of restoreHeldWakes) {
      for (const { ws } of held) {
        if (!ws || ws.readyState !== 1) continue;
        console.log(`[lifecycle] wake refused id=${String(id).slice(0, 8)} code=session_not_found source=remote-activate`);
        wsSend(ws, { type: 'session-lifecycle-result', action: 'wake', id, ok: false, code: 'session_not_found' }, { class: 'interactive', channel: 'lifecycle', sessionId: id });
      }
    }
    restoreAwaitingSockets.clear();
    restorePendingIds.clear();
    restoreHeldWakes.clear();
  }

  // socket close must not leak a reference into any retention entry
  //
  function dropAwaitingSocket(ws) {
    for (const sockets of restoreAwaitingSockets.values()) sockets.delete(ws);
    for (const [id, held] of restoreHeldWakes) {
      for (let index = held.length - 1; index >= 0; index -= 1) {
        if (held[index].ws === ws) held.splice(index, 1);
      }
      if (!held.length) restoreHeldWakes.delete(id);
    }
  }

  return {
    restorePendingIds,
    restoreAwaitingSockets,
    restoreHeldWakes,
    fillRestorePendingIds,
    restoreWindowPending,
    retainRestoreAwaitingSocket,
    retainRestoreWake,
    announceRestoredSessionLive,
    wakeReadyPayload,
    wakeResultPayload,
    replayRestoreWakeVerdict,
    clearAtRestoreEnd,
    dropAwaitingSocket,
  };
}

module.exports = { createRestoreWindowVerdict };
