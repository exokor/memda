'use strict';
// THE QUARANTINE RELEASE FENCE.
//
// The order is four steps, in this order:
//   1. quarantine the red;
//   2. WAIT for a verifier PASS that moves `refs/landing/validated/main` (the landing fence's V) past
//      the quarantine commit;
//   3. fix;
//   4. release, in one isolated commit.
//
// A FIX may land before step 2. Its RELEASE may not: releasing an entry before V has passed the commit
// that added it moves the red back onto main with nothing having proved main green since. That is the
// damage this prevents -- entries released minutes after quarantining them, before any verifier PASS,
// while V stayed pinned at a single older commit all day: main was never proven green between reds.
//
// So: a commit that REMOVES a quarantine-ledger entry is refused when the commit that ADDED that entry
// is not yet an ancestor of V. An override is explicit, carried as the commit-message trailer
//
//     Quarantine-Release-Override: <reason>
//
// (an EMPTY override text -- a bare `Quarantine-Release-Override:` line -- does not count).
//
// WHY THE COMMIT-MSG PHASE OWNS THE REFUSAL. githooks(5) runs `pre-commit` BEFORE git obtains the
// commit message, so `$GIT_DIR/COMMIT_EDITMSG` there still holds the PREVIOUS commit's text (the same
// finding `tools/check-isolated-commit/init/01.js` records for the split-manifest trailer). A phase
// that cannot see the message cannot honour the trailer, so it must not refuse: refusing there would
// make the documented override unreachable. The release check's `--check-commit-message` half -- which
// every session commit runs (tools/install-hooks.sh installs the commit-msg shim beside the pre-commit
// one) -- is the one phase where the message and the staged file list are BOTH available, exactly like
// the existing `Split-File:` trailer. `packages/ctm/lib/landing/gate.js` re-runs the same rule
// over a submitted RANGE, so a commit made with `--no-verify` cannot slip a release through the queue.
//
// ONE implementation, three call sites: `checkQuarantineRelease` (a staged diff, the commit-msg half),
// `checkQuarantineReleaseRange` (a landed range, `lib/landing/gate.js`) and `filterReleaseCandidates`
// (the queue's own auto-release sweep, `lib/landing/auto-quarantine.js`). Nothing here writes; every
// function is a reader.
//
// The ledgers are `tests/quarantine.json` in every project, plus the export's per-destination ledger
// (`quarantine/quarantine.json` under each destination) -- matched by BASENAME, the same seam the
// check's `isQuarantineLedger` uses.
//
// AN OSS-ROUTED TEST FILE NEEDS AN EXPORT-LAYOUT PROOF TOO. A tools-ledger row was released on
// `tools/deflake.sh` tools-layout logs alone and went red in the memda-oss EXPORT layout within the
// hour, because the export renames directories (`tools/` -> `tools/`) and re-spells paths, so a tools
// pass does not prove the exported layout. A release of an OSS-routed file is therefore refused unless
// the same commit (or range)
// carries an export-layout green proof -- written by `tools/export-layout-deflake.js --file <tools path>`
// as `<ledger dir>/.deflake/<file-stem>-export-<YYYYMMDD>.log` -- exactly as the per-destination ledger
// already releases only on export-layout streaks. The `Quarantine-Release-Override:` trailer
// clears this refusal the same way it clears the V rule. The rule, its proof format and its reasons are
// below ("AN OSS-ROUTED FILE NEEDS AN EXPORT-LAYOUT PROOF").

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
// The whole-file pass receipt a release must carry -- its reader and its refusal text
// live in their own module, so this fence only wires in one more refusal kind.
const receiptLib = require('./whole-file-pass-receipt');
// `isPhaseFile` marks a ledger row whose `file` is `phase:<name>` -- a LINT PHASE (or
// one lint command inside one), never a test file (`tools/quarantine-lib.js#isPhaseFile`). Such a row has
// no whole-file PASS of its own: its proof is the phase passing at the tip (the existing V-fix + phase
// checks), so the whole-file receipt rule below skips it. The predicate is read from its one home rather
// than re-spelling the `phase:` prefix here.
const { isPhaseFile } = require('./quarantine-lib');
// The net-survival filter for the range walk -- a row a commit removes that is
// present again at the range tip is not a release. Its rule and its identity live in their own module.
const { survivingRemovals } = require('./lib/quarantine-release-net');

const VALIDATED_REF = 'refs/landing/validated/main';
const LEDGER_BASENAME = 'quarantine.json';
// A trailing trailer line whose text is non-empty (an empty override does not count).
const OVERRIDE_TRAILER = /^[ \t]*Quarantine-Release-Override:[ \t]*(\S.*?)[ \t]*$/;
const ORDER_TEXT = 'Release rule: quarantine, then wait for a verifier PASS that moves '
  + `${VALIDATED_REF} past the quarantine commit, then fix, then release in one isolated commit. `
  + 'A fix may land before that PASS; its RELEASE may not.';

function isQuarantineLedgerPath(file) {
  return String(file || '').split('/').pop() === LEDGER_BASENAME;
}

// The override text of a commit message, or null. Scanned line by line over the WHOLE message (not just
// the last paragraph) because a committer writes the trailer wherever the commit template leaves room; the
// text after the colon must be non-empty.
function parseReleaseOverride(message) {
  if (typeof message !== 'string' || !message) return null;
  for (const raw of message.split('\n')) {
    const match = OVERRIDE_TRAILER.exec(raw.replace(/\r$/, ''));
    if (match && match[1] && match[1].trim()) return match[1].trim();
  }
  return null;
}

function entryKey(entry) {
  return `${entry && entry.file}\t${entry && entry.test}`;
}

// The `entries` array of a ledger text, or null when the text is absent/unparsable (never evidence).
function ledgerEntries(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const doc = JSON.parse(text);
    return doc && Array.isArray(doc.entries) ? doc.entries : null;
  } catch {
    return null; /* expected: an unparsable ledger is never evidence of a release */
  }
}

// The entries `headText` carries that `nextText` does not, by the (file, test) identity the ledgers and
// `tools/quarantine-lib.js#quarantineKey` share.
function removedEntries(headText, nextText) {
  const head = ledgerEntries(headText);
  if (!head) return [];
  const kept = new Set((ledgerEntries(nextText) || []).map(entryKey));
  return head.filter((entry) => entry && entry.file && entry.test && !kept.has(entryKey(entry)));
}

// ── merge inheritance: a row removal a MERGE inherited from another parent ────────────────────
// A lane that merges the target into its branch stages the target's OWN ledger release. The staged half
// reads `HEAD:<ledger>` -> `:<ledger>` and the range half reads `<diffBase>:<ledger>` -> `<sha>:<ledger>`,
// so an inherited removal looks exactly like one the lane authored and the fence refuses a commit that
// released nothing (a lane merging main was refused as a stale-receipt release, because main's
// release hunk sat in the merge diff against the lane's first parent). Such a commit must be rebased
// instead of merged, which is the wrong remedy.
//
// A removed row is INHERITED -- and so exempt from the release and receipt rules -- when a parent OTHER
// than the first (the merge target) BOTH lacks the row at its own tip AND is where that row came from:
// the row's ADD commit (`findAddCommit`, the same reader the fence itself uses) is on that parent's
// history. Those two facts together say the target HAD the row and the target REMOVED it, so the merged
// resolution is the target's own release, not this commit's.
//
// Absence alone is NOT enough, and this is the whole reason the second fact is read. In the merge-first
// train (`tests/check-isolated-commit.test/init/02.js` case (j)) the train resolves a ledger conflict by
// dropping a row the FIRST parent had just added; that row is absent from the other parent simply because
// the other parent never had it. Exempting on absence alone would admit a release somebody wrote in the
// merge itself -- the exact hole the (j) case exists to close -- so the add commit must be on the other
// parent's history too.
//
// The judgment is PER ROW, so a row this commit itself removes in the same merge is still checked; and
// only a MERGE gets the exemption (MERGE_HEAD present in the staged half, >=2 parents in the range half),
// so a plain commit behaves exactly as before.
//
// A parent that does NOT carry a parsable ledger at all proves nothing and exempts nothing: a missing
// blob is not evidence that the target released the row (this mirrors the split-inheritance rule,
// `tools/check-isolated-commit/parts/01-is-freeze.js#inheritedFromParent`).
function authoredRemovals(removed, { run, cwd, ledgerPath, otherRefs } = {}) {
  const rows = removed || [];
  if (!rows.length || !otherRefs || !otherRefs.length) return rows;
  const targets = [];
  for (const ref of otherRefs) {
    const shown = run(cwd, ['show', `${ref}:${ledgerPath}`]);
    if (shown.status !== 0) continue;
    const entries = ledgerEntries(shown.stdout);
    if (entries !== null) targets.push({ ref, entries });
  }
  if (!targets.length) return rows;
  return rows.filter((entry) => {
    const key = entryKey(entry);
    // INHERITED only when a target is a REAL ledger that lacks the row AND the row's add commit is in
    // that target's own history -- i.e. that side held the row and took it away.
    return !targets.some(({ ref, entries }) => !entries.some((row) => entryKey(row) === key)
      && findAddCommit(run, cwd, ledgerPath, entry, ref) !== null);
  });
}

// The parents of a commit, first parent first (`git rev-list --parents -n 1 <sha>` drops the sha). An
// empty array when the commit cannot be resolved -- no parent is then consulted.
function commitParents(run, cwd, sha) {
  const line = lines(run(cwd, ['rev-list', '--parents', '-n', '1', sha]).stdout)[0];
  return (line || '').split(' ').slice(1).filter(Boolean);
}

function isExpiredEntry(entry, now) {
  const at = new Date(entry && entry.expires);
  return !Number.isNaN(at.getTime()) && at.getTime() < now.getTime();
}

function makeRunner(runner) {
  return (cwd, args) => {
    try {
      const stdout = runner(cwd, args);
      return { status: 0, stdout: stdout === undefined || stdout === null ? '' : String(stdout) };
    } catch (error) {
      const status = typeof error.status === 'number' ? error.status : 1;
      const stdout = error.stdout === undefined || error.stdout === null ? '' : String(error.stdout);
      return { status, stdout };
    }
  };
}

function defaultRunner(cwd, args) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
  });
}

function lines(text) {
  return String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

function entryPresentAt(run, cwd, rev, ledgerPath, entry) {
  const shown = run(cwd, ['show', `${rev}:${ledgerPath}`]);
  if (shown.status !== 0) return false;
  return (ledgerEntries(shown.stdout) || []).some((row) => row && entryKey(row) === entryKey(entry));
}

// The commit that ADDED `entry` to `ledgerPath`, searched from `rev`, or null. Candidates come from a
// pickaxe on the entry's own values limited to the ledger path (the most recent add wins), and each
// candidate is only accepted when the entry is present at it and absent from EVERY parent -- so a
// commit that merely carried the entry forward, or a merge, is never mistaken for the add.
//
// `rev` is the revision the search STARTS FROM, and it is never implicitly HEAD: the queue measures a
// member whose history the workdir's HEAD need not contain (the submitter's checkout is usually on the
// TARGET, not on the branch being landed), and a search from HEAD there finds no add commit AT ALL --
// which reads as "this entry was never quarantined" and refuses a release the fence has in fact already
// proved, forever, with no way to clear it. Range mode passes the diffed commit's own parent (the
// history that commit was made on); the staged/commit-msg phase passes HEAD, which IS the commit being
// made; the sweep passes HEAD, which is the ref it will release onto.
function findAddCommit(run, cwd, ledgerPath, entry, rev = 'HEAD') {
  // The FILE needle first (specific), then the test (often the generic "(file)"), and EVERY needle's
  // candidates are kept: `-S` counts net occurrences, so a commit that added this row while removing
  // another "(file)" row (a merge does this) is invisible to the test needle alone -- stopping
  // at the first needle that returned anything left only the commit that added a DUPLICATE copy of the
  // key, which no add check accepts, and the release read "(not found in this branch history)" forever
  // (e.g. tests/remote-shard-core.test.js listed twice).
  const needles = [entry.file, entry.test].filter((value, i, all) => typeof value === 'string' && value && all.indexOf(value) === i);
  const candidates = [];
  for (const needle of needles) {
    for (const sha of lines(run(cwd, ['log', rev, '--format=%H', '--full-history', '-S', needle, '--', ledgerPath]).stdout)) {
      if (!candidates.includes(sha)) candidates.push(sha);
    }
  }
  for (const sha of candidates) {
    if (!entryPresentAt(run, cwd, sha, ledgerPath, entry)) continue;
    const parents = lines(run(cwd, ['rev-list', '--parents', '-n', '1', sha]).stdout)[0];
    const parentShas = (parents || '').split(' ').slice(1);
    if (parentShas.every((parent) => !entryPresentAt(run, cwd, parent, ledgerPath, entry))) return sha;
  }
  return null;
}

function isAncestor(run, cwd, commit, ref) {
  return run(cwd, ['merge-base', '--is-ancestor', commit, ref]).status === 0;
}

// The target branch's ref, resolved in `cwd` -- or null when it does not resolve there (a bare/queue
// checkout, or a caller that did not name the branch). Only the merge-attribution rule below reads it.
function resolveTargetRef(run, cwd, target) {
  if (!target) return null;
  for (const ref of [`refs/heads/${target}`, target]) {
    if (run(cwd, ['rev-parse', '--verify', '--quiet', ref]).status === 0) return ref;
  }
  return null;
}

// WHICH parent a commit's own change is measured against. For an ordinary commit this is `${sha}^` --
// the one it was made on. For a MERGE the first parent is the branch it was merged ONTO, which is
// exactly the wrong side when a SUBMITTED BRANCH merged the target INTO ITSELF: `diff <sha>^ <sha>`
// then reports everything the TARGET contributed since the fork as if the branch had done it, and a
// release the target itself made (or a proof the target never carried) is attributed to the member --
// a merge of main then produced phantom export-layout findings, all of them main's own release.
//
// The rule: when EXACTLY ONE parent lies on the target's history, that parent is the target side, so
// the commit's own contribution is `diff <targetSideParent> <sha>`. When no parent (or more than one)
// is on the target's history -- a merge between two feature branches, or a train commit whose first
// parent is the target tip and whose second parent is the member -- the first parent stands, which is
// what the pre-existing tests and the queue's train merge (`-p <head> -p <member.tip>`) both require.
function attributionBase(run, cwd, sha, targetRef) {
  const line = lines(run(cwd, ['rev-list', '--parents', '-n', '1', sha]).stdout)[0];
  const parents = (line || '').split(' ').slice(1).filter(Boolean);
  if (parents.length < 2 || !targetRef) return `${sha}^`;
  const onTarget = parents.filter((parent) => isAncestor(run, cwd, parent, targetRef));
  return onTarget.length === 1 ? onTarget[0] : `${sha}^`;
}

// The LANDING commit -- the commit that put `entry` on V's
// own first-parent chain -- as opposed to `findAddCommit`'s ADD commit, which is the train commit the
// queue's merge brought in. The two differ exactly where it matters: a quarantine lands as a MERGE
// (`land(land-quarantine/<fixRequestId>-<project>): Quarantine N case(s)`), so the add commit is that
// merge's second parent while V was advanced ONTO the merge.
//
// Walked with `--first-parent` + the same pickaxe as `findAddCommit`, so the search is one git call per
// needle and the first-parent diff of a merge (the tree its own landing produced) is what is asked --
// never a side branch's. Returns null when the row is not on V's first-parent history at all (a
// side-branch row V never carried: nothing to compare a fix against, so the caller holds).
function findLandingCommit(run, cwd, ledgerPath, entry, validated) {
  const needles = [entry.test, entry.file].filter((value) => typeof value === 'string' && value);
  for (const needle of needles) {
    const candidates = lines(run(cwd, ['log', '--first-parent', validated, '--format=%H', '-S', needle, '--', ledgerPath]).stdout);
    if (!candidates.length) continue;
    for (const sha of candidates) {
      if (!entryPresentAt(run, cwd, sha, ledgerPath, entry)) continue;
      const parents = lines(run(cwd, ['rev-list', '--parents', '-n', '1', sha]).stdout)[0];
      const firstParent = (parents || '').split(' ')[1] || null;
      // The landing commit is where the row APPEARED on the chain: present at it, absent from its own
      // first parent (a commit that merely carried the row forward is not the landing).
      if (!firstParent || !entryPresentAt(run, cwd, firstParent, ledgerPath, entry)) return sha;
    }
  }
  return null;
}

// The paths changed between two commits, or null when git could not answer (never evidence of a fix).
function changedPathsBetween(run, cwd, from, to) {
  const res = run(cwd, ['diff', '--name-only', from, to]);
  if (res.status !== 0) return null;
  return lines(res.stdout);
}

/**
 * "A fix is in V", as ONE checkable predicate. V's job is to prove the RED is gone, and the
 * only thing a release may rest on is a change since the row was quarantined. `isAncestor(add, V)` alone
 * does not say that: `git merge-base --is-ancestor X X` is TRUE, so a V advanced ONTO the quarantine
 * commit itself (exactly what a bare probe pass did, `reason: probe_green`) admitted a release for a
 * red nobody had fixed -- the probe pass alone became the release's whole evidence.
 *
 * The rule, stated as the code implements it: a release candidate is admitted only when the commit that
 * LANDED its ledger row is a STRICT ancestor of V AND at least one commit in `landing..V` changes a path
 * that is NOT a quarantine ledger. That is "V is not the quarantine commit itself, and not a descendant
 * whose only changes since the quarantine commit are quarantine-ledger commits (an append, a re-release,
 * a re-quarantine)": a ledger-only descendant proves the row was WRITTEN, never that its red was fixed.
 *
 * Refusals carry their own reason: `no_fix_in_v` (the row landed on V itself, or nothing but ledgers
 * moved since) is reported separately from `quarantine_release_unvalidated` (V has not even passed the
 * landing yet), so a row that waits on a real fix is never mistaken for one that waits on the fence.
 *
 * Every refusal ALSO names `add` -- the commit that quarantined the row -- because the queue's log and
 * `refusalText` read it. On the `no_fix_in_v` path that is the landing commit itself (V's own
 * first-parent history is where the row appeared). When the row is not on V's first-parent history at
 * all, the landing walk cannot answer, so `findAddCommit` (the earlier reader, over the checkout's own
 * history) supplies the sha; only when that is empty too does `add` stay null, and every reader already
 * spells that `(not found in this branch history)`.
 *
 * Known limit, stated rather than hidden: this reads GIT ONLY. It cannot tell a gate PASS that EXCUSED
 * the row (it was still in `quarantine.json`, so the run proved nothing about its red) from one that
 * genuinely ran it -- that half is the streak writer's job (`tools/quarantine-lib.js#recordOutcome`: only
 * an EXECUTED pass counts) and the probe's (`lib/landing/verifier-hold-probe.js`: a skip is not a pass).
 * Closing it here would need the excusal ledger of the run that moved V, which the fence does not hold.
 *
 * The fix-request spelling (the fix request's OWN fix commit is an ancestor of V) is not
 * used: a candidate carries no resolvable fix-request id -- the entry's `note: 'fix-request <id>'` is a
 * free-text hint (`quarantine-lib.js#entryKey` reads only file+test) and the fix-request records live
 * under the landing root, not in the git the fence reads. The rule above is the strongest one this data
 * supports.
 */
function carriesFixInV(run, cwd, ledgerPath, entry, validated) {
  const landing = findLandingCommit(run, cwd, ledgerPath, entry, validated);
  if (!landing) {
    // V has not even passed the row: the landing walk is over V's own first-parent chain, so an empty
    // answer means exactly that. Report the ADD commit when one exists, so the queue's log still names
    // who quarantined the red (the earlier spelling of `add`).
    return { ok: false, landing: null, add: findAddCommit(run, cwd, ledgerPath, entry), reason: 'quarantine_release_unvalidated' };
  }
  if (!isAncestor(run, cwd, landing, validated)) return { ok: false, landing, add: landing, reason: 'quarantine_release_unvalidated' };
  // A STRICT ancestor: `landing === V` must not release (`merge-base --is-ancestor` would say yes, and
  // V would be the quarantine commit itself).
  const since = changedPathsBetween(run, cwd, landing, validated);
  if (since === null) return { ok: false, landing, add: landing, reason: 'no_fix_in_v' };
  const nonLedger = since.filter((file) => !isQuarantineLedgerPath(file));
  if (!nonLedger.length) return { ok: false, landing, add: landing, reason: 'no_fix_in_v' };
  return { ok: true, landing, add: landing, reason: null, fix: nonLedger };
}

function resolveValidated(run, cwd) {
  const rev = run(cwd, ['rev-parse', '--verify', '--quiet', VALIDATED_REF]);
  const sha = rev.stdout.trim();
  return rev.status === 0 && sha ? sha : null;
}

function refusalText(violations, validated) {
  const rows = violations.map(({ ledger, entry, add }) => `  ${ledger}: ${entry.file} :: ${entry.test}`
    + `\n    quarantined by ${add || '(not found in this branch history)'}`);
  return `QUARANTINE RELEASE REFUSED -- the fence has not proven this quarantine yet.\n`
    + `  ${ORDER_TEXT}\n`
    + `  V (${VALIDATED_REF}) = ${validated}\n`
    + `${rows.join('\n')}\n`
    + '  Wait for a verifier PASS that moves V past the quarantine commit(s) above, then release in one\n'
    + "  isolated commit. To release now, add the trailer line\n"
    + "    Quarantine-Release-Override: <reason>";
}

// The pure decision over already-read ledger texts: which removals are unvalidated releases. Keeps the
// git-touching callers tiny and lets the CLI/queue share ONE rule. `rev` is the history the add commit is
// looked up in (see `findAddCommit`) -- the caller that diffed a commit passes that commit's parent.
// `removed` overrides the removal set the caller already computed and filtered through `authoredRemovals`
// (a merge's inherited rows dropped); when omitted, the removals come from the two texts, as before.
function unvalidatedRemovals({ run, cwd, ledgerPath, previousText, nextText, validated, now = new Date(), rev = 'HEAD', removed = null }) {
  const findings = [];
  for (const entry of (removed || removedEntries(previousText, nextText))) {
    if (isExpiredEntry(entry, now)) continue; // expiry, not a release -- no check
    const add = findAddCommit(run, cwd, ledgerPath, entry, rev);
    if (add && isAncestor(run, cwd, add, validated)) continue; // the fence already proved it
    findings.push({ ledger: ledgerPath, entry, add });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------
// A RELEASE MUST NOT OUTLIVE ITS FIX.
//
// The fence above proves a release is not PREMATURE (V has passed the quarantine commit). It does not
// prove the FIX the release stands on is still on main. A red-fixer released rows whose fix an
// automated responder had ALREADY auto-reverted, so main went red on the released rows at the next
// verify with nothing having re-armed the quarantine. The release was legitimate at the moment it was
// WRITTEN and stale at the moment it LANDED.
//
// HOW A RELEASE NAMES ITS FIX. A red-fixer release is a commit whose message carries the red-fixer
// request ids the fixer stamped on BOTH the fix commit and the release, spelled `(red-fixer <id> <id>
// ...)` (e.g. `chore(quarantine): release ... (red-fixer 0123abcd4567 ..., isolated commit)`). This
// guard reads those ids and resolves them to the fix commits on main whose SUBJECT carries the same
// stamp (the fix commits, never the release commits -- a release is excluded by its own subject). A
// release may also name its fix STRUCTURALLY with the trailer
//
//     Quarantine-Release-Fix: <sha>
//
// (the machine-readable form of the same fact; the header is prose a human wrote). A release that names
// no fix -- the queue's own streak release, `land: release N quarantined case(s) (auto)`, relies on proof
// of green, not on a fix commit -- is never refused by this rule.
//
// REVERTED means a later commit on main whose message carries `Revert "<the fix commit's subject>"` (the
// exact line `auto-revert.js#buildRevert` writes), or a fix that is not an ancestor of the revision at
// all (a rollback). Detection is subject-scoped (`--fixed-strings --grep`), so no regex metacharacter in
// a subject can make one commit's revert answer for another's. The `Quarantine-Release-Override`
// trailer clears this refusal exactly as it clears the unvalidated-release one.
const FIX_TRAILER = /^[ \t]*Quarantine-Release-Fix:[ \t]*([0-9a-f]{7,40})[ \t]*$/;
const RED_FIXER_STAMP = /\(red-fixer[ \t]+([0-9a-f]{8,40}(?:[ \t]+[0-9a-f]{8,40})*)/;
// A RELEASE commit's own subject, in both spellings observed: the fixer's bare commit and its land merge.
const RELEASE_SUBJECT = /^(?:land\([^)]*\):[ \t]*)?(?:chore\(quarantine\):[ \t]*release|land:[ \t]*release[ \t]+\d+[ \t]+quarantined)/;

// The fix commit a release names STRUCTURALLY, via the `Quarantine-Release-Fix:` trailer (a sha), or [].
function parseReleaseFixShas(message) {
  if (typeof message !== 'string' || !message) return [];
  const out = [];
  for (const raw of message.split('\n')) {
    const match = FIX_TRAILER.exec(raw.replace(/\r$/, ''));
    if (match && !out.includes(match[1])) out.push(match[1]);
  }
  return out;
}

// The red-fixer request ids a commit message carries (`(red-fixer <id> <id> ...)`), deduped, or [].
function parseRedFixerIds(message) {
  if (typeof message !== 'string' || !message) return [];
  const stamp = RED_FIXER_STAMP.exec(message);
  return stamp ? [...new Set(stamp[1].trim().split(/[ \t]+/))] : [];
}

function isReleaseSubject(subject) {
  return RELEASE_SUBJECT.test(String(subject || ''));
}

// The revision the fix is looked up in / proved against: the target branch when this checkout carries
// one, else HEAD (a dev checkout on the release branch -- the release's own history is what must contain
// its fix). Never null: a checkout with neither still resolves HEAD.
function releaseRev(run, cwd) {
  for (const ref of ['refs/heads/main', 'main', 'HEAD']) {
    if (run(cwd, ['rev-parse', '--verify', '--quiet', ref]).status === 0) return ref;
  }
  return 'HEAD';
}

function commitSubjectOf(run, cwd, sha) {
  const res = run(cwd, ['log', '-1', '--format=%s', sha]);
  return res.status === 0 ? res.stdout.trim() : '';
}

// The fix commits a release's red-fixer ids resolve to, over `rev`: every commit whose subject carries a
// `(red-fixer ...)` stamp sharing at least one id with the release, excluding the release commits
// themselves (a release names its own ids). Newest first (git log order), `{sha, subject}`.
function fixCommitsForIds(run, cwd, ids, rev) {
  if (!ids.length) return [];
  const set = new Set(ids);
  const out = [];
  for (const line of lines(run(cwd, ['log', rev, '--format=%H%x09%s']).stdout)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const sha = line.slice(0, tab);
    const subject = line.slice(tab + 1);
    if (isReleaseSubject(subject)) continue; // a release is not a fix
    const stamp = RED_FIXER_STAMP.exec(subject);
    if (!stamp) continue;
    if (!stamp[1].trim().split(/[ \t]+/).some((id) => set.has(id))) continue;
    out.push({ sha, subject });
  }
  return out;
}

// The commit that REVERTED `fix` -- a later commit on `rev` whose message carries the exact line
// `Revert "<fix subject>"` -- or null. Read with `--fixed-strings`, so a subject full of regex
// metacharacters is matched literally.
function revertedBy(run, cwd, fix, rev) {
  if (!fix || !fix.subject) return null;
  const needle = `Revert "${fix.subject}"`;
  return lines(run(cwd, ['log', rev, '--format=%H', '--fixed-strings', `--grep=${needle}`]).stdout)
    .find((sha) => sha !== fix.sha) || null;
}

// The fix commits a release names, resolved on `rev`: `{sha, subject}` for a fix that is on `rev`,
// `{sha, missing:true}` for a trailer sha `rev` does not hold, and `{sha, subject, reverter}` for one a
// later `Revert "<subject>"` commit undid. An empty array means the release names no fix (never refused).
function releasedFixFindings({ run, cwd, message, rev = null }) {
  const target = rev || releaseRev(run, cwd);
  const fixes = [];
  for (const sha of parseReleaseFixShas(message)) {
    const resolved = run(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
    const full = resolved.status === 0 ? resolved.stdout.trim() : '';
    const subject = full ? commitSubjectOf(run, cwd, full) : '';
    fixes.push(full ? { sha: full, subject } : { sha, missing: true });
  }
  for (const fix of fixCommitsForIds(run, cwd, parseRedFixerIds(message), target)) {
    if (!fixes.some((seen) => seen.sha === fix.sha)) fixes.push(fix);
  }
  const findings = [];
  for (const fix of fixes) {
    if (fix.missing) { findings.push({ sha: fix.sha, reason: 'fix_missing' }); continue; }
    if (!isAncestor(run, cwd, fix.sha, target)) { findings.push({ sha: fix.sha, subject: fix.subject, reason: 'fix_not_on_main' }); continue; }
    const reverter = revertedBy(run, cwd, fix, target);
    if (reverter) findings.push({ sha: fix.sha, subject: fix.subject, reverter, reason: 'fix_reverted' });
  }
  return findings;
}

function releasedFixText(rows, rev) {
  const body = rows.map((row) => {
    const label = row.reason === 'fix_missing'
      ? `  fix ${row.sha} is not in this history (a rollback, or a trailer naming a foreign commit)`
      : row.reason === 'fix_not_on_main'
        ? `  fix ${row.sha} (${row.subject}) is not on ${rev}`
        : `  fix ${row.sha} (${row.subject}) was reverted by ${row.reverter}`;
    return label;
  });
  return `QUARANTINE RELEASE REFUSED -- the fix this release relies on is not on main.\n`
    + `  A release may not outlive its fix: if the fix was auto-reverted, its release re-adds the red.\n`
    + `  revision = ${rev}\n`
    + `${body.join('\n')}\n`
    + '  Re-apply the fix (or re-quarantine the rows) before releasing them. To release now, add the trailer\n'
    + '  line\n'
    + "    Quarantine-Release-Override: <reason>";
}

// ---------------------------------------------------------------------------------------------------
// AN OSS-ROUTED FILE NEEDS AN EXPORT-LAYOUT PROOF.
//
// Tools-ledger (`tests/quarantine.json`) rows were released on `tools/deflake.sh` 10/10 logs run in the
// TOOLS layout as their only evidence, and one went red in the memda-oss EXPORT layout within the hour.
// The files are OSS-routed: the post-merge verifier also runs them through
// the export's layout-test runner, which EXPORTS the tree and runs each selected test in the
// exported layout. A tools-layout pass is not a proof of that layout -- the export renames directories
// (`tools/` -> `tools/`) and re-spells paths, so the same test can pass here and fail there. That is the
// whole class of defect the `export-layout` gate phase exists to catch.
//
// THE RULE. A removal is refused when the row's file is OSS-ROUTED and the commit (or range) carries no
// export-layout proof for it. "OSS-routed" is the export phase's OWN selection -- `selectChangedFiles`
// in `lib/export-layout-tests.js`, whose path map (`lib/routing.js` over `routing.json`) is never
// re-derived here -- intersected with the one thing a selection over CHANGED paths cannot see: the tree
// must actually CARRY the entry. A ledger row names a path; only a path the tree holds is a test the
// phase can run, and a row naming a fixture or phantom path (a split section, a deleted file) is not a
// releasable red.
//
// THE PROOF is `<proof dir>/<file-stem>-export-<YYYYMMDD>.log`, where the proof dir is the `.deflake`
// directory beside the ledger -- the same relative place the tools-layout deflake log lives
// (`tools/deflake.sh`: `<project>/tests/.deflake`). It must have (`exportProofVerdict`):
//   * a first line `META: export-layout ...`;
//   * one `SOURCE: { ... }` JSON line whose `selectedFile` names the tools file being proved;
//   * at least `EXPORT_PROOF_RUNS` (3) lines `=== run i/N: PASS ...` and no `FAIL` run line.
// The producer `tools/export-layout-deflake.js --file <tools path> [--runs N]` writes exactly that by
// running the phase's own CLI N times. The `Quarantine-Release-Override:` trailer clears this
// refusal exactly as it clears the V rule.
//
// WHY THE TOOLS LEDGERS ONLY: the per-destination export ledger is already released only on an
// export-layout streak -- the only phase that runs its files is the
// export phase -- so it needs no second proof, and this rule is deliberately silent about it.
const DEST_LEDGER_RE = /(^|\/)export\/quarantine\/[^/]+\/quarantine\.json$/;
// `<file-stem>-export-<YYYYMMDD>.log`, the name `tools/export-layout-deflake.js` writes.
const EXPORT_LOG_RE = /-export-\d{8}\.log$/;
const EXPORT_META_RE = /^META: export-layout\b/;
const EXPORT_RUN_RE = /^=== run \d+\/\d+: (PASS|FAIL)\b/;
const EXPORT_PROOF_RUNS = 3;
const EXPORT_PRODUCER = 'node tools/export-layout-deflake.js';
const EXPORT_ORDER_TEXT = 'An OSS-routed test file needs an export-layout '
  + 'green proof as well as the tools-layout one, because the export renames directories and re-spells '
  + 'paths, so a tools pass does not prove the exported memda-oss layout.';

// A TOOLS-project ledger (`tests/quarantine.json`, at the repo root or in a project) -- everything
// matched by basename EXCEPT the OSS export's per-destination ledger, which releases on its own streak.
function isToolsLedgerPath(file) {
  return isQuarantineLedgerPath(file) && !DEST_LEDGER_RE.test(String(file || ''));
}

// The directory the export-layout proof beside `ledgerPath` lives in: the `.deflake` directory next to
// the ledger, which is where `tools/deflake.sh` puts the tools-layout log for the same project too.
function exportProofDir(ledgerPath) {
  return `${path.posix.dirname(String(ledgerPath))}/.deflake`;
}

// The TREE-relative tools path a ledger row names. Rows are relative to the ledger's PROJECT directory
// (`packages/ctm/tests/quarantine.json` + `tests/x.test.js` -> `packages/ctm/tests/x.test.js`),
// which is what the export phase's path map and the routing rule both read.
function rowToolsPath(ledgerPath, entry) {
  const file = String((entry && entry.file) || '');
  const projectDir = path.posix.dirname(path.posix.dirname(String(ledgerPath)));
  if (!file || projectDir === '.' || projectDir === '' || file.startsWith(`${projectDir}/`)) return file;
  return `${projectDir}/${file}`;
}

// The `<stem>-export-` prefix of a tools path's proof log (`x.test.js` -> `x-export-`).
function exportLogPrefix(toolsPath) {
  const base = String(toolsPath || '').split('/').pop();
  const stem = base.endsWith('.test.js') ? base.slice(0, -'.test.js'.length) : base;
  return `${stem}-export-`;
}

function normalizeRel(file) {
  const normalized = path.posix.normalize(String(file || ''));
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

// The verdict of one proof log's TEXT for `toolsPath`: `{ok: true, passes}` or `{ok: false, reason}`,
// with `reason` in the refusal vocabulary (`missing`/`bad_header`/`source_mismatch`/`fail_run`/`short`).
function exportProofVerdict(text, toolsPath) {
  const raw = String(text === undefined || text === null ? '' : text);
  if (!raw.trim()) return { ok: false, reason: 'missing' };
  const rows = raw.split('\n').map((line) => line.replace(/\r$/, ''));
  if (!EXPORT_META_RE.test(rows[0].trim())) return { ok: false, reason: 'bad_header' };
  let named = null;
  let hasSource = false;
  for (const row of rows) {
    const line = row.trim();
    if (!line.startsWith('SOURCE:')) continue;
    hasSource = true;
    try {
      const meta = JSON.parse(line.slice('SOURCE:'.length).trim());
      // `selectedFile` is the field `tools/deflake.sh` writes; `file` is accepted as its alias.
      named = meta && typeof meta === 'object' ? (meta.selectedFile || meta.file || null) : null;
    } catch (error) {
      named = null; /* expected: an unparsable SOURCE line names no file, so the proof is not this file's */
    }
    break;
  }
  if (!hasSource || normalizeRel(named) !== normalizeRel(toolsPath)) return { ok: false, reason: 'source_mismatch' };
  let passes = 0;
  for (const row of rows) {
    const match = EXPORT_RUN_RE.exec(row.trim());
    if (!match) continue;
    if (match[1] === 'FAIL') return { ok: false, reason: 'fail_run' };
    passes += 1;
  }
  if (passes < EXPORT_PROOF_RUNS) return { ok: false, reason: 'short' };
  return { ok: true, passes };
}

// The proof LOGS among `paths` (repo-relative paths already known to belong to the commit/range) that
// are this tools path's own proof, in path order.
function exportProofPaths(paths, ledgerPath, toolsPath) {
  const dir = exportProofDir(ledgerPath);
  const prefix = exportLogPrefix(toolsPath);
  return (paths || []).filter((candidate) => {
    if (typeof candidate !== 'string' || !candidate.startsWith(`${dir}/`)) return false;
    const base = candidate.slice(dir.length + 1);
    return !base.includes('/') && base.startsWith(prefix) && EXPORT_LOG_RE.test(base);
  });
}

// The export-layout proof a release of `toolsPath` carries among `paths`, read at `revSpec` (`':'` for
// the index, else `'<rev>:'`). `{ok: true, path}` when one log verifies; otherwise `{ok: false, reason}`
// where `missing` means no proof log was carried at all (as opposed to one carried and unreadable/failed).
function exportProofFor({ run, cwd, ledgerPath, toolsPath, paths, revSpec }) {
  const candidates = exportProofPaths(paths, ledgerPath, toolsPath);
  if (!candidates.length) return { ok: false, reason: 'missing' };
  let reason = 'missing';
  for (const candidate of candidates) {
    const shown = run(cwd, ['show', `${revSpec}${candidate}`]);
    if (shown.status !== 0) { reason = 'missing'; continue; }
    const verdict = exportProofVerdict(shown.stdout, toolsPath);
    if (verdict.ok) return { ok: true, path: candidate };
    reason = verdict.reason;
  }
  return { ok: false, reason };
}

// The export-layout proof LOGS in a TREE: the `.deflake` directory beside `ledgerPath` at `rev` (`':'`
// for the staged index -- `git show :` reads the index but `git ls-tree` has no tree to name, so the
// index is listed with `git ls-files` -- or a commit sha, listed with `git ls-tree`). One listing per
// call; `exportProofPaths` narrows it to ONE row's own logs before any per-path `git log -1`.
function proofPathsInTree(run, cwd, ledgerPath, rev) {
  const dir = exportProofDir(ledgerPath);
  const args = rev === ':'
    ? ['ls-files', '--', dir]
    : ['ls-tree', '-r', '--name-only', rev, '--', dir];
  return lines(run(cwd, args).stdout);
}

// The row's OWN proof logs among a TREE's `proofPaths`, narrowed by `exportProofPaths` BEFORE the
// per-path freshness `git log -1` (the un-narrowed filter otherwise ran once per `.deflake` log for
// EVERY OSS-routed candidate, blocking the landing verifier's settle path for minutes). A log counts
// only when the last commit that touched it in `rev`'s
// history is a DESCENDANT of the row's quarantine (`add`) commit and is not that commit itself: a log
// committed before the quarantine proves an older tree, not the fix. ONE implementation, shared by the
// queue sweep and the two hand-release paths so they cannot drift.
function freshProofLogs({ run, cwd, ledgerPath, toolsPath, proofPaths, add, rev }) {
  if (!add) return [];
  return exportProofPaths(proofPaths, ledgerPath, toolsPath).filter((candidate) => {
    const last = run(cwd, ['log', '-1', '--format=%H', rev, '--', candidate]).stdout.trim();
    return Boolean(last) && last !== add && isAncestor(run, cwd, add, last);
  });
}

// The export phase's own selection, as a predicate over a TREE-relative tools path, plus the
// tree-must-carry-it condition a selection over changed paths cannot express. `exists` is injectable
// (defaults to the tree under `repoRoot`); returns null when the export transform is not in this tree,
// where the rule simply cannot fire.
function makeOssRouted({ repoRoot, exists, routing, manifests } = {}) {
  let lib; let route;
  try {
    // export: optional (the export tooling stays in the source tree; an exported tree has no export layout to prove)
    lib = require('./export/lib/export-layout-tests.js');
    // export: optional (the routing compiler ships with the export tooling in the source tree)
    route = routing || require('./export/lib/routing.js').loadRouting();
  } catch (error) {
    return null; /* expected: a tree without the export transform has no export layout to prove */
  }
  const carried = typeof exists === 'function' ? exists : (rel) => fs.existsSync(path.join(repoRoot, rel));
  return (toolsPath) => {
    if (!toolsPath) return false;
    const { entries } = lib.selectChangedFiles([toolsPath], route, { repoRoot, manifests });
    return entries.includes(toolsPath) && carried(toolsPath);
  };
}

// The removed rows of one tools ledger that carry no export-layout proof: `{ledger, entry, tools,
// reason}`. A proof is accepted from the commit's (or range's) OWN changed paths (`paths` read at
// `revSpec`, today's behaviour, unchanged) OR from a proof log ALREADY IN THE TREE the
// check is measured on, read at the SAME `revSpec` but listed from `treeRev` (the staged index for the
// commit path, the range tip for the landing path) and accepted only when it passes the SWEEP's own
// freshness rule (`freshProofLogs`). `freshRev` is the history the row's add commit is looked up in
// (`HEAD` for the staged path -- a tree log has no history of its own; defaults to `treeRev`). A null
// `treeRev` disables the tree arm; a null `ossRouted` (no export transform in this tree) silences the
// rule entirely.
function exportProofFindings({ run, cwd, ledgerPath, removed, paths, revSpec, treeRev = null, freshRev = null, ossRouted, now = new Date() }) {
  const findings = [];
  if (!ossRouted) return findings;
  for (const entry of removed || []) {
    if (isExpiredEntry(entry, now)) continue; // expiry, not a release -- no check
    const tools = rowToolsPath(ledgerPath, entry);
    if (!ossRouted(tools)) continue;
    let proof = exportProofFor({ run, cwd, ledgerPath, toolsPath: tools, paths, revSpec });
    // Only when the commit/range carried NO proof log of its own at all: a proof it DID carry and that
    // failed (short/fail_run/bad_header/source_mismatch) keeps its own refusal, never overwritten here.
    if (proof.reason === 'missing' && treeRev) {
      const rev = freshRev || treeRev;
      const add = findAddCommit(run, cwd, ledgerPath, entry, rev);
      const fresh = freshProofLogs({
        run, cwd, ledgerPath, toolsPath: tools, proofPaths: proofPathsInTree(run, cwd, ledgerPath, treeRev), add, rev,
      });
      proof = exportProofFor({ run, cwd, ledgerPath, toolsPath: tools, paths: fresh, revSpec });
    }
    if (!proof.ok) findings.push({ ledger: ledgerPath, entry, tools, reason: proof.reason });
  }
  return findings;
}

function exportProofText(rows) {
  const body = rows.map((row) => `  ${row.ledger}: ${row.entry.file} :: ${row.entry.test}`
    + `\n    export-layout proof ${row.reason === 'missing' ? 'missing' : `failed (${row.reason})`}`
    + `\n    produce it with: ${EXPORT_PRODUCER} --file ${row.tools} --runs ${EXPORT_PROOF_RUNS}`);
  return `QUARANTINE RELEASE REFUSED -- an OSS-routed test file needs export-layout proof.\n`
    + `  ${EXPORT_ORDER_TEXT}\n`
    + `${body.join('\n')}\n`
    + '  The tools-layout deflake log proves the TOOLS layout only. The export renames directories\n'
    + '  (`tools/` -> `tools/`) and re-spells paths, so the same test can pass here and fail in the\n'
    + '  exported memda-oss layout. Commit the export-layout proof log beside the ledger:\n'
    + '    tests/.deflake/<file-stem>-export-<YYYYMMDD>.log\n'
    + '  Wait for it, or to release now, add the trailer line\n'
    + "    Quarantine-Release-Override: <reason>";
}

// ── The whole-file pass receipt ─────────────────────────────────────────────────────────────
// A released row must carry proof that its whole FILE passed at the tip this release is checked
// against -- a CASE that passes alone is not proof, and the post-merge verifier re-quarantined two rows
// released on case-only evidence. The receipt, its schema, its writer and its reader live in
// `tools/whole-file-pass-receipt.js`; here we only read it and turn a bad one into one more refusal.
//
// Per removed row of a TOOLS ledger: a `tools` receipt is required, and an OSS-routed row needs an
// `export` receipt too (the same files the export-layout proof covers). The receipt is read from the
// release commit MESSAGE (`Whole-File-Pass-Receipt:` trailers, `receiptsFromMessage`) -- the commit-msg
// phase reads the message it is committing, the range phase reads each release commit's own message --
// so it rides the release itself without a tracked file. The queue SWEEP (`filterReleaseCandidates`)
// has no message to read, so it takes the receipt from the local producer store instead.
const RECEIPT_ORDER_TEXT = 'A released row needs a whole-file pass receipt at the '
  + 'current main tip, carried as a `Whole-File-Pass-Receipt: <compact JSON>` trailer in the release '
  + 'commit message. A case that passes alone is not proof; `bash tools/deflake.sh <file> 3` proves the '
  + 'whole file in the tools layout and prints the trailer, and an OSS-routed file also needs '
  + '`node tools/export-layout-deflake.js --file <file>` for the export layout.';

// The tip a commit-msg-phase release is checked against: local `main`, else `origin/main`, else null.
// Deliberately NOT `HEAD` -- the release is a commit being made ON TOP of main, and the proof must name
// the tree the row will actually be released onto.
function resolveMainTip(run, cwd) {
  for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) {
    const res = run(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    const sha = res.stdout.trim();
    if (res.status === 0 && /^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return null;
}

// The removed rows of one tools ledger whose whole-file receipt is missing / stale / case-only / not
// green: `{ledger, entry, tools, layout, reason, sha}`. `receipts` is the release commit MESSAGE's
// (`whole-file-pass-receipt.js#receiptsFromMessage`) map of `${file}\t${layout}` -> JSON text, or null
// when the caller cannot see a message (a phase that cannot read it skips the receipt half entirely).
// `mainTip`/`rev` are passed to the reader for the two freshness arms.
//
// A row whose FILE the release commit's tree does not carry (a deleted test) is SKIPPED: there is no
// whole-file pass to require (see the inline note below).
function wholeFileReceiptFindings({ run, cwd, ledgerPath, removed, receipts = null, ossRouted, mainTip, rev = null, now = new Date() }) {
  const findings = [];
  if (!receipts) return findings;
  for (const entry of removed || []) {
    if (isExpiredEntry(entry, now)) continue; // expiry, not a release -- no check
    // A `phase:<name>` row quarantines a LINT PHASE, not a test file, so no
    // whole-file pass of it exists to require -- its proof is the phase passing at the tip (the
    // existing V-fix + phase checks). Requiring a receipt here refused every phase release forever.
    if (isPhaseFile(entry.file)) continue;
    const tools = rowToolsPath(ledgerPath, entry);
    // A row whose FILE the release commit's tree does not carry -- the change DELETED
    // the test -- has no whole-file pass to require: there is nothing to prove and nothing to stay red,
    // so a missing receipt can never be produced and the hold would never clear (a row released together
    // with its own deleted test stayed red on the receipt rule forever).
    // The presence reader is `blobAt` (whole-file-pass-receipt), which returns null exactly when the tree
    // at the revision does not hold the path; `rev` is the release commit (range) or the tip the release
    // is built on (sweep), and an empty `rev` reads the staged index (`:`) of the commit-msg phase. A row
    // whose file the tree STILL holds keeps the whole-file receipt requirement exactly as before.
    if (!receiptLib.blobAt(run, cwd, rev || '', tools)) continue;
    const layouts = ['tools'];
    if (ossRouted && ossRouted(tools)) layouts.push('export');
    for (const layout of layouts) {
      const text = receipts.get(`${normalizeRel(tools)}\t${layout}`) || null;
      const verdict = receiptLib.receiptVerdict({ run, cwd, receiptText: text, file: tools, layout, mainTip, rev });
      if (!verdict.ok) findings.push({ ledger: ledgerPath, entry, tools, layout, reason: verdict.reason, sha: verdict.sha });
    }
  }
  return findings;
}

// The receipt half of a refusal, in its own module's words (the same shape as `exportProofText`).
function receiptText(rows, mainTip) {
  return `${RECEIPT_ORDER_TEXT}\n${receiptLib.receiptRefusalText(rows, { mainTip })}`;
}

/**
 * The STAGED (commit) half: the entries this commit removes from a staged quarantine ledger, refused
 * when their add commit is not yet an ancestor of V, when the release names a fix that is no longer on
 * main, or when an OSS-routed row is released with no export-layout proof in the same
 * commit. `message` is the commit message (commit-msg phase) or null (a phase that cannot see it); `git`
 * is injectable for tests, and so are `exists`/`routing` for the export-layout half.
 *
 * @returns {{ok: boolean, reason: string, skipped?: boolean, notice?: boolean, override?: string,
 *            fixReverts?: object[], exportProofs?: object[]}}
 */
function checkQuarantineRelease({ cwd = process.cwd(), files = [], message = null, now = new Date(), git = defaultRunner, exists, routing } = {}) {
  const run = makeRunner(git);
  const ledgers = files.filter(isQuarantineLedgerPath);
  if (!ledgers.length) {
    return { ok: true, skipped: true, reason: 'no quarantine ledger staged -- the release fence does not apply' };
  }
  const validated = resolveValidated(run, cwd);
  if (!validated) {
    return {
      ok: true,
      notice: true,
      reason: `[quarantine-release-guard] ${VALIDATED_REF} does not resolve in this checkout `
        + '-- quarantine releases are not checked here',
    };
  }
  const ossRouted = makeOssRouted({ repoRoot: cwd, exists, routing });
  // The tip a release made now is checked against: local `main` (or `origin/main`). Null only in a
  // checkout that carries neither -- then the receipt reader's freshness arm cannot pass, and the
  // refusal text says so.
  const mainTip = resolveMainTip(run, cwd);
  const violations = [];
  const exportRows = [];
  const receiptRows = [];
  // During a MERGE, HEAD is the branch merged ONTO (the first parent) and MERGE_HEAD the
  // merge target; a row the target already removed is inherited, not authored here (see
  // `authoredRemovals`). Empty for a plain commit, so its behaviour is unchanged.
  const mergeOtherRefs = lines(run(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).stdout);
  for (const ledger of ledgers) {
    const previous = run(cwd, ['show', `HEAD:${ledger}`]);
    const next = run(cwd, ['show', `:${ledger}`]);
    const previousText = previous.status === 0 ? previous.stdout : null;
    const nextText = next.status === 0 ? next.stdout : null;
    const removed = authoredRemovals(removedEntries(previousText, nextText), {
      run, cwd, ledgerPath: ledger, otherRefs: mergeOtherRefs,
    });
    violations.push(...unvalidatedRemovals({
      run, cwd, ledgerPath: ledger, previousText, nextText, validated, now, removed,
    }));
    // The SAME commit must carry the export-layout proof for an OSS-routed row it
    // releases -- the staged file list is that commit's own content. A proof already
    // committed onto this branch is accepted too, read from the INDEX (`:`) and fresh against `HEAD`
    // (the history the release is made on).
    if (isToolsLedgerPath(ledger)) {
      exportRows.push(...exportProofFindings({
        run, cwd, ledgerPath: ledger, removed, paths: files, revSpec: ':',
        treeRev: ossRouted ? ':' : null, freshRev: 'HEAD', ossRouted, now,
      }));
      // And the whole-file pass receipt, read from the commit MESSAGE (the
      // receipt rides the release commit as a `Whole-File-Pass-Receipt:` trailer, never a tracked file).
      // A phase that cannot see the message (`message === null`) SKIPS this half -- the commit-msg phase
      // (which reads the message) owns the refusal, exactly as the `Quarantine-Release-Override` trailer
      // does. The commit path uses the RANGE freshness arm (`rev: 'HEAD'`, `mainTip` the local main tip).
      if (message != null) {
        receiptRows.push(...wholeFileReceiptFindings({
          run, cwd, ledgerPath: ledger, removed, receipts: receiptLib.receiptsFromMessage(message), ossRouted, mainTip, rev: 'HEAD', now,
        }));
      }
    }
  }
  // A release may not outlive its fix: run the fix-revert rule whenever a release
  // is staged, whether or not the unvalidated-release half already refuses -- both name the same rows.
  const fixRows = releasedFixFindings({ run, cwd, message });
  if (!violations.length && !fixRows.length && !exportRows.length && !receiptRows.length) {
    return { ok: true, reason: `quarantine release fence: no unvalidated release (V=${validated})` };
  }
  const override = parseReleaseOverride(message);
  if (override) {
    return { ok: true, override, reason: `quarantine release overridden (Quarantine-Release-Override: ${override})` };
  }
  if (fixRows.length) {
    return { ok: false, fixReverts: fixRows, reason: releasedFixText(fixRows, releaseRev(run, cwd)) };
  }
  if (violations.length) {
    return { ok: false, reason: refusalText(violations, validated) };
  }
  if (exportRows.length) {
    return { ok: false, exportProofs: exportRows, reason: exportProofText(exportRows) };
  }
  return { ok: false, receipts: receiptRows, reason: receiptText(receiptRows, mainTip) };
}

/**
 * The RANGE half (the landing queue): every quarantine-ledger path this range moved, and the entries it
 * removed, refused on the same rule -- `from` is the fence (V) the range must have been proven past.
 * `to` is the range tip. A commit made with `--no-verify` still cannot slip a release here.
 *
 * An OSS-routed row needs its export-layout proof somewhere in the RANGE, read at
 * `to` -- a range is what the queue lands, so the proof may ride any commit in it.
 *
 * @returns {{ok: boolean, reason: string, skipped?: boolean, notice?: boolean, releases: object[],
 *            validated?: string, fixReverts?: object[], exportProofs?: object[]}}
 *          `validated` is V, for the caller that must NAME it (a hold's text: what the submitter is
 *          waiting for).
 */
function checkQuarantineReleaseRange({ cwd = process.cwd(), from, to, target = null, now = new Date(), git = defaultRunner, exists, routing } = {}) {
  const run = makeRunner(git);
  if (!from || !to) return { ok: true, skipped: true, reason: 'quarantine release fence: no range to check' };
  // PER COMMIT, never a net `from..to` diff: a quarantine and its release can both sit inside the range,
  // where the net ledger diff is empty and the release would be invisible.
  const commits = lines(run(cwd, ['rev-list', '--reverse', `${from}..${to}`]).stdout);
  if (!commits.length) return { ok: true, skipped: true, releases: [], reason: 'quarantine release fence: the range is empty' };
  const validated = resolveValidated(run, cwd);
  if (!validated) {
    return { ok: true, notice: true, reason: `[quarantine-release-guard] ${VALIDATED_REF} does not resolve; the release fence is not checked` };
  }
  const ossRouted = makeOssRouted({ repoRoot: cwd, exists, routing });
  // Resolved once: which parent a MERGE's own contribution is measured against (see `attributionBase`).
  const targetRef = resolveTargetRef(run, cwd, target);
  // The proof may ride any commit in the range; it is read at the range tip, where the queue lands.
  const rangePaths = changedPathsBetween(run, cwd, from, to) || [];
  const violations = [];
  const fixRows = [];
  const exportRows = [];
  const receiptRows = [];
  // The keys each ledger carries at the range tip, read once per ledger. A row a
  // commit removes that is present again here was RESTORED inside the range, so that commit released
  // nothing (`survivingRemovals`). Read at `to`, where the queue lands.
  const presentKeysAtTo = new Map();
  for (const sha of commits) {
    // `git diff <sha>^ <sha>`, deliberately NOT `diff-tree -r <sha>`: the train commit merge-first
    // builds is a MERGE (`train.buildBatchTrain` -> `commit-tree <tree> -p <head> -p <member.tip>`),
    // and `diff-tree` prints NOTHING for a merge commit without `-m`/`--cc` -- a release that entered
    // through a submitted branch and was resolved into the merge would be invisible exactly where the
    // queue needs to see it. The two-tree diff is the same answer for an ordinary commit and the right
    // one for a merge (its first parent is the tip it was merged onto).
    const diffBase = attributionBase(run, cwd, sha, targetRef);
    const touched = lines(run(cwd, ['diff', '--name-only', diffBase, sha]).stdout)
      .filter(isQuarantineLedgerPath);
    // A release names its fix in its OWN message: run the fix-revert rule once for
    // every release commit in the range, whether or not a ledger path moved in this very commit (a land
    // MERGE carries the release commit's message but its own diff is empty of ledger paths).
    const message = run(cwd, ['log', '-1', '--format=%B', sha]).stdout;
    if (touched.length || isReleaseSubject(commitSubjectOf(run, cwd, sha))) {
      for (const row of releasedFixFindings({ run, cwd, message, rev: to })) {
        if (!fixRows.some((seen) => seen.sha === row.sha)) fixRows.push(row);
      }
    }
    for (const ledger of touched) {
      const previous = run(cwd, ['show', `${diffBase}:${ledger}`]);
      const next = run(cwd, ['show', `${sha}:${ledger}`]);
      const previousText = previous.status === 0 ? previous.stdout : null;
      const nextText = next.status === 0 ? next.stdout : null;
      // A MERGE commit inherits the state of its other parents; a row already absent from a
      // parent other than the first is not this commit's release (`authoredRemovals`). Empty when `sha`
      // is an ordinary commit (one parent), so its behaviour is unchanged.
      const removed = authoredRemovals(removedEntries(previousText, nextText), {
        run, cwd, ledgerPath: ledger, otherRefs: commitParents(run, cwd, sha).slice(1),
      });
      // Drop the rows THIS commit removed that are quarantined again at the range
      // tip -- a drop-then-restore inside the range released nothing, so none of the three halves below
      // may read it. Identity is the guard's own `entryKey` (file + test), read once per ledger.
      if (!presentKeysAtTo.has(ledger)) {
        const tip = run(cwd, ['show', `${to}:${ledger}`]);
        presentKeysAtTo.set(ledger, new Set((tip.status === 0 && ledgerEntries(tip.stdout) || []).map(entryKey)));
      }
      const releases = survivingRemovals(removed, presentKeysAtTo.get(ledger), entryKey);
      violations.push(...unvalidatedRemovals({
        run, cwd, ledgerPath: ledger, previousText, nextText, validated, now, removed: releases,
        // The add commit is looked up in the history THIS commit was made on (`diffBase`), never in
        // whatever the workdir's HEAD happens to be: the range is measured in a checkout that is usually
        // on the target, and the member's own branch is not in that history at all.
        rev: diffBase,
      }));
      // An OSS-routed row needs its export-layout proof in the range too -- either
      // in the range's own changed paths, or already committed at the range tip (`to`),
      // where it must pass the sweep's freshness rule against the row's quarantine commit.
      if (isToolsLedgerPath(ledger)) {
        exportRows.push(...exportProofFindings({
          run, cwd, ledgerPath: ledger, removed: releases,
          paths: rangePaths, revSpec: `${to}:`, treeRev: ossRouted ? to : null, ossRouted, now,
        }));
        // And the whole-file pass receipt, read AT the release commit (`sha`)'s own
        // MESSAGE: the receipt rides the release commit as a trailer, so the range reads it
        // from the commit that released the row. Freshness is the range arm -- "an ancestor of sha, and
        // the file untouched since" -- so a proof written after the release does not count.
        receiptRows.push(...wholeFileReceiptFindings({
          run, cwd, ledgerPath: ledger, removed: releases,
          receipts: receiptLib.receiptsFromMessage(message), ossRouted, mainTip: to, rev: sha, now,
        }));
      }
    }
  }
  if (!violations.length && !fixRows.length && !exportRows.length && !receiptRows.length) {
    return { ok: true, releases: [], validated, reason: 'quarantine release fence: no unvalidated release in the range' };
  }
  // The override works here too: the trailer is read from the range's OWN commit messages, so a
  // hand-made `--no-verify` release is admitted exactly as the hook would admit it.
  const override = parseReleaseOverride(run(cwd, ['log', '--format=%B', `${from}..${to}`]).stdout);
  if (override) {
    return { ok: true, override, releases: violations, reason: `quarantine release overridden (Quarantine-Release-Override: ${override})` };
  }
  if (fixRows.length) {
    return { ok: false, releases: violations, fixReverts: fixRows, validated, reason: releasedFixText(fixRows, to) };
  }
  if (violations.length) {
    return { ok: false, releases: violations, validated, reason: refusalText(violations, validated) };
  }
  if (exportRows.length) {
    return { ok: false, releases: violations, exportProofs: exportRows, validated, reason: exportProofText(exportRows) };
  }
  return { ok: false, releases: violations, receipts: receiptRows, validated, reason: receiptText(receiptRows, to) };
}

/**
 * The SWEEP half (the queue's own auto-release, `lib/landing/auto-quarantine.js#releaseExecute`): split
 * streak-proven `candidates` into the ones the fence has proved and the ones it has not. A candidate the
 * fence has NOT proved -- and that has not expired -- is HELD with its reason, so the queue never BUILDS
 * a release commit it would then have to reject (the same rule, applied one step earlier, on the same
 * reader).
 *
 * "Proved" is `carriesFixInV` -- V must have moved PAST the commit that landed the row, with at
 * least one non-ledger change since (see that predicate for the rule and the incident it closes). The
 * older, weaker test (`isAncestor(add, V)`, which is true for V == add) admitted a release on a probe
 * pass alone; a candidate held under the new rule reports `no_fix_in_v`.
 *
 * `validated: null` means V does not resolve: a checkout without the queue has no fence to wait for, so
 * nothing is held (the same notice-not-refusal rule the other two halves use).
 *
 * The sweep has no commit of its own to carry a log, so an OSS-routed tools-ledger
 * candidate is excluded (`reason: 'export_proof_missing'`) unless a CHECKED-IN export-layout log for it
 * is present at `tip` (default HEAD -- the ref the sweep releases onto). The row then simply stays
 * quarantined until a session commits the proof, exactly as a row waiting on V does.
 *
 * After V and the export proof, a TOOLS-ledger candidate also needs
 * a whole-file pass receipt AT `tip` -- read from the local producer STORE (`receiptStore`, the copy the
 * detached producer wrote into `receipts/<flat>.<layout>.json`) with the RANGE freshness arm (the
 * receipt's sha must be an ancestor of `tip` and the file untouched since). A candidate without one is
 * held as `receipt_missing`, so the queue never builds a release commit the range gate would then refuse;
 * the release commit then carries the receipt in its MESSAGE as a `Whole-File-Pass-Receipt:` trailer, so
 * the gate's range read passes. An OSS-routed row needs the `export` receipt too (see
 * `wholeFileReceiptFindings`).
 *
 * @returns {{validated: string|null, kept: object[], held: {entry: object, add: string|null, reason: string, proof?: string}[]}}
 */
// The store copy of each needed (file, layout) receipt, verified by the SAME reader
// the release commit's message is read with (`receiptVerdict`, range arm) — so a stored receipt is exactly
// one this fence will accept, and `null` (hold the row) is the answer unless EVERY layout verifies.
function receiptsFromStore({ receiptStore, cwd, tip, findings, run }) {
  const folded = [];
  for (const finding of findings) {
    const rel = receiptLib.receiptPath(finding.tools, finding.layout);
    let text = null;
    try {
      text = fs.readFileSync(path.join(receiptStore, rel), 'utf8');
    } catch (error) {
      /* expected: no store copy for this (file, layout) — the row stays held */
      return null;
    }
    const verdict = receiptLib.receiptVerdict({
      run, cwd, receiptText: text, file: finding.tools, layout: finding.layout, mainTip: tip, rev: tip,
    });
    if (!verdict.ok) return null;
    folded.push({ path: rel, text: text.trim() });
  }
  return folded.length ? folded : null;
}

function filterReleaseCandidates({ cwd = process.cwd(), ledger, candidates = [], now = new Date(), git = defaultRunner, tip = 'HEAD', exists, routing, receiptStore = null } = {}) {
  const run = makeRunner(git);
  const rows = candidates.filter((entry) => entry && entry.file && entry.test);
  const validated = resolveValidated(run, cwd);
  if (!validated) return { validated: null, kept: rows, held: [] };
  // The tools ledgers are the ones this rule governs; the per-destination ledger releases on its own
  // export streak. The export-layout proof paths are read from the TIP TREE, never the workdir.
  const toolsLedger = isToolsLedgerPath(ledger);
  const ossRouted = toolsLedger ? makeOssRouted({ repoRoot: cwd, exists, routing }) : null;
  const proofPaths = toolsLedger ? proofPathsInTree(run, cwd, ledger, tip) : [];
  const kept = [];
  const held = [];
  for (const entry of rows) {
    // Expiry is not a release (`isExpiredEntry`) -- and the commits are looked up only for a real one.
    if (isExpiredEntry(entry, now)) { kept.push(entry); continue; }
    const proof = carriesFixInV(run, cwd, ledger, entry, validated);
    if (!proof.ok) {
      // `add` stays on the row: it is the sha `refusalText` and the queue's own log name, and every
      // reader of a held row (including the earlier ones) already spells it that way.
      held.push({ entry, add: proof.add, reason: proof.reason });
      continue;
    }
    if (ossRouted) {
      const tools = rowToolsPath(ledger, entry);
      if (ossRouted(tools)) {
        // Narrow to THIS candidate's own proof logs BEFORE the freshness `git log -1` per path: the
        // freshness filter and `exportProofPaths` are both pure filters, so their intersection -- and
        // hence the result set -- is unchanged, but the ~0.17 s-per-path `git log -1` now runs over the
        // 1-2 logs that belong to the candidate instead of every `.deflake` log at the tip. That kept
        // the landing verifier's settle path from blocking for minutes. ONE helper with the two
        // hand-release paths.
        const fresh = freshProofLogs({
          run, cwd, ledgerPath: ledger, toolsPath: tools, proofPaths, add: proof.add, rev: tip,
        });
        const exportProof = exportProofFor({ run, cwd, ledgerPath: ledger, toolsPath: tools, paths: fresh, revSpec: `${tip}:` });
        if (!exportProof.ok) {
          held.push({ entry, add: proof.add, reason: 'export_proof_missing', proof: exportProof.reason });
          continue;
        }
      }
    }
    // A `phase:<name>` row quarantines a LINT PHASE, not a test file, so it never
    // has a whole-file receipt to hold and must never reach the store lookup (there is no receipt for a
    // phase to find, and `missingReceipts` in the sweep would spawn a producer run for `phase:ctm-lint`).
    // It is kept here on its V proof alone, exactly as `wholeFileReceiptFindings` skips it above.
    if (toolsLedger && !isPhaseFile(entry.file)) {
      // The sweep has no release commit of its own to carry the receipt, and the
      // receipt is no longer a tracked tree file, so the detached producer's STORE is the ONLY source.
      // Verify every needed layout with the SAME reader the release commit's own message will be read
      // with; a missing/stale store copy holds the row as `receipt_missing`.
      const tools = rowToolsPath(ledger, entry);
      const layouts = ['tools'];
      if (ossRouted && ossRouted(tools)) layouts.push('export');
      const folded = receiptStore
        ? receiptsFromStore({ receiptStore, cwd, tip, findings: layouts.map((layout) => ({ tools, layout })), run })
        : null;
      if (folded) {
        entry.receipts = folded;
        kept.push(entry);
        continue;
      }
      held.push({ entry, add: proof.add, reason: 'receipt_missing', proof: 'missing', layout: layouts[0] });
      continue;
    }
    kept.push(entry);
  }
  return { validated, kept, held };
}

module.exports = {
  VALIDATED_REF,
  makeOssRouted,
  LEDGER_BASENAME,
  OVERRIDE_TRAILER,
  ORDER_TEXT,
  filterReleaseCandidates,
  isQuarantineLedgerPath,
  parseReleaseOverride,
  entryKey,
  ledgerEntries,
  removedEntries,
  // the merge-inheritance rule: `authoredRemovals` drops the rows a merge inherited from a
  // parent other than the first, exported so the rule's own test can drive it directly.
  authoredRemovals,
  commitParents,
  isExpiredEntry,
  findAddCommit,
  // The landing commit + the "a fix is in V" predicate, exported so the sweep's own test can
  // drive the rule directly (and so a reader can see the rule without re-deriving it from git).
  findLandingCommit,
  carriesFixInV,
  isAncestor,
  resolveValidated,
  refusalText,
  unvalidatedRemovals,
  checkQuarantineRelease,
  checkQuarantineReleaseRange,
  // the release-→fix link and the fix-reverted rule, shared with the revert path
  // (`lib/landing/auto-revert.js`) so a reverted fix and its release are read by ONE implementation.
  FIX_TRAILER,
  parseReleaseFixShas,
  parseRedFixerIds,
  isReleaseSubject,
  fixCommitsForIds,
  revertedBy,
  releasedFixFindings,
  // The export-layout proof an OSS-routed release must carry -- the rule's
  // own pieces, exported so its test can drive them directly (and so a reader sees the rule without
  // re-deriving it from git).
  EXPORT_PROOF_RUNS,
  EXPORT_PRODUCER,
  isToolsLedgerPath,
  exportProofDir,
  rowToolsPath,
  exportProofVerdict,
  exportProofText,
  exportProofFindings,
  // the tree arm's two pieces: the listing and the freshness filter the sweep and the two
  // hand-release paths share, exported so their own test can drive them directly.
  proofPathsInTree,
  freshProofLogs,
  // The whole-file pass receipt rule -- its reader/writer live in
  // `tools/whole-file-pass-receipt.js`; these are the fence-side pieces, exported so the rule's test can
  // drive them directly (and so a reader sees the rule without re-deriving it from git).
  RECEIPT_ORDER_TEXT,
  resolveMainTip,
  wholeFileReceiptFindings,
  receiptsFromStore,
  receiptText,
  receiptLib,
};
