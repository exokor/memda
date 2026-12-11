'use strict';
// The fence's OBSERVATION file and the lines `land status` prints, moved OUT of
// `merge-first.js` (which sits at the 1500-line file-size ceiling). The only behaviour added is one
// line: a `load_attributed` hold — the new reason — is printed with the identities a reader
// can act on, in the form the STALE line already uses.
//
// `shortSha` lives here because the new line must use the SAME helper as the old one so
// the reason code cannot drift in formatting. `merge-first.js` re-exports `shortSha`, `statusLines`,
// `fenceStatePath` and `noteFenceObservation` unchanged, so the public contracts still hold; this
// module requires nothing from merge-first (no dependency cycle).
//
// The line builders are pure (no repository, no clock — the caller passes the `statusSummary` object);
// `noteFenceObservation` is the one writer, tmp+rename like every other state file.

// The observation file ONE verifier run leaves behind and `land status` reads: which V the run left in
// place, when that V was FIRST seen on a target that had moved past it, how many runs in a row left it
// there, and whether the alarm for that V has already fired. Under the landing root (shared by every
// worktree of the repo).
const path = require('path');
const state = require('./state');

const FENCE_STATE_FILE = 'fence-state.json';

// The one short-sha spelling every fence line uses (12 chars, matching the sha quotes elsewhere).
function shortSha(sha) {
  return sha ? String(sha).slice(0, 12) : '';
}

function fenceStatePath(root) {
  return path.join(root, FENCE_STATE_FILE);
}

function readFenceState(root) {
  if (!root) return null;
  try {
    return state.readJsonSafe(fenceStatePath(root));
  } catch (error) {
    /* REPORT: an unreadable observation file is "no observation yet", never a stale fence nobody saw */
    return null;
  }
}

// One verifier run's observation. `advanced` = this run moved V onto the tip it gated. `since` is
// stamped the FIRST time V is seen on a target that has moved past it, and kept until V changes; so a
// fence that keeps failing for hours reports the hour it first went behind, not the last run.
// That is literally the reset predicate now — V ALONE, never `(V, tip)`, so a
// landing that moves main past V cannot re-stamp the clock and silence the alarm.
// The run also stamps WHY it held — reason, job, actionable identities (≤ 8) — null on an advance.
// `holdNewIdentities` is the subset triage proved NOT base-red at V, beside
// `holdIdentities` (the full, actionable list). An `unclassified_fail` hold carries the uncovered phase in
// `holdIdentities` and its introduced subset here, so the probe replays only identities proven new against
// V — never one that may be base-red. On an advance, `validatedClean` records whether the
// advance that certified this V was a clean one (`advance`/`advance_cached`), which is what lets the next
// run gate with `--fail-fast`; null on everything else ("unknown", never a clean claim).
// `holdUnprobed` (default `[]`, the same
// ≤ 8 cap as `holdIdentities`) names the identities a bounded probe did NOT reach — never spelled as
// failing — and `probeAt` (default `null`) is the tip that probe ran at. Both are cleared
// on an advance, like every other hold field, so an older state file carrying neither still reads.
// This adds `holdUnmeasured` (default `[]`): the phases THIS run reported INCONCLUSIVE (never
// failures), which the probe/tip-rerun read to refuse an advance over a phase nobody measured.
function noteFenceObservation(root, { validated = null, tip = null, verdict = null, identities = [], advanced = false, holdReason = null, holdJobId = null, holdIdentities = null, holdNewIdentities = null, holdUnprobed = [], holdUnmeasured = null, probeAt = null, validatedClean = null, advancedAt = null, holdNarrow = null, accounted = null, decision = null, decidedBy = null, now = Date.now() } = {}) {
  const previous = readFenceState(root) || {};
  const at = new Date(now).toISOString();
  const keys = Array.isArray(identities) ? identities.slice() : [];
  // WHEN this run moved V onto the tip it gated (epoch ms), beside `since` — without it
  // "verdict → fence advance" cannot be formed from the state file at all. `advanced` stays the
  // boolean every metric row already carries; a caller that does not stamp one gets this run's own
  // `now`, and a run that did NOT advance records null (kept only while V itself is unchanged below).
  const advancedAtMs = advanced ? (Number.isFinite(advancedAt) ? advancedAt : now) : null;
  let next;
  if (advanced) {
    next = { validated: tip, tip, since: null, unchanged: 0, lastVerdict: verdict, identities: keys, alarmed: null, at, advancedAt: advancedAtMs };
  } else if (!validated) {
    next = { validated: null, tip, since: null, unchanged: 0, lastVerdict: verdict, identities: keys, alarmed: null, at };
  // The reset predicate is V ALONE. Keying it on `(V, tip)` as well re-stamped
  // `since` and reset `unchanged` on every landing that moved main past V, so under continuous landing
  // the staleness window was unreachable and the alarm could never fire — a multi-day outage with many runs
  // and no advances. A moved tip no longer stops the clock; only a CHANGE OF V does.
  } else if (previous.validated === validated) {
    next = {
      ...previous, tip, since: previous.since || at, unchanged: Number(previous.unchanged || 0) + 1,
      lastVerdict: verdict, identities: keys, at,
    };
  } else {
    next = { validated, tip, since: at, unchanged: 1, lastVerdict: verdict, identities: keys, alarmed: null, at };
  }
  // Both new fields follow `holdIdentities`'s own rule — cleared on an advance, and the
  // caller passing nothing is null (never an inherited value from the run before).
  Object.assign(next, advanced
    ? { holdReason: null, holdJobId: null, holdIdentities: null, holdNewIdentities: null, holdUnprobed: null, holdUnmeasured: null, probeAt: null, validatedClean: validatedClean === true, holdNarrow: null,
      // WHY every red was already owned, on the one advance word that needs it — the
      // `[{identity, by, ref}]` rows `accountFor` returned, dropped on every other observation (a
      // `advance_no_new` names no new red, and a hold is not an advance).
      accounted: Array.isArray(accounted) ? accounted.slice() : null }
    : {
      holdReason, holdJobId, holdIdentities: (Array.isArray(holdIdentities) ? holdIdentities : keys).slice(0, 8),
      // The EM's narrowing disclosure: what `narrowDue` decided for THIS run — `null` when
      // it narrowed (the pick is the run's own `tip`), `{steps:0, reason}` when it refused, or
      // `{steps, of, files}` when the milestone's own selection did not fit the budget. Stored so
      // `land status` can say the run saved nothing instead of silently implying a narrowing it did not
      // make; cleared on an advance exactly like every other hold field.
      holdNarrow: holdNarrow && typeof holdNarrow === 'object' ? holdNarrow : null,
      holdNewIdentities: Array.isArray(holdNewIdentities) ? holdNewIdentities.slice(0, 8) : null,
      // `holdUnprobed` — the identities the whole-probe budget did not reach,
      // which are NEVER spelled as failing — takes the same ≤ 8 cap as `holdIdentities`; `probeAt` —
      // the tip the probe ran at. Both default (`[]` / `null`) so an OLDER state file
      // with neither field still reads, and both are cleared on an advance exactly like the two above.
      holdUnprobed: (Array.isArray(holdUnprobed) ? holdUnprobed : []).slice(0, 8),
      // `holdUnmeasured` — the phases the run itself reported INCONCLUSIVE, so the
      // next probe/tip-rerun refuses to advance `validated` over a phase nobody measured. Unlike its
      // siblings it is NOT truncated: `identities`/`holdIdentities` are display-capped only because the
      // probe's reference set also carries the uncapped `identities`, but an INCONCLUSIVE phase appears in
      // NO other field, so dropping one here would re-open the exact silent skip this closes (≤ ~25 phases).
      holdUnmeasured: Array.isArray(holdUnmeasured) ? holdUnmeasured.slice() : [],
      probeAt: probeAt || null, validatedClean: null,
      // V's advance stamp belongs to V, so a hold on the SAME V keeps it and a hold on a
      // new V clears it — the same rule `since`/`unchanged` already follow.
      advancedAt: previous.validated === validated && Number.isFinite(previous.advancedAt) ? previous.advancedAt : null,
      // Cleared on EVERY non-advance observation — the rows describe the advance that just
      // happened, never a run that held or advanced over nothing new.
      accounted: null,
    },
  { holdAt: now });
  // EVERY observation names WHAT decided V — the fence decision word and the verify
  // job that made it (e.g. `advance_accounted` / `hold` and `verify-main-0000`) — so the two
  // writers of `verdicts/<tree>.json` (a job gate and a post-merge verify) and the fence state can be
  // told apart by role, never by guess. Additive: a caller that passes neither stores null, and a
  // legacy row carrying neither still reads (every reader treats absence as "legacy", never an error).
  next.decision = decision || null;
  next.decidedBy = decidedBy || null;
  try {
    state.writeJsonAtomic(fenceStatePath(root), next);
  } catch (error) {
    /* REPORT: the observation is evidence about the fence, never a verdict about the run — losing the
       file loses the alarm's clock, never the run's result */
    return null;
  }
  return next;
}

// A key is `kind\u0000phase\u0000key` — the field separator is a NUL, which a terminal prints as
// nothing at all. A human line spells it, and the JSON payload keeps the canonical key untouched.
function identityList(keys) {
  const list = Array.isArray(keys) ? keys.filter((key) => key !== null && key !== undefined && key !== '') : [];
  if (!list.length) return '';
  return ` [${list.map((key) => String(key).replace(/\u0000/g, ':')).join(', ')}]`;
}

// WHY the fence is holding — the reason code, the job that decided it, when, and the
// identities a reader can act on — or `null` when nothing is holding it (an advance, or a repository
// that never took merge-first). `hold.at` is the ms stamp `noteFenceObservation` writes.
function fenceHoldLine(summary) {
  const hold = summary && summary.fenceHold;
  if (!hold || !hold.reason) return null;
  const job = hold.jobId ? ` (job ${hold.jobId})` : '';
  const at = Number.isFinite(hold.at) ? ` since ${new Date(hold.at).toISOString()}` : '';
  return `fence hold: ${hold.reason}${job}${at}${identityList(hold.identities)} — re-run: land verify`;
}

// The ONE line `land status`
// prints to NAME what decided V — the verify job, its verdict and the decision word — beside the fence's
// own age and the debt the advance accounted for. This is the answer to a common confusion: a pre-land
// job-gate PASS (`verdicts/<tree>.json` with `role: 'job_gate'`) is never a fence input, and this line
// names the run that WAS. Pure over the `fence-state.json` record: a legacy row
// carries none of `decision`/`decidedBy`/`accounted` and prints just `V <sha12>` — never a throw — and
// `null` for a record with no `validated`. `age` is only shown once an advance stamped `advancedAt`, and
// the debt count only on an `advance_accounted` (the one observation that writes `accounted`).
function formatFenceLine(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return null;
  const sha = shortSha(state.validated);
  if (!sha) return null;
  const segments = [];
  if (Number.isFinite(state.advancedAt)) {
    const hours = Math.max(0, now - state.advancedAt) / 3600000;
    segments.push(`age ${hours.toFixed(1)}h`);
  }
  // The deciding job: written as `decidedBy`; a legacy row names the same job as `holdJobId`.
  const decidedBy = state.decidedBy || state.holdJobId || null;
  // The decision word; a legacy row carries only `holdReason`.
  const outcome = state.decision || state.holdReason || null;
  if (decidedBy || state.lastVerdict || outcome) {
    const job = decidedBy || 'unknown';
    const verdict = state.lastVerdict || 'none';
    segments.push(`last verify ${job} ${verdict}${outcome ? ` → ${outcome}` : ''}`);
  }
  if (Array.isArray(state.accounted)) segments.push(`accounted ${state.accounted.length}`);
  return segments.length ? `V ${sha} ${segments.join(' · ')}` : `V ${sha}`;
}

// The EM's narrowing disclosure. A milestone-narrowed run
// plans from the fence `V` (`test-gate.sh`'s `--plan-base "$PLAN_BASE"`), so a
// milestone whose OWN selection is over `LAND_VERIFY_MILESTONE_FILES` plans the same BROAD range a
// whole-range run would: the narrowing saved nothing. Printed beside the hold line so that is visible,
// never implied. `null` when the run narrowed inside the budget (a real saving) or when there is no
// narrowing record at all — a repository that never took merge-first prints the old lines byte for byte.
function narrowingLine(summary) {
  const narrow = summary && summary.narrowing;
  if (!narrow) return null;
  if (Number(narrow.steps) > 0) {
    if (narrow.overBudget !== true) return null;
    return `narrowing: milestone ${narrow.steps} of ${narrow.of} step(s) selected ${narrow.files} files — over the budget, so the run still plans V..tip broad and saves nothing`;
  }
  return `narrowing: not applied (${narrow.reason || 'milestone unavailable'}) — this run verifies main's newest tip`;
}

// The DRIFT ALARM's own line (see `drift-brake.js`'s header) — the over-cap reading
// (`ahead` unverified commits ahead of V, against `max`) — printed beside the STALE and hold lines
// rather than folded into them. The brake's admission pause was removed, so the line states the
// MEASUREMENT and nothing else ("admission is not paused"); it is an alarm to read, never a gate.
// `null` when `summary.drift` is absent — at or under the cap, or an unmeasured range
// (`driftReading` decides that; the caller walks `V..tip` once).
function driftAlarmLine(summary) {
  const drift = summary && summary.drift;
  if (!drift || !Number.isFinite(drift.ahead)) return null;
  return `drift alarm: ${drift.ahead} unverified commit(s) ahead of ${shortSha(summary.validated)} `
    + `(LAND_MAX_UNVERIFIED=${drift.max}) — admission is not paused; the measurement is an alarm only`;
}

// The queue-owned
// fixer's own clause, appended to the summary line. `running` when a fixer session is live, `idle` when none
// is but today already saw a spawn, and NOTHING at all when the summary carries no fixer, no live
// session and no spawn — a repository that never ran a fixer prints the old line byte for byte.
function fixerClause(fixer) {
  if (!fixer) return '';
  const count = (value) => (Number.isFinite(value) ? String(value) : '0');
  const spawns = Number.isFinite(fixer.spawnsToday) ? fixer.spawnsToday : 0;
  if (fixer.live) return ` · fixer running (${count(fixer.spawnsToday)}/${count(fixer.maxPerDay)} today)`;
  if (spawns > 0) return ` · fixer idle (${spawns}/${count(fixer.maxPerDay)} today)`;
  return '';
}

// `· fixer gave up on <n> (<ids>)` for the OPEN requests the fixer escalated. The ids
// are the same 12-char prefix the fence lines use, at most five of them, then `…` — a red the owner
// must act on is named, the rest are counted.
const ESCALATED_ID_MAX = 5;

function escalationClause(escalated) {
  const list = Array.isArray(escalated) ? escalated.filter((entry) => entry && entry.id) : [];
  if (!list.length) return '';
  const ids = list.slice(0, ESCALATED_ID_MAX).map((entry) => String(entry.id).slice(0, 12));
  if (list.length > ESCALATED_ID_MAX) ids.push('…');
  return ` · fixer gave up on ${list.length} (${ids.join(', ')})`;
}

// The ONE line `land status` prints for the never-block loop — the automatic actions
// inside the rolling caps, the per-action split of the last day, and the fix requests still waiting on a
// session — so a stalled loop is visible without reading metrics. The summary appends the fixer's state
// and the reds it gave up on. `null` for a null summary (a repo that never took merge-first, or a
// landing root this section could not read), which makes the caller's `if (line)` guard the whole
// integration.
function neverBlockLine(summary) {
  if (!summary) return null;
  const caps = summary.caps || {};
  const byAction = summary.byAction24h || {};
  const count = (value) => (Number.isFinite(value) ? String(value) : '0');
  return `never-block: 1h ${count(summary.lastHour)}/${count(caps.perHour)}`
    + ` · 24h ${count(summary.lastDay)}/${count(caps.perDay)}`
    + ` (revert ${count(byAction.revert)} · quarantine ${count(byAction.quarantine)}`
    + ` · regenerate ${count(byAction.regenerate)} · fix_forward ${count(byAction.fix_forward)})`
    + ` · fix requests ${count(summary.openFixRequests)} open, ${count(summary.unstartedFixRequests)} unstarted`
    + ` · code red ${count(summary.openCodeReds)}`
    + fixerClause(summary.fixer)
    + escalationClause(summary.escalated);
}

// The printed lines: `validated: <sha> (N commits behind main)` plus one line per open culprit. A
// fence that has gone stale prints the STALE form instead — the same sha, then why a reader should care:
// `validated: <sha12> STALE (<n> behind, since <iso>; last verifier: FAIL [<ids>])`. An empty array for
// a null summary, so the caller's loop is unconditional.
// The queue self-check's own line — `self-check: ok`, `<n> firing (…)`, or
// `self-check: not armed` when CTM has not been restarted since it shipped (the self-check is the
// alarm for its own staleness). The READER lives here, beside `readFenceState`, and not in
// `./queue-self-check`: that module requires `./queue`, and this file is loaded BY `./queue-read-models`
// on the `./queue` boot path, so requiring it back would be a require cycle
// (`tools/dependency-lint.js`). The state file's NAME is pinned equal to
// `./queue-self-check#SELF_CHECK_STATE_FILE` by tests/landing-queue-self-check.test.js.
const SELF_CHECK_STATE_FILE = 'self-check.json';

/** The tick's state document, read safely: `null` for an absent/unreadable file (the caller prints
 *  `not armed`), never a throw. */
function readSelfCheckState(root) {
  if (!root || typeof root !== 'string') return null;
  return state.readJsonSafe(path.join(root, SELF_CHECK_STATE_FILE));
}

/** `null` for a caller with no landing root (it prints no line at all), else the one line above. */
function selfCheckLine(root) {
  if (!root || typeof root !== 'string') return null;
  const document = readSelfCheckState(root);
  if (!document) return 'self-check: not armed';
  const firing = Object.keys(document.firing && typeof document.firing === 'object' ? document.firing : {}).sort();
  if (firing.length === 0) return 'self-check: ok';
  return `self-check: ${firing.length} firing (${firing.join(', ')})`;
}

function statusLines(summary, { root = null } = {}) {
  if (!summary) return [];
  const sha = shortSha(summary.validated) || 'none';
  const behind = summary.behind === null ? '?' : String(summary.behind);
  const stale = summary.stale;
  const identities = stale ? identityList(stale.identities) : '';
  const lines = [stale
    ? `validated: ${sha} STALE (${behind} behind, since ${stale.since || 'unknown'}; last verifier: ${stale.lastVerdict || 'none'}${identities})`
    : `validated: ${sha} (${behind} commit(s) behind main)`];
  // The `V …` line that NAMES what decided V (the verify job, its verdict, the
  // decision word, the fence's age and any accounted debt). Read from the raw `fence-state.json` the
  // caller's root points at and printed ONLY when a landing root is given — the same rule as the
  // self-check line below, so a summary-only caller (and every earlier golden) is byte-identical.
  const vLine = root ? formatFenceLine(readFenceState(root)) : null;
  if (vLine) lines.push(vLine);
  // The hold reason (e.g. `load_attributed`) with its actionable identities, beside the
  // STALE line rather than folded into it — a hold is a reason to look, whether or not it is old.
  const hold = fenceHoldLine(summary);
  if (hold) lines.push(hold);
  // The drift alarm's over-cap reading, an advisory line beside
  // the hold line — the queue may run over its unverified bound, and this is where a reader sees it.
  const driftAlarm = driftAlarmLine(summary);
  if (driftAlarm) lines.push(driftAlarm);
  // The EM's narrowing disclosure, beside the hold line: what this run's milestone narrowing actually
  // bought, or why it was skipped.
  const narrowing = narrowingLine(summary);
  if (narrowing) lines.push(narrowing);
  for (const entry of summary.open) {
    lines.push(`post-merge culprit: ${entry.label || entry.identity || 'a failing check'}`
      + ` on ${shortSha(entry.verifierTip)} (job ${entry.jobId}) — re-run: ${entry.rerun || '(see the job log)'}`);
  }
  // The self-check line. Printed ONLY when the caller hands us a landing root, so a
  // summary-only caller (and every earlier golden) is byte-identical: `statusReport` is the one caller
  // that does (see `merge-first.js#statusReport`).
  const selfCheck = selfCheckLine(root);
  if (selfCheck) lines.push(selfCheck);
  return lines;
}

module.exports = { FENCE_STATE_FILE, SELF_CHECK_STATE_FILE, shortSha, fenceStatePath, readFenceState, readSelfCheckState, selfCheckLine, noteFenceObservation, statusLines, fenceHoldLine, formatFenceLine, driftAlarmLine, narrowingLine, neverBlockLine };
