'use strict';

/*
 *
 * A WAL `PRAGMA wal_checkpoint(TRUNCATE)` that returns `busy=1` is blocked by a READER snapshot,
 * not a writer (the checkpoint already held the write lock — `contended=false`), and SQLite never
 * names the reader. This module is the in-process registry those readers announce themselves in, so
 * a busy checkpoint can log WHICH long reader pinned the WAL instead of a bare `busy=1`.
 *
 * Scope: a process/thread-local registry — a module maps to one isolate per worker_thread, so it
 * names readers registered in the SAME isolate as the checkpoint that reports them (see the
 * report's thread-topology finding for why the boot integrity probe and the hard-tier WAL repair
 * are not in one isolate). It never throws: naming a reader must never mask the checkpoint error.
 *
 * Entry shape (key order is significant — `kind` first, so the serialized form leads with
 * readers=[{"kind":"..."): { kind, file, domain, startedAt, budgetMs }.
 *   - kind:      the reader kind, e.g. 'integrity-probe'
 *   - file:      the BASENAME only (never a path — nothing here may leak a home/data dir)
 *   - domain:    the split domain the reader is open on ('core' | 'telemetry' | ...)
 *   - startedAt: epoch ms the reader started
 *   - budgetMs:  the reader's own time budget in ms
 */

let _seq = 0;
// token -> frozen entry. A plain Map: snapshot() preserves insertion order, and the object is
// process/thread-local, which is exactly the scope this registry claims.
const _entries = new Map();

function _normalize(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  return Object.freeze({
    kind: String(e.kind || 'unknown'),
    file: String(e.file || ''),
    domain: String(e.domain || ''),
    startedAt: Number(e.startedAt) || 0,
    budgetMs: Number(e.budgetMs) || 0,
  });
}

// Register a long reader; returns an opaque token for unregister(token). Best-effort: an odd or
// empty entry is normalized, never rejected (a naming instrument must not be able to fail a probe).
function register(entry) {
  _seq += 1;
  const token = `lr:${process.pid}:${_seq}`;
  _entries.set(token, _normalize(entry));
  return token;
}

// Remove a reader by its token. Returns true when an entry was removed, false otherwise. Safe to
// call with a stale/unknown token — the idempotent cleanup a `finally` runs.
function unregister(token) {
  return _entries.delete(token);
}

// A defensive copy of the currently-registered readers, in registration order. Never throws and
// never returns the live entries, so a caller stringifying the result cannot mutate the registry.
function snapshot() {
  return [..._entries.values()].map((entry) => ({ ...entry }));
}

// Replace this isolate's whole registry contents with `entries` (an array of entry-shaped objects,
// typically `snapshot()` published from the isolate that owns the reader). Order is preserved and an
// odd entry is normalized, never rejected. Returns the number of entries now held.
//
// This is how the boot probe's registration crosses a worker_thread boundary — a module maps
// to one isolate, so the main-thread probe cannot share `_entries` with the db-owner worker that
// runs the busy checkpoint. The worker op handler (`setLongReaders`, workers/db-owner-worker/parts/
// 02-run-op.js) calls this with the snapshot the probe published. Tokens are per-isolate, so entries
// are re-keyed here; that is expected — a reader is identified by its normalized fields, not a token
// minted in another thread.
function replaceAll(entries) {
  _entries.clear();
  const list = Array.isArray(entries) ? entries : [];
  for (let i = 0; i < list.length; i += 1) {
    _entries.set(`lr:pub:${i}`, _normalize(list[i]));
  }
  return _entries.size;
}

// The ` readers=<JSON>` suffix a busy checkpoint message carries (db/parts/16-create-backup.js).
// NEVER throws: naming a reader must not replace the busy-checkpoint error it decorates.
function busySuffix() {
  try {
    return ` readers=${JSON.stringify(snapshot())}`;
  } catch {
    return ' readers=[]'; // expected: naming readers must never mask the busy-checkpoint error
  }
}

// Test seam only: clear the registry between cases. Never called in production.
function reset() {
  _entries.clear();
}

module.exports = {
  register,
  unregister,
  snapshot,
  replaceAll,
  busySuffix,
  reset,
};
