'use strict';

// The READ side of the
// durable "this node is a member" marker. Kept apart from brain/brain-sync-v2.js (which writes it) so
// that placement checks inside scheduler worker jobs (lib/derivation-home.js) never pull write code
// into the worker-job module set (tests/worker-job-direct-write-gate.test.js). Host-local kv, never
// replicated.
//
// The marker gained a `homeRevision` clock beside `role`/`homeInstanceId`
// (written by brain-sync-v2.js `rehome`/`markMembership`); `homeRevisionOf` reads it. Both exports
// stay reads — no write path may be added here.
const MEMBERSHIP_KEY = 'brain_sync.membership';

function readMembership(db) {
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(MEMBERSHIP_KEY);
  if (!row || !row.value) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null; // HANDLE: a corrupt marker reads as "no marker"; the next home round rewrites it
  }
}

// The marker's MONOTONE revision — the clock a `rehome` compare-and-set
// reads. A legacy marker written by `markMembership` before this field existed carries none, and a
// marker is only ever a plain object; anything else (missing, null, a non-integer, a negative) reads
// as 0, i.e. "nothing recorded yet". Still read-only: this module never writes the marker.
function homeRevisionOf(marker) {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return 0;
  const value = marker.homeRevision;
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

module.exports = { MEMBERSHIP_KEY, readMembership, homeRevisionOf };
