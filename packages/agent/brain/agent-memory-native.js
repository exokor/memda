'use strict';

// The NATIVE DOCUMENT read policy.
//
// WHY. A `memory-file` knowledge row derived from a coding-agent memory file is a DOCUMENT — an
// imported, derived artifact — never a human quotation. Production legacy imports carry no
// `agent_memory` verified scope, so automatic recall (which requires that block) always excluded
// them even though the file is still on disk and still says the same thing. This module decides, at
// READ time and from the caller's TRUSTED native binding, whether such a row may be projected as a
// lower-trust derived document, and it owns the ONE deterministic snapshot contract the importer and
// the reader share (`nativeSnapshot`).
//
// WHAT IT PROVES BEFORE AN IMPORTED ROW IS TRUSTED (all of it, every read):
//   * exactly ONE native source memory, whose namespace (`memories.source`) / source id / project /
//     file all agree with the derived row (a raw source and a derived row may never be mixed);
//   * the row's declared kind is one of the four typed kinds and it is neither private, denylist,
//     nor a generated index / startup summary / rollout / journal artifact;
//   * the caller's binding (from CTM's authenticated scope, never from arguments) lists the row's
//     Claude project namespace, or (Codex) exactly this absolute project path;
//   * the local file is the BINDING-DERIVED path, is contained in the binding's provider root, has
//     NO symlink on the provider root or on any segment of the derived path below it, opens with
//     O_NOFOLLOW where the platform supports it, and is a regular file within a 64 KiB raw cap;
//   * the raw file's SHA-256 equals BOTH the source memory's recorded content hash and the derived
//     row's recorded source revision — both are REQUIRED valid SHA-256 digests, never optional;
//   * the re-parsed frontmatter still declares the same supported type, is still non-private, and
//     still yields the imported body/description/name snapshot the row was built from.
//
// WHAT IT NEVER DOES. It never relabels a document as `role: 'user'`, never invents scope on the
// row (`scope_verified` stays absent — the row remains a derived document with its own knowledge id),
// and never returns a source file path in a refusal reason. A file/body cap mismatch is a TYPED
// omission, not a guessed context.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseFrontmatter, contentSha } = require('../adapters/memory-files-common');
// The ONE pure body-current extractor. It is
// dependency-free, so requiring it here opens no cycle; the derived document computes its newest dated
// lines AT READ TIME from the stored body (existing rows carry no extra ingest metadata).
const { latestUpdates } = require('../adapters/memory-file-updates');
// The ONE pure cross-note claim comparison,
// plus its read-only cache (`claimIndexFor`). Dependency-free (it requires nothing from the brain), so
// this edge opens no cycle, and it means the derived document can carry its cross-note `newer:` lines
// from the SAME shared builder the live reader, the stamped proof and the offline judge all use.
const { claimIndexFor, newerLines, noteClaimSupersede } = require('./note-claims');

const RAW_MAX = 64 * 1024; // raw reads are capped at 64 KiB
// The stored readable body bound (buildEntry). It EQUALS the raw-file bound
// the proof already enforces, so no file the proof can read is ever cut or hidden — "a file over
// RAW_MAX stays a typed refusal (source_too_large, unchanged)". The 8,000 it replaces was a proposed
// policy bound, not a measured optimum, and it hid the longest live
// native notes from every agent (a fraction never became recall candidates).
//
// Every use after this change, and what it now does:
//   * nativeSnapshot (:241; `content.length > BODY_MAX` at :258, the cut at :270) — can only be true for
//     content over 64 KiB, i.e. a file the raw proof refuses; such a row still declares
//     `body_truncated: true`, so nothing silently pretends to be whole.
//   * _snapshotMatches (:471) — unchanged: a row that declares itself truncated is still not the
//     snapshot of its file (reachable only for a row an older build wrote).
//   * validateStampedRow (:547) — unchanged: a truncated replica has no complete body (`body_missing`).
//   * readNativeMemory (:716; guard at :733) / _readStampedMemory (:761; guard at :768) — unchanged:
//     `native_body_capped` stays as the reader-side twin, now reachable only for a row another (older)
//     build wrote.
const BODY_MAX = RAW_MAX; // was 8000
const OBJECT_MAX = 200; // the stored summary bound (buildEntry _object)
const SHA_RE = /^[0-9a-f]{64}$/;
const NATIVE_SOURCES = new Set(['claude-memory', 'codex-memory']);
// The four declared native kinds the deterministic import covers.
const TYPES = new Set(['user', 'feedback', 'project', 'reference']);
// The declared native kind maps onto the EXISTING knowledge category vocabulary. project/reference
// keep their own category (work); they are NEVER relabelled as a user preference.
const CATEGORY_OF_TYPE = { feedback: 'preference', user: 'preference', project: 'work', reference: 'work' };
// The four declared native kinds map onto the existing MemoryKind vocabulary.
const KIND_OF_TYPE = { user: 'preference', feedback: 'preference', project: 'project', reference: 'reference' };
const CLAUDE_SUBDIR = 'projects';
const CLAUDE_MEMORY_DIR = 'memory';
const CODEX_LAYOUTS = ['memories', 'memories_v2'];
const CLAUDE_INDEX = 'MEMORY.md';
const CODEX_INDEX = 'MEMORY.md';
const CODEX_SUMMARY = 'memory_summary.md';
const CODEX_ROLLOUT_DIR = 'rollout_summaries';
const CODEX_JOURNAL = 'builder-journal.md';
const OVERRIDE_KEY = 'native_override';
const KNOWN_OVERRIDE_ACTIONS = new Set(['forget', 'correct']);
const OVERRIDE_SCOPES = new Set(['session', 'repository', 'owner']);

function _metadata(raw) {
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: malformed legacy metadata is simply not a native document
  }
}

function _known(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s === '' ? null : s;
}

function _section(text, label) {
  const m = new RegExp(`\\*\\*${label}:\\*\\*\\s*([\\s\\S]*?)(?:\\n\\s*\\n|$)`).exec(text);
  return m ? m[1].trim().replace(/\s+/g, ' ') : null;
}

function _object(description) {
  const d = String(description || '').trim();
  if (d.length <= OBJECT_MAX) return d;
  const sentence = /^[\s\S]*?[.!?](?=\s|$)/.exec(d);
  return (sentence ? sentence[0] : d).slice(0, OBJECT_MAX);
}

function _basename(file) {
  const parts = String(file || '').split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

// The derived document's stable, BOUNDED identity key. The raw `source_id` is a relative path and can
// therefore be arbitrarily long, so it is never used verbatim as a note key; the key is a fixed-width
// digest of the row's proven identity (namespace, project, source id). It is stable across a source
// EDIT (the same file keeps the same key) and it is never the knowledge row id — that stays the real,
// non-derived id the row was imported with.
function nativeNoteKey(identity = {}) {
  const digest = crypto.createHash('sha256')
    .update(`${identity.source || ''}\u0000${identity.project || ''}\u0000${identity.source_id || ''}`)
    .digest('hex');
  return `native:${digest}`;
}

// The originating file's stable identity. Prefer the adapter's `source_id` ("<project>/<file>"); a
// legacy row carries only the absolute path in metadata, so rebuild the same "<project>/<basename>".
function _fileKey(meta, sourceId) {
  const direct = _known(sourceId) || _known(meta.source_id);
  if (direct) return direct;
  const project = _known(meta.project);
  const base = _known(meta.file) ? _basename(meta.file) : null;
  if (project && base) return `${project}/${base}`;
  return _known(meta.file);
}

function _sourceRevision(meta, content) {
  return _known(meta.content_sha) || _known(meta.hash) || contentSha(content);
}

/**
 * Build the derived-DOCUMENT note from a
 * `memory-file` row's OWN fields — the ONE row-only builder shared by the raw-file proof
 * (`readNativeMemory`), the stamped-replica proof (`validateStampedRow`) and the offline judge's
 * projection (`brain/agent-memory-recall.js#noteProjectionForRow`), so the three can never drift on what
 * a native row's note contains. `scope` is the CALLER's: only a reader knows the caller's scope axes, so
 * it is never derived here (and a validator passes null). The key is the row's own stable identity, the
 * SAME `nativeNoteKey` the stamped builder computes.
 *
 * `db` is the caller's OWN brain handle and is
 * OPTIONAL: when present — and the feature's own switch (`MEMDA_NOTE_CLAIM_SUPERSEDE`, default ON)
 * is on — the note gains its cross-note `newer:` lines from the shared read-only claim index; when
 * absent (a caller with no store, or an unreadable one) or switched off it gains none, so the render is
 * unchanged. It never drops or reorders a note — it annotates only.
 */
function derivedNoteFromRow(row, meta, { scope = null, db = null } = {}) {
  const md = _metadata(meta) || {};
  const source = _known(md.source) || 'claude-memory';
  const project = _known(md.source_project) || _known(md.project) || '';
  const type = KIND_OF_TYPE[_known(md.type)] || '';
  // The description (unchanged) is the ordering key for the newest dated body lines.
  const summary = _known(md.source_summary) || _known(row && row.object) || '';
  // The index is READ-ONLY over the caller's store and is shared (cached by
  // `max(valid_from)`) across every note in one read, so building it here per note costs nothing.
  // The feature's own switch (default ON) gates even this read, so `=0` restores today's bytes
  // AND today's read cost — the baseline measures the feature's rise against.
  const claimIndex = db && noteClaimSupersede() ? claimIndexFor(db) : null;
  return {
    key: nativeNoteKey({ source, project, source_id: _fileKey(md, md.source_id) }),
    type, kind: type,
    summary,
    body: _known(md.body) || '',
    why: _known(md.why),
    how_to_apply: _known(md.how_to_apply),
    scope,
    provenance: 'derived-document',
    // The note's as-of date — the file's last write when the ingest stored it, else the
    // row's own write time. Never invented: both are absent -> null, and the renderer omits the line.
    as_of: _asOf(md, row),
    // Computed from the STORED body here, so it works for rows ingested before this field
    // existed (nothing depends on a new ingest field).
    latest_updates: latestUpdates(summary, _known(md.body) || '').latest,
    // The newer value(s) another active note states for THIS note's own (entity,
    // dimension) claims — at most two, newest first. Empty (never null) with no index, so the renderer's
    // "adds no line" rule needs only `length === 0`.
    newer_lines: claimIndex ? newerLines(row && row.id, claimIndex) : [],
  };
}

// The `YYYY-MM-DD` prefix of a stored timestamp, preferring the ingest-recorded file `modified` and
// falling back to the row's `valid_from`. A value with no readable date prefix is "no date" (null).
function _asOf(md, row) {
  return _isoDate(_known(md.modified)) || _isoDate(_known(row && row.valid_from));
}

function _isoDate(value) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value || '');
  return m ? m[1] : null;
}

// Which native source namespace this memory row belongs to. The row's OWN `source` column is the
// row's real identity and wins when present; a metadata namespace that disagrees is not a relabel
// (the row is refused rather than filed under either name).
function _sourceName(memory, meta) {
  const actual = _known(memory.source);
  const declared = _known(meta.source);
  if (actual) {
    if (declared && declared !== actual) return null; // conflicting identity: refuse rather than relabel
    return NATIVE_SOURCES.has(actual) ? actual : null;
  }
  if (declared) return NATIVE_SOURCES.has(declared) ? declared : null;
  // Legacy row with NO namespace anywhere: its memory_type names a typed Claude kind, and the Claude
  // importer predates the Codex one, so it is Claude memory. A Codex row always declares its column.
  return TYPES.has(memory.memory_type) ? 'claude-memory' : null;
}

function _declaredKind(meta, key) {
  if (!Object.prototype.hasOwnProperty.call(meta, key) || meta[key] === undefined) return undefined;
  return _known(meta[key]) || '';
}

// The kind the RAW note text declares. `undefined` means the text carries no frontmatter block at all
// (nothing to cross-check), and '' means the block exists but names no kind. A Codex memory's content IS
// the note file, so this is the one check that can see a `type:` the owner deleted: the adapter's update
// path MERGES its metadata patch (json_patch), so a descriptor that is no longer on disk can survive in
// the stored row and would otherwise keep deriving a note the file no longer declares.
function _declaredContentKind(content) {
  const text = String(content ?? '');
  if (!text.trimStart().startsWith('---')) return undefined;
  const attrs = parseFrontmatter(text).attrs || {};
  const raw = attrs.type;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

// The note kind this memory row imports deterministically, or null when it is not a typed native note.
function _typedKind(memory, meta, source) {
  if (source === 'codex-memory') {
    if (memory.memory_type !== 'codex-memory') return null;
    if (_known(meta.native_role) !== 'note') return null;
    const noteType = _known(meta.note_type);
    if (!TYPES.has(noteType)) return null;
    if (!_known(meta.name) || !_known(meta.description)) return null;
    // A file whose own frontmatter still declares a (different or unsupported) kind is not this note.
    const declared = _declaredContentKind(memory.content);
    if (declared !== undefined && declared !== noteType) return null;
    return noteType;
  }
  // Claude memory: the note's own declared type is authoritative (see memory-file-knowledge.js).
  const declared = _declaredKind(meta, 'type');
  if (declared !== undefined) return TYPES.has(declared) ? declared : null;
  return TYPES.has(memory.memory_type) ? memory.memory_type : null;
}

// A generated / denylist / raw artifact that must NEVER become an auto-native note, recognised from
// the source memory's own recorded identity (mirrors the adapters' exclusion, re-checked here so a
// validator never trusts "the importer already excluded it").
function _isExcludedArtifact(source, meta) {
  const base = _known(meta.file) ? _basename(meta.file) : null;
  if (base && base.toLowerCase().includes('denylist')) return true;
  if (source === 'codex-memory') {
    if (base === CODEX_INDEX || base === CODEX_SUMMARY) return true;
    const rel = _known(meta.source_relative_path) || '';
    if (rel.startsWith(`${CODEX_ROLLOUT_DIR}/`)) return true;
    if (rel === CODEX_JOURNAL || rel.startsWith('builder-journal/')) return true;
    return false;
  }
  return base === CLAUDE_INDEX;
}

/**
 * The ONE deterministic snapshot of a raw native memory row. `buildEntry` (the importer) and
 * `validateNativeRow` (the reader) both go through it, so a stored row can only ever be read back
 * when it still equals the snapshot its own source row deterministically produces — never an
 * arbitrary mixed body or summary that happens to match some other current source.
 *
 * @returns {{ok:true, ...}|{ok:false, reason:string}}
 */
function nativeSnapshot(memory) {
  if (!memory) return { ok: false, reason: 'not_native' };
  const meta = _metadata(memory.metadata);
  if (!meta) return { ok: false, reason: 'source_unresolved' };
  const source = _sourceName(memory, meta);
  if (!source) return { ok: false, reason: 'source_unresolved' };
  if (_isExcludedArtifact(source, meta)) return { ok: false, reason: 'source_generated_artifact' };
  const type = _typedKind(memory, meta, source);
  if (!type) return { ok: false, reason: 'source_type_unsupported' };
  const predicate = _known(meta.name);
  const content = String(memory.content ?? '');
  const object = _object(_known(meta.description) || content.split('\n')[0]);
  if (!predicate || !object) return { ok: false, reason: 'source_unresolved' };
  // An identity this row cannot even name is NOT stringified into one: the row still derives (it is a
  // real typed note), but it is filed with a null identity, so the source-scoped lookup that scopes a
  // successor/retraction never matches it against a named one.
  const sourceId = _fileKey(meta, memory.source_id);
  const bodyTruncated = content.length > BODY_MAX;
  return {
    ok: true,
    source,
    type,
    kind: type,
    category: CATEGORY_OF_TYPE[type] || 'preference',
    predicate,
    object,
    summary: object,
    why: _section(content, 'Why'),
    how_to_apply: _section(content, 'How to apply'),
    body: bodyTruncated ? content.slice(0, BODY_MAX) : content,
    body_truncated: bodyTruncated,
    source_id: sourceId,
    source_project: _known(meta.project),
    file: _known(meta.file),
    source_revision: _sourceRevision(meta, content),
    content,
    memory,
  };
}

function _contextOf(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return null;
  const sessionId = _known(context.session_id);
  if (!sessionId) return null;
  return {
    session_id: sessionId,
    repository_id: _known(context.repository_id),
    // The caller's PORTABLE repository axis and caller class ride the SAME context as data. They
    // are read ONLY by the stamped-replica decision below — the raw-FILE proof never consults them, so a
    // portable identity still cannot reach another machine's checkout (see agent-memory.js#_nativeContext).
    memory_repository_id: _known(context.memory_repository_id),
    remote_caller: context.remote_caller === true,
    allow_global: context.allow_global === true,
    native_memory: context.native_memory && typeof context.native_memory === 'object' ? context.native_memory : null,
  };
}

// The native namespace + imported identity a `memory-file` row declares itself. The row's declared
// namespace is authoritative; a row whose declared namespace is not one of the two native ones is
// never a native document.
function _rowIdentity(row) {
  const meta = _metadata(row && row.metadata_json);
  if (!meta) return null;
  const declared = _known(meta.source);
  if (declared !== null && !NATIVE_SOURCES.has(declared)) return null;
  // A legacy row written before the second source existed stored no namespace; it is Claude memory
  // only because that was the only importer then. Codex rows always declare their namespace.
  const source = declared || 'claude-memory';
  return { meta, source, source_id: _known(meta.source_id), project: _known(meta.source_project) || _known(meta.project), file: _known(meta.file) };
}

function _bindingCandidates(context, source) {
  const native = context && context.native_memory;
  const bindings = native && Array.isArray(native.bindings) ? native.bindings : [];
  return bindings.filter((binding) => binding && binding.source === source && binding.repository_id === context.repository_id);
}

function _lstat(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null; // REPORT: a missing/unreadable path is "not a native document", never a guess
  }
}

// The configured provider root is TRUSTED (it comes from CTM, never from a row or an argument), but
// a SYMLINKED root is still refused ("local file/root symlinks … refuse automatic
// eligibility"). The check runs on the RAW configured path with lstat FIRST: realpathSync would
// resolve the very symlink we are asked to reject, so a `realpath`-then-`lstat` order can never see
// it. Only after the root is proved to be a real directory is the platform path canonicalized (e.g.
// macOS /var -> /private/var) — that canonicalization is deliberate and does NOT bless a symlinked
// configured root. From the canonical root DOWN to the leaf every segment must be a real,
// non-symlink directory (the leaf a real regular file), so an intermediate ancestor or the file
// itself being a symlink also refuses (_safeFileUnder).
function _canonicalRoot(root) {
  try {
    const raw = path.resolve(String(root));
    const rawStat = fs.lstatSync(raw);
    if (rawStat.isSymbolicLink() || !rawStat.isDirectory()) return null;
    const real = fs.realpathSync(raw);
    const stat = fs.lstatSync(real);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

function _safeFileUnder(canonicalRoot, file) {
  if (!canonicalRoot) return null;
  const absFile = path.resolve(file);
  if (absFile === canonicalRoot || !absFile.startsWith(canonicalRoot + path.sep)) return null;
  const rel = path.relative(canonicalRoot, absFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const rootStat = _lstat(canonicalRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  const parts = rel.split(path.sep).filter(Boolean);
  let current = canonicalRoot;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    const stat = _lstat(current);
    if (!stat) return null;
    if (stat.isSymbolicLink()) return null;
    const isLeaf = i === parts.length - 1;
    if (isLeaf) { if (!stat.isFile()) return null; } else if (!stat.isDirectory()) return null;
  }
  return absFile;
}

// Bounded raw read: refuse (never truncate) a file larger than the raw cap, so a body/hash can only
// ever be computed from the WHOLE file. O_NOFOLLOW closes the lstat/read race where the leaf is
// swapped for a symlink between the proof and the open (where the platform supports it), and the
// size is re-checked after the read so a file that grew mid-read is refused rather than hashed short.
function _readRaw(file) {
  let fd = null;
  try {
    const nofollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(file, fs.constants.O_RDONLY | nofollow);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { reason: 'source_unreadable' };
    if (Number(stat.size) > RAW_MAX) return { reason: 'source_too_large' };
    const buf = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buf.length) {
      const read = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (read <= 0) return { reason: 'source_changed_during_read' };
      offset += read;
    }
    const after = fs.fstatSync(fd);
    if (Number(after.size) !== Number(stat.size)) return { reason: 'source_changed_during_read' };
    // Invalid UTF-8 decodes to U+FFFD, which would silently change the text (and its hash): refuse
    // rather than hash a lossy re-encoding.
    const text = buf.toString('utf8');
    if (Buffer.compare(Buffer.from(text, 'utf8'), buf) !== 0) return { reason: 'source_encoding_invalid' };
    return { text };
  } catch {
    return { reason: 'source_unreadable' }; // REPORT: an unreadable/looping-open file is never a native document
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* expected: close of a read-only fd */ } }
  }
}

function _sourceMemoryIds(row) {
  if (!row) return [];
  const raw = row.source_memory_ids;
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return []; // expected: unparsable source_memory_ids cites no memory
  }
}

function _overrideOf(meta) {
  const raw = meta && meta[OVERRIDE_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const action = _known(raw.action);
  if (!action || !KNOWN_OVERRIDE_ACTIONS.has(action)) return null;
  const scope = raw.scope && typeof raw.scope === 'object' && !Array.isArray(raw.scope) ? raw.scope : null;
  const kind = scope ? _known(scope.kind) : null;
  return { action, scope: { kind: kind || '', id: scope ? (_known(scope.id) || '') : '' } };
}

/**
 * The scoped explicit override marker for this EXACT source identity, consulted across EVERY status
 * (a forgotten/replaced native row is retracted or superseded, not active).
 *
 * The exact scope predicate is applied IN SQL, before any LIMIT (there is no LIMIT): a marker is
 * only ever seen by the scope it was recorded for, so no arbitrary page can hide a matching older
 * marker. A caller with NO scope of its own (`scope === null`, the importer) is suppressed by ANY
 * recorded scope — conservative by design.
 *
 * @returns {{ok: true, override: null|{action:string, scope:{kind:string,id:string}}}
 *          | {ok: false, reason: 'override_lookup_failed'}}
 *   An unreadable override store is a TYPED failure: no import/read/mutation may proceed without a
 *   successful suppression lookup (a swallowed error would let a forgotten context resurrect).
 */
function nativeOverrideFor(db, { source, source_id, project = null, scope = null } = {}) {
  if (!db || !NATIVE_SOURCES.has(source) || !source_id) return { ok: true, override: null };
  const anyScope = scope === null || scope === undefined;
  const kind = anyScope ? '' : _known(scope.kind) || '';
  const id = anyScope ? '' : _known(scope.id) || '';
  if (!anyScope && !OVERRIDE_SCOPES.has(kind)) return { ok: false, reason: 'override_lookup_failed' };
  let rows = [];
  try {
    rows = db.prepare(
      "SELECT metadata_json FROM knowledge WHERE extraction_method = 'memory-file' AND json_valid(metadata_json)"
      + " AND COALESCE(json_extract(metadata_json,'$.source'), 'claude-memory') = ?"
      + " AND json_extract(metadata_json,'$.source_id') = ?"
      + " AND COALESCE(json_extract(metadata_json,'$.source_project'), json_extract(metadata_json,'$.project')) IS ?"
      + " AND json_extract(metadata_json,'$.native_override.action') IN ('forget','correct')"
      + ' AND (? = 1'
      + "   OR json_extract(metadata_json,'$.native_override.scope.kind') = 'owner'"
      + "   OR (json_extract(metadata_json,'$.native_override.scope.kind') = ?"
      + "       AND json_extract(metadata_json,'$.native_override.scope.id') = ?))",
    ).all(source, source_id, project, anyScope ? 1 : 0, kind, id);
  } catch {
    return { ok: false, reason: 'override_lookup_failed' };
  }
  for (const row of rows) {
    const override = _overrideOf(_metadata(row.metadata_json));
    if (override) return { ok: true, override };
  }
  return { ok: true, override: null };
}

// Compare the stored derived row to the deterministic snapshot of its own source memory. Every
// readable field the importer wrote must still equal what the contract produces — never just "the
// content matched something".
function _snapshotMatches(row, snap) {
  const md = _metadata(row.metadata_json);
  if (!md) return false;
  const same = (a, b) => (a === undefined ? null : a) === (b === undefined ? null : b);
  if (!same(row.category, snap.category)) return false;
  if (!same(row.predicate, snap.predicate)) return false;
  if (!same(row.object, snap.object)) return false;
  if (!same(md.type, snap.type)) return false;
  if (!same(md.source_summary, snap.summary)) return false;
  if (!same(md.why, snap.why)) return false;
  if (!same(md.how_to_apply, snap.how_to_apply)) return false;
  if (!same(md.body, snap.body)) return false;
  if (md.body_truncated === true) return false; // a truncated import is a bounded omission, not a document
  if (!same(md.source_id, snap.source_id)) return false;
  if (!same(md.source_project, snap.source_project)) return false;
  if (!same(md.file, snap.file)) return false;
  if (!same(md.source_revision, snap.source_revision)) return false;
  return true;
}

/**
 * THE CALLER FACTS of
 * the stamped read, read from the context the caller's own identity was coerced into.
 *
 * A stamped row's eligibility is decided against facts of the CALLER, not of the row: the caller's
 * PORTABLE repository id (its `native_proof.memory_repository_id` must equal it) and the caller CLASS —
 * "this read is being served FOR another machine", whose files are not on this disk, so the
 * origin term is omitted for it. Both ride the caller context as DATA (brain/agent-memory.js
 * `_validateContext` -> `_nativeContext`), never ambient state and never a request body field: the
 * portable id comes from CTM's authenticated scope answer and the caller class only from the wire
 * dispatcher's own identity construction (memory/population-storage-reads.js#_agentMemoryIdentity).
 *
 * A context that carries neither fact (an owner mutation, a direct call, a local caller) yields NO
 * caller facts, so no stamp can match and only the ordinary local proof can admit a row: today's
 * behaviour, byte for byte.
 */
function _callerFacts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    memory_repository_id: _known(raw.memory_repository_id),
    remote_caller: raw.remote_caller === true,
  };
}

// The origin facts of the row, from the ONE origin ledger knowledge-search.js owns (the same object the
// SQL legs ask). Loaded lazily on first use: this module is loaded from brain/agent-memory.js and
// adapters/memory-file-knowledge.js, so a top-level edge into the search module would close a require
// cycle through the brain proxy. A handle that cannot answer is "no facts" — never a failed read.
let _originLedgerFactory = null;
function _rowKnownForeign(db, row) {
  if (!db || !row || row.id === undefined || row.id === null) return false;
  try {
    if (!_originLedgerFactory) _originLedgerFactory = require('./knowledge-search').createOriginLedger;
    return _originLedgerFactory(db).foreignOrigin(row.id) === true;
  } catch {
    // HANDLE: an unreadable origin ledger excludes nothing — the ordinary local proof still runs, and
    // the stamped branch simply never becomes reachable for a local caller.
    return false;
  }
}

/**
 * Validate ONE STAMPED REPLICA — a native row the machine that holds the file
 * proved, and marked with the portable repository id and the revision it proved
 * (`metadata_json.native_proof`). NO FILE IS OPENED: the stamp IS the proof, and the row's own
 * store carries everything the caller receives.
 *
 * The four reasons are closed, and each one is the JS form of exactly one term of the SQL branch in
 * buildScopeFilterSql (see tests-integration/agent-memory-stamped-recall.test.js, the eligibility twin
 * test): 'stamp_missing' (no readable stamp), 'stamp_repository_mismatch' (the stamp does not name the
 * caller's portable repository), 'stamp_revision_mismatch' (the stamp is not the row's own
 * `source_revision`), 'body_missing' (no complete readable body — a truncated import included, since
 * what it omits is the body).
 *
 * @returns {{ok: true, note: object}|{ok: false, reason: string}}
 */
function validateStampedRow({ row, context } = {}) {
  if (!row || row.extraction_method !== 'memory-file') return { ok: false, reason: 'stamp_missing' };
  const meta = _metadata(row.metadata_json);
  if (!meta) return { ok: false, reason: 'stamp_missing' };
  const rawProof = meta.native_proof;
  const proof = rawProof && typeof rawProof === 'object' && !Array.isArray(rawProof) ? rawProof : null;
  const proofRepositoryId = proof && typeof proof.memory_repository_id === 'string' && proof.memory_repository_id
    ? proof.memory_repository_id : null;
  if (!proofRepositoryId) return { ok: false, reason: 'stamp_missing' };
  const caller = _callerFacts(context);
  const portable = caller ? caller.memory_repository_id : null;
  if (!portable || proofRepositoryId !== portable) return { ok: false, reason: 'stamp_repository_mismatch' };
  const proofRevision = proof && typeof proof.revision === 'string' ? proof.revision : null;
  const rowRevision = _known(meta.source_revision);
  if (!proofRevision || !rowRevision || proofRevision !== rowRevision) {
    return { ok: false, reason: 'stamp_revision_mismatch' };
  }
  const body = _known(meta.body);
  if (!body || meta.body_truncated === true) return { ok: false, reason: 'body_missing' };
  return {
    ok: true,
    // The ONE row-only builder. `scope: null` on purpose: only the reader knows the caller's
    // scope axes, and a validator never invents one (readNativeMemory sets the note's scope before
    // returning). The declared kind is mapped by the SAME table the local proof uses; the stamp was
    // written only after that proof passed over the raw file, so the declared kind is the proved one.
    note: derivedNoteFromRow(row, meta, { scope: null }),
  };
}

/**
 * Prove ONE native derived row against the caller's trusted binding. Synchronous, read-only.
 * @returns {{ok: true, ...}|{ok: false, reason: string}}
 */
function validateNativeRow({ db, row, context } = {}) {
  const ctx = _contextOf(context);
  if (!ctx) return { ok: false, reason: 'invalid_context' };
  if (!db || !row || row.extraction_method !== 'memory-file') return { ok: false, reason: 'not_native' };
  const identity = _rowIdentity(row);
  if (!identity || !identity.source_id || !identity.project) return { ok: false, reason: 'source_unresolved' };

  const ids = _sourceMemoryIds(row);
  if (ids.length !== 1) return { ok: false, reason: 'source_ambiguous' };
  const memory = db.prepare('SELECT * FROM memories WHERE id = ?').get(ids[0]);
  if (!memory) return { ok: false, reason: 'source_missing' };
  if (memory.archived_at) return { ok: false, reason: 'source_archived' };

  // The raw source and the derived row must agree on EVERY identity field. The namespace comes from
  // the memory row's own `source` column (a Codex memory's metadata carries no `source` at all, so a
  // metadata-only fallback would mis-file every Codex row as Claude).
  const memMeta = _metadata(memory.metadata);
  if (!memMeta) return { ok: false, reason: 'source_unresolved' };
  const memSource = _known(memory.source);
  if (!memSource || !NATIVE_SOURCES.has(memSource)) return { ok: false, reason: 'source_unresolved' };
  if (memSource !== identity.source) return { ok: false, reason: 'source_mismatch' };
  const memSourceId = _known(memory.source_id);
  if (!memSourceId || memSourceId !== identity.source_id) return { ok: false, reason: 'source_mismatch' };
  const memProject = _known(memMeta.project) || _known(memMeta.source_project);
  if (!memProject || memProject !== identity.project) return { ok: false, reason: 'source_mismatch' };
  const memFile = _known(memMeta.file);
  if (!memFile || memFile !== identity.file) return { ok: false, reason: 'source_mismatch' };
  if (_isExcludedArtifact(memSource, memMeta)) return { ok: false, reason: 'source_generated_artifact' };

  const snap = nativeSnapshot(memory);
  if (!snap.ok) return { ok: false, reason: snap.reason };
  if (snap.source !== identity.source || snap.source_id !== identity.source_id || snap.source_project !== identity.project) {
    return { ok: false, reason: 'source_mismatch' };
  }
  if (!_snapshotMatches(row, snap)) return { ok: false, reason: 'source_snapshot_mismatch' };

  // Both recorded digests are REQUIRED and must be valid SHA-256 of the raw file: neither is optional.
  const recordedSha = _known(memMeta.content_sha) || _known(memMeta.hash);
  if (!recordedSha || !SHA_RE.test(recordedSha)) return { ok: false, reason: 'source_revision_unknown' };
  const rowRevision = _known(identity.meta.source_revision);
  if (!rowRevision || !SHA_RE.test(rowRevision)) return { ok: false, reason: 'source_revision_unknown' };

  const bindings = _bindingCandidates(ctx, identity.source);
  if (!bindings.length) return { ok: false, reason: 'binding_unavailable' };

  const file = identity.file;
  let proven = null;
  for (const binding of bindings) {
    const roots = Array.isArray(binding.roots) ? binding.roots : [];
    const projectPaths = Array.isArray(binding.project_paths) ? binding.project_paths : [];
    if (identity.source === 'claude-memory') {
      const namespaces = Array.isArray(binding.namespaces) && binding.namespaces.length
        ? binding.namespaces
        : [binding.project];
      if (!namespaces.includes(identity.project)) continue;
      for (const root of roots) {
        const canonical = _canonicalRoot(root);
        if (!canonical) continue;
        // The binding-DERIVED native path: <root>/projects/<namespace>/memory/<basename>.
        const derived = path.join(canonical, CLAUDE_SUBDIR, identity.project, CLAUDE_MEMORY_DIR, path.basename(file));
        if (path.resolve(derived) !== path.resolve(file)) continue;
        const safe = _safeFileUnder(canonical, derived);
        if (safe) { proven = safe; break; }
      }
    } else {
      // Codex: the row's declared project must be EXACTLY one of the verified absolute project paths.
      if (!projectPaths.includes(identity.project)) continue;
      const sourceRoot = _known(memMeta.source_root);
      const rel = _known(memMeta.source_relative_path);
      if (!sourceRoot || !rel) continue;
      for (const root of roots) {
        const canonical = _canonicalRoot(root);
        if (!canonical) continue;
        const layout = CODEX_LAYOUTS.map((dir) => path.join(canonical, dir)).find((dir) => path.resolve(dir) === path.resolve(sourceRoot));
        if (!layout) continue;
        if (path.resolve(path.join(sourceRoot, rel)) !== path.resolve(file)) continue;
        const safe = _safeFileUnder(canonical, file);
        if (safe) { proven = safe; break; }
      }
    }
    if (proven) break;
  }
  if (!proven) return { ok: false, reason: 'binding_path_unproven' };

  const raw = _readRaw(proven);
  if (!raw || !raw.text) return { ok: false, reason: (raw && raw.reason) || 'source_unreadable' };
  const rawSha = contentSha(raw.text);

  const parsed = parseFrontmatter(raw.text);
  if (String(parsed.attrs.private).toLowerCase() === 'true') return { ok: false, reason: 'source_private' };
  // The live frontmatter must still declare the SAME supported kind. A missing or changed type is a
  // refusal — never a skipped check.
  const fileType = _known(parsed.attrs.type);
  if (!fileType || !TYPES.has(fileType) || fileType !== snap.type) return { ok: false, reason: 'source_type_changed' };
  if (_known(parsed.attrs.name) !== snap.predicate) return { ok: false, reason: 'source_name_changed' };
  // The imported content must be reproduced EXACTLY by the live file, per source contract:
  //   Claude: "<description>\n\n<body>" trimmed;  Codex: the whole file text trimmed.
  const importedContent = memSource === 'claude-memory'
    ? `${parsed.attrs.description || ''}\n\n${parsed.body}`.trim()
    : raw.text.trim();
  if (String(memory.content ?? '') !== importedContent) return { ok: false, reason: 'source_content_changed' };
  // The live description must still derive the SAME stored summary (never a truncated/edited one).
  if (_object(_known(parsed.attrs.description)) !== snap.summary) return { ok: false, reason: 'source_description_changed' };

  if (recordedSha !== rawSha) return { ok: false, reason: 'source_revision_mismatch' };
  if (rowRevision !== rawSha) return { ok: false, reason: 'source_revision_mismatch' };

  // An explicit, scoped override for this exact source identity always wins: a forgotten/replaced
  // native context is never projected again, whatever the file now says.
  const override = nativeOverrideFor(db, {
    source: identity.source,
    source_id: identity.source_id,
    project: identity.project,
    scope: { kind: ctx.repository_id ? 'repository' : 'session', id: ctx.repository_id || ctx.session_id },
  });
  if (!override.ok) return { ok: false, reason: override.reason };
  if (override.override) return { ok: false, reason: 'native_overridden' };

  return {
    ok: true,
    source: identity.source,
    source_id: identity.source_id,
    project: identity.project,
    file: proven,
    type: snap.type,
    memory,
    meta: identity.meta,
    raw_sha: rawSha,
    revision: 1,
  };
}

/**
 * Project ONE eligible native row as a derived document. Never returns a source path in a refusal.
 * @returns {{ok: boolean, found: boolean, reason?: string, id?, revision?, status?, scope?, note?, evidence?}}
 */
function readNativeMemory({ db, row, context } = {}) {
  const ctx = _contextOf(context);
  if (!ctx) return { ok: false, found: false, reason: 'invalid_context' };
  // THE DISPATCH, on the caller context's own facts. The RAW-FILE proof below can
  // only ever pass on the machine that holds the file, so it decides eligibility for a row that is NOT
  // known to come from another machine, read for a caller on THIS machine. Every other case is a
  // STAMPED REPLICA: a row KNOWN to be foreign (its file is on another disk — the local proof would
  // spend the read, and a candidate slot, only to refuse it), or ANY row when this read is being served
  // FOR another machine — a remote caller's own repository may well be checked out here, and its
  // rows carry the same portable-id stamp.
  if (_rowKnownForeign(db, row) || ctx.remote_caller === true) {
    return _readStampedMemory({ row, context: ctx });
  }
  const validated = validateNativeRow({ db, row, context: ctx });
  if (!validated.ok) return { ok: false, found: false, reason: validated.reason };
  const meta = validated.meta;
  const body = _known(meta.body) || '';
  if (meta.body_truncated === true || body.length > BODY_MAX) {
    return { ok: false, found: false, reason: 'native_body_capped' };
  }
  const scope = {
    kind: ctx.repository_id ? 'repository' : 'session',
    id: ctx.repository_id || ctx.session_id,
  };
  return {
    ok: true,
    found: true,
    id: row.id,
    revision: 1,
    status: row.status,
    scope,
    // The ONE row-only builder; `scope` is the caller's, so only that is passed in. The
    // reader's OWN `db` is passed too, so the live note carries the same cross-note `newer:` lines the
    // offline judge projection does. The key falls out of the row's own identity exactly
    // as it did here and in the stamped builder.
    note: derivedNoteFromRow(row, meta, { scope, db }),
    evidence: [{ source_id: validated.memory.id, revision: contentSha(validated.memory.content ?? ''), role: 'document' }],
    scope_verified: false,
  };
}

/**
 * Project ONE STAMPED REPLICA. The envelope is the SAME SHAPE the raw-file proof returns
 * (id/revision/status/scope/note/evidence/scope_verified), so a caller — and the brief renderer — cannot
 * tell a replica from a locally proved note by anything but its evidence: what differs is only HOW the
 * row was admitted, never what the caller reads. No file and no source memory is opened.
 */
function _readStampedMemory({ row, context: ctx }) {
  const validated = validateStampedRow({ row, context: ctx });
  if (!validated.ok) return { ok: false, found: false, reason: validated.reason };
  const meta = _metadata(row.metadata_json) || {};
  const body = _known(meta.body) || '';
  // The stamp IS the proof, so the stored body bound is the only cap left — and it is a TYPED omission,
  // exactly as on the local path, never a clipped note.
  if (body.length > BODY_MAX) return { ok: false, found: false, reason: 'native_body_capped' };
  const scope = {
    kind: ctx.repository_id ? 'repository' : 'session',
    id: ctx.repository_id || ctx.session_id,
  };
  // The document this replica stands for: the source memory the row cites (the id the WRITING machine
  // stored — a knowledge/memory id, never a path), or the row itself when it cites none.
  const cited = _sourceMemoryIds(row)[0];
  return {
    ok: true,
    found: true,
    id: row.id,
    revision: 1,
    status: row.status,
    scope,
    note: { ...validated.note, scope },
    evidence: [{ source_id: cited || row.id, revision: _known(meta.source_revision), role: 'document' }],
    scope_verified: false,
  };
}

/**
 * The explicit-override marker written INSIDE the caller's own transaction. Pure: it returns the
 * metadata object to persist (the caller merges and writes), so the owner operation stays the only
 * writer.
 */
function nativeOverridePatch(meta, { action, scope } = {}) {
  if (!KNOWN_OVERRIDE_ACTIONS.has(action)) return meta;
  const base = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : {};
  base[OVERRIDE_KEY] = {
    version: 1,
    action,
    at: new Date().toISOString(),
    scope: { kind: (scope && scope.kind) || '', id: (scope && scope.id) || '' },
  };
  return base;
}

module.exports = {
  readNativeMemory,
  validateNativeRow,
  // The ONE row-only derived-document builder the two proofs and the offline
  // judge share, and the cited source-memory ids a native read cites as its evidence (so the judge's
  // projection carries the SAME `sources` the live brief renders).
  derivedNoteFromRow,
  nativeSourceMemoryIds: _sourceMemoryIds,
  // The stamped-replica validator — a proof another machine wrote, validated against the caller
  // facts carried by the read's own context, with no file opened.
  validateStampedRow,
  nativeSnapshot,
  nativeOverrideFor,
  nativeOverridePatch,
  // The shared identity helpers, so the importer's retraction path resolves a source identity with the
  // SAME rules the reader proves it with (one definition, never a drifting copy).
  nativeSourceName: _sourceName,
  nativeFileKey: _fileKey,
  // The bounded, stable derived-document key (`native:<sha256>`), so a caller never receives an
  // unbounded raw source path as the note key.
  nativeNoteKey,
  // The override marker a stored row already carries (or null). The owner operation reads it to make a
  // repeated forget/correct idempotent WITHOUT re-proving a row it has already suppressed.
  nativeRowOverride: (row) => _overrideOf(_metadata(row && row.metadata_json)),
  NATIVE_SOURCES,
  TYPES,
  CATEGORY_OF_TYPE,
  KIND_OF_TYPE,
  RAW_MAX,
  BODY_MAX, // the stored body bound IS the raw-file bound — published so a caller
  // (and the test that pins it) never re-declares the number the proof already enforces.
  OBJECT_MAX,
  OVERRIDE_KEY,
};
