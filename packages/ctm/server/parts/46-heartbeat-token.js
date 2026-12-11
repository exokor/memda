const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const runCtm = require('./06-run-ctm');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const phandleKill = require('./39-handle-kill');
const pactiveSession = require('./42-active-session');
const indexModel = require('./43-index-model');
const sessionPayload = require('./44-session-payload');
// A VIEWER peer link opts out of
// the sessions broadcast.
// so does a phone that declared `sessions-poke` — it is poked instead. Both predicates are the lib's
// (one spelling for every fan-out site here).
const { wantsSessionList, wantsSessionPoke } = require('../../lib/tunnel-ws-compression');
// token-stale flags (CTM_TOKEN_STALE_DIAGNOSTIC[_MS], CTM_TOKEN_STALE_MARK, CTM_TOKEN_STALE_MS), read per call.
const _tokenStaleFlags = require('../../lib/env-flags');
const _HEARTBEAT_KEEPALIVE_MS = 9_000;
const _HEARTBEAT_SEND_TIMEOUT_MS = 2_500;
const _HEARTBEAT_TOKEN_DISCOVERY_REPORT_MS = 60_000;
const _HEARTBEAT_DELIVERY_FAILURE_LOG_MS = 10_000;
// A socket that declared a hidden window
// got no session-list frames; its next shown `view` asks for ONE immediate frame, which is the full list
// for it (its cursor is stale) and a small delta for everyone else.
require('../../lib/broadcast-serialize').onSessionListViewWake(() => broadcastSessionList(true, { reason: 'view-wake' }));


// Build a session's lightweight broadcast payload through the whole-payload memo: an idle session
// reuses its last-built object instead of recomputing ~15 volatile projections. Only the frequent
// debounced broadcast path calls this; the immediate path rebuilds fresh (see _doBroadcastSessionList).
function _backgroundMemoSig(s, now) {
  const v = S._statusLedgerFor(s)?.backgroundView(now);
  return v ? `${v.count}:${v.tasks.length}:${Object.keys(v.types).join(',')}` : '';
}

function _lightweightSessionPayloadMemoized(s, now, options = {}) {
  if (!S._LIGHT_PAYLOAD_MEMO || S._lightPayloadMemo.isMemoBypass(s)) {
    return sessionPayload._sessionPayload(s, { lightweight: true, stormSafe: !!options.stormSafe });
  }
  // A CONTENT signature of the runtime-work summary, not its `updatedAt` clock. `summary()`
  // returns `updatedAt: snapshot.updatedAt` and `snapshot()` stamps `now = this.now()`
  // (lib/runtime-work-registry/init/01.js:520-541), so the value is `Date.now()` on every call —
  // folding it into the memo key changed the key every millisecond and the memo NEVER hit. The only
  // runtime-work values the lightweight payload emits are this same summary object's six counts plus
  // the clock-only `updatedAt` (server/parts/44-session-payload.js:212,476-477); the clock is bounded
  // by the memo TTL, so the six counts are the whole signal. Mirrors `_backgroundMemoSig`: a string
  // stamps verbatim into the key.
  let runtimeWorkSig = '';
  try {
    const rw = S.runtimeWorkRegistry.summary(s.id, { hydrate: false });
    if (rw) runtimeWorkSig = [rw.running || 0, rw.queued || 0, rw.tools || 0, rw.agents || 0, rw.shells || 0, rw.skills || 0].join(':');
  } catch { /* expected: an unreadable runtime-work summary leaves the sig empty, exactly like "no runtime work" */ }
  const st = S.idleNotifyState.get(s.id);
  const baseMemoTtlMs = options.stormSafe
    ? S._RESTORE_LIGHT_PAYLOAD_MEMO_TTL_MS
    : S._LIGHT_PAYLOAD_MEMO_TTL_MS;
  const memoTtlMs = Math.round(
    baseMemoTtlMs * (S._loadPressure.getStatus().memoTtlMultiplier || 1),
  );
  const key = S._lightPayloadMemo.buildMemoKey(s, {
    runtimeWorkSig,
    idleNotified: !!(st && st.notified),
    idleNotifiedAt: st && st.notifiedAt,
    idleReason: st && st.reason,
    // The bounded signature of the canonical authority envelope the payload now carries. It is
    // PRECOMPUTED here (bounded synchronous in-memory work) so the memo never has to stringify a
    // ledger/transcript to notice a health-only or event-only change within its TTL.
    modelPublicSignature: S._codingSessionModelRuntime?.publicSignature(s) || '',
    // Off-session-field caches (worktree status + workspace binding). Folded into the key so the
    // memoized immediate broadcast rebuilds a session whose badge/binding moved (see helper).
    worktreeStatusSig: phandleKill._sessionWorktreeMemoSig(s),
    // The ledger's background set lives off the session object too (a Codex leased entry renews/expires silently).
    backgroundSig: _backgroundMemoSig(s, now),
    // Floor per-output-chunk activity stamps to the memo TTL so an actively-streaming session
    // stops missing the memo on every ~200ms broadcast (it churns lastPtyActivity each chunk).
    bucketMs: memoTtlMs,
  });
  const hit = S._lightPayloadMemo.readMemo(s, key, now, memoTtlMs);
  if (hit) return hit;
  const payload = sessionPayload._sessionPayload(s, { lightweight: true, stormSafe: !!options.stormSafe });
  return S._lightPayloadMemo.writeMemo(s, key, payload, now);
}

function _doBroadcastSessionList(opts) {
  S._broadcastTimer = null;
  // The flush is attributed to the reason that armed it (the immediate caller, or the
  // reason whose debounce timer fired, or `rerun` for our own sliced-build re-run). Nothing here
  // reads the reason except the counters.
  const reason = S._broadcastReasonStats.normalizeReason(opts && opts.reason);
  if (S._restoreInProgress) { S._broadcastReasonStats.noteSuppressed(reason); return; }
  const fresh = !!(opts && opts.fresh);
  if (S._CHUNKED_BROADCAST && S._broadcastBuildInFlight) {
    // A sliced build is already running — fold this request into a single follow-up pass.
    S._broadcastCoalesced = { fresh: fresh || !!(S._broadcastCoalesced && S._broadcastCoalesced.fresh) };
    S._broadcastReasonStats.noteCoalesced(reason);
    return;
  }
  require('../../lib/broadcast-serialize').noteSessionListFlush(); // the debounce floor measures from here
  phandleKill._refreshSessionWorktreeStatusCache().catch(() => {});
  // A broadcast is not a catalog mutation. DB write call sites invalidate the recent-session
  // cache when they commit; invalidating here forced every heartbeat/state update to rebuild the
  // multi-megabyte catalog on a read worker and then reconstruct it on the main event loop.
  if (S.wss.clients.size === 0) {
    S._broadcastPayload.reset();
    // BOTH streams reset at either no-client boundary — a peer client that
    // connects later must not inherit a signature from a stream nobody was listening to.
    if (S._peerCatalogPayload) S._peerCatalogPayload.reset();
    S._broadcastReasonStats.noteSuppressed(reason);
    return;
  }
  const now = Date.now();
  const arr = pactiveSession._listableSessions();
  // The fixed boot grace can elapse before a deliberately slow background drain completes.
  // Deferred/actively-starting sessions are direct evidence that the restore surge is still live.
  const restoreDrainActive = arr.some(s => !!s?._restoreDeferred || S.restoreRuntime.restoreStartingActive(s, now));
  const stormSafe = restoreDrainActive || scheduleRecent._underTransientLoadSurge();
  // The prewarm is two batched but synchronous SQLite queries. It is worthwhile in steady state,
  // but during restore the read pool, PTY hosts, and main DB are contending; running it here blocks
  // health/input and refreshes every cache stamp at once, defeating the payload memo. Lightweight
  // projections have runtime fallbacks, so defer prewarm until the drain ends.
  if (!stormSafe) {
    pactiveSession._prewarmBroadcastPayloadCaches(arr, { minMisses: S._BROADCAST_PREWARM_MIN_MISSES });
  }
  // Immediate (fresh) broadcasts fire on discrete state transitions (rename, plan card,
  // worktree-status change, turn finish). Both paths go through the memo: the key is a complete
  // superset (incl. the worktree/binding signature), so an unchanged session reuses its memoized
  // payload and only the session(s) that actually moved rebuild. The immediate path still always
  // SENDS (the serializer resets its no-op receipt on fresh); it just builds cheaply.
  // CTM_IMMEDIATE_BROADCAST_MEMO=0 restores the legacy rebuild-every-payload behaviour.
  const useMemo = !fresh || S._IMMEDIATE_BROADCAST_MEMO;
  const buildOne = s => useMemo
    ? _lightweightSessionPayloadMemoized(s, now, { stormSafe })
    : sessionPayload._sessionPayload(s, { lightweight: true, stormSafe });

  if (!S._CHUNKED_BROADCAST) {
    // Legacy single synchronous build (CTM_CHUNKED_BROADCAST=0).
    const built = S._perfTracker.runSyncProbed('broadcast:buildPayloads',
      () => arr.map(buildOne), { context: () => ({ sessions: arr.length }) });
    _finishBroadcast(arr, built, fresh, reason);
    return;
  }

  // Time-sliced build: each slice runs synchronously (probed as 'broadcast:buildPayloads' so
  // [perf-lag]/topOps still attribute it) but yields the loop between slices, so a big N-session
  // rebuild becomes several bounded blocks instead of one ~350ms+ freeze.
  S._broadcastBuildInFlight = true;
  S.buildSlicedPayloads(arr, buildOne, {
    sliceMs: S._BROADCAST_BUILD_SLICE_MS,
    runSlice: fn => S._perfTracker.runSyncProbed('broadcast:buildPayloads', fn,
      { context: () => ({ sessions: arr.length }) }),
  }).then(built => {
    // A create handled during a build yield registers a session this snapshot lacks; its own
    // broadcast was folded into _broadcastCoalesced. Publishing the stale list would make the client's
    // onSessionsList dispose the just-created active session. Skip it; the .finally re-run (forced
    // fresh) publishes the complete list.
    const missing = S.sessionIdsMissingFromSnapshot(arr, pactiveSession._listableSessions());
    if (missing.length > 0) {
      S._broadcastCoalesced = { fresh: true };
      console.warn('[broadcast] skipped stale sessions list: ' + missing.length + ' session(s) created during the sliced build');
      return;
    }
    _finishBroadcast(arr, built, fresh, reason);
  }).catch(err => {
    try { console.error('[broadcast] sliced build failed:', err && (err.stack || err.message || err)); } catch {}
  }).finally(() => {
    S._broadcastBuildInFlight = false;
    const again = S._broadcastCoalesced;
    S._broadcastCoalesced = null;
    if (again) {
      // The self-re-run is its own reason (`rerun`). It is counted as a call as well as
      // a flush, so `calls === suppressed + coalesced + flushes` holds for this reason too.
      S._broadcastReasonStats.noteCall(S._broadcastReasonStats.RERUN_REASON);
      _doBroadcastSessionList({ fresh: again.fresh, reason: S._broadcastReasonStats.RERUN_REASON });
    }
  });
}

// The constant frame a `sessions-poke` socket is handed instead of the catalog. It
// carries no data by construction — the phone already pulls only what changed from
// `/api/sessions/standup?since=`, so the hint is all it needs (Replicache's contentless poke).
const SESSIONS_CHANGED_FRAME = '{"type":"sessions-changed"}';

// One poke per serialized catalog flush, to every open socket that declared the capability — never
// per row, never on an elided (no-change) flush. `wsOutbound._wsSend` is the same send primitive the
// catalog path uses, so admission/backpressure/counters behave identically.
function _pokeSessionsChanged() {
  for (const client of S.wss.clients) {
    if (client.readyState === 1 && wantsSessionPoke(client)) wsOutbound._wsSend(client, SESSIONS_CHANGED_FRAME);
  }
}

// Send tail shared by the sliced and legacy builds: no-op elision (debounced only) + stringify + fan-out.
// `arr` is the session snapshot the payloads were built from (used for the elision signature so it stays
// consistent with `built` even if the live sessions Map mutated during a sliced build's yields).
// ONE partition of the connected clients. A PEER socket is handed the
// provider-owner-local peer catalog stream ONLY; a browser keeps the merged (local ∪ registered boxes)
// stream byte for byte. A viewer peer wants neither (it opts out of the catalog fan-out —
// lib/tunnel-ws-compression.js `wantsSessionList`). Filtering happens HERE, before any serialization:
// a third-party row the hub received must never be re-exported on the next edge.
function _partitionSessionClients() {
  const stream = S._peerCatalogStream;
  const browser = [];
  const peer = [];
  for (const client of S.wss.clients) {
    if (stream && stream.isPeerCatalogClient(client)) peer.push(client);
    // A socket whose last `view` was `window-hidden` is left out of the browser
    // fan-out (lib/broadcast-serialize.js noteSessionListView); its stale cursor makes its next frame
    // the full list, and the wake view asks for that frame.
    else if ((!stream || !stream.isPeer(client)) && wantsSessionList(client) && client._sessionListHidden !== true) browser.push(client);
  }
  return { browser, peer };
}

// The peer stream: owner-local rows only, a fixed owner/epoch identity, and elision that ignores the
// browser's fresh-heartbeat and global browser-elide flags — a peer receives the catalog only when the
// OWNER-LOCAL rows (or `restoring`) actually moved.
function _broadcastPeerCatalog(arr, built, clients) {
  const stream = S._peerCatalogStream;
  if (!stream) return null;
  const fields = stream.envelopeFields();
  // Unknown identity ⇒ nothing is exported at all: the fleet is never told a guessed owner.
  if (!fields) return null;
  // `built` is the LOCAL payload snapshot (the merged list is never even built for a peer). But "local"
  // is not "owner-local": the list can carry at-rest foreign startup mirrors, so the row set is the
  // predicate's, and the elision source sessions are selected BY THE EXPORTED IDS out of the same `arr`
  // snapshot — never re-read from the live map, whose metadata may have moved on since the build.
  const picked = stream.ownerLocalRows(built);
  const rows = require('../../lib/program/payload-program').annotateProgramRows(picked.rows, {});
  // A frame that withheld a row for LACK OF PROOF is not a complete catalog — only a
  // withheld row the host could not prove it owns makes it incomplete (a provably foreign row is not
  // this box's session at all). The value is the solicited reply's, computed the same way.
  const complete = picked.unproven === 0;
  const keep = new Set(rows.map(row => row && row.id));
  const source = arr.filter(s => s && keep.has(s.id));
  return S._peerCatalogPayload.broadcast(
    { type: 'sessions', restoring: S._restoreInProgress, sessions: rows, ...fields, complete },
    clients,
    {
      fresh: false, elideNoop: true, sourceSessions: source,
      // No remote merge signature and no `machinesPending` (fleet-wide metadata): the peer stream is
      // this provider's own rows plus `restoring`, so a foreign mirror cannot defeat its elision.
      // `complete` joins `restoring` for the same reason: envelope state the rows do not carry, so a
      // completeness flip with an unchanged row set is delivered rather than elided away.
      extraSignature: 'r' + (S._restoreInProgress ? 1 : 0) + '|c' + (complete ? 1 : 0),
      isMemoBypass: s => S._lightPayloadMemo.isMemoBypass(s),
      bypassRowSignature: require('../../lib/broadcast-serialize').bypassRowSignatureFromBuilt(rows),
      // A full `sessions` frame over the bulk
      // high-water is DEFERRED (latest wins, one pending per socket), never dropped and never closed —
      // ws-send-admission returns DEFERRED_BULK and the peer serializer holds/flushes it on drain.
      deferFullBulk: true,
      // One `[peer-catalog] full …` line per full catalog send (the serializer fires it only
      // when the FULL form dispatched — never per delta), so the next regression is visible in the journal.
      onPeerCatalogFull: (info) => console.log(
        require('../../lib/peer-catalog-stream').formatPeerCatalogFullLine(info)),
    });
}

function _finishBroadcast(arr, built, fresh, reason) {
  const { browser: browserClients, peer: peerClients } = _partitionSessionClients();
  // A flush can have a recipient that must be TOLD about the change but
  // must never be handed the catalog. A `sessions-poke` phone is never a catalog recipient
  // (lib/tunnel-ws-compression.js `wantsSessionList` excludes it), so a flush whose only recipients
  // are phones is the PHONE-ONLY case below.
  const pokeClients = [];
  for (const client of S.wss.clients) {
    if (client.readyState === 1 && wantsSessionPoke(client)) pokeClients.push(client);
  }
  let sent = null;
  if (browserClients.length === 0 && pokeClients.length === 0) {
    // A flush with no browser recipient never builds, annotates or serializes a merged payload:
    // `mergeSessionRows` is NOT CALLED at all, so no foreign row is even materialized here.
    // The flush still happened; attribute it ONCE so `flushes === serialized + elided` keeps
    // holding, and never claim a browser serialization that did not run.
    S._broadcastReasonStats.noteFlush(reason, false, { cause: 'no-browser-recipients', disposition: 'no-browser-recipients' });
  } else {
    // The same field as handleList, on the same gate (absent with zero machines — the
    // typeof guard is that gate for a partial catalog stub; see the note at handleList).
    const pendingField = typeof S.remoteMachineCatalog.hasEnabledMachines === 'function'
        && S.remoteMachineCatalog.hasEnabledMachines()
      ? { machinesPending: S.remoteMachineCatalog.catalogPendingCount() } : {};
    // ONE options object for BOTH decisions below — the browser serializer's elision and the phone's
    // notification. Same rows memo (`sourceSessions: arr`, the LOCAL snapshot), same built-row bypass
    // signature, same remote/restoring/pending extra signature, so the two can never disagree about
    // whether the inventory moved, and a change only a registered box made still moves BOTH.
    const options = {
      fresh, elideNoop: S._BROADCAST_ELIDE_NOOP, sourceSessions: arr,
      extraSignature: S.remoteMachineCatalog.lastMergeSignature() + '|r' + (S._restoreInProgress ? 1 : 0) + '|p' + (pendingField.machinesPending ?? ''),
      isMemoBypass: s => S._lightPayloadMemo.isMemoBypass(s),
      bypassRowSignature: require('../../lib/broadcast-serialize').bypassRowSignatureFromBuilt(built),
      // This is the BROWSER stream, so an unchanged order may ride as
      // `orderUnchanged` (the peer stream below never sets it, so its bytes are unchanged).
      browserStream: true,
    };
    const isElided = (result) => !!(result && result.disposition === 'elided');
    if (browserClients.length > 0) {
      // The same merge as handleList, so a broadcast row set matches a requested list.
      // `sourceSessions: arr` stays the LOCAL snapshot (it is the elision signature's subject); the
      // remote rows are appended after the merge and are cheap, already-built objects.
      const merged = require('../../lib/program/payload-program').annotateProgramRows(S.remoteMachineCatalog.mergeSessionRows(built), {}); // Broadcast rows carry `program` like handleList
      // A viewer peer link is a hub socket that views exactly one session — the ~650 KB
      // catalog every broadcast carries is pure tunnel cost for it (it can still ask with a `list`
      // frame, whose solicited reply is NOT filtered — see server/parts/42-active-session.js handleList).
      sent = S._broadcastPayload.broadcast({ type: 'sessions', restoring: S._restoreInProgress, sessions: merged, ...pendingField }, browserClients, options);
      // Attribute this flush. The serializer's no-change elision resolves `elided`
      // synchronously inside `broadcast()` but reports it through the returned promise, so the
      // counters settle one microtask later. Every flush is exactly one of serialized/elided.
      // The same settlement decides the poke — a frame that carried no change pokes nobody,
      // so an idle hub never wakes the phone (and no receiver is poked on a rejected flush either).
      if (sent && typeof sent.then === 'function') {
        sent.then(
          (result) => {
            S._broadcastReasonStats.noteFlush(reason, isElided(result), { cause: result && result.elision, disposition: result && result.disposition });
            if (isElided(result)) return;
            // Prime the phone's own decision from THIS settlement (`when the method exists`: a test
            // wrapper built before it is not an error), so a phone-only flush of the same inventory
            // stays silent instead of poking once more for a change it already told the phone about.
            if (typeof S._broadcastPayload.notifyChanged === 'function') S._broadcastPayload.notifyChanged(options);
            _pokeSessionsChanged();
          },
          () => { S._broadcastReasonStats.noteFlush(reason, false, { cause: 'unknown', disposition: 'rejected' }); },
        );
      }
    } else {
      // PHONE-ONLY flush: no browser holds a cursor, so there is nothing to send and nothing to
      // serialize — `lib/broadcast-serialize.js` `notifyChanged` is the whole delivery: the
      // SAME signature decision as `broadcast`, answered as a delivered/elided receipt, with no
      // serialization, no send, and no movement of the browser stream's `listSeq`/row-hash base. It is
      // NOT a catalog frame — never an empty `sessions` envelope, which would consume a `listSeq` and
      // commit a base no client ever received, poisoning a browser that connects later and the
      // solicited reply that names that same counter. A repeat whose signature did not move elides, so
      // an idle hub stays silent.
      sent = Promise.resolve(S._broadcastPayload.notifyChanged(options));
      sent.then(
        (result) => {
          S._broadcastReasonStats.noteFlush(reason, isElided(result), { cause: result && result.elision, disposition: result && result.disposition });
          if (result && result.disposition === 'delivered') _pokeSessionsChanged();
        },
        () => { S._broadcastReasonStats.noteFlush(reason, false, { cause: 'unknown', disposition: 'rejected' }); },
      );
    }
  }
  // The peer stream is measured by its own serializer counters (`getStats()`), never by the browser
  // flush counters — one flush is one `noteFlush`, whatever number of streams it fed.
  if (peerClients.length > 0) {
    const peerSent = _broadcastPeerCatalog(arr, built, peerClients);
    if (peerSent && typeof peerSent.catch === 'function') peerSent.catch(() => {});
  }
  return sent;
}

function _maybePrewarmRestoreBroadcastPayloadCaches(sessionList) {
  if (!S.RESTORE_BROADCAST_PREWARM_MS) {
    pactiveSession._prewarmBroadcastPayloadCaches(sessionList);
    return;
  }
  const now = Date.now();
  if (now - S._restoreBroadcastPrewarmAt < S.RESTORE_BROADCAST_PREWARM_MS) return;
  S._restoreBroadcastPrewarmAt = now;
  pactiveSession._prewarmBroadcastPayloadCaches(sessionList);
}

function _broadcastRestoreSessionList(progress = {}) {
  if (!S._restoreInProgress) return;
  S._restoreSessionListProgress = progress || {};
  if (S._restoreSessionListBuildInFlight) {
    S._restoreSessionListCoalesced = true;
    return;
  }
  if (S._restoreSessionListTimer) return;
  S._restoreSessionListTimer = setTimeout(S._perfWrap('restore:broadcast-session-list', () => {
    S._restoreSessionListTimer = null;
    if (!S._restoreInProgress) return;
    if (S.wss.clients.size === 0) return;
    S._restoreSessionListBuildInFlight = true;
    const arr = pactiveSession._listableSessions();
    const now = Date.now();
    Promise.resolve().then(() => {
      _maybePrewarmRestoreBroadcastPayloadCaches(arr);
      return S.buildSlicedPayloads(
        arr,
        session => _lightweightSessionPayloadMemoized(session, now, { stormSafe: true }),
        {
          sliceMs: S._BROADCAST_BUILD_SLICE_MS,
          runSlice: fn => S._perfTracker.runSyncProbed('restore-broadcast:buildPayloads', fn,
            { context: () => ({ sessions: arr.length }) }),
        },
      );
    }).then((built) => {
      if (!S._restoreInProgress || S.wss.clients.size === 0) return;
      const restore = _partitionSessionClients();
      // The restore variant is a sessions broadcast too, so a viewer link skips it as well. A PEER
      // never gets it either: `restoreProgress` is fleet-wide and the row set is the browser projection.
      // With no browser recipient the stringify below is not paid for at all.
      // It goes through _wsSend, so it names its own cause -- a boot restore is a third
      // kind of full list in the counters, distinct from a broadcast and from a solicited reply.
      if (restore.browser.length > 0) {
        const payload = S._perfTracker.runSyncProbed('restore-broadcast:stringify',
          () => JSON.stringify({
            type: 'sessions',
            restoring: true,
            restoreProgress: S._restoreSessionListProgress || {},
            sessions: built,
          }), { context: () => ({ sessions: built.length }) });
        for (const client of restore.browser) {
          if (client.readyState === 1) wsOutbound._wsSend(client, payload, { cause: 'restore' });
        }
      }
      // A `sessions-poke` phone skips the catalog and is poked ONCE,
      // after the send loop — never once per socket, and never through the catalog payload it opted
      // out of. Unconditional, exactly as the pre-partition pass was: a restore with no browser
      // recipient (peers only, or a phone that stayed connected) still tells the phone the fleet moved.
      _pokeSessionsChanged();
      // The peer side of the restore pass is the NORMAL peer catalog stream —
      // the owner-local rows filtered out of this build's LOCAL rows, stamped owner+epoch, with
      // `restoring: true`, so a peer link never sees an untagged downgrade and never inherits the
      // browser-only `restoreProgress` field.
      if (restore.peer.length > 0) {
        const peerSent = _broadcastPeerCatalog(arr, built, restore.peer);
        if (peerSent && typeof peerSent.catch === 'function') peerSent.catch(() => {});
      }
    }).catch((error) => {
      console.error('[restore-broadcast] sliced build failed:', error?.stack || error?.message || error);
    }).finally(() => {
      S._restoreSessionListBuildInFlight = false;
      const coalesced = S._restoreSessionListCoalesced;
      S._restoreSessionListCoalesced = false;
      if (coalesced && S._restoreInProgress) {
        _broadcastRestoreSessionList(S._restoreSessionListProgress || {});
      }
    });
  }), S.RESTORE_SESSION_LIST_BROADCAST_MS);
  if (S._restoreSessionListTimer && typeof S._restoreSessionListTimer.unref === 'function') {
    S._restoreSessionListTimer.unref();
  }
}
// `reason` is a constant kebab-case name for the event that asked for the list
// (`getBroadcastReasonStats()` counts per name; see lib/broadcast-reason-stats.js). It is
// measurement-only: no branch below reads it except the counters.
function broadcastSessionList(immediate, { reason } = {}) {
  const callReason = S._broadcastReasonStats.normalizeReason(reason);
  S._broadcastReasonStats.noteCall(callReason);
  // Suppress intermediate broadcasts during session restore — the final broadcast
  // after all sessions are created will contain the complete list.
  if (S._restoreInProgress) { S._broadcastReasonStats.noteSuppressed(callReason); return; }
  if (S._deferredRestoreBroadcastDepth > 0) {
    S._deferredRestoreBroadcastPending = true;
    S._broadcastReasonStats.noteSuppressed(callReason);
    return;
  }
  if (immediate) {
    // Immediate mode: flush now (used for session create/destroy). fresh:true rebuilds every payload
    // so an event-driven change is never served stale from the memo.
    if (S._broadcastTimer) {
      // An armed debounce is pre-empted by this flush: its caller rode this one instead.
      clearTimeout(S._broadcastTimer); S._broadcastTimer = null;
      const armedReason = S._broadcastTimerReason; S._broadcastTimerReason = null;
      if (armedReason) S._broadcastReasonStats.noteCoalesced(armedReason);
    }
    _doBroadcastSessionList({ fresh: true, reason: callReason });
  } else {
    // Debounced mode: coalesce into a single broadcast per 200ms window. Wrap so the timer's own
    // callback args (fire count) are never passed as opts.
    if (!S._broadcastTimer) {
      S._broadcastTimerReason = callReason;
      // A debounced flush never lands within LIST_DELTA_MIN_INTERVAL_MS of the
      // previous flush of either kind, so no socket gets two debounced frames closer than that.
      const delayMs = require('../../lib/broadcast-serialize').debouncedListFlushDelayMs(200);
      S._broadcastTimer = setTimeout(() => {
        // The flush belongs to the caller that armed this window.
        const armedReason = S._broadcastTimerReason;
        S._broadcastTimerReason = null;
        _doBroadcastSessionList({ reason: armedReason });
      }, delayMs);
    } else {
      S._broadcastReasonStats.noteCoalesced(callReason);
    }
  }
}

function _markHeartbeatDirty(sessionOrId) {
  const id = typeof sessionOrId === 'object' ? sessionOrId?.id : sessionOrId;
  return S._heartbeatDirtyQueue.mark(id);
}

// The same agent-type derivation as 44-session-payload.js, sharing its per-session memo
// (`sessionPayload._agentTypeForSession`). The `typeof sessionPayload` guard is not a missing
// dependency: the extraction-style vm tests evaluate this function's SOURCE with only its known
// collaborators, and an unguarded call would throw ReferenceError there (the same reason as
// `_linkDerivedClaudeTranscriptsOnce` in server/parts/57-pid-command.js). This site adds no trailing
// fallback, matching its previous behaviour.
function _heartbeatAgentType(s) {
  if (typeof sessionPayload === 'object' && sessionPayload && typeof sessionPayload._agentTypeForSession === 'function') {
    return sessionPayload._agentTypeForSession(s);
  }
  return s.type === 'memda'
    ? 'memda'
    : (S.normalizeAgentType(s.agentType || s._providerId) || S.detectAgentType(s.cmd || ''));
}

function _heartbeatTokenPath(s, agentType) {
  if (agentType !== 'claude' && agentType !== 'codex') return '';
  const candidates = [
    s._tokenJsonlPath,
    agentType === 'codex' ? s._codexRolloutPathCache?.path : '',
    s.jsonlPath,
    // A Claude session's
    // transcript path as the Stop/UserPromptSubmit hook reported it (lib/telemetry-receiver.js).
    // This is the only path an ADOPTED Claude PTY carries after a CTM restart -- jsonlPath /
    // _tokenJsonlPath are unset on the adoption literal -- so without it the session is missing
    // from the usage ledger's live roots and its transcript is reached only by the slow sweep.
    // LAST: the existing candidates keep their priority; Codex never gets it.
    agentType === 'claude' ? s._claudeHookTranscriptPath : '',
  ].map(value => String(value || '').trim()).filter((value, index, all) => value && all.indexOf(value) === index);
  // Prefer a path whose previous batched stat proved it exists. If every candidate is either new
  // or missing, prefer an unverified candidate so a newly-discovered path gets a stat on this tick.
  // A non-empty stale path must not permanently outrank a resolver result.
  return candidates.find(filePath => S._heartbeatTokenFileInfo.get(filePath)?.exists === true)
    || candidates.find(filePath => !S._heartbeatTokenFileInfo.has(filePath))
    || candidates[0]
    || '';
}

// SINGLE builder for the claude/codex heartbeat token memo key. Used by BOTH
// _heartbeatTokenSummaryMemoized (memo read/write) and _refreshHeartbeatRuntimeTruthBatch
// (the "unchanged signature → skip the truth fetch" exclusion) — the two MUST agree, or a
// session wrongly excluded from the batch silently serves stale runtime truth. Do not inline a
// copy of this key shape anywhere.
function _heartbeatTokenMemoKey(s, agentType, jsonlPath) {
  const filePath = _heartbeatTokenPath(s, agentType) || String(jsonlPath || '').trim();
  const fileInfo = filePath ? S._heartbeatTokenFileInfo.get(filePath) : null;
  const fileIdentity = fileInfo && fileInfo.exists
    ? `${Math.max(0, Number(fileInfo.size) || 0)}|${Math.max(0, Number(fileInfo.mtimeMs) || 0)}`
    : 'missing';
  return {
    key: [agentType, filePath, fileIdentity, s.model_id || ''].join('|'),
    filePath,
    fileInfo,
  };
}

function _startHeartbeatTokenDiscovery(snapshot) {
  if (S._heartbeatTokenDiscoveryInFlight) return;
  S._heartbeatTokenDiscoveryInFlight = true;
  Promise.resolve()
    .then(() => _discoverHeartbeatCodexTokenPaths(snapshot))
    .catch((err) => {
      // HANDLE: a detached discovery runs outside any tick's await chain, so its
      // rejection must never become an unhandled rejection. Report at most once
      // per minute through the error sink; the per-session 30/60 s retry map
      // inside _discoverHeartbeatCodexTokenPaths still paces the next attempt.
      const now = Date.now();
      if (now - S._heartbeatTokenDiscoveryReportedAt < _HEARTBEAT_TOKEN_DISCOVERY_REPORT_MS) return;
      S._heartbeatTokenDiscoveryReportedAt = now;
      if (typeof S.errorSink !== 'undefined' && S.errorSink && typeof S.errorSink.report === 'function') {
        S.errorSink.report('heartbeat-token-discovery', err);
      } else {
        // Slice-eval fixtures (tests/main-loop-attribution.test.js,
        // tests/heartbeat-delivery.test.js) run this region without an errorSink.
        console.error('[heartbeat] token discovery failed:', err?.message || err);
      }
    })
    .finally(() => {
      S._heartbeatTokenDiscoveryInFlight = false;
    });
}

async function _discoverHeartbeatCodexTokenPaths(snapshot) {
  if (typeof runCtm._getReadPoolClient !== 'function' || !runCtm._getReadPoolClient()) return;
  const now = Date.now();
  const unresolved = [];
  const captured = new Map();
  for (const session of snapshot) {
    if (_heartbeatAgentType(session) !== 'codex') continue;
    const currentPath = _heartbeatTokenPath(session, 'codex');
    const currentInfo = currentPath ? S._heartbeatTokenFileInfo.get(currentPath) : null;
    if (currentPath && currentInfo?.exists !== false) continue;
    if (now < Number(S._heartbeatTokenDiscoveryRetryAt.get(session.id) || 0)) continue;
    captured.set(session.id, { session, provider: session._providerId, agent: session._claudeSessionId,
      resume: session._providerResumeId, generation: Number(session._launchPlanGeneration || 0), cwd: session.cwd, cmd: session.cmd });
    unresolved.push({
      id: session.id,
      agentSessionId: session._claudeSessionId || '',
      providerResumeId: session._providerResumeId || '',
      cmd: session.cmd || '',
      cwd: session.cwd || '',
      createdAt: session._ctmOriginalCreatedAt || session.createdAt || '',
      knownPaths: [session._tokenJsonlPath, session.jsonlPath, session.rolloutPath, session._jsonlPath].filter(Boolean),
    });
    S._heartbeatTokenDiscoveryRetryAt.set(session.id, now + 30_000);
  }
  if (unresolved.length === 0) return;
  const result = await scheduleRecent._offthreadRead({
    breaker: S._heartbeatTokenDiscoveryBreaker,
    op: 'resolveHeartbeatTokenPaths',
    payload: {
      dbPath: S.dbModule.getDbPath(),
      sessions: unresolved,
      homeDir: S.serverConfig.HOME,
      memdaSessionsDir: S.MEMDA_SESSIONS_DIR,
      memdaProjectEntry: S.memdaTranscript.MEMDA_PROJECT_ENTRY,
    },
    timeoutMs: Math.max(2_000, Number(process.env.CTM_HEARTBEAT_TOKEN_DISCOVERY_TIMEOUT_MS) || 10_000),
    onSuccess: value => value,
    onFail: () => null,
  });
  const byId = new Map((result?.results || []).map(entry => [String(entry?.id || ''), entry]));
  for (const item of unresolved) {
    const session = S.getSession(item.id);
    const fence = captured.get(item.id);
    if (session !== fence.session || session?._providerId !== fence.provider
        || session?._claudeSessionId !== fence.agent || session?._providerResumeId !== fence.resume
        || Number(session?._launchPlanGeneration || 0) !== fence.generation || session?.cwd !== fence.cwd
        || session?.cmd !== fence.cmd) continue;
    const filePath = String(byId.get(item.id)?.path || '').trim();
    if (session && filePath) {
      session._tokenJsonlPath = filePath;
      const oldCache = session._codexRolloutPathCache;
      const threadId = session._claudeSessionId || session._providerResumeId || item.id;
      const alias = session._providerResumeId && session._providerResumeId !== threadId ? session._providerResumeId : '';
      session._codexRolloutPathCache = {
        ...(oldCache?.threadId === threadId && (oldCache.providerResumeId === undefined || oldCache.providerResumeId === alias)
          && oldCache.path === filePath ? oldCache : { historyMode: 'unknown', metadataPresent: false }),
        threadId, providerResumeId: alias,
        path: filePath,
      };
      S._heartbeatTokenMemo.delete(item.id);
      delete session._lightPayloadMemo;
      S._heartbeatTokenDiscoveryRetryAt.delete(item.id);
    } else {
      S._heartbeatTokenDiscoveryRetryAt.set(item.id, now + 60_000);
    }
  }
}

function _observeHeartbeatTranscriptGrowth(session, size, observedAt, transcriptPath) {
  const currentSize = Math.max(0, Number(size) || 0);
  const hadBaseline = typeof session?._lastTranscriptSize === 'number';
  const previousSize = Math.max(0, Number(session?._lastTranscriptSize) || 0);
  if (session) session._lastTranscriptSize = currentSize;
  if (currentSize <= previousSize) return false;
  // Transcript growth is agent evidence whether or not a turn is open (it may open a probable one),
  // but the first sighting of a file is only a baseline.
  if (hadBaseline) {
    S._observeTranscriptGrowth(session, transcriptPath, observedAt);
  }
  if (!session?._activeTurnOpen) return false;
  session._lastTranscriptGrowthAt = observedAt;
  markServer._markServerSessionTurnEvidence(session, observedAt, 'transcript-growth', { ledger: false });
  return true;
}


async function _refreshHeartbeatTokenFileInfo(snapshot) {
  // fire-and-forget. The discovery is a service-class read-pool op with a
  // 10 s timeout; awaiting it made one saturated lane hold the entire heartbeat
  // build. The tick now stats whatever paths the sessions carry RIGHT NOW and the
  // discovery's result is picked up by the next tick.
  _startHeartbeatTokenDiscovery(snapshot);
  const pathSet = new Set();
  for (const session of snapshot) {
    const agentType = _heartbeatAgentType(session);
    const tokenPath = _heartbeatTokenPath(session, agentType);
    if (tokenPath) pathSet.add(tokenPath);
    if (agentType === 'codex' && session?._codexRolloutPathCache?.path) {
      pathSet.add(String(session._codexRolloutPathCache.path));
    }
  }
  const paths = [...pathSet].filter(Boolean);
  const activePaths = new Set(paths);
  for (const filePath of S._heartbeatTokenFileInfo.keys()) {
    if (!activePaths.has(filePath)) S._heartbeatTokenFileInfo.delete(filePath);
  }
  if (paths.length === 0) return;
  const stats = await scheduleRecent._statFilesOffThread(paths, 2_000);
  if (!(stats instanceof Map)) return;
  for (const filePath of paths) {
    const raw = stats.get(filePath);
    if (!raw) continue;
    const exists = raw.exists === true;
    S._heartbeatTokenFileInfo.set(filePath, {
      exists,
      size: exists ? Math.max(0, Number(raw.size) || 0) : 0,
      // A missing sentinel must never retain an older mtime and masquerade as
      // a readable file to session-token-usage's stat-hint fast path.
      mtimeMs: exists ? Math.max(0, Number(raw.mtimeMs) || 0) : 0,
    });
  }
  const observedAt = Date.now();
  for (const session of snapshot) {
    if (_heartbeatAgentType(session) === 'codex') {
      const rolloutPath = _heartbeatTokenPath(session, 'codex') || '';
      const rolloutInfo = S._heartbeatTokenFileInfo.get(rolloutPath);
      if (rolloutInfo?.exists) {
        const prevSize = session._codexRolloutLedgerSize;
        session._codexRolloutLedgerSize = rolloutInfo.size;
        S._observeCodexRollout(session, rolloutPath, prevSize, rolloutInfo.size, observedAt);
      }
    }
    if (_heartbeatAgentType(session) !== 'claude') continue;
    const transcriptPath = _heartbeatTokenPath(session, 'claude');
    const info = transcriptPath ? S._heartbeatTokenFileInfo.get(transcriptPath) : null;
    if (!info?.exists) continue;
    _observeHeartbeatTranscriptGrowth(session, info.size, observedAt, transcriptPath);
    S._maybeObserveTranscriptBoundary(session, transcriptPath, observedAt);
  }
}
async function _latestContextTruthBatchOffThread(ids) {
  if (process.env.CTM_HEARTBEAT_TRUTH_BATCH_OFFLOAD === '0' || ids.length === 0) return null;
  return scheduleRecent._offthreadRead({
    breaker: S._runtimeTruthBatchBreaker,
    op: 'latestContextTruthBatch',
    payload: { dbPath: S.dbModule.getDbPath(), ids },
    timeoutMs: Math.max(1000, Number(process.env.CTM_RUNTIME_TRUTH_BATCH_TIMEOUT_MS) || 5000),
    onSuccess: (res) => {
      const map = new Map();
      const results = (res && res.results) || {};
      for (const id of ids) map.set(id, Object.prototype.hasOwnProperty.call(results, id) ? (results[id] || null) : null);
      return map;
    },
    // Pool failure/timeout: skip this tick entirely — s._lastRuntimeContextTruth stays whatever
    // it was (served as-is by the heartbeatBatch short-circuit above), NEVER computed on main.
    onFail: () => null,
  });
}
async function _refreshHeartbeatRuntimeTruthBatch(snapshot, now) {
  const ids = [];
  for (const s of snapshot) {
    const agentType = _heartbeatAgentType(s);
    if (agentType === 'memda' || agentType === 'dsh') { ids.push(s.id); continue; } // memda always enters the summary path; dsh joins it -- its context truth is an ACP usage_update, not a provider transcript, so the batch must prime it too
    if (agentType !== 'claude' && agentType !== 'codex') continue;
    // Shared memo-key builder (_heartbeatTokenMemoKey — the SAME one the memoized summary uses):
    // on an UNCHANGED transcript signature the memoized summary is served without ever entering
    // _sessionTokenSummary, so no context truth is consulted — skip the fetch (the rule:
    // unchanged signature → zero DB, even off-thread).
    const { key } = _heartbeatTokenMemoKey(s, agentType, s.jsonlPath || '');
    const previous = S._heartbeatTokenMemo.get(s.id);
    if (previous && previous.key === key) {
      // The memo key certified the prior summary, so this tick consults no truth —
      // name it (a generic reason: never replaces a specific one; assignment only, no I/O).
      indexModel._markTokenNoRecordReason(s, 'batch-skip');
      continue;
    }
    ids.push(s.id);
  }
  if (ids.length === 0) return;
  const results = await _latestContextTruthBatchOffThread(ids);
  if (!results) return; // skip tick — previous per-session values are served as-is
  for (const id of ids) {
    const s = S.sessions.get(id);
    if (!s || !results.has(id)) continue;
    const truth = results.get(id);
    s._lastRuntimeContextTruth = truth ? indexModel._shapeRuntimeContextTruth(truth) : null;
    s._lastRuntimeContextTruthFetchedAt = now;
  }
}

// Mark the summary
// handed to the client when the transcript has moved on but we still serve the summary computed
// from the OLD signature. _checkTokenTruthStale stamps the first tick of that episode on
// `s._tokenMismatchSinceMs`; once it has held past the threshold the chip renders the count as
// visibly stale (" · 442k · ?") instead of an exact "100%". Returns a SHALLOW COPY so the shared
// memo / `s._lastTokenSummary` object is NEVER mutated. In-memory fields + flags only.
function _decorateTokenStale(s, summary, agentType) {
  if (!summary || !s) return summary;
  if (s.type === 'memda') return summary;
  const type = agentType || s.agentType || s._providerId;
  if (type !== 'claude' && type !== 'codex') return summary;
  if (!_tokenStaleFlags.boolFlag('CTM_TOKEN_STALE_MARK', true)) return summary; // kill switch (default ON)
  if (!(s._tokenMismatchSinceMs > 0)) return summary;
  const thresholdMs = Math.max(60_000, _tokenStaleFlags.intFlag('CTM_TOKEN_STALE_MS', 120_000) || 120_000);
  if (Date.now() - s._tokenMismatchSinceMs <= thresholdMs) return summary;
  return { ...summary, stale: true, staleSinceMs: s._tokenMismatchSinceMs };
}

// The single
// token-truth-stale check behind every claude/codex exit of _heartbeatTokenSummaryMemoized.
// The 3s heartbeat seed is the ONLY steady-state writer of context_token_usage rows, so when it
// stops landing the chip keeps serving the last good summary with nothing recorded. This reports
// ONE diagnostic per episode: the observed (batched stat) signature vs the signature the SERVED
// summary was computed from. `s._tokenNoRecordReason` (43-index-model.js, set at every no-record
// exit) names the branch. In-memory session fields and the batched stat only — no DB
// read, no stat.
function _checkTokenTruthStale(s, agentType, filePath, fileInfo, summary) {
  if (!s || s.type === 'memda' || (agentType !== 'claude' && agentType !== 'codex')) return summary;
  if (!filePath || !fileInfo || !fileInfo.exists) return summary;
  if (!_tokenStaleFlags.boolFlag('CTM_TOKEN_STALE_DIAGNOSTIC', true)) return _decorateTokenStale(s, summary, agentType); // kill switch (default ON)
  const observedFileSig = indexModel._tokenFileSignature(filePath, {
    stat: { size: fileInfo.size, mtimeMs: fileInfo.mtimeMs },
  });
  if (!observedFileSig) return _decorateTokenStale(s, summary, agentType);
  // An empty served signature counts as a mismatch (we cannot prove this summary is current).
  const servedDiagnostics = summary && summary.diagnostics;
  const servedFileSig = (servedDiagnostics && servedDiagnostics.fileSig)
    || (summary && summary === s._lastTokenSummary ? (s._lastTokenSummaryFileSig || '') : '');
  const nowMs = Date.now();
  if (servedFileSig && servedFileSig === observedFileSig) {
    // Fresh again — close the episode so a later mismatch can report.
    s._tokenMismatchSinceMs = 0;
    s._tokenMismatchServedSig = '';
    s._tokenTruthStaleReported = false;
    return _decorateTokenStale(s, summary, agentType);
  }
  // The clock measures how long the SERVED value has been behind, not how long the two signatures
  // have differed: during a busy turn the transcript moves every tick and each seed lands one tick
  // late, so the signatures rarely match at check time even though fresh rows keep landing. A
  // served signature that advanced restarts the episode.
  if (!s._tokenMismatchSinceMs || s._tokenMismatchServedSig !== servedFileSig) {
    s._tokenMismatchSinceMs = nowMs;
    s._tokenMismatchServedSig = servedFileSig;
    s._tokenTruthStaleReported = false;
  }
  const thresholdMs = Math.max(60_000, _tokenStaleFlags.intFlag('CTM_TOKEN_STALE_DIAGNOSTIC_MS', 120_000) || 120_000);
  const stale = S.runtimeContextTruth.shouldRecordTokenTruthStaleDiagnostic({
    fileBacked: true,
    observedFileSig,
    servedFileSig,
    mismatchSinceMs: s._tokenMismatchSinceMs,
    nowMs,
    thresholdMs,
    alreadyReported: !!s._tokenTruthStaleReported,
  });
  if (stale) {
    s._tokenTruthStaleReported = true;
    wsOutbound.recordSessionDiagnostic(s.id, 'token-truth-stale', {
      agentType,
      branch: s._tokenNoRecordReason || 'unknown',
      branchAtMs: s._tokenNoRecordAtMs || 0,
      detail: s._tokenNoRecordDetail || '',
      observedFileSig,
      servedFileSig,
      servedCreatedAtMs: (servedDiagnostics && servedDiagnostics.runtimeTruthCreatedAtMs) || 0,
      ageMs: Math.max(0, nowMs - (Number(s._tokenMismatchSinceMs) || nowMs)),
      tokenPath: filePath,
    });
  }
  return _decorateTokenStale(s, summary, agentType);
}

function _heartbeatTokenSummaryMemoized(s, agentType, jsonlPath) {
  if (agentType === 'memda' || agentType === 'dsh') { // Dsh takes the same bypass -- its context truth comes from ACP usage_update, so there is no provider-transcript signature to memoize on
    // Memda's summary owns a TTL refresh scheduler. Always enter it; the
    // heartbeat memo may reuse the returned value but must never suppress the
    // scheduling side effect.
    const summary = indexModel._sessionTokenSummary(s, agentType, jsonlPath, { fileOnly: true, heartbeatBatch: true });
    const key = [
      agentType,
      Math.max(0, Number(s._memdaTranscriptFileSize) || 0),
      Math.max(0, Number(s._memdaTranscriptRevision) || 0),
      s.model_id || '',
    ].join('|');
    const previous = S._heartbeatTokenMemo.get(s.id);
    if (previous && previous.key === key && indexModel._sameTokenSummarySignature(previous.summary, summary)) {
      return previous.summary;
    }
    S._heartbeatTokenMemo.set(s.id, { key, summary });
    return summary;
  }

  // Key comes from the SHARED builder — see _heartbeatTokenMemoKey (the unchanged-signature batch exclusion
  // check must always agree with this memo's key or it silently serves stale runtime truth).
  const { key, filePath, fileInfo } = _heartbeatTokenMemoKey(s, agentType, jsonlPath);
  // Every claude/codex exit goes through ONE check-and-return, so a memo hit that serves a stale
  // summary is audited exactly like a fresh seed that failed.
  const serve = (summary) => _checkTokenTruthStale(s, agentType, filePath, fileInfo, summary);
  const previous = S._heartbeatTokenMemo.get(s.id);
  if (previous && previous.key === key) {
    indexModel._markTokenNoRecordReason(s, 'memo-certified'); // memo hit: key certified the served summary
    return serve(previous.summary);
  }
  if (!fileInfo || !fileInfo.exists) {
    const summary = s._lastTokenSummary || previous?.summary || null;
    S._heartbeatTokenMemo.set(s.id, { key, summary });
    return serve(summary);
  }
  const observedFileSig = indexModel._tokenFileSignature(filePath, {
    stat: { size: fileInfo.size, mtimeMs: fileInfo.mtimeMs },
  });
  // An asynchronous worker may have completed after the previous heartbeat. Certify the new memo
  // key only when the remembered summary was computed from this exact observed file signature.
  if (observedFileSig && s._lastTokenSummary && s._lastTokenSummaryFileSig === observedFileSig) {
    S._heartbeatTokenMemo.set(s.id, { key, summary: s._lastTokenSummary });
    return serve(s._lastTokenSummary);
  }
  const summary = indexModel._sessionTokenSummary(s, agentType, filePath, {
    fileOnly: true,
    heartbeatBatch: true,
    lightweight: true,
    offThreadOnly: true,
    stat: { size: fileInfo.size, mtimeMs: fileInfo.mtimeMs },
  });
  // Stale-while-revalidate may serve the prior summary, but it must retain the prior memo key.
  // Advancing to `key` here would certify old data under a new transcript signature and suppress
  // every retry after a skipped/failed worker request.
  if (observedFileSig && s._lastTokenSummaryFileSig === observedFileSig) {
    S._heartbeatTokenMemo.set(s.id, { key, summary });
  }
  return serve(summary);
}


function _heartbeatProjection(s, now, stagedMemo) {
  const id = s.id;
  S._statusLedgerTick(s, now);
  const { status: liveStatus, reason: liveStatusReason, verdict: ledgerVerdict } = markServer._standupLiveStatusWithReasonForSession(s, now);
  if (!liveStatus) {
    stagedMemo.set(id, null);
    return null;
  }
  const waitingForInput = completeRestore._isServerWaitingForInput(id, s, now);
  const ptyActivity = markServer._serverObservedTimeMs(s.lastPtyActivity, now, s, 'lastPtyActivity', 'session-activity-heartbeat');
  const lastActivity = markServer._serverObservedTimeMs(s.lastActivity, now, s, 'lastActivity', 'session-activity-heartbeat');
  const createdAt = markServer._serverObservedTimeMs(s.createdAt, now, s, 'createdAt', 'session-activity-heartbeat');
  const stallProjection = ledgerVerdict && ledgerVerdict.status === 'stalled'
    ? { stalled: true, stalledAt: ledgerVerdict.since, stalledQuietMs: ledgerVerdict.evidenceAges.agentEvidence || 0 }
    : null;
  const activeTurnOpen = !!stallProjection
    || (ledgerVerdict ? !!(ledgerVerdict.turn && ledgerVerdict.turn.open) : markServer._sessionHasOpenTurn(s, now));
  const activeTurnStartedAt = markServer._activeTurnObservedMs(s._activeTurnStartedAt, now, s, 'activeTurnStartedAt');
  const activeTurnLastEvidenceAt = markServer._activeTurnObservedMs(s._activeTurnLastEvidenceAt, now, s, 'activeTurnLastEvidenceAt');
  const restoreInterrupted = completeRestore._isRestoreInterruptedSession(s);
  const phaseProjection = markServer._sessionPhaseProjection(s, now, liveStatus, liveStatusReason);
  const agentType = _heartbeatAgentType(s);
  const projection = {
    id,
    ts: ptyActivity || lastActivity || createdAt || null,
    state: liveStatus === 'running' ? 'active' : liveStatus,
    status: liveStatus,
    statusReason: liveStatusReason,
    status_reason: liveStatusReason,
    phase: phaseProjection ? phaseProjection.phase : undefined,
    phaseCls: phaseProjection ? phaseProjection.cls : undefined,
    phaseSource: phaseProjection ? phaseProjection.source : undefined,
    phaseConfidence: phaseProjection ? phaseProjection.confidence : undefined,
    phaseReason: phaseProjection ? phaseProjection.reason : undefined,
    looping: phaseProjection ? phaseProjection.looping : undefined,
    loopingUntil: phaseProjection ? phaseProjection.loopingUntil : undefined,
    backgroundWork: (ledgerVerdict && ledgerVerdict.background) || null,
    activeTurnOpen,
    active_turn_open: activeTurnOpen,
    activeTurnStartedAt: activeTurnStartedAt || null,
    active_turn_started_at: activeTurnStartedAt || null,
    activeTurnLastEvidenceAt: activeTurnLastEvidenceAt || null,
    active_turn_last_evidence_at: activeTurnLastEvidenceAt || null,
    activeTurnSource: s._activeTurnSource || '',
    active_turn_source: s._activeTurnSource || '',
    // Ledger truth: stable fields ride the signature; verdictAt/evidenceAges change every
    // tick and are attached to the payload only so an unchanged verdict still dedupes.
    leaseUntil: ledgerVerdict ? ledgerVerdict.leaseUntil || 0 : undefined,
    lastAgentOutputAt: ledgerVerdict ? ledgerVerdict.lastAgentOutputAt || null : undefined,
    turnSource: ledgerVerdict ? (ledgerVerdict.turn ? ledgerVerdict.turn.source : '') : undefined,
    stalled: !!stallProjection,
    stalledAt: stallProjection?.stalledAt || null,
    stalledQuietMs: stallProjection?.stalledQuietMs || 0,
    restoreInterrupted,
    restore_interrupted: restoreInterrupted,
    restoreInterruption: restoreInterrupted ? (s._restoreInterruption || null) : null,
    restore_interruption: restoreInterrupted ? (s._restoreInterruption || null) : null,
    waitingForInput,
    waitingForInputAt: waitingForInput && s._waitingForInputAt ? s._waitingForInputAt : null,
    waitingReason: waitingForInput ? (s._waitingForInputReason || '') : '',
    wait: S.waitProjection({
      waitingForInput,
      waitingReason: waitingForInput ? (s._waitingForInputReason || '') : '',
      waitingMessage: s._waitingForInputMessage || '',
      waitingForInputAt: waitingForInput && s._waitingForInputAt ? s._waitingForInputAt : null,
      waitingLiveConfirmed: s._waitingForInputLiveConfirmed ?? null,
      restoreInterrupted,
      approvalAttention: S._approvalAttentionFrame(s.id),
    }),
    tokens: _heartbeatTokenSummaryMemoized(s, agentType, s.jsonlPath || ''),
  };
  const signature = JSON.stringify(projection);
  const previous = S._heartbeatProjectionMemo.get(id);
  const payload = { ...projection, statusTimestamp: now };
  if (ledgerVerdict) {
    payload.verdictAt = ledgerVerdict.verdictAt;
    payload.evidenceAges = ledgerVerdict.evidenceAges;
  }
  stagedMemo.set(id, { signature, payload });
  if (signature === previous?.signature) return null;
  return payload;
}

function _commitHeartbeatProjectionMemo(stagedMemo, snapshotIds) {
  if (snapshotIds) {
    for (const id of S._heartbeatProjectionMemo.keys()) {
      if (!snapshotIds.has(id)) S._heartbeatProjectionMemo.delete(id);
    }
  }
  for (const [id, entry] of stagedMemo) {
    if (entry) S._heartbeatProjectionMemo.set(id, entry);
    else S._heartbeatProjectionMemo.delete(id);
  }
}

function _heartbeatClientDeliveryState(client) {
  let state = S._heartbeatClientDelivery.get(client);
  if (!state) {
    state = { signatures: new Map(), lastKeepaliveAt: 0, lastMobileDeliveryAt: 0 }; // mobile-surface clients are served at most once per MOBILE_ACTIVITY_INTERVAL_MS
    S._heartbeatClientDelivery.set(client, state);
  }
  return state;
}

function _heartbeatDeliveryPlan(client, stagedMemo, snapshotIds, now) {
  // A row whose committed signature equals
  // the staged one contributes NOTHING to `rows` — the removed per-row keepalive re-send pushed most
  // of a full row for every converged row on each keepalive-due tick, far more than the small
  // `keepaliveFrame(now)` that carries the same liveness. Staleness is per
  // CONNECTION (public/js/session-phase.js STALE_FRAME_MS, any frame counts), so the frame below —
  // metadataOnly, one per client — is what keeps every row fresh. Changed and never-delivered rows
  // still arrive as their full payload.
  const state = _heartbeatClientDeliveryState(client); // A mobile-surface client is served at most once per MOBILE_ACTIVITY_INTERVAL_MS — nothing is sent and NO signature is committed, so the next eligible tick sends the newest projection of every row that changed since ("newest wins" falls out of the signature map). Desktop plans are unchanged.
  if (client.clientBuild?.surface === 'mobile' && (now - state.lastMobileDeliveryAt) < S._tunnelLaneGovernor.MOBILE_ACTIVITY_INTERVAL_MS) return { client, state, rows: [], deliveredSignatures: [], snapshotIds, metadataOnly: false, refreshesAllLiveness: false };
  const keepaliveDue = (now - state.lastKeepaliveAt) >= _HEARTBEAT_KEEPALIVE_MS;
  const rows = [];
  const deliveredSignatures = [];
  let activeCount = 0;
  for (const [id, entry] of stagedMemo) {
    if (!entry) continue;
    activeCount += 1;
    if (state.signatures.get(id) !== entry.signature) {
      rows.push(entry.payload);
      deliveredSignatures.push([id, entry.signature]);
    }
  }
  return {
    client,
    state,
    rows,
    deliveredSignatures,
    snapshotIds,
    metadataOnly: rows.length === 0 && keepaliveDue,
    refreshesAllLiveness: activeCount > 0 && rows.length === activeCount,
  };
}

function _sendHeartbeatToClient(client, payload) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout = null;
    let detachSocketListeners = () => {};
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      detachSocketListeners();
      if (err) reject(err);
      else resolve();
    };
    const socketFailure = (kind, err) => {
      const failure = err instanceof Error ? err : new Error(`heartbeat socket ${kind}`);
      if (!failure.code) failure.code = `CTM_HEARTBEAT_SOCKET_${kind.toUpperCase()}`;
      done(failure);
    };
    const onClose = () => socketFailure('close');
    const onError = err => socketFailure('error', err);
    if (typeof client.once === 'function') {
      client.once('close', onClose);
      client.once('error', onError);
      detachSocketListeners = () => {
        const remove = typeof client.off === 'function'
          ? client.off.bind(client)
          : (typeof client.removeListener === 'function' ? client.removeListener.bind(client) : null);
        if (!remove) return;
        remove('close', onClose);
        remove('error', onError);
      };
    } else if (typeof client.addEventListener === 'function') {
      client.addEventListener('close', onClose, { once: true });
      client.addEventListener('error', onError, { once: true });
      detachSocketListeners = () => {
        client.removeEventListener?.('close', onClose);
        client.removeEventListener?.('error', onError);
      };
    }
    timeout = setTimeout(() => {
      const err = new Error(`heartbeat send callback timed out after ${_HEARTBEAT_SEND_TIMEOUT_MS}ms`);
      err.code = 'CTM_HEARTBEAT_SEND_TIMEOUT';
      done(err);
    }, _HEARTBEAT_SEND_TIMEOUT_MS);
    timeout.unref?.();
    try { wsOutbound._wsSend(client, payload, { class: 'stream', channel: 'heartbeat', callback: done }); }
    catch (err) { done(err); }
  });
}

async function _deliverHeartbeat(stagedMemo, snapshotIds, now) {
  // The server keeps no whole-window hidden mirror, so every open socket is heartbeat-eligible.
  const clients = [...S.wss.clients].filter(client => client.readyState === 1);
  if (clients.length === 0) return null;
  const plans = clients.map(client => _heartbeatDeliveryPlan(client, stagedMemo, snapshotIds, now));
  const deliveries = plans.map(plan => {
    if (plan.rows.length === 0 && !plan.metadataOnly) return Promise.resolve({ plan, sent: false });
    if (plan.rows.length === 0) return _sendHeartbeatToClient(plan.client, S.statusRuntime.keepaliveFrame(now)).then(() => ({ plan, sent: true }));
    return runCtm._runReadPoolOp('serializeHeartbeatDelta', {
      rows: plan.rows,
      now,
      metadataOnly: plan.metadataOnly,
    }, {
      timeoutMs: 2000,
      telemetryReason: 'heartbeat-delta',
    }).then((result) => {
      if (!Buffer.isBuffer(result?.__resultBuffer)) throw new Error('heartbeat worker returned no byte buffer');
      // ws sends a Buffer as a BINARY frame, but the client protocol is JSON text —
      // ws.onmessage JSON.parses e.data directly, so a binary session-activity frame throws
      // ("[object Blob]" is not valid JSON) on every heartbeat and the session list never
      // converges. Decode at the send boundary: the serialize still ran off-main; this is one
      // cheap utf8 decode of an already-small payload.
      return _sendHeartbeatToClient(plan.client, result.__resultBuffer.toString('utf8'));
    }).then(() => ({ plan, sent: true }));
  });

  // Do not release the heartbeat's in-flight guard on the first rejection. A
  // delayed send may still own the payload, and starting another wave would
  // duplicate delivery and race projection-commit state.
  const settled = await Promise.allSettled(deliveries);
  const failed = [];
  let sentCount = 0;
  for (let index = 0; index < settled.length; index += 1) {
    const result = settled[index];
    if (result.status === 'rejected') {
      failed.push({ client: plans[index].client, reason: result.reason });
      continue;
    }
    const { plan, sent } = result.value;
    if (plan.snapshotIds) {
      for (const id of plan.state.signatures.keys()) {
        if (!plan.snapshotIds.has(id)) plan.state.signatures.delete(id);
      }
    }
    for (const [id, entry] of stagedMemo) {
      if (!entry) plan.state.signatures.delete(id);
    }
    if (!sent) continue;
    sentCount += 1;
    for (const [id, signature] of plan.deliveredSignatures) {
      plan.state.signatures.set(id, signature);
    }
    if (plan.metadataOnly || plan.refreshesAllLiveness) plan.state.lastKeepaliveAt = now; if (plan.client.clientBuild?.surface === 'mobile') plan.state.lastMobileDeliveryAt = now; // A mobile client was just served (or keepalive'd) — its next eligible tick is MOBILE_ACTIVITY_INTERVAL_MS away
  }
  if (failed.length > 0 && (now - S._heartbeatDeliveryFailureLoggedAt) >= _HEARTBEAT_DELIVERY_FAILURE_LOG_MS) {
    S._heartbeatDeliveryFailureLoggedAt = now;
    const cause = failed[0].reason?.message || String(failed[0].reason);
    console.error(`[heartbeat] delivery failed for ${failed.length} client(s) (${sentCount} sent): ${cause}`);
  }
  return { sentAny: sentCount > 0, sentCount, failed };
}
function _maybeReportCtxWindowCensus(snapshot) {
  if (S._ctxWindowCensusReported) return;
  const claudeSessions = snapshot.filter((s) => _heartbeatAgentType(s) === 'claude');
  if (claudeSessions.length === 0) return;
  if (!claudeSessions.some((s) => s._lastTokenSummary != null)) return; // still all-pending — wait for a real tick
  S._ctxWindowCensusReported = true;
  const entries = claudeSessions.map((s) => (s._lastTokenSummary ? s._lastTokenSummary.windowSource : null));
  console.log(S.formatCtxWindowCensus(S.tallyCtxWindowCensus(entries)));
}

function _runLiveStatusHeartbeat() {
  if (S.wss.clients.size === 0) {
    S._broadcastPayload.reset();
    if (S._peerCatalogPayload) S._peerCatalogPayload.reset(); // BOTH streams reset
    S._statusBindings.timeDrivenTick(S.sessions.values(), Date.now()); // Lease expiry, stall and unknown->idle need no browser
    S._heartbeatProjectionMemo.clear();
    S._heartbeatDirtyQueue.invalidateAll();
    return;
  }
  // The retained retry is partitioned too — a browser's pending inventory must
  // never be retried to a peer (it would carry the merged fleet rows), and a peer's pending frame
  // must never be retried to a browser.
  const retained = _partitionSessionClients();
  void S._broadcastPayload.retryRetained(retained.browser);
  if (S._peerCatalogPayload) void S._peerCatalogPayload.retryRetained(retained.peer);
  if (S._heartbeatBuildInFlight) {
    S._heartbeatBuildPending = true;
    return;
  }
  S._heartbeatBuildInFlight = true;
  const now = Date.now();
  S._statusBindings.timeDrivenTick(S.sessions.values(), now);
  const batch = S._heartbeatDirtyQueue.takeBatch({
    all: () => S.sessions.keys(),
    has: (id) => S.sessions.has(id),
  });
  const snapshot = batch.ids.map((id) => S.sessions.get(id)).filter(Boolean);
  const snapshotIds = batch.allIds;
  if (snapshotIds) {
    for (const id of S._heartbeatTokenMemo.keys()) {
      if (!snapshotIds.has(id)) S._heartbeatTokenMemo.delete(id);
    }
    for (const id of S._heartbeatTokenDiscoveryRetryAt.keys()) {
      if (!snapshotIds.has(id)) S._heartbeatTokenDiscoveryRetryAt.delete(id);
    }
  }
  const stagedMemo = new Map();
  _refreshHeartbeatTokenFileInfo(snapshot)
    .then(() => _refreshHeartbeatRuntimeTruthBatch(snapshot, now))
    .then(() => markServer._refreshMemdaPendingPermissionsOffThread(snapshot))
    .then(() => S.buildSlicedPayloads(
      snapshot,
      s => _heartbeatProjection(s, now, stagedMemo),
      {
        sliceMs: S._BROADCAST_BUILD_SLICE_MS,
        runSlice: fn => S._perfTracker.runSyncProbed('heartbeat:live-status', fn,
          { context: () => ({ sessions: S.sessions.size }) }),
      },
    )).then((rows) => {
    // Force all builders to complete before planning per-client delivery. The
    // rows array itself is intentionally not used here: each client's ledger is
    // the authority for full projection vs keepalive vs no-op delivery.
    void rows;
    _maybeReportCtxWindowCensus(snapshot);
    // per-client settle: commit the projection unless EVERY client failed.
    // A client that timed out keeps its old ledger, so the next tick re-sends it
    // the rows it is missing — losing one client's frame no longer discards every
    // other client's tick.
    return _deliverHeartbeat(stagedMemo, snapshotIds, now).then((delivery) => {
      if (!delivery) return; // no open client: nothing staged, nothing to requeue
      if (delivery.failed.length > 0 && !delivery.sentAny) {
        S._heartbeatDirtyQueue.requeue(batch.ids);
        return;
      }
      _commitHeartbeatProjectionMemo(stagedMemo, snapshotIds);
    });
  }).catch((err) => {
    S._heartbeatDirtyQueue.requeue(batch.ids);
    // Build/serialization failures still discard the tick: nothing was delivered,
    // so the batch must be rebuilt. Per-client send failures are settled inside
    // _deliverHeartbeat and never reach here.
    console.error('[heartbeat] sliced build failed:', err?.message || err);
  }).finally(() => {
    S._heartbeatBuildInFlight = false;
    if (S._heartbeatBuildPending) {
      S._heartbeatBuildPending = false;
      setImmediate(_runLiveStatusHeartbeat);
    }
  });
}
exports._backgroundMemoSig = _backgroundMemoSig;
exports._lightweightSessionPayloadMemoized = _lightweightSessionPayloadMemoized;
exports._doBroadcastSessionList = _doBroadcastSessionList;
exports._finishBroadcast = _finishBroadcast;
exports._maybePrewarmRestoreBroadcastPayloadCaches = _maybePrewarmRestoreBroadcastPayloadCaches;
exports._broadcastRestoreSessionList = _broadcastRestoreSessionList;
exports.broadcastSessionList = broadcastSessionList;
exports._markHeartbeatDirty = _markHeartbeatDirty;
exports._heartbeatAgentType = _heartbeatAgentType;
exports._heartbeatTokenPath = _heartbeatTokenPath;
exports._heartbeatTokenMemoKey = _heartbeatTokenMemoKey;
exports._startHeartbeatTokenDiscovery = _startHeartbeatTokenDiscovery;
exports._discoverHeartbeatCodexTokenPaths = _discoverHeartbeatCodexTokenPaths;
exports._observeHeartbeatTranscriptGrowth = _observeHeartbeatTranscriptGrowth;
exports._refreshHeartbeatTokenFileInfo = _refreshHeartbeatTokenFileInfo;
exports._latestContextTruthBatchOffThread = _latestContextTruthBatchOffThread;
exports._refreshHeartbeatRuntimeTruthBatch = _refreshHeartbeatRuntimeTruthBatch;
exports._decorateTokenStale = _decorateTokenStale;
exports._checkTokenTruthStale = _checkTokenTruthStale;
exports._heartbeatTokenSummaryMemoized = _heartbeatTokenSummaryMemoized;
exports._heartbeatProjection = _heartbeatProjection;
exports._commitHeartbeatProjectionMemo = _commitHeartbeatProjectionMemo;
exports._heartbeatClientDeliveryState = _heartbeatClientDeliveryState;
exports._heartbeatDeliveryPlan = _heartbeatDeliveryPlan;
exports._sendHeartbeatToClient = _sendHeartbeatToClient;
exports._deliverHeartbeat = _deliverHeartbeat;
exports._maybeReportCtxWindowCensus = _maybeReportCtxWindowCensus;
exports._runLiveStatusHeartbeat = _runLiveStatusHeartbeat;
