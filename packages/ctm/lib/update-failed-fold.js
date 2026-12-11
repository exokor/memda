'use strict';

// create-memda's
// install()/update() write a visible failure record — <installRoot>/update-failed.json
// { step, reason, remediation, at, version } — for the LAST failed attempt (cleared at the
// start of every attempt and after a fully successful one). When the spawned
// `npx create-memda@latest update` exits nonzero, apiUpdatesApply's markApplyFailed only knows
// "the updater died" — it can't say WHY. This module reads that file (when fresh) and folds its
// step/reason/remediation into the applyError string surfaced to the UI, so the user sees the
// real cause instead of a bare exit-code message.

const fs = require('fs');
const path = require('path');

const DEFAULT_FRESH_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

function updateFailedPath(installRoot) {
  return path.join(installRoot, 'update-failed.json');
}

// Returns the parsed record when the file exists, parses, and is fresh (written within
// freshWithinMs of `now`) — otherwise null. A stale record (from some earlier, unrelated
// failure) must never be folded into a NEW apply's error, so freshness is load-bearing, not
// cosmetic.
async function readFreshUpdateFailedRecord(installRoot, { freshWithinMs = DEFAULT_FRESH_WINDOW_MS, now = Date.now() } = {}) {
  let raw;
  try {
    raw = await fs.promises.readFile(updateFailedPath(installRoot), 'utf8');
  } catch {
    return null;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return null;
  }
  const at = Date.parse(record && record.at);
  if (!Number.isFinite(at)) return null;
  if (now - at > freshWithinMs || now - at < -freshWithinMs) return null; // also reject future-dated clock-skew garbage
  return record;
}

// Folds a fresh update-failed.json record into a base error message. Returns the ORIGINAL
// baseError unchanged when no fresh record is found (never fabricates detail that isn't there).
async function foldUpdateFailedIntoApplyError(installRoot, baseError, opts) {
  const record = await readFreshUpdateFailedRecord(installRoot, opts);
  if (!record) return baseError;
  const parts = [baseError];
  if (record.step) parts.push(`step=${record.step}`);
  if (record.reason) parts.push(record.reason);
  if (record.remediation) parts.push(`try: ${record.remediation}`);
  return parts.filter(Boolean).join(' — ');
}

module.exports = {
  updateFailedPath,
  readFreshUpdateFailedRecord,
  foldUpdateFailedIntoApplyError,
};
