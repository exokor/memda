'use strict';

// the SESSION
// LINKS store. One row per (caller, target, kind) — `spawn` (the caller created the target) or
// `drive` (the caller sent input/a prompt to an existing target) — with `via`, `count`, `first_at`
// and `last_at`. The table itself is created by the ensure-only migration
// lib/migrations/v98-session-links.js; this module only reads and writes it.
//
// The store is PURE DB: it takes a handle and issues parameterised statements.
// Callers on the serving thread reach it through the SAME owner-routed core write path every other
// core-DB writer uses (`require('../db').enqueueOwnerWrite('recordSessionLink', (coreDb) => …)`), so
// the WS path never writes core.db on the serving thread; this module never opens a handle of its own.
//
// THE LISTENER SEAM (`setOnLinkRecorded`). Promotion/adoption will hang off the first link a
// non-member caller records. This ships the SEAM ONLY: a no-op setter plus a call site after each
// insert or bump. The listener is a side path — a throw (or a rejected promise) is REPORTED and
// swallowed, never rethrown into the WS create/input path that recorded the link.

const KINDS = Object.freeze(['spawn', 'drive']);
const VIAS = Object.freeze(['ws_create', 'ws_input', 'lane_create', 'queue_send', 'session_ask']);
const DEFAULT_LIMIT = 50;

let _onLinkRecorded = null;

/**
 * Install (or clear) the one post-write listener. It is meant to promote/adopt from the first
 * link; until it does, nothing is registered and recording is a pure DB upsert.
 *
 * @param {null|((link: object) => void|Promise<void>)} fn
 */
function setOnLinkRecorded(fn) {
  _onLinkRecorded = typeof fn === 'function' ? fn : null;
}

/** The currently installed listener, or null. Exported so tests can read it back. */
function getOnLinkRecorded() {
  return _onLinkRecorded;
}

/** REPORT a listener fault without ever letting it reach the caller (the WS path). */
function _reportListenerError(error) {
  const detail = String((error && error.message) || error || 'session_link_listener_failed').slice(0, 200);
  console.warn(`[session-links] onLinkRecorded listener failed: ${detail}`);
}

/**
 * Call the installed listener, if any, and never throw. A returned promise is awaited to its own
 * rejection handler, which reports — recording a link must succeed even when the listener faults.
 */
function _notifyLinkRecorded(link) {
  if (typeof _onLinkRecorded !== 'function') return;
  try {
    const result = _onLinkRecorded(link);
    if (result && typeof result.then === 'function') {
      result.catch(_reportListenerError); // expected: the promotion listener is a side path — a rejection is REPORTED, never thrown into the recorder
    }
  } catch (error) {
    _reportListenerError(error);
  }
}

function _requireDb(db) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
}

// correction: recording a
// link is a DEFERRED write a request STARTS but never waits on — lib/ws/terminal-attach.js
// #_noteCreatedLink (ws_create) and lib/ws/input.js#_noteInputLink (ws_input) both fire-and-forget
// it, and lib/api/session-queue-send.js / lib/program/session-promotion.js report a failure rather
// than let it touch their flow. It must therefore not run inside the requester's request zone.
//
// WHY IT DID: the owner-write queue runs its task from a microtask
// (packages/shared/sqlite-owner-write-queue.js#_pump -> `Promise.resolve().then(() => task.fn())`), and a
// microtask inherits the AsyncLocalStorage zone of the caller that enqueued it. A link enqueued from
// a WS frame therefore ran its INSERT inside `runInRequestZone({method:'WS', pathname:'/ws/message'})`
// (lib/main-db-census.js) and was recorded as a request-zone violation. `runOutsideRequestZone` is
// the census's own escape hatch for exactly this shape, and lib/turn-closed-fanout.js uses it the
// same way. Resolved lazily so this module keeps its single static require graph (the header note:
// no `require('../db')`).
function _runOutsideRequestZone(fn) {
  return require('./main-db-census').runOutsideRequestZone(fn);
}

/**
 * The listener payload's ONE documented shape. `session_links` is a snake_case table, but a listener
 * (promotion/adoption, tests) must not have to know the column spellings: the reader at
 * `lib/program/session-promotion.js` keys off `callerSessionId`/`targetSessionId`, so the seam speaks
 * camelCase and this function is the single place that translation happens. `inserted` is not a column
 * — it is the "this key did not exist before" flag the upsert above computed.
 *
 * @param {object} row the `SELECT *` row after the upsert
 * @param {boolean} inserted `true` when this call created the row, `false` when it bumped `count`
 * @returns {{callerSessionId:string, targetSessionId:string, kind:string, via:string,
 *           machineId:string, attribution:string, count:number, firstAt:string, lastAt:string,
 *           inserted:boolean}}
 */
function _listenerPayload(row, inserted) {
  return {
    callerSessionId: String(row.caller_ctm_session_id == null ? '' : row.caller_ctm_session_id),
    targetSessionId: String(row.target_ctm_session_id == null ? '' : row.target_ctm_session_id),
    kind: String(row.kind == null ? '' : row.kind),
    via: String(row.via == null ? '' : row.via),
    machineId: String(row.machine_id == null ? '' : row.machine_id),
    attribution: String(row.attribution == null ? '' : row.attribution),
    count: Number(row.count || 0),
    firstAt: row.first_at == null ? '' : String(row.first_at),
    lastAt: row.last_at == null ? '' : String(row.last_at),
    inserted: inserted === true,
  };
}

/**
 * Upsert one link. A second call for the same (caller, target, kind) key bumps `count` and `last_at`
 * and returns `inserted:false`; the first returns `inserted:true`. `via`/`machine_id`/
 * `attribution` are written on insert and left as first recorded on a bump (the key already fixes
 * `kind`, so `via` is stable per row by construction).
 *
 * @param {{prepare:Function}} db a better-sqlite3 handle with session_links ensured
 * @param {{callerSessionId?:string, targetSessionId:string, kind:string, via:string,
 *          machineId?:string, attribution?:string, now?:string}} link
 * @returns {{inserted: boolean, row: object}}
 */
function recordSessionLink(db, link = {}) {
  _requireDb(db);
  const callerSessionId = link.callerSessionId == null ? '' : String(link.callerSessionId);
  const targetSessionId = link.targetSessionId == null ? '' : String(link.targetSessionId);
  const kind = String(link.kind || '');
  const via = String(link.via || '');
  const machineId = link.machineId == null ? '' : String(link.machineId);
  const attribution = link.attribution == null ? '' : String(link.attribution);
  const now = link.now == null ? new Date().toISOString() : String(link.now);
  if (!KINDS.includes(kind)) throw new TypeError(`kind must be one of ${KINDS.join(', ')}`);
  if (!VIAS.includes(via)) throw new TypeError(`via must be one of ${VIAS.join(', ')}`);
  if (!targetSessionId) throw new TypeError('targetSessionId is required');

  const key = { caller_ctm_session_id: callerSessionId, target_ctm_session_id: targetSessionId, kind };
  // INSERT … ON CONFLICT DO NOTHING then a conditional bump: `changes === 1` is the ONLY unambiguous
  // "this key did not exist" signal (an upsert's changes is 1 for both insert and update).
  const insert = db.prepare(`
    INSERT INTO session_links (
      caller_ctm_session_id, target_ctm_session_id, kind, via, machine_id, attribution,
      count, first_at, last_at)
    VALUES (
      @caller_ctm_session_id, @target_ctm_session_id, @kind, @via, @machine_id, @attribution,
      1, @now, @now)
    ON CONFLICT DO NOTHING`).run({ ...key, via, machine_id: machineId, attribution, now });
  const inserted = insert.changes === 1;
  if (!inserted) {
    db.prepare(`
      UPDATE session_links SET count = count + 1, last_at = @now
      WHERE caller_ctm_session_id = @caller_ctm_session_id
        AND target_ctm_session_id = @target_ctm_session_id
        AND kind = @kind`).run({ ...key, now });
  }
  const row = db.prepare(`
    SELECT * FROM session_links
    WHERE caller_ctm_session_id = @caller_ctm_session_id
      AND target_ctm_session_id = @target_ctm_session_id
      AND kind = @kind`).get(key);
  _notifyLinkRecorded(_listenerPayload(row, inserted));
  return { inserted, row };
}

/**
 * Links where `sessionId` is the caller or the target, newest first (`last_at` DESC). A missing or
 * empty sessionId returns [] rather than the whole table.
 *
 * @param {{prepare:Function}} db
 * @param {string} sessionId
 * @param {{limit?:number}} [options]
 * @returns {object[]}
 */
function readSessionLinks(db, sessionId, options = {}) {
  _requireDb(db);
  const id = sessionId == null ? '' : String(sessionId);
  if (!id) return [];
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.trunc(options.limit) : DEFAULT_LIMIT;
  return db.prepare(`
    SELECT * FROM session_links
    WHERE caller_ctm_session_id = ? OR target_ctm_session_id = ?
    ORDER BY last_at DESC, rowid DESC
    LIMIT ?`).all(id, id, limit);
}

/**
 * Record one link through the CORE owner write path — the same queue every other core-DB writer on
 * the serving thread uses (`db.js`'s `enqueueOwnerWrite`, which resolves the 'core' handle and retries
 * on write-lock contention). This is the call a WS create/input site makes; `recordSessionLink` above
 * stays the pure, handle-taking primitive.
 *
 * The db module is a REQUIRED INJECTED seam, never a fallback `require('../db')` (the
 * lib/api/lane-probe.js precedent): tools/test-impact-graph.js counts EVERY static `require()` call site
 * in a file, nested or not, and `require('../db')` here was the hub edge that pushed test-reach-lint's
 * `hubFilesOver25Pct` over its ceiling. Every caller passes a db module it already holds — the seam on
 * lib/peer-process.js, lib/api/session-queue-send.js, or lib/program/session-promotion.js's deps.
 *
 * @param {{callerSessionId?:string, targetSessionId:string, kind:string, via:string,
 *          machineId?:string, attribution?:string, now?:string}} link
 * @param {{dbModule: object, label?: string, outsideRequestZone?: Function}} deps `dbModule` is the
 *   injected db module (REQUIRED); `outsideRequestZone` overrides the census escape hatch (a test)
 * @returns {Promise<{inserted: boolean, row: object}>}
 */
function recordSessionLinkRouted(link, deps = {}) {
  const dbModule = deps.dbModule;
  const label = deps.label || 'recordSessionLink';
  if (!dbModule || typeof dbModule.enqueueOwnerWrite !== 'function') {
    throw new TypeError('recordSessionLinkRouted requires an injected dbModule exposing enqueueOwnerWrite');
  }
  const runOutside = typeof deps.outsideRequestZone === 'function' ? deps.outsideRequestZone : _runOutsideRequestZone;
  // Exit the caller's request zone INSIDE the queued callback: whichever microtask the queue's pump
  // invokes it from, the INSERT itself runs outside `runInRequestZone` (see _runOutsideRequestZone).
  return dbModule.enqueueOwnerWrite(label, (coreDb) => runOutside(() => recordSessionLink(coreDb, link)));
}

module.exports = {
  recordSessionLink,
  recordSessionLinkRouted,
  readSessionLinks,
  setOnLinkRecorded,
  getOnLinkRecorded,
  KINDS,
  VIAS,
  DEFAULT_LIMIT,
};
