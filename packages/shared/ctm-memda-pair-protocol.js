'use strict';

// The CTM↔Memda PAIR PROTOCOL version.
//
// WHY. A Memda restarted ALONE onto a build whose population-read route requires
// the internal-caller proof, while the running CTM predated the proof sender,
// made every box memory read get 403 internal_caller_proof_required. A CTM
// restart re-spawns Memda by build hash
// (lib/memda-build-identity.js), but a Memda-only restart had no compatibility
// check at all.
//
// The version is bumped by any commit that makes Memda REQUIRE something new from
// its CTM caller: a new auth header, a new route contract, a new envelope field.
// CTM captures the value it booted with; a Memda restart through
// POST /api/restart/memda reads the on-disk value and refuses with
// 409 ctm_restart_required when the on-disk value is ahead. The crash/auto-respawn
// path NEVER refuses — it journals `pair_protocol_skew` instead, because a
// refused respawn would turn a version mismatch into a full Memda outage.
//
// This is the single canonical copy; the former byte-identical twin at
// packages/agent/shared/ctm-memda-pair-protocol.js has been removed. The JSON payload
// beside this file is the same arrangement.

const fs = require('node:fs');
const path = require('node:path');

const PAIR_PROTOCOL_FILE = path.join(__dirname, 'ctm-memda-pair-protocol.json');
const UNREADABLE = Object.freeze({ ok: false, code: 'pair_protocol_unreadable' });

// Fresh read + parse on EVERY call — never cached, never `require()`d: this answers
// "what would a Memda spawned right now run?", which is exactly the value a cached
// module object would get wrong after a working-tree update. `file` is a seam for
// tests (and for callers holding a candidate path).
function readOnDiskPairProtocol(file = PAIR_PROTOCOL_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* expected: a missing/unreadable protocol file is a broken checkout, not a
       restart blocker — callers fail open and tests/ctm-memda-pair-protocol.test.js
       reports it. */
    return UNREADABLE;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* expected: malformed JSON is the same broken-checkout case as an unreadable
       file — the callers fail open rather than refusing a restart. */
    return UNREADABLE;
  }
  const version = parsed === null || typeof parsed !== 'object' ? undefined : parsed.version;
  // A version that is not a positive safe integer cannot be compared against a boot
  // capture, so it is unreadable rather than 0 — a 0 would silently read as "older".
  if (!Number.isSafeInteger(version) || version <= 0) return UNREADABLE;
  return { ok: true, version };
}

module.exports = { PAIR_PROTOCOL_FILE, readOnDiskPairProtocol };
