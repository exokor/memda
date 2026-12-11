'use strict';

// The TYPED POPULATION DATA POLICY — the ONE pure decision a receiver makes
// BEFORE it binds an origin, writes owner data or acknowledges a sequence, plus the whole-page guard
// that runs after it.
//
// WHAT THIS MODULE IS NOT. No sender, no route, no handler, no storage, no auth wall, no DB, no
// clock, no timer, no ledger, no vector/roster enumeration, no copy, no ACK, no HWM advance and no
// role/responsibility migration. It imports NO facade (lib/population-configuration.js,
// lib/hub-role*.js) and holds no global state: every input arrives as an argument and every output is
// a fresh object whose fields are strings, so nothing a caller holds can be mutated by this module
// and nothing this module returns aliases a caller's object.
//
// DEPENDENCY LEAF. It reuses the two existing pure contracts and invents no second notion of them:
//   * lib/population-contract.js — `validateAssignment` (strict copy, 1..2 DISTINCT roots, primary
//     first, no whitespace in an id) and `assignmentDigest` (exact SHA-256 of the canonical JSON);
//   * lib/replica-authority.js — `authenticatedSource` (`req.ctmAuth.peerInstanceId`, and only when
//     the auth wall authenticated the caller), `readResponsibilities` + the memory-home row rule, and
//     `isValidHomeClaim` (the Memda brain home rule: 1..160 chars, no SURROUNDING whitespace,
//     INTERNAL spaces legal).
//
// THE FOUR TESTS EVERY DECISION HERE PASSES.
//   1. ABSENT vs PRESENT-BUT-INVALID. A truly unconfigured receiver (no assignment
//      at all) stays on the LEGACY compatibility path, so an old peer keeps working. An assignment
//      that is PRESENT and invalid — malformed, three roots, duplicate roots, a non-positive
//      revision, a pool id this machine does not hold, an unusable self id, a digest that is not
//      exactly its own — is a NAMED 409 `population_setup_required`. It is NEVER read as legacy: the
//      legacy path must not become the way a divergent configuration gets served.
//   2. STRICT ORIGINAL VALUES. Ids are 1..160 chars with no whitespace at all; configured traffic
//      MUST declare the assignment digest and it is compared byte-for-byte (missing, `'AB…'`,
//      truncated, padded, a Buffer, a number — all refused before any body, never normalized); the
//      scope and the domain are closed vocabularies; an own-origin source must be an EXACTLY `true`
//      `sourceAdmitted` (a truthy `1`, `'true'`, `{}` is not an admission); a session/owner/read
//      principal with no peer identity is refused for every configured path.
//   3. NO RETROACTIVE AUTHORITY. A header selects the typed protocol; it is never an identity and
//      never an owner permission. Neither a role field nor the scope header authorizes data or a
//      memory home: the assignment, the runtime admission/ACK facts, the memory-home row and the
//      batch itself must each agree. A REPLICA is admitted by the exact primary identity plus the
//      runtime's CURRENT verified primary acknowledgement — never by the incoming-interest admission
//      map, which an offline leaf (not a coordinator) legitimately has empty.
//   4. NO FILTER-AND-ACK. A page is accepted as a WHOLE or refused as a whole. Nothing here filters
//      out a foreign entry and advances a cursor or continuity past it, and nothing returns a copy of
//      a request body: the safe summary names only the mode, the bound origin and a count. And there
//      are NO hooks at all — binding, writing and ACKing are the CALLER's steps after an `ok: true`,
//      so a refusal cannot have a side effect this module forgot to await.
//
// TWO ORIGIN NAMESPACES, NEVER ONE. Only the `brain` domain
// carries the OPAQUE native Memda home id (`isValidHomeClaim`: 1..160 chars, no SURROUNDING
// whitespace, INTERNAL spaces legal). `conversation` — like the legacy CTM outbox `legacy` domain —
// carries the CTM machine identity: `/^\S{1,160}$/` on the original value, and for an own-origin
// upload that identity must BE the authenticated caller (`decision.sourceInstanceId`). A padded or
// foreign CTM id is never normalized into, or accepted as, the caller's own origin, and a replica's
// conversation source must be exactly the assignment's primary. The memory-home RESPONSIBILITY fence
// (`_isMemoryDomain`) is a different question and still covers BOTH memory domains, brain and
// conversation.

const {
  validateAssignment,
  assignmentDigest,
  storedAssignmentDigest,
} = require('./population-contract');
const {
  authenticatedSource,
  readResponsibilities,
  isValidHomeClaim,
} = require('./replica-authority');

// The typed protocol's two headers. `X-CTM-Population-Scope` selects WHICH typed
// contract the sender is speaking; `X-CTM-Population-Assignment` names the assignment identity the
// sender believes is pinned. Neither is an identity and neither is an owner permission.
const HEADER_SCOPE = 'X-CTM-Population-Scope';
const HEADER_ASSIGNMENT = 'X-CTM-Population-Assignment';
// The FENCING TOKEN the sender believes is pinned — the DECIMAL string of the
// assignment's positive safe-integer revision. Compared as a NUMBER before any digest, so a sender
// behind this machine's assignment is told where the population moved instead of being served, and a
// sender ahead of it is told the receiver is older. An absent/empty header is a LEGACY sender and
// keeps the digest-only contract.
const HEADER_REVISION = 'X-CTM-Population-Revision';

// The CLOSED scope vocabulary: this box's own origin rows, or a replica of another box's rows.
const SCOPES = Object.freeze(['own-origin', 'replica']);
// The CLOSED domain vocabulary: the shared brain, the conversation/history domain, and the legacy
// CTM outbox data (which is CTM data, not memory-home data).
const DOMAINS = Object.freeze(['brain', 'conversation', 'legacy']);
// The PERSISTED vocabulary (machine_self.history_mode). `existing` is a legacy ROW VALUE and is
// deliberately not an effective mode: a newly configured population is on-demand.
const HISTORY_MODES = Object.freeze(['existing', 'on-demand', 'offline']);

const MODE_LEGACY = 'legacy';
const MODE_OWN_ORIGIN = 'own-origin';
const MODE_REPLICA = 'replica';
const MODES = Object.freeze([MODE_LEGACY, MODE_OWN_ORIGIN, MODE_REPLICA]);

// The one batch bound: an own-origin page bigger than this is refused outright — never truncated,
// never filtered, never partially applied.
const MAX_BATCH_ENTRIES = 2000;
// Non-empty, at most 160 chars, and no whitespace at all — the CTM machine-identity rule that
// lib/population-contract.js and lib/replica-authority.js already enforce. A brain-side home claim
// uses the LOOSER rule (isValidHomeClaim: internal spaces legal, surrounding whitespace refused).
const MAX_ID_RE = /^\S{1,160}$/;
// The ONE digest shape this protocol speaks: the SHA-256 hex lib/population-contract.js produces.
// An uppercase, truncated, padded or non-string value is not a near match — it is not a digest.
const DIGEST_RE = /^[0-9a-f]{64}$/;
// The ONE revision shape this protocol speaks: the CANONICAL decimal of a positive safe integer. `'05'`,
// `'1.5'`, `'-1'`, `'x'`, `'1e3'` and `' 5'` are not near misses — they are not revisions at all.
const REVISION_RE = /^[1-9][0-9]*$/;

// The business code -> HTTP status map for this family (mirrors lib/population-runtime.js's table,
// so a refusal that crossed a boundary without its status still answers 400/401/403/409/413). Every
// code here is CLOSED: a refusal is always one of these names, never an invented string.
const BUSINESS_STATUS = Object.freeze({
  population_digest_required: 400,
  population_digest_invalid: 400,
  population_revision_invalid: 400,
  population_scope_required: 400,
  population_scope_invalid: 400,
  population_domain_required: 400,
  population_domain_invalid: 400,
  population_domain_mismatch: 400,
  population_mode_invalid: 400,
  population_role_invalid: 400,
  population_source_invalid: 400,
  population_source_self: 400,
  population_body_invalid: 400,
  population_batch_invalid: 400,
  population_peer_required: 401,
  population_source_unknown: 403,
  population_replica_source_invalid: 403,
  population_setup_required: 409,
  population_assignment_mismatch: 409,
  // The two revision-fencing answers (same names lib/population-contract.js already declares).
  // They are repeated here because `statusForCode` reads THIS table only, so a refusal must carry its
  // 409 through this module rather than degrade to 500.
  population_moved: 409,
  population_assignment_newer: 409,
  population_role_unavailable: 409,
  population_primary_ack_required: 409,
  history_on_demand: 409,
  memory_home_required: 409,
  memory_home_migration_required: 409,
  population_origin_mismatch: 409,
  population_batch_too_large: 413,
});

function statusForCode(code) {
  return BUSINESS_STATUS[String(code || '')] || 0;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The fixed decision shape: seven named fields plus the domain the caller declared. */
function _ok(mode, fields = {}) {
  return {
    ok: true,
    status: 200,
    code: null,
    mode,
    domain: fields.domain === undefined ? null : fields.domain,
    sourceInstanceId: typeof fields.sourceInstanceId === 'string' ? fields.sourceInstanceId : '',
    primaryInstanceId: typeof fields.primaryInstanceId === 'string' ? fields.primaryInstanceId : '',
    standbyInstanceId: typeof fields.standbyInstanceId === 'string' ? fields.standbyInstanceId : '',
  };
}

/**
 * A refusal: the SAME seven-field shape (so a caller reads `ok`/`code` uniformly) with `mode: null`
 * and no body, no secret, no actor/URL echo. The ids are this machine's own pinned configuration,
 * never a caller-supplied string. ONE optional field is added: `assignmentRevision`, the revision
 * the refusing receiver holds (`population_moved` / `population_assignment_newer`) — a safe integer,
 * or `null` on every refusal that is not a revision answer. It is never a caller-supplied value.
 */
function _refuse(code, fields = {}) {
  return {
    ok: false,
    status: statusForCode(code) || 500,
    code,
    mode: null,
    domain: fields.domain === undefined ? null : fields.domain,
    sourceInstanceId: typeof fields.sourceInstanceId === 'string' ? fields.sourceInstanceId : '',
    primaryInstanceId: typeof fields.primaryInstanceId === 'string' ? fields.primaryInstanceId : '',
    standbyInstanceId: typeof fields.standbyInstanceId === 'string' ? fields.standbyInstanceId : '',
    assignmentRevision: Number.isSafeInteger(fields.assignmentRevision) ? fields.assignmentRevision : null,
  };
}

/** The safe batch summary (never a body, never a caller string that failed validation). */
function _batchOk(mode, fields) {
  return {
    ok: true,
    status: 200,
    code: null,
    mode,
    domain: fields.domain,
    sourceOriginId: fields.sourceOriginId === undefined ? null : fields.sourceOriginId,
    entryCount: fields.entryCount === undefined ? null : fields.entryCount,
  };
}

function _batchRefuse(code, domain) {
  return {
    ok: false,
    status: statusForCode(code) || 500,
    code,
    mode: null,
    domain: domain === undefined ? null : domain,
    sourceOriginId: null,
    entryCount: null,
  };
}

/**
 * The EFFECTIVE history mode. `offline` is an explicit opt-in and needs
 * BOTH the exact persisted value and a configured role; everything else — unset, a legacy `existing`
 * row, a wrong-cased or padded string, a boolean, a malformed role — is `on-demand`, the default a
 * newly configured population gets. `role.enabled` is deliberately NOT read: the hub role and the
 * data choice are independent, so a box never becomes a bulk replica by being enabled and never
 * stops being one by being disabled.
 */
function effectiveHistoryMode(role) {
  if (!isPlainObject(role)) return 'on-demand';
  if (role.configured !== true) return 'on-demand';
  return role.historyMode === 'offline' ? 'offline' : 'on-demand';
}

/**
 * The role SHAPE check. Absent/unset is the unconfigured default; a PRESENT field whose original type
 * is not the closed one is malformed and is refused (never coerced into `offline`).
 */
function _roleCheckOk(role) {
  if (role === undefined || role === null) return true;
  if (!isPlainObject(role)) return false;
  if (role.configured !== undefined && typeof role.configured !== 'boolean') return false;
  const mode = role.historyMode;
  if (mode !== undefined && mode !== null) {
    if (typeof mode !== 'string' || !HISTORY_MODES.includes(mode)) return false;
  }
  return true;
}

/**
 * The TARGET-owned memory-home fence: for the memory domains the row must exist and
 * name the assignment's PRIMARY coordinator. A missing/invalid row is `memory_home_required`; a row
 * naming another machine is `memory_home_migration_required` (changing a non-empty home is an owner
 * migration, never a receiver's guess). The row is read through lib/replica-authority.js's normalizer,
 * so a padded id or a non-positive revision reads as NO row — fail closed. CTM data (domain
 * `legacy`) is not memory-home data and is not fenced here.
 */
function _memoryHomeFence(responsibilities, primaryInstanceId) {
  const row = readResponsibilities(responsibilities)['memory-home'];
  if (!row) return { ok: false, code: 'memory_home_required' };
  if (row.assigneeInstanceId !== primaryInstanceId) return { ok: false, code: 'memory_home_migration_required' };
  return { ok: true, assigneeInstanceId: row.assigneeInstanceId };
}

function _isMemoryDomain(domain) {
  return domain === 'brain' || domain === 'conversation';
}

/** The closed DOMAIN vocabulary, on the ORIGINAL value (never a coerced or case-folded one). */
function isDomain(value) {
  return typeof value === 'string' && DOMAINS.includes(value);
}

/**
 * A CTM-namespace machine identity: 1..160 chars, no whitespace at all, on the ORIGINAL value.
 * conversation and legacy pages carry CTM ids; only `brain` carries the OPAQUE native Memda home id
 * (`isValidHomeClaim`, internal spaces legal).
 */
function isStrictId(value) {
  return typeof value === 'string' && MAX_ID_RE.test(value);
}

/**
 * THE decision. Pure, O(1) in configuration (at most two roots are ever read, never a roster) and
 * silent about anything it was not handed.
 *
 * `assignment` — the pinned `{poolId, authorityId, revision, coordinatorIds}` (or absent = legacy).
 * `poolId`/`selfInstanceId` — this machine's own values, resolved by the caller per call.
 * `role` — the local hub-role view (`{configured, enabled, historyMode, ...}`).
 * `responsibilities` — the target's responsibility rows (object, accessor or undefined).
 * `ctmAuth` — the AUTHENTICATED caller (`{authenticated, peerInstanceId}`); a body actor field is
 *   never read here.
 * `assignmentDigest` — the digest the sender claims (the assignment header's value). REQUIRED on
 *   every configured path and compared with this machine's own computed digest byte for byte: a
 *   missing/non-string/malformed value is refused, and so is any other assignment's digest.
 * `assignmentDigestNow` — this machine's OWN
 *   AUTHORITY digest, as the population configuration view carried it (computed over the authority ids
 *   a local re-key never touches). When it is a non-empty string it IS the value the sender's claim is
 *   compared against; absent (an older caller) the policy falls back to hashing the `assignment` above.
 * `assignmentRevision` — the RAW revision header value (string or undefined). ABSENT/empty is a
 *   LEGACY sender and keeps the digest-only contract; PRESENT it must be the canonical decimal of a
 *   positive safe integer and is compared as a NUMBER BEFORE the digest. Below this machine's
 *   revision is `population_moved` (with the primary to move to); above it is
 *   `population_assignment_newer`. A malformed value is `population_revision_invalid`.
 * `fence` — `null`, or the ACTIVE switch fence view `{switchId, targetId, finalRevision, reason}`.
 *   While `reason === 'switch'` and this machine is the assignment's primary, an OWN-ORIGIN request
 *   is answered `population_moved` naming `targetId`/`finalRevision`. Replica scope is untouched.
 * `scope` — `own-origin` | `replica` (the scope header), REQUIRED on every configured path.
 * `sourceAdmitted` / `primaryAcknowledged` — facts supplied by the real runtime: the
 *   caller is a currently admitted source (own-origin only) / the assigned primary is currently
 *   acknowledged (replica only). Each must be the exact boolean `true`; this module never assumes
 *   either, and replica admission never consults the incoming-interest admission map.
 */
function classifyIncoming(input = {}) {
  const wanted = isPlainObject(input) ? input : {};

  // (1) The closed vocabularies, validated on their ORIGINAL values. An unknown/typed-wrong scope or
  // domain is refused (never coerced, never case-folded), and neither is ever treated as its default.
  const rawScope = wanted.scope;
  let scope = null;
  if (rawScope !== undefined && rawScope !== null) {
    if (typeof rawScope !== 'string' || !SCOPES.includes(rawScope)) return _refuse('population_scope_invalid');
    scope = rawScope;
  }
  const rawDomain = wanted.domain;
  let domain = null;
  if (rawDomain !== undefined && rawDomain !== null) {
    if (typeof rawDomain !== 'string' || !DOMAINS.includes(rawDomain)) return _refuse('population_domain_invalid');
    domain = rawDomain;
  }
  // (2) The role shape: a malformed PRESENT role is refused, and never reads as `offline`.
  if (!_roleCheckOk(wanted.role)) return _refuse('population_role_invalid', { domain });

  // (3) ABSENT vs PRESENT-BUT-INVALID. Only a truly unconfigured receiver keeps the legacy path.
  const rawAssignment = wanted.assignment;
  let assignment = null;
  if (rawAssignment !== undefined && rawAssignment !== null) {
    try { assignment = validateAssignment(rawAssignment); } catch { assignment = null; } // expected: a malformed assignment is setup-required, never legacy
    if (!assignment) return _refuse('population_setup_required', { domain });
  }
  if (!assignment) {
    // The legacy compatibility path: an old peer's body is preserved and validated by the
    // integration owner. No peer identity, admission or ACK is required here — and no typed mode,
    // memory-home or history claim is made on its behalf.
    return _ok(MODE_LEGACY, { domain: null });
  }

  const primaryInstanceId = assignment.coordinatorIds[0];
  const standbyInstanceId = assignment.coordinatorIds.length > 1 ? assignment.coordinatorIds[1] : '';
  const ids = { domain, primaryInstanceId, standbyInstanceId };

  // (4) This machine's own pool and identity, on their original values. A pool this box does not hold
  // (or a missing/unusable one) is setup-required: it cannot admit a population it is not part of.
  const poolId = wanted.poolId;
  if (typeof poolId !== 'string' || !MAX_ID_RE.test(poolId) || poolId !== assignment.poolId) {
    return _refuse('population_setup_required', ids);
  }
  const selfInstanceId = wanted.selfInstanceId;
  if (typeof selfInstanceId !== 'string' || !MAX_ID_RE.test(selfInstanceId)) {
    return _refuse('population_setup_required', ids);
  }

  // (4b) THE ASSIGNMENT REVISION — the fencing token, judged BEFORE any digest. An
  // ABSENT or EMPTY header is a LEGACY sender: rules (4c)-(4e) below are skipped for it and it falls
  // through to the unchanged digest compare, so an old peer is never locked out by a header it does
  // not know. A PRESENT value that is not the canonical decimal of a positive safe integer is
  // MALFORMED and is refused rather than ignored — silently ignoring it would let a sender believe it
  // is fenced when it is not, which is the one outcome fencing exists to prevent.
  const rawRevision = wanted.assignmentRevision;
  if (rawRevision !== undefined && rawRevision !== null && rawRevision !== '') {
    if (typeof rawRevision !== 'string' || !REVISION_RE.test(rawRevision)) {
      return _refuse('population_revision_invalid', ids);
    }
    const wantedRevision = Number(rawRevision);
    if (!Number.isSafeInteger(wantedRevision) || wantedRevision < 1) {
      return _refuse('population_revision_invalid', ids);
    }
    // (4c) A sender BEHIND this machine's assignment is told where the population moved — never
    // served here, and never handed a bare 409 with nothing to act on.
    if (wantedRevision < assignment.revision) {
      return _refuse('population_moved', { ...ids, assignmentRevision: assignment.revision });
    }
    // (4d) A sender AHEAD of it is told this receiver is older. It is not "close enough" and it is
    // not served: a receiver never accepts an assignment it cannot name.
    if (wantedRevision > assignment.revision) {
      return _refuse('population_assignment_newer', { ...ids, assignmentRevision: assignment.revision });
    }
  }

  // (4e) THE ACTIVE SWITCH FENCE. While a `switch` fence is active ON THIS MACHINE and
  // this machine is the assignment's primary, an OWN-ORIGIN request is answered with the move rather
  // than served: an old primary must not accept pages for a population it is handing over. Any
  // reason other than 'switch' (a 'superseded' fence) is a different question and is not applied
  // here. REPLICA scope is deliberately UNTOUCHED — the fenced old primary is the SENDER of replica
  // pages and its outbound feed must keep running until the orchestrator sees coverage. This rule
  // applies to a legacy sender too: the fence is about THIS machine, not about the sender's headers.
  const activeFence = wanted.fence;
  if (isPlainObject(activeFence) && activeFence.reason === 'switch' && scope === MODE_OWN_ORIGIN
    && selfInstanceId === primaryInstanceId) {
    return _refuse('population_moved', {
      ...ids,
      primaryInstanceId: typeof activeFence.targetId === 'string' ? activeFence.targetId : '',
      assignmentRevision: activeFence.finalRevision,
    });
  }

  // (5) The assignment identity the sender claims (the assignment header's value). Configured
  // traffic MUST declare it, and it is compared EXACTLY — no trim, no case fold, no String(), no
  // truncation-to-length, no near match. Missing, a non-string, or anything that is not this family's
  // digest shape is refused BEFORE any body is read, so a sender can never reach the batch guard by
  // omitting (or malforming) the identity it is claiming.
  const wantedDigest = wanted.assignmentDigest;
  if (wantedDigest === undefined || wantedDigest === null) return _refuse('population_digest_required', ids);
  if (typeof wantedDigest !== 'string' || !DIGEST_RE.test(wantedDigest)) return _refuse('population_digest_invalid', ids);
  // Compare against the AUTHORITY digest this machine's configuration view carried
  // (over the ids a local re-key never touches); an older caller without one falls back to hashing.
  const assignmentDigestNow = storedAssignmentDigest({ assignment, digest: wanted.assignmentDigestNow });
  if (wantedDigest !== assignmentDigestNow) return _refuse('population_assignment_mismatch', ids);

  // (6) Configured traffic speaks the typed protocol. The header selects the protocol only; it grants
  // nothing, and it is required here because a configured receiver must know which contract it is
  // being asked to run before it looks at a body.
  if (!scope) return _refuse('population_scope_required', ids);
  if (!domain) return _refuse('population_domain_required', ids);

  // (7) The caller's AUTHENTICATED identity — never a body actor, a query field or a header. An
  // unauthenticated principal (a loopback owner, a read-only session) has no peer identity and is
  // refused; an authenticated one whose id is not a strict machine id is refused too.
  const ctmAuth = wanted.ctmAuth;
  const authedPeer = authenticatedSource(ctmAuth);
  if (!authedPeer) {
    const authenticated = isPlainObject(ctmAuth) && ctmAuth.authenticated === true;
    return _refuse(authenticated ? 'population_source_invalid' : 'population_peer_required', ids);
  }
  const sourceInstanceId = authedPeer;
  const withSource = { ...ids, sourceInstanceId };
  if (sourceInstanceId === selfInstanceId) return _refuse('population_source_self', withSource);

  if (scope === MODE_OWN_ORIGIN) {
    // Only the assignment's PRIMARY accepts an own-origin upload, and only from an OTHER machine that
    // the runtime currently admits. A standby or a leaf refuses even when its role allows offline
    // history: role alone never authorizes data.
    if (selfInstanceId !== primaryInstanceId) return _refuse('population_role_unavailable', withSource);
    if (wanted.sourceAdmitted !== true) return _refuse('population_source_unknown', withSource);
    // The memory domains additionally require the target-owned home row to name this primary. CTM
    // data (domain `legacy`) is separately acceptable without a memory-home assignment.
    if (_isMemoryDomain(domain)) {
      const fence = _memoryHomeFence(wanted.responsibilities, primaryInstanceId);
      if (!fence.ok) return _refuse(fence.code, withSource);
    }
    return _ok(MODE_OWN_ORIGIN, withSource);
  }

  // scope === 'replica'.
  // A primary maintains no replica of itself: there are no shared full-feed cycles.
  if (selfInstanceId === primaryInstanceId) return _refuse('population_role_unavailable', withSource);
  // The target is either the assignment's EXPLICIT standby, or a machine that explicitly opted into
  // offline history. Anything else is on-demand: 409 BEFORE any body is looked at, whatever the role
  // is otherwise set to.
  const isStandby = !!standbyInstanceId && selfInstanceId === standbyInstanceId;
  const offlineOptIn = effectiveHistoryMode(wanted.role) === 'offline';
  if (!isStandby && !offlineOptIn) return _refuse('history_on_demand', withSource);
  // Replica eligibility is the EXACT primary identity plus the runtime's CURRENT verified
  // acknowledgement of that primary — never `sourceAdmitted`: an offline leaf is not a coordinator,
  // so the incoming-interest admission map (and its `isAdmittedPeer(primary)`) is empty for it, and
  // requiring it here would make every legitimate offline replica impossible. A standby or any other
  // source is never a replica source, and nothing falls back to "some unknown source is fine".
  if (sourceInstanceId !== primaryInstanceId) return _refuse('population_replica_source_invalid', withSource);
  if (wanted.primaryAcknowledged !== true) return _refuse('population_primary_ack_required', withSource);
  // The memory-home fence is the same one: replicating the memory domains onto a standby never moves
  // the home.
  if (_isMemoryDomain(domain)) {
    const fence = _memoryHomeFence(wanted.responsibilities, primaryInstanceId);
    if (!fence.ok) return _refuse(fence.code, withSource);
  }
  return _ok(MODE_REPLICA, withSource);
}

/**
 * The WHOLE-PAGE guard, run after a positive decision and BEFORE any bind, owner write or ACK. It
 * reads the batch exactly once, mutates nothing (not the decision, not the body, not an entry) and
 * returns a safe summary — never a copy of the body.
 *
 *   * a non-ok decision is returned UNCHANGED (this function never upgrades a refusal);
 *   * `legacy` — the old body is preserved UNTOUCHED for the integration owner to validate;
 *   * `replica` — a typed object with an `entries` array is required, and NOTHING inside the entries
 *     is judged here: domain-level validation belongs to the native apply step, so this guard
 *     neither filters an entry nor pretends to have ACKed one. A `conversation` replica additionally
 *     names its source in the CTM namespace, so that source must be the assignment's primary;
 *   * `own-origin` — the page's declared origin must be a valid origin, must be the page's response
 *     origin, and EVERY entry must agree with it. A mixed page (one foreign or malformed entry
 *     among valid ones) is refused as a whole: nothing is filtered out and no continuity/cursor is
 *     advanced past it. The namespace follows the DOMAIN: `brain` names the opaque native home
 *     (internal spaces legal, surrounding whitespace refused), while `conversation` and `legacy`
 *     name a strict CTM machine id that must equal the AUTHENTICATED caller — for `conversation`,
 *     whose entries also carry a CTM `origin`, every entry and every origin alias must agree. An
 *     empty page is valid and seeds nothing.
 *
 * THIS FUNCTION HAS NO HOOKS, NO CALLBACKS AND NO ASYNC WORK. It returns a value and nothing else:
 * binding the origin, writing a row and sending an ACK are the CALLER's steps, taken only when this
 * guard returned `ok: true`. There is deliberately no `onAccepted`-style side effect to forget to
 * await, and a refusal therefore has exactly zero effects on the receiver.
 *
 * `options.domain` may repeat the decision's domain; a DIFFERENT value is refused rather than
 * silently switching the contract being validated (a caller must not be able to re-label a decision
 * from one domain into another on its way to the guard).
 */
function inspectIncomingBatch(decision, options = {}) {
  if (!decision || decision.ok !== true) return decision;
  const opts = isPlainObject(options) ? options : {};
  const mode = MODES.includes(decision.mode) ? decision.mode : null;
  if (!mode) return _batchRefuse('population_mode_invalid', null);
  const suppliedDomain = opts.domain === undefined || opts.domain === null ? null : opts.domain;
  const declaredDomain = decision.domain === undefined || decision.domain === null ? null : decision.domain;
  // The VOCABULARY is checked before the two are compared: a value that is not a domain at all reads
  // `..._invalid` whether it was supplied by the call or carried by the decision, and only two KNOWN
  // but different domains read `..._mismatch`.
  if (suppliedDomain !== null && !isDomain(suppliedDomain)) return _batchRefuse('population_domain_invalid', null);
  if (declaredDomain !== null && !isDomain(declaredDomain)) return _batchRefuse('population_domain_invalid', null);
  if (suppliedDomain !== null && declaredDomain !== null && suppliedDomain !== declaredDomain) {
    return _batchRefuse('population_domain_mismatch', null);
  }
  const domain = suppliedDomain === null ? declaredDomain : suppliedDomain;
  if (mode === MODE_LEGACY) {
    // Preserved for the integration owner: this module does not look at, validate or echo the body.
    return _batchOk(MODE_LEGACY, { domain, sourceOriginId: null, entryCount: null });
  }
  if (!domain) return _batchRefuse('population_domain_required', null);

  const body = opts.body;
  if (!isPlainObject(body)) return _batchRefuse('population_body_invalid', domain);
  if (!Array.isArray(body.entries)) return _batchRefuse('population_batch_invalid', domain);

  if (mode === MODE_REPLICA) {
    // Shape and NAMESPACE only: a page's rows are the native apply step's contract, so a brain
    // replica's multi-origin rows are never re-filtered here.
    if (body.entries.length > MAX_BATCH_ENTRIES) return _batchRefuse('population_batch_too_large', domain);
    if (domain === 'conversation') {
      // conversation is CTM-namespace data: its declared source is a strict machine id and must BE
      // the assignment's primary — the same identity and the same namespace the receiver binds.
      const declaredSource = body.sourceInstanceId;
      const primaryInstanceId = typeof decision.primaryInstanceId === 'string' ? decision.primaryInstanceId : '';
      if (!isStrictId(declaredSource) || declaredSource !== primaryInstanceId) {
        return _batchRefuse('population_origin_mismatch', domain);
      }
    }
    return _batchOk(MODE_REPLICA, { domain, sourceOriginId: null, entryCount: body.entries.length });
  }

  // mode === 'own-origin'.
  const authSource = typeof decision.sourceInstanceId === 'string' ? decision.sourceInstanceId : '';
  const declared = body.sourceInstanceId;
  if (domain === 'brain') {
    // NATIVE brain namespace (brain origin is the OPAQUE native brain id, and
    // ONLY here). 1..160 chars, no SURROUNDING whitespace, INTERNAL spaces legal, and the page's
    // response origin is the same string, exactly.
    if (!isValidHomeClaim(declared)) return _batchRefuse('population_origin_mismatch', domain);
    if (body.responseOriginInstanceId !== declared) return _batchRefuse('population_origin_mismatch', domain);
  } else if (domain === 'conversation') {
    // CTM namespace: the origin IS the authenticated caller's machine id on its ORIGINAL value (a
    // padded or foreign CTM id is never normalized into, or accepted as, this caller's origin), and
    // the producer always supplies the response origin, which must be that same string.
    if (!isStrictId(declared) || declared !== authSource) return _batchRefuse('population_origin_mismatch', domain);
    if (body.responseOriginInstanceId !== declared) return _batchRefuse('population_origin_mismatch', domain);
  } else {
    // legacy: the existing CTM rule, UNCHANGED (the separate history driver does not take its birth
    // origin from this guard) — a strict id equal to the authenticated caller, with the response
    // origin optional on the old pages.
    if (!isStrictId(declared) || declared !== authSource) {
      return _batchRefuse('population_origin_mismatch', domain);
    }
    if (body.responseOriginInstanceId !== undefined && body.responseOriginInstanceId !== declared) {
      return _batchRefuse('population_origin_mismatch', domain);
    }
  }
  const sourceOriginId = declared;
  if (body.entries.length > MAX_BATCH_ENTRIES) return _batchRefuse('population_batch_too_large', domain);
  for (const entry of body.entries) {
    if (!isPlainObject(entry)) return _batchRefuse('population_origin_mismatch', domain);
    if (domain === 'brain') {
      if (entry.origin !== sourceOriginId) return _batchRefuse('population_origin_mismatch', domain);
      continue;
    }
    // conversation carries a CTM id in `origin` as well as in the aliases; legacy keeps its existing
    // alias-only rule. EITHER way nothing foreign is filtered out and nothing is ACKed past it.
    if (domain === 'conversation' && entry.origin !== sourceOriginId) {
      return _batchRefuse('population_origin_mismatch', domain);
    }
    if (entry.sourceInstanceId !== undefined && entry.sourceInstanceId !== sourceOriginId) {
      return _batchRefuse('population_origin_mismatch', domain);
    }
    if (entry.source_instance_id !== undefined && entry.source_instance_id !== sourceOriginId) {
      return _batchRefuse('population_origin_mismatch', domain);
    }
    if (entry.originInstanceId !== undefined && entry.originInstanceId !== sourceOriginId) {
      return _batchRefuse('population_origin_mismatch', domain);
    }
    if (entry.origin_instance_id !== undefined && entry.origin_instance_id !== sourceOriginId) {
      return _batchRefuse('population_origin_mismatch', domain);
    }
  }
  return _batchOk(MODE_OWN_ORIGIN, { domain, sourceOriginId, entryCount: body.entries.length });
}

module.exports = {
  HEADER_SCOPE,
  HEADER_ASSIGNMENT,
  HEADER_REVISION,
  SCOPES,
  DOMAINS,
  HISTORY_MODES,
  MODES,
  MAX_BATCH_ENTRIES,
  BUSINESS_STATUS,
  statusForCode,
  effectiveHistoryMode,
  classifyIncoming,
  inspectIncomingBatch,
};
