'use strict';
// The REVERT-AHEAD probe, the second guard against stale-tip duplicate quarantines.
//
// WHY IT IS NEEDED. `never-block-settle.js#settle` decides from ONE pair of facts: the verified tip
// and the members landed in `base..tip`. It does not ask the next question — "was this red already
// handled by a REVERT of a culprit inside `base..tip` that lands AHEAD of the tip we are looking
// at?". Without that question, a stale FAIL is re-decided from scratch by a walk that cannot see
// the in-flight revert, so each walk builds its OWN quarantine commit for the same red.
//
// WHAT THIS IS. A small, nearly-pure reader: given the queue's jobs, the landed members, the red's units
// and unattributable identities, the verified tip and the target head, it answers ONE question — is there
// a revert job that (a) reverts a member of this range, (b) lands AHEAD of the verified tip, and (c)
// names EVERY identity of this red? When all three hold, the red is already handled: `settle` writes its
// one `never_block` row (`action: 'revert'`, `reason: 'revert_ahead'`) and opens no quarantine, no fix
// request and no revert of its own.
//
// ALL-OR-NOTHING. A revert covers this red only when EVERY unit and EVERY unattributable key is named by
// its identities — the smallest miss returns `null` and the settle runs exactly as it does today. There is
// no partial filtering: a red half-covered by a revert is a DIFFERENT red, and acting on it is `settle`'s
// existing business, not this probe's.
//
// PURE apart from the injected `isAncestor(a, b)` probe (the ONE git read; injectable so the unit tier
// drives the whole truth table with no repository). `queue` is required for the canonical ACTIVE_STATES
// vocabulary (`bin/landing-state-vocab-lint.js`: a state set may only be spelled in its one owner) — the
// queue does not require this module, so there is no cycle.

const queue = require('./queue');
const failureIdentity = require('./failure-identity');

// The job id a landed-member record is addressed by — `never-block.js#memberIdOf`'s spelling, plus
// `jobId` first because that is the field a `revertOf.jobId` (a queue job id) is compared against.
function memberJobIds(member) {
  if (!member || typeof member !== 'object') return [];
  const ids = [];
  if (typeof member.jobId === 'string' && member.jobId) ids.push(member.jobId);
  if (typeof member.id === 'string' && member.id && member.id !== member.jobId) ids.push(member.id);
  const job = member.job;
  if (job && typeof job.id === 'string' && job.id && !ids.includes(job.id)) ids.push(job.id);
  return ids;
}

// The identity-key spelling of a revert's identities: an object through `failureIdentity.identityKey`
// (`kind\0phase\0key`), a string kept verbatim (a caller that already holds keys).
function identityKeySet(identities) {
  const set = new Set();
  for (const identity of Array.isArray(identities) ? identities : []) {
    if (typeof identity === 'string' && identity) set.add(identity);
    else if (identity && typeof identity === 'object') set.add(failureIdentity.identityKey(identity));
  }
  return set;
}

// Does the identity set NAME this file? A `test` key's third field is the repo/project-relative path, and
// a reader may spell the same file with or without its project directory — so the match is exact OR a
// `<file>`/`<key>` tail, `failure-identity.js#identityNamesFile`'s rule (kept local because that helper
// is not exported and `failure-identity.js` is not this task's to widen).
function setNamesFile(set, file) {
  const want = String(file).replace(/\\/g, '/');
  if (!want) return false;
  for (const key of set) {
    const parsed = failureIdentity.parseIdentityKey(key);
    if (!parsed || parsed.kind !== 'test' || !parsed.key) continue;
    const have = String(parsed.key).replace(/\\/g, '/');
    if (have === want || have.endsWith(`/${want}`) || want.endsWith(`/${have}`)) return true;
  }
  return false;
}

// Is this ONE unit named by the revert's identities? A file-bearing unit (a `test` unit, or a `static`
// one that printed paths) matches when its file — or every one of its own `paths` — is named; a
// file-less unit (a `lint`/`phase` unit) matches on its PHASE key (`phase\0<p>\0<p>`), or on its own
// `identityKey` when the caller carries one.
function unitCovered(set, unit) {
  if (!unit || typeof unit !== 'object') return false;
  if (typeof unit.identityKey === 'string' && unit.identityKey && set.has(unit.identityKey)) return true;
  const file = unit.file || null;
  if (file) return setNamesFile(set, file);
  const paths = Array.isArray(unit.paths) ? unit.paths.filter(Boolean) : [];
  if (paths.length) return paths.every((candidate) => setNamesFile(set, candidate));
  const phase = unit.phase ? String(unit.phase) : '';
  if (!phase) return false;
  return set.has(failureIdentity.identityKey({ kind: 'phase', phase, key: phase }));
}

// ALL-OR-NOTHING coverage: every unit AND every unattributable key (already in the identity-key
// spelling) must be named, and the red must NAME something — a run that named nothing is not this
// probe's to suppress (it takes `settle`'s existing `hold`/`main_red_no_units` path).
function identitiesCoverReds(set, { units, unattributable }) {
  let matched = 0;
  for (const unit of Array.isArray(units) ? units : []) {
    if (!unitCovered(set, unit)) return false;
    matched += 1;
  }
  for (const key of Array.isArray(unattributable) ? unattributable : []) {
    if (!set.has(key)) return false;
    matched += 1;
  }
  return matched > 0;
}

// Does this revert job land AHEAD of the verified tip? A LANDED one must be an ancestor of the target
// head (it is on main) and NOT an ancestor of the verified tip (the tip predates it). An IN-FLIGHT one
// (queued/in_progress) has not landed at all, so its own commit must not be in the tip's history.
function landsAhead(job, { targetHead, verifierTip, ancestor }) {
  if (job.state === 'landed') {
    const commit = job.train || job.tip;
    if (!commit) return false;
    // `=== true` / `=== false`, never truthiness: a probe that threw answers null, and null must
    // never read as "not an ancestor of the verified tip" (that would suppress a real red).
    return ancestor(commit, targetHead) === true && ancestor(commit, verifierTip) === false;
  }
  if (queue.ACTIVE_STATES.includes(job.state)) {
    return Boolean(job.tip) && ancestor(job.tip, verifierTip) === false;
  }
  return false;
}

/**
 * The revert job that already handles this red, or `null`.
 *
 * @param {{jobs?: object[], members?: object[], units?: object[], unattributable?: string[],
 *          verifierTip?: string|null, targetHead?: string|null, isAncestor?: (a: string, b: string) => boolean}} input
 * @returns {{job: string, culpritJobId: string, commit: string|null}|null}
 */
function findRevertAhead({ jobs, members, units, unattributable, verifierTip, targetHead, isAncestor } = {}) {
  if (typeof isAncestor !== 'function' || !targetHead || !verifierTip) return null;
  // A probe that THROWS (the commit is gone, the object is unreadable) is "could not check", never "it
  // lands ahead": the conservative direction here is to let the settle run as it does today.
  const ancestor = (a, b) => {
    if (!a || !b) return false;
    try {
      return Boolean(isAncestor(a, b));
    } catch (error) {
      /* REPORT: an unreadable ancestry probe must never turn into a suppression — the red is settled the
         ordinary way and the failed probe is named on stderr */
      process.stderr.write(`[revert-ahead] ancestry probe failed (${a}..${b}): ${(error && error.message) || error}\n`);
      return null;
    }
  };
  const memberIds = new Set();
  for (const member of Array.isArray(members) ? members : []) {
    for (const id of memberJobIds(member)) memberIds.add(id);
  }
  if (!memberIds.size) return null;
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || typeof job !== 'object' || job.kind !== 'revert') continue;
    const culpritJobId = job.revertOf && job.revertOf.jobId;
    if (typeof culpritJobId !== 'string' || !culpritJobId || !memberIds.has(culpritJobId)) continue;
    if (!landsAhead(job, { targetHead, verifierTip, ancestor })) continue;
    const set = identityKeySet(job.revertOf.identities);
    if (!set.size) continue;
    if (!identitiesCoverReds(set, { units, unattributable })) continue;
    return { job: job.id, culpritJobId, commit: job.train || job.tip || null };
  }
  return null;
}

module.exports = { findRevertAhead };
