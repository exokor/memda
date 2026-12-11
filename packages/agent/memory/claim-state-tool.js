'use strict';

// the `memda_claim_state` handler — the owner's own interface to a claim: state one, list them, retract
// one, confirm one, or bring a disputed one back.
//
// WHY THIS IS ITS OWN MODULE. memory/writing-pack.js is at its file-size cap, so the handler lives
// here, exactly as `memda_writing_rule` lives in memory/writing-rule-tool.js. The two are NOT a
// require cycle: writing-pack.js requires this one lazily (inside its dispatch switch) and nothing here
// requires ./writing-pack back.
//
// A STATED CLAIM IS PROOF-SHAPED, NOT PARSED — the rule memda_writing_rule already implements. `set`
// looks for the owner's own words in the CALLING session's retained human prompts (the ONE proof
// boundary: `./writing-rule-tool#findProvedPrompt` → memory/owner-rows.js → the strict evidence
// resolver), then hands the note to the store's own door (`brainWrite('commitAgentMemory', …)`), which
// re-proves custody, binds the reference to this caller's session, runs the word-for-word fidelity
// check and validates the claim against its REGISTERED domain (`brain/agent-memory-claims.js`). Nothing
// is stored on the tool's say-so, and this module never restates the claim contract.
//
// THE CALLER'S IDENTITY IS NEVER AN ARGUMENT. The session id comes from the proxy-injected
// `parent_agent_session_id` / the transport context through lib/agent-memory-tools#callerSessionId —
// `args.session_id` is ignored: an explicit alternate session is a claim, not an identity.
//
// THE ORDER OF A `set`. The door refuses a stated claim that its domain's
// `conflicts` pairs with an ACTIVE stated claim (`conflicts_with_stated`: the owner's instruction
// always wins), and `_supersedeInto` refuses a successor that does not exist yet (`not_a_claim`) — so
// neither order works alone, and a caller cannot suppress the door's lookup by supplying `activeStated`
// (the store normalises the write context itself). The one order that satisfies both INSIDE ONE call is
// therefore: name the stated blockers in the write context's own `supersedes` list — which the door
// checks id by id against the domain's pairing rule before taking a single one out of the conflict set
// (brain/agent-memory-claims.js#claimWriteContext) — write the claim, then hand the whole replacement
// list (stated + induced) to `supersedeInto`. No row is parked and nothing is put back: the write is
// one atomic store call, and a run that failed between the write and the supersede is repaired by
// simply repeating the call (the plan is recomputed from the rows as they then stand).

const brain = require('../brain');
const {
  CLAIM_STATUSES, CLAIM_TYPE, claimKey, claimSlot, claimSupport, createClaimNotes, getClaimDomain,
} = require('../brain/agent-memory-claims');
const { normaliseStatement } = require('../brain/agent-memory-writing');
const { callerSessionId } = require('../lib/agent-memory-tools');
const { brainWrite } = require('../loops/brain-write');
const errorSink = require('../lib/error-sink');
// The ONE stated-claim proof boundary. `findProvedPrompt` is the same session-scoped, resolver-backed
// lookup the stated writing rule uses; nothing here reimplements the projection query.
const { findProvedPrompt } = require('./writing-rule-tool');
// The loop's own removal prefix and kv encoding, so the entry `remove` records is the one
// `claim-loop.js#_ownerRemoved` reads. Imported, never restated: one definition per vocabulary.
const { REMOVED_PREFIX } = require('./claim-loop');

// The five actions.
const ACTIONS = Object.freeze(['set', 'list', 'remove', 'confirm', 'restore']);

// The reason `remove` records on a claim the owner retracted. `_forget` bounds it (MAX_REASON) and
// stores it on the suppression record; it is never claim text.
const REMOVE_REASON = 'claim removed by the owner';

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A counted field exactly as claim-loop.js#_count reads one: a non-negative safe integer, else 0.
function _count(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function _str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> the tool answers `brain_unavailable` rather than throwing.
    return null;
  }
}

function notesFacade() {
  return createClaimNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });
}

// The trusted write context (the same shape memory/writing-rule-tool.js#writeContext
// builds). `allow_global` is true because a claim IS a global/owner row by construction, and
// `repository_id`/`memory_repository_id` are null because a global claim has no repository reach to
// compare. Every value is derived from the proxy context, never an argument. `writer` is deliberately
// unset: a stated claim is never a loop write (`stated_rule_immutable`), and `allow_global` is the one
// grant the door reads off this object.
function writeContext(sessionId) {
  return {
    session_id: sessionId,
    repository_id: null,
    memory_repository_id: null,
    allow_global: true,
    native_memory: null,
  };
}

// ── stored-row readers ───────────────────────────────────────────────────────────────────────────
// Every action reads rows through the claims facade's own views (`listClaimNotes`/`_rowView`), which
// carry the claim's identity, its readable text, its standing (with the question it rides on) and its
// confirmation stamp. Nothing here opens a second store: the facade is the one reader.
//
// Every stored claim, newest first, keyed by the row's own key.
function newestByKey(notes, key) {
  const listed = notes.listClaimNotes({ statuses: [...CLAIM_STATUSES] });
  const rows = listed && Array.isArray(listed.notes) ? listed.notes : [];
  return rows.find((view) => view && view.key === key) || null;
}

// `list`: one stored view -> the tool's list shape — origin, status, the basis counts and the
// standing state. A superseded or retracted row is opt-in through `status`.
function claimView(view) {
  const basis = _isPlainObject(view.basis) ? view.basis : null;
  const standing = _isPlainObject(view.standing) ? view.standing : null;
  return {
    id: view.id,
    key: view.key,
    domain: view.domain,
    origin: view.origin,
    status: view.status,
    revision: view.revision,
    applies_when: _isPlainObject(view.applies_when) ? view.applies_when : {},
    summary: view.summary,
    confirmed_at: view.confirmed_at ?? null,
    updated_at: view.updated_at ?? null,
    basis: basis === null ? null : {
      kind: _str(basis.kind) || null,
      support: claimSupport(basis),
      population: _isPlainObject(basis.population) ? {
        episodes: _count(basis.population.episodes),
        sessions: _count(basis.population.sessions),
      } : null,
      probe: _str(basis.probe) || null,
      computed_at: _str(basis.computed_at) || null,
    },
    standing: standing === null ? null : {
      state: _str(standing.state) || null,
      reason: _str(standing.reason) || null,
      question_id: _str(standing.question_id) || null,
      for: _count(standing.for),
      against: _count(standing.against),
      since: _str(standing.since) || null,
    },
  };
}

// The `{for, against}` pair a removal is decided on is the ONE `claimSupport`
// (brain/agent-memory-claims.js) — the same value `claim-loop.js#_ownerRemoved` compares a
// stored removal against, so the two sides can never disagree about whether the evidence moved.

// ── the kv removal list ───────────────────────────────────────────────────────────────────
// `claim-loop.js` owns the key (`REMOVED_PREFIX`), the encoding (`JSON.stringify` through
// `_jsonKv#set`) and the read (`_readList`), so the tool writes with the SAME encoding — a bare string
// entry would suppress the key for good, while the `{key, support}` form is re-addable once the support
// moves. The read stays local (`brain.getKv`), the write rides the owner seam (`brainWrite`).
function readRemovedList(key) {
  let raw = null;
  try {
    raw = brain.getKv(key);
  } catch {
    return []; // expected: a read-only/broken kv read has no removals rather than throwing
  }
  if (raw === null || raw === undefined || raw === '') return [];
  if (typeof raw === 'object') return Array.isArray(raw) ? raw : [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return []; // expected: a malformed kv document is treated as absent, never a crash
  }
}

async function recordRemoval(claim) {
  const kvKey = REMOVED_PREFIX + claim.domain;
  const entry = { key: claim.key, support: claimSupport(claim.basis) };
  const list = readRemovedList(kvKey);
  const already = list.some((item) => {
    if (typeof item === 'string') return item === entry.key;
    return _isPlainObject(item) && item.key === entry.key
      && JSON.stringify(item.support === undefined ? null : item.support) === JSON.stringify(entry.support);
  });
  if (already) return { ok: true, changed: false, kv_key: kvKey };
  list.push(entry);
  try {
    await brainWrite('setKv', kvKey, JSON.stringify(list));
    return { ok: true, changed: true, kv_key: kvKey };
  } catch (error) {
    // REPORT: the removal itself already happened; the loop's re-add guard is the only thing missing,
    // so the caller is told `brain_unavailable` for this half rather than losing the retraction.
    errorSink.report('claim-state', 'removed-kv', error);
    return { ok: false, reason: 'brain_unavailable', kv_key: kvKey };
  }
}

// ── the actions ──────────────────────────────────────────────────────────────────────────────────

/**
 * `set`. The note is built from the PROVED prompt's own bytes (`body` is the complete paragraph
 * the store's fidelity check accepts, `summary` the owner's own sentence inside it) and its key from
 * the claim contract's own builder, so the same words always land on the same row and a repeat is a
 * replay (`changed: false`) rather than a second claim.
 */
async function setClaim(args, notes, sessionId, db) {
  const text = normaliseStatement(args.text);
  if (!text) return { ok: false, code: 'text_required' };
  const domain = _str(args.domain);
  if (!domain) return { ok: false, code: 'domain_required' };
  const def = getClaimDomain(domain);
  if (!def) return { ok: false, code: 'unknown_domain' };
  const appliesWhen = _isPlainObject(args.applies_when) ? args.applies_when : null;

  const found = findProvedPrompt(text, sessionId, db);
  if (!found) return { ok: false, code: 'evidence_not_owner' };

  const key = claimKey({
    domain: def.name,
    appliesWhen,
    origin: 'stated',
    slot: claimSlot({ origin: 'stated', body: found.body }),
  });

  // The store reports an identical replay of a retracted key as `suppressed_source` (the source
  // the row was proved from is the one its suppression record names), so the tool reads the key's
  // history first and refuses by NAME — `resurrection_not_supported`.
  const newest = newestByKey(notes, key);
  if (newest && newest.status === 'retracted') return { ok: false, code: 'resurrection_not_supported' };

  const note = {
    key,
    type: CLAIM_TYPE,
    summary: found.summary,
    body: found.body,
    why: null,
    how_to_apply: null,
    domain: def.name,
    applies_when: appliesWhen,
    origin: 'stated',
    payload: _isPlainObject(args.payload) ? args.payload : null,
    basis: null,
    standing: null,
    confirmed_at: null,
  };

  // `set`: the statements this one supersedes are resolved from the rows AS THEY STAND — the claim
  // named by `replaces`, then every active claim of the same domain this one pairs with (the domain's
  // `conflicts`, or the restatement rule a domain without payloads uses).
  //
  // The STATED blockers go to the door AS DATA (`supersedes`), which checks each id against
  // the domain's own pairing rule and takes exactly those out of the conflict set (agent-memory-claims.js
  // #claimWriteContext) — no caller can name a row the domain does not pair the new claim with. The
  // whole list (stated + induced) then goes to `supersedeInto` once the successor row exists, and NO row
  // is parked or put back: the write is one atomic store call.
  const plan = supersedePlan(args, note, notes);
  const written = await brainWrite('commitAgentMemory', {
    action: 'remember',
    note,
    evidence: [{ source_id: found.ref, revision: found.revision, role: 'user', quote: found.body }],
    context: { ...writeContext(sessionId), supersedes: plan.statedIds },
  });
  if (!written || written.ok !== true) {
    return { ok: false, code: (written && written.reason) || 'brain_unavailable' };
  }

  // Recovery by retry: a repeat `set` of the same text is the SAME row (`changed: false`), and the
  // plan is recomputed from the rows as they now stand, so a run that crashed between the write and the
  // supersede is repaired by repeating the call — the ids still worth moving are the ones it lists.
  let superseded = [];
  let detail = null;
  if (plan.ids.length) {
    let moved = null;
    try {
      moved = notes.supersedeInto(plan.ids, written.id);
    } catch (error) {
      // REPORT: the claim IS stored — a throw from the supersede half is the crash path the retry above
      // exists for, so it is reported and answered, never thrown at the owner.
      errorSink.report('claim-state', 'supersede', error);
      moved = { ok: false, reason: 'supersede_failed' };
    }
    if (moved && moved.ok === true) superseded = plan.ids;
    else detail = (moved && moved.reason) || 'supersede_failed';
  }

  const result = {
    ok: true,
    id: written.id,
    key,
    domain: def.name,
    origin: 'stated',
    status: 'active',
    changed: written.changed !== false,
    superseded,
  };
  if (detail) {
    // REPORT: the claim IS stored — only the supersession of the rows it replaces did not happen.
    errorSink.report('claim-state', 'supersede', new Error(`supersedeInto refused: ${detail}`));
    result.detail = detail;
  }
  return result;
}

/**
 * The rows this statement supersedes, in one call, and which of them are `stated` — the ones the
 * door would refuse the write over. A STATED successor may absorb a stated row; the authority
 * order fixed here (stated 1, measured/probed 2, induced 3) is why the list is built stated-first.
 * A row the store has already retracted is never a target (`_supersedeInto` refuses `not_active`), and
 * one already `superseded` has already been replaced, so neither is added — the call stays atomic
 * instead of failing wholesale over a row that has nothing left to move.
 */
function supersedePlan(args, note, notes) {
  const listed = notes.listClaimNotes({ statuses: [...CLAIM_STATUSES] });
  const rows = listed && Array.isArray(listed.notes) ? listed.notes : [];
  const def = getClaimDomain(note.domain);
  const ids = [];
  const statedIds = [];
  const add = (view) => {
    if (!view || typeof view.id !== 'string' || !view.id) return;
    if (view.status === 'retracted' || view.status === 'superseded') return;
    if (ids.includes(view.id)) return;
    ids.push(view.id);
    if (view.origin === 'stated') statedIds.push(view.id);
  };

  const replaces = _str(args.replaces);
  if (replaces) add(newestByKey(notes, replaces));
  const pairs = (other) => {
    if (!other || other.key === note.key) return false;
    if (typeof def.conflicts === 'function') {
      try {
        return def.conflicts(note, other) === true;
      } catch {
        return true; // expected: a throwing conflict predicate keeps the owner's claim in force
      }
    }
    // A domain without a payload predicate names the claim it restates instead: the same situation and
    // the same normalised statement — the writing module's own `same_as_stated` rule (claim-loop.js
    // `_restatedStated`).
    return sameSituation(other.applies_when, note.applies_when)
      && normaliseStatement(other.summary) === normaliseStatement(note.summary);
  };
  const active = rows.filter((view) => view && view.status === 'active');
  for (const view of active.filter((row) => row.origin === 'stated')) {
    if (pairs(view)) add(view);
  }
  for (const view of active.filter((row) => row.origin !== 'stated')) {
    if (pairs(view)) add(view);
  }
  return { ids, statedIds };
}

function sameSituation(a, b) {
  const left = _isPlainObject(a) ? a : {};
  const right = _isPlainObject(b) ? b : {};
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  return keys.every((key) => (left[key] ?? null) === (right[key] ?? null));
}

/**
 * `list`. Every claim the store keeps, newest first: origin, status, the basis counts and the
 * standing state. The store's own rule is the writing tool's rule (`writing-rule-tool.js#listRules`
 * and `agent-memory-writing.js#listWritingNotes` filter by surface and status and NOT by caller): a
 * claim is a global/owner row, so there is no scope a caller may not read and no per-caller claim text
 * to withhold — the filtering that exists is `domain` and `status`.
 */
function listClaims(args, notes) {
  const domain = _str(args.domain) || null;
  const status = _str(args.status).toLowerCase();
  if (status && !CLAIM_STATUSES.includes(status)) return { ok: false, code: 'invalid_status' };
  const listed = notes.listClaimNotes({ domain, statuses: status ? [status] : null });
  const claims = (listed && Array.isArray(listed.notes) ? listed.notes : []).map(claimView);
  return { ok: true, claims };
}

/**
 * `remove` — the owner's retract. The store retracts the row (and its own suppression record keeps
 * it retracted); for a measured|probed|induced claim the tool ALSO records the key and its support in
 * the loop's kv (`claim-loop:removed:<domain>`), because a learned claim is re-proposed by code and
 * must not come back under the same support.
 */
async function removeClaim(args, notes, sessionId, db) {
  const key = _str(args.key);
  if (!key) return { ok: false, code: 'key_required' };
  if (key.startsWith(REMOVED_PREFIX)) return removeByKvKey(key, db);
  const view = newestByKey(notes, key);
  if (!view) return { ok: false, code: 'not_found' };
  const forgotten = await brainWrite('commitAgentMemory', {
    action: 'forget',
    id: view.id,
    expected_revision: view.revision,
    reason: REMOVE_REASON,
    context: writeContext(sessionId),
  });
  if (!forgotten || forgotten.ok !== true) {
    return { ok: false, code: (forgotten && forgotten.reason) || 'brain_unavailable' };
  }
  const result = { ok: true, id: view.id, key, domain: view.domain, status: 'retracted', changed: forgotten.changed !== false };
  if (view.origin !== 'stated') {
    const recorded = await recordRemoval(view);
    if (!recorded.ok) return { ok: false, code: recorded.reason, id: view.id, key, status: 'retracted' };
    result.removed_key = recorded.kv_key;
  }
  return result;
}

// A `key` argument that names the loop's own kv document instead of a claim: `remove` empties it. This
// is the escape hatch an owner (or the review surface) uses to re-open a key it removed by mistake; the
// document itself is the loop's, so this only deletes the entry, never rewrites a claim.
async function removeByKvKey(kvKey, db) {
  const list = readRemovedList(kvKey);
  if (!list.length) return { ok: false, code: 'not_found' };
  try {
    await brainWrite('setKv', kvKey, JSON.stringify([]));
  } catch (error) {
    // REPORT: the kv document is the loop's own; a failed write leaves it exactly as it was.
    errorSink.report('claim-state', 'removed-kv-clear', error);
    return { ok: false, code: 'brain_unavailable' };
  }
  return { ok: true, key: kvKey, removed_key: kvKey, removed: list.length, changed: true };
}

/**
 * `confirm` — the owner's own confirmation of a stated claim. This is NOT a
 * revision: `confirmed_at` and the cleared `standing` are the row's own METADATA, written straight onto
 * the row through the facade's stated path (agent-memory-claims.js#update) — no evidence is re-resolved,
 * no `_correct`/`_bindEvidence` runs and no new revision is minted, which is exactly why the owner's
 * confirmation works from ANY session rather than only the one that stated the claim. A quarantined
 * (disputed) claim is returned to `active`, and the `claim_review` question the loop opened is answered.
 *
 * The loop anchors an owner claim's evidence window on this stamp (claim-loop.js#_tallyOf), so a
 * confirmation starts a fresh window: the counts the claim was quarantined on no longer hold it, while
 * new against-evidence gathered after the stamp can quarantine it again.
 */
async function confirmClaim(args, notes) {
  const key = _str(args.key);
  if (!key) return { ok: false, code: 'key_required' };
  const view = newestByKey(notes, key);
  if (!view) return { ok: false, code: 'not_found' };
  if (view.origin !== 'stated') return { ok: false, code: 'not_stated' };
  if (view.status === 'retracted') return { ok: false, code: 'resurrection_not_supported' };
  if (view.status === 'superseded') return { ok: false, code: 'stale_revision' };

  // Read the open question BEFORE the standing is cleared.
  const standing = _isPlainObject(view.standing) ? view.standing : null;
  const questionId = _str(standing && standing.question_id);

  const stamp = new Date().toISOString();
  const patched = await notes.update(view.id, { standing: null, confirmed_at: stamp });
  if (!patched || patched.ok !== true) {
    return { ok: false, code: (patched && patched.reason) || 'brain_unavailable' };
  }

  // The status half is the store's own transition (the loop demoted the claim; the owner has now stood
  // behind it). The row keeps its id and its revision — nothing was re-stated, only re-confirmed.
  let status = view.status;
  if (view.status !== 'active') {
    const moved = notes.setStatus(view.id, 'active');
    if (!moved || moved.ok !== true) return { ok: false, code: (moved && moved.reason) || 'not_active' };
    status = 'active';
  }

  const result = {
    ok: true,
    id: view.id,
    key: view.key,
    domain: view.domain,
    origin: 'stated',
    status,
    confirmed_at: stamp,
    changed: patched.changed !== false,
  };
  if (questionId) {
    // The quarantine question is the owner's own review; `keep` is one of the three options the
    // loop wrote (`claim-loop.js#QUESTION_OPTIONS`), and the store's own `answerQuestion` status map
    // accepts `answered` — the word "kept" is not one of its four resolution types.
    try {
      await brainWrite('answerQuestion', questionId, {
        answer: 'keep',
        resolution_type: 'answered',
        resolution_evidence: JSON.stringify({ claim_id: view.id, key: view.key, by: 'memda_claim_state' }),
      });
      result.question_id = questionId;
    } catch (error) {
      // REPORT: the confirmation stands; an already-answered or missing question must not undo it.
      errorSink.report('claim-state', 'answer-question', error);
      result.detail = 'question_unanswered';
    }
  }
  return result;
}

/**
 * `restore` — the owner's override of an automatic demotion: a `disputed` claim is returned to
 * `active`. A `retracted` row is terminal (the store's own rule) and is refused.
 */
function restoreClaim(args, notes) {
  const key = _str(args.key);
  if (!key) return { ok: false, code: 'key_required' };
  const view = newestByKey(notes, key);
  if (!view) return { ok: false, code: 'not_found' };
  if (view.status === 'retracted') return { ok: false, code: 'not_active' };
  if (view.status !== 'disputed') {
    return { ok: true, id: view.id, key, domain: view.domain, status: view.status, changed: false };
  }
  const moved = notes.setStatus(view.id, 'active');
  if (!moved || moved.ok !== true) return { ok: false, code: (moved && moved.reason) || 'not_active' };
  return { ok: true, id: view.id, key, domain: view.domain, status: 'active', changed: true };
}

/**
 * The `memda_claim_state` tool. `args.action` picks the branch; `invalid_action` and the
 * brain check run for every call. The tool is ON by default — there is no flag; the owner's own
 * interface is always on.
 */
async function execute(args = {}, context = {}) {
  const action = _str(args.action).toLowerCase();
  if (!ACTIONS.includes(action)) return { ok: false, code: 'invalid_action' };
  const db = openDb();
  if (!db) return { ok: false, code: 'brain_unavailable' };
  const notes = notesFacade();
  const sessionId = callerSessionId(args, context);
  if (action === 'list') return listClaims(args, notes);
  if (action === 'restore') return restoreClaim(args, notes);
  if (action === 'remove') return removeClaim(args, notes, sessionId, db);
  // `set` proves the owner's own words against THIS caller's session; `confirm` needs only a resolved
  // caller (it is a metadata write on a row the owner already stated, so it is not bound to the
  // session that stated it).
  if (!sessionId) return { ok: false, code: 'caller_unresolved' };
  if (action === 'set') return setClaim(args, notes, sessionId, db);
  return confirmClaim(args, notes);
}

module.exports = {
  execute,
  ACTIONS,
  REMOVE_REASON,
  // The pure pieces the focused test and a later reader need, so nothing reaches into a private copy.
  claimView,
  claimSupport,
  writeContext,
};
