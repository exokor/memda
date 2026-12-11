'use strict';
// A member whose CURRENT tip has already failed, on identities that
// are not main's own debt, is not drawn into a train again.
//
// WHY. `land stats` measures pMember 0.30 and `stats.maxUnchangedStarts` 20: a job whose tip
// already failed is re-drawn, re-built into a train and re-gated — most gate-slot hours landed
// nothing. Zuul's NNFI rule is the same idea: a change already known red is not
// re-tested, and the items behind it go forward without it. Here there is one slot, so the rule is
// "hold the known-red member, gate the rest".
//
// WHERE THE EVIDENCE IS. The job record's own failure outcome — `job.lastFailure` (written by the
// start cap, `queue-batches.js`) — carries `{ reason, at, gateLog, failingFiles }` and, on a record
// written by a caller that stamps it, `identities` (persisted identityKeys). Main's own debt is the
// base-red set (`base-red.js#baseRedFor`); a failure whose every name is in it is NOT this member's
// and is drawn exactly as today.
//
// PURE: no fs, no git, no queue, no clock — one job record and one base-red set in, one verdict out —
// so the rule is testable without a repository. The caller (batch-runner/parts/02-fail-memo.js) reads
// the evidence and records the hold through the queue's own hold API.

const failureIdentity = require('./failure-identity');
const { boolFlag } = require('../env-flags');

// On in source, off only when the operator says so (`LAND_KNOWN_RED_HOLD=0` restores today's draw).
// Read per call, never at load, so a long-lived runner and a test each see the environment their
// process was started with — the same rule every sibling `LAND_*` switch follows.
function knownRedEnabled() {
  return boolFlag('LAND_KNOWN_RED_HOLD', true);
}

// The comparable name of one identity. A persisted identityKey (`kind\0phase\0field`) compares as its
// FIELD — the file or command the gate named — and a bare path (what `lastFailure.failingFiles`
// carries) is already its own name. `kind` and `phase` are deliberately dropped, exactly as
// `base-red.js` drops them: the phase a file failed under is not what makes it red, while the file
// itself is red either way.
function comparableName(name) {
  const parsed = failureIdentity.parseIdentityKey(name);
  return parsed ? parsed.key : String(name);
}

// Every name one `lastFailure` record carries, in the record's own spelling, deduplicated on the
// comparable form so a record that names the same file as both an identity and a path is one name.
// `[]` when the record names nothing: a failure nobody can point at never holds a member.
function failureNames(lastFailure) {
  const out = [];
  const seen = new Set();
  const lists = [
    Array.isArray(lastFailure.identities) ? lastFailure.identities : [],
    Array.isArray(lastFailure.failingFiles) ? lastFailure.failingFiles : [],
  ];
  for (const raw of [...lists[0], ...lists[1]]) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    const key = comparableName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

// Is this failure ABOUT the job's current tip? A record that stamps its own tip is the authority: a
// lastFailure from an older tip is evidence about code that is no longer there. A record that carries
// no stamp is tied to the tip its START counter names — the same predicate the start cap uses
// (`startsForTip`, lib/landing/queue/parts/01-max-unchanged.js: `starts.tip === job.tip`), plus its
// `count > 0` half, because a RE-TIP writes `starts = { tip: newTip, count: 0 }`
// (`retipQueuedJob`): without the count, a stale lastFailure would re-hold the very job the re-tip
// just released. A job with no tip at all is never held.
function onCurrentTip(job) {
  const lastFailure = job.lastFailure;
  if (typeof lastFailure.tip === 'string' && lastFailure.tip) return lastFailure.tip === job.tip;
  const starts = job.starts;
  if (!starts || typeof starts !== 'object') return false;
  return starts.tip === job.tip && Number.isInteger(starts.count) && starts.count > 0;
}

// The comparable-name set of `baseRedFor`'s identityKeys, or an empty set for anything that is not a
// set of strings (a caller that measured nothing subtracts nothing — `[]` names no debt of main's).
function baseRedNames(baseRedSet) {
  const out = new Set();
  if (!(baseRedSet instanceof Set)) return out;
  for (const key of baseRedSet) {
    if (typeof key === 'string' && key) out.add(comparableName(key));
  }
  return out;
}

/**
 * PURE: is this job known red on its CURRENT tip, on names that are not main's own debt?
 *
 * @param {object} job the job record (read fresh: `job.tip`, `job.lastFailure`, `job.starts`)
 * @param {Set<string>} baseRedSet `baseRedFor(root)`'s evidence — the identityKeys main is red on
 * @returns {{red: boolean, identities: string[]}} `red` true only when the record names a current-tip
 *   failure with at least one name outside `baseRedSet`; `identities` is exactly those names (the
 *   reason to hold, in the record's own spelling), and `[]` whenever `red` is false.
 */
function knownRed(job, baseRedSet) {
  const clear = { red: false, identities: [] };
  if (!job || typeof job !== 'object') return clear;
  if (!job.lastFailure || typeof job.lastFailure !== 'object') return clear;
  if (typeof job.tip !== 'string' || !job.tip) return clear;
  if (!onCurrentTip(job)) return clear;
  const names = failureNames(job.lastFailure);
  if (!names.length) return clear;
  const baseRed = baseRedNames(baseRedSet);
  const identities = names.filter((name) => !baseRed.has(comparableName(name)));
  return identities.length ? { red: true, identities } : clear;
}

module.exports = {
  knownRed,
  knownRedEnabled,
};
