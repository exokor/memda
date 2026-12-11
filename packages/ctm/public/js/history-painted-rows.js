'use strict';

// The client's store of PAINTED rows -- rows the terminal itself painted,
// recorded by the session host when they left the top of the screen, addressed by a document index inside an epoch.
// One store per session, keyed by (epoch, index). The host says when rows the store may hold changed meaning (a new `epoch` after a
// rebase: every row goes) or changed content (a higher `revision`, with `revisedFrom` = the lowest changed index: every row from there
// goes; without it, every row goes). Filled by the `painted` field of every content frame (whether or not the
// reader is open; the frame's write callback calls noteFrame through the `onPainted` hook of _stateSyncFrameDeps) and by
// GET /api/session/:id/painted-rows (fetch below). At most MAX_ROWS rows are kept (the oldest are dropped), the rows are
// cleared when the epoch changes and by drop() (park, session close). Nothing here is ever written into an xterm buffer.
//
// UMD like history-scroller.js: global `HistoryPaintedRows`, module.exports under node. The reader is reached through
// globals only (TerminalHistoryViewport.get, HistoryScroller.commitPainted), so a node test without them is a plain store.
(function initHistoryPaintedRows(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryPaintedRows = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryPaintedRows() {
  // The join by proof (findJoin and its helpers) lives in row-join.js, shared with the session host's recorder.
  const RowJoin = (typeof globalThis !== 'undefined' && globalThis.RowJoin) || (typeof require === 'function' ? require('./row-join') : null);
  const { findJoin, stripForCompare, runKeys, RUN_ROWS, RUN_NONBLANK, RUN_MIN_CHARS } = RowJoin;
  const MAX_ROWS = 2000;
  const stores = new Map(); // sessionId -> { epoch, revision, state: {epoch,top,pinned,floor,revision,breaks}|null, rows: Map<index,string>, low: lower bound of the indexes stored, keep: the reader's pinned [from,to) or null }

  function idOf(session) {
    const id = session && (session.id != null ? session.id : session._id);
    return id == null ? '' : String(id);
  }

  // The continuous reader open for `id`, or null. Lookups are lazy and global-only: no require, so no import cycle.
  function readerOf(id) {
    const hv = typeof globalThis !== 'undefined' ? globalThis.TerminalHistoryViewport : null;
    const c = hv && typeof hv.get === 'function' ? hv.get(id) : null;
    return c && c.active && c._continuousSegment && c._hs ? c : null;
  }
  function notify(id) {
    const c = readerOf(id);
    const hs = typeof globalThis !== 'undefined' ? globalThis.HistoryScroller : null;
    if (c && hs && typeof hs.commitPainted === 'function') hs.commitPainted(c);
  }

  // Rows below `top - MAX_ROWS` and below `floor` can never be shown or served again (indexes are safe integers of any sign).
  // Except inside the reader's keep range -- a window in an old part of a big painted region
  // is fetched, stored and would otherwise be trimmed away in the same call, leaving a hole the scheduler re-asks for forever.
  function trim(store) {
    const state = store.state;
    if (!state || store.rows.size === 0) return;
    const keepFrom = Math.max(state.top - MAX_ROWS, state.floor);
    if (store.low >= keepFrom) return;
    const held = (i) => !(store.keep && i >= store.keep.from && i < store.keep.to);
    if (keepFrom - store.low <= store.rows.size) for (let i = store.low; i < keepFrom; i += 1) { if (held(i)) store.rows.delete(i); }
    else for (const index of Array.from(store.rows.keys())) if (index < keepFrom && held(index)) store.rows.delete(index);
    store.low = Infinity; // the smallest key left (a pin can leave rows below keepFrom; Infinity when the store is empty)
    for (const index of store.rows.keys()) if (index < store.low) store.low = index;
  }

  // The row window the open reader needs ([from, to), ~5 live screens). Rows inside it are
  // never trimmed, so a window in an old part of a big painted region can hold on to what it fetched. A bad range (or no store)
  // clears the pin -- a reader that stopped asking must not keep the store alive.
  function keepRows(sessionId, from, to) {
    const store = stores.get(String(sessionId));
    if (!store) return false;
    store.keep = Number.isSafeInteger(from) && Number.isSafeInteger(to) && from < to ? { from, to } : null;
    return true;
  }

  // Forget every row with index >= `index` (a revision changed what the host holds there; the rows are fetched again).
  function dropFrom(store, index) {
    for (const key of Array.from(store.rows.keys())) if (key >= index) store.rows.delete(key);
    if (store.rows.size === 0) store.low = Infinity;
  }

  function clearRows(store) { store.rows.clear(); store.low = Infinity; }

  function putRows(store, from, rows) {
    for (let i = 0; i < rows.length; i += 1) {
      const index = from + i;
      store.rows.set(index, String(rows[i]));
      if (index < store.low) store.low = index;
    }
  }

  // Clock-free tests: the recorder's sample counter and the samples it is holding uncommitted travel next to
  // `revision` on the frame's painted field, so a test waits on them instead of sleeping a window. `samples` is the recorder's
  // monotone observe count (it moves on EVERY sample, including one that changes nothing). The frame carries the recorder's `hold`
  // descriptor ({ kind, rows, top }: the samples it rejected and did not commit, null when it holds none -- the same fact as the
  // recorder's boolean `held`, which does not travel on the wire); this store publishes it as `held`, its one store, so `held` here
  // is unambiguously the descriptor. An older host (and today's /painted-rows route) sends neither: both read as null.
  function observedOf(painted) {
    const samples = Number.isSafeInteger(painted.samples) && painted.samples >= 0 ? painted.samples : null;
    const h = painted.hold;
    const held = h && typeof h === 'object'
      ? { kind: typeof h.kind === 'string' ? h.kind : null, rows: Number.isSafeInteger(h.rows) && h.rows >= 0 ? h.rows : 0, top: Number.isSafeInteger(h.top) ? h.top : null }
      : null;
    return { samples, held };
  }

  // `painted`: the validated frame field { epoch, top, pinned, floor, revision, breaks[, revisedFrom][, from, rows] }, or null (an older
  // host, a normal-buffer surface: no painted state; the rows already held stay until a state with another epoch or revision arrives).
  function noteFrame(session, painted) {
    const id = idOf(session);
    if (!id) return false;
    let store = stores.get(id);
    if (!painted) {
      if (store) store.state = null;
    } else {
      const revision = Number.isSafeInteger(painted.revision) ? painted.revision : 0;
      if (!store) { store = { epoch: painted.epoch, revision, state: null, rows: new Map(), low: Infinity, keep: null }; stores.set(id, store); }
      if (store.epoch !== painted.epoch) { clearRows(store); store.epoch = painted.epoch; }
      else if (revision < store.revision) clearRows(store); // the host's counter restarted: nothing held is comparable
      else if (painted.revisedFrom !== undefined) dropFrom(store, painted.revisedFrom);
      else if (revision > store.revision) clearRows(store); // a keyframe or a missed delta: the rows revised are unknown
      store.revision = revision;
      store.state = { epoch: painted.epoch, top: painted.top, pinned: painted.pinned, floor: painted.floor, revision, breaks: painted.breaks || [], below: Number.isSafeInteger(painted.below) && painted.below > 0 ? painted.below : 0, ...observedOf(painted) }; // Rows the app holds below its screen; an older host sends none, and that is 0
      if (Array.isArray(painted.rows) && Number.isSafeInteger(painted.from)) putRows(store, painted.from, painted.rows);
      trim(store);
    }
    notify(id);
    return true;
  }

  function stateOf(sessionId) {
    const store = stores.get(String(sessionId));
    const st = store && store.state;
    return st ? { epoch: st.epoch, top: st.top, pinned: st.pinned, floor: st.floor, revision: st.revision, breaks: st.breaks.map((b) => ({ at: b.at, reason: b.reason })), below: Number.isSafeInteger(st.below) ? st.below : 0, samples: Number.isSafeInteger(st.samples) && st.samples >= 0 ? st.samples : null, held: st.held || null } : null;
  }

  // Rows [from, to) as stored; `undefined` where a row is not resident.
  function rowsOf(sessionId, from, to) {
    const store = stores.get(String(sessionId));
    const out = [];
    for (let i = from; i < to; i += 1) out.push(store ? store.rows.get(i) : undefined);
    return out;
  }

  // The lowest index i such that every row in [i, top) is resident (top when the newest row is not).
  function contiguousFrom(sessionId) {
    const store = stores.get(String(sessionId));
    if (!store || !store.state) return 0;
    let i = store.state.top;
    while (i > store.state.floor && store.rows.has(i - 1)) i -= 1;
    return i;
  }

  // [{ from, count }]: the non-resident indices inside [max(from, floor), min(to, top)), as runs.
  function holes(sessionId, from, to) {
    const store = stores.get(String(sessionId));
    if (!store || !store.state) return [];
    const lo = Math.max(Math.floor(from), store.state.floor);
    const hi = Math.min(Math.floor(to), store.state.top);
    const out = [];
    let run = null;
    for (let i = lo; i < hi; i += 1) {
      if (store.rows.has(i)) { run = null; continue; }
      if (run) run.count += 1; else { run = { from: i, count: 1 }; out.push(run); }
    }
    return out;
  }

  // GET the route for [from, from + count) of the CURRENT epoch (count <= 500), store what it answers and tell the reader.
  // Same conventions as the seam's history-window fetch: same-origin credentials, one AbortController per request, tracked on
  // the controller (`c._paintedInFlight`, and `c._aborters` so its exit cancels it too). A response for another epoch, or for an older
  // revision than the store holds, stores nothing; a response for a newer revision is a revision frame (the rows it changed are dropped
  // first: from its `revisedFrom` when it is exactly one revision ahead, else all), then its rows are stored. -> { ok, epoch, from, count }.
  async function fetchRows(c, from, count) {
    const id = c && c.sessionId != null ? String(c.sessionId) : '';
    const store = stores.get(id);
    if (!id || !store || !store.state) return { ok: false, count: 0, from };
    const epoch = store.state.epoch;
    const aborter = typeof AbortController === 'function' ? new AbortController() : null;
    const inflight = c._paintedInFlight || (c._paintedInFlight = new Map());
    const entry = { from, to: from + count };
    if (aborter) { inflight.set(aborter, entry); if (c._aborters) c._aborters.add(aborter); }
    try {
      const url = '/api/session/' + encodeURIComponent(id) + '/painted-rows?epoch=' + epoch + '&from=' + from + '&count=' + Math.min(500, Math.max(1, count));
      const res = await fetch(url, { credentials: 'same-origin', signal: aborter && aborter.signal });
      const body = await res.json().catch(() => null /* expected: a non-JSON answer is handled as a refusal below */);
      const now = stores.get(id);
      if (!body || body.ok !== true || !now || !now.state || body.epoch !== now.state.epoch || body.epoch !== epoch || !Array.isArray(body.rows)
        || !Number.isSafeInteger(body.revision) || body.revision < now.revision) return { ok: false, epoch: body && body.epoch, from, count: 0 };
      let changed = body.rows.length > 0;
      if (body.revision > now.revision) {
        if (body.revision === now.revision + 1 && Number.isSafeInteger(body.revisedFrom)) dropFrom(now, body.revisedFrom); else clearRows(now);
        now.revision = body.revision;
        now.state = { ...now.state, revision: body.revision };
        changed = true;
      }
      if (body.rows.length) { putRows(now, Number(body.from), body.rows); trim(now); }
      if (changed) notify(id);
      return { ok: true, epoch: body.epoch, from: Number(body.from), count: body.rows.length };
    } catch (err) {
      if (aborter && aborter.signal.aborted) return { ok: false, aborted: true, from, count: 0 }; // exit or eviction mid-flight: not a failure
      return { ok: false, error: err, from, count: 0 }; // REPORT: the caller sees the failure; the hole stays a hole and is asked for again
    } finally {
      if (aborter) { inflight.delete(aborter); if (c._aborters) c._aborters.delete(aborter); }
    }
  }

  // Cancel every request of one reader (exit / reset). The reader is gone, so is its keep range.
  function abort(c) {
    const store = stores.get(c && c.sessionId != null ? String(c.sessionId) : '');
    if (store) store.keep = null;
    const inflight = c && c._paintedInFlight;
    if (!inflight) return 0;
    let n = 0;
    for (const aborter of Array.from(inflight.keys())) { try { aborter.abort(); n += 1; } catch { /* expected: already settled */ } }
    inflight.clear();
    return n;
  }

  function drop(sessionId) { return stores.delete(String(sessionId)); }

  return Object.freeze({ MAX_ROWS, noteFrame, stateOf, rowsOf, contiguousFrom, holes, keep: keepRows, fetch: fetchRows, abort, drop, findJoin, stripForCompare, runKeys, RUN_ROWS, RUN_NONBLANK, RUN_MIN_CHARS });
});
