'use strict';

// A statement-shaped view over the union of authoritative schemas. Only the five methods
// callers actually use on a schema probe are exposed — anything else throws TypeError (loud), so
// a new probe shape cannot silently read one file. `.pluck()`/`.raw()` apply to every underlying
// statement and return the shim, so `db.prepare(...).pluck().get(...)` reads a scalar from the
// first file that has the row.
function _schemaStatement(handles, sql) {
  const stmts = handles.map((h) => h.prepare(sql));
  const shim = {
    get: (...args) => { for (const s of stmts) { const row = s.get(...args); if (row !== undefined) return row; } return undefined; },
    all: (...args) => stmts.flatMap((s) => s.all(...args)),
    iterate: (...args) => shim.all(...args)[Symbol.iterator](),
    pluck: (on = true) => { for (const s of stmts) s.pluck(on); return shim; },
    raw: (on = true) => { for (const s of stmts) s.raw(on); return shim; },
  };
  return shim;
}

// Querying `sqlite_master` directly (as this used to) always resolves against
// whatever file `db.prepare()` defaults to. For a plain handle that's fine, but
// for the flip-aware `_readonlyRoutedDb` Proxy it is WRONG: the Proxy routes by
// the (first concrete) table name it finds in the SQL text, `sqlite_master` is
// explicitly skipped as a routing target (see `_readonlyRoutedDb`'s `t.startsWith
// ('sqlite_')` guard), so every call fell through to the base file's schema —
// reporting `false` for any core/telemetry table once its domain has flipped
// (the table physically lives in the sibling file's sqlite_master, not the
// base's). Querying the table itself instead gives the routing Proxy something
// it actually knows how to route, and existence is still exactly "did this not
// throw" — an empty table still succeeds (.get() just returns undefined).
function _hasTable(db, table) {
  try {
    // See _readonlyRoutedDb's __routeForTable: a routed Proxy can't see `table` from
    // this SQL text (it's a bound parameter, not a literal), so without this it always
    // probes the base handle — reporting a flipped core/telemetry table as absent.
    const target = (db && typeof db.__routeForTable === 'function') ? db.__routeForTable(table) : db;
    return !!target.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch (err) {
    // Routing the probe can fail because the domain's location is unknown — a failure, not an
    // absent table. Rethrow that typed error so the caller reports a failed read instead of
    // reporting this table as missing (which a caller folds into "no row"). Every other error
    // stays "table absent here", today's behaviour.
    if (err && err.code === 'CTM_DOMAIN_ROUTE_UNKNOWN') throw err;
    return false;
  }
}

module.exports = { _schemaStatement, _hasTable };
