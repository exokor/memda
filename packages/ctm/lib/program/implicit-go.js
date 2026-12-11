'use strict';

// The IMPLICIT-GO rule.
//
// THE PROBLEM. A plain go typed right after the EM restated the sha can be answered `target_not_named`
// by the owner-words matcher, because the words name
// neither the sha nor the remote+ref. closes that gap NARROWLY: a plain go binds ONE pending
// `git_push` grant only when the target is unambiguous AND the EM restated it in the message right
// before the go. The conditions
//
// (a) the carrier row already passed `matchOwnerWordsRow` — the owner's OWN typed row (human, no
//       programmatic producer). The caller runs the existing matcher first, so a peer relay
//       (`not_human`) or a CTM-ledger echo (`programmatic_match`) never reaches this function;
//   (b) the quote carries a GO_WORDS entry or the push verb, on word boundaries;
//   (c) EXACTLY ONE READY push target exists (the latest report per lane that predates the owner's row);
//   (d) the EM's newest `assistant_final`/`assistant_progress` row strictly before the owner row (and
//       after the previous owner row) satisfies `quoteNamesTarget('git_push', target, text)`;
//   (e) `targetMatches('git_push', ready.push, grant.target)`;
//   (f) this EM has EXACTLY ONE pending `git_push` grant — the one being attested;
//   (g) the target is not a force push (`isForceRef` / `force`).
//
// Failure reasons: `target_not_named` for every miss EXCEPT the two ambiguity cases — c with >1 READY
// targets answers `ambiguous_ready_targets`, f with >1 pending pushes answers `ambiguous_pending_grants`.
// Both get plain text in lib/program/owner-words-reasons.js and never re-attest (`pendingReasonFor` null).
// An implicit go activates ONE grant ONCE; it never creates or renews a
// standing grant and never binds any action other than `git_push`.
//
// WHY A SEPARATE MODULE. lib/program/grants.js is at its 1500-line ceiling
// (lint/file-size.config.json#maxFileLines), so the decision lives here, PURE, with every input
// injected — exactly like its sibling lib/program/standing-binding.js. This leaf requires only
// ../env-flags ./ref-canonical and ./owner-words-match (all leaves), so it can never close a require
// cycle back to grants.js. The go-word / target-naming / target-equality primitives MOVED here from
// grants.js (to make room for the one call) and are re-exported there, so every existing caller is
// unchanged.

const { boolFlag } = require('../env-flags');
const { canonicalRef, canonicalRemoteUrl } = require('./ref-canonical');
const { normalizeQuoteText, quoteNamesMachine } = require('./owner-words-match');

/** The kill switch. Default ON in source; `CTM_GRANT_IMPLICIT_GO=0` restores every pre-change answer. */
const IMPLICIT_GO_FLAG = 'CTM_GRANT_IMPLICIT_GO';

function implicitGoEnabled() {
  return boolFlag(IMPLICIT_GO_FLAG, true);
}

/**
 * (d): the EM rows that are "the message right before the go". A final answer and a progress line are
 * both the EM speaking to the owner; every other conversation kind (a user prompt, a tool row, a system
 * notice) is not the EM restating the target.
 */
const IMPLICIT_GO_ASSISTANT_KINDS = Object.freeze(['assistant_final', 'assistant_progress']);

/** The one text coercion the moved primitives use: null/undefined → '', then trim. */
function str(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

// --- moved verbatim from grants.js ----------------

// The action verb a bound or standing go must actually contain — "yes" alone is not a go.
const ACTION_VERBS = Object.freeze({
  git_push: Object.freeze(['push']),
  npm_publish: Object.freeze(['publish']),
  restart_primary: Object.freeze(['restart']),
});

// The words must carry one of these — a single word on its own boundaries ("any" must not fire on
// "many"), a phrase as written — or the action's own verb (ACTION_VERBS above).
const GO_WORDS = Object.freeze(['go', 'yes', 'approve', 'approved', 'proceed', 'do it', 'ok', 'okay', 'lgtm', 'ship it']);

/** (b): does the quote contain the ACTION's verb? "yes" alone is not a go, and neither is "ok". */
function actionVerbPresent(action, quoteNorm) {
  const verbs = ACTION_VERBS[str(action)];
  if (!verbs) return false;
  const hay = normalizeQuoteText(quoteNorm).toLowerCase();
  return verbs.some((verb) => new RegExp(`(?:^|[^a-z0-9])${verb}(?:[^a-z0-9]|$)`).test(hay));
}

/** One GO_WORDS entry — a phrase as written, a single word on its own boundaries. */
function goWordPresent(quoteNorm) {
  const hay = normalizeQuoteText(quoteNorm).toLowerCase();
  if (!hay) return false;
  return GO_WORDS.some((word) => (word.includes(' ')
    ? hay.includes(word)
    : new RegExp(`(?:^|[^a-z0-9])${word}(?:[^a-z0-9]|$)`).test(hay)));
}

/** A go word, or the action's own verb ("approve 1", "publish it"). */
function goWordOrVerbPresent(action, quoteNorm) {
  return actionVerbPresent(action, quoteNorm) || goWordPresent(quoteNorm);
}

/** A ref that can be force-pushed is never grantable: `+refs/...` IS the force syntax. */
function isForceRef(ref) {
  return str(ref).startsWith('+');
}

/** A sha may be quoted as a full 40-char value or as a ≥ 7-char prefix (git's own
 * abbreviation floor), so the token scan below starts at 7 characters and stops at 40. */
const HEX_TOKEN_RE = /[0-9a-f]{7,40}/g;

/**
 * The quote must NAME the target, so a quote lifted from a sentence about something else
 * cannot become a go. Returns false for an unknown action — the caller then leaves the grant pending.
 */
function quoteNamesTarget(action, target, quoteNorm) {
  const hay = quoteNorm.toLowerCase();
  if (!hay) return false;
  const t = target && typeof target === 'object' ? target : {};
  if (action === 'git_push') {
    const sha = str(t.sha).toLowerCase();
    if (!sha) return false;
    // Every hex run of ≥ 7 chars in the quote, matched against the granted sha: a full sha, or the
    // git-style abbreviation the owner actually types.
    return (hay.match(HEX_TOKEN_RE) || []).some((token) => sha.startsWith(token) || token.startsWith(sha));
  }
  if (action === 'npm_publish') {
    const pkg = str(t.package);
    const version = str(t.version);
    if (!pkg || !version) return false;
    return hay.includes(`${pkg}@${version}`.toLowerCase());
  }
  if (action === 'restart_primary') {
    return quoteNamesMachine(t.machine, hay);
  }
  if (action === 'other') {
    const description = normalizeQuoteText(t.description).toLowerCase();
    return Boolean(description) && hay.includes(description);
  }
  return false;
}

/**
 * The exact phrase the owner
 * must say for the `other` action — `normalizeQuoteText(target.description).toLowerCase`, the SAME
 * normalization `quoteNamesTarget` matches with (line 128), so `say` and the rule can never drift.
 * a prose description can never be named, and the refusal never told the caller what would work. Returns
 * `null` for every other action (their refusals keep their existing bare shape). PURE.
 * @param {string} action one of ACTIONS
 * @param {object} target the normalized target the grant carries
 * @returns {string|null}
 */
function unnamedTargetSay(action, target) {
  if (action !== 'other') return null;
  const t = target && typeof target === 'object' ? target : {};
  return normalizeQuoteText(t.description).toLowerCase();
}

/**
 * Does the asked target match the granted one, for this action? EXACT equality on every field the
 * action names — a different sha, ref or remote URL is a different action (; the mitigation
 * for the owner-words false positive). Pure; the caller owns whatever it does with the answer.
 */
function targetMatches(action, granted, asked) {
  const a = granted && typeof granted === 'object' ? granted : {};
  const b = asked && typeof asked === 'object' ? asked : null;
  if (!b) return false;
  if (action === 'git_push') {
    const grantedRemote = canonicalRemoteUrl(a.remote_url);
    // BOTH ref operands canonicalized — a legacy row's bare `"master"` against the
    // guard's `refs/heads/master` is exactly the mismatch this repairs. This one site repairs already-stored rows.
    const refOk = Boolean(grantedRemote)
      && str(b.ref) !== '' && canonicalRef(b.ref) === canonicalRef(a.ref)
      && canonicalRemoteUrl(b.remote_url) === grantedRemote;
    // A STANDING target fixes the remote + ref and nothing else — the sha is checked
    // separately, against the lane's READY reports (push-guard), never against the grant row.
    if (a.standing === true) return refOk;
    return refOk && str(b.sha).toLowerCase() === str(a.sha).toLowerCase();
  }
  if (action === 'npm_publish') {
    return str(b.package) !== '' && str(b.package) === str(a.package) && str(b.version) === str(a.version);
  }
  if (action === 'restart_primary') {
    return str(b.machine) !== '' && str(b.machine) === str(a.machine) && str(b.service) === str(a.service);
  }
  if (action === 'other') {
    return str(b.description) !== '' && str(b.description) === str(a.description);
  }
  return false;
}

// --- the decision ------------------------------------------------------------------------------

/** One READY-report entry's push target: the `listReadyPushTargets`/evidence shape IS the
 * target, or a `{push}` wrapper where a caller passed one. */
function readyPushOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.push && typeof entry.push === 'object') return entry.push;
  return entry;
}

/** (c): one READY-report entry's creation time in ms — a finite `createdMs` number, else `created_at`. */
function readyCreatedMs(entry) {
  if (!entry || typeof entry !== 'object') return NaN;
  const direct = Number(entry.createdMs);
  if (Number.isFinite(direct)) return direct;
  return Date.parse(str(entry.created_at));
}

/** (d): the newest assistant row inside the turn that NAMES the target. */
function newestAssistantRowNamesTarget(rows, target, ownerAtMs, previousOwnerAtMs) {
  const list = Array.isArray(rows) ? rows : [];
  const inTurn = list.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    if (!IMPLICIT_GO_ASSISTANT_KINDS.includes(str(row.kind))) return false;
    const at = Number(row.createdAtMs);
    if (!Number.isFinite(at) || !Number.isFinite(ownerAtMs) || !(at < ownerAtMs)) return false;
    if (previousOwnerAtMs !== null && (!Number.isFinite(previousOwnerAtMs) || !(at > previousOwnerAtMs))) return false;
    return true;
  });
  inTurn.sort((a, b) => Number(b.createdAtMs) - Number(a.createdAtMs));
  const newest = inTurn[0];
  return Boolean(newest) && quoteNamesTarget('git_push', target, newest.text);
}

/**
 * PURE: the implicit-go decision. Every input is injected; no store, no clock, no I/O.
 * @param {object} input
 * @param {string} input.action the grant's action (only `git_push` can bind)
 * @param {object} input.target the SAME normalized target the grant carries
 * @param {string} input.quoteNorm the owner's quote (`normalizeQuoteText`)
 * @param {number} input.ownerAtMs `Date.parse` of the owner's human row
 * @param {number|null} [input.previousOwnerAtMs] `Date.parse` of the owner's previous human row
 * @param {Array} [input.readyTargets] `listReadyPushTargets` entries (or `{push, createdMs}` wrappers)
 * @param {Array} [input.emAssistantRows] `{kind, text, createdAtMs}` rows of the EM session
 * @param {string[]} [input.pendingPushGrantIds] this EM's pending `git_push` grant ids
 * @param {string} [input.grantId] the grant being attested
 * @returns {{ok:true, bound:'implicit_go'}
 *   |{ok:false, reason:'target_not_named'|'ambiguous_ready_targets'|'ambiguous_pending_grants'}
 *   |null} `null` = the rule is not applicable (flag off, action !== 'git_push', no go word)
 */
function implicitGoBinding(input = {}) {
  const action = str(input.action);
  if (!implicitGoEnabled()) return null;
  if (action !== 'git_push') return null;
  const quoteNorm = normalizeQuoteText(input.quoteNorm);
  if (!goWordOrVerbPresent(action, quoteNorm)) return null; // (b): not a go at all
  const target = input.target && typeof input.target === 'object' ? input.target : {};
  // (g): a force push is refused at request time and re-checked here; it is never bound.
  if (target.force === true || isForceRef(target.ref)) return { ok: false, reason: 'target_not_named' };
  const ownerAtMs = Number(input.ownerAtMs);
  const previousOwnerAtMs = input.previousOwnerAtMs === undefined || input.previousOwnerAtMs === null
    ? null : Number(input.previousOwnerAtMs);
  // (c): EXACTLY ONE READY push target, created strictly before the owner spoke. A missing/unparsable
  // timestamp can never prove the ordering, so it drops out of the set (fail closed).
  const ready = (Array.isArray(input.readyTargets) ? input.readyTargets : [])
    .map((entry) => ({ push: readyPushOf(entry), createdMs: readyCreatedMs(entry) }))
    .filter((entry) => entry.push && Number.isFinite(entry.createdMs)
      && Number.isFinite(ownerAtMs) && entry.createdMs < ownerAtMs);
  if (ready.length > 1) return { ok: false, reason: 'ambiguous_ready_targets' };
  if (ready.length !== 1) return { ok: false, reason: 'target_not_named' };
  // (f): EXACTLY ONE pending git_push grant of this EM — the one being attested. Checked before the
  // target comparison so the ambiguity reason wins over a plain target_not_named.
  const pending = (Array.isArray(input.pendingPushGrantIds) ? input.pendingPushGrantIds : [])
    .map((id) => str(id)).filter(Boolean);
  if (pending.length > 1) return { ok: false, reason: 'ambiguous_pending_grants' };
  if (pending.length !== 1) return { ok: false, reason: 'target_not_named' };
  const grantId = str(input.grantId);
  if (grantId && pending[0] !== grantId) return { ok: false, reason: 'target_not_named' };
  // (e): the READY target must BE the grant's target.
  if (!targetMatches(action, ready[0].push, target)) return { ok: false, reason: 'target_not_named' };
  // (d): the EM restated that target in the message right before the go.
  if (!newestAssistantRowNamesTarget(input.emAssistantRows, target, ownerAtMs, previousOwnerAtMs)) {
    return { ok: false, reason: 'target_not_named' };
  }
  return { ok: true, bound: 'implicit_go' };
}

module.exports = {
  IMPLICIT_GO_FLAG,
  IMPLICIT_GO_ASSISTANT_KINDS,
  implicitGoEnabled,
  implicitGoBinding,
  // Moved from grants.js and re-exported there, so every existing caller is unchanged.
  ACTION_VERBS,
  GO_WORDS,
  HEX_TOKEN_RE,
  actionVerbPresent,
  goWordPresent,
  goWordOrVerbPresent,
  isForceRef,
  quoteNamesTarget,
  unnamedTargetSay,
  targetMatches,
};
