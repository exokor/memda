'use strict';

// Evidence resolution for scoped readable notes.
//
// `brain/agent-memory.js` stores one readable note per knowledge row and keeps the note's evidence
// references inside metadata_json; this module is the ONE place that turns a caller's evidence
// reference into the content the revision/quote contract is checked against. It is a factory over
// `getDb` so the extractor can reuse the same resolution + revision contract (`hashSourceContent`)
// without a second implementation.
//
// Source identity is resolved INTERNALLY ONLY, never from an agent-supplied URL and never over the
// network:
//   - `<memories.id>`                    — one stored memory row, owner-attributed only (below)
//   - `conversation-v2:<stable_key>`     — one visible `user_prompt` projection row whose STORED
//                                          retained custody PROVES the owner
//
// OWNER PROOF IS SOURCE-LEVEL, NEVER A LABEL.
//   * A projection row is owner evidence only when it is visible, its own `kind` is `user_prompt`, its
//     stored `provenance` is `human`, AND the shared retained-custody adapter
//     (`packages/shared/agent-memory-stored-authority.js#readStoredSourceAuthority`) recomputes a PROVED
//     authority for EXACTLY that row's stable key, exact text and CTM root whose `origin.actor` is
//     `owner`. `kind === 'user_prompt'`, `provenance === 'human'` and any body/actor text are
//     necessary, never sufficient: a missing, malformed, tampered, re-rooted, application/peer/unknown
//     or legacy (pre-custody canonical Chat) row proves nothing and is refused. There is no
//     kind/provenance/body fallback of any kind.
//   * A memory row qualifies as `role:'user'` evidence only when its type is the non-coding
//     owner-message type (`user_message`), or it carries POSITIVE owner attribution: an outbound row
//     (the store's sender model) whose stored metadata/participants name the owner explicitly.
//     LEGACY CODING TYPES ARE NOT OWNER BY CONSTRUCTION: `coding_session_user_message` (and its
//     assistant/exchange siblings) is refused even when its stored direction/metadata claims the
//     owner, because a coding transcript's own type cannot prove who composed it. Inbound rows, plain
//     `message` rows, and derived artifacts (native feedback/conversation notes, assistant messages,
//     tool output, journals, exchange summaries) stay refused exactly as before.
//
// The resolved reference carries, for a projection source, TWO internal fields read from the VALIDATED
// proof (never from a caller-supplied hash or claim):
//   * the MINIMAL authority snapshot (`origin_id`, `authority_revision`, `binding_revision`). The
//     writer ALWAYS persists the source's CURRENT snapshot beside the quote — an omitted snapshot on
//     the caller's reference only means "this manual write makes no claim", it never leaves the
//     stored reference proof-less. A caller-supplied snapshot is a claim: it must be well formed
//     (bounded journal id, two SHA256 revisions) or the write is refused `invalid_evidence`, and it is
//     then compared with the source's current proof, refused `source_authority_changed` on divergence.
//     A reference with no snapshot at all is a legacy reference (`legacy:true`), allowed for an
//     explicit old-note inspect and never treated as re-validated.
//   * the source's own proven HISTORICAL SCOPE (`source_scope`: its journal root plus its repository
//     and memory-repository ids). The writer's binding check compares the note's trusted target scope
//     with it and refuses `source_scope_changed` on a mismatch, so a source rebound to another owner
//     journal/repository cannot be persisted under the old note's scope. This field is internal: it is
//     never serialized into a note's evidence, a refusal or a tool result.
//
// The source CONTENT is internal resolution state: it is handed to the writer's fidelity check and is
// never serialized into a note's evidence, a refusal, a diagnostic or a tool result. It stays the RAW
// stored text: the raw hash, the custody proof and the returned `content` are all over the original
// bytes. Only the SEMANTIC membership test (`ownerTextIncludes`) reads the projected owner answer, so a
// question the agent wrote in the same row can never authorize a note.
//
// Revision is the SHA256 of the EXACT stored content the quote is checked against, so the same
// contract can be computed by an extractor before it calls the writer.

const crypto = require('crypto');

const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
// The ONE shared answer-local quote predicate. A quote is
// the owner's words only when it is a literal span contained within a projected answer section, so the
// agent's own question (which sits in the same stored row) can never authorize a note. The RAW source
// bytes and the revision/hash comparison below are untouched — this changes semantic membership only.
const { ownerTextIncludes } = require('@memda/shared/owner-answer-text');
const {
  authoritySnapshotOf, classifyStoredAuthority, compareStoredAuthority,
} = require('./agent-memory-write-fidelity');

const PROJECTION_PREFIX = 'conversation-v2:';
const MAX_QUOTE = 2000;
const MAX_EVIDENCE = 20;

// Memory types that directly record the OWNER's own words. `user_message` is an explicit owner
// message type; every CODING type is deliberately absent (see REFUSED_LEGACY_CODING_TYPES).
const OWNER_MEMORY_TYPES = new Set(['user_message']);

// Legacy coding-transcript types. A coding row's own type cannot prove who composed it, so one of
// these is NEVER owner evidence — not even when its stored direction/metadata claims the owner. The
// source history itself is untouched: this only refuses it as WRITE evidence.
const REFUSED_LEGACY_CODING_TYPES = new Set([
  'coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange',
  'coding_journal', 'coding_journal_segment',
]);

// Memory types that are assistant/tool/system output or a DERIVED artifact (a native feedback note,
// a journal segment, a conversation/exchange summary, a project/reference index row). A row of one of
// these types is never quotable evidence, whatever its direction says.
const NON_OWNER_MEMORY_TYPES = new Set([
  'coding_session_assistant_message', 'assistant_message', 'assistant', 'assistant_final',
  'tool_call', 'tool_result', 'tool', 'coding_session_tool_call', 'system',
  'observed', 'agent_diary',
  'project_memory_summary', 'skill_reference', 'exchange', 'coding_session_exchange',
  // Derived native notes (claude-memory style): the note is a summary the store produced, not a
  // verbatim owner turn, and `message_received` is by definition another participant's message.
  'user_feedback', 'feedback', 'conversation', 'message_received',
  // The voice store's OWN derived rows. A `writing_exemplar` is the store's
  // rendering of accepted owner prose and a `writing_rule` is a rule the store MINTED — neither is a
  // verbatim owner turn, so neither may ever prove itself or another derived row on the WRITE path,
  // however its direction/metadata is labelled. This refusal is checked BEFORE any positive
  // `metadata.owner` claim (see `isOwnerAttributed`), so a forged/legacy `owner:true` on a voice row
  // cannot launder it into write proof. Retrieval's typed split is unaffected: `classifyAuthorship`
  // branches on these two types explicitly (exemplar -> owner, rule -> derived) before it ever
  // consults this set.
  'writing_exemplar', 'writing_rule',
]);

// The fixed reason a projection row that exists but is not owner evidence is refused with.
const SOURCE_AUTHORITY_UNPROVED = 'source_authority_unproved';
// The typed AUTHORSHIP split.
//
// `isOwnerAttributed` above answers ONE boolean for the WRITE path ("may these words be quoted as
// the owner's?"). Retrieval needs the finer distinction that boolean never had: the owner's own
// prose, the owner's INSTRUCTIONS to an assistant (not prose, never an exemplar), another
// participant's words, assistant output, and store-derived artifacts. These sets are the split;
// they are separate from (and never mutate) OWNER_MEMORY_TYPES / NON_OWNER_MEMORY_TYPES, so the
// write path keeps its existing behaviour.
const OWNER_INSTRUCTION_SOURCE = 'memda-chat';

// Assistant/tool/system output: text a model produced, not the owner.
const AI_AUTHOR_TYPES = Object.freeze(new Set([
  'coding_session_assistant_message', 'assistant_message', 'assistant', 'assistant_final',
  'tool_call', 'tool_result', 'tool', 'coding_session_tool_call', 'system',
]));

// Somebody other than the owner wrote/spoke it.
const OTHER_AUTHOR_TYPES = Object.freeze(new Set([
  'message_received', 'email_received',
]));

// The store DERIVED this row (a native feedback/conversation note, a journal segment, a summary,
// a reference index). Note `message_received` above is checked first: it is another participant's
// message, not a derived artifact.
const DERIVED_AUTHOR_TYPES = Object.freeze(new Set([
  'observed', 'coding_journal', 'coding_journal_segment', 'agent_diary',
  'project_memory_summary', 'skill_reference', 'exchange', 'coding_session_exchange',
  'user_feedback', 'feedback', 'conversation',
]));

// Derived-row TYPE PREFIXES the store emits (`project` / `project_*` claude-memory reference rows,
// every `coding_journal*` variant) — including ones not enumerated above.
const DERIVED_AUTHOR_TYPE_PREFIXES = Object.freeze(['project', 'coding_journal']);

// An owner row whose text shares at least this fraction of its n-word shingles with an
// assistant final is flagged `ai_assisted` (the author stays `owner`).
const AI_ASSISTED_OVERLAP_THRESHOLD = 0.5;
// Stored metadata keys that can positively attribute a row to the owner, and the values that count
// as "this is the owner" (case-insensitive).
const OWNER_METADATA_KEYS = ['sender', 'from', 'author'];
const OWNER_METADATA_VALUES = new Set(['owner', 'me', 'self']);
const OWNER_TOKEN = 'owner';

// The revision helper: SHA256 over the exact content string, lowercase hex. Exported so the
// extractor computes the identical value it will later be checked against.
function hashSourceContent(content) {
  return crypto.createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');
}

// Stored metadata/participants are caller/legacy data: unparsable JSON must never throw, it just
// yields no attribution.
function _parseStored(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // expected: malformed stored metadata -> no owner attribution
  }
}

function _tokens(value) {
  if (Array.isArray(value)) return value.map((v) => String(v == null ? '' : v).trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (!text) return [];
  const parsed = _parseStored(text);
  if (Array.isArray(parsed)) return parsed.map((v) => String(v == null ? '' : v).trim()).filter(Boolean);
  return text.split(',').map((t) => t.trim()).filter(Boolean);
}

// Does this stored memory row positively attribute its words to the owner? A refused legacy coding
// type and a derived/assistant type answer NO before any direction/metadata is even read.
function isOwnerAttributed(row) {
  if (!row) return false;
  const type = String(row.memory_type || '').trim().toLowerCase();
  if (REFUSED_LEGACY_CODING_TYPES.has(type)) return false;
  if (NON_OWNER_MEMORY_TYPES.has(type)) return false;
  if (OWNER_MEMORY_TYPES.has(type)) return true;
  // Everything else needs positive stored attribution: an outbound row (the sender model's owner
  // direction) whose stored metadata/participants name the owner explicitly.
  if (String(row.direction || '').trim().toLowerCase() !== 'outbound') return false;
  const meta = _parseStored(row.metadata) || {};
  if (meta.owner === true) return true;
  for (const key of OWNER_METADATA_KEYS) {
    const value = meta[key];
    if (typeof value === 'string' && OWNER_METADATA_VALUES.has(value.trim().toLowerCase())) return true;
  }
  const participants = [..._tokens(row.participants), ..._tokens(meta.participants)];
  return participants.some((token) => token.toLowerCase() === OWNER_TOKEN);
}

// The human role a stored memory row carries, or null when it is not owner evidence.
function memoryHumanRole(row) {
  return isOwnerAttributed(row) ? 'user' : null;
}

// The ONE place that types a stored row's authorship for retrieval.
//
//   owner             the owner's own words (typed owner-message types, Slack/iMessage sends, and
//                     every `email_sent` row — those carry direction NULL in the store, which is
//                     exactly why `isOwnerAttributed` refuses them and this classifier does not)
//   owner_instruction the owner instructing an ASSISTANT (`memda-chat` message_sent) — never prose
//   other             another participant's words (message_received/email_received)
//   ai                assistant / tool / system output
//   derived           store-derived artifacts (journals, diaries, summaries, notes, `project` rows)
//   unknown           everything the evidence above cannot attribute
//
// `aiShingleIndex` (lib/ai-shingle-index.js) is OPTIONAL: when supplied, an `owner` row whose text
// overlaps an assistant final at >= AI_ASSISTED_OVERLAP_THRESHOLD is flagged `ai_assisted:true`
// (the author stays `owner` — the caller decides what to do with the flag).
/** @returns {{author:'owner'|'owner_instruction'|'other'|'ai'|'derived'|'unknown', ai_assisted:boolean}} */
function classifyAuthorship(row, { aiShingleIndex = null } = {}) {
  const type = String(row?.memory_type || '').trim().toLowerCase();
  const source = String(row?.source || '').trim().toLowerCase();

  let author;
  if (type === 'writing_exemplar') author = 'owner';
  else if (type === 'writing_rule') author = 'derived';
  else if (AI_AUTHOR_TYPES.has(type)) author = 'ai';
  else if (OTHER_AUTHOR_TYPES.has(type)) author = 'other';
  else if (DERIVED_AUTHOR_TYPES.has(type) || DERIVED_AUTHOR_TYPE_PREFIXES.some((prefix) => type.startsWith(prefix))) author = 'derived';
  else if (type === 'message_sent') author = source === OWNER_INSTRUCTION_SOURCE ? 'owner_instruction' : 'owner';
  else if (type === 'email_sent' || OWNER_MEMORY_TYPES.has(type)) author = 'owner';
  else author = isOwnerAttributed(row) ? 'owner' : 'unknown';

  // A live index decides; without one, the flag a relabel backfill stamped (job-aware context
  // metadata.ai_assisted) is honoured, so a request path that only peeks still excludes known pastes.
  const ai_assisted = author === 'owner'
    ? (aiShingleIndex
      ? aiShingleIndex.overlap(row?.content) >= AI_ASSISTED_OVERLAP_THRESHOLD
      : _parseStored(row?.metadata)?.ai_assisted === true)
    : false;
  return { author, ai_assisted };
}

function _text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createEvidenceResolver({ getDb }) {
  // Resolve one source id to
  // `{ kind, sourceId, content, role, sessionId, turnId, authority, reason }`, or null when no such
  // source exists at all. `role` is null for a source that exists but is not owner evidence, and
  // `reason` then names the fixed refusal. `content` is INTERNAL: callers never serialize it.
  function resolveSource(sourceId) {
    const id = _text(sourceId).trim();
    if (!id) return null;
    if (id.startsWith(PROJECTION_PREFIX)) {
      const key = id.slice(PROJECTION_PREFIX.length);
      if (!key) return null;
      const row = getDb().prepare(
        'SELECT stable_key, session_id, turn_id, kind, text, visible, provenance, authority_json'
        + ' FROM conversation_projection_v2 WHERE stable_key = ?',
      ).get(key);
      if (!row || Number(row.visible) !== 1) return null;
      const base = {
        kind: 'projection',
        sourceId: id,
        content: _text(row.text),
        sessionId: _text(row.session_id),
        turnId: _text(row.turn_id),
        authority: null,
        reason: null,
      };
      // The row's own `kind` says whether it is a prompt at all; `provenance` and the retained
      // custody are what say whether it is the OWNER's. No label is ever trusted on its own.
      if (row.kind !== 'user_prompt') return { ...base, role: null, reason: 'role_mismatch' };
      if (row.provenance !== 'human') {
        return { ...base, role: null, reason: SOURCE_AUTHORITY_UNPROVED };
      }
      const authority = typeof row.authority_json === 'string' && row.authority_json
        ? readStoredSourceAuthority(row.authority_json, {
          stable_key: key, text: _text(row.text), ctm_session_id: _text(row.session_id),
        })
        : null;
      if (authority === null || authority.state !== 'proved'
        || !_plainObject(authority.origin) || authority.origin.actor !== 'owner') {
        return { ...base, role: null, reason: SOURCE_AUTHORITY_UNPROVED };
      }
      // A proved-owner source ALWAYS yields the minimal snapshot a policy-3 write must persist; if it
      // could not be built the proof is not usable as owner evidence (never a silent snapshot-less write).
      const snapshot = authoritySnapshotOf(authority);
      if (snapshot === null) return { ...base, role: null, reason: SOURCE_AUTHORITY_UNPROVED };
      // INTERNAL historical reach: the validated proof's OWN journal root and repositories. The writer
      // uses it to check the note's target scope against the source's actual historical scope; it is
      // never serialized into a note, a refusal or a tool result.
      const sourceScope = Object.freeze({
        session_id: _text(authority.binding.ctm_session_id),
        repository_id: authority.origin.source_repository_id === null
          || authority.origin.source_repository_id === undefined
          ? null : _text(authority.origin.source_repository_id),
        memory_repository_id: authority.origin.source_memory_repository_id === null
          || authority.origin.source_memory_repository_id === undefined
          ? null : _text(authority.origin.source_memory_repository_id),
      });
      return { ...base, role: 'user', authority: snapshot, sourceScope };
    }
    const row = getDb().prepare(
      'SELECT id, content, memory_type, direction, participants, metadata FROM memories WHERE id = ?',
    ).get(id);
    if (!row) return null;
    // A row that EXISTS but is not owner-attributed is reported with `role: null`, so the caller
    // refuses it as a role mismatch (the source is there; it is simply not the owner's voice)
    // rather than pretending the source is missing. Its content is never quoted.
    return {
      kind: 'memory',
      sourceId: id,
      content: _text(row.content),
      role: memoryHumanRole(row),
      sessionId: null,
      turnId: null,
      authority: null,
      reason: null,
    };
  }

  // Validate the whole caller-supplied evidence list. ANY failure refuses the entire write:
  // { ok:false, reason } with nothing resolved and nothing written. Every returned reference is
  // BOUNDED (`source_id`, `revision`, `role`, `quote`, plus the projection authority snapshot) and
  // carries the source content for INTERNAL use only.
  function resolveEvidence(evidence) {
    if (!Array.isArray(evidence) || evidence.length < 1 || evidence.length > MAX_EVIDENCE) {
      return { ok: false, reason: 'invalid_evidence' };
    }
    const resolved = [];
    for (const ref of evidence) {
      if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return { ok: false, reason: 'invalid_evidence' };
      if (typeof ref.role !== 'string' || ref.role.trim().toLowerCase() !== 'user') {
        return { ok: false, reason: 'role_mismatch' };
      }
      if (typeof ref.quote !== 'string') return { ok: false, reason: 'invalid_quote' };
      const quote = ref.quote;
      if (!quote || quote.length > MAX_QUOTE) return { ok: false, reason: 'invalid_quote' };
      const source = resolveSource(ref.source_id);
      if (!source) return { ok: false, reason: 'source_not_found' };
      if (source.role !== 'user') return { ok: false, reason: source.reason || 'role_mismatch' };
      if (typeof ref.revision !== 'string' || ref.revision.trim().toLowerCase() !== hashSourceContent(source.content)) {
        return { ok: false, reason: 'revision_mismatch' };
      }
      // The ONLY change to this path: the quote must be the OWNER's words — for a recognized
      // structured reply, a literal span contained within one decoded answer — never merely a span of the raw
      // envelope. The revision above is still the RAW content's hash, `content` below is still the raw
      // row text, and the write door re-validates the same assertion against that raw source.
      if (!ownerTextIncludes(source.content, quote)) return { ok: false, reason: 'quote_mismatch' };
      // A CALLER-SUPPLIED snapshot is a claim, so it must be well formed before it is compared; a
      // malformed one is refused rather than silently treated as "no snapshot". An ABSENT snapshot is
      // allowed (a new explicit/manual write), but the resolved reference below always carries the
      // source's CURRENT validated snapshot, so what gets persisted is never merely the caller's word.
      const stored = classifyStoredAuthority(ref);
      if (stored.present && !stored.valid) return { ok: false, reason: 'invalid_evidence' };
      if (stored.present) {
        const compared = compareStoredAuthority(ref, source.authority);
        if (!compared.ok) return { ok: false, reason: compared.reason };
      }
      resolved.push({
        source_id: source.sourceId,
        revision: ref.revision.trim().toLowerCase(),
        role: 'user',
        quote,
        kind: source.kind,
        sessionId: source.sessionId,
        turnId: source.turnId,
        // The minimal proof snapshot (projection sources only), read from the VALIDATED custody.
        authority: source.authority,
        // INTERNAL: the source's own proven historical scope (projection sources only). Never
        // persisted and never serialized — the writer's binding check reads it and nothing else does.
        source_scope: source.sourceScope || null,
        // INTERNAL: the exact source content, for the write-door fidelity check only.
        content: source.content,
      });
    }
    return { ok: true, resolved };
  }

  // Re-resolve one PERSISTED reference's source and compare the proof it stored with the proof the
  // source carries NOW. A reference with no stored snapshot is a legacy reference (`legacy:true`); a
  // snapshot that no longer matches is `source_authority_changed` — custody can change while the text
  // stays identical, and a caller-supplied hash is never the comparison.
  function resolveEvidenceAuthority(ref) {
    if (!_plainObject(ref)) return { ok: false, reason: 'invalid_evidence' };
    const source = resolveSource(ref.source_id);
    if (!source) return { ok: false, reason: 'source_not_found' };
    if (source.role !== 'user') return { ok: false, reason: source.reason || 'role_mismatch' };
    return compareStoredAuthority(ref, source.authority);
  }

  return { resolveSource, resolveEvidence, resolveEvidenceAuthority };
}

module.exports = {
  classifyAuthorship,
  createEvidenceResolver,
  hashSourceContent,
  isOwnerAttributed,
  memoryHumanRole,
  AI_ASSISTED_OVERLAP_THRESHOLD,
  OWNER_INSTRUCTION_SOURCE,
  PROJECTION_PREFIX,
  MAX_QUOTE,
  MAX_EVIDENCE,
  OWNER_MEMORY_TYPES,
  REFUSED_LEGACY_CODING_TYPES,
  NON_OWNER_MEMORY_TYPES,
  SOURCE_AUTHORITY_UNPROVED,
};
