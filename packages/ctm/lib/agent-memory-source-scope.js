'use strict';

/*
 * (packages/agent/): the durable
 * SOURCE-BOUND authority lookup behind GET /api/agent-memory/scope?source_key=&source_revision=.
 *
 * Why it exists: the journal is keyed by a prompt's canonical body hash, and a scope caller names a
 * SOURCE (a stored conversation item), not a hash it already knows to be a prompt. This module bridges
 * the two using the durable row itself, so the endpoint is never handed a caller's claim:
 *
 *   1. Load the source row by its stable key from conversation_text_items_v2 (+ its placement).
 *      It must exist exactly once, be a VISIBLE user_prompt, and hash to the requested revision using
 *      the exact source-text helper (packages/shared/agent-memory-source.js) — never the store's kind-prefixed
 *      content hash, which the caller could not reproduce. The canonical CTM-root path additionally
 *      requires the row's OWN provenance to be `human` before it returns an `owner` proof: the stored
 *      document's role is never enough on its own, and a machine actor is returned as the machine actor
 *      the journal states.
 *   2. The row's session must be one CTM PROVES belongs to this caller's root (the CTM session id
 *      itself, its own provider id, or an agent_sessions mapping for that CTM session).
 *   3. The journal rows are then found by their durable binding ALONE — every row bound to this exact
 *      stable key inside this caller's CTM root, deliberately WITHOUT a text-hash predicate. A hash
 *      filter would hide the inconvenient revision: two bindings on one immutable source key (say a
 *      machine and a later owner) would collapse to whichever row happens to carry the requested
 *      hash, and the conflict would silently read as a proof. So exactly ONE bound row, whose own
 *      text_sha256 is the requested revision, is the proof; two bound rows are a conflict
 *      (`source_key_authority_conflict`), and a single row at another revision is
 *      `source_revision_mismatch`. The HISTORICAL process generation and provider come from that
 *      immutable row. An old provider qualifies only when CTM's agent_sessions mapping proves it
 *      belongs to this root.
 *
 *   4. A row whose stored custody was admitted from a PAIRED CTM SERVICE carries a bounded
 *      retained receipt (`authority_peer_instance_id`). Such a row's proof has a REMOTE issuer this store
 *      never held a local journal for, so the receipt — never a missing journal, never a role label,
 *      never the current provider — admits the ACTUAL admitted snapshot as the proof, with basis
 *      `paired_journal`. The local journal is still consulted FIRST and still wins: an existing local
 *      binding conflict, a rebound key or a snapshot the local row contradicts refuses BOTH bases.
 *      Without a receipt the requirement is unchanged, byte for byte: no local core journal row means
 *      `origin_missing`, and a historical provider that is not under this root stays `origin_provider_unproved`.
 *
 * Everything else is `unknown`: a missing/hidden source, a hash mismatch, a foreign root, a missing or
 * conflicting binding, or an ambiguous one. The current checkout and the caller's metadata are never
 * evidence. No prompt text is returned; only the hash the caller already supplied is echoed back.
 */

const {
  ORIGIN_LIMITS,
  isBoundedId,
} = require('@memda/shared/agent-memory-contract');
const { sourceTextSha256, isSourceTextSha256 } = require('@memda/shared/agent-memory-source');
const {
  isWellFormedOriginRow,
  authorityEntryForRow,
  unknownAuthorityEntry,
} = require('./prompt-origin-authority');
// The SHARED entry builder, so the paired basis is produced by the same rule the journal basis uses.
const { provedEntry } = require('@memda/shared/agent-memory-origin-authority');
// The ONE table-existence probe (read-pool-schema-statement.js); see prompt-origin-read.js for why the
// routed variant is reused instead of a local `sqlite_master` query.
const { _hasTable } = require('./read-pool-schema-statement');
// The canonical custody reader. It is a thin adapter over the SHARED pure binder — this
// module never re-implements a binding rule, it only decides which rows may be read and when a stored
// proof still describes the row it is attached to.
// `ownerRowContract` is the ONE definition of the row contract a positive owner envelope needs, so this
// reader never re-derives it from a role string.
const {
  readStoredSourceCustody, ownerRowContract, boundedStoredReceipt,
} = require('./conversation-origin-custody');
const { PEER_COLUMN } = require('./migrations/v63-conversation-origin-custody');

const SOURCE_ROW_LIMIT = 2;
const ORIGIN_ROW_LIMIT = 2;
// The basis a proof has when its issuer was a paired CTM service rather than this process's
// own journal. It is produced HERE (and only here) from the row's retained receipt.
const PAIRED_JOURNAL_BASIS = 'paired_journal';
const JOURNAL_BASIS = 'journal';

// Is this exact identity under the caller's CTM root? The root is the trusted identity CTM derived
// from its own session state; a candidate qualifies as itself, as the caller's own live provider id, or
// as the exact `agent_session_id`/`provider_resume_id` of a row that belongs to that CTM session. Every
// lookup is a bounded, indexed exact match (never a scan of an alias list).
function _underRoot(db, identity, candidate) {
  if (!isBoundedId(candidate) || !isBoundedId(identity.session_id)) return false;
  if (candidate === identity.session_id) return true;
  if (candidate === identity.provider_session_id) return true;
  if (!_hasTable(db, 'agent_sessions')) return false;
  try {
    return !!db.prepare(`
      SELECT 1 FROM agent_sessions
       WHERE ctm_session_id = ? AND (agent_session_id = ? OR provider_resume_id = ?)
       LIMIT 1
    `).get(identity.session_id, candidate, candidate);
  } catch { /* an unreadable mapping proves nothing extra */ return false; }
}

// The SAME-ROW alias proof: one agent_sessions row under the caller's CTM session whose own two identity
// columns are exactly (agentId, resumeId). Two separate rows that each happen to hold one of the values
// prove nothing — that is the "two mappings to the same root" case this correction refuses.
function _sameRowProvesAlias(db, ctmSessionId, agentId, resumeId) {
  return !!db.prepare(`
    SELECT 1 FROM agent_sessions
     WHERE ctm_session_id = ? AND agent_session_id = ? AND provider_resume_id = ?
     LIMIT 1
  `).get(ctmSessionId, agentId, resumeId);
}

// The source row's session and the origin's provider must be the SAME provider lifetime: byte-equal, or
// proved aliases by ONE agent_sessions row. Empty aliases (a NOT NULL DEFAULT '' column) can never grant
// anything because a bounded candidate is never the empty string.
function _sameProviderLifetime(db, identity, sourceSessionId, originProviderId) {
  if (sourceSessionId === originProviderId) return true;
  if (!isBoundedId(sourceSessionId) || !isBoundedId(originProviderId)) return false;
  if (!_hasTable(db, 'agent_sessions')) return false;
  try {
    return _sameRowProvesAlias(db, identity.session_id, sourceSessionId, originProviderId)
      || _sameRowProvesAlias(db, identity.session_id, originProviderId, sourceSessionId);
  } catch { return false; }
}

function resolveSourceBoundAuthority({ db, identity = {}, sourceKey, sourceRevision } = {}) {
  if (!db || typeof db.prepare !== 'function') return unknownAuthorityEntry('store_unavailable');
  if (!isBoundedId(sourceKey) || sourceKey.length > ORIGIN_LIMITS.maxSourceKeyLength) {
    return unknownAuthorityEntry('source_key_invalid');
  }
  if (!isSourceTextSha256(sourceRevision)) return unknownAuthorityEntry('source_revision_invalid');
  if (!isBoundedId(identity.session_id)) return unknownAuthorityEntry('caller_unresolved');
  if (!_hasTable(db, 'conversation_text_items_v2')) return unknownAuthorityEntry('source_store_unavailable');

  // 1. The durable source row, keyed by its stable key.
  let sourceRows;
  try {
    // The canonical CUSTODY COLUMN is selected only when this handle has it: a pre-v63 database has no
    // authority_json, and naming it there would fail the whole read. Absent reads as '' — unknown.
    const columns = new Set(db.prepare(`PRAGMA table_info(conversation_text_items_v2)`).all()
      .map((column) => column.name));
    const hasCustody = columns.has('authority_json');
    // The retained paired-service receipt, read the same guarded way. A half-v63 handle
    // without the column reads '' — local/unattested — and can therefore never claim a paired grant.
    const hasReceipt = columns.has(PEER_COLUMN);
    // The row's own provenance is read the same guarded way: a legacy handle without the column reads '' —
    // which is never `human`, so no legacy row can present itself as an owner prompt.
    const hasProvenance = columns.has('provenance');
    sourceRows = db.prepare(`
      SELECT t.stable_key, t.session_id, t.kind, t.text, p.visible AS visible,
             ${hasProvenance ? 't.provenance' : "''"} AS provenance,
             ${hasCustody ? 't.authority_json' : "''"} AS authority_json,
             ${hasReceipt ? `t.${PEER_COLUMN}` : "''"} AS authority_peer_instance_id
        FROM conversation_text_items_v2 t
        LEFT JOIN conversation_item_placement_v2 p
          ON p.session_id = t.session_id AND p.stable_key = t.stable_key
       WHERE t.stable_key = ?
       LIMIT ${SOURCE_ROW_LIMIT}
    `).all(sourceKey);
  } catch {
    return unknownAuthorityEntry('source_read_failed');
  }
  if (sourceRows.length !== 1) return unknownAuthorityEntry(sourceRows.length === 0 ? 'source_unknown' : 'source_ambiguous');
  const source = sourceRows[0];
  if (source.kind !== 'user_prompt') return unknownAuthorityEntry('source_not_user_prompt');
  if (source.visible !== 1) return unknownAuthorityEntry('source_hidden');
  if (typeof source.text !== 'string' || sourceTextSha256(source.text) !== sourceRevision) {
    return unknownAuthorityEntry('source_revision_mismatch');
  }
  // 2. The source must belong to a session CTM proves is this caller's root.
  if (!_underRoot(db, identity, source.session_id)) return unknownAuthorityEntry('source_foreign_root');

  // 2b. THE CANONICAL CTM-ROOT PATH. The source row's session IS the caller's own CTM root, so the
  // authorship must come from the row's OWN stored custody (and the immutable core journal row it names).
  // A bare journal row with no custody is NOT proof here: role, coverage, the current provider and the
  // current generation are all insufficient, and none of them is consulted.
  if (source.session_id === identity.session_id) return _canonicalRootAuthority({ db, identity, source, sourceKey });

  // 3. THE LEGACY PROVIDER-KEY PATH (unchanged): the source row belongs to a provider lifetime that is
  // not the CTM root itself, so the durable binding alone is the proof — exactly one row bound to this
  // stable key under this root, whose provider is the SAME lifetime by equality or by ONE agent_sessions
  // row proving the alias.
  return _legacyProviderKeyAuthority({ db, identity, source, sourceKey, sourceRevision });
}

/**
 * The canonical CTM-root answer: stored custody plus the ACTUAL local core journal row, or — when the
 * row carries a bounded retained receipt from a paired-service admission and no local journal exists —
 * the ACTUAL admitted snapshot under basis `paired_journal`.
 */
function _canonicalRootAuthority({ db, identity, source, sourceKey }) {
  const custody = readStoredSourceCustody(source.authority_json, {
    stable_key: sourceKey, text: source.text, ctm_session_id: identity.session_id,
  });
  if (!custody) return unknownAuthorityEntry('source_custody_unreadable');
  // An `unknown` envelope is the ABSENCE of proof (it exists so a later batch can complete it), so it
  // is never an owner fallback here — only a proved, self-consistent document is looked up.
  if (custody.state !== 'proved') return unknownAuthorityEntry('source_custody_unknown');
  const { binding, origin: snapshot } = custody;
  if (binding.stable_key !== sourceKey) return unknownAuthorityEntry('source_binding_mismatch');
  if (binding.ctm_session_id !== identity.session_id) return unknownAuthorityEntry('source_foreign_root');
  // OWNER IS A ROW CONTRACT, NOT A ROLE STRING. A proved `owner` envelope is only meaningful on the row
  // it was made for, and the row's OWN provenance column decides — the document's actor is never enough on
  // its own, and a legacy schema without the column reads '' (never `human`). A row whose provenance has
  // been tightened to a machine value therefore drops the owner proof instead of keeping it. Machine
  // actors (`application`, `peer`) are deliberately NOT filtered here: they are persisted and returned
  // exactly as the journal states them.
  if (snapshot.actor === 'owner' && !ownerRowContract(source)) {
    return unknownAuthorityEntry('origin_owner_provenance_unproved');
  }
  // The bounded receipt this row was admitted under, or '' (local/unattested). It is the ONLY
  // thing that can stand in for a local journal row; a missing journal is never itself evidence.
  const receipt = boundedStoredReceipt(source.authority_peer_instance_id);

  // THE LOCAL JOURNAL IS CONSULTED FIRST, receipt or not: a receipt must never hide a conflict, a rebound
  // key or a snapshot the local row contradicts, so both bases are refused together in those cases.
  const journal = _readLocalJournal({ db, identity, sourceKey, snapshot });
  if (journal.state === 'conflict') return unknownAuthorityEntry('source_key_authority_conflict');
  if (journal.state === 'read_failed') return unknownAuthorityEntry('origin_read_failed');
  if (journal.state === 'rebound') return unknownAuthorityEntry('origin_rebound');
  if (journal.state === 'malformed') return unknownAuthorityEntry('origin_malformed');
  if (journal.state === 'mismatch') return unknownAuthorityEntry('origin_snapshot_mismatch');

  // The HISTORICAL provider must be one CTM already proved belongs to this root — the current provider,
  // the current generation and a role string are never evidence about it. A paired-service proof is the
  // one exception: its issuer is remote by construction, and its relationship is the admitted binding
  // itself (which the shared reader recomputed), not a local `agent_sessions` mapping invented here.
  const providerProved = isBoundedId(binding.provider_session_id)
    && _underRoot(db, identity, binding.provider_session_id);
  if (journal.state === 'ok') {
    if (!providerProved) return unknownAuthorityEntry('origin_provider_unproved');
    // The existing entry shape, plus the bounded provenance a later source-proof capture needs. No prompt
    // text is returned; the historical provider/generation/repository come from the journal row itself.
    return {
      ...authorityEntryForRow(journal.row),
      origin_id: journal.row.origin_id,
      binding_revision: custody.binding_revision,
      source_binding: Object.freeze({ ...binding }),
    };
  }
  if (receipt === '') {
    if (!providerProved) return unknownAuthorityEntry('origin_provider_unproved');
    if (journal.state === 'unavailable') return unknownAuthorityEntry('origin_store_unavailable');
    return unknownAuthorityEntry('origin_missing');
  }
  // PAIRED: the receipt admits the ACTUAL admitted snapshot — the immutable journal fact the paired
  // service attested and the shared reader recomputed — as this row's proof. Nothing is invented: the
  // origin id, the binding revision and the source binding all come from the validated stored document.
  const proof = provedEntry(snapshot, PAIRED_JOURNAL_BASIS);
  if (proof.state !== 'proved' || proof.revision !== snapshot.authority_revision) {
    return unknownAuthorityEntry('origin_malformed');
  }
  return {
    ...proof,
    origin_id: snapshot.origin_id,
    binding_revision: custody.binding_revision,
    source_binding: Object.freeze({ ...binding }),
  };
}

/**
 * Read the LOCAL core journal for this immutable source key, and compare it with the stored snapshot.
 * Every answer is a typed state:
 *   `unavailable` — this handle has no journal table at all;
 *   `read_failed` — the journal could not be read;
 *   `conflict`    — TWO journal revisions bound to one immutable source key (never resolved by picking
 *                   the convenient one);
 *   `absent`      — no row with the snapshot's own origin id;
 *   `rebound`     — the key is bound to a DIFFERENT origin than the snapshot names (the journal fact
 *                   moved, so the old custody is invalid rather than migrated — and a local row that
 *                   contradicts the snapshot refuses a paired proof too);
 *   `malformed`   — the actual row's own revision does not recompute;
 *   `mismatch`    — the snapshot differs from the actual row field for field;
 *   `ok`          — one matching, self-consistent local journal row.
 * The lookup is by indexed primary key and the bound-key query filters on the durable binding ALONE (no
 * text hash), so a conflicting revision cannot collapse onto the convenient one.
 */
function _readLocalJournal({ db, identity, sourceKey, snapshot }) {
  if (!_hasTable(db, 'ctm_prompt_origins')) return { state: 'unavailable', row: null };
  let boundRows;
  try {
    boundRows = db.prepare(`
      SELECT origin_id FROM ctm_prompt_origins
       WHERE ctm_session_id = ? AND matched_stable_key = ?
       LIMIT ${ORIGIN_ROW_LIMIT}
    `).all(identity.session_id, sourceKey);
  } catch {
    return { state: 'read_failed', row: null };
  }
  if (boundRows.length > 1) return { state: 'conflict', row: null };
  // The stored proof must still name the row actually bound to this key: a REBOUND key (the journal row
  // moved to another origin) invalidates the old custody rather than migrating it. This is checked
  // BEFORE the snapshot's own row is looked up, because a local row that binds this key elsewhere is a
  // contradiction of the snapshot whether or not the snapshot's row still exists.
  if (boundRows.length === 1 && boundRows[0].origin_id !== snapshot.origin_id) {
    return { state: 'rebound', row: null };
  }
  let actual;
  try {
    // The whole row: the snapshot comparison below is field-for-field, so selecting a column subset
    // would silently stop checking any column a later migration adds.
    actual = db.prepare('SELECT * FROM ctm_prompt_origins WHERE origin_id = ?').get(snapshot.origin_id);
  } catch {
    return { state: 'read_failed', row: null };
  }
  if (!actual) return { state: 'absent', row: null };
  if (!isWellFormedOriginRow(actual)) return { state: 'malformed', row: null };
  // The whole IMMUTABLE SNAPSHOT (including origin_id) must equal the actual row field for field: the
  // binding revision was recomputed over the stored snapshot by the shared reader, so a snapshot that
  // differs in ANY field is a different journal fact, not a paraphrase of this one.
  for (const field of Object.keys(snapshot)) {
    const stored = snapshot[field] === undefined ? null : snapshot[field];
    const live = actual[field] === undefined ? null : actual[field];
    if (stored !== live) return { state: 'mismatch', row: null };
  }
  return { state: 'ok', row: actual };
}

// The legacy provider-keyed path: a durable binding under this root whose provider is the SAME lifetime
// as the source row (equality, or ONE agent_sessions row proving the alias).
function _legacyProviderKeyAuthority({ db, identity, source, sourceKey, sourceRevision }) {
  if (!_hasTable(db, 'ctm_prompt_origins')) return unknownAuthorityEntry('origin_store_unavailable');
  // The immutable binding: every row bound to this exact stable key under this caller's CTM root. The
  // text hash is NOT a predicate — filtering by it would hide a conflicting revision and let one of two
  // bindings on the same key masquerade as a proof. Exactly one row, at the requested revision, proves;
  // two rows are the conflict; one row at another revision is a revision mismatch.
  let originRows;
  try {
    originRows = db.prepare(`
      SELECT * FROM ctm_prompt_origins
       WHERE ctm_session_id = ? AND matched_stable_key = ?
       LIMIT ${ORIGIN_ROW_LIMIT}
    `).all(identity.session_id, sourceKey);
  } catch {
    return unknownAuthorityEntry('origin_read_failed');
  }
  // Two journal revisions bound to one immutable source key are never resolved by picking the convenient
  // one: that is the same conflict the pure resolver refuses (prompt-origin-authority.js rule 4b).
  if (originRows.length !== 1) {
    return unknownAuthorityEntry(originRows.length === 0 ? 'origin_unbound' : 'source_key_authority_conflict');
  }
  const origin = originRows[0];
  if (!isWellFormedOriginRow(origin)) return unknownAuthorityEntry('origin_malformed');
  if (origin.text_sha256 !== sourceRevision) return unknownAuthorityEntry('source_revision_mismatch');
  if (origin.ctm_session_id !== identity.session_id) return unknownAuthorityEntry('origin_foreign_session');
  if (!isBoundedId(origin.provider_session_id) || !_underRoot(db, identity, origin.provider_session_id)) {
    return unknownAuthorityEntry('origin_provider_unproved');
  }
  // ...and the bound origin's provider must be the SAME provider lifetime as the source row — equality,
  // or one agent_sessions row proving the alias. Two different providers that merely both map to this
  // CTM root are NOT the same source, and must not bind.
  if (!_sameProviderLifetime(db, identity, source.session_id, origin.provider_session_id)) {
    return unknownAuthorityEntry('origin_provider_mismatch');
  }
  return authorityEntryForRow(origin);
}

module.exports = { resolveSourceBoundAuthority };
