'use strict';
//@provides: CTMSessionListDelta
// The session-list DELTA
// consumer — the one pure core of the delta mechanism, shared by the desktop page and (through
// lib/session-list-delta.js) by the hub's peer-link handler. Nothing here is duplicated on either
// side: the server module re-exports `applyDelta`/`rowIdKey` from this file rather than restating
// the reconstruction rules, and the browser keeps its own cursor in the same shape the wire uses.
//
// Contract: a consumer applies a delta only on top of the EXACT base its cursor names.
// Anything else is a gap: discard the frame and ask for a full `list` — once per gap, not once per
// delta (`resyncPending` coalesces the burst). After a successful apply the
// caller is handed a full-equivalent `sessions` message, so every existing consumer keeps its
// "one full row set per frame" contract — deltas never reach them.
//
// A row carries build-time clock PROJECTIONS — `liveStatusAt`/`phaseAt`/`verdictAt`/
// `runtimeWork(runtime_work).updatedAt` are "now" at build time and every `evidenceAges.*` is
// "now − that event's time". Comparing the raw JSON of two frames therefore reported every row as
// changed on every broadcast (a delta was 18,302 B against an 18,436 B full list). Two pure functions
// fix that: `canonicalRowForHash` rewrites each projection RELATIVE to the row's own build clock, so
// a row whose facts are unchanged hashes identically however much the clock moved, and
// `reprojectRow` moves a row the consumer already holds forward to the frame's `asOf`, so the rows
// handed to existing consumers stay exactly the rows the server built at that clock.
// This module splits into TWO factories so neither outgrows the function-size budget
// (the delta factory was at 176 own-lines of its 200 before the coalescer landed; the coalescer is
// its own factory below). The wrapper merges them into one frozen `CTMSessionListDelta` object.
(function (root, factory, listPass, listPassRollup) {
  // The coalescer times every pass it runs through the rollup's hook.
  const rollup = listPassRollup();
  const api = Object.freeze(Object.assign({}, factory(), listPass(rollup.timeListPass), rollup));
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.CTMSessionListDelta = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // Rows are keyed by id in the delta (`order`/`remove` are id lists, `upsert` is full rows), so
  // the map key must survive the JSON round trip identically on both sides. A non-string id is
  // canonicalised through JSON so `1` and `'1'` never collide.
  function rowIdKey(id) {
    return typeof id === 'string' ? id : JSON.stringify(id);
  }

  // The fields a row builder stamps with its own build clock. A path whose value equals the
  // row's `liveStatusAt` is a pure projection of that clock; a value that differs is a REAL event
  // time (or an older projection) and must keep changing the hash. `liveStatusAt` is listed so the
  // canonical hash never contains the build clock itself.
  const STAMP_PATHS = ['liveStatusAt', 'phaseAt', 'verdictAt', 'runtimeWork.updatedAt', 'runtime_work.updatedAt'];
  // An object of ages (now − event time). Each age hashes as its ANCHOR (liveStatusAt − age),
  // which is the event's own time: it stays constant while the event does not move, and moves the
  // moment the event does. Non-numeric entries (a null age, a nested object) are left alone.
  const AGE_PATHS = ['evidenceAges'];
  // The stand-in for "this field is the row's own build clock". A string that cannot occur in a real
  // row, so a projected row and an unprojected one can never collide by accident.
  const ROW_AT = '@rowAt';
  const ANCHOR = '@anchor';

  // A row must be copied before it is rewritten: the caller's row is the object the delta state (or
  // the server's own build) still holds. Plain data only — the wire form is JSON — so a recursive copy
  // of own enumerable keys is exactly the object `JSON.parse(JSON.stringify(row))` would build, only
  // cheaper. A `Date` is passed through by reference because copying its (nonexistent) own keys would
  // turn it into `{}` while `JSON.stringify` serialises both sides to the same ISO string.
  function _cloneRow(value) {
    if (Array.isArray(value)) {
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) out[i] = _cloneRow(value[i]);
      return out;
    }
    if (value && typeof value === 'object') {
      if (value instanceof Date) return value;
      const out = {};
      for (const key of Object.keys(value)) out[key] = _cloneRow(value[key]);
      return out;
    }
    return value;
  }

  // The parent object and key of a dotted path, or null when any hop is missing/not an object — the
  // caller writes back through `parent[key]`, so the copy is what gets rewritten, never the original.
  function _pathLookup(obj, path) {
    const parts = path.split('.');
    let parent = null;
    let cur = obj;
    for (const part of parts) {
      if (!cur || typeof cur !== 'object') return null;
      parent = cur;
      cur = cur[part];
    }
    return parent ? { parent, key: parts[parts.length - 1], value: cur } : null;
  }

  function _isTime(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  // The row as the delta hash sees it — every clock projection rewritten relative to the row's
  // own build clock. Two rows with the same facts built at different clocks canonicalise identically;
  // a moved event time (a stamp that is NOT the build clock, or an age whose anchor moved) does not.
  // A row with no finite `liveStatusAt` has no clock to project against and is returned unchanged.
  function canonicalRowForHash(row) {
    if (!row || typeof row !== 'object') return row;
    const rowAt = row.liveStatusAt;
    if (!_isTime(rowAt)) return row;
    const copy = _cloneRow(row);
    for (const path of STAMP_PATHS) {
      const hit = _pathLookup(copy, path);
      if (hit && hit.value === rowAt) hit.parent[hit.key] = ROW_AT;
    }
    for (const path of AGE_PATHS) {
      const hit = _pathLookup(copy, path);
      const ages = hit && hit.value;
      if (!ages || typeof ages !== 'object') continue;
      for (const key of Object.keys(ages)) {
        if (_isTime(ages[key])) ages[key] = { [ANCHOR]: rowAt - ages[key] };
      }
    }
    return copy;
  }

  // The parent object and key of a dotted path inside an ALREADY-SHALLOW-COPIED root,
  // copying every object the walk passes THROUGH exactly once — a shallow `{...obj}`, or a `.slice()`
  // for an array — so the caller's write-back lands on the copy and never on the held row. Returns
  // null when a hop is missing or is not a plain object/array (the caller then leaves that path
  // alone). A `Date` is refused rather than copied: `{...date}` would drop its value, and passing it
  // by reference would hand the caller a write target shared with the held row.
  function _copyPath(root, parts) {
    let parent = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const key = parts[i];
      const next = parent[key];
      if (!next || typeof next !== 'object' || next instanceof Date) return null;
      const copyNext = Array.isArray(next) ? next.slice() : { ...next };
      parent[key] = copyNext;
      parent = copyNext;
    }
    return { parent, key: parts[parts.length - 1] };
  }

  // The inverse — the same row, moved forward to `asOf`. Every stamp that WAS the row's build
  // clock becomes `asOf`, every age grows by `asOf − prev` (so its anchor is unchanged), and
  // `liveStatusAt` becomes `asOf` (it is itself a stamp path, so the loop already did it). A row with
  // no finite build clock, or a frame with no finite `asOf`, is returned unchanged: there is nothing
  // to project from, and inventing a clock would corrupt the row.
  //
  // The copy is PATH-LOCAL. Only the row object itself and the objects ON the paths this
  // call rewrites (`runtimeWork`/`runtime_work` when a stamp under them moves, `evidenceAges`) are
  // allocated; every other subtree — `workspaceTracking` above all — is shared by reference with the
  // row the caller already holds. The paths are decided against the ORIGINAL row (`_pathLookup(row,
  // …)`), so the read is unchanged; only the write-back goes through the copies `_copyPath` built.
  // The result is `JSON.stringify`-equal to the deep-copy form, and the held row is never
  // mutated — the tests pin that.
  function reprojectRow(row, asOf) {
    if (!row || typeof row !== 'object') return row;
    const prev = row.liveStatusAt;
    if (!_isTime(prev) || !_isTime(asOf)) return row;
    const copy = { ...row };
    for (const path of STAMP_PATHS) {
      const hit = _pathLookup(row, path);
      if (!hit || hit.value !== prev) continue;
      const target = _copyPath(copy, path.split('.'));
      if (target) target.parent[target.key] = asOf;
    }
    for (const path of AGE_PATHS) {
      const hit = _pathLookup(row, path);
      const ages = hit && hit.value;
      if (!ages || typeof ages !== 'object' || Array.isArray(ages)) continue;
      const keys = Object.keys(ages);
      if (!keys.some((key) => _isTime(ages[key]))) continue;
      const target = _copyPath(copy, path.split('.'));
      if (!target) continue;
      const next = { ...ages };
      for (const key of keys) if (_isTime(ages[key])) next[key] = ages[key] + (asOf - prev);
      target.parent[target.key] = next;
    }
    return copy;
  }

  // ---------------------------------------------------------------------------------------------
  // The row PATH PATCH. Previously a row whose facts did not move cost nothing
  // but a row whose facts DID move still travelled whole (~20 KB, of which `workspaceTracking` is
  // half), and busy sessions move a timestamp every 1..5 s. So a changed row now travels as the
  // paths that changed, and both halves of that — the producer's diff and the consumer's applier —
  // live here, in the one core the page, the hub and the serializer all load, so the two can never
  // disagree about a path.
  //
  // The diff runs on the CANONICAL forms, because that is what decides whether a row changed
  // at all: a stamp that is just the row's own build clock, and an age that is just "now − event",
  // must not look like a change. The VALUES it carries come from the RAW next row, because that is
  // what the consumer's row must end up holding — by the time the patch lands the consumer has
  // already re-projected its copy onto the frame's clock, so a canonical `'@rowAt'` or
  // `{'@anchor': …}` value would be meaningless there.
  // ---------------------------------------------------------------------------------------------

  // A "diff object" is a plain, non-empty object — the only thing the diff recurses INTO.
  // Arrays, primitives and `null` are leaves (a changed array is set whole), and an empty object is a
  // leaf too, so a subtree that appears or disappears whole travels as one value.
  function _isDiffObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
  }

  // Two leaves are equal exactly when their JSON text is (so `1` and `'1'` differ, and two
  // objects with the same keys in a different order differ here — the ROW HASH is what decides
  // whether to look any closer; see the empty-diff rule in the producer).
  function _diffEqual(prev, next) {
    return JSON.stringify(prev) === JSON.stringify(next);
  }

  function _diffWalk(prevCanon, nextCanon, prevRaw, nextRaw, path, out) {
    for (const key of Object.keys(prevCanon)) {
      const childPath = path.concat(key);
      if (!Object.prototype.hasOwnProperty.call(nextCanon, key)) {
        // A key that left names the SHALLOWEST absent path: the consumer deletes this whole subtree,
        // so nothing below it is ever reported.
        out.unset.push(childPath);
        continue;
      }
      const prevRawChild = prevRaw ? prevRaw[key] : undefined;
      const nextRawChild = nextRaw ? nextRaw[key] : undefined;
      // Recurse into plain objects only — and only where the RAW side is a plain object too.
      // The canonical form turns a numeric age into `{'@anchor': n}` and a stamp equal to the row's
      // own clock into `'@rowAt'`, so canonical can hold an object where the wire holds a number;
      // recursing there would name a path (`…,'@anchor'`) that no raw row has.
      if (_isDiffObject(prevRawChild) && _isDiffObject(nextRawChild)) {
        _diffWalk(prevCanon[key], nextCanon[key], prevRawChild, nextRawChild, childPath, out);
        continue;
      }
      if (!_diffEqual(prevCanon[key], nextCanon[key])) out.set.push([childPath, _cloneRow(nextRawChild)]);
    }
    // A key the previous row never had is set whole: there is no previous subtree to walk, so no
    // `unset` can ever sit under this `set` path.
    for (const key of Object.keys(nextCanon)) {
      if (Object.prototype.hasOwnProperty.call(prevCanon, key)) continue;
      out.set.push([path.concat(key), _cloneRow(nextRaw ? nextRaw[key] : undefined)]);
    }
  }

  // diffRowPaths(prevRow, nextRow) -> { set: [[pathArray, rawNextValue], ...], unset: [pathArray, ...] }.
  // The complete description of how `nextRow` differs from `prevRow`, as paths. `set` carries the RAW
  // next row's value at that path (deep-copied, so a patch can never alias a live row); `unset` names
  // the shallowest path the next row does not have. A row that is not an object on one side has no
  // paths at all and travels as the single root path `[]`, which `applyRowPatch` reads as "this is the
  // whole row" — a shape the row builder never produces, kept so a diff is never silently empty.
  function diffRowPaths(prevRow, nextRow) {
    const out = { set: [], unset: [] };
    const prevCanon = canonicalRowForHash(prevRow);
    const nextCanon = canonicalRowForHash(nextRow);
    if (_isDiffObject(prevCanon) && _isDiffObject(nextCanon)) {
      _diffWalk(prevCanon, nextCanon, prevRow, nextRow, [], out);
    } else if (!_diffEqual(prevCanon, nextCanon)) {
      out.set.push([[], _cloneRow(nextRow)]);
    }
    return out;
  }

  // Apply one wire patch (`{ set, unset }`) to a copy of `row`. `unset` first (a path that is
  // both unset and set ends up set), then `set`; a `set` whose intermediate is missing, or is not a
  // plain object (a primitive, `null`, or an array — all leaves on the wire), replaces that
  // intermediate with `{}` so the write is always into a plain object.
  function _deleteAtPath(root, path) {
    let node = root;
    for (let i = 0; i < path.length - 1; i += 1) {
      const next = node[path[i]];
      if (!next || typeof next !== 'object' || Array.isArray(next)) return;
      node = next;
    }
    if (node && typeof node === 'object') delete node[path[path.length - 1]];
  }

  function _setAtPath(root, path, value) {
    let node = root;
    for (let i = 0; i < path.length - 1; i += 1) {
      const key = path[i];
      const next = node[key];
      if (!next || typeof next !== 'object' || Array.isArray(next)) node[key] = {};
      node = node[key];
    }
    node[path[path.length - 1]] = value;
  }

  function applyRowPatch(row, patch) {
    let out = _cloneRow(row);
    if (!patch || typeof patch !== 'object') return out;
    if (Array.isArray(patch.unset)) {
      for (const path of patch.unset) if (Array.isArray(path) && path.length) _deleteAtPath(out, path);
    }
    if (Array.isArray(patch.set)) {
      for (const entry of patch.set) {
        if (!Array.isArray(entry) || !Array.isArray(entry[0])) continue;
        const path = entry[0];
        // The root path is the degenerate "the whole row is this value" (see `diffRowPaths`).
        if (!path.length) { out = _cloneRow(entry[1]); continue; }
        if (!out || typeof out !== 'object' || Array.isArray(out)) continue;
        _setAtPath(out, path, _cloneRow(entry[1]));
      }
    }
    return out;
  }

  function createState(msg) {
    const rows = Array.isArray(msg && msg.sessions) ? msg.sessions : [];
    const byId = new Map();
    for (const row of rows) byId.set(rowIdKey(row && row.id), row);
    // The order this state is in, for a later `orderUnchanged` delta.
    return { listSeq: msg ? msg.listSeq : undefined, byId, resyncPending: false, order: rows.map(row => rowIdKey(row && row.id)) };
  }

  // The state a gap leaves behind: the rows the old cursor held are no longer reachable (its
  // `listSeq` is gone, so no delta can name it as its base), and `resyncPending` records that a
  // `list` request is already in flight. That flag is the whole coalescing rule: the deltas of the
  // burst that follows one gap are dropped instead of each re-sending its own `list`.
  function pendingResync() {
    return { listSeq: undefined, byId: null, resyncPending: true };
  }

  // applyDelta(state, msg) -> { rows, state } | null.  `null` = the base does not match (a gap, an
  // order entry we never received, or a patch for a row we do not hold): the caller must not show a
  // partial list, it must resync. Order: remove → re-project every kept row that this frame
  // does not carry whole → apply the patches → the frame's own upserts → `order`.
  function applyDelta(state, msg) {
    if (!state || !state.byId || !msg) return null;
    if (state.listSeq === undefined || msg.baseSeq === undefined) return null;
    if (state.listSeq !== msg.baseSeq) return null;
    // A browser delta whose order equals its base's says so instead of
    // re-sending it; the base's order is the one this state holds. No held order = a gap (resync).
    const order = Array.isArray(msg.order) ? msg.order : (msg.orderUnchanged === true && Array.isArray(state.order) ? state.order : null);
    if (!order) return null;
    const byId = new Map(state.byId);
    if (Array.isArray(msg.remove)) for (const id of msg.remove) byId.delete(rowIdKey(id));
    // The frame's clock. Every row the client still holds from an older frame — patched rows
    // included — is re-projected onto it below. A frame from an older server carries no `asOf`:
    // re-projection is skipped, and the rows reach the consumer exactly as the earlier code handed
    // them over.
    const asOf = _isTime(msg.asOf) ? msg.asOf : null;
    // A patch is a diff against the row the client holds at `baseSeq`, and its values are
    // the server's RAW values at THIS frame's clock — so it is applied to the row AS RE-PROJECTED onto
    // `asOf`, never to the row as it was received. That is also what the state keeps for a patched id:
    // the reconstructed row is exactly the row the server built at this clock, which is the base the
    // next delta names (a row that was not patched keeps its own older clock, and is re-projected
    // again next frame — the arithmetic is always `asOf − that row's own clock`).
    //
    // A patch for an id the state does not hold is a gap: the same `null` a mismatched baseSeq
    // returns, so both consumers ask for one `list` and the coalescing below is unchanged.
    const patched = new Set();
    if (Array.isArray(msg.patch)) {
      for (const entry of msg.patch) {
        const key = rowIdKey(entry && entry.id);
        if (!byId.has(key)) return null;
        const held = byId.get(key);
        byId.set(key, applyRowPatch(asOf !== null ? reprojectRow(held, asOf) : held, entry));
        patched.add(key);
      }
    }
    // Rows carried by this frame are the server's own build at `asOf`.
    const upserted = new Set();
    if (Array.isArray(msg.upsert)) {
      for (const row of msg.upsert) {
        const key = rowIdKey(row && row.id);
        upserted.add(key);
        byId.set(key, row);
      }
    }
    const rows = [];
    for (const id of order) {
      const key = rowIdKey(id);
      // `order` is the COMPLETE id order at listSeq, so a missing row cannot be papered over with a
      // hole: that is a gap and must resync.
      if (!byId.has(key)) return null;
      const row = byId.get(key);
      rows.push(asOf !== null && !upserted.has(key) && !patched.has(key) ? reprojectRow(row, asOf) : row);
    }
    return { rows, state: { listSeq: msg.listSeq, byId, resyncPending: false, order } };
  }

  // resolveFrame(state, msg, send) -> { state, message }.  The ONE rule both consumers run — the
  // page's `resolveMessage` below and (through lib/session-list-delta.js) the hub link's
  // `resolveLinkFrame` — so the two can never disagree about a gap or about when a resync is in
  // flight. A full `sessions` frame re-seeds the state and clears `resyncPending`; a delta either
  // advances the cursor or (mismatched base, or a resync already pending) is dropped, and the FIRST
  // drop of a burst asks for a full `list`. `message === null` means "break": no consumer may see a
  // partial row set.
  function resolveFrame(state, msg, send) {
    if (!msg || typeof msg !== 'object') return { state, message: null };
    if (msg.type === 'sessions') return { state: createState(msg), message: msg };
    // A resync is already in flight: this delta's base left with the cursor, and asking again would
    // send one `list` per delta of the burst. Drop it silently — the solicited full list (or the
    // next broadcast full frame) clears the flag.
    if (state && state.resyncPending) return { state, message: null };
    const applied = applyDelta(state, msg);
    if (!applied) {
      if (typeof send === 'function') send({ type: 'list' });
      return { state: pendingResync(), message: null };
    }
    return { state: applied.state, message: Object.assign({}, msg, { type: 'sessions', sessions: applied.rows }) };
  }

  // The page's own cursor. One page = one session-list stream, so one module-level cursor is the
  // whole state: a full `sessions` frame re-seeds it, a delta advances it, a gap clears it and marks
  // the resync in flight.
  let cursor = null;

  // resolveMessage(msg, send) -> msg' | null.  Called for BOTH `sessions` (re-seed, pass through
  // unchanged) and `sessions-delta` (reconstruct). `null` means "break": a gap already asked for a
  // full list through `send({type:'list'})` — once per gap, not once per delta — and no consumer may
  // see a partial row set.
  function resolveMessage(msg, send) {
    const resolved = resolveFrame(cursor, msg, send);
    cursor = resolved.state;
    return resolved.message;
  }

  // A page record that adopts a resolved row (`s.meta`) must own its arrays and
  // plain objects, because reprojectRow shares every untouched subtree with the rows this client holds;
  // the page's agent-link `unshift`s would otherwise write into a held row. One level is enough: the
  // page mutates only top-level arrays of `meta`. A Date passes by reference (a spread would empty it).
  function ownRowMeta(row) {
    const out = { ...(row || {}) };
    for (const key of Object.keys(out)) {
      const v = out[key];
      if (Array.isArray(v)) out[key] = v.slice();
      else if (v && typeof v === 'object' && !(v instanceof Date)) out[key] = { ...v };
    }
    return out;
  }

  return Object.freeze({
    rowIdKey, createState, applyDelta, resolveFrame, resolveMessage,
    STAMP_PATHS, AGE_PATHS, canonicalRowForHash, reprojectRow,
    // The path patch — the producer diffs with `diffRowPaths`, the consumer applies
    // with `applyRowPatch` (through `applyDelta`), both from this one file.
    diffRowPaths, applyRowPatch, ownRowMeta,
  });
}, function (timeListPass) {
  // ---------------------------------------------------------------------------------------------
  // The LIST-PASS COALESCER — its own factory so the delta factory above
  // stays inside its function-size budget. The page resolves every `sessions-delta` in arrival order
  // (The delta chain stays exact: base/seq checks and the gap resync are untouched); what is
  // coalesced is only the DOWNSTREAM list pass (`onSessionsList`). A burst of resolved deltas
  // collapses to ONE pass — the latest list wins — scheduled as a background task so it never
  // lengthens the render frame whose keystroke it would otherwise compete with.
  //
  // A restoring list, a full `sessions` frame, or a list on a different socket/lease is NEVER
  // delayed behind a coalesced one: it flushes the pending pass synchronously, then runs inline.
  // Nothing here reaches into the delta factory: the coalescer is a pure wrapper around
  // the `run` it is handed.
  // ---------------------------------------------------------------------------------------------

  // The default `schedule` — ONE background task, never `requestAnimationFrame` (an rAF
  // callback runs INSIDE the frame whose render it is meant to protect).
  function _defaultListPassSchedule(fn) {
    const sched = typeof globalThis !== 'undefined' ? globalThis.scheduler : undefined;
    if (sched && typeof sched.postTask === 'function') return sched.postTask(fn, { priority: 'background' });
    /* deadline-exempt: a one-shot yield to the event loop (the postTask fallback), not a recovery wait or a deadline */
    return setTimeout(fn, 0);
  }

  // A coalescible message is a NON-RESTORING delta. Read this as `msg.type ===
  // 'sessions-delta'`, on the assumption the resolved message keeps its wire `type` — it does NOT:
  // `resolveFrame`/`resolveMessage` retype a delta to `sessions` (every existing consumer
  // reads one frame shape; pinned by tests/session-list-delta.test.js). The resolved delta is
  // identified instead by the delta bookkeeping key it keeps, `baseSeq`, which a full `sessions`
  // frame never carries. The verification of the assumption is
  // tests/session-list-pass-coalescer.test.js (the resolved-type test).
  function _isCoalescibleListPass(msg) {
    return !!msg && typeof msg === 'object' && !msg.restoring && msg.baseSeq !== undefined;
  }

  // createListPassCoalescer({ run, schedule }) -> { offer, flush, pending }.
  //   run(msg, options)  = the page's `onSessionsList` (or any list-pass consumer).
  //   schedule(fn)       = default `_defaultListPassSchedule`; injectable so tests never arm a
  //                        real timer.
  // `offer(msg, options)` returns exactly what the caller used to get from `run(msg, options)`: a
  // full/restoring frame is passed straight through; a non-restoring delta is coalesced and answered
  // with a promise that resolves with the WINNING pass's result (so a caller chaining on it — the
  // page's `listDone` — stays correct).
  function createListPassCoalescer(config) {
    const cfg = config || {};
    // Every pass is timed (the result object is handed back unchanged).
    const run = typeof timeListPass === 'function' && typeof cfg.run === 'function' && cfg.timed !== false
      ? (msg, options) => timeListPass(cfg.run, msg, options) : cfg.run;
    const schedule = typeof cfg.schedule === 'function' ? cfg.schedule : _defaultListPassSchedule;
    let pending = null;    // { msg, options } — the latest resolved non-restoring list of this window
    let scheduled = false; // a background task is queued for the current pending window
    let waiters = [];      // { resolve, reject } — one per coalesced `offer`, settled together

    // Run the pending pass and settle every promise of the window with `run`'s result — every waiter
    // resolves with the SAME result (the latest/winning list's). A rejection (or a synchronous
    // throw) rejects them all, so the page's `settleSessionsListOperation` still sees it.
    function _runPending() {
      scheduled = false;
      const entry = pending;
      if (!entry) return;
      const settled = waiters;
      pending = null;
      waiters = [];
      let result;
      try {
        result = run(entry.msg, entry.options);
      } catch (error) {
        for (const waiter of settled) waiter.reject(error);
        return;
      }
      if (result && typeof result.then === 'function') {
        result.then(
          (value) => { for (const waiter of settled) waiter.resolve(value); },
          (error) => { for (const waiter of settled) waiter.reject(error); },
        );
        return;
      }
      for (const waiter of settled) waiter.resolve(result);
    }

    // Run the pending pass now (synchronously at the call level), if one is queued. The
    // non-coalescible path below calls this so a restoring/full list never waits behind a coalesced
    // one.
    function flush() {
      if (pending) _runPending();
    }

    function offer(msg, options) {
      const opts = options || {};
      if (!_isCoalescibleListPass(msg)) {
        flush();
        return run(msg, opts);
      }
      // A different socket or lease owns the stream: the pending pass belongs to the OLD owner, so it
      // runs first (flushed) and the new one opens a fresh window.
      if (pending && (pending.options.socket !== opts.socket || pending.options.lease !== opts.lease)) {
        flush();
      }
      let resolveWaiter;
      let rejectWaiter;
      const promise = new Promise((resolve, reject) => { resolveWaiter = resolve; rejectWaiter = reject; });
      pending = { msg, options: opts };
      waiters.push({ resolve: resolveWaiter, reject: rejectWaiter });
      if (!scheduled) {
        scheduled = true;
        schedule(_runPending);
      }
      return promise;
    }

    function hasPending() {
      return pending !== null;
    }

    return Object.freeze({ offer, flush, pending: hasPending });
  }

  return { createListPassCoalescer };
}, function () {
  // ---------------------------------------------------------------------------------------------
  // The page's list-pass measurement and its stream-status decision, a third factory so neither of the
  // two above grows. Page-only in effect: nothing here runs unless the page calls it (the hub link
  // never does). No timer of its own: a window closes on the first pass (or forced fetch) after it has
  // run LIST_PASS_WINDOW_MS, and its beacon names the real elapsed `windowMs`; an idle page sends nothing.
  // ---------------------------------------------------------------------------------------------
  const LIST_PASS_WINDOW_MS = 60000;
  let passes = 0;
  let totalMs = 0;
  let maxMs = 0;
  let statusFetches = 0;
  let windowStart = null;

  const _round1 = (value) => Math.round((Number(value) || 0) * 10) / 10;
  const _win = () => (typeof window !== 'undefined' ? window : null);

  // The bytes a delta's `order` field costs on the wire (`,"order":[...]`, ids as JSON strings;
  // a non-ASCII id counts its UTF-16 length). 0 for a full list and for an `orderUnchanged` delta.
  function orderBytes(msg) {
    if (!msg || msg.type !== 'sessions-delta' || !Array.isArray(msg.order)) return 0;
    let bytes = 11 + Math.max(0, msg.order.length - 1);
    for (const id of msg.order) bytes += (typeof id === 'string' ? id.length : String(JSON.stringify(id)).length - 2) + 2;
    return bytes;
  }

  // A list pass forces the /api/stream/status fetch only when it brings a session id the
  // page did not have; otherwise the unforced call keeps that fetch's own floor. `known` is the page's
  // session Map (or Set), read BEFORE the pass adds its rows. Pure. The page flag
  // `__CTM_FLAGS.CTM_HUB_DESKTOP_PARITY === '0'` restores the always-forced pass.
  function listPassAddsSession(known, rows, win) {
    const flags = (win || _win() || {}).__CTM_FLAGS;
    if (flags && String(flags.CTM_HUB_DESKTOP_PARITY) === '0') return true;
    const uiFlags = (win || _win() || {}).CTM_AGENT_UI_FLAGS; // the server-published copy of CTM_HUB_DESKTOP_PARITY
    if (uiFlags && uiFlags.hubDesktopParity === false) return true;
    if (!Array.isArray(rows)) return false;
    const has = known && typeof known.has === 'function' ? (id) => known.has(id) : () => false;
    for (const row of rows) if (row && !has(row.id)) return true;
    return false;
  }

  // The force value the page hands refreshStreamStatuses, counted: a forced pass is one status fetch.
  function countStatusForce(force) {
    _roll();
    if (force) statusFetches += 1;
    return !!force;
  }

  function _resetListPassRollup() {
    passes = 0; totalMs = 0; maxMs = 0; statusFetches = 0; windowStart = null;
  }

  // One `list-pass-rollup` client-diag per window with at least one pass (recorded by the hub as
  // `client-list-pass-rollup`), named for the active tab like the sibling `ws-dispatch-rollup`.
  function _flushListPassRollup(win, at) {
    const w = win || _win();
    const t = at === undefined ? Date.now() : at;
    const windowMs = windowStart === null ? 0 : Math.max(0, t - windowStart);
    const counted = passes;
    const details = { windowMs, passes, totalMs: _round1(totalMs), maxMs: _round1(maxMs), statusFetches };
    _resetListPassRollup();
    if (counted <= 0) return null;
    try {
      if (w && typeof w.send === 'function') {
        w.send({ type: 'client-diag', id: String((w._ctmState && w._ctmState.activeTab) || ''), event: 'list-pass-rollup', details });
      }
    } catch { /* expected: a beacon send failure must never affect the list pass */ }
    return details;
  }

  // Close the window once it has run its length (beacon it), and open a window if none is open.
  function _roll() {
    const t = Date.now();
    if (windowStart !== null && t - windowStart >= LIST_PASS_WINDOW_MS) _flushListPassRollup(undefined, t);
    if (windowStart === null) windowStart = t;
  }

  // The page calls this once per completed list pass with its wall-clock duration.
  function noteListPass(ms) {
    _roll();
    const cost = Math.max(0, Number(ms) || 0);
    passes += 1;
    totalMs += cost;
    if (cost > maxMs) maxMs = cost;
  }

  // `run(msg, options)` (the page's onSessionsList) timed end to end, sync or async. The SAME
  // result object (value or promise) is handed back: the timing rides a side chain that settles both
  // ways, so the caller's own rejection handling is untouched. A synchronous throw is timed and rethrown.
  function timeListPass(run, msg, options) {
    const clock = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now());
    const t0 = clock();
    let result;
    try { result = run(msg, options); }
    catch (error) { noteListPass(clock() - t0); throw error; }
    if (!result || typeof result.then !== 'function') { noteListPass(clock() - t0); return result; }
    result.then(() => noteListPass(clock() - t0), () => noteListPass(clock() - t0));
    return result;
  }

  return { orderBytes, listPassAddsSession, countStatusForce, noteListPass, timeListPass, _flushListPassRollup, _resetListPassRollup };
});
