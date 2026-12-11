'use strict';

// The owner's
// GRANT — one go, for ONE irreversible action, given to the EM and honoured by the lane that holds the
// action.
// THE SHAPE. A grant is a SERVER-SIDE ROW (program_grants, lib/migrations/v64-program-store.js),
// checked by id + grantee — never a copyable bearer string in prompt text ("possession of a run
// ID is not authorization"). The EM may REQUEST one (`requestGrant` always stores `pending`); only
// an owner attestation makes it `active`: `attestOwnerClick` (the owner clicked Approve on their
// own card, reachable only with browser fetch metadata plus a single-use nonce, so a runtime-bearer
// curl or a loopback auto-admin curl gets 403 owner_auth_required) or `attestOwnerWords` (the
// the owner's verbatim words in the EM's transcript, accepted only when all three below hold):
//   (1) the quote is a SUBSTRING of a user row in the EM session's own transcript;
//   (2) that row classifies `human` (packages/shared/conversation-provenance.js#classifyUserProvenance — a peer
//       relay, a task notification, a compaction summary and every other harness envelope are NOT the
//       owner speaking);
//   (3) no CTM PROGRAMMATIC PTY submission carries the same text — otherwise an EM that can make CTM
//       type its own sentence (a program event, a queued autosend, `/submit-prompt`) would be quoting
//       itself. A ledger entry delivered on behalf of a claimed, passkey-bound,
//       unrevoked device IS the owner typing and is EXCLUDED from (3)
//       (lib/owner-evidence-rows.js#mapSubmissionRows computes the one `ownerDevice` flag). The pure
//       matcher (with its echo-skew clock) lives in lib/program/owner-words-match.js, re-exported here.
//     The quote must also NAME the target (the false-positive mitigation): the sha (full or ≥7-char
//     prefix) for `git_push`, `package@version` for `npm_publish`, the machine name for
//     `restart_primary`. Anything less stays `pending` and the owner gets the click card.
//     `requestGrant` therefore reaches `active` only through `attestOwnerClick` or this function;
//     without an injected `ownerEvidence` dep it stays `pending` exactly as before.
// THE NARROWNESS. action + target_json (exact) + grantee_session_id (one lane TL) + expires_at
// (default now + 2 h, max 24 h) + max_uses (default 1) + consumed_uses. A force push is NEVER
// grantable — neither `target.force === true` nor a `+`-prefixed ref is accepted, at request time or
// at check time (packages/agent/coding-prompts.js:523).
// THE CHECK IS THE AUTHORITY (like Kubernetes SubjectAccessReview). The lane asks CTM "is this
// allowed?" and CTM answers from the row — never from the messenger. `checkGrant` returns
// `{valid, reason, quote, said_at, attestation}` with reasons `ok | not_grantee | expired | consumed |
// revoked | pending | target_mismatch`, plus `denied` and `grant_not_found`. A check from any
// session other than the grantee is `not_grantee`.
// Everything is injected: `store(op, args)` is the program store's single owner mutation, `db` is a
// READ handle (a handle or a `() => handle`), and `now` is the clock. No `process.env`, no `lib/api-*`: this module is drivable from a unit test over an in-memory handle, exactly like
// lib/program/rulings.js. No timers in THIS file — the nonce the card route mints lives in the route,
// and the backstop tick lives in lib/program/grant-reattest.js. The ONE exception is the owner's
// REMOTE ALIASES (see `remoteNamesForUrl`): the owner says "push to origin main", never the URL, so a
// standing git_push target may be named by a git remote NAME — read (ASYNC, `fs.promises`) from the
// program charter's own repositories, one bounded `.git/config` read per charter repo on the standing
// path only, never from anything else on disk.

const fs = require('node:fs');
const path = require('node:path');

const { ProgramError } = require('./program-error');
// The card fingerprint, in its
// own leaf (crypto only), so both the pending list and the card read hash the SAME stored fields.
const { grantFingerprint } = require('./grant-fingerprint');
// The ONE canonicalizer — a leaf that requires neither this module nor push-guard.js.
const { canonicalRef, canonicalRemoteUrl } = require('./ref-canonical');
const { getMember, getProgram } = require('./store-read');
const { resolveProgramDb } = require('./membership');
const { boolFlag } = require('../env-flags');
// The PURE owner-words match, its echo-skew clock and its text normalization live in one
// leaf (lib/program/owner-words-match.js), re-exported below; requires only `node:crypto`.
const {
  ECHO_SKEW_MS, normalizeQuoteText, submissionTextHash, matchOwnerWordsRow,
  // The whole-word boundary rule moved to the
  // owner-words leaf, so the owner-words door judges the owner's words by the SAME rule this file does;
  // `wholeWordRe` is re-exported below so every existing caller is unchanged.
  wholeWordRe,
} = require('./owner-words-match');
// The implicit-go decision,
// PURE, in its own leaf. The go-word / target-naming / target-equality primitives moved there to keep
// this file under its 1500-line cap and are re-exported below, so every existing caller is unchanged.
const {
  IMPLICIT_GO_ASSISTANT_KINDS, implicitGoEnabled, implicitGoBinding,
  actionVerbPresent, goWordPresent, goWordOrVerbPresent, GO_WORDS, ACTION_VERBS, isForceRef,
  quoteNamesTarget, unnamedTargetSay, targetMatches,
} = require('./implicit-go');
// The EM's own assistant rows, read for the implicit-go restatement check.
const { readRecentConversationItems } = require('./transcript-recent');
// The rule-1 miss mapping (quote_empty / transcript_behind / quote_not_in_transcript) and its hints, in its own leaf.
const { ownerWordsMissFields } = require('./owner-words-reasons');
const { attachReattest } = require('./grant-reattest'); // The re-attest registry (stamp write, window, backstop tick), its own module so this file keeps the 1500-line cap.
// The renewal
// surface lives in its own leaf (it requires only ../env-flags + ./owner-words-match, so it cannot
// cycle back here) and is re-exported below, so every existing caller is unchanged.
const {
  STANDING_RENEWAL_FLAG, standingRenewalEnabled, STANDING_RENEW_IDLE_MS, OPEN_ENDED_PHRASES,
  phraseInText, openEndedPhrase, isStandingTarget, isRenewableStanding, renewsOnApproval,
} = require('./standing-renewal');
// The standing branch's decision (named/READY, or already on the table) is its own pure leaf.
const { standingBinding } = require('./standing-binding');
const { pendingUntilIso, activationPatch, pendingWindowExpired, clickDisposition, denyDisposition } = require('./grant-clocks'); // the grant clocks

const ACTIONS = Object.freeze(['git_push', 'npm_publish', 'restart_primary', 'other']);

// The default TTL covers a gate (≤ 90 min, root CLAUDE.md), and 24 h is the ceiling. A standing
// permission IS a grant — never a ruling:
// its bounds are the STANDING_* constants below, and an open-ended one renews itself on use
// instead of running out, while still expiring after 7 idle days and stopping at once on
// revoke.
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
// The owner's words are kept VERBATIM; the cap bounds a pathological paste and REFUSES rather
// than truncates (a silently shortened quote is a quote the owner did not give).
const MAX_QUOTE_CHARS = 2000;
const MAX_MAX_USES = 10;

// --- The two switches, read through lib/env-flags.js ------

// "a go word binds to the READY set" — off, a quote must name its target and nothing else changes.
const GO_BINDING_FLAG = 'CTM_PROGRAM_GO_BINDING';
// "a standing go" — off, a sha-less standing request is simply not a grant (`target_invalid`)
// and push-guard never matches a standing row.
const STANDING_GRANTS_FLAG = 'CTM_PROGRAM_STANDING_GRANTS';

function goBindingEnabled() {
  return boolFlag(GO_BINDING_FLAG, true);
}

function standingGrantsEnabled() {
  return boolFlag(STANDING_GRANTS_FLAG, true);
}

// --- The standing grant ---------------------------------------------------------

// The FIRST-WINDOW bounds: a standing
// permission starts bounded — a day by default, a week at most, and a use count the owner's own words
// cannot talk past. These caps are the bar for the row the owner first attests; the rule then lets a
// RENEWABLE row slide its expiry and lift its max_uses on each spent use, so these numbers bound
// the first window, not the row's life. An unused row ends after 7 idle days; a revoke is the
// stop; a row that is expired, consumed, denied or revoked is never revived.
const STANDING_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const STANDING_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STANDING_DEFAULT_MAX_USES = 20;
const STANDING_MAX_MAX_USES = 50;

// The standing vocabulary. A single word is matched on word boundaries
// ("any" must not fire on "many"/"company"); a phrase is matched as written.
// Adds the standing phrases a natural approval carries and their nearest
// neighbours, matched by the SAME rule.
const STANDING_PHRASES = Object.freeze([
  "don't wait", 'dont wait', 'without waiting', 'without asking', 'from now on', 'always', 'any', 'standing', 'automatically',
  'for future', 'in future', 'going forward', 'from here on', 'every time', 'next time',
]);

// --- The proposal binding --------------------

// "a pending grant IS the proposal": the owner's go binds to the rows CTM recorded BEFORE their
// words. OFF, only the literal-target path and the READY set exist and every earlier answer returns.
const PROPOSAL_BINDING_FLAG = 'CTM_PROGRAM_PROPOSAL_BINDING';

// Every 1-2 digit number in a step phrase — "steps 1 and 2", "approve 1", "items 3 and 4", "#5".
const STEP_REF_RE = /(?:\b(?:steps?|items?)\s*|#\s*|\b)(?<![\d.@])\d{1,2}(?![\d.])(?:\s*(?:,|and|&|\+)\s*(?<![\d.@])\d{1,2}(?![\d.]))*/gi;

// A bare "go" over more proposals than this is ambiguous — fail closed to the owner's card.
const MAX_UNNUMBERED_PROPOSALS = 4;
// The label the EM showed the owner for one proposal ("1", "Step 2").
const MAX_LABEL_CHARS = 40;

function proposalBindingEnabled() {
  return boolFlag(PROPOSAL_BINDING_FLAG, true);
}

const SHA_RE = /^[0-9a-f]{40}$/;

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function str(value) {
  return text(value).trim();
}

/**
 * One remote URL in one shape, so `git@host:o/r`, `ssh://git@host/o/r` and `https://host/o/r/` with
 * or without a `.git` suffix are the SAME repository ("treat git@host:o/r and https://host/o/r
 * as equal"). The HOST is lowercased (DNS is case-insensitive); the path is left byte-for-byte, since
 * a git path is case-sensitive on a case-sensitive host.
 *
 * The rule itself now lives in lib/program/ref-canonical.js#canonicalRemoteUrl; this
 * name stays exported so no caller churns. Host-scoped path folding (github.com only) arrived
 * with the move — see that module's CASE_INSENSITIVE_PATHS.
 */
function normalizeRemoteUrl(raw) {
  return canonicalRemoteUrl(raw);
}

/**
 * PURE (remote aliases). The git remote NAMES in one `.git/config` text whose URL IS `remoteUrl`.
 *
 * WHY: an owner names the remote they type ("push to origin main"), never the URL, so a standing
 * git_push target that only accepts the URL text refuses every real sentence. Each `[remote "<name>"]`
 * section's `url = ...` lines are compared with `normalizeRemoteUrl`, so the ssh (`git@host:o/r`) and
 * https (`https://host/o/r`) spellings of ONE repository both resolve to the same name, and a name
 * whose URL is a DIFFERENT repository is not returned at all. A name declared twice is returned once.
 *
 * @param {string} gitConfigText the raw `.git/config` text
 * @param {string} remoteUrl the target's `remote_url`
 * @returns {string[]} remote names whose URL normalizes to `remoteUrl` (never null; [] when unknown)
 */
function remoteNamesForUrl(gitConfigText, remoteUrl) {
  const wanted = normalizeRemoteUrl(remoteUrl);
  const config = text(gitConfigText);
  if (!wanted || !config) return [];
  const names = [];
  let section = null;
  for (const line of config.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]*)\]/.exec(line);
    if (header) {
      const remote = /^\s*remote\s+"(.*)"\s*$/.exec(header[1]);
      section = remote ? remote[1] : null;
      continue;
    }
    if (section === null) continue;
    const assignment = /^\s*url\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const url = str(assignment[1]).replace(/^"(.*)"$/, '$1');
    if (normalizeRemoteUrl(url) === wanted && !names.includes(section)) names.push(section);
  }
  return names;
}

/**
 * One small text file, or null when there is nothing readable there. A missing file, a directory or
 * a permission error all answer "no names", never a throw: what the owner's words may name must never
 * be decided by an I/O failure. ASYNC on purpose — one config read on the standing path must not
 * block the main thread (bin/main-thread-lint.js gates every synchronous fs call under lib/).
 */
async function readTextFileIfPresent(file) {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    // expected: no such file, a directory where a file was expected, or an unreadable one — the
    // caller treats "unreadable" exactly like "no remotes", which fails closed to the click card
    return null;
  }
}

/**
 * The `.git/config` TEXT of one repository root ('' when there is nothing to read). A worktree's
 * `.git` is a FILE holding `gitdir: <path>`; the shared configuration that really carries the
 * remotes lives in that gitdir's `commondir` file (usually `../..`), so a program's worktree
 * checkout resolves exactly the remote names its main checkout does.
 */
async function readGitConfigText(root) {
  const dir = str(root);
  if (!dir) return '';
  const dotGit = path.join(dir, '.git');
  const direct = await readTextFileIfPresent(path.join(dotGit, 'config'));
  if (direct !== null) return direct;
  const pointer = await readTextFileIfPresent(dotGit);
  if (pointer === null) return '';
  const gitdir = /^\s*gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!gitdir) return '';
  const gitDir = path.resolve(dir, gitdir[1]);
  const common = await readTextFileIfPresent(path.join(gitDir, 'commondir'));
  const commonDir = common ? path.resolve(gitDir, common.trim()) : gitDir;
  const shared = await readTextFileIfPresent(path.join(commonDir, 'config'));
  return shared === null ? '' : shared;
}

function targetInvalid(action, message) {
  return new ProgramError('target_invalid', message, { action });
}

/**
 * Validate + normalize ONE action's target (the action enum). Throws `not_grantable` for anything a
 * grant may never authorize, `target_invalid` for a malformed one.
 * @returns {object} the normalized target stored in `target_json`
 */
function validateTarget(action, raw, options = {}) {
  const target = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  // A STANDING git_push target names a remote + ref and no sha. It is only honoured when the
  // caller asked for standing AND the feature is on — off, a sha-less target is `target_invalid`
  // exactly as it was before, and nothing standing can exist.
  const standing = (options.standing === true || target.standing === true) && action === 'git_push' && standingGrantsEnabled();
  if (action === 'git_push') {
    // Force is refused BEFORE anything else: a `+` ref or an explicit force flag is the one thing a
    // grant must never carry (packages/agent/coding-prompts.js:523).
    if (target.force === true || isForceRef(target.ref)) {
      throw new ProgramError('not_grantable', 'A force push is never grantable: the owner must confirm it in person.', { action });
    }
    const remoteUrl = str(target.remote_url);
    const ref = str(target.ref);
    if (!remoteUrl || !ref) throw targetInvalid(action, 'git_push needs {remote_url, ref, sha}.');
    // Persist the CANONICAL ref (`master` → `refs/heads/master`) so a new row can
    // never re-create the drift the fix repairs. ONLY the stored spelling changes — the validation RULES
    // above (force refusal, the two emptiness checks) and below (sha format) are untouched.
    if (standing) return { remote_url: remoteUrl, ref: canonicalRef(ref), standing: true };
    const sha = str(target.sha).toLowerCase();
    if (!SHA_RE.test(sha)) throw targetInvalid(action, 'git_push needs a 40-character hex sha.');
    return { remote_url: remoteUrl, ref: canonicalRef(ref), sha };
  }
  if (action === 'npm_publish') {
    const pkg = str(target.package);
    const version = str(target.version);
    if (!pkg || !version) throw targetInvalid(action, 'npm_publish needs {package, version}.');
    return { package: pkg, version };
  }
  if (action === 'restart_primary') {
    const machine = str(target.machine);
    const service = str(target.service);
    if (!machine || !['ctm', 'memda'].includes(service)) {
      throw targetInvalid(action, "restart_primary needs {machine, service: 'ctm'|'memda'}.");
    }
    return { machine, service };
  }
  if (action === 'other') {
    const description = str(target.description);
    if (!description) throw targetInvalid(action, 'other needs {description}.');
    return { description };
  }
  throw new ProgramError('action_invalid', `Unknown grant action: ${text(action) || '(none)'}`, { action, options: [...ACTIONS] });
}

/** A handle from either caller shape: a ready handle, or a `() => handle` getter. */
function handleOf(db) {
  const handle = typeof db === 'function' ? db() : db;
  return handle && typeof handle.prepare === 'function' ? handle : null;
}

// --- The owner's WORDS, pure ---------------------------------------------------------

// The evidence window. The EM asks seconds after the owner spoke, so 2 h is the same TTL a
// grant carries (DEFAULT_TTL_MS) — one number for "how long a go stays a go".
const OWNER_WORDS_WINDOW_MS = DEFAULT_TTL_MS;
// --- The owner's go binds to the READY set --------------------------------------------

/** Is one READY-report entry (`listReadyPushTargets` shape) the target the owner's go would bind? */
function readyTargetMatches(action, target, entry, ownerAtMs) {
  if (!entry || typeof entry !== 'object') return false;
  if (!targetMatches(action, entry, target)) return false;
  // The READY report must PREDATE the owner's words; without a usable owner timestamp the
  // ordering cannot be proven, and "cannot prove" must never read as "bound" (fail closed).
  if (!Number.isFinite(ownerAtMs)) return false;
  const createdMs = Date.parse(text(entry.created_at));
  return Number.isFinite(createdMs) && createdMs < ownerAtMs;
}

/**
 * PURE. The alternative to `quoteNamesTarget`: a go word the owner actually says
 * ("yes, push") binds to the READY push targets the LANES reported before the owner spoke — the SHA
 * need not be in their words, because CTM recorded the request first (RFC 9396's "grant a subset of
 * the requested authorization details").
 * @param {object} input {action, target, quoteNorm, ownerAt, readyTargets}
 * @returns {{ok:boolean, reason:string, report_id?:number|null}}
 */
function quoteBindsReady(input = {}) {
  const action = str(input.action);
  const quoteNorm = normalizeQuoteText(input.quoteNorm);
  if (!quoteNorm) return { ok: false, reason: 'quote_not_found' };
  if (!actionVerbPresent(action, quoteNorm)) return { ok: false, reason: 'verb_missing' };
  const ownerAtMs = Date.parse(text(input.ownerAt));
  const targets = Array.isArray(input.readyTargets) ? input.readyTargets : [];
  const match = targets.find((entry) => readyTargetMatches(action, input.target, entry, ownerAtMs));
  if (!match) return { ok: false, reason: 'not_in_ready_set' };
  return {
    ok: true,
    reason: 'ok',
    report_id: match.report_id === undefined || match.report_id === null ? null : Number(match.report_id),
  };
}

// --- The proposal binding — the owner's go on a plan the EM filed -----------------

/**
 * Every step number the owner's words name. Every number INSIDE a matched phrase counts (a
 * repeated capture group keeps only its last repetition, which lost "2" in "steps 1, 2 and 3"), and a
 * digit that is part of a version or package@version ("0.10.6", "@0") is never a step.
 */
function stepRefsIn(quoteNorm) {
  const refs = new Set();
  for (const match of normalizeQuoteText(quoteNorm).matchAll(STEP_REF_RE)) {
    for (const digits of match[0].match(/\d{1,2}/g) || []) refs.add(String(Number(digits)));
  }
  return refs;
}

/** The 1-2 digit number a label names ("1" -> "1", "Step 2" -> "2"); null for an unlabelled one. */
function labelNumber(label) {
  const match = /\d{1,2}/.exec(str(label));
  return match ? String(Number(match[0])) : null;
}

/**
 * One identity for a proposal row, so the row being bound and its siblings de-duplicate. The row's own
 * `id` is the identity when the caller has it (the request path always does): an EM that files five
 * proposals in one turn writes them in the same millisecond, and a `created_at|label` key would collapse
 * those five into one candidate — the cap counts PROPOSALS, so that would read as "one proposal" and
 * bind a bare "go" the cap exists to refuse. Callers that hand over only `{createdAt, label}` (the pure
 * table) fall back to the timestamp + label pair.
 */
function proposalKey(row) {
  const id = str(row && row.id);
  if (id) return `id:${id}`;
  return `at:${str(row && row.createdAt)}|${str(row && row.label)}`;
}

/**
 * PURE: was this row PROPOSED — requested before the owner spoke, and inside the turn the
 * owner is answering (`previousOwnerAtMs`, null when there is no earlier owner row)? A missing or
 * unparsable `created_at` cannot prove ordering, and "cannot prove" must never read as "proposed".
 */
function proposedInWindow(row, ownerAtMs, previousOwnerAtMs) {
  const createdMs = Date.parse(text(row && row.createdAt));
  if (!Number.isFinite(createdMs)) return false;
  if (!(createdMs < ownerAtMs)) return false;
  if (previousOwnerAtMs !== null && !(createdMs > previousOwnerAtMs)) return false;
  return true;
}

/**
 * PURE. The rule generalised to every action: the pending grant IS the proposal, so
 * a go word the owner actually said binds to the rows CTM recorded BEFORE they spoke — the target need
 * not be in their words, because CTM recorded the request first (RFC 9396's subset grant).
 *
 * Narrows it: when the words name step numbers, only a proposal whose label names one of them binds
 * (an unlabelled proposal never does); when they name none, the go binds every proposal of the turn,
 * and refuses (`ambiguous_proposals`) if there are more than MAX_UNNUMBERED_PROPOSALS of them.
 * @param {object} input {action, quoteNorm, ownerAt, grant:{createdAt,label}, siblings, previousOwnerAt}
 * @returns {{ok:true, bound:'proposal', label:string|null}
 *   |{ok:false, reason:'go_word_missing'|'not_proposed_before'|'label_not_named'|'ambiguous_proposals'}}
 */
function quoteBindsProposal(input = {}) {
  const action = str(input.action);
  const quoteNorm = normalizeQuoteText(input.quoteNorm);
  const grant = input.grant && typeof input.grant === 'object' ? input.grant : {};
  if (!goWordOrVerbPresent(action, quoteNorm)) return { ok: false, reason: 'go_word_missing' };
  // The ordering, fail closed exactly like readyTargetMatches: without both timestamps the ordering
  // cannot be proven, and a row filed AFTER the go must never bind.
  const ownerAtMs = Date.parse(text(input.ownerAt));
  const createdMs = Date.parse(text(grant.createdAt));
  if (!Number.isFinite(ownerAtMs) || !Number.isFinite(createdMs) || !(createdMs < ownerAtMs)) {
    return { ok: false, reason: 'not_proposed_before' };
  }
  const label = grant.label === undefined || grant.label === null || str(grant.label) === '' ? null : String(grant.label);
  const refs = stepRefsIn(quoteNorm);
  if (refs.size) {
    const number = labelNumber(label);
    if (!number || !refs.has(number)) return { ok: false, reason: 'label_not_named' };
    return { ok: true, bound: 'proposal', label };
  }
  // The turn's own proposals — the siblings requested since the owner's previous human row.
  const rawPrevious = input.previousOwnerAt === undefined || input.previousOwnerAt === null ? null : Date.parse(text(input.previousOwnerAt));
  const previousAtMs = Number.isFinite(rawPrevious) ? rawPrevious : null;
  const siblings = Array.isArray(input.siblings) ? input.siblings.filter((row) => row && typeof row === 'object') : [];
  const candidates = new Map();
  for (const row of [...siblings, grant]) {
    if (proposedInWindow(row, ownerAtMs, previousAtMs)) candidates.set(proposalKey(row), row);
  }
  if (candidates.size > MAX_UNNUMBERED_PROPOSALS) return { ok: false, reason: 'ambiguous_proposals' };
  if (!candidates.has(proposalKey(grant))) return { ok: false, reason: 'not_proposed_before' };
  return { ok: true, bound: 'proposal', label };
}

/** The human row `attestOwnerWords` itself accepts for this quote — first match, in row order. */
function bindingHumanRow(rows, quoteNorm) {
  const norm = normalizeQuoteText(quoteNorm);
  if (!norm) return null;
  const matching = rows.filter((row) => row && typeof row === 'object' && normalizeQuoteText(row.text).includes(norm));
  return matching.find((row) => str(row.provenance) === 'human') || null;
}

/**
 * The other half: the owner's PREVIOUS human row, i.e. the last thing they said before the row that
 * carries this go. Null when the evidence holds no earlier human row — then every pending proposal of
 * the window is a candidate.
 */
function previousOwnerRowAt(rows, quoteNorm) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
  const binding = bindingHumanRow(list, quoteNorm);
  const bindingMs = Date.parse(text(binding && binding.at));
  if (!Number.isFinite(bindingMs)) return null;
  let latest = null;
  for (const row of list) {
    if (str(row.provenance) !== 'human') continue;
    const atMs = Date.parse(text(row.at));
    if (!Number.isFinite(atMs) || !(atMs < bindingMs)) continue;
    if (latest === null || atMs > latest) latest = atMs;
  }
  return latest === null ? null : new Date(latest).toISOString();
}

// --- The standing phrase --------------------------------------------------------------

/**
 * The `grantee_session_id` a PROGRAM-WIDE standing grant carries. The intent is `null`, but
 * `program_grants.grantee_session_id` is `TEXT NOT NULL` and the store's `programGrantCreate` requires
 * a non-empty string — so the program-wide grantee is this SENTINEL, and only this module reads it:
 * checkGrant/consumeGrant admit any TL of `row.programId` for a standing row, and no per-lane reader
 * (e.g. lib/api/permissions.js#readPushGrants, `WHERE grantee_session_id = ?`) can ever match it by
 * accident. Relaxing the store to accept `null` would let this sentinel go away (reported).
 */
function standingGrantee(programId) {
  return `program:${str(programId)}`;
}

/**
 * PURE. The ONE phrase matcher STANDING_PHRASES and OPEN_ENDED_PHRASES share — see
 * lib/program/standing-renewal.js#phraseInText, which this module re-exports.
 */
function standingPhrase(quoteNorm) {
  return phraseInText(STANDING_PHRASES, quoteNorm);
}

/**
 * PURE. The three conditions, in the order the reasons name them, plus the
 * target-naming rule. No store, no clock, no I/O — the caller supplies the evidence.
 * @param {object} input
 * @param {string} input.quote the EM's claim of the owner's words
 * @param {object} input.target the SAME normalized target the grant carries
 * @param {string} input.action one of ACTIONS
 * @param {Array} [input.transcriptRows] [{text, at, provenance, row_ref}]
 * @param {Array} [input.programmaticSubmissions] [{text|textHash|preview, at}]
 * @param {string[]} [input.remoteAliases] git remote NAMES of the target's `remote_url` (see
 *   `remoteNamesForUrl`), so a standing git_push target may be named "origin" rather than by URL
 * @returns {{ok:boolean, reason:string, row_ref?:string|null, at?:string|null}}
 */
function attestOwnerWords(input = {}) {
  const action = str(input.action);
  const quoteNorm = normalizeQuoteText(input.quote);
  // The match itself is shared with lib/program/owner-questions.js — one rule, two callers.
  const match = matchOwnerWordsRow({
    transcriptRows: input.transcriptRows,
    programmaticSubmissions: input.programmaticSubmissions,
    quoteNorm,
  });
  if (!match.ok) return { ok: false, reason: match.reason };
  const human = match.row;
  const verdict = {
    ok: true,
    reason: 'ok',
    row_ref: human.row_ref === undefined ? (human.rowRef === undefined ? null : String(human.rowRef)) : String(human.row_ref),
    at: human.at === undefined || human.at === null ? null : String(human.at),
  };
  const ownerAtMs = Date.parse(text(verdict.at));
  const readyTargets = Array.isArray(input.readyTargets) ? input.readyTargets : [];
  if (input.standing === true) {
    // The words must carry a standing phrase; the target's remote + ref must then be named/READY, or
    // — already ON THE TABLE (a prior git_push row, before the owner spoke). One pure leaf.
    if (!standingPhrase(quoteNorm)) return { ok: false, reason: 'standing_phrase_missing' };
    const bind = standingBinding({
      target: input.target, quoteNorm, ownerAt: verdict.at, readyTargets,
      remoteAliases: input.remoteAliases, goWord: goWordPresent(quoteNorm), candidates: input.onTableCandidates,
    });
    if (!bind.ok) return { ok: false, reason: bind.reason };
    // `on_table_grant_id` rides ONLY the on-table path, so a 'standing' verdict is what it always was.
    return bind.bound === 'on_table'
      ? { ...verdict, bound: 'on_table', on_table_grant_id: bind.grant_id }
      : { ...verdict, bound: 'standing' };
  }
  // Path, unchanged: the quote names the target outright.
  if (quoteNamesTarget(action, input.target, quoteNorm)) return verdict;
  // Path: the go binds to the READY set CTM recorded BEFORE the owner spoke. A bind that
  // does not hold keeps the earlier answer (`target_not_named`) so an EM that already reads that reason
  // is not surprised; the finer reason is available from quoteBindsReady itself.
  if (goBindingEnabled()) {
    const bind = quoteBindsReady({
      action, target: input.target, quoteNorm, ownerAt: verdict.at, readyTargets,
    });
    if (bind.ok) return { ...verdict, bound: 'ready_report', report_id: bind.report_id };
  }
  // Path: the go binds to the PROPOSAL — the pending grant CTM recorded before the
  // owner spoke. Only when the flag is on AND the caller supplied the proposal (the row, its sibling
  // pending rows and the owner's previous human row), so a caller that does not know about proposals
  // gets exactly the earlier answer.
  if (proposalBindingEnabled() && input.proposal && typeof input.proposal === 'object') {
    const bind = quoteBindsProposal({
      action,
      quoteNorm,
      ownerAt: verdict.at,
      grant: input.proposal.grant,
      siblings: input.proposal.siblings,
      previousOwnerAt: input.proposal.previousOwnerAt,
    });
    if (bind.ok) return { ...verdict, bound: 'proposal', label: bind.label };
    // ORDERING keeps the earlier answer: a go can never approve what CTM recorded AFTER it, and
    // an EM that already reads `target_not_named` is not surprised. The other three reasons are about
    // the WORDS themselves and are passed through, so the EM can tell the owner what to fix.
    if (bind.reason !== 'not_proposed_before') return { ok: false, reason: bind.reason };
  }
  // The IMPLICIT GO — a plain go word binds ONE unambiguous READY push target the EM
  // restated just before the owner spoke. Runs only after every existing rule missed; the caller
  // threads the inputs (absent, or the flag off, or a non-git_push action, or a quote with no go word
  // all answer `null`, so every pre-change answer is byte-identical).
  const implicit = implicitGoBinding({ ...(input.implicitGo || {}), action, target: input.target, quoteNorm, ownerAtMs });
  if (implicit) {
    if (implicit.ok) return { ...verdict, bound: 'implicit_go' };
    // The two ambiguity reasons are surfaced so the EM can name the sha or use the card;
    // every other miss keeps the unchanged `target_not_named`.
    if (implicit.reason !== 'target_not_named') return { ok: false, reason: implicit.reason };
  }
  return { ok: false, reason: 'target_not_named' };
}

function toGrantRow(row) {
  if (!row) return null;
  let target = null;
  let attestation = null;
  let result = null;
  try {
    target = JSON.parse(String(row.target_json));
  } catch {
    target = null; // expected: a hand-edited/corrupt target_json degrades to null, never a crash
  }
  try {
    attestation = row.attestation_json ? JSON.parse(String(row.attestation_json)) : null;
  } catch {
    attestation = null; // expected: same, for the attestation column
  }
  try {
    result = row.result_json ? JSON.parse(String(row.result_json)) : null;
  } catch {
    result = null; // expected: same, for the lane's consume report
  }
  const expiresAt = row.expires_at == null ? '' : String(row.expires_at);
  const expiresAtMs = Date.parse(expiresAt);
  return {
    id: String(row.id),
    programId: String(row.program_id),
    granteeSessionId: String(row.grantee_session_id),
    requestedBy: text(row.requested_by),
    action: String(row.action),
    target,
    // The raw `target_json` TEXT as stored, carried so `grantFingerprint` hashes
    // the same bytes on the card read as on the pending list (never the re-serialised `target`).
    targetJson: row.target_json == null ? null : String(row.target_json),
    quote: text(row.quote),
    state: String(row.state),
    attestation,
    expiresAt,
    expiresAtMs: Number.isNaN(expiresAtMs) ? 0 : expiresAtMs,
    maxUses: Number(row.max_uses || 1),
    consumedUses: Number(row.consumed_uses || 0),
    result,
    // The step label the EM showed the owner; null for an unlabelled proposal (and for a
    // row read from a database whose program_grants predates the column, which reads as `undefined`).
    label: row.label == null ? null : String(row.label),
    createdAt: row.created_at == null ? null : String(row.created_at),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
    // The two clocks + the reason (null on a legacy row).
    ttlMs: row.ttl_ms == null ? null : Number(row.ttl_ms),
    pendingUntil: row.pending_until == null ? null : String(row.pending_until),
    pendingReason: row.pending_reason == null ? null : String(row.pending_reason),
  };
}

/**
 * Build the store-bound grants surface.
 * @param {object} deps
 * @param {Function} deps.store the program store's single owner mutation: store(op, args)
 * @param {object|Function} deps.db a READ handle, or a getter returning one
 * @param {Function} [deps.now] () => Date | number
 * @param {Function} [deps.ownerEvidence] (emSessionId, sinceIso) =>
 *   { transcriptRows, programmaticSubmissions }. Absent (or throwing) means the owner-words path is
 *   simply never taken and every request stays `pending`.
 * @param {Function} [deps.onPendingChanged] called after every committed grant
 *   write, so the caller's pending-grant summary (lib/program/pending-grant-summary.js) is rebuilt
 *   from SQL. Absent means no summary is kept — the store behaves exactly as it did before.
 * @param {Function} [deps.transcriptDb] () => the handle that carries
 *   `conversation_text_items_v2` (`dbModule.dbFor('conversation_text_items_v2')` — the firehose/base
 *   file), from which the EM's restatement rows are read. Absent falls back to `deps.db`, which sees
 *   that table only on a single-file database; on a split-domain database the restatement read then
 *   yields no rows and the implicit go fails closed (the owner's click card still works).
 */
// The ONE sentence a request refused `em_not_grantee` carries.
const EM_NOT_GRANTEE_HINT = 'The EM never holds a grant: the owner\'s words in the EM\'s own session are its authority, and a grant names the lane TL that will act.';

/**
 * The rows that put a remote+ref ON THE TABLE — this EM's git_push rows of ONE program in
 * the window (any state, oldest first), minus `excludeId` so a request never puts ITSELF on the table.
 * Read-only, never throws; the pure match (remote+ref, ordering) is ./standing-binding.js#onTableBinding.
 */
function onTableCandidateRows(db, programId, requestedBy, sinceIso, excludeId) {
  if (!programId || !requestedBy || !db || typeof db.prepare !== 'function') return [];
  try {
    return db.prepare(
      `SELECT * FROM program_grants WHERE program_id = ? AND action = 'git_push' AND requested_by = ?
        AND created_at >= ? ORDER BY created_at ASC, id ASC`,
    ).all(String(programId), String(requestedBy), String(sinceIso || '')).map(toGrantRow)
      .filter((candidate) => candidate.id !== str(excludeId));
  } catch {
    // expected: no program_grants table yet — nothing can be on the table
    return [];
  }
}

/**
 * The deps contract a grants surface runs on: the store, the owner-words reader and the
 * pending-change hook, defaulted exactly as they have always been. Throws the same TypeErrors, so a
 * caller that passes neither a store nor a db is refused before anything is built.
 */
function normalizeGrantsDeps(deps) {
  const rawStore = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof rawStore !== 'function') throw new TypeError('program/grants: deps.store (op, args) is required');
  if (deps.db === undefined || deps.db === null) throw new TypeError('program/grants: deps.db is required');
  return {
    rawStore,
    ownerEvidence: typeof deps.ownerEvidence === 'function' ? deps.ownerEvidence : null,
    onPendingChanged: typeof deps.onPendingChanged === 'function' ? deps.onPendingChanged : null,
  };
}

// ONE wrapper around the single owner mutation — request / approve / deny / revoke / lazy
// expire / consume all write through it, so no future transition site can forget to drop the
// summary map (and the map is never dropped for a write that failed).
function wrapOwnerMutation(rawStore, onPendingChanged) {
  return onPendingChanged
    ? async (op, args) => { const result = await rawStore(op, args); onPendingChanged(); return result; }
    : rawStore;
}

// The lane's slug for a grantee session: the MEMBERSHIP row wins (it is the row the grant was
// validated against), then the lane row that names the session. Null when neither exists — a card
// renders without a lane name rather than guessing one.
function laneSlugOf(db, programId, granteeSessionId) {
  try {
    const member = getMember(db, granteeSessionId);
    const ticketId = member && member.ticketId ? String(member.ticketId) : '';
    if (ticketId) {
      const lane = db.prepare('SELECT slug FROM program_lanes WHERE ticket_id = ?').get(ticketId);
      if (lane && lane.slug != null) return String(lane.slug);
    }
    const bySession = db.prepare('SELECT slug FROM program_lanes WHERE program_id = ? AND ctm_session_id = ?')
      .get(String(programId), String(granteeSessionId));
    if (bySession && bySession.slug != null) return String(bySession.slug);
  } catch {
    // expected: no lane tables yet — the card renders without a lane name
  }
  return null;
}

function createGrants(deps = {}) {
  const { rawStore, ownerEvidence, onPendingChanged } = normalizeGrantsDeps(deps);
  // The handle the EM restatement rows are read from. `conversation_text_items_v2` is
  // classified `firehose` (= the base file), so a split-domain caller must inject its own resolver;
  // absent, the grant handle is the best available and the read simply finds no rows.
  const transcriptHandle = typeof deps.transcriptDb === 'function' ? deps.transcriptDb : handle;
  const store = wrapOwnerMutation(rawStore, onPendingChanged);

  function handle() {
    return typeof deps.db === 'function' ? deps.db() : deps.db;
  }

  function nowValue() {
    const value = typeof deps.now === 'function' ? deps.now() : Date.now();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
  }

  function nowIso() {
    return new Date(nowValue()).toISOString();
  }

  /** One typed row by id, or null (unknown id, or no program tables at all). */
  function grantRow(id) {
    const db = handle();
    if (!db || typeof db.prepare !== 'function' || !id) return null;
    try {
      return toGrantRow(db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id)));
    } catch {
      // expected: no program_grants table yet — the id cannot name a grant that exists
      return null;
    }
  }

  function membershipRow(ctmSessionId) {
    if (!ctmSessionId) return null;
    try {
      return getMember(handle(), ctmSessionId);
    } catch {
      // expected: no program tables yet (a database that never ran a program) — no membership exists
      return null;
    }
  }

  function programExists(programId) {
    if (!programId) return false;
    try {
      return Boolean(getProgram(handle(), programId));
    } catch {
      // expected: no `programs` table yet — the program cannot exist, which is the same answer
      return false;
    }
  }

  /**
   * The git remote NAMES, across the program charter's repositories, whose URL is this target's
   * remote — what lets the owner's words say "origin main" instead of the URL they never type. Only
   * the standing path asks (see `attemptOwnerWords`), so the config reads never run for an ordinary
   * sha-bound go. Never throws: an unreadable program row, repo root or config simply offers no
   * names, which leaves the URL-only rule exactly as it was.
   */
  async function remoteAliasesFor(programId, remoteUrl) {
    const wanted = str(remoteUrl);
    if (!programId || !wanted) return [];
    let program = null;
    try {
      program = getProgram(handle(), programId);
    } catch {
      // expected: no `programs` table yet — no charter, so no repositories to read names from
      return [];
    }
    const repos = program && program.charter && Array.isArray(program.charter.repos) ? program.charter.repos : [];
    const names = [];
    for (const repo of repos) {
      const root = repo && typeof repo === 'object' ? str(repo.root) : '';
      if (!root) continue;
      for (const name of remoteNamesForUrl(await readGitConfigText(root), wanted)) {
        if (!names.includes(name)) names.push(name);
      }
    }
    return names;
  }

  function quoteFrom(value) {
    const quote = text(value);
    if (quote.length > MAX_QUOTE_CHARS) {
      throw new ProgramError('quote_too_long', `The owner's quote is capped at ${MAX_QUOTE_CHARS} characters.`, {
        max: MAX_QUOTE_CHARS, length: quote.length,
      });
    }
    return quote;
  }

  /**
   * The proposal LABEL the EM showed the owner ("1", "Step 2"). Trimmed; an empty one is the
   * ordinary unlabelled proposal (null). Anything else — a non-string, or more than MAX_LABEL_CHARS — is
   * refused rather than truncated: a silently shortened label names a step the owner never saw.
   */
  function labelFrom(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') {
      throw new ProgramError('label_invalid', `A grant label must be a string of at most ${MAX_LABEL_CHARS} characters.`, { label: value });
    }
    const label = value.trim();
    if (!label) return null;
    if (label.length > MAX_LABEL_CHARS) {
      throw new ProgramError('label_invalid', `A grant label is capped at ${MAX_LABEL_CHARS} characters.`, {
        max: MAX_LABEL_CHARS, length: label.length,
      });
    }
    return label;
  }

  function ttlFrom(value, standing = false) {
    const fallback = standing ? STANDING_DEFAULT_TTL_MS : DEFAULT_TTL_MS;
    const ceiling = standing ? STANDING_MAX_TTL_MS : MAX_TTL_MS;
    if (value === undefined || value === null || value === '') return fallback;
    const ttl = Number(value);
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new ProgramError('ttl_invalid', 'A grant TTL must be a positive number of milliseconds.', { ttl: value });
    }
    if (ttl > ceiling) {
      throw new ProgramError('ttl_too_long', `A grant expires within ${ceiling}ms (${standing ? '7 d' : '24 h'}).`, { max: ceiling, ttl });
    }
    return Math.trunc(ttl);
  }

  function maxUsesFrom(value, standing = false) {
    const fallback = standing ? STANDING_DEFAULT_MAX_USES : 1;
    const ceiling = standing ? STANDING_MAX_MAX_USES : MAX_MAX_USES;
    if (value === undefined || value === null || value === '') return fallback;
    const uses = Number(value);
    if (!Number.isInteger(uses) || uses < 1) {
      throw new ProgramError('max_uses_invalid', 'max_uses must be a positive integer.', { maxUses: value });
    }
    if (uses > ceiling) {
      throw new ProgramError('max_uses_invalid', `max_uses is capped at ${ceiling}.`, { max: ceiling, maxUses: uses });
    }
    return uses;
  }

  /** Lazily flip a grant past its expiry to `expired`, once (a stale pending row is expired too). Never throws. */
  async function expireNow(row, fromStates = ['active']) {
    try {
      await store('programGrantSetState', {
        id: row.id, state: 'expired', fromStates, updatedAt: nowIso(),
      });
    } catch (error) {
      // REPORT: the refusal the caller is about to see is already `expired` — a failed lazy write
      // costs one repeated UPDATE on the next check, never the answer itself.
      console.error('[program-grants] lazy expire failed:', (error && error.message) || error);
    }
  }

  function checkPayload(valid, reason, row) {
    return {
      valid,
      reason,
      quote: row ? row.quote : null,
      said_at: row && row.attestation ? row.attestation.at || null : null,
      attestation: row ? row.attestation : null,
      // The EM can see whether this row renews itself, and how it ends.
      renewable: row ? isRenewableStanding(row) : false,
    };
  }

  // The re-attest registry, built at the tail of this function (it closes over
  // `attemptOwnerWords`, so it cannot exist before that is declared) and read by the miss branch below.
  let reattest = null;

  /**
   * The owner-words ATTEMPT, through the injected `ownerEvidence` dep. Never throws
   * into the caller — a reader that is missing, broken or slow leaves the grant `pending`, which is
   * the same answer the owner-click path gives until the owner's card is clicked. Returns the reason so
   * the route can tell the EM why the words did not count.
   * @returns {Promise<{state:'pending'|'active', reason:string}>}
   */
  async function attemptOwnerWords(row, emSessionId, action, target, quote, opts = {}) {
    if (!quote) return { state: 'pending', reason: 'quote_missing' };
    if (typeof ownerEvidence !== 'function') return { state: 'pending', reason: 'evidence_unavailable' };
    const sinceIso = new Date(nowValue() - OWNER_WORDS_WINDOW_MS).toISOString();
    let evidence = null;
    try {
      // The evidence reader also carries the program's READY push targets, so a
      // go word can bind to a report CTM recorded before the owner spoke. A reader that ignores the
      // third argument simply yields no READY targets — the binding then fails closed to the click card.
      evidence = await ownerEvidence(emSessionId, sinceIso, opts.programId);
    } catch (error) {
      // REPORT: an unreadable evidence source must never become an approval — the EM is told the
      // words did not count, and the owner's card is the path that still works.
      console.error('[program-grants] owner evidence read failed:', (error && error.message) || error);
      return { state: 'pending', reason: 'evidence_unavailable' };
    }
    // The owner's previous human row — the turn the go is answering.
    const previousOwnerAt = previousOwnerRowAt(evidence && evidence.transcriptRows, quote);
    // The implicit-go inputs. Read only when the rule can fire (flag on, a NON-standing
    // git_push), so a disabled rule costs nothing. A missing/unreadable conversation table yields no rows,
    // which fails the restatement check closed to the owner's click card.
    let emAssistantRows = [];
    if (implicitGoEnabled() && action === 'git_push' && opts.standing !== true) {
      try {
        emAssistantRows = readRecentConversationItems(transcriptHandle(), {
          sessionId: emSessionId,
          sinceMs: previousOwnerAt === null ? 0 : Date.parse(previousOwnerAt),
          limit: 200,
        }).filter((item) => IMPLICIT_GO_ASSISTANT_KINDS.includes(String(item.kind)));
      } catch (error) {
        // REPORT: a transcript that cannot be read must never be mistaken for "the EM said nothing" —
        // the row is logged and the implicit go fails closed to the owner's click card, which still works.
        console.error('[program-grants] EM restatement read failed:', (error && error.message) || error);
        emAssistantRows = [];
      }
    }
    // The proposal a go may bind — this row, this EM's other PENDING rows of the same
    // program inside the same evidence window, and the owner's previous human row (the turn the go is
    // answering). A standing go is its own path and never consults a proposal.
    const proposal = opts.standing === true ? undefined : {
      // `id` is what de-duplicates the row being bound from its own sibling entry (proposalKey).
      grant: { id: row && row.id, createdAt: row && row.createdAt, label: row && row.label === undefined ? null : row.label },
      siblings: pendingProposals(opts.programId, emSessionId, sinceIso),
      previousOwnerAt,
    };
    // The implicit-go inputs the pure leaf judges — the READY set (already read above), the
    // EM's restatement rows, and this EM's pending git_push grant ids (the ONE pending-grant listing).
    const implicitGo = implicitGoEnabled() && action === 'git_push' && opts.standing !== true ? {
      readyTargets: evidence && evidence.readyTargets,
      previousOwnerAtMs: previousOwnerAt === null ? null : Date.parse(previousOwnerAt),
      emAssistantRows,
      pendingPushGrantIds: listPendingGrants({ emSessionId }).filter((g) => g.action === 'git_push').map((g) => g.id),
      grantId: row && row.id,
    } : undefined;
    const verdict = attestOwnerWords({
      quote,
      target,
      action,
      transcriptRows: evidence && evidence.transcriptRows,
      programmaticSubmissions: evidence && evidence.programmaticSubmissions,
      readyTargets: evidence && evidence.readyTargets,
      standing: opts.standing === true,
      // The program charter's own repositories name this remote — "push to origin main" must
      // attest a target whose `remote_url` is the URL that name resolves to. Only the standing path
      // reads a config at all.
      remoteAliases: opts.standing === true ? await remoteAliasesFor(opts.programId, target && target.remote_url) : [],
      proposal,
      implicitGo,
      // This EM's git_push rows of the program inside the window (any state) — the only rows
      // that can put this target on the table. Only the standing path consults them.
      onTableCandidates: opts.standing === true ? onTableCandidateRows(handle(), opts.programId, emSessionId, sinceIso, row && row.id) : [],
    });
    if (!verdict.ok) {
      const mapped = ownerWordsMissFields(verdict.reason, quote, evidence, sinceIso); // Named, with detail/will_recheck hint
      // For action 'other' the
      // quote must contain the WHOLE normalized description, so a prose description can never be named and
      // the bare `target_not_named` never told the caller what phrase WOULD work. Carry `say`: the exact
      // phrase the quote must contain. The matching rule is unchanged.
      const say = unnamedTargetSay(action, target);
      if (verdict.reason === 'target_not_named' && say) mapped.say = say;
      if (reattest) await reattest.noteOwnerWordsMiss(row, mapped); // Stamp pending_reason + re-arm the backstop tick
      return { state: 'pending', ...mapped };
    }
    const attestation = {
      kind: 'owner_words',
      at: nowIso(),
      session_id: text(emSessionId) || null,
      row_ref: verdict.row_ref,
    };
    // Record WHAT the words bound to, so the board shows the READY report — or the step
    // label — a go hung off.
    if (verdict.bound) attestation.bound = verdict.bound;
    if (verdict.bound === 'proposal') attestation.label = verdict.label === undefined ? null : verdict.label;
    // The row that put this remote+ref on the table (null when a READY report did).
    if (verdict.bound === 'on_table') attestation.on_table_grant_id = verdict.on_table_grant_id === undefined ? null : verdict.on_table_grant_id;
    if (verdict.report_id !== undefined && verdict.report_id !== null) attestation.report_id = verdict.report_id;
    const result = await store('programGrantSetState', {
      id: row.id, state: 'active', attestationJson: attestation, fromStates: ['pending'], updatedAt: nowIso(), ...activationPatch(row, nowValue(), isStandingTarget(row.target) ? STANDING_DEFAULT_TTL_MS : DEFAULT_TTL_MS),
    }) || {};
    if ((Number(result.changes) || 0) <= 0) return { state: 'pending', reason: 'not_pending' };
    return { state: 'active', reason: 'ok', attestation };
  }

  /**
   * The proposals a go may bind — this EM's PENDING rows of ONE program inside the evidence
   * window, oldest first. Read-only and never throws: a database with no program tables has none.
   */
  function pendingProposals(programId, requestedBy, sinceIso) {
    const db = handle();
    if (!programId || !requestedBy || !db || typeof db.prepare !== 'function') return [];
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT * FROM program_grants WHERE state = 'pending' AND program_id = ? AND requested_by = ?
          AND created_at >= ? ORDER BY created_at ASC, id ASC`,
      ).all(String(programId), String(requestedBy), String(sinceIso || ''));
    } catch {
      // expected: no program_grants table yet (a database that never ran a program) — no proposals
      return [];
    }
    return (rows || []).map((row) => {
      const grant = toGrantRow(row);
      return { id: grant.id, createdAt: grant.createdAt, label: grant.label };
    });
  }

  /**
   * The PENDING row this request is a repeat of — same program, requesting EM, grantee and action,
   * with a matching target. `null` when there is none, so the caller stores a new proposal.
   */
  function findPendingEquivalent({ programId, requestedBy, granteeSessionId, action, target }) {
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return null;
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT * FROM program_grants WHERE state = 'pending' AND program_id = ? AND requested_by = ?
          AND grantee_session_id = ? AND action = ? ORDER BY created_at ASC, id ASC`,
      ).all(String(programId), String(requestedBy), String(granteeSessionId), String(action));
    } catch {
      // expected: no program_grants table yet — there is no pending row to re-attest
      return null;
    }
    return (rows || []).map(toGrantRow).find((row) => targetMatches(action, row.target, target)) || null;
  }

  /**
   * The ACTIVE row a repeat request is a repeat of — same program, grantee (the standing
   * sentinel included: `standingGrantee(programId)` is what a standing row stores), action and a
   * matching target, still live (`expiresAtMs > now`) and not used up (`consumedUses < maxUses`).
   * `null` when there is none, so the caller stores (or re-attests) as before. It mints NO authority —
   * it only reports a row that is already active, so a request can never be answered `active` by this
   * path unless the owner (or their click) already made that row active.
   */
  function findActiveEquivalent({ programId, granteeSessionId, action, target }) {
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return null;
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT * FROM program_grants WHERE state = 'active' AND program_id = ? AND grantee_session_id = ?
          AND action = ? ORDER BY created_at ASC, id ASC`,
      ).all(String(programId), String(granteeSessionId), String(action));
    } catch {
      // expected: no program_grants table yet — there is no active row to report
      return null;
    }
    return (rows || []).map(toGrantRow).find((row) => row.expiresAtMs > nowValue()
      && Number(row.consumedUses) < Number(row.maxUses) && targetMatches(action, row.target, target)) || null;
  }

  /**
   * The EM REQUESTS. This stores a `pending` row and, when a quote is present and an
   * `ownerEvidence` dep was injected, ATTEMPTS the owner-words attestation beside it.
   * Everything else — including no dep at all, and every reason `attestOwnerWords` can answer — leaves
   * the row `pending` for the owner's click card. No delivery happens here.
   * @throws {ProgramError} `action_invalid`, `not_grantable`, `target_invalid`, `quote_too_long`,
   *   `label_invalid`, `ttl_invalid`, `ttl_too_long`, `max_uses_invalid`, `program_not_found`,
   *   `grantee_not_lane`
   * @returns {Promise<{id:string, state:string, reason?:string, attestation?:object}>}
   */
  async function requestGrant(input = {}) {
    const action = str(input.action);
    if (!ACTIONS.includes(action)) {
      throw new ProgramError('action_invalid', `Unknown grant action: ${action || '(none)'}`, { action, options: [...ACTIONS] });
    }
    // A standing grant exists only for git_push (the one action whose READY set a lane reports).
    const standing = input.standing === true && action === 'git_push' && standingGrantsEnabled();
    const target = validateTarget(action, input.target, { standing });
    const quote = quoteFrom(input.quote);
    // The label the EM showed the owner for this proposal; empty/absent means "unlabelled".
    const label = labelFrom(input.label);
    const ttlMs = ttlFrom(input.ttlMs === undefined ? input.ttl_ms : input.ttlMs, standing);
    const maxUses = maxUsesFrom(input.maxUses === undefined ? input.max_uses : input.maxUses, standing);
    const programId = str(input.programId);
    // A grant must hang off a program that exists — otherwise it is stored under a program nobody
    // can put on a board, and the lane can never be shown "who approved what".
    if (!programExists(programId)) {
      throw new ProgramError('program_not_found', `No program with id ${programId}.`, { programId });
    }
    // Exactly ONE lane TL — unless this is a standing grant, whose grantee is the PROGRAM
    // (any of its TLs). The store needs a non-empty grantee column, so a program-wide grant carries a
    // documented sentinel instead of `null`; lib/program/grants.js is the only reader that interprets
    // it (checkGrant/consumeGrant admit any TL of the program).
    let granteeSessionId = str(input.granteeSessionId);
    if (standing) {
      granteeSessionId = standingGrantee(programId);
    } else {
      const member = membershipRow(granteeSessionId);
      if (!member || member.role !== 'tl' || member.programId !== programId) {
        // The EM is NEVER a grantee ("grantee_session_id (one lane TL)"). Kept as the `grantee_not_lane`
        // refusal, with
        // a `reason`/`hint` so an EM that named itself learns WHY instead of retrying a spelling.
        const emSessionId = str(input.emSessionId);
        throw new ProgramError('grantee_not_lane', `${granteeSessionId || '(none)'} is not a TL of ${programId}.`, {
          granteeSessionId, programId,
          ...(emSessionId && emSessionId === granteeSessionId ? { reason: 'em_not_grantee', hint: EM_NOT_GRANTEE_HINT } : {}),
        });
      }
    }
    const pendingUntil = pendingUntilIso(nowValue()); // While pending, expires_at IS the row's own 24 h window
    const expiresAt = pendingUntil || new Date(nowValue() + ttlMs).toISOString();
    // A repeat request for a grant that is ALREADY active reports that row instead of filing a
    // duplicate. A click on a standing grant followed moments later by the EM's repeat request would
    // otherwise create a second pending row and answer `target_not_named`. This mints
    // no authority — it only reports a row the owner already made active. The PENDING re-attest path
    // below is untouched.
    const emSessionId = str(input.emSessionId);
    const already = findActiveEquivalent({ programId, granteeSessionId, action, target });
    // The answer says whether the live row renews itself, so an EM is not left guessing.
    if (already) return { id: already.id, state: 'active', reason: 'already_active', renewable: isRenewableStanding(already) };
    // re-attest, never duplicate. An equal PENDING row of this EM IS the proposal the owner is
    // answering, so it takes the new quote — and its own created_at/label are what the binding is
    // judged against, never the values of the call that re-states it.
    const existing = findPendingEquivalent({ programId, requestedBy: emSessionId, granteeSessionId, action, target });
    if (existing) {
      // The re-attested row takes the words the EM just restated, so the card shows the quote the
      // EM is acting on (an empty quote leaves the stored one alone). Its own created_at/label are what
      // the binding is judged against, never the values of the call that re-states it.
      if (quote) {
        await store('programGrantSetState', {
          id: existing.id, state: existing.state, quote, fromStates: ['pending'], updatedAt: nowIso(),
        });
      }
      const reattested = await attemptOwnerWords(existing, emSessionId, action, target, quote, { programId, standing });
      return { id: existing.id, ...reattested };
    }
    const cover = !standing && action === 'git_push' ? findActiveEquivalent({ programId, granteeSessionId: standingGrantee(programId), action, target }) : null; // A live standing go covers this push
    if (cover) return { id: cover.id, state: 'active', reason: 'covered_by_standing' };
    const createdAt = nowIso();
    const created = await store('programGrantCreate', {
      programId,
      granteeSessionId,
      requestedBy: emSessionId,
      action,
      targetJson: JSON.stringify(target),
      quote,
      label,
      state: 'pending',
      expiresAt,
      maxUses,
      ttlMs, pendingUntil,
      createdAt,
    }) || {};
    const words = await attemptOwnerWords({ id: created.id, createdAt, label, ttlMs, expiresAt, target }, emSessionId, action, target, quote, {
      programId, standing,
    });
    return { id: created.id, ...words };
  }

  /**
   * The owner clicked Approve on their own card. The route that reaches here has already
   * enforced the auth checks (same-origin fetch metadata + a single-use nonce); this function owns only the state
   * change and the attestation record the lane is shown.
   * @returns {Promise<{ok:boolean, reason?:string}>}
   */
  async function attestOwnerClick(input = {}) {
    const id = str(input.id);
    const row = grantRow(id);
    const d = clickDisposition(row, nowValue()); // missing/already-decided/stale-pending rows answer without a write
    if (d.kind !== 'activate') { if (d.kind === 'expire') await expireNow(row, ['pending']); return d.result; }
    const ownerAuth = input.ownerAuth && typeof input.ownerAuth === 'object' ? input.ownerAuth : {};
    const attestation = {
      kind: 'owner_click',
      at: nowIso(),
      session_id: ownerAuth.sessionId ? String(ownerAuth.sessionId) : null,
      row_ref: ownerAuth.rowRef ? String(ownerAuth.rowRef) : null,
      client: ownerAuth.client ? String(ownerAuth.client) : null,
      // WHO vouched for this click and from which hub. `owner_principal` is always the
      // owner (the gate just proved it); `approver_hub` is the proven/self instance id the gate
      // returned (`ownerAuthOf().approverHub`), or null for a caller that named none.
      owner_principal: 'owner',
      approver_hub: ownerAuth.approverHub ? String(ownerAuth.approverHub) : null,
    };
    const result = await store('programGrantSetState', {
      id, state: 'active', attestationJson: attestation, fromStates: ['pending'], updatedAt: nowIso(), ...activationPatch(row, nowValue(), isStandingTarget(row.target) ? STANDING_DEFAULT_TTL_MS : DEFAULT_TTL_MS),
    }) || {};
    return (Number(result.changes) || 0) > 0 ? { ok: true } : { ok: false, reason: 'not_pending' };
  }

  /**
   * The lane's SubjectAccessReview. Everything the answer needs comes from the row; nothing is
   * taken on the caller's word beyond its OWN session id. One more reason: the session that
   * REQUESTED the grant reads its state read-only (`requester_view_active` for an active row).
   * @returns {Promise<{valid:boolean, reason:string, quote:string|null, said_at:string|null, attestation:object|null}>}
   */
  /** Is this caller the grantee? A standing grant's grantee is the PROGRAM — any TL of it. */
  function callerAdmitted(row, callerSessionId) {
    if (isStandingTarget(row.target)) {
      const member = membershipRow(callerSessionId);
      return Boolean(member) && member.role === 'tl' && member.programId === row.programId;
    }
    return Boolean(callerSessionId) && callerSessionId === row.granteeSessionId;
  }

  async function checkGrant(input = {}) {
    const row = grantRow(str(input.id));
    if (!row) return checkPayload(false, 'grant_not_found', null);
    const callerSessionId = str(input.callerSessionId);
    if (!callerAdmitted(row, callerSessionId)) {
      // The EM that REQUESTED this grant reads its own request's state instead of
      // guessing `not_grantee` — READ-ONLY: never valid, never a spend (the one skipping this branch is
      // the grantee alone). `requester_view_active` says the owner signalled yes and CTM should act.
      if (callerSessionId && callerSessionId === row.requestedBy) {
        return checkPayload(false, row.state === 'active' ? 'requester_view_active' : row.state, row);
      }
      // A stranger learns only that it is not the grantee — never the owner's words.
      return checkPayload(false, 'not_grantee', null);
    }
    if (row.state === 'revoked') return checkPayload(false, 'revoked', row);
    if (row.state === 'consumed') return checkPayload(false, 'consumed', row);
    if (row.state === 'denied') return checkPayload(false, 'denied', row);
    if (row.state === 'pending') return checkPayload(false, 'pending', row);
    if (row.state === 'expired' || nowValue() >= row.expiresAtMs) {
      if (row.state !== 'expired') await expireNow(row);
      return checkPayload(false, 'expired', row);
    }
    if (str(input.action) !== row.action || !targetMatches(row.action, row.target, input.target)) {
      return checkPayload(false, 'target_mismatch', row);
    }
    return checkPayload(true, 'ok', row);
  }

  /**
   * The lane spends its grant. The store's guarded UPDATE is the arbiter, so this is safe under
   * two racing consumes: exactly one reports `ok: true`.
   *
   * A RENEWABLE standing row does not run toward `consumed` — the spend slides
   * its `expires_at` to now + STANDING_RENEW_IDLE_MS and lifts `max_uses`, so its first-window caps
   * never bind. The store is handed the renewal arguments here (the ONE spend path push-guard reaches
   * via lib/api/permissions.js), and the row keeps its state. A non-renewable row is unchanged.
   * @returns {Promise<{ok:boolean, consumed_uses:number, renewed?:boolean, expires_at?:string, reason?:string}>}
   */
  async function consumeGrant(input = {}) {
    const row = grantRow(str(input.id));
    if (!row) return { ok: false, consumed_uses: 0, reason: 'grant_not_found' };
    const callerSessionId = str(input.callerSessionId);
    if (!callerAdmitted(row, callerSessionId)) {
      return { ok: false, consumed_uses: row.consumedUses, reason: 'not_grantee' };
    }
    if (row.state !== 'active') {
      return { ok: false, consumed_uses: row.consumedUses, reason: row.state };
    }
    if (nowValue() >= row.expiresAtMs) {
      await expireNow(row);
      return { ok: false, consumed_uses: row.consumedUses, reason: 'expired' };
    }
    const renew = isRenewableStanding(row);
    const stored = await store('programGrantConsume', {
      id: row.id,
      resultJson: input.result === undefined ? null : input.result,
      updatedAt: nowIso(),
      // Present only for a renewable row, so a non-renewable consume keeps today's args.
      ...(renew ? {
        renewExpiresAt: new Date(nowValue() + STANDING_RENEW_IDLE_MS).toISOString(),
        renewUsesHeadroom: STANDING_DEFAULT_MAX_USES,
      } : {}),
    }) || {};
    return {
      ok: Boolean(stored.ok),
      consumed_uses: Number(stored.consumedUses) || 0,
      // `renewed` is reported for a renewable row (true only on a committed spend); omitted for
      // every other row so its result object is exactly today's.
      ...(renew ? { renewed: Boolean(stored.ok) } : {}),
      ...(renew && stored.ok && stored.expiresAt ? { expires_at: String(stored.expiresAt) } : {}),
      ...(stored.ok ? {} : { reason: 'not_active' }),
    };
  }

  /**
   * Withdraw a grant (the owner card, or the EM on the owner's words). A consumed or denied
   * grant is already decided and is not re-opened.
   * @returns {Promise<{ok:boolean, changes?:number, reason?:string}>}
   */
  async function revokeGrant(input = {}) {
    const row = grantRow(str(input.id));
    if (!row) return { ok: false, reason: 'grant_not_found' };
    if (row.state === 'revoked') return { ok: true, changes: 0 };
    if (row.state === 'consumed' || row.state === 'denied') return { ok: false, reason: row.state };
    const result = await store('programGrantSetState', {
      id: row.id,
      state: 'revoked',
      resultJson: { revoked_by: str(input.by) || null, reason: text(input.reason) || null },
      fromStates: ['pending', 'active', 'expired'],
      updatedAt: nowIso(),
    }) || {};
    return { ok: true, changes: Number(result.changes) || 0 };
  }

  /** The owner denied. Only a `pending` grant can be denied. */
  async function denyGrant(input = {}) {
    const row = grantRow(str(input.id));
    // Symmetric with the approve path — missing / already-denied / pending-past-window rows answer without a write.
    const d = denyDisposition(row, nowValue());
    if (d.kind !== 'deny') { if (d.kind === 'expire') await expireNow(row, ['pending']); return d.result; }
    const result = await store('programGrantSetState', {
      id: row.id,
      state: 'denied',
      // The owner-gate's approver_hub rides the deny record too, when the caller named one.
      resultJson: { denied_by: str(input.by) || null, reason: text(input.reason) || null, ...(input.approverHub ? { approver_hub: String(input.approverHub) } : {}) },
      fromStates: ['pending'],
      updatedAt: nowIso(),
    }) || {};
    return { ok: (Number(result.changes) || 0) > 0, changes: Number(result.changes) || 0 };
  }

  /** The row a route or a board renders, without the caller-session bookkeeping. */
  function readGrant(id) {
    const row = grantRow(str(id));
    // The card read carries the fingerprint, so a client can bind its decide POST
    // to the exact card it saw (the row is null-safe: no row keeps today's null answer).
    return row ? { ...row, fingerprint: grantFingerprint(row) } : row;
  }

  /**
   * The owner's PENDING cards for ONE EM session — the rows that EM asked for
   * (`requested_by`), still awaiting a decision. Keyed by the EM's own session id, so a LANE session
   * can never be handed a card: its id is not any row's `requested_by`. Read-only and never throws; a
   * database with no program tables answers [].
   * @returns {Array<{id,action,target,quote,created_at,expires_at,grantee_session_id,lane_slug,fingerprint}>}
   */
  function listPendingGrants(input = {}) {
    const emSessionId = str(input.emSessionId);
    const db = handle();
    if (!emSessionId || !db || typeof db.prepare !== 'function') return [];
    let rows = [];
    try {
      rows = db.prepare(
        "SELECT * FROM program_grants WHERE state = 'pending' AND requested_by = ? ORDER BY created_at ASC, id ASC",
      ).all(emSessionId);
    } catch {
      // expected: no program tables yet (a database that never ran a program) — no pending cards
      return [];
    }
    return (rows || []).map((row) => {
      const grant = toGrantRow(row);
      if (pendingWindowExpired(grant, nowValue())) { void expireNow(grant, ['pending']); return null; } // Past its own window
      return {
        id: grant.id,
        action: grant.action,
        target: grant.target,
        quote: grant.quote,
        created_at: grant.createdAt,
        expires_at: grant.expiresAt,
        // The pending list carries the card fingerprint, hashed from the SAME
        // stored fields the card read uses (`toGrantRow` now carries `targetJson`).
        fingerprint: grantFingerprint(grant),
        grantee_session_id: grant.granteeSessionId,
        lane_slug: laneSlugOf(db, grant.programId, grant.granteeSessionId),
        // No attestation yet, so `isRenewableStanding` cannot answer — the card asks
        // "if the owner approves this, will it renew on use?" and shows its no-end-date line only on
        // a true here (public/js/core/grant-card.js).
        renews_on_use: renewsOnApproval(grant),
      };
    }).filter(Boolean);
  }

  // Attach the re-attest registry over THIS store (same attemptOwnerWords/readGrant); its
  // one production publication is what the import trigger reaches. The construction lives in the module
  // (attachReattest), so this file grows by one call: the surface plus `reattestPendingForSession`
  // (a direct re-attest) and `reattestTick` (the backstop timer, exposed for a test).
  const surface = attachReattest({
    requestGrant, attestOwnerClick, checkGrant, consumeGrant, revokeGrant, denyGrant, readGrant, listPendingGrants,
    targetMatches: (action, granted, asked) => targetMatches(action, granted, asked), handle, nowIso,
  }, {
    store, db: handle, now: nowValue, toGrantRow, attemptOwnerWords, readGrant,
    ensureTranscriptFresh: deps.ensureTranscriptFresh, routeGrantIssued: deps.routeGrantIssued,
    ownerWordsWindowMs: OWNER_WORDS_WINDOW_MS,
  });
  reattest = surface.reattestTick; // the registry the miss branch stamps through
  return surface;
}

/**
 * The grants surface for a caller that holds a db MODULE (the server's `S.dbModule`), the way
 * lib/api/programs.js does: the write goes through the module's single owner mutation, the read
 * through the 'programs' (core) handle lib/program/membership.js#resolveProgramDb resolves. Never
 * throws on a module without program plumbing — the caller gets null and skips.
 * @returns {object|null}
 */
function createGrantsForDbModule(dbModule, options = {}) {
  if (!dbModule || typeof dbModule !== 'object') return null;
  const store = (op, args) => {
    if (typeof dbModule.programStoreMutate === 'function') return dbModule.programStoreMutate(op, args);
    if (typeof dbModule.runDbOwnerMutationAction === 'function') {
      return dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
    }
    throw Object.assign(new Error('program/grants: no program store is configured'), { code: 'store_unavailable' });
  };
  return createGrants({
    store,
    db: () => resolveProgramDb({ dbModule }),
    now: options.now,
    // The owner-words seam, carried through from the caller (lib/api/programs.js builds it).
    ownerEvidence: options.ownerEvidence,
    ensureTranscriptFresh: options.ensureTranscriptFresh, // The re-attest tick's read-your-writes seam
    routeGrantIssued: options.routeGrantIssued, // The re-attested activation delivery
  });
}

module.exports = {
  createGrants,
  createGrantsForDbModule,
  attestOwnerWords,
  // The ONE owner-words match, shared
  // with lib/program/owner-questions.js so both callers accept a quote on the same rule.
  matchOwnerWordsRow,
  wholeWordRe, // The ONE whole-word boundary rule, reused by lib/session-create/delegate-override-basis.js.
  normalizeQuoteText,
  quoteNamesTarget,
  submissionTextHash,
  EM_NOT_GRANTEE_HINT,
  targetMatches,
  normalizeRemoteUrl,
  // Remote aliases: the pure config parser, and the reader that feeds it the charter repos' config.
  remoteNamesForUrl,
  readGitConfigText,
  validateTarget,
  toGrantRow,
  ACTIONS,
  OWNER_WORDS_WINDOW_MS,
  // Echo rule: exported so the tests can pin the skew the "a later submission is an echo" rule uses.
  ECHO_SKEW_MS,
  DEFAULT_TTL_MS,
  MAX_TTL_MS,
  MAX_QUOTE_CHARS,
  MAX_MAX_USES,
  // The go-binding and standing surface.
  quoteBindsReady,
  standingPhrase,
  actionVerbPresent,
  standingGrantee,
  isStandingTarget,
  goBindingEnabled,
  standingGrantsEnabled,
  GO_BINDING_FLAG,
  STANDING_GRANTS_FLAG,
  STANDING_DEFAULT_TTL_MS,
  STANDING_MAX_TTL_MS,
  STANDING_DEFAULT_MAX_USES,
  STANDING_MAX_MAX_USES,
  STANDING_PHRASES,
  // The renewal surface,
  // re-exported from the leaf lib/program/standing-renewal.js (which adds `renewsOnApproval`).
  isRenewableStanding,
  renewsOnApproval,
  openEndedPhrase,
  phraseInText,
  standingRenewalEnabled,
  STANDING_RENEWAL_FLAG,
  STANDING_RENEW_IDLE_MS,
  OPEN_ENDED_PHRASES,
  ACTION_VERBS,
  // The proposal binding — a pending grant is the proposal the owner's go binds to.
  quoteBindsProposal,
  proposalBindingEnabled,
  PROPOSAL_BINDING_FLAG,
  GO_WORDS,
  STEP_REF_RE,
  MAX_UNNUMBERED_PROPOSALS,
  MAX_LABEL_CHARS,
};
