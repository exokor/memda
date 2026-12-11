'use strict';

/*
 * Global shadow-suppression switch.
 *
 * The shadow layer mirrors every primary op to Postgres (secondary write /
 * read-compare / parity + outbox + metric bookkeeping) on the MAIN event loop.
 * At 100% sample that is a firehose of async PG round-trips that competes with
 * the process's real work — during boot and shutdown it starves the SQLite
 * db-owner-worker RPCs and drags CTM restart out to 30s+.
 *
 * This switch lets the host process shed ALL shadow work for a bounded window
 * (boot until restore settles; shutdown/restart teardown) WITHOUT touching
 * steady-state parity: the primary (source of truth) always commits, only the
 * secondary mirroring is skipped while suppressed. Suppressed ops are simply
 * not mirrored (and not enqueued to the outbox), so they are an accepted parity
 * gap for those windows — logged by the caller so the gap is visible.
 *
 * Distinct from the synchronous re-entrancy guard in direct-shadow.js
 * (withDirectShadowSuppressed / suppressDepth), which only spans a synchronous
 * call. This global flag spans async boundaries and is honored by BOTH the
 * ShadowBackend decorator and the direct taps.
 */

let _globalSuppressed = false;

function setShadowSuppressed(on, reason) {
  const next = !!on;
  const changed = next !== _globalSuppressed;
  _globalSuppressed = next;
  return { changed, suppressed: _globalSuppressed, reason: reason || null };
}

function isShadowSuppressed() {
  return _globalSuppressed;
}

module.exports = { setShadowSuppressed, isShadowSuppressed };
