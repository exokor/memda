'use strict';

// The per-box
// access-method preference store and its change ledger.
//
// One row per switchable method in `access_method_prefs`. `get(id)` answers `true`/`false` for a
// stored choice and `null` for NO row — and "no row" means today's rule, so a box that never set a
// preference behaves exactly as it did before this module existed. Only the LAN listener
// (lib/lan-pairing-window.js `prefAllowsLan`) and the mDNS advertisement (`createPrefGatedAdvertiser`
// below, wired in server/init/06.js) read it at runtime; both read `get(id) !== false`.
//
// Outbound-only still wins. Nothing here overrides it — the LAN window checks outbound-only
// FIRST, and a stored `true` is kept (never erased) while outbound-only is in force.
//
// Every `set` writes the pref row AND one `access_method_changes` row (from_json -> to_json)
// in ONE transaction, so the ledger can never disagree with the table. Other adapters
// append their own rows through `recordChange()`; Undo replays a row's from_json and records a new row
// whose `reverts` names the change it undoes.
//
// The db handle is resolved LAZILY on every call (a raw sqlite handle with `prepare`, or the CTM db
// module's flip-aware `dbFor(table)`), so the boot can create the store before the database is open,
// and the schema is ensured once per handle on first use (lib/migrations/v101-access-method-prefs.js).

const crypto = require('node:crypto');
const { ensureAccessMethodPrefsSchema } = require('./migrations/v101-access-method-prefs');

/** The closed set of method ids: fixed methods plus one `ssh_forward:<label>` per forward. */
const METHOD_ID_RE = /^(outbound_only|tailnet_bind|lan_listener|mdns|relay|dev_tunnel|ssh_forward:[A-Za-z0-9._-]{1,128})$/;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 500;
const MAX_BY_CHARS = 200;
// The ledger keeps the newest MAX_LEDGER_ROWS rows (plus any still-pending revert), so it is bounded by
// construction — an owner flips a handful of switches, never thousands (lib/db-domain-tables.js bound).
const MAX_LEDGER_ROWS = 1000;

function isValidMethodId(id) {
  return typeof id === 'string' && METHOD_ID_RE.test(id);
}

function _assertMethod(id) {
  if (!isValidMethodId(id)) throw new TypeError(`access-method-prefs: invalid method id ${JSON.stringify(String(id)).slice(0, 80)}`);
}

function _optionalInt(value, name) {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value)) throw new TypeError(`access-method-prefs: ${name} must be a finite number`);
  return Math.trunc(value);
}

function _optionalText(value) {
  if (value === undefined || value === null) return null;
  return String(value).slice(0, MAX_BY_CHARS);
}

function _json(value) {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

function _parse(text) {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null; // expected: a hand-edited/corrupt ledger cell reads as "no value", never a throw out of a list
  }
}

function _rowOut(row) {
  return {
    id: row.id,
    at: row.at,
    by: row.by,
    method: row.method,
    from: _parse(row.from_json),
    to: _parse(row.to_json),
    revertDeadline: row.revert_deadline,
    confirmedAt: row.confirmed_at,
    revertedAt: row.reverted_at,
    reverts: row.reverts,
  };
}

/**
 * @param {object} input
 * @param {object} input.db a raw sqlite handle (`prepare`) or the CTM db module (`dbFor(table)`)
 * @param {() => number} [input.now] the clock (ms epoch)
 * @param {{warn: Function}} [input.logger] where a throwing change listener is REPORTed (default console)
 */
function createAccessMethodPrefs({ db, now = Date.now, logger } = {}) {
  if (!db) throw new TypeError('createAccessMethodPrefs: db is required');
  const sink = logger && typeof logger.warn === 'function' ? logger : console;
  const listeners = new Set();
  const ensured = new WeakSet();

  function _db() {
    let handle = null;
    if (typeof db.prepare === 'function') handle = db;
    else if (typeof db.dbFor === 'function') handle = db.dbFor('access_method_prefs');
    if (!handle || typeof handle.prepare !== 'function') throw new Error('access_method_prefs_store_unavailable');
    if (!ensured.has(handle)) {
      ensureAccessMethodPrefsSchema({ getDb: () => handle });
      ensured.add(handle);
    }
    return handle;
  }

  /** The stored choice — true/false — or null when no row exists (today's rule). */
  function get(id) {
    _assertMethod(id);
    const row = _db().prepare('SELECT enabled FROM access_method_prefs WHERE method = ?').get(id);
    if (!row) return null;
    return Number(row.enabled) === 1;
  }

  function _insertChange(handle, row) {
    const id = crypto.randomUUID();
    handle.prepare(`INSERT INTO access_method_changes
      (id, at, by, method, from_json, to_json, revert_deadline, confirmed_at, reverted_at, reverts)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`).run(
      id,
      row.at,
      row.by,
      row.method,
      row.fromJson,
      row.toJson,
      row.revertDeadline,
      row.reverts,
    );
    handle.prepare(`DELETE FROM access_method_changes
      WHERE (revert_deadline IS NULL OR confirmed_at IS NOT NULL OR reverted_at IS NOT NULL)
        AND rowid NOT IN (SELECT rowid FROM access_method_changes ORDER BY at DESC, rowid DESC LIMIT ?)`)
      .run(MAX_LEDGER_ROWS);
    return id;
  }

  /**
   * Append one ledger row for a change an adapter applied. Returns the new change id.
   *
   * @param {{method: string, from?: any, to?: any, by?: string, at?: number, revertDeadline?: number,
   *   reverts?: string}} row
   */
  function recordChange(row = {}) {
    _assertMethod(row.method);
    const handle = _db();
    return _insertChange(handle, {
      at: _optionalInt(row.at, 'at') ?? now(),
      by: _optionalText(row.by),
      method: row.method,
      fromJson: _json(row.from),
      toJson: _json(row.to),
      revertDeadline: _optionalInt(row.revertDeadline, 'revertDeadline'),
      reverts: _optionalText(row.reverts),
    });
  }

  function _notify(event) {
    for (const fn of [...listeners]) {
      try {
        fn(event);
      } catch (error) {
        // REPORT: one listener's failure must not stop the others or undo the committed write.
        sink.warn('[access-method-prefs] change listener failed:', (error && error.message) || 'unknown error');
      }
    }
  }

  /**
   * store the owner's choice and append its ledger row in ONE transaction, then tell the
   * listeners. Returns the change id.
   *
   * `reverts`: the change id this write undoes, when the caller is a rollback (an adapter
   * replays the original row's from_json through the SAME home, so a prefs-backed rollback must name
   * the change it undoes exactly like a `recordChange` row does). Absent ⇒ `null`, the forward case.
   */
  function set(id, enabled, { by, revertDeadline, reverts } = {}) {
    _assertMethod(id);
    if (typeof enabled !== 'boolean') throw new TypeError('access-method-prefs: enabled must be a boolean');
    const handle = _db();
    const at = now();
    const deadline = _optionalInt(revertDeadline, 'revertDeadline');
    const byText = _optionalText(by);
    const revertsText = _optionalText(reverts);
    let previous = null;
    const changeId = handle.transaction(() => {
      const row = handle.prepare('SELECT enabled FROM access_method_prefs WHERE method = ?').get(id);
      previous = row ? Number(row.enabled) === 1 : null;
      handle.prepare(`INSERT INTO access_method_prefs (method, enabled, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(method) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`)
        .run(id, enabled ? 1 : 0, at);
      return _insertChange(handle, {
        at,
        by: byText,
        method: id,
        fromJson: previous === null ? null : _json({ enabled: previous }),
        toJson: _json({ enabled }),
        revertDeadline: deadline,
        reverts: revertsText,
      });
    })();
    _notify({ method: id, enabled, previous, changeId });
    return changeId;
  }

  /** Subscribe to every committed `set()`. Returns the unsubscribe. */
  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  /** The newest ledger rows first (default 20, the GET's page). */
  function listChanges(limit = DEFAULT_LIST_LIMIT) {
    const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.trunc(limit), MAX_LIST_LIMIT) : DEFAULT_LIST_LIMIT;
    return _db().prepare('SELECT * FROM access_method_changes ORDER BY at DESC, rowid DESC LIMIT ?').all(n).map(_rowOut);
  }

  /** Changes still waiting on an owner confirm before their revert deadline, soonest deadline first. */
  function pendingReverts() {
    return _db().prepare(`SELECT * FROM access_method_changes
      WHERE revert_deadline IS NOT NULL AND confirmed_at IS NULL AND reverted_at IS NULL
      ORDER BY revert_deadline ASC, rowid ASC`).all().map(_rowOut);
  }

  function _mark(column, changeId) {
    if (typeof changeId !== 'string' || !changeId) return false;
    const info = _db().prepare(`UPDATE access_method_changes SET ${column} = ?
      WHERE id = ? AND confirmed_at IS NULL AND reverted_at IS NULL`).run(now(), changeId);
    return info.changes === 1;
  }

  /** The owner kept the change: it leaves pendingReverts(). True iff a pending row was marked. */
  function markConfirmed(changeId) {
    return _mark('confirmed_at', changeId);
  }

  /** The change was rolled back: it leaves pendingReverts(). True iff a pending row was marked. */
  function markReverted(changeId) {
    return _mark('reverted_at', changeId);
  }

  return { get, set, onChange, recordChange, listChanges, pendingReverts, markConfirmed, markReverted };
}

/**
 * Read "is this method allowed by the owner's preference?" without ever throwing: no store, no row or
 * an unreadable store all answer `true` — today's rule. Only a stored `false` says no.
 */
function prefAllows(prefs, method) {
  if (!prefs || typeof prefs.get !== 'function') return true;
  try {
    return prefs.get(method) !== false;
  } catch {
    return true; // expected: an unreadable preference is "no preference", i.e. today's behaviour
  }
}

/**
 * Subscribe to changes of ONE method only (the LAN window reconciles on `lan_listener`, never on an
 * unrelated switch). Returns the unsubscribe; no store is a no-op subscription.
 */
function subscribeMethod(prefs, method, fn) {
  if (!prefs || typeof prefs.onChange !== 'function' || typeof fn !== 'function') return () => {};
  return prefs.onChange((event) => {
    if (event && event.method === method) fn(event);
  });
}

/**
 * Gate an advertiser (mDNS) on `prefs` while it follows the LAN window's `onServing` /
 * `onClosed` callbacks. With no stored `false` it behaves exactly like the ungated advertiser; a stored
 * `false` stops it and a later `true` restarts it from the last
 * serving rows.
 *
 * @param {object} input
 * @param {object} [input.prefs] the store from createAccessMethodPrefs (absent ⇒ never gated)
 * @param {string} [input.method] the method id it reads (default 'mdns')
 * @param {(rows: object[]) => ({stop: Function}|null)} input.start start advertising from the rows
 * @returns {{onServing: (rows: object[]) => void, onClosed: () => void, close: () => void}}
 */
function createPrefGatedAdvertiser({ prefs, method = 'mdns', start } = {}) {
  if (typeof start !== 'function') throw new TypeError('createPrefGatedAdvertiser: start is required');
  let handle = null;
  let lastRows = null;

  function _stop() {
    const current = handle;
    handle = null;
    if (current && typeof current.stop === 'function') current.stop();
  }

  function _start() {
    _stop();
    if (!lastRows || !prefAllows(prefs, method)) return;
    handle = start(lastRows) || null;
  }

  const unsubscribe = subscribeMethod(prefs, method, () => {
    if (prefAllows(prefs, method)) {
      if (!handle) _start();
    } else _stop();
  });

  return {
    /** Is the advertiser live right now? */
    isAdvertising() {
      return handle !== null;
    },
    onServing(rows) {
      lastRows = rows;
      _start();
    },
    onClosed() {
      lastRows = null;
      _stop();
    },
    close() {
      unsubscribe();
      lastRows = null;
      _stop();
    },
  };
}

module.exports = { createAccessMethodPrefs, createPrefGatedAdvertiser, prefAllows, subscribeMethod, isValidMethodId, METHOD_ID_RE, MAX_LEDGER_ROWS };
