'use strict';

// The
// ON-THE-TABLE binding for a STANDING git_push request.
//
// WHAT THIS GUARDS. An EM can ask the owner to approve a git_push, and a later go can be meant to
// stand for that same remote+ref. Two gaps made that fail: wording that is not standing wording, and a
// binding that lets a go bind only the proposals CTM recorded BEFORE the approval row — a standing
// request filed AFTER the words had nothing to bind, so a third card was minted.
//
// This change closes the second gap: a standing request ALSO attests when the owner's words carry a GO word, a
// standing phrase, and the same normalized remote + canonical ref was already ON THE TABLE. "On the
// table" is a git_push row of the same program filed by the same EM before the owner spoke (any state),
// or a READY push target for that remote/ref (which `standingTargetNamedOrReady` already
// accepts). The candidate ROWS are supplied by the caller (grants.js#attemptOwnerWords runs the one SQL
// query, exactly as `pendingProposals` already does); this module only SELECTS among them and decides.
//
// WHY A SEPARATE MODULE. lib/program/grants.js is at its 1500-line ceiling
// (lint/file-size.config.json#maxFileLines), so selection + decision live here, PURE, with every
// input passed in. This leaf requires only ./ref-canonical and ./owner-words-match (both leaves), so it
// can never close a require cycle back to grants.js.

const { canonicalRef, canonicalRemoteUrl } = require('./ref-canonical');
const { normalizeQuoteText, wholeWordRe } = require('./owner-words-match');

/** The one text coercion this module uses: null/undefined → '', then trim. */
function str(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * a standing target (`{remote_url, ref}`) is attested by words when the quote NAMES the remote +
 * ref, OR when it equals a READY report's remote + ref per (c). Either way the words must also
 * carry a standing phrase (checked by the caller).
 *
 * The remote may be named EITHER as the URL itself (as it always could) OR by one of its git remote
 * NAMES (`remoteAliases`, resolved from the program charter's repositories) — the owner types "origin
 * main", never "git@github.com:example-owner/tools.git". A name counts as a whole word only.
 *
 * MOVED VERBATIM from grants.js so the module can own the whole standing decision; behaviour is
 * unchanged, so every existing caller and test keeps its answer.
 */
function standingTargetNamedOrReady(target, quoteNorm, ownerAtMs, readyTargets, remoteAliases) {
  const remote = str(target && target.remote_url);
  const ref = str(target && target.ref);
  if (!remote || !ref) return false;
  const hay = normalizeQuoteText(quoteNorm).toLowerCase();
  const refTail = ref.split('/').filter(Boolean).pop() || ref;
  const named = hay.includes(ref.toLowerCase()) || hay.includes(refTail.toLowerCase());
  const aliases = (Array.isArray(remoteAliases) ? remoteAliases : [])
    .map((name) => str(name).toLowerCase()).filter(Boolean);
  const namedRemote = hay.includes(remote.toLowerCase()) || aliases.some((alias) => wholeWordRe(alias).test(hay));
  if (named && namedRemote) return true;
  // .. or a READY report in this program names the same remote + ref, made before the owner spoke.
  const targets = Array.isArray(readyTargets) ? readyTargets : [];
  return targets.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (!Number.isFinite(ownerAtMs)) return false;
    if (canonicalRemoteUrl(entry.remote_url) !== canonicalRemoteUrl(remote) || canonicalRef(entry.ref) !== canonicalRef(ref)) return false;
    const createdMs = Date.parse(str(entry.created_at));
    return Number.isFinite(createdMs) && createdMs < ownerAtMs;
  });
}

/**
 * PURE. Is ONE candidate row the SAME normalized remote + canonical ref as `target`, filed before
 * the owner spoke? Compared with the SAME canonicalizer `targetMatches` uses (`normalizeRemoteUrl` / `canonicalRef`), and — like the ordering — fail closed: a missing/unparsable `createdAt` or owner
 * timestamp can never read as "on the table". The sha is NOT compared: a standing target fixes remote +
 * ref only, and the incident's prior row was a sha-bound push of the very branch in question.
 * @param {object} row a toGrantRow()-shaped row {id, action, createdAt, target}
 * @param {object} target the SAME normalized target the standing grant carries
 * @param {number} ownerAtMs Date.parse of the owner's human row
 * @returns {boolean}
 */
function onTableCandidate(row, target, ownerAtMs) {
  if (!row || typeof row !== 'object') return false;
  if (str(row.action) !== 'git_push') return false;
  const createdMs = Date.parse(str(row.createdAt));
  if (!Number.isFinite(createdMs) || !(createdMs < ownerAtMs)) return false;
  const remote = canonicalRemoteUrl(target && target.remote_url);
  if (!remote) return false;
  const candidate = row.target && typeof row.target === 'object' ? row.target : {};
  return canonicalRemoteUrl(candidate.remote_url) === remote
    && canonicalRef(candidate.ref) === canonicalRef(target && target.ref);
}

/**
 * PURE . The on-the-table decision: the candidate row (oldest first) that puts this target on the
 * table, or none. Generalizes (c)'s READY set: CTM already recorded the request, so the owner need
 * not name the remote+ref again.
 * @param {object} input {target, ownerAt, candidates:[{id, action, createdAt, target}]}
 * @returns {{ok:true, grant_id:string|null}|{ok:false}}
 */
function onTableBinding({ target, ownerAt, candidates } = {}) {
  const ownerAtMs = Date.parse(str(ownerAt));
  if (!Number.isFinite(ownerAtMs)) return { ok: false };
  const rows = Array.isArray(candidates) ? candidates : [];
  const match = rows.find((row) => onTableCandidate(row, target, ownerAtMs));
  if (!match) return { ok: false };
  const id = str(match.id);
  return { ok: true, grant_id: id === '' ? null : id };
}

/**
 * PURE. The standing branch's WHOLE decision, so grants.js holds one call and no rule of its own.
 * Order matters and is the earlier order: the words NAMING the target (or a READY report naming it) is
 * still `bound:'standing'`; only when neither holds does a go word + a row already on the table bind
 * (`bound:'on_table'`, with the row's id). Everything else is the pre-change `target_not_named`.
 * @param {object} input {target, quoteNorm, ownerAt, readyTargets, remoteAliases, goWord, candidates}
 * @returns {{ok:true, bound:'standing'}|{ok:true, bound:'on_table', grant_id:string|null}
 *   |{ok:false, reason:'target_not_named'}}
 */
function standingBinding(input = {}) {
  const ownerAtMs = Date.parse(str(input.ownerAt));
  if (standingTargetNamedOrReady(input.target, input.quoteNorm, ownerAtMs, input.readyTargets, input.remoteAliases)) {
    return { ok: true, bound: 'standing' };
  }
  if (input.goWord === true) {
    const bind = onTableBinding({ target: input.target, ownerAt: input.ownerAt, candidates: input.candidates });
    if (bind.ok) return { ok: true, bound: 'on_table', grant_id: bind.grant_id };
  }
  return { ok: false, reason: 'target_not_named' };
}

module.exports = {
  standingTargetNamedOrReady,
  onTableCandidate,
  onTableBinding,
  standingBinding,
};
