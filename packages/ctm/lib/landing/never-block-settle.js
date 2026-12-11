'use strict';
// THE SIDE-EFFECTING HALF of the never-block decision.
//
// `never-block.js#decide` is pure and returns one action. This module is the only place that TURNS that
// action into work: the revert (`auto-revert.js`), the fix-request file (`fix-request.js`), the
// post-merge verdict record (`merge-first.js#recordPostMergeVerdict`) and the ADVISORY culprit scan
// (`culprit.js`). It is
// called from exactly one place — `merge-first.js#settleCulprit`, immediately after the base
// classification and BEFORE the identity-count early returns, because a phase-only red has no "new"
// identity but is exactly what must act on.
//
// Two rules keep this honest:
// * EVERY call writes exactly ONE `never_block` metrics row (its own event, beside the
//     `verify_culprit` row the caller still writes), so a held FAIL with no row is visible as a bug.
// * the advisory scan runs only AFTER a fix-forward request is written, only annotates it,
//     and never calls `buildRevert`/`enqueueRevert`. The revert decision is made from git alone.
//
// Every dependency is injectable (`deps`) so the whole dispatch is testable without a gate, a scan or a
// queue. `recordVerdict` is INJECTED by the only caller (`merge-first.js#settleCulprit`, which owns
// `recordPostMergeVerdict`): this module may not require `merge-first.js` back — not even lazily —
// because that edge is a `tools/dependency-lint.js` cycle (`never-block-settle -> merge-first`), and a
// dependency ratchet is not this task's to move. A caller that forgets is a LOUD REPORT
// (`warnMissingRecord`), never a silently lost verdict.

const queue = require('./queue');
const stats = require('./stats');
const git = require('./git');
const failureIdentity = require('./failure-identity');
const failureAttribution = require('./failure-attribution');
const never = require('./never-block');
const fixRequest = require('./fix-request');
// The stale-tip duplicate-quarantine incident: the
// revert-ahead probe. `decide()` is untouched; `settle` asks the probe BEFORE it dispatches, so a red an
// already-queued revert of a member of `base..tip` handles is never quarantined a second time.
const revertAhead = require('./revert-ahead');
// the PURE refusal classifier — no cycle risk (it requires nothing).
const quarantineOutcome = require('./quarantine-outcome');
// `settle` hashes its `quarantine_fix` request id over `requestUnits` (the test units PLUS the
// phase units of every unattributable identity) and hands that SAME id to `auto-quarantine.js#execute`,
// which must never recompute it from `decision.units` — one decision, one id.
// the two runner-side actions dispatch to. They are read as MODULE PROPERTIES at
// call time (`autoQuarantine.execute`, below), so a test can stub one without touching the other.
const autoQuarantine = require('./auto-quarantine');
const autoRegenerate = require('./auto-regenerate');
// the ONE reader of the "queue intake closed" switch, so the runner's OWN automatic write to
// a closed target is held back (see `readIntakeForWriteGate`).
const intake = require('./intake');
// the "stream verify reds" change: the reds the verifier streamed into provisional `quarantine_fix` requests while
// the run was still live. This module ABSORBS them — the settle reuses the streamed request id and promotes
// it instead of writing a second one — so the same red never becomes two requests. Requires nothing back
// (no cycle: `stream-red.js` requires only state/fix-request/failure-*).
const streamRed = require('./stream-red');
const { boolFlag } = require('../env-flags');

const { runGitRaw, revParseOrNull, isAncestor } = git;

const REVERT_DEFAULTS = require('./auto-revert');

// The identity kinds a tree can be re-run for (mirrors `culprit.RUNNABLE_KINDS`): only these can be an
// advisory scan's subject. A `phase` identity has no phase selector to run it alone.
const RUNNABLE_KINDS = Object.freeze(['lint', 'test']);

// the bound's ONE attention and ONE push, as two injectable writers.
//
// bound (`never-block.js#unresolvedRunLength`) is a COUNT over this target's own durable
// `never_block` rows, so a run that reached no verdict at all can no longer hold for ever without
// anyone being told. The writers are separate because they are separate facts: the ATTENTION is the
// queue's own durable record (`fix-request.js`, the thing `land status` prints and the fixer serves) and
// the PUSH is the owner notice. A test injects both and counts calls.
//
// neither writer changes main. The attention is written as a `code_red` request — "main's debt,
// no automatic change" — exactly the kind `executeDecision` already writes for a `run_unresolved`
// red, whose content-addressed id makes a second write a no-op. NOTHING here reverts, quarantines or
// fix-forwards; the decision's `action` is untouched.
function defaultHoldAttention(root, record) {
  const written = fixRequest.writeFixRequest(root, {
    kind: 'code_red',
    units: Array.isArray(record.units) ? record.units : [],
    evidence: record.evidence || null,
    reason: 'hold_bound',
    members: [],
    verifierTip: record.verifierTip || null,
  });
  return written.id;
}

// BLOCKER. The
// red was found at a NON-TIP verifier milestone (`{steps:1, of:17}`), and the deferral branch
// wrote NOTHING: the durable row said `fixRequest:null, job:null`, so nothing owned the red and main
// stayed red with 0 recovery actions. "No side effect on main" (no revert, no quarantine
// job, no spawned session, no member record) may suppress the ACTION; it may never suppress the RECORD.
//
// The record is a `main_red` — "main's debt, no automatic change", the one kind nothing can be executed
// from — with `reason:'milestone_deferred'`, so a reader can tell it from an ordinary main_red. It goes
// through the EXISTING idempotent writer: the same (kind, units) on the same tip re-finds the open record
// instead of rewriting it (`fix-request.js#writeFixRequest`), so a red that defers N times still has ONE
// owner — the property `tests/landing-milestone-deferral-record.test.js` proves.
function writeDeferralRecord(root, { units, evidence, verifierTip }) {
  return fixRequest.writeFixRequest(root, {
    kind: 'main_red',
    reason: 'milestone_deferred',
    units,
    evidence,
    verifierTip,
  }).id;
}

// The owner notice half, on the same best-effort seam every other landing notice uses
// (`lib/desktop-notify.js` is a no-op off darwin and swallows its own failure). The phone push rides
// the CTM-side code-red tick, which reads the request the attention writer just wrote — `bin/land.js`
// has no transport of its own.
function defaultHoldPush(record) {
  try {
    require('../desktop-notify').notifyDesktop('CTM landing: no verdict', record.summary);
  } catch (error) {
    /* REPORT: a desktop notice is best-effort (lib/desktop-notify.js is a no-op off darwin); never let
       one stop a settle */
    process.stderr.write(`[never-block] hold-bound push failed: ${(error && error.message) || error}\n`);
  }
  return null;
}

// The fallback `recordVerdict` (see the header): a caller that did not inject the real one is a loud
// REPORT and never a silently lost verdict. It cannot `require('./merge-first')` — that edge is the cycle.
function warnMissingRecord(ctx, culpritMember = null) {
  const id = (culpritMember && (culpritMember.jobId || culpritMember.id)) || 'no culprit';
  process.stderr.write(`[never-block] no recordVerdict injected; post-merge verdict for ${id} not recorded\n`);
  return null;
}

// The member id a `landedMembers` record is addressed by, matching `never-block.js#memberIdOf`.
function memberIdOf(member) {
  if (!member) return null;
  return member.id || member.jobId || null;
}

// (b) / step 2: the ONE git call the decision needs — `git log --first-parent --format=%x01%H
// --name-only <base>..<tip>` (`lib/landing/git.js#runGitRaw`, the same wrapper every landing reader
// uses). Each commit is mapped to its member through `members[].tip`; a commit no member owns contributes
// nothing (there is no session to blame, and it is about the queue's own landings). Returns
// `Map<path, Set<memberId>>`. Pure w.r.t. the repository (read-only).
function pathTouchersFromLog(workdir, base, tip, members) {
  const res = runGitRaw(workdir, ['log', '--first-parent', '--format=%x01%H', '--name-only', `${base}..${tip}`]);
  const map = new Map();
  if (res.status !== 0) return map;
  const byTip = new Map();
  for (const member of members) {
    if (member && member.tip) byTip.set(member.tip, member);
  }
  let current = null;
  for (const raw of String(res.stdout || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) continue;
    if (line.startsWith('\u0001')) {
      current = byTip.get(line.slice(1).trim()) || null;
      continue;
    }
    if (!current) continue;
    const id = memberIdOf(current);
    if (!id) continue;
    if (!map.has(line)) map.set(line, new Set());
    map.get(line).add(id);
  }
  return map;
}

// exact path match against each `landing.regenerate[]` entry's `paths` (`config.js` normalizes
// the entry to `{ paths, run }`).
function regenerateOwnerFrom(config) {
  const entries = Array.isArray(config && config.regenerate) ? config.regenerate : [];
  return (candidate) => {
    for (const entry of entries) {
      const paths = Array.isArray(entry && entry.paths) ? entry.paths : [];
      if (paths.includes(candidate)) return entry;
    }
    return null;
  };
}

// Step 1: the units this decision may act on. A `test`/`lint` unit counts only when the base
// classification (`diagnosis.identities`, measured against THIS run's base) calls it NEW versus V
// ("V passed every phase, so the failure is new in V..tip"). A `static` phase unit is kept
// whether or not the classification named it — a phase red is main's debt whatever introduced it — and
// every unattributable key is kept. The identity's own `key` field is read back out of the unit's
// `identityKey` so the match does not depend on how the two sides spell the phase.
//
// Every verifier FAIL identity — test, lint, ratchet, phase — is quarantined
// promptly, and an EXPORT-LAYOUT relay unit is kept too.
// `failure-attribution.js#exportLayoutUnits` mints one `kind:'test'` unit PER FILE the phase named, but
// keys every one of them by the PHASE identity (`phase\u0000export-layout\u0000export-layout`) rather than by its
// file. `diagnosis.identities` (`merge-first.js#newIdentities`) only ever spells a file-level
// `test\u0000<file>`, so a phase-keyed unit can NEVER match below and all of them were silently dropped
// before the request was built — which is why a fix request carried none of the four
// export-layout reds and nothing reached the export quarantine manifest. Taking the
// `static` exemption's breadth keeps them: a phase red is main's debt whatever introduced it. No other
// reader mints a `kind:'test'` unit with a phase key (`failure-attribution.js#unitsFromFailure` keys by
// the identity's own `test\u0000<phase>\u0000<file>`, and every other `PHASE_READERS` entry returns `static`
// units), so this keeps exactly the export-layout relays and nothing else. The unit's own `identityKey`
// is left alone — `quarantine-reconcile.js#destUnitForIdentity` (which is not on the settle path) mints
// the SAME phase key for the same red, so the record the reconciler writes stays byte-identical.
function selectUnits(all, diagnosis, debt = false, released = null) {
  // on the DEBT path (a FAIL-advance past a red) there is no culprit to narrow to — the
  // classification says "nothing NEW vs V" by construction — so every unit the run's own log names is
  // main's debt and must be quarantined, never silently dropped by the new-vs-V filter.
  if (debt) return { units: all.units, unattributable: all.unattributable };
  // The files a RELEASE lifted off the ledger in the
  // last `RELEASED_ROW_REQUARANTINE_MS` and which the tip's ledger does NOT carry any more — stale
  // coverage, not "not new". Read LAZILY (only when a unit is about to be dropped) so a run with nothing
  // to widen costs no git call. `released` is a Set of files, or a thunk returning one.
  let releasedFiles;
  const releasedNow = () => {
    if (releasedFiles === undefined) releasedFiles = resolveReleasedFiles(released);
    return releasedFiles;
  };
  const newFields = new Set();
  for (const identity of (diagnosis && Array.isArray(diagnosis.identities)) ? diagnosis.identities : []) {
    if (!identity) continue;
    newFields.add(`${identity.kind}\u0000${identity.key}`);
  }
  const units = [];
  for (const unit of all.units) {
    if (unit.kind === 'static') {
      units.push(unit);
      continue;
    }
    const parsed = failureIdentity.parseIdentityKey(unit.identityKey);
    // A phase-keyed unit is an export-layout RELAY (see above): kept like `static`, never dropped by the
    // new-vs-V filter a phase key can never satisfy.
    if (parsed && parsed.kind === 'phase') {
      units.push(unit);
      continue;
    }
    if (parsed && newFields.has(`${parsed.kind}\u0000${parsed.key}`)) {
      units.push(unit);
      continue;
    }
    // a `test` unit whose file a release lifted out of the ledger in the last 24 h is main's red
    // again — the release's coverage is GONE, so the classification's silence about it is not evidence
    // that nothing is wrong. Keep it; `auto-quarantine.js#buildQuarantineCommit` re-adds the row under
    // the first free `-r<N>` ref (its coverage is read from the verified tip's ledger, never from the
    // released ref), and the `Released-By:`/`Released:` trailers name what was lifted.
    const releasedFor = parsed && parsed.kind === 'test' ? releasedNow() : null;
    if (releasedFor && releasedCovers(releasedFor, parsed.key)) units.push(unit);
  }
  return { units, unattributable: all.unattributable };
}

// =================================================================================================
// (the "probe-skip" incident — the same incident's second half).
//
// WHAT WAS LOST: the auto-release ("land: release 1 quarantined case(s) (auto)",
// `Released-By: land-verifier`) had just lifted `tests/curated-render-budget.test.js :: (file)` off main
// twenty minutes after the quarantine had landed. The file failed again in the very next verify, but
// the run's base re-run at the release commit EXCUSED it — `[test-suite] QUARANTINED (1), not hidden:` in
// `.git/landing/logs/verify-main-<sha>.log` — so the replay verdict was neither PASS nor FAIL and
// `triage.js#triageFailures` left the file out of `newFailing`. `merge-first.js#newIdentities` therefore
// never put its identity in `diagnosis.identities`, and the new-vs-V filter above dropped the unit: one
// metrics row's `units` named only `tests/release-baseline.test.js` while an earlier row's identities (and
// the run's own `tipRerun.unaccounted`) named BOTH. The released row was left red and unquarantined — the state this
// reader exists to make unreachable.
//
// WHY A RELEASE, NOT A DEDUPE: `never-block.js#decide` has no dedupe, no cooldown and no "already
// quarantined" refusal; the released-ref `-r<N>` re-quarantine path in `auto-quarantine.js
// #buildQuarantineCommit` already handles a ref a release lifted. The row simply never reached `decide()`.
//
// THE RULE: a released row is STALE COVERAGE for the next 24 h. While it is stale, a test unit whose file
// a release lifted (the `Released-By:`/`Released:` trailers of the release commit, read from the git log
// the same way `auto-revert.js#releasedRowsDependingOn` reads it) is kept, and the ordinary quarantine
// path re-adds it. After the window, today's behaviour is unchanged: an unproven unit is dropped.
//
// 24 h as a NAMED CONSTANT, not an env flag: a flag would need a `lint/flag-read.config.json` row, and
// this is a property of the release proof (a day-old release is no longer evidence about today's tip).
// =================================================================================================
const RELEASED_ROW_REQUARANTINE_MS = 24 * 60 * 60 * 1000;

// The release guard is the ONE implementation of "what is a release commit" (`isReleaseSubject`) — the
// same lazy, MODULE_NOT_FOUND-tolerant edge `auto-revert.js#releaseGuard` takes, because a runtime
// snapshot without the repo-root `bin/` has no release history to read. Cached, so the require runs once.
let releaseGuardCache;
function releaseGuard() {
  if (releaseGuardCache === undefined) {
    try { releaseGuardCache = require('../../../../tools/quarantine-release-guard'); }
    catch (error) {
      /* HANDLE: a runtime snapshot without the repo-root bin/ has no release guard -- no released rows */
      if (error && error.code === 'MODULE_NOT_FOUND') releaseGuardCache = null;
      else throw error;
    }
  }
  return releaseGuardCache;
}

// The quarantine-ledger paths a commit changed (its first-parent delta: the landed release is an ordinary
// commit, and a merge's first-parent delta is the ledger change it carried in).
function quarantineLedgersIn(workdir, commit) {
  const res = runGitRaw(workdir, ['diff-tree', '--no-commit-id', '--name-only', '-r', `${commit}^1`, commit]);
  if (!res || res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
    .filter((file) => file.split('/').pop() === 'quarantine.json');
}

// The `file\ttest` keys a ledger carries at `rev`, or null when git cannot read it (never evidence that a
// row was removed).
function ledgerRowKeysAt(workdir, rev, ledger) {
  const res = runGitRaw(workdir, ['show', `${rev}:${ledger}`]);
  if (!res || res.status !== 0) return null;
  try {
    const doc = JSON.parse(String(res.stdout || ''));
    return new Set((Array.isArray(doc.entries) ? doc.entries : []).map((entry) => `${entry && entry.file}\t${entry && entry.test}`));
  } catch (error) {
    /* expected: an unparsable ledger is never evidence of a removal */
    return null;
  }
}

// The `{ledger, file, test}` rows one release commit REMOVED, over every quarantine ledger it changed.
function releaseRemovedRows(workdir, releaseCommit) {
  const rows = [];
  for (const ledger of quarantineLedgersIn(workdir, releaseCommit)) {
    const before = ledgerRowKeysAt(workdir, `${releaseCommit}^`, ledger);
    const after = ledgerRowKeysAt(workdir, releaseCommit, ledger);
    if (!before || !after) continue;
    for (const key of before) {
      if (after.has(key)) continue;
      const tab = key.indexOf('\t');
      rows.push({ ledger, file: key.slice(0, tab), test: key.slice(tab + 1) });
    }
  }
  return rows;
}

// The ledger keys a rev carries, per ledger, as `ledger\0file\ttest` — the "is this row live at the tip"
// test. An unreadable ledger contributes nothing (a row is then treated as NOT live, which is the reading
// that keeps the red rather than dropping it).
function liveRowKeys(workdir, rev, ledgers) {
  const live = new Set();
  if (!rev) return live;
  for (const ledger of ledgers) {
    const keys = ledgerRowKeysAt(workdir, rev, ledger);
    if (!keys) continue;
    for (const key of keys) live.add(`${ledger}\u0000${key}`);
  }
  return live;
}

// Every file a release lifted in the last `windowMs` on `target` whose row the VERIFIED TIP does not carry
// any more — the rows that were covered by a release and are main's red again. Empty when there is no
// release in the window, no git history to read, or nothing was lifted. NEVER throws.
//
// The 24 h window is read from each commit's OWN timestamp (`%ct`): `--since` is only the cheap
// pre-filter, and the timestamp is the fact — which is also what a test can drive with a fixed `now`.
//
// A row a LATER commit has re-quarantined is live at the tip, so it is NOT stale coverage and is left out
// (the red is covered). A row that is stale but that the TARGET head already carries is left to
// `auto-quarantine.js#buildQuarantineCommit`, which reads the target head (`targetRef`) and the in-flight
// jobs for exactly that reason: it refuses the duplicate append and reports the refusal, rather than this
// reader second-guessing the coverage rule.
function recentlyReleasedFiles(workdir, { target, tip, now = Date.now(), windowMs = RELEASED_ROW_REQUARANTINE_MS } = {}) {
  const guard = releaseGuard();
  if (!guard || typeof guard.isReleaseSubject !== 'function') return new Set();
  const rev = target ? (String(target).startsWith('refs/') ? String(target) : `refs/heads/${target}`) : 'main';
  const log = runGitRaw(workdir, ['log', rev, `--since=${new Date(now - windowMs).toISOString()}`, '--format=%H%x1f%ct%x1f%s']);
  if (!log || log.status !== 0) return new Set();
  const releases = [];
  for (const line of String(log.stdout || '').split('\n')) {
    const [sha, ct, subject] = line.split('\u001f');
    if (!sha || !guard.isReleaseSubject(subject)) continue;
    if (!Number.isFinite(Number(ct)) || (now - Number(ct) * 1000) > windowMs) continue;
    releases.push(sha);
  }
  if (!releases.length) return new Set();
  const rows = [];
  const ledgers = new Set();
  for (const sha of releases) {
    for (const row of releaseRemovedRows(workdir, sha)) { rows.push(row); ledgers.add(row.ledger); }
  }
  const liveAtTip = liveRowKeys(workdir, tip, [...ledgers]);
  const files = new Set();
  for (const row of rows) {
    if (!row.file) continue;
    if (liveAtTip.has(`${row.ledger}\u0000${row.file}\t${row.test}`)) continue;
    files.add(row.file);
  }
  return files;
}

// `released` may be a Set of files or a thunk returning one; anything else is "nothing was released".
function resolveReleasedFiles(released) {
  const value = typeof released === 'function' ? released() : released;
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.filter((file) => typeof file === 'string' && file));
  return null;
}

// Does a released-row `file` match this unit's file? The two sides spell the same file differently — a
// ledger row is PROJECT-relative (`tests/curated-render-budget.test.js`, the incident's key) and a unit's
// file is REPO-relative (`packages/ctm/tests/curated-render-budget.test.js`) — so a path-boundary
// suffix match either way is the correct comparison.
function releasedCovers(files, file) {
  if (!files || typeof file !== 'string' || !file) return false;
  if (files.has(file)) return true;
  for (const released of files) {
    if (typeof released !== 'string' || !released) continue;
    if (file.endsWith(`/${released}`) || released.endsWith(`/${file}`)) return true;
  }
  return false;
}

// Defect (verify-main-<sha>): does this run take DEBT mode's breadth — its WHOLE
// unit set — even though it arrived on the HELD path (`merge-first.js#verifyOnce` → `settleCulprit`
// WITHOUT `debt`)?
//
// The classification is the triage's new-vs-V identity diff. When it RAN and reached a verdict
// (`triaged.skipped` null) but named NOTHING new — every failing file already red at V — no member in
// V..tip can be the offender: the red predates the range. That is the SAME fact `debt` states, so the
// run takes debt's breadth AND debt's no-revert rule (`decide({ debt: true })`). Without it, `selectUnits`
// narrowed the empty diff to `units: []`, `never-block.js#decide` (step 3a) fell to
// `fix_forward`/`main_red_no_units`, and fix request <id> was written with ZERO units and no
// quarantine — the red stayed unowned while requires every verifier FAIL identity quarantined.
//
// The widening
// is scoped to the identity kinds that can BECOME A LEDGER ENTRY — `test` (a file entry,
// `quarantinableUnitsOf`) and `lint` (a WHOLE-PHASE `phase:<phase>` entry), plus every
// unattributable identity (which rides through `selectUnits` untouched and, for a LINT phase, becomes a
// `(phase)` entry — `quarantineEntriesOf`). That is exactly the set debt mode's breadth would keep, so
// the empty-diff held path produces the SAME phase-quarantine plan the FAIL-advance (debt) path does.
//
// This used to require ≥1 `test` unit, so a run whose only identity was a `lint` one — a
// "verify-main-<sha>"-shaped lint-only red, which covers explicitly (every verifier FAIL identity —
// test, lint, ratchet, phase — is quarantined promptly) — narrowed to `units: []` and degraded to
// `fix_forward`/`main_red_no_units`. That
// degradation is now overruled: `tests/landing-never-block-settle.test.js` used to pin it and was
// rebased deliberately (pins the new behaviour).
//
// A run whose diff is NON-empty is a `new_failure`: today's narrowing names the new identities and the
// offender may still be reverted — untouched. A run whose triage was SKIPPED (`triaged.skipped`
// non-null — too many files, an unreadable log, an unfinished rerun) proves nothing and is untouched
// too. A run that named only `static` units (a phase CHECK that printed paths, never a test file or a
// lint command) is NOT debt breadth either: debt mode would change neither its action nor its units —
// `static` is not quarantinable (static exemption), so both paths answer `main_red_no_units`.
function debtBreadthFor(debt, diagnosis, all) {
  if (debt === true) return true;
  const triaged = diagnosis && diagnosis.triaged;
  if (!triaged || triaged.skipped) return false;
  if (Array.isArray(diagnosis.identities) && diagnosis.identities.length) return false;
  return hasDebtBreadthIdentity(all);
}

// The ledger-entry-bearing identities of a run's OWN log (see `debtBreadthFor`): a `test` or `lint`
// unit, or any unattributable identity. Extracted so the predicate reads as one thing and the
// `never-block-settle.js` own-length ratchet stays put.
function hasDebtBreadthIdentity(all) {
  if (Array.isArray(all.unattributable) && all.unattributable.length) return true;
  return Array.isArray(all.units)
    && all.units.some((unit) => unit.kind === 'test' || unit.kind === 'lint');
}

// Step 4/ (c): the case-level evidence a fix request and (later) a ledger entry cite — the tip, the
// base, the run's job id and the failing cases per file. The verifier log path is not passed in, so the
// run's own job id is the handle a reader follows to the log.
function buildEvidence({ target, verifierTip, base, jobId, units }) {
  return {
    target,
    verifierTip,
    base,
    jobId,
    cases: units
      .filter((unit) => unit.kind === 'test')
      .map((unit) => ({ file: unit.file, cases: Array.isArray(unit.cases) ? unit.cases : [] })),
    at: queue.nowIso(),
  };
}

// The deps `settle` dispatches through, resolved once: the revert pair, the two runner-side
// executors and the advisory scan's three readers. An explicitly passed dep always wins
// (tests); with no dep the real executor is wired in while its flag is on
// (`LAND_AUTO_QUARANTINE`/`LAND_AUTO_REGENERATE`, both default ON), and `null` — today's `fix_forward`
// fallback — while it is off.
function resolveSettleDeps(deps = {}, { root = null } = {}) {
  return {
    buildRevert: deps.buildRevert || REVERT_DEFAULTS.buildRevert,
    enqueueRevert: deps.enqueueRevert || REVERT_DEFAULTS.enqueueRevert,
    // The revert's companion: the released rows that relied on the reverted commit
    // are read back (`REVERT_DEFAULTS.releasedRowsDependingOn`) and re-quarantined in an isolated
    // companion job (`autoQuarantine.reintroduceReleased`), so a release never outlives its fix.
    releasedRowsDependingOn: deps.releasedRowsDependingOn || REVERT_DEFAULTS.releasedRowsDependingOn,
    reintroduceReleased: typeof deps.reintroduceReleased === 'function'
      ? deps.reintroduceReleased
      : autoQuarantine.reintroduceReleased,
    quarantine: deps.quarantine
      || (boolFlag('LAND_AUTO_QUARANTINE', true) ? autoQuarantine.execute : null),
    regenerate: deps.regenerate
      || (boolFlag('LAND_AUTO_REGENERATE', true) ? autoRegenerate.execute : null),
    recordVerdict: deps.recordVerdict || warnMissingRecord,
    findCulprit: deps.findCulprit || require('./culprit').findCulprit,
    reproducesAt: deps.reproducesAt || require('./culprit').reproducesAt,
    maxRunsFromEnv: deps.maxRunsFromEnv || (() => require('./culprit').maxRunsFromEnv()),
    // the bound's one attention and one push. Both have real defaults (`defaultHoldAttention`
    // / `defaultHoldPush`), and a caller that passes its own wins — the same shape as every other dep.
    raiseAttention: typeof deps.raiseAttention === 'function'
      ? deps.raiseAttention
      : (record) => defaultHoldAttention(root, record),
    notifyHold: typeof deps.notifyHold === 'function' ? deps.notifyHold : defaultHoldPush,
    // The first-parent range COUNT `bisectMarker` reads (see `firstParentCount`). Injectable so a
    // caller (a test) can prove the settle only COUNTED the range and ran no probe; the default is the
    // one read-only git call.
    countRange: typeof deps.countRange === 'function' ? deps.countRange : firstParentCount,
  };
}

// The first-parent
// commit count of `base..tip`, the ONE fact that decides whether the phase bisect is worth marking. The
// same `git rev-list --first-parent --reverse` `fence.js#landedChain` reads, spelled here so this module
// keeps no edge into `fence.js`. A ref that does not resolve is 0 — no claim is made off a missing range.
function firstParentCount(workdir, base, tip) {
  if (!workdir || !base || !tip) return 0;
  const res = runGitRaw(workdir, ['rev-list', '--first-parent', '--reverse', `${base}..${tip}`]);
  if (res.status !== 0) return 0;
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean).length;
}

// The MARK the settle leaves for a red nothing can act on today — an UNATTRIBUTABLE, UNCODED,
// NON-LINT `phase` identity over a range longer than one commit. `never-block.js#decide` step 2 refuses
// `unattributable.length`, so such a red takes no action while main stays red (one such incident).
// The mark is `{state:'pending', phase, identityKey, base, tip}` on the ONE
// `never_block` row; the SEARCH itself rides the runner's advisory pass (`phase-bisect.js#sweepPhaseBisects`),
// never this synchronous settle. The FIRST such key wins (one bisect per settle, by construction).
function bisectMarker({ ctx, base, verifierTip, unattributable, deps }) {
  for (const key of Array.isArray(unattributable) ? unattributable : []) {
    const parsed = failureIdentity.parseIdentityKey(key);
    if (!parsed || parsed.kind !== 'phase') continue;
    if (never.isLintPhase(parsed.phase)) continue;
    const count = typeof deps.countRange === 'function'
      ? deps.countRange(ctx.cwd, base, verifierTip)
      : firstParentCount(ctx.cwd, base, verifierTip);
    if (count <= 1) return null;
    return { state: 'pending', phase: parsed.phase || '', identityKey: key, base, tip: verifierTip };
  }
  return null;
}

// Steps 1-2 of the decision: the units the log names, narrowed to what the base classification calls NEW
// vs V, and the ONE git call the path attribution reads. Read-only w.r.t. the repository.
function buildSettleInputs({ ctx, due, logText, base, members = [], diagnosis = {}, debt = false, identities = null, deps = {} }) {
  // (f): `sawGatePhase` (the `[test-gate] >>> <phase>` header flag) rides along with the
  // identities, so `decide` can tell a gate transcript that named nothing from a run that never got as
  // far as a phase — the second is a HOLD, not a verdict about main.
  //
  // A caller that MEASURED the identity set itself — the hold probe's own
  // still-red verdict — supplies it directly. No gate log exists on that path (`identitiesFromLog`
  // would read nothing) and a base re-run would defeat the probe, so the SUPPLIED objects replace the
  // log read; `sawGatePhase` is then FALSE (honest: no gate ran), and with a non-empty supplied set
  // the run's units are non-empty, so `never-block.js#decide`'s `!units.length && !unattributable.length
  // && !sawGatePhase` hold is unreachable. Absent, every existing call site reads the log byte for byte.
  const fromLog = failureIdentity.identitiesFromLog(logText, { root: ctx.cwd });
  const identitiesAll = Array.isArray(identities) ? identities : fromLog.identities;
  const sawGatePhase = Array.isArray(identities) ? false : fromLog.sawGatePhase;
  const built = failureAttribution.unitsFromFailure(identitiesAll, logText, { root: ctx.cwd });
  // Decorate each unit with the two facts `decide` reads but `unitsFromFailure` does not own: the raw
  // failure reason (the quarantine entry's evidence hint, (c)) and the load attribution ((a): a
  // `(file)` entry is allowed only for a ceiling kill).
  const reasonByFile = new Map();
  const loadByFile = new Map();
  for (const identity of identitiesAll) {
    if (identity.kind !== 'test') continue;
    if (identity.reason !== undefined && identity.reason !== null) reasonByFile.set(identity.key, identity.reason);
    if (identity.loadAttributed) loadByFile.set(identity.key, true);
  }
  const decorated = built.units.map((unit) => (unit.kind === 'test'
    ? { ...unit, reason: reasonByFile.get(unit.file) || null, loadAttributed: Boolean(loadByFile.get(unit.file)) }
    : unit));
  // An EMPTY identity diff over a run that still named runnable identities is debt mode's
  // breadth (and its no-revert rule) — see `debtBreadthFor`. Computed ONCE and returned so `settle` hands
  // the SAME fact to `decide` (one derivation, never two that could disagree).
  const debtMode = debtBreadthFor(debt, diagnosis, built);
  const { units, unattributable } = selectUnits(
    { units: decorated, unattributable: built.unattributable },
    diagnosis,
    debtMode,
    // the files a release lifted on the target in the last 24 h that the verified tip no
    // longer carries — the run's own git history, read LAZILY (only when a unit would otherwise be
    // dropped). Read from `due`, so the settle takes no new argument and no caller changes.
    () => recentlyReleasedFiles(ctx.cwd, { target: due && due.target, tip: due && due.tip }),
  );

  const pathTouchers = pathTouchersFromLog(ctx.cwd, base, due && due.tip, members);
  const memberById = new Map();
  for (const member of members) {
    const id = memberIdOf(member);
    if (id) memberById.set(id, member);
  }
  // The pending phase-bisect MARK — `null`, or `{state:'pending', phase, identityKey, base, tip}`
  // (see `bisectMarker`). Computed HERE, beside the other settle inputs, so `settle`'s own-length ratchet
  // (`tools/file-size-lint.js`, budget 200) keeps its headroom; it is a plain value on the returned bundle.
  const bisect = bisectMarker({ ctx, base, verifierTip: due && due.tip, unattributable, deps });
  return { identitiesAll, sawGatePhase, units, unattributable, pathTouchers, memberById, debtMode, bisect };
}

/** (e): a request's units ALWAYS carry the identities no unit could attribute, as phase-level
 * units (`{ kind: 'phase', identityKey, phase, file: null, cases: [], paths: [] }`). Before they
 * were dropped from the request entirely, so two reds whose only identity was an unattributable phase
 * hashed to the same request id — the second found the first's file already there, kept its `session`,
 * and neither pushed nor started anything. `parseIdentityKey` reads the phase back out of the persisted
 * key; a key this build did not mint contributes nothing (the identity set is never guessed at).
 */
function phaseUnitsFrom(identityKeys) {
  const units = [];
  for (const key of Array.isArray(identityKeys) ? identityKeys : []) {
    const parsed = failureIdentity.parseIdentityKey(key);
    if (!parsed) continue;
    units.push({ kind: 'phase', identityKey: key, phase: parsed.phase || '', file: null, cases: [], paths: [] });
  }
  return units;
}

/** settle one held FAIL. Writes one `never_block` metrics row, performs the action and
 * returns the caller's own `verify_culprit` row via the injected `row`.
 * @param {{ctx: {root: string, cwd: string, actionInFlight?: boolean}, due: object, logText: string,
 *          base: string, members: object[], diagnosis: object, jobId: string, actionInFlight?: boolean,
 *          identities?: object[], row: (entry: object) => object, deps?: object}} input — `identities`,
 *          when supplied, is a PRE-MEASURED identity list (the hold probe's own still-red verdict); it
 *          replaces the log read (see `buildSettleInputs`).
 */
// `due.milestone` is what verify-milestone.js#narrowDue attaches when it narrowed the run: `steps` of
// `of` landed steps. A run that reaches the tip carries no milestone (narrowDue returns `due` as is),
// and an unmeasurable pick carries `steps: 0` — both are tip runs here.
function isNonTipMilestone(due) {
  const milestone = due && due.milestone;
  return Boolean(milestone) && Number(milestone.steps) > 0 && Number(milestone.steps) < Number(milestone.of);
}

// is an automatic action already in flight or scheduled? Only the literal `true` counts, from
// any of the three places a caller may spell it (`ctx.actionInFlight`, a top-level input, or `deps`) —
// the doc's own signature puts it on `ctx`, and the two others keep the seam injectable for tests. An
// absent/odd value is FALSE, the conservative direction: false is what forbids a terminal hold.
function actionInFlightOf({ ctx, input, deps }) {
  return Boolean((ctx && ctx.actionInFlight === true)
    || (input && input.actionInFlight === true)
    || (deps && deps.actionInFlight === true));
}

// The stale-tip duplicate-quarantine incident: the
// TARGET branch ref the verified tip may be BEHIND, resolved in the runner's own checkout as
// `refs/heads/<target>` (the spelling `submit.js#branchRef` uses). Null when there is no target, or the
// ref does not resolve — the probe then reads nothing and `settle` behaves exactly as it does today.
function targetHeadOf(cwd, target) {
  if (!target) return null;
  const name = String(target);
  return revParseOrNull(cwd, name.startsWith('refs/') ? name : `refs/heads/${name}`);
}

// ROOT CAUSE 2: did an ALREADY-QUEUED revert of a member of `base..tip` handle this red? `jobs` and the
// ancestry probe are injectable through `deps` (tests); the default probe is the runner's own
// `git.isAncestor`, and a target head that does not resolve short-circuits to `null` (today's behaviour).
function revertAheadOf({ ctx, target, deps, members, units, unattributable, verifierTip }) {
  const jobs = typeof deps.jobs === 'function' ? deps.jobs(ctx.root) : queue.listJobs(ctx.root);
  const targetHead = deps.targetHead !== undefined ? deps.targetHead : targetHeadOf(ctx.cwd, target);
  const probe = typeof deps.isAncestor === 'function' ? deps.isAncestor : (a, b) => isAncestor(ctx.cwd, a, b);
  return revertAhead.findRevertAhead({
    jobs, members, units, unattributable, verifierTip, targetHead, isAncestor: probe,
  });
}

// ROOT CAUSE 2: the resolved outcome of a revert-ahead hit — the ONE action tuple
// `settle` dispatches on, with no quarantine, no fix request and no revert built (`fixRequestId: null`).
function revertAheadOutcome(hit) {
  return {
    action: 'revert',
    reason: never.REVERT_AHEAD_REASON,
    job: hit.job,
    fixRequestId: null,
    advisory: null,
    forward: null,
    ledgerNotHonoured: null,
    reintroduced: [],
  };
}

// a red still deferring writes its
// record — its ONE durable owner — and runs no action on main; `deferredThisRed` (the note above
// `settle`) keeps every deferral EXCEPT a non-tip milestone whose action is the main-safe `quarantine` —
// that red IS quarantined. A `revert_ahead` hit (ROOT CAUSE 2) is NOT a deferral: the
// red is already owned by the queued/landed revert, so it writes no deferral record and runs nothing.
function resolveDeferral({ ctx, revertAheadHit, deferring, inFlight, decision, requestUnits, evidence, verifierTip }) {
  const deferredThisRed = !revertAheadHit && deferring && (inFlight || decision.action !== 'quarantine');
  const deferredRequestId = deferredThisRed
    ? writeDeferralRecord(ctx.root, { units: requestUnits, evidence, verifierTip })
    : null;
  return { deferredThisRed, deferredRequestId };
}

// a `quarantine` is NOT the kind of action the milestone deferral exists to suppress.
// The deferral guards main against a DESTRUCTIVE or REDUNDANT side effect (a revert, a spawned fix
// session) on a red that is often historical; a quarantine is append-only and main-safe by construction
// (`tools/quarantine-lib.js`: schema-validated, owned, 7-day expiry, released on proof of green).
// The rule is explicit — quarantine the failing tests and let other merges in promptly — so a
// non-tip-milestone red whose `decide()` says `quarantine` RUNS it, through `executeDecision`'s
// quarantine arm. Deferring such a red would leave a `never_block` row reading
// `action:"quarantine"` with the decision computed and then discarded, so main can stay red
// indefinitely. ONE red, ONE owner: such a red writes its `quarantine_fix` request and
// NOT the deferral record, and its row's `deferred` flag stays truthful (`true` only when nothing was
// executed on main). The in-flight hold (`hold`/`milestone_red`) and every non-quarantine deferral are
// untouched — `settle`'s `deferredThisRed` is `deferring` EXCEPT this one case.
async function settle({ ctx, due, logText, base, members = [], diagnosis = {}, jobId = null, actionInFlight = false, debt = false, fence = null, identities = null, row, deps = {} }) {
  const target = due && due.target;
  const verifierTip = due && due.tip;
  const inFlight = actionInFlightOf({ ctx, input: { actionInFlight }, deps });

  const resolved = resolveSettleDeps(deps, { root: ctx.root });
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();

  // 1-2. what the log names (narrowed by the classification — see `debtBreadthFor`) and the one git call.
  const { identitiesAll, sawGatePhase, units, unattributable, pathTouchers, memberById, debtMode, bisect } = buildSettleInputs({
    ctx, due, logText, base, members, diagnosis, debt, identities, deps: resolved,
  });

  // Root cause 2: the revert-ahead probe — asked BEFORE `decide()` (see `revertAheadOf`).
  const revertAheadHit = revertAheadOf({ ctx, target, deps, members, units, unattributable, verifierTip });

  // the triage SKIP CAUSE, named rather than folded into `run_unresolved`.
  // `run_unresolved` was a common `never_block` reason and the row said
  // only that triage was skipped, never WHY, so nobody could act on it.
  const skippedCause = (diagnosis.triaged && diagnosis.triaged.skipped) || null;

  // 3-5. The decision. The rolling caps are counted from THIS target's own metrics rows.
  const rows = (await readMetricRows(ctx.root, deps))
    .filter((entry) => entry && typeof entry === 'object' && (entry.target === undefined || entry.target === target));
  const counts = never.countActions(rows, nowMs);
  const decision = never.decide({
    units,
    unattributable,
    sawGatePhase,
    actionInFlight: inFlight,
    skipped: skippedCause,
    members,
    pathTouchers,
    regenerateOwner: regenerateOwnerFrom(due && due.config),
    counts,
    // `debt` (a FAIL-advance) forbids revert and code_red inside `decide`; widens it.
    caps: never.codeRedCaps(), debt: debtMode,
  });

  const evidence = buildEvidence({ target, verifierTip, base, jobId, units });
  const runnable = identitiesAll.filter((identity) => RUNNABLE_KINDS.includes(identity.kind));

  const culpritJobId = revertAheadHit ? revertAheadHit.culpritJobId : (decision.culpritMemberId || null);

  // 6. Execute. (e): the request the action writes names the unattributable identities too,
  //    as phase-level units, so two distinct reds can never share a request id.
  const requestUnits = [...units, ...phaseUnitsFrom(unattributable)];
  // A red at a NON-TIP milestone (verify-milestone.js narrowed due.tip short of the target's tip) is
  // often historical: a later landed step may already fix it, and the walk steps past it anyway, so it
  // takes NO side effect on main — no revert, quarantine, fix request, verdict record or spawned session
  // — and a red still on main surfaces again at the run that reaches the tip. In practice: four
  // milestone verifies raised requests (two spawned fix sessions) for reds main had already fixed.
  //
  // this used to be a TERMINAL `hold` — a terminal decision that produced
  // no side effect. The hold is now transient, in two cases, exactly as
  // reads:
  //   * an automatic action IS in flight → the hold is honest and permitted; the row is
  //     `hold`/`milestone_red` and names the milestone.
  //   * nothing is in flight → the resolver must COMMIT, so the row carries the action and reason
  //     `decide()` committed to instead of a bare terminal `hold`. It is marked `deferred: true` so a
  //     reader (and `countActions`) can tell that no side effect was taken — the deferral changes nothing
  //     on main, so it must not consume the rolling-cap budget that bounds the actions which DO.
  // `decide()`'s invariant is untouched by this branch: `decide` is pure and milestone-unaware, and with
  // `actionInFlight === false` it never returns `hold` at all.
  //
  // `forward` is the decision's SECOND HALF — see `executeDecision` below and
  // `never-block.js#forwardPlan`. It rides out of the dispatch with no further side effect: the request
  // `executeDecision` writes already names every unit of the red, so the forward half needs its own
  // NAMING, not its own request.
  const milestoneHold = isNonTipMilestone(due);

  // the deferral bound as ONE pure assessment — `never-block.js#deferralAssessment` holds
  // the whole rationale; `settle` supplies the inputs and dispatches on `deferring` (the entire old
  // `milestoneHold` branch). The two switches are read per call, ON in source.
  const bounds = { n: never.deferralBoundN(), ms: never.deferralBoundMs(), enabled: never.deferralBoundEnabled() };
  const {
    identityKeys, deferrals, deferralMs, deferring,
  } = never.deferralAssessment({
    rows,
    target,
    nowMs,
    milestoneHold,
    bounds,
    identities: requestUnits.map((unit) => fixRequest.unitKey(unit)),
  });

  // + the deferral decision and its record — see `resolveDeferral` above.
  const { deferredThisRed, deferredRequestId } = resolveDeferral({ ctx, revertAheadHit, deferring, inFlight, decision, requestUnits, evidence, verifierTip });

  const { action, reason, job, fixRequestId, advisory, forward, ledgerNotHonoured, reintroduced } = revertAheadHit ? revertAheadOutcome(revertAheadHit) : deferredThisRed
    ? (inFlight
      ? { action: 'hold', reason: 'milestone_red', job: null, fixRequestId: deferredRequestId, advisory: null, forward: null, ledgerNotHonoured: null, reintroduced: [] }
      : { action: decision.action, reason: decision.reason, job: null, fixRequestId: deferredRequestId, advisory: null, forward: null, ledgerNotHonoured: null, reintroduced: [] })
    : await executeDecision({
      ctx, due, base, jobId, decision, units: requestUnits, evidence, identitiesAll, runnable, members, memberById,
      quarantineFixRequestId: streamRed.quarantineRequestId({ root: ctx.root, verifyJobId: jobId, units: requestUnits, verifierTip }), fence, deps: resolved, // the "stream verify reds" change: the id the verifier already minted for the units it streamed (identical to fixRequest.requestId(...) when nothing streamed — the ledger, or the switch, decides); `fence` rides through so the already_quarantined arm can tell an advance from a hold
    });

  // 7. The bound on the unbounded hold. The run so far is derived from THIS target's own
  //    durable rows (`unresolvedRunLength`, never a new state file), so it survives a process restart
  //    and two targets never share one counter. When THIS outcome is the run's N-th, raise exactly one
  // attention and one push — the `action` above is untouched, and nothing reverts,
  //    quarantines or fix-forwards.
  const boundOn = never.holdBoundEnabled();
  const bound = never.holdBoundN();
  const unresolved = never.isUnresolvedReason(reason);
  const priorRun = never.unresolvedRunLength(rows, { target, now: nowMs });
  const boundRun = unresolved ? priorRun + 1 : 0;
  const boundRaised = boundOn && unresolved && never.holdBoundCrossed({ priorRun, bound });
  let boundAttentionId = null;
  if (boundRaised) {
    const notice = {
      target,
      verifierTip,
      base,
      reason,
      n: bound,
      run: boundRun,
      skipped: skippedCause,
      units: requestUnits,
      evidence,
      summary: `${boundRun} consecutive '${reason}' outcomes on ${target} — the hold is bounded: `
        + `${skippedCause ? `triage skipped (${skippedCause})` : 'no verdict reached'}; `
        + 're-run: land verify',
    };
    try {
      boundAttentionId = resolved.raiseAttention(notice);
    } catch (error) {
      /* REPORT: the metrics row below is the durable record and is still written; a broken attention
         writer must not turn a bound into a failed settle */
      process.stderr.write(`[never-block] hold-bound attention failed: ${(error && error.message) || error}\n`);
    }
    try {
      resolved.notifyHold(notice);
    } catch (error) {
      /* REPORT: one push is best-effort, exactly like every other landing notice — the row stands */
      process.stderr.write(`[never-block] hold-bound push failed: ${(error && error.message) || error}\n`);
    }
  }

  // 8. one `never_block` row per call, then the caller's own `verify_culprit` row.
  const unitSummary = summarizeUnits(units);
  // the red's second half, when `decide` reported one. It is written to the row and to
  // the caller row so a reader (and the fixer, via the request the row names) can tell a red that was
  // FULLY quarantined from one that was quarantined AND handed to a fix session. Omitted — never `null`
  // on the row — when there is nothing to report, so no reader has to tell "no second half" from
  // "deferred" (`deferred` is the milestone flag, and this is not it).
  const forwardFields = forward ? {
    forward: {
      reason: forward.reason,
      units: summarizeUnits(Array.isArray(forward.units) ? forward.units : []),
      unattributable: Array.isArray(forward.unattributable) ? forward.unattributable : [],
      members: Array.isArray(forward.members) ? forward.members : [],
    },
  } : {};
  const boundFields = {
    skipped: skippedCause,
    ...(unresolved ? { holdRun: boundRun } : {}),
    ...(boundRaised ? { holdBound: { n: bound, run: boundRun, attention: boundAttentionId } } : {}),
  };
  queue.appendMetric(ctx.root, {
    event: 'never_block',
    target,
    verifierTip,
    base,
    action,
    reason,
    units: unitSummary,
    culpritJobId,
    fixRequest: fixRequestId,
    job,
    counts,
    ...(bisect ? { bisect } : {}), // The pending phase-bisect mark; omitted (never null) when none
    // + the four deferral fields are written ONLY while the run is still deferring.
    // `deferred` is what keeps the row out of the rolling-cap budget (`countActions`); `deferrals` /
    // `deferralMs` / `identities` are the bound's own counter, its age and the set it is matched on (see
    // `never-block.js#deferralAssessment`). An outcome that EXECUTES the real decision — the one that
    // CROSSES the bound, and a non-tip milestone whose action is `quarantine` — is NOT a
    // deferral: it counts against the rolling caps and its row reads as the resolved action.
    ...(deferredThisRed ? { deferred: true, milestone: due.milestone, deferrals, deferralMs, identities: identityKeys } : {}),
    ...forwardFields,
    ...boundFields, ...outcomeFields({ fence, ledgerNotHonoured, reintroduced }),
    at: queue.nowIso(),
  });
  return row({
    reason: `never_block_${action}`,
    action,
    decision: reason,
    units: unitSummary,
    culpritJobId,
    fixRequest: fixRequestId,
    job,
    counts,
    members: Array.isArray(decision.members) ? decision.members : null,
    advisory,
    ...forwardFields,
    ...boundFields, ...outcomeFields({ fence, ledgerNotHonoured, reintroduced }),
  });
}

/** the OPTIONAL `never_block` row fields — the fence that PRODUCED the row (a FAIL-advance
 * names one, `advance_no_new`/`advance_published_debt`) and the entries the tip ledger already carries yet
 * the gate still named red (`ledgerNotHonoured`). Both are OMITTED, never `null`, so no reader has to tell
 * "not a debt run" from "empty". Extracted so `settle`'s own-length ratchet stays put.
 */
function outcomeFields({ fence, ledgerNotHonoured, reintroduced = null }) {
  return {
    ...(fence ? { fence } : {}),
    ...(Array.isArray(ledgerNotHonoured) && ledgerNotHonoured.length ? { ledgerNotHonoured } : {}),
    // The companion re-quarantine job ids enqueued with a revert, OMITTED when
    // there is none (the same "omitted, never null" rule as `fence`/`ledgerNotHonoured`).
    ...(Array.isArray(reintroduced) && reintroduced.length ? { reintroduced } : {}),
  };
}

/** The row/request shape of a unit list (hoisted the identical map out of `settle` so the red's
 * second half is summarised the same way as its first — one shape, never two).
 */
function summarizeUnits(units) {
  return (Array.isArray(units) ? units : []).map((unit) => ({
    kind: unit.kind,
    file: unit.file,
    cases: Array.isArray(unit.cases) ? unit.cases : [],
    paths: Array.isArray(unit.paths) ? unit.paths : [],
  }));
}

// the runner's OWN automatic write to a CLOSED target. `landing.intake=closed` on the target
// repository stops the runner creating its automatic quarantine/regenerate jobs, so no `land-quarantine/*`
// or `land-regenerate/*` commit can reach `refs/heads/<target>` through this module. This gate DELIBERATELY
// ignores `landing.intakeallow`: those globs cover a HUMAN's final fix branch (the EM's own allow list names
// `land-quarantine*`), never the runner's own automatic action. With the write suppressed the fix request is
// left OPEN — the same fallback the executor being switched off (`LAND_AUTO_QUARANTINE=0` /
// `LAND_AUTO_REGENERATE=0`) takes — so the red is still owned, and the would-be action is recorded (see the
// `intake_suppressed` row below) for `land status`.
//
// A read that throws must never fail the settle: it leaves the automatic write ON (today's behaviour) and
// reports the gap once, through the same metric path.
function readIntakeForWriteGate(cwd) {
  try {
    return { intake: intake.readIntake(cwd) };
  } catch (error) {
    /* REPORT: a target whose git config cannot be read leaves the runner's automatic write ON — the
       failure rides the `intake_read_failed` row below and never fails the settle */
    return { error: (error && (error.code || error.message)) || String(error) };
  }
}

// resolve the two runner-side automatic writes against a CLOSED target (see
// `readIntakeForWriteGate`). Returns the executors `executeDecision` should actually run — a suppressed
// one is `null`, so its dispatch arm takes the executor-off fallback (`fix_forward` + an OPEN fix
// request) — plus the action held back and any intake read failure. Kept out of `executeDecision` (the
// function-size lint measures that function's own lines) with no behaviour change.
function evaluateWriteGate({ workdir, action, quarantine, regenerate }) {
  const idle = { runQuarantine: quarantine, runRegenerate: regenerate, suppressedAction: null, writeReadError: null };
  const gateAction = action === 'quarantine' || action === 'regenerate' ? action : null;
  if (!gateAction || typeof (gateAction === 'quarantine' ? quarantine : regenerate) !== 'function') return idle;
  const read = readIntakeForWriteGate(workdir);
  if (read.error) return { ...idle, writeReadError: read.error };
  if (!read.intake.closed) return idle;
  return {
    runQuarantine: gateAction === 'quarantine' ? null : quarantine,
    runRegenerate: gateAction === 'regenerate' ? null : regenerate,
    suppressedAction: gateAction,
    writeReadError: null,
  };
}

// record a suppressed automatic write (and any intake read failure) through the module's own
// metric path, so `land status` — and any reader of `<root>/metrics/` — sees what was held back and the
// request it left OPEN. Called AFTER the dispatch, so the row names the fix request the fallback wrote.
function recordWriteGate({ ctx, due, units, evidence, verifierTip, action, fixRequestId, gate }) {
  if (gate.writeReadError) {
    queue.appendMetric(ctx.root, {
      event: 'intake_read_failed', site: 'settle_write_gate', target: (due && due.target) || null,
      verifierTip, action, reason: gate.writeReadError, at: queue.nowIso(),
    });
  }
  if (gate.suppressedAction) {
    const paths = [...new Set((Array.isArray(units) ? units : []).map((unit) => unit && unit.file).filter(Boolean))];
    queue.appendMetric(ctx.root, {
      event: 'intake_suppressed', action: gate.suppressedAction, fixRequest: fixRequestId,
      target: (due && due.target) || null, verifierTip,
      cases: (evidence && Array.isArray(evidence.cases)) ? evidence.cases : [], paths,
      at: queue.nowIso(),
    });
  }
}

// The `regenerate` dispatch arm of `executeDecision`, lifted out so that function stays inside the
// function-size limit (behaviour-identical): run executor for this decision, or — when the
// executor is switched off (`LAND_AUTO_REGENERATE=0`) — hand the red to a session. Returns the arm's
// `action`/`reason`/`job`; the caller writes the fix request only when the arm did not regenerate.
async function regenerateArm({ ctx, due, decision, identitiesAll, runRegenerate }) {
  if (typeof runRegenerate !== 'function') {
    // executor is switched off (`LAND_AUTO_REGENERATE=0`): the queue hands the red to a session.
    return { action: 'fix_forward', reason: 'regenerate_unavailable', job: null };
  }
  const out = await runRegenerate({ ctx, due, decision, identities: identitiesAll });
  const job = (out && out.jobId) || null;
  if (job) {
    // a regenerated derived file needs no session and no request.
    return { action: 'regenerate', reason: 'regenerated', job };
  }
  // a generator that failed (or a build that refused) is main's debt again — the session fixes it
  // forward, and the refusal names itself on the row.
  return { action: 'fix_forward', reason: `regenerate_refused:${(out && out.skipped) || 'no_job'}`, job: null };
}

// Did this settle ride a fence ADVANCE? `merge-first.js#runVerifier` passes the
// decision word it already paid for (`advance_no_new` / `advance_published_debt`, both proven by a
// ledger — `fence-decision.js`) on the advance path, and `null` on a held FAIL. Read as a family
// (`advance*`) so `advance_flaky`/`advance_cached` can never read as a hold, mirroring the sibling
// readers in `post-advance-lint-rerun.js` / `strict-changed-base.js`.
function fenceAdvanced(fence) {
  return typeof fence === 'string' && fence.startsWith('advance');
}

/** Step 6 of the decision: turn `decision.action` into work and report what happened. Every action the
 * pure `never-block.js#decide` can name is dispatched here, and each one returns `{action, reason, job,
 * fixRequestId, advisory, ledgerNotHonoured, forward}` — the resolved (not the decided) action, which is
 * why a refused revert or quarantine comes back as `fix_forward` with a `*_refused`/`*_error` reason for
 * the row. +: `ledgerNotHonoured` is the entries the tip ledger already carries
 * that the gate still named red, set only on an `already_quarantined` outcome (a covered refusal) the
 * fence did NOT advance past (see `fenceAdvanced`), never `null`-as-set.
 * `forward` is `decision.forward` when `decide` reported one on a `quarantine` action —
 * the units that could NOT be quarantined, already on the same request this function writes (the
 * request names every unit of the red) — and `null` for every other action, where the whole red is
 * forwarded as one and a second half would be meaningless. The dispatch itself is UNCHANGED: one red,
 * one request.
 * `culpritJobId` mirrors `settle`'s own value for the same immutable `decision`; it is the fallback job
 * handle a revert-conflict fix request cites when the culprit member is not in the member index.
 */
async function executeDecision({ ctx, due, base, jobId, decision, units, evidence, identitiesAll, runnable, members = [], memberById, quarantineFixRequestId = null, fence = null, deps }) {
  const { buildRevert, quarantine, regenerate, recordVerdict, findCulprit, reproducesAt, maxRunsFromEnv } = deps;
  const workdir = ctx.cwd;
  const verifierTip = due && due.tip;
  const culpritJobId = decision.culpritMemberId || null;
  let action = decision.action;
  let reason = decision.reason;
  let fixRequestId = null;
  let job = null;
  let advisory = null;
  // The companion re-quarantine jobs enqueued with a revert (the rows its fix's
  // releases lifted), reported on the row so a reader sees both halves of one settle.
  let reintroduced = [];
  // the entries the gate named red that the tip ledger ALREADY carries — set only on an
  // `already_quarantined` outcome, and reported on the row as loud evidence that a runner is ignoring
  // its own ledger.
  let ledgerNotHonoured = null;
  // only a quarantine carries a second half (see the doc above). Read from the immutable
  // `decision`, never re-derived here.
  const forward = decision.action === 'quarantine' && decision.forward ? decision.forward : null;

  // gate the two runner-side automatic writes on a CLOSED target (see `readIntakeForWriteGate`).
  // `runQuarantine`/`runRegenerate` shadow the deps so the dispatch arms below take the executor-off
  // fallback (`fix_forward` + an OPEN fix request) when the target's intake is closed.
  const gate = evaluateWriteGate({ workdir, action: decision.action, quarantine, regenerate });
  const runQuarantine = gate.runQuarantine;
  const runRegenerate = gate.runRegenerate;

  if (decision.action === 'hold') {
    // (f): the run reached no phase verdict, so there is nothing to attribute and nothing to act
    // on. NO fix request, NO verdict record, no automatic change to main — `settle` still writes its own
    // `never_block` metrics row (a held FAIL with no row is a bug), and `hold` is not one of the
    // AUTOMATIC_ACTIONS, so it never consumes the rolling-cap budget either.
    action = 'hold';
    reason = decision.reason;
  } else if (decision.action === 'revert') {
    const member = memberById.get(decision.culpritMemberId) || null;
    const fallForward = (why) => {
      action = 'fix_forward';
      reason = why;
      const written = fixRequest.writeFixRequest(ctx.root, {
        kind: 'fix_forward',
        units,
        evidence,
        culpritJobId: member ? member.jobId : culpritJobId,
        members: member ? [memberIdOf(member)] : [],
        verifierTip,
      });
      fixRequestId = written.id;
      // the verdict is recorded on the culprit job only, and only when there is one.
      recordVerdict(ctx, member || null, identitiesAll, verifierTip);
    };
    if (!member || !member.tip) {
      // A member with no commit in the range cannot be reverted — hand it to a session instead.
      fallForward('revert_conflict');
    } else {
      try {
        // today's buildRevert/enqueueRevert, unchanged.
        const builtRevert = await buildRevert(workdir, {
          commit: member.tip, tip: verifierTip, jobId: member.jobId, identities: identitiesAll,
        });
        if (builtRevert && builtRevert.ok) {
          // + (the re-quarantine incident): queue the revert and put back what its fix's releases lifted,
          // in one call (see `revertThenReintroduce`) — keeps this dispatch arm flat.
          ({ job, reintroduced } = await revertThenReintroduce({ ctx, workdir, verifierTip, identitiesAll, member, builtRevert, deps }));
          action = 'revert';
          reason = 'reverted';
        } else {
          // a revert that conflicts (or already exists) is not possible — the session fixes forward.
          // (a verify-main run) — `auto-revert.js#buildRevert` REFUSES a
          // culprit whose commit touched ONLY a ledger file (`quarantine.json` / a lint baseline /
          // ratchet / golden) with `reason: 'ledger_only'`, before any git work. That is not a conflict —
          // nothing was attempted and nothing exists to reconcile — so the row names the refusal by its own
          // reason instead of the misleading `revert_conflict`. `decide`'s step-2 guard already stops such a
          // candidate becoming a revert decision, so this arm is the defensive path; `executeDecision` owns
          // no decision re-run (no `entries`/`forward` on a revert decision), so there is no quarantine
          // fall-through here — the accurate reason is what the row carries.
          fallForward((builtRevert && builtRevert.reason === 'ledger_only') ? 'ledger_only' : 'revert_conflict');
        }
      } catch (error) {
        /* REPORT: the revert could not even be built (a git failure) — the fix request is written instead,
           so a broken revert never leaves the FAIL with nobody told */
        fallForward('revert_error');
      }
    }
  } else if (decision.action === 'regenerate') {
    ({ action, reason, job } = await regenerateArm({ ctx, due, decision, identitiesAll, runRegenerate }));
    if (action !== 'regenerate') {
      fixRequestId = fixRequest.writeFixRequest(ctx.root, { kind: 'fix_forward', units, evidence, verifierTip }).id;
    }
  } else if (decision.action === 'quarantine') {
    if (typeof runQuarantine === 'function') {
      // hand the executor the SAME id this decision's request is written under.
      const out = await runQuarantine({ ctx, due, decision, identities: identitiesAll, fixRequestId: quarantineFixRequestId });
      job = (out && out.jobId) || null;
      if (job) {
        action = 'quarantine';
        // a build under a fresh `-r<N>` ref is a RE-quarantine — the earlier ref
        // was owned by a job that never landed, OR by one whose rows a release has since lifted — and says
        // so rather than reading as a first-time quarantine.
        reason = (out && out.requarantined) ? 'requarantined' : 'quarantined';
      } else {
        // fold EVERY ledger group's refusal. All-duplicate/all-covered means the red IS
        // quarantined already — `quarantine`/`already_quarantined`, never `fix_forward` — and the
        // unhonoured entries ride out on the row. Any other refusal stays a fix-forward.
        const verdict = quarantineOutcome.classifyQuarantineRefusals(out && out.refusals);
        // A verify-main run: `covered` is decided where the tip ledger is read
        // (`auto-quarantine.js#buildQuarantineCommit`): an in-flight job, or a landed one whose rows the tip
        // still carries — a landed job whose rows a release lifted is re-quarantined there, never covered.
        if (verdict.covered) {
          action = 'quarantine';
          reason = 'already_quarantined';
          // A settle that rode a fence ADVANCE already proved every identity is
          // covered by the ACTIVE ledger after layout-spelling normalization (`fence-decision.js`'s
          // `coveredByQuarantine`) — so "the gate ignored its own ledger" is a false alarm: the runner DID
          // honour it and the reds stay visible on the fix request instead. Only a settle the fence did NOT
          // advance past a genuine `ledgerNotHonoured` (a held red the ledger carries without a spelling
          // excuse — the evidence). See `fenceAdvanced`.
          ledgerNotHonoured = fenceAdvanced(fence) ? null : verdict.entryKeys;
        } else {
          // A refused quarantine (the CAS ref exists with no covering job, the ledger would not
          // validate, the ref cap is exhausted, …) is a fix-forward: the red is still main's.
          action = 'fix_forward';
          reason = `quarantine_refused:${(out && out.skipped) || verdict.skipped || 'no_job'}`;
        }
      }
    } else {
      // executor is switched off (`LAND_AUTO_QUARANTINE=0`) — today's fallback byte for byte.
      action = 'fix_forward';
      reason = 'quarantine_unavailable';
    }
    // the "stream verify reds" change: promote the provisional request of every unit the verifier already streamed (filling in the job/members/evidence the provisional write could not know) and write only for the REST — with nothing streamed `rest === units`, so the write below is today's byte-for-byte.
    const { covered, rest } = streamRed.partition({ root: ctx.root, verifyJobId: jobId, units });
    const memberIds = Array.isArray(decision.members) ? decision.members : [];
    for (const entry of covered) streamRed.promote({ root: ctx.root, verifyJobId: jobId, requestId: entry.requestId, quarantineJobId: job, members: memberIds, evidence });
    if (!covered.length || rest.length) {
      fixRequestId = fixRequest.writeFixRequest(ctx.root, {
        kind: 'quarantine_fix', units: rest, evidence, verifierTip, quarantineJobId: job,
        // the request NAMES the members whose commits touch the quarantined files (the same
        // touchers the entry evidence names), so the fixer knows whose change to look at — never the whole
        // range, which would name members with no bearing on the red.
        members: memberIds,
      }).id;
    } else {
      fixRequestId = quarantineFixRequestId;
    }
    // the request is always written; annotate it with the unhonoured entries so a fixer sees
    // which red the runner is ignoring. `advisory` is the record's one free-form annotation seam
    // (`fix-request.js` is not ours to widen), and nothing else writes it on this arm.
    if (Array.isArray(ledgerNotHonoured) && ledgerNotHonoured.length) {
      fixRequest.annotateFixRequest(ctx.root, fixRequestId, { advisory: { ledgerNotHonoured } });
    }
  } else if (decision.action === 'code_red') {
    // no automatic change to main. The request is written and NO job record is
    // touched — a code red is main's debt, and no member, submitter or culprit session is told about it.
    action = 'code_red';
    reason = decision.reason;
    fixRequestId = fixRequest.writeFixRequest(ctx.root, {
      kind: 'code_red', units, evidence, reason: decision.reason,
      members: members.map(memberIdOf).filter(Boolean), verifierTip,
    }).id;
  } else {
    // fix_forward — (b)'s multi-toucher case or main-red fallback.
    //
    // `main_red_no_units` is the SAME main-red fix-forward with a narrower reason — the red
    // named no test file (the decision layer degrades a units-less `code_red` to it). It keeps the
    // `main_red` REQUEST KIND, exactly as the module documents that kind ("the static/lint/
    // unattributable fix-forward"), and that is what keeps its request id stable — `kind` is part of the
    // id (`fix-request.js#requestId`), so a red that already had a `main_red` request is re-found rather
    // than duplicated under a second `fix_forward` file.
    const mainRed = decision.reason === 'main_red' || decision.reason === 'main_red_no_units';
    const kind = mainRed ? 'main_red' : 'fix_forward';
    const decisionMembers = Array.isArray(decision.members) ? decision.members : [];
    const records = decisionMembers.map((id) => memberById.get(id)).filter(Boolean);
    const written = fixRequest.writeFixRequest(ctx.root, {
      kind,
      units,
      evidence,
      culpritJobId: records.length === 1 ? records[0].jobId : null,
      members: decisionMembers,
      verifierTip,
    });
    fixRequestId = written.id;
    action = 'fix_forward';
    reason = decision.reason;
    // the verdict is recorded only for the SOLE toucher — a multi-toucher (or nameless) red
    // narrows to no one culprit, so it records nothing.
    if (records.length === 1) recordVerdict(ctx, records[0], identitiesAll, verifierTip);
    // the advisory scan runs AFTER the request exists, only annotates it, and never reverts.
    if (runnable.length) {
      advisory = await advisoryScan({ workdir, base, members, runnable, ctx, jobId, due, findCulprit, reproducesAt, maxRunsFromEnv });
      if (advisory) fixRequest.annotateFixRequest(ctx.root, written.id, { advisory });
    }
  }

  // record the suppressed automatic write (and any intake read failure) through the module's own
  // metric path, so `land status` — and any reader of `<root>/metrics/` — sees what was held back and the
  // request it left OPEN. Written here, after the dispatch, so the row names the fix request the fallback
  // actually wrote.
  recordWriteGate({ ctx, due, units, evidence, verifierTip, action: decision.action, fixRequestId, gate });

  // the second half is reported only when the quarantine ACTUALLY happened. A refused quarantine
  // (`quarantine_refused:*`) or a switched-off executor forwards the WHOLE red, and the row's own `units`
  // already names every unit of it — a `forward` set there would read as "the rest was quarantined".
  return {
    action, reason, job, fixRequestId, advisory, ledgerNotHonoured,
    // The companion re-quarantine jobs enqueued beside a revert (empty on
    // every other action), so the row names both halves of one settle.
    reintroduced,
    forward: action === 'quarantine' ? forward : null,
  };
}

/** Queue the revert (`enqueueRevert`) and, in the same settle, put back the quarantine rows its fix's
 * releases lifted — the whole of `executeDecision`'s revert-success arm, kept out of line so that
 * dispatch stays flat.
 * A RELEASE MUST NOT OUTLIVE ITS FIX. A quarantine release that relied on the
 * reverted commit has already lifted its rows off main, so the revert must re-add them. Forbids
 * mixing the ledger edit with the revert's code, so the rows ride ONE isolated companion job per
 * ledger (`autoQuarantine.reintroduceReleased`), enqueued here. Best-effort: a reader or builder that
 * fails never loses the revert (already queued), and the next red re-quarantines the row on its own
 * evidence. Records the culprit verdict and returns `{job, reintroduced}` for the row.
 */
async function revertThenReintroduce({ ctx, workdir, verifierTip, identitiesAll, member, builtRevert, deps }) {
  const record = deps.enqueueRevert(ctx.root, workdir, {
    culpritJob: member.job, revert: builtRevert, identities: identitiesAll, verifierTip, culpritCommit: member.tip,
  });
  const job = (record && record.id) || null;
  let reintroduced = [];
  try {
    const rows = typeof deps.releasedRowsDependingOn === 'function'
      ? deps.releasedRowsDependingOn(workdir, { commit: member.tip })
      : [];
    if (rows.length && typeof deps.reintroduceReleased === 'function') {
      const jobs = await deps.reintroduceReleased(ctx.root, workdir, { tip: builtRevert.commit, rows, revertJobId: member.jobId });
      reintroduced = (Array.isArray(jobs) ? jobs : []).map((companion) => companion && companion.id).filter(Boolean);
    }
  } catch (error) {
    /* REPORT: the release-restore half failed — the revert is already queued and names itself on the row,
       and the next red re-quarantines the row on its own evidence */
    process.stderr.write(`[never-block] re-quarantine after revert failed for ${member.jobId}: ${(error && error.message) || error}\n`);
  }
  // the revert job is named on the culprit's own evidence record; nobody is told. The companion
  // re-quarantine jobs ride the same record so a reader sees both halves of one settle.
  deps.recordVerdict(ctx, member, identitiesAll, verifierTip, {
    jobId: job, commit: builtRevert.commit, ref: builtRevert.ref, reintroduced,
  });
  return { job, reintroduced };
}

// The advisory scan. `findCulprit` over the range when there is a range to halve, the
// single-tip replay when there is not — the SAME two calls and arguments today's `settleCulprit` makes,
// with the verdict reduced to what a fix request needs. NEVER reverts.
async function advisoryScan({ workdir, base, members, runnable, ctx, jobId, due, findCulprit, reproducesAt, maxRunsFromEnv }) {
  try {
    if (members.length >= 2) {
      const found = await findCulprit({
        workdir, base, members, identities: runnable, root: ctx.root, jobId, config: due.config, maxRuns: maxRunsFromEnv(),
      });
      return {
        reason: found.reason, culprit: found.culprit || null, index: found.index === undefined ? null : found.index,
        detail: found.detail || null, runs: found.runs, seconds: found.seconds,
      };
    }
    if (members.length === 1) {
      const probe = await reproducesAt({ workdir, commit: due.tip, identities: runnable, root: ctx.root, jobId, config: due.config });
      return {
        reason: probe.reason, culprit: probe.identity ? probe.identity.key : null, index: null,
        detail: probe.detail || null, runs: probe.runs, seconds: probe.seconds,
      };
    }
    return null;
  } catch (error) {
    /* REPORT: the advisory scan is an annotation, never a verdict — a scan that throws leaves the fix
       request without an advisory field and the run's own row unchanged */
    return { reason: 'error', detail: (error && (error.code || error.message)) || String(error), runs: 0, seconds: 0 };
  }
}

// Step 4: the metrics rows the rolling caps are counted from — `lib/landing/stats.js#readMetrics`, the
// existing reader (`<landing root>/metrics/*.jsonl`), narrowed to THIS target. Injectable for tests.
async function readMetricRows(root, deps) {
  if (typeof deps.readMetricRows === 'function') return deps.readMetricRows(root);
  const report = await stats.readMetrics(root);
  return report.rows;
}

module.exports = {
  settle,
  pathTouchersFromLog,
  regenerateOwnerFrom,
  selectUnits,
  phaseUnitsFrom,
  // the released-row reader and its two predicates, exported so the auto-release shape can be
  // replayed from a real repository (and so a reader can see the 24 h rule without re-deriving it).
  recentlyReleasedFiles,
  releasedCovers,
  RELEASED_ROW_REQUARANTINE_MS,
};
