'use strict';

// A Claude Code `feedback` or `user` memory file is already a distilled statement of a durable
// preference, so it becomes one `preference` knowledge row directly, with no LLM call.
//
// Native file lifecycle: the short triple alone is not the identity of a note. buildEntry also
// carries the full readable body and the imported source identity (source namespace + project namespace +
// originating file + content revision), and decideVerdict looks the note up by THAT identity — never by
// title — so the same note name in two projects never merges, two files in one project never collide, and a
// metadata-only correction or a TITLE RENAME in the same file creates a successor instead of being
// confirmed away. Replaying the same revision is a no-op (never a CONFIRM), so polling a note cannot
// inflate times_confirmed.
//
// Two native sources are imported this way: Claude Code memory files (`claude-memory`) and Codex native note
// files (`codex-memory`). Codex import is deliberately narrow — only an ordinary note file whose frontmatter
// declares a typed user/feedback kind and whose note names and describes itself. Generated index / startup
// summary / rollout / builder-journal artifacts stay raw source rows for the generic extractor, and no
// arbitrary prose is ever promoted. The project/source captured here is an import namespace only: it is
// never relabelled as a canonical repository identity or a global trust scope.

const brain = require('../brain');
const { brainWrite } = require('../loops/brain-write');
const createAgentMemoryModule = require('../brain/agent-memory');
const {
  nativeSnapshot,
  nativeOverrideFor,
  nativeSourceName,
  nativeFileKey,
  validateNativeRow,
  NATIVE_SOURCES,
} = require('../brain/agent-memory-native');
// The SAME origin ledger the recall path uses to tell a row this machine
// wrote from a row another machine replicated in. Reused, never re-derived.
const { createOriginLedger } = require('../brain/knowledge-search');
// The raw knowledge-table scan the proof walk needs is stored in the storage layer
// (brain/memory-file-proof-rows.js) — an adapter is not allowed to hold a raw knowledge statement.
const { listActiveMemoryFileRows } = require('../brain/memory-file-proof-rows');

// The reader module is created lazily against the OWNER connection: the adapter never opens its own DB.
let _reader = null;

// Metadata is caller/legacy data: ONLY a non-array object is a metadata container. Unparsable JSON, null,
// a JSON array and a bare scalar all yield {} and never throw.
function _metadata(raw) {
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? {} : raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: unparsable metadata -> no name/description, entry is skipped
  }
}

// Trim only: a project name and a file path keep their case and separators, so two distinct paths never
// collapse into one. ''/null/undefined is "unknown", which never matches a named namespace. Only a
// non-empty string is an identity: a number, object, array or boolean is NOT stringified into one — a
// numeric name/description/source_id/project is simply unknown.
function _known(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s === '' ? null : s;
}

function _rowMetadata(row) {
  return _metadata(row && row.metadata_json);
}

// The source-identity lookup the verdicts and the retraction both use: it lives in the owner module
// (brain/agent-memory.js), so the SQL filter is shared with the reader and can never drift from it.
function _listBySource(options) {
  if (!_reader) _reader = createAgentMemoryModule({ getDb: brain.getDb });
  return _reader.listAgentMemoryBySource(options);
}

// Would this memory row derive a native knowledge row at all? Ingest asks this to choose between the
// update path (re-derive) and the retraction path (the note stopped being an eligible typed note).
// The snapshot contract itself lives in brain/agent-memory-native.js so the importer and the reader can
// never drift apart.
function isEligibleNativeNote(memory) {
  return nativeSnapshot(memory).ok;
}

// memory: { id, memory_type, content, source, source_id, metadata (JSON string or object) }
function buildEntry(memory, ownerName) {
  const snap = nativeSnapshot(memory);
  if (!snap.ok || !ownerName) return null;
  const memMeta = _metadata(memory.metadata);
  return {
    category: snap.category,
    subject: ownerName,
    predicate: snap.predicate,
    object: snap.object,
    confidence: 0.7, // below CONTEXT_CONFIDENCE.preference: a coding-agent memory file never reaches the always-on L1 prefs
    extraction_method: 'memory-file',
    source_memory_ids: [String(memory.id)],
    metadata: {
      // Existing readable fields, preserved verbatim.
      file: snap.file,
      why: snap.why,
      how_to_apply: snap.how_to_apply,
      project: snap.source_project,
      // The source file's last-write time (ISO) the adapter recorded
      // (`claude-memory.js:71` / `codex-memory.js`), so a NEW row's derived note can render its as-of
      // date. It rides the derived row's own metadata and never affects the row's identity/revision or
      // its supersession (a legacy row with none simply renders no as-of line).
      modified: _known(memMeta.modified) || null,
      // The native source namespace, the declared typed kind, the full note body and the source
      // identity/revision the verdict compares. The project namespace is stored as an import namespace
      // only — no repository/global scope is inferred from it.
      source: snap.source,
      type: snap.type,
      native_revision: 1,
      body: snap.body,
      body_truncated: snap.body_truncated,
      source_id: snap.source_id,
      source_revision: snap.source_revision,
      source_project: snap.source_project,
      source_summary: snap.summary,
    },
  };
}

// The identity a source row is filed under, rebuilt from the memory row itself (never from a title). Both
// halves are required: with no resolved native namespace the lookup must not run at all, or a row whose
// identity is unknown/refused could match — and retract — a row belonging to the other namespace.
function _sourceIdentity(memory) {
  if (!memory || !memory.id) return null;
  const meta = _metadata(memory.metadata);
  const source = nativeSourceName(memory, meta);
  if (!source) return null; // unknown/conflicting namespace: nothing can be scoped, so nothing is looked up
  const sourceId = nativeFileKey(meta, memory.source_id);
  if (!sourceId) return null; // no source identity: nothing can be scoped, so nothing is looked up
  return {
    source,
    source_id: sourceId,
    project: _known(meta.source_project) || _known(meta.project),
    file: _known(meta.file),
  };
}

// The statuses that keep a stored revision "known". `retracted` is deliberately absent --
// the file was deleted (or stopped being an eligible note), so a re-created file with the same
// content is a new note and keeps today's ADD behaviour.
const KNOWN_REVISION_STATUSES = new Set(['active', 'superseded', 'disputed']);

// Is this exact (identity, revision) already filed, under ANY status? Read through the same owner
// lookup decideVerdict uses, so the two answers can never drift apart.
function _revisionAlreadyFiled(identity, revision) {
  if (!revision) return false; // no revision stored: nothing can be matched, so nothing is "known"
  return _listBySource({ ...identity, status: 'all' })
    .some((row) => KNOWN_REVISION_STATUSES.has(row.status) && _known(_rowMetadata(row).source_revision) === revision);
}

// A STORED BOUND THAT NO LONGER APPLIES IS
// STALE. The importer stores the WHOLE readable body (brain/agent-memory-native.js BODY_MAX equals the
// 64 KiB raw-file bound the proof already enforces), so a stored row whose stored body is SHORTER than the
// body this import derives from the very same revision of the file was cut by an older build's fixed bound
// and is not the document the file holds. Rewriting it is the heal, and it is decided from the row's OWN
// metadata: no list of ids is ever special-cased, and any future stored bound that stops applying is covered
// by the same rule.
//
// IT IS THE LENGTH COMPARISON, APPLIED WHETHER OR NOT THE FLAG IS SET. Trusting `body_truncated === true`
// alone made a file OVER the raw cap (stored legitimately CUT at RAW_MAX, flag true) stale on every
// re-derivation, so `decideVerdict` churned a new successor id each pass — "the heal happens at most once
// per row" became false. A row cut at the old 8,000 bound is still healed (the freshly derived body is
// longer, so it is shorter than the import); a row cut at RAW_MAX matches the new derivation and NOOPs.
// A missing stored body is stale only when the imported body is non-empty (a legacy row that stored none).
function _staleStoredBound(row, entry) {
  const stored = _known(_rowMetadata(row).body);
  const imported = _known(entry && entry.metadata ? entry.metadata.body : null);
  if (!imported) return false;
  return (stored || '').length < imported.length;
}

// The rows of an identity set THIS machine owns: a row the origin ledger calls FOREIGN is excluded. The
// ledger is the ONE source of that fact (`brain/knowledge-search.js` — the same `createOriginLedger` the
// proof stamp below already reads, reused, never re-derived). A handle that cannot answer is "no
// facts", so every row behaves as local — today's behaviour, never a failed import.
function _localOriginRows(rows) {
  let ledger = null;
  try {
    ledger = createOriginLedger(brain.getDb());
  } catch {
    return rows; // HANDLE: no readable origin ledger excludes nothing
  }
  if (!ledger || typeof ledger.foreignOrigin !== 'function') return rows;
  return rows.filter((row) => !ledger.foreignOrigin(row.id));
}

// Verdicts: {kind:'ADD'} | {kind:'SUPERSEDE', oldIds} | {kind:'NOOP', targetId}. NOOP is internal to this
// adapter (recordMemoryFileKnowledge drops it); commitThinkExtraction only understands CONFIRM/SUPERSEDE/ADD.
//
// The lookup is by SOURCE IDENTITY (namespace + project + originating file), filtered in SQL before its
// LIMIT, so a title change in the same file still finds the row it supersedes and neither unrelated
// same-title rows nor a title rename can hide it.
function decideVerdict(entry) {
  const meta = entry.metadata || {};
  const sourceId = _known(meta.source_id);
  const revision = _known(meta.source_revision);
  if (!sourceId) return { kind: 'ADD' }; // no source identity: nothing to scope a successor against
  const identity = {
    source_id: sourceId,
    project: _known(meta.source_project),
    file: _known(meta.file),
    source: _known(meta.source),
  };
  const rows = _listBySource({ ...identity, status: 'active' });
  if (!rows.length) {
    // Note maintenance (memory/note-dedupe.js) never rewrites a note; it marks a merged
    // note `superseded` and leaves it stored. Without this check the next read of the SAME unchanged
    // file finds no ACTIVE row and ADDs a second active row for the same content -- the maintenance
    // is undone and a duplicate appears. A row already filed under this exact identity and revision
    // means the note is already known: nothing is added and nothing is changed.
    if (_revisionAlreadyFiled(identity, revision)) return { kind: 'NOOP' };
    return { kind: 'ADD' };
  }
  // Rows this machine does not own are REPORTED, never touched — so they are excluded from
  // the heal decision (a foreign stale row can never trigger a heal here) and from the supersede set (the
  // successor replaces only THIS machine's stale row). The revision-filed test still sees the whole set, so
  // a replica that already holds this revision is a NOOP rather than a duplicate local row.
  const localRows = _localOriginRows(rows);
  // Same revision of the same file already exists: this is a replay. NOOP rather than CONFIRM, so polling
  // the same note cannot inflate times_confirmed — UNLESS a local row is stale: a row an
  // older build cut is rewritten whole as a successor, so a re-import heals it. A replay of an already-whole
  // row is still a NOOP, so the heal happens at most once per row.
  const sameRevision = revision ? rows.filter((row) => _known(_rowMetadata(row).source_revision) === revision) : [];
  const localIds = new Set(localRows.map((row) => row.id));
  const staleLocal = sameRevision.some((row) => localIds.has(row.id) && _staleStoredBound(row, entry));
  if (sameRevision.length && !staleLocal) return { kind: 'NOOP' };
  // A changed body, a renamed title (or a legacy row that stored no revision/body) becomes a successor; the
  // old row is superseded exactly once — and only a row this machine owns is ever superseded.
  return { kind: 'SUPERSEDE', oldIds: localRows.map((row) => row.id) };
}

// The explicit manual override recorded against this EXACT source identity (namespace + source id +
// project), consulted across EVERY status. The importer has no caller scope of its own, so ANY recorded
// scope blocks re-derivation — a later file revision must never resurrect an explicitly forgotten/replaced
// native context.
//
// A FAILED suppression lookup is a TYPED refusal, not "no known override": proceeding without it is exactly
// how a forgotten native context would resurrect. It is raised (not swallowed) so the ingest loop's
// report path records it and no row is derived from an unverified suppression state.
function _overrideLookup(entry) {
  const meta = entry && entry.metadata ? entry.metadata : {};
  const source = _known(meta.source);
  const sourceId = _known(meta.source_id);
  if (!source || !sourceId) return { ok: true, blocked: false };
  const result = nativeOverrideFor(brain.getDb(), {
    source,
    source_id: sourceId,
    project: _known(meta.source_project),
    scope: null, // the importer has no caller scope: any recorded scope blocks
  });
  if (!result.ok) {
    const error = new Error('native override lookup unavailable');
    error.code = 'MEMDA_NATIVE_OVERRIDE_UNAVAILABLE';
    throw error;
  }
  return { ok: true, blocked: Boolean(result.override) };
}

// Returns { added, confirmed, superseded } counts (zeros when the memory yields no knowledge, or when the
// same revision of the same file has already been recorded).
async function recordMemoryFileKnowledge(memory) {
  const entry = buildEntry(memory, brain.getOwnerName());
  if (!entry) return { added: 0, confirmed: 0, superseded: 0 };
  const lookup = _overrideLookup(entry);
  if (lookup.blocked) return { added: 0, confirmed: 0, superseded: 0 };
  const verdict = decideVerdict(entry);
  if (verdict.kind === 'NOOP') return { added: 0, confirmed: 0, superseded: 0 };
  const result = await brainWrite('commitThinkExtraction', { verdicts: [{ entry, verdict }], classifications: [], doneMemoryIds: [] });
  return { added: result.insertedIds.length, confirmed: result.confirmedIds.length, superseded: result.supersededIds.length };
}

function lookupMemory(source, sourceId) {
  return brain.getDb().prepare('SELECT id, source, source_id, memory_type, content, metadata FROM memories WHERE source = ? AND source_id = ?').get(source, sourceId) || null;
}

function _ids(raw) {
  try { const parsed = JSON.parse(raw || '[]'); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; /* expected: unparsable source_memory_ids cites no memory */ }
}

// A deleted (or newly ineligible) native note takes its derived knowledge with it. The rows are found by
// SOURCE IDENTITY — never by the note's current title — and only a row that cites exactly this memory is
// retracted: a legacy row that also cites other, independent sources is left alone (its corroboration did
// not vanish) and reported for later audit instead of being silently deleted. Returns the retracted count.
async function retractMemoryFileKnowledge(memory) {
  const identity = _sourceIdentity(memory);
  if (!identity) return 0;
  const rows = _listBySource({ ...identity, status: 'active' });
  const cited = rows.filter((row) => _ids(row.source_memory_ids).includes(String(memory.id)));
  const single = cited.filter((row) => _ids(row.source_memory_ids).length === 1);
  const shared = cited.filter((row) => _ids(row.source_memory_ids).length !== 1);
  if (shared.length) {
    console.error(`[memory-file] retraction skipped rows cited by more than one source (audit): ${shared.map((row) => row.id).join(', ')}`); // REPORT
  }
  for (const row of single) await brainWrite('updateKnowledgeStatus', row.id, 'retracted');
  return single.length;
}

// ── The local PROOF STAMP ───────────────────────────────────────────────────────
//
// A native note can only be PROVEN on the machine that holds its file (the binding → symlink-free
// path → SHA equality proof in brain/agent-memory-native.js). A replica on another machine can never
// run that proof, so the machine that CAN run it records the fact it just did:
//
//   knowledge.metadata_json.native_proof = { memory_repository_id, revision }
//
// and removes it again the moment the proof stops passing (the file moved, the checkout is no longer
// registered, the folder became a symlink). Both directions are written ONLY when the stored value
// would actually change, so a tick over an unchanged tree writes 0 rows.
//
// THE PROOF IS NOT RE-IMPLEMENTED HERE. Every row is put through the ONE runtime validator
// (`validateNativeRow`) with a context built from the repository entry CTM published,
// so "the proof that stamps" and "the proof that reads" are the same code path and cannot drift.
//
// The one thing this module owns is the WRITE, and it rides the ordinary seam: brainWrite's
// `commitNativeProof` opcode (loops/brain-custom-writes.js, whitelisted in
// brain/owner-call-whitelist.js), so a read-only ingest worker reaches the owner's write connection
// exactly as every other write does.
const PROOF_KEY = 'native_proof';
// The validator requires a non-empty session id; the import loop is not a session, and the scope it
// proves against is the REPOSITORY (the binding carries the repository identity), never this string.
const STAMP_SESSION_ID = 'ingest-native-stamp';

// The stored stamp, normalised: both halves must be non-empty strings or there is no stamp.
function _storedProof(meta) {
  const raw = meta ? meta[PROOF_KEY] : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = _known(raw.memory_repository_id);
  const revision = _known(raw.revision);
  return id && revision ? { memory_repository_id: id, revision } : null;
}

function _sameProof(a, b) {
  if (!a || !b) return a === b || (!a && !b);
  return a.memory_repository_id === b.memory_repository_id && a.revision === b.revision;
}

// The row's OWN revision — the value the validator just compared to the raw file hash. A row whose
// metadata carries no readable revision can never be stamped (there would be nothing to compare on the
// reader's side), so it is refused rather than stamped with a null.
function _rowRevision(row) {
  return _known(_rowMetadata(row).source_revision);
}

// Try every registered repository entry in turn; the first one whose bindings PROVE the row wins. The
// entries are exactly the objects CTM's route answered (one per registered repository that resolved a
// portable id), so their `native_memory.bindings` are the SAME objects the scope answer builds.
function _proveAgainst(db, repositories, row) {
  const failures = [];
  for (const entry of repositories) {
    if (!entry || typeof entry !== 'object') continue;
    const repositoryId = _known(entry.repository_id);
    const portableId = _known(entry.memory_repository_id);
    const native = entry.native_memory && typeof entry.native_memory === 'object' ? entry.native_memory : null;
    const bindings = native && Array.isArray(native.bindings) ? native.bindings : null;
    if (!repositoryId || !portableId || !bindings || !bindings.length) continue;
    const proven = validateNativeRow({
      db,
      row,
      context: {
        session_id: STAMP_SESSION_ID,
        repository_id: repositoryId,
        allow_global: false,
        native_memory: { version: native.version || 1, bindings },
      },
    });
    if (proven.ok) return { ok: true, proof: { memory_repository_id: portableId, revision: _rowRevision(row) } };
    if (proven && typeof proven.reason === 'string' && proven.reason) failures.push(proven.reason);
  }
  // Nothing is registered for this machine at all: the validator's own reason for "no binding names
  // this row" is the honest one (it is also what it answers for a binding that does not match).
  return { ok: false, reason: failures.length ? failures[0] : 'binding_unavailable' };
}

// The ONE write: brainWrite resolves `commitNativeProof` (loops/brain-custom-writes.js) on this
// process's own connection when it holds the brain read-write, or routes it to the brain owner when
// it does not. Both failure shapes become the same FIXED, counted reasons — a SQLite or IPC message
// could carry a private path or a host name.
async function _writeProof(rowId, metadataJson) {
  try {
    const result = await brainWrite('commitNativeProof', { row_id: rowId, metadata_json: metadataJson });
    return result && result.ok ? { ok: true } : { ok: false, reason: 'write_failed' };
  } catch (err) {
    // REPORT: fixed reason codes only. `write_unavailable` is brainWrite's own
    // MEMDA_BRAIN_WRITE_UNAVAILABLE ("no writable brain and no brain owner here") — the one
    // outcome that says "this process could not write at all", so it stays distinguishable.
    return { ok: false, reason: err && err.code === 'MEMDA_BRAIN_WRITE_UNAVAILABLE' ? 'write_unavailable' : 'write_failed' };
  }
}

async function _storeProof(row, nextProof) {
  const meta = { ..._rowMetadata(row) };
  if (nextProof) meta[PROOF_KEY] = nextProof;
  else delete meta[PROOF_KEY];
  return _writeProof(row.id, JSON.stringify(meta));
}

/**
 * Stamp (or unstamp) every ACTIVE native row this machine can prove.
 *
 * @param {object} input
 * @param {Array} input.repositories the repository entries CTM answered (one per registered
 *        repository that resolved a portable id): `{ memory_repository_id, repository_id,
 *        native_memory: { bindings } }`. An EMPTY list is a valid answer ("nothing is registered for
 *        this machine"): every stamped row loses its stamp, exactly as a removed registration does.
 * @returns {Promise<{stamped:number, unstamped:number, unchanged:number,
 *          refused: Object<string, number>}>}
 */
async function stampNativeProofs({ repositories } = {}) {
  const counts = { stamped: 0, unstamped: 0, unchanged: 0, refused: {} };
  const refuse = (reason) => {
    const key = _known(reason) || 'proof_failed';
    counts.refused[key] = (counts.refused[key] || 0) + 1;
  };
  let db = null;
  try {
    db = brain.getDb();
  } catch {
    refuse('store_unavailable'); // REPORT: no readable store = nothing can be proven here
    return counts;
  }
  let rows = [];
  try {
    // `SELECT *`: the proof reads the row's OWN identity columns (predicate/object/source_memory_ids)
    // as well as its metadata, so a partial projection would refuse every row with `source_unresolved`.
    rows = listActiveMemoryFileRows(db);
  } catch {
    refuse('store_unavailable'); // REPORT: a failed read proves nothing; the next tick retries
    return counts;
  }
  const ledger = createOriginLedger(db);
  const entries = Array.isArray(repositories) ? repositories : [];
  for (const row of rows) {
    if (!row || !row.id) continue;
    // Another machine's row is never stamped and never unstamped here — its proof belongs to
    // the machine that holds the file, and its absence of a stamp is that machine's business.
    if (ledger.foreignOrigin(row.id)) {
      refuse('foreign_origin');
      continue;
    }
    const current = _storedProof(_rowMetadata(row));
    const proven = _proveAgainst(db, entries, row);
    if (!proven.ok) {
      // The row carries no proof, and the reason it does not is counted (an unregistered
      // namespace, a symlinked folder, a file that no longer matches its revision, ...).
      if (!current) {
        refuse(proven.reason);
        continue;
      }
      // The proof stopped holding — the stamp comes off, through the same write path.
      const removed = await _storeProof(row, null);
      if (removed.ok) counts.unstamped += 1;
      else refuse(removed.reason);
      continue;
    }
    if (_sameProof(current, proven.proof)) {
      counts.unchanged += 1; // Nothing changed, nothing was written
      continue;
    }
    const written = await _storeProof(row, proven.proof);
    if (written.ok) counts.stamped += 1;
    else refuse(written.reason);
  }
  return counts;
}

module.exports = {
  NATIVE_SOURCES,
  buildEntry,
  decideVerdict,
  recordMemoryFileKnowledge,
  retractMemoryFileKnowledge,
  lookupMemory,
  isEligibleNativeNote,
  stampNativeProofs,
};
