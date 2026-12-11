'use strict';

// The REVERSIBLE knowledge audit.
//
// A production census of the knowledge store found many active rows with absent/empty source
// refs and a large number of normalized-triple excess rows. Those are audit SIGNALS,
// never deletion authority: scope and evidence decide. This module therefore CLASSIFIES one
// bounded page of rows and, at most, quarantines the two classes that are safe to reverse —
// retired-heuristic noise and supported EXACT duplicates — by moving `status` to the existing
// `disputed` value and stamping the exact prior state into metadata. Nothing is deleted, no
// schema/table/status is added, and no row is touched without a manifest that names its
// complete-row hash.
//
// Factory over `getDb` (never opens, initializes or migrates a database): the same code runs on the
// owner's write connection (through workers/brain-owner-worker.js -> loops/brain-custom-writes.js)
// and — read-only — under bin/agent-memory-audit.js.
//
//   buildAuditManifest({afterRowid,limit})  one page of at most `limit` rows in rowid order
//   applyAuditManifest({manifest})          one IMMEDIATE transaction, all-or-nothing quarantine
//   restoreAuditManifest({receipt})         one IMMEDIATE transaction, exact reverse of a receipt
//
// Protection wins over every cleanup rule: canonical `agent-memory` / native `memory-file` rows,
// any row whose metadata carries an `agent_memory` block, and any row whose source evidence is
// native (claude-memory/codex-memory) or positively owner-authored are classified `valuable` and
// never become candidates. A malformed metadata document is never a candidate either, so a row we
// cannot read can never accidentally look safe.
//
// The two quarantine classes are exactly: unprotected rows from the retired regex extractor
// (`noise`/`retired_heuristic`) and supported duplicates that are equal on EVERY persisted column
// except the unique `id` (`duplicate`/`exact_duplicate` — see DUPLICATE_COLUMNS below).
// For every OTHER active row, missing/invalid/unresolvable provenance is report-only (`unsupported`)
// — never grounds for quarantine.
//
// Provenance is checked BEFORE the retired-heuristic rule, deliberately: an extraction METHOD can
// never substitute for evidence. Rows from the legacy extractor are NOT inferred to be
// unimportant from `extraction_method='heuristic'` alone — a heuristic row still has to resolve
// every source ref and prove it is neither native nor owner-authored before it can qualify as
// noise; anything unsupported stays report-only. This is intentionally the more conservative
// reading: a heuristic row whose refs are missing, unresolvable, native or owner-authored is
// protected or reported, never quarantined.
//
// A row that already carries an `agent_memory_audit` stamp is likewise report-only: re-stamping it
// under a fresh manifest would overwrite the first quarantine's recovery provenance.
//
// `before_hash`/`after_hash` in a result are relative to the CALL: for quarantine, before = the
// active row, after = the disputed row; for restore, before = the disputed row, after = the
// restored row. Both are SHA-256 over the complete DB row serialized as sorted-key JSON, so the
// digest does not depend on SELECT column order.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { isOwnerAttributed, REFUSED_LEGACY_CODING_TYPES } = require('./agent-memory-evidence');
const createAgentMemoryIntegrityAudit = require('./agent-memory-integrity-audit');

const MANIFEST_VERSION = 1;
const POLICY_VERSION = 1;
// The EXPLICIT integrity policy. Additive: no-argument manifests stay policy 1.
const INTEGRITY_POLICY_VERSION = createAgentMemoryIntegrityAudit.INTEGRITY_POLICY_VERSION;
const POLICY_BY_NAME = Object.freeze({ legacy: POLICY_VERSION, integrity: INTEGRITY_POLICY_VERSION });
const POLICY_NAMES = Object.freeze([...Object.keys(POLICY_BY_NAME)]);
const MAX_PAGE_ROWS = 200;
const MAX_BATCH_ROWS = 200;
// Domain separator: the database identity is a path hash, so it must not collide with a row hash.
const DATABASE_ID_DOMAIN = 'memda.agent-memory-audit.database.v1';
const AUDIT_STAMP_KEY = 'agent_memory_audit';
const ACTIVE = 'active';
const DISPUTED = 'disputed';
// Canonical/native writers (brain/agent-memory.js, adapters/memory-file-*.js): never a candidate.
const NATIVE_EXTRACTION_METHODS = new Set(['agent-memory', 'memory-file']);
// The retired regex extractor (bin/brain-purge-legacy-ctm.js's `knowledge_heuristic` rule).
const RETIRED_HEURISTIC_METHODS = new Set(['heuristic']);
// Native file-source namespaces stored in knowledge metadata (adapters/memory-file-adapter.js).
const NATIVE_SOURCE_NAMESPACES = new Set(['claude-memory', 'codex-memory']);
const CLASSIFICATIONS = ['valuable', 'superseded', 'archive', 'noise', 'duplicate', 'unsupported'];
const CANDIDATE_CLASSIFICATIONS = new Set(['noise', 'duplicate']);
const HEX64 = /^[0-9a-f]{64}$/;
// The fixed reason a row whose cited source cannot prove WHO composed it is reported with. NOT a
// candidate: "we could not prove the owner authored this" is never "we proved a machine did".
const SOURCE_AUTHORITY_UNKNOWN = 'source_authority_unknown';

// EXACT duplicate = equality of EVERY persisted `knowledge` column except the unique `id` (and the
// implicit rowid). Reviewed against `CREATE TABLE knowledge` in brain/schema.js plus every
// `ALTER TABLE knowledge ADD COLUMN` in brain/migrations.js:
//   identity:          category, subject, predicate, object
//   provenance:        confidence, source_memory_ids, extraction_method, metadata_json
//   temporal validity: first_seen, last_confirmed, valid_from, valid_to
//   confirmation:      times_confirmed, superseded_by
//   graph links:       subject_entity_id, object_entity_id
//   lifecycle:         status
// `status` is additionally pinned to `active` by the predicate below, and a candidate is only ever
// classified while active, so an active row can never match an inactive one.
//
// Widening or narrowing this list is a POLICY change: two rows that differ in validity window, graph
// link or confirmation history are not the same fact, and quarantining one would drop meaning the
// other still carries. The list is a frozen module constant, never caller input, so the generated SQL
// below is one fixed statement — no caller column interpolation exists.
const DUPLICATE_COLUMNS = Object.freeze([
  'category', 'subject', 'predicate', 'object',
  'confidence', 'source_memory_ids', 'extraction_method', 'metadata_json',
  'first_seen', 'last_confirmed', 'valid_from', 'valid_to',
  'times_confirmed', 'superseded_by',
  'subject_entity_id', 'object_entity_id',
  'status',
]);
// Null-safe (`IS ?`): a NULL column only ever matches NULL, never a value.
const DUPLICATE_MATCH_SQL = DUPLICATE_COLUMNS.map((column) => `k.${column} IS ?`).join('\n                AND ');

// Caller input must be an actual string: no String(object) coercion, ever.
function _s(value) {
  return typeof value === 'string' ? value : '';
}

// Deterministic JSON: object keys sorted, arrays in order. The manifest digest and the row hash
// both depend on this being stable across processes and SELECT column orders.
function _stableJson(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(_stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${_stableJson(value[key])}`).join(',')}}`;
}

function _sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

// The complete-row digest the manifest binds a review to.
function computeRowHash(row) {
  return _sha256(_stableJson(row));
}

function _error(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function _refuse(reason) {
  return { ok: false, reason: String(reason) };
}

// Malformed legacy metadata (unparsable, an array, or a bare scalar) is never a note container and
// is never a candidate. A missing document is not malformed — it simply carries nothing.
function _parseMetadata(raw) {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false }; // expected: malformed legacy metadata -> row is report-only, never a candidate
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  return { ok: true, value: parsed };
}

// `source_memory_ids` must be a non-empty JSON array of non-empty strings. Anything else is missing
// provenance, which is report-only.
function _parseRefs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false }; // expected: unparsable refs -> reported as unsupported, never a candidate
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return { ok: false };
  const ids = [];
  for (const entry of parsed) {
    if (typeof entry !== 'string' || !entry.trim()) return { ok: false };
    ids.push(entry);
  }
  return { ok: true, ids };
}

// Strict number API: no String() coercion, ever. A string, boolean, array or float is NOT a
// cursor/limit — `Number(String(value))` would accept `[]`→0, `true`→1 and `'12'`→12, so the
// caller-side (CLI) contract must be enforced here too, not trusted.
//
// Exponent NOTATION is not detectable here and is not claimed to be: the JavaScript numeric literal
// `1e2` simply IS the number 100, so it is a valid integer cursor/limit exactly like `100`. Only the
// STRING `'1e2'` is refused, and the CLI's strict decimal regex is what refuses it.
function _strictInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function _cursor(value) {
  if (value === null || value === undefined) return 0;
  const n = _strictInt(value);
  if (n === null || n < 0) {
    throw _error('AUDIT_INVALID_CURSOR', 'afterRowid must be a non-negative safe integer');
  }
  return n;
}

function _pageLimit(value) {
  if (value === null || value === undefined) return MAX_PAGE_ROWS;
  const n = _strictInt(value);
  if (n === null || n < 1 || n > MAX_PAGE_ROWS) {
    throw _error('AUDIT_INVALID_LIMIT', `limit must be a safe integer in 1..${MAX_PAGE_ROWS}`);
  }
  return n;
}

function createAgentMemoryAudit({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new Error('agent-memory-audit requires a getDb function');

  let statements = null;
  let statementsDb = null;

  // Prepared once per connection: one page read, one by-id read, one survivor lookup (null-safe `IS`
  // compares over every compared column) and one source-existence read. No whole-table JS arrays,
  // ever.
  function _stmts() {
    const db = getDb();
    if (db !== statementsDb) {
      statementsDb = db;
      statements = {
        page: db.prepare('SELECT k.rowid AS rowid, k.* FROM knowledge k WHERE k.rowid > ? ORDER BY k.rowid LIMIT ?'),
        byId: db.prepare('SELECT k.rowid AS rowid, k.* FROM knowledge k WHERE k.id = ?'),
        // The survivor a row is an EXACT duplicate of: identical on EVERY compared column
        // (DUPLICATE_COLUMNS — the whole persisted row bar `id`/rowid), still active, and strictly
        // earlier in rowid order.
        duplicate: db.prepare(`SELECT k.rowid AS rowid, k.* FROM knowledge k
            WHERE k.rowid < ?
              AND k.status = 'active'
              AND ${DUPLICATE_MATCH_SQL}
            ORDER BY k.rowid LIMIT 1`),
        sourceMemory: db.prepare('SELECT id, source, memory_type, direction, participants, metadata FROM memories WHERE id = ?'),
      };
    }
    return statements;
  }

  // Canonical database identity: the `main` file from PRAGMA database_list, realpath'd. Never a
  // guess from the connection name or the caller's argument string.
  function _databaseId() {
    const rows = getDb().prepare('PRAGMA database_list').all();
    const main = rows.find((row) => String(row.name) === 'main');
    const file = main && main.file ? String(main.file) : '';
    if (!file) throw _error('AUDIT_NO_DATABASE_FILE', 'the main database has no file path');
    const canonical = fs.realpathSync(file);
    return _sha256(`${DATABASE_ID_DOMAIN}\n${canonical}`);
  }

  function _protection(row, meta) {
    if (NATIVE_EXTRACTION_METHODS.has(_s(row.extraction_method))) return 'native_extraction_method';
    if (meta.ok && meta.value && Object.prototype.hasOwnProperty.call(meta.value, 'agent_memory')) {
      return 'agent_memory_metadata';
    }
    if (meta.ok && meta.value && NATIVE_SOURCE_NAMESPACES.has(_s(meta.value.source))) {
      return 'native_source_namespace';
    }
    return null;
  }

  // A stored memory row's own type, normalized the way `isOwnerAttributed` normalizes it.
  function _memoryType(memory) {
    return _s(memory && memory.memory_type).trim().toLowerCase();
  }

  // Resolve every ref; the caller treats any failure as missing provenance (report-only).
  //
  // POLICY 1 REGRESSION FIX. `isOwnerAttributed` answers FALSE for the refused
  // legacy coding types (`coding_session_user_message` and its siblings) because a coding transcript's
  // own type cannot prove who composed it — not because it proved a MACHINE composed it. Reading that
  // false as "clean, non-owner, safe to clean up" would let the retired-heuristic rule quarantine
  // unknown-authorship owner data, so a refused legacy type is now reported as UNKNOWN AUTHORITY and
  // is report-only. Positive protections still win: a native namespace or explicit owner attribution
  // anywhere in the list keeps the row `valuable` exactly as before.
  function _inspectRefs(ids, stmts) {
    let native = false;
    let ownerAuthored = false;
    let unknownAuthority = false;
    let unresolved = false;
    for (const id of ids) {
      const memory = stmts.sourceMemory.get(id);
      // An UNRESOLVED ref is not read as proof of anything: the loop keeps going, so a POSITIVE
      // protection on a LATER ref still wins (a row is not a cleanup candidate merely because one of
      // several refs could not be read).
      if (!memory) { unresolved = true; continue; }
      if (NATIVE_SOURCE_NAMESPACES.has(_s(memory.source))) native = true;
      if (isOwnerAttributed(memory)) ownerAuthored = true;
      else if (REFUSED_LEGACY_CODING_TYPES.has(_memoryType(memory))) unknownAuthority = true;
    }
    if (native || ownerAuthored) return { ok: true, native, ownerAuthored };
    if (unresolved) return { ok: false, reason: 'unresolved_source_ref' };
    if (unknownAuthority) return { ok: false, reason: SOURCE_AUTHORITY_UNKNOWN };
    return { ok: true, native: false, ownerAuthored: false };
  }

  // A survivor must be a stable, still-eligible active row: supported and NOT itself quarantinable
  // (a survivor that is itself a candidate would leave no active copy behind).
  function _survivorEligible(row, stmts) {
    if (_s(row.status) !== ACTIVE) return false;
    const meta = _parseMetadata(row.metadata_json);
    if (!meta.ok || _protection(row, meta)) return false;
    if (meta.value && Object.prototype.hasOwnProperty.call(meta.value, AUDIT_STAMP_KEY)) return false;
    const refs = _parseRefs(row.source_memory_ids);
    if (!refs.ok) return false;
    const inspection = _inspectRefs(refs.ids, stmts);
    if (!inspection.ok || inspection.native || inspection.ownerAuthored) return false;
    return !RETIRED_HEURISTIC_METHODS.has(_s(row.extraction_method));
  }

  // Classify ONE row. `candidate:true` is the only thing that can reach a manifest, and it is
  // decided by the rules above — never by the caller.
  function _classify(row, stmts) {
    const meta = _parseMetadata(row.metadata_json);
    const protection = _protection(row, meta);
    if (protection) return { classification: 'valuable', reason: `protected:${protection}`, candidate: false };
    if (_s(row.status) !== ACTIVE) {
      return {
        classification: _s(row.status) === 'superseded' ? 'superseded' : 'archive',
        reason: 'inactive_status',
        candidate: false,
      };
    }
    // Unreadable metadata is report-only: a row we cannot read must never look safe to quarantine
    // ("even malformed cannot accidentally become safe"). Missing provenance is NOT in this
    // class — see below.
    if (!meta.ok) return { classification: 'unsupported', reason: 'malformed_metadata', candidate: false };
    // A row that already carries an audit stamp is never re-quarantined: a second stamp would
    // overwrite the first quarantine's recovery provenance. Report-only (the disputed row from the
    // first quarantine is already excluded by the status check above).
    if (meta.value && Object.prototype.hasOwnProperty.call(meta.value, AUDIT_STAMP_KEY)) {
      return { classification: 'unsupported', reason: 'existing_audit_stamp', candidate: false };
    }
    // Provenance comes FIRST: no cleanup rule — not even the retired-heuristic rule — may bypass
    // native/owner evidence. A heuristic row has to resolve every source ref and prove it is neither
    // native nor owner-authored before it can be noise; unsupported evidence is report-only for
    // heuristics too. (`extraction_method` alone is never the evidence.)
    const refs = _parseRefs(row.source_memory_ids);
    if (!refs.ok) return { classification: 'unsupported', reason: 'invalid_source_refs', candidate: false };
    const inspection = _inspectRefs(refs.ids, stmts);
    if (!inspection.ok) return { classification: 'unsupported', reason: inspection.reason, candidate: false };
    if (inspection.native) return { classification: 'valuable', reason: 'protected:native_source_memory', candidate: false };
    if (inspection.ownerAuthored) return { classification: 'valuable', reason: 'protected:user_authored_source', candidate: false };
    // Retired regex extractor: supported and unprotected — the ONLY heuristic shape that qualifies.
    if (RETIRED_HEURISTIC_METHODS.has(_s(row.extraction_method))) {
      return { classification: 'noise', reason: 'retired_heuristic', candidate: true };
    }
    // One bind per compared column, in the same order the SQL names them — the statement is built
    // from DUPLICATE_COLUMNS, so the two can never drift apart.
    const survivor = stmts.duplicate.get(row.rowid, ...DUPLICATE_COLUMNS.map((column) => row[column]));
    if (!survivor) return { classification: 'valuable', reason: 'supported', candidate: false };
    if (!_survivorEligible(survivor, stmts)) {
      return { classification: 'valuable', reason: 'duplicate_survivor_ineligible', candidate: false };
    }
    return {
      classification: 'duplicate',
      reason: 'exact_duplicate',
      candidate: true,
      survivor_id: _s(survivor.id),
      survivor_rowid: Number(survivor.rowid),
    };
  }

  function _manifestDigest(manifest) {
    const rest = { ...manifest };
    delete rest.manifest_id;
    return _sha256(_stableJson(rest));
  }

  // The EXPLICIT integrity classifier (policy 2), instantiated once per connection. It owns its own
  // prepared statements and reads the ACTUAL stored source proof for every cited source.
  let integrity = null;
  let integrityDb = null;
  function _integrity() {
    const db = getDb();
    if (db !== integrityDb || integrity === null) {
      integrityDb = db;
      integrity = createAgentMemoryIntegrityAudit({ getDb });
    }
    return integrity;
  }

  // One row under policy 2. The classifier decides candidacy; this only wraps the fixed reason
  // vocabulary the manifest carries.
  function _classifyIntegrity(row) {
    return _integrity().classify(row);
  }

  // One bounded page in rowid order. Counts describe THIS PAGE ONLY — never the whole database.
  //
  // `policy` is OPTIONAL and additive: an omitted/`legacy` policy produces exactly the policy-1
  // manifest it always did, while `integrity` produces a policy-2 manifest whose candidates carry the
  // deterministic digest of their ACTUAL source rows. An unknown policy name is a typed refusal — the
  // caller never gets a silently different policy than the one it asked for.
  function buildAuditManifest({ afterRowid = 0, limit = MAX_PAGE_ROWS, policy = 'legacy' } = {}) {
    const after = _cursor(afterRowid);
    const pageLimit = _pageLimit(limit);
    const policyName = policy === undefined || policy === null ? 'legacy' : policy;
    if (typeof policyName !== 'string' || !Object.hasOwn(POLICY_BY_NAME, policyName)) {
      throw _error('AUDIT_UNKNOWN_POLICY', `policy must be one of ${POLICY_NAMES.join('|')}`);
    }
    const policyVersion = POLICY_BY_NAME[policyName];
    const stmts = _stmts();
    const fetched = stmts.page.all(after, pageLimit + 1);
    const scannedRows = fetched.slice(0, pageLimit);
    const hasMore = fetched.length > pageLimit;
    const classificationCounts = {};
    for (const name of CLASSIFICATIONS) classificationCounts[name] = 0;
    const candidates = [];
    let nextAfter = after;
    for (const row of scannedRows) {
      nextAfter = Number(row.rowid);
      const plan = policyVersion === INTEGRITY_POLICY_VERSION ? _classifyIntegrity(row) : _classify(row, stmts);
      classificationCounts[plan.classification] = (classificationCounts[plan.classification] || 0) + 1;
      if (!plan.candidate) continue;
      const candidate = {
        id: _s(row.id),
        rowid: Number(row.rowid),
        expected_hash: computeRowHash(row),
        before_status: _s(row.status),
        classification: plan.classification,
        reason: plan.reason,
      };
      // Policy 2 binds the ACTUAL source rows too: the digest covers the resolved sources' complete-row
      // hashes plus their validated custody state/actor, so a source that moved, or changed actor while
      // keeping byte-identical text, cannot survive apply.
      if (policyVersion === INTEGRITY_POLICY_VERSION) {
        candidate.source_digest = plan.source_digest;
        if (plan.survivor_id !== undefined) candidate.survivor_id = plan.survivor_id;
        if (plan.survivor_rowid !== undefined) candidate.survivor_rowid = plan.survivor_rowid;
        if (plan.survivor_hash !== undefined) candidate.survivor_hash = plan.survivor_hash;
        if (plan.survivor_source_digest !== undefined) candidate.survivor_source_digest = plan.survivor_source_digest;
        candidates.push(candidate);
        continue;
      }
      if (plan.survivor_id) candidate.survivor_id = plan.survivor_id;
      if (plan.survivor_rowid !== undefined) candidate.survivor_rowid = plan.survivor_rowid;
      candidates.push(candidate);
    }
    const manifest = {
      version: MANIFEST_VERSION,
      policy_version: policyVersion,
      database_id: _databaseId(),
      after_rowid: after,
      next_after_rowid: nextAfter,
      has_more: hasMore,
      limit: pageLimit,
      scanned: scannedRows.length,
      // Page-scoped counts, explicitly labelled: a page is never a claim about the database.
      page: { scanned: scannedRows.length, candidates: candidates.length, classification_counts: classificationCounts },
      candidates,
    };
    manifest.manifest_id = _manifestDigest(manifest);
    return manifest;
  }

  // Full schema validation, including the paging envelope. The digest is recomputed FIRST and the
  // structure is still validated afterwards, so a caller who edits the manifest and re-seals it
  // cannot widen the batch (`limit`), smuggle candidates outside the declared page range
  // (`after_rowid`/`next_after_rowid`), or leave the counts inconsistent with the rows.
  function _validateManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return 'invalid_manifest';
    if (manifest.version !== MANIFEST_VERSION) return 'unsupported_manifest_version';
    // Shared top-level manifest version 1 stays; the policy is what selects the candidate contract.
    if (manifest.policy_version !== POLICY_VERSION && manifest.policy_version !== INTEGRITY_POLICY_VERSION) {
      return 'unsupported_policy_version';
    }
    const integrityPolicy = manifest.policy_version === INTEGRITY_POLICY_VERSION;
    if (typeof manifest.manifest_id !== 'string' || !HEX64.test(manifest.manifest_id)) return 'invalid_manifest';
    if (manifest.manifest_id !== _manifestDigest(manifest)) return 'manifest_digest_mismatch';
    if (typeof manifest.database_id !== 'string' || manifest.database_id !== _databaseId()) return 'database_mismatch';
    // Paging envelope: strict integers only (no string/boolean/exponent coercion).
    if (!Number.isSafeInteger(manifest.after_rowid) || manifest.after_rowid < 0) return 'invalid_manifest_paging';
    if (!Number.isSafeInteger(manifest.next_after_rowid) || manifest.next_after_rowid < manifest.after_rowid) {
      return 'invalid_manifest_paging';
    }
    if (!Number.isSafeInteger(manifest.limit) || manifest.limit < 1 || manifest.limit > MAX_PAGE_ROWS) {
      return 'invalid_manifest_paging';
    }
    if (typeof manifest.has_more !== 'boolean') return 'invalid_manifest_paging';
    if (!Number.isSafeInteger(manifest.scanned) || manifest.scanned < 0 || manifest.scanned > manifest.limit) {
      return 'invalid_manifest_paging';
    }
    // An empty page cannot claim more rows, and a short page cannot claim `has_more`.
    if (manifest.scanned === 0 && (manifest.has_more || manifest.next_after_rowid !== manifest.after_rowid)) {
      return 'invalid_manifest_paging';
    }
    if (manifest.has_more && manifest.scanned !== manifest.limit) return 'invalid_manifest_paging';
    if (!Array.isArray(manifest.candidates)) return 'invalid_manifest';
    if (manifest.candidates.length > MAX_BATCH_ROWS || manifest.candidates.length > manifest.scanned) {
      return 'manifest_too_large';
    }
    // Page-scoped counts must agree with the rows the manifest actually declares.
    const page = manifest.page;
    if (!page || typeof page !== 'object' || Array.isArray(page)) return 'invalid_manifest_paging';
    if (page.scanned !== manifest.scanned) return 'invalid_manifest_paging';
    if (page.candidates !== manifest.candidates.length) return 'invalid_manifest_paging';
    const counts = page.classification_counts;
    if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return 'invalid_manifest_paging';
    for (const key of Object.keys(counts)) {
      if (!CLASSIFICATIONS.includes(key)) return 'invalid_manifest_paging';
      if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) return 'invalid_manifest_paging';
    }
    let counted = 0;
    for (const name of CLASSIFICATIONS) counted += counts[name] || 0;
    if (counted !== manifest.scanned) return 'invalid_manifest_paging';
    const seen = new Set();
    let lastRowid = manifest.after_rowid;
    for (const candidate of manifest.candidates) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return 'invalid_candidate';
      if (typeof candidate.id !== 'string' || !candidate.id) return 'invalid_candidate';
      if (!Number.isSafeInteger(candidate.rowid) || candidate.rowid <= 0) return 'invalid_candidate';
      // Every candidate must sit inside the declared page and the rowids must be strictly ordered.
      if (candidate.rowid <= manifest.after_rowid || candidate.rowid > manifest.next_after_rowid) {
        return 'invalid_candidate_range';
      }
      if (candidate.rowid <= lastRowid) return 'invalid_candidate_order';
      lastRowid = candidate.rowid;
      if (typeof candidate.expected_hash !== 'string' || !HEX64.test(candidate.expected_hash)) return 'invalid_candidate';
      if (candidate.before_status !== ACTIVE) return 'invalid_candidate';
      if (!CANDIDATE_CLASSIFICATIONS.has(candidate.classification)) return 'invalid_candidate';
      if (typeof candidate.reason !== 'string' || !candidate.reason) return 'invalid_candidate';
      // Policy 2: only the fixed reasons this policy emits, a strict full-source digest, and — for a
      // duplicate — the survivor's row hash and source digest. A caller cannot relabel a `valuable`
      // row into a candidate: every field is checked against the closed vocabulary here.
      if (integrityPolicy) {
        const allowed = createAgentMemoryIntegrityAudit.CANDIDATE_REASONS[candidate.classification];
        if (!allowed || !allowed.includes(candidate.reason)) return 'invalid_candidate';
        if (typeof candidate.source_digest !== 'string' || !HEX64.test(candidate.source_digest)) {
          return 'invalid_candidate';
        }
        if (candidate.classification === 'duplicate') {
          if (typeof candidate.survivor_id !== 'string' || !candidate.survivor_id) return 'invalid_candidate';
          if (!Number.isSafeInteger(candidate.survivor_rowid) || candidate.survivor_rowid <= 0) return 'invalid_candidate';
          if (typeof candidate.survivor_hash !== 'string' || !HEX64.test(candidate.survivor_hash)) {
            return 'invalid_candidate';
          }
          if (typeof candidate.survivor_source_digest !== 'string' || !HEX64.test(candidate.survivor_source_digest)) {
            return 'invalid_candidate';
          }
        } else if (candidate.survivor_id !== undefined || candidate.survivor_rowid !== undefined
          || candidate.survivor_hash !== undefined || candidate.survivor_source_digest !== undefined) {
          return 'invalid_candidate';
        }
        seen.add(candidate.id);
        continue;
      }
      if (candidate.classification === 'duplicate' && (typeof candidate.survivor_id !== 'string' || !candidate.survivor_id)) {
        return 'invalid_candidate';
      }
      if (seen.has(candidate.id)) return 'duplicate_candidate_id';
      seen.add(candidate.id);
    }
    return null;
  }

  function _readStamp(row) {
    const meta = _parseMetadata(row.metadata_json);
    if (!meta.ok || !meta.value) return null;
    const stamp = meta.value[AUDIT_STAMP_KEY];
    if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return null;
    if (stamp.version !== MANIFEST_VERSION) return null;
    // The stamp retains the ACTUAL policy value it was written under. A policy-less stamp is a legacy
    // (policy 1) quarantine; anything outside the closed policy set is not our stamp at all.
    if (stamp.policy_version !== undefined
      && stamp.policy_version !== POLICY_VERSION && stamp.policy_version !== INTEGRITY_POLICY_VERSION) {
      return null;
    }
    if (typeof stamp.manifest_id !== 'string' || typeof stamp.before_hash !== 'string') return null;
    if (typeof stamp.before_status !== 'string') return null;
    if (!(typeof stamp.prior_metadata_json === 'string' || stamp.prior_metadata_json === null)) return null;
    return stamp;
  }

  function _stampPolicy(stamp) {
    return stamp.policy_version === undefined ? POLICY_VERSION : stamp.policy_version;
  }

  function _receiptPolicy(receipt) {
    return receipt.policy_version === undefined ? POLICY_VERSION : receipt.policy_version;
  }

  // The canonical quarantine stamp. Policy 1's exact field set is preserved (its public contract is
  // unchanged); policy 2 additionally retains its own policy value, so a replay/restore can never
  // treat one policy's stamp as the other's.
  function _stampOf(manifest, candidate, priorJson) {
    const stamp = {
      version: MANIFEST_VERSION,
      manifest_id: manifest.manifest_id,
      before_hash: candidate.expected_hash,
      before_status: candidate.before_status,
      prior_metadata_json: priorJson,
    };
    if (manifest.policy_version === INTEGRITY_POLICY_VERSION) stamp.policy_version = INTEGRITY_POLICY_VERSION;
    return stamp;
  }

  // Restore-by-construction: the ONLY prior state that exists is the stamp's, and the rebuilt row
  // must hash back to the manifest's `expected_hash`.
  function _restoredRow(row, stamp) {
    return { ...row, status: stamp.before_status, metadata_json: stamp.prior_metadata_json };
  }

  // The EXACT quarantine image a correct apply of `manifest` would have produced for this row: the
  // pre-quarantine metadata document (`prior_metadata_json`) with ONLY the canonical stamp fields
  // added. Replay compares the WHOLE current row against it.
  //
  // Reconstruction is deliberately not "replace the entire metadata with the stamp's prior image":
  // that would silently discard any edit made OUTSIDE the stamp after quarantine (a new metadata
  // key, a changed stamp field, an extra stamp field), so a replayed manifest could mint a fresh
  // after_hash for a drifted row and a later restore would then drop the external edit. The
  // canonical fields come from the manifest being replayed, never from the row's own stamp, so a
  // tampered stamp field is a mismatch too.
  function _expectedQuarantineImage(stamp, manifest, candidate) {
    const priorJson = stamp.prior_metadata_json;
    const prior = _parseMetadata(priorJson);
    const image = { ...(prior.ok && prior.value ? prior.value : {}) };
    image[AUDIT_STAMP_KEY] = _stampOf(manifest, candidate, priorJson);
    return JSON.stringify(image);
  }

  function _applyInner(manifest) {
    const invalid = _validateManifest(manifest);
    if (invalid) return _refuse(invalid);
    const stmts = _stmts();
    const integrityPolicy = manifest.policy_version === INTEGRITY_POLICY_VERSION;
    const candidatesById = new Map(manifest.candidates.map((candidate) => [candidate.id, candidate]));
    const plans = [];
    // Prevalidate EVERY row before writing anything; the whole batch shares one transaction.
    for (const candidate of manifest.candidates) {
      const row = stmts.byId.get(candidate.id);
      if (!row) return _refuse('candidate_missing');
      if (Number(row.rowid) !== candidate.rowid) return _refuse('candidate_rowid_mismatch');
      if (_s(row.status) === DISPUTED) {
        // Replay: our own stamp, same manifest, same before-state, and the row must rebuild to the
        // manifest's hash. A disputed row without our stamp is somebody else's decision.
        const stamp = _readStamp(row);
        if (!stamp) return _refuse('candidate_not_active');
        if (stamp.manifest_id !== manifest.manifest_id
          || stamp.before_hash !== candidate.expected_hash
          || stamp.before_status !== candidate.before_status) {
          return _refuse('candidate_conflict');
        }
        // The row must BE the exact quarantine image this manifest would have written — any edit
        // made outside the stamp (or a tampered/extra stamp field) refuses the WHOLE batch.
        const expected = {
          ...row,
          status: DISPUTED,
          metadata_json: _expectedQuarantineImage(stamp, manifest, candidate),
        };
        if (computeRowHash(row) !== computeRowHash(expected)) {
          return _refuse('candidate_replay_metadata_changed');
        }
        if (computeRowHash(_restoredRow(row, stamp)) !== candidate.expected_hash) {
          return _refuse('candidate_replay_mismatch');
        }
        plans.push({ candidate, row, replay: true });
        continue;
      }
      if (_s(row.status) !== candidate.before_status) return _refuse('candidate_status_changed');
      if (computeRowHash(row) !== candidate.expected_hash) return _refuse('candidate_hash_mismatch');
      if (integrityPolicy) {
        // Re-read the FULL candidate source digest INSIDE this IMMEDIATE transaction, BEFORE any write
        // and BEFORE the classification is trusted: a source that changed actor (application -> owner)
        // while keeping byte-identical text, moved, or lost its custody proof refuses the WHOLE batch.
        const analyzed = _integrity().analyzeRow(row);
        if (!analyzed.ok) return _refuse(`candidate_source_unavailable:${analyzed.reason}`);
        if (analyzed.source_digest !== candidate.source_digest) return _refuse('source_digest_mismatch');
      }
      const plan = integrityPolicy ? _classifyIntegrity(row) : _classify(row, stmts);
      if (!plan.candidate) return _refuse(`candidate_not_eligible:${plan.reason}`);
      if (plan.classification !== candidate.classification) return _refuse('candidate_classification_changed');
      if (integrityPolicy) {
        if (plan.reason !== candidate.reason) return _refuse('candidate_reason_changed');
        if (plan.source_digest !== candidate.source_digest) return _refuse('source_digest_mismatch');
      }
      if (plan.classification === 'duplicate') {
        if (!plan.survivor_id || plan.survivor_id !== candidate.survivor_id) return _refuse('candidate_survivor_changed');
        if (candidatesById.has(plan.survivor_id)) return _refuse('candidate_survivor_in_batch');
        const survivor = stmts.byId.get(plan.survivor_id);
        if (integrityPolicy) {
          if (!survivor || _s(survivor.status) !== ACTIVE) return _refuse('candidate_survivor_ineligible');
          if (Number(survivor.rowid) !== candidate.survivor_rowid) return _refuse('candidate_survivor_changed');
          if (computeRowHash(survivor) !== candidate.survivor_hash) return _refuse('survivor_hash_mismatch');
          const survivorAnalyzed = _integrity().analyzeRow(survivor);
          if (!survivorAnalyzed.ok) return _refuse(`candidate_survivor_unavailable:${survivorAnalyzed.reason}`);
          if (survivorAnalyzed.source_digest !== candidate.survivor_source_digest) {
            return _refuse('survivor_source_digest_mismatch');
          }
          plans.push({ candidate, row, replay: false });
          continue;
        }
        if (!survivor || _s(survivor.status) !== ACTIVE || !_survivorEligible(survivor, stmts)) {
          return _refuse('candidate_survivor_ineligible');
        }
      }
      plans.push({ candidate, row, replay: false });
    }

    const update = getDb().prepare('UPDATE knowledge SET status = ?, metadata_json = ? WHERE id = ? AND status = ?');
    let quarantined = 0;
    let replayed = 0;
    const rows = [];
    for (const plan of plans) {
      if (plan.replay) {
        // A replay makes no write but reports the SAME receipt shape: before = the manifest's
        // active hash, after = the current (already quarantined) hash.
        replayed += 1;
        rows.push({
          id: plan.candidate.id,
          before_hash: plan.candidate.expected_hash,
          after_hash: computeRowHash(plan.row),
          replayed: true,
        });
        continue;
      }
      const priorJson = typeof plan.row.metadata_json === 'string' ? plan.row.metadata_json : null;
      const parsed = _parseMetadata(plan.row.metadata_json);
      const stamped = {
        ...(parsed.value || {}),
        [AUDIT_STAMP_KEY]: _stampOf(manifest, plan.candidate, priorJson),
      };
      const result = update.run(DISPUTED, JSON.stringify(stamped), plan.candidate.id, plan.candidate.before_status);
      if (result.changes !== 1) throw _error('AUDIT_APPLY_LOST_RACE', `quarantine of ${plan.candidate.id} changed ${result.changes} rows`);
      quarantined += 1;
      const updated = stmts.byId.get(plan.candidate.id);
      rows.push({
        id: plan.candidate.id,
        before_hash: plan.candidate.expected_hash,
        after_hash: computeRowHash(updated),
      });
    }
    const applied = {
      ok: true,
      action: 'quarantine',
      version: MANIFEST_VERSION,
      manifest_id: manifest.manifest_id,
      database_id: manifest.database_id,
      quarantined,
      replayed,
      rows,
    };
    // Only a policy-2 receipt carries the policy field; a policy-1 receipt keeps exactly the shape it
    // always had (and stays valid after this change).
    if (manifest.policy_version === INTEGRITY_POLICY_VERSION) applied.policy_version = INTEGRITY_POLICY_VERSION;
    return applied;
  }

  function _validateReceipt(receipt) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return 'invalid_receipt';
    if (receipt.version !== MANIFEST_VERSION) return 'unsupported_receipt_version';
    // A policy-2 receipt is accepted by the SAME digest guards as policy 1 (the rows/status/metadata
    // protocol is shared); a legacy receipt simply carries no policy field.
    if (receipt.policy_version !== undefined
      && receipt.policy_version !== POLICY_VERSION && receipt.policy_version !== INTEGRITY_POLICY_VERSION) {
      return 'unsupported_policy_version';
    }
    if (typeof receipt.manifest_id !== 'string' || !HEX64.test(receipt.manifest_id)) return 'invalid_receipt';
    if (typeof receipt.database_id !== 'string' || receipt.database_id !== _databaseId()) return 'database_mismatch';
    // An EMPTY receipt is valid: a page with no candidates quarantines nothing, and restoring that
    // receipt is the same no-op in reverse (see _restoreInner). Only a non-array or an over-large
    // batch is malformed.
    if (!Array.isArray(receipt.rows) || receipt.rows.length > MAX_BATCH_ROWS) return 'invalid_receipt';
    const seen = new Set();
    for (const row of receipt.rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return 'invalid_receipt';
      if (typeof row.id !== 'string' || !row.id) return 'invalid_receipt';
      if (typeof row.before_hash !== 'string' || !HEX64.test(row.before_hash)) return 'invalid_receipt';
      if (typeof row.after_hash !== 'string' || !HEX64.test(row.after_hash)) return 'invalid_receipt';
      if (seen.has(row.id)) return 'duplicate_receipt_row';
      seen.add(row.id);
    }
    return null;
  }

  function _restoreInner(receipt) {
    const invalid = _validateReceipt(receipt);
    if (invalid) return _refuse(invalid);
    const stmts = _stmts();
    const plans = [];
    for (const entry of receipt.rows) {
      const row = stmts.byId.get(entry.id);
      if (!row) return _refuse('restore_row_missing');
      const stamp = _readStamp(row);
      if (!stamp) {
        // Already restored (the stamp is gone with the restored metadata): an exact before-hash
        // match is the replay. Anything else has no provenance to restore from.
        if (computeRowHash(row) === entry.before_hash) { plans.push({ entry, row, replay: true }); continue; }
        return _refuse('restore_no_stamp');
      }
      if (stamp.manifest_id !== receipt.manifest_id) return _refuse('restore_stamp_mismatch');
      // A receipt may only reverse the policy it was written under. A legacy (policy-less) receipt and
      // a policy-1 stamp are the same thing, so every existing receipt stays valid.
      if (_stampPolicy(stamp) !== _receiptPolicy(receipt)) return _refuse('restore_stamp_mismatch');
      if (stamp.before_hash !== entry.before_hash) return _refuse('restore_before_hash_mismatch');
      if (computeRowHash(row) !== entry.after_hash) return _refuse('restore_after_hash_mismatch');
      if (computeRowHash(_restoredRow(row, stamp)) !== entry.before_hash) return _refuse('restore_before_hash_mismatch');
      plans.push({ entry, row, stamp, replay: false });
    }

    const update = getDb().prepare('UPDATE knowledge SET status = ?, metadata_json = ? WHERE id = ? AND status = ?');
    let restored = 0;
    let replayed = 0;
    const rows = [];
    for (const plan of plans) {
      if (plan.replay) {
        // Already restored: no write, same receipt shape (before = the quarantined hash, after =
        // the restored hash, which is what the row already is).
        replayed += 1;
        rows.push({
          id: plan.entry.id,
          before_hash: plan.entry.after_hash,
          after_hash: computeRowHash(plan.row),
          replayed: true,
        });
        continue;
      }
      const result = update.run(plan.stamp.before_status, plan.stamp.prior_metadata_json, plan.entry.id, DISPUTED);
      if (result.changes !== 1) throw _error('AUDIT_RESTORE_LOST_RACE', `restore of ${plan.entry.id} changed ${result.changes} rows`);
      restored += 1;
      const updated = stmts.byId.get(plan.entry.id);
      rows.push({ id: plan.entry.id, before_hash: plan.entry.after_hash, after_hash: computeRowHash(updated) });
    }
    const restoredResult = {
      ok: true,
      action: 'restore',
      version: MANIFEST_VERSION,
      manifest_id: receipt.manifest_id,
      database_id: receipt.database_id,
      restored,
      replayed,
      rows,
    };
    if (_receiptPolicy(receipt) === INTEGRITY_POLICY_VERSION) {
      restoredResult.policy_version = INTEGRITY_POLICY_VERSION;
    }
    return restoredResult;
  }

  // One IMMEDIATE transaction per call: validation, recheck and every write commit or roll back
  // together. The transaction holds the write lock from the first statement, so nothing can move
  // between a candidate's hash check and its UPDATE.
  function _immediate(fn, arg) {
    const run = getDb().transaction(() => fn(arg));
    return run.immediate();
  }

  function applyAuditManifest({ manifest } = {}) {
    return _immediate(_applyInner, manifest);
  }

  function restoreAuditManifest({ receipt } = {}) {
    return _immediate(_restoreInner, receipt);
  }

  // The canonical identity of the connection's main database — the CLI compares its `--db` against
  // a manifest/receipt with this.
  function databaseId() {
    return _databaseId();
  }

  return { buildAuditManifest, applyAuditManifest, restoreAuditManifest, databaseId };
}

module.exports = createAgentMemoryAudit;
module.exports.MANIFEST_VERSION = MANIFEST_VERSION;
module.exports.POLICY_VERSION = POLICY_VERSION;
// The EXPLICIT integrity policy. The default public contract stays policy 1.
module.exports.INTEGRITY_POLICY_VERSION = INTEGRITY_POLICY_VERSION;
module.exports.POLICY_NAMES = POLICY_NAMES;
module.exports.SOURCE_AUTHORITY_UNKNOWN = SOURCE_AUTHORITY_UNKNOWN;
module.exports.MAX_PAGE_ROWS = MAX_PAGE_ROWS;
module.exports.MAX_BATCH_ROWS = MAX_BATCH_ROWS;
module.exports.AUDIT_STAMP_KEY = AUDIT_STAMP_KEY;
module.exports.CLASSIFICATIONS = CLASSIFICATIONS;
// Exported so the regression test can assert the compared list against `PRAGMA table_info(knowledge)`
// — adding a column to the schema without revisiting the duplicate predicate must fail a test.
module.exports.DUPLICATE_COLUMNS = DUPLICATE_COLUMNS;
module.exports.computeRowHash = computeRowHash;
module.exports.stableJson = _stableJson;
