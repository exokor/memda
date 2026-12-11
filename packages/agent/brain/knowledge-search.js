'use strict';

// The one retrieval primitive over the knowledge table.
//   searchKnowledge  — lexical (knowledge_fts, BM25) + vector (sqlite-vec KNN) fused with RRF,
//                      then blended with confidence. Async only because the query vector may
//                      need a provider call; with no embeddings it is lexical-only.
//                      `embedding` is TRI-STATE, deliberately not a boolean: a vector = use it;
//                      null/undefined = compute one (2 s cap, then lexical-only); false = the caller
//                      already tried and failed, lexical-only with NO attempt.
//   embedKnowledgeRow — compute + store the vector for one knowledge row (async, never called
//                      inside a transaction).
// Raw `FROM knowledge` SQL stays in the storage layer (brain/), see tests/knowledge-read-bounds.test.js.

const { VALID_CATEGORIES } = require('./knowledge-categories');
const { embeddingInput } = require('../embeddings/embedding-input'); // The one embed-input builder
const backfillEmbedV2 = require('../embeddings/backfill-embed-v2'); // The one batch resolver
// The ONE
// automatic-memory query policy, shared with CTM's broker. Only the SCOPED automatic leg uses it — the
// generic/explicit search keeps its historical buildMatchQuery bytes.
const { automaticMemoryQueryTerms, buildAutomaticMatchQuery } = require('@memda/shared/agent-memory-query');
// Integration: the ONE
// pure definition of the repository identities a trusted scope may reach. The SQL prefilter and its JS
// twin below both read THIS set, so the two legs can never drift apart.
const { repositoryIdEligible, scopedRepositoryIds, canonicalRepositoryId } = require('@memda/shared/agent-memory-scoped-repositories');

const MAX_LIMIT = 200;
const MAX_TOKENS = 32;
const MAX_ENTITY_IDS = 200;
const QUERY_EMBED_TIMEOUT_MS = 2000; // a stalled provider must not stall a read; the lexical leg still answers
// The SCOPED vector leg over-fetches the KNN hits by this factor
// before post-filtering them, so a scope-INELIGIBLE hit cannot crowd an eligible one out of the caller's
// window. The fetch is also hard-capped at MAX_LIMIT — the same bound every other leg respects — so the
// over-fetch can never widen a read past the module's one window.
const SCOPED_KNN_OVERFETCH = 5;
// Usage-quality, version 3: the capture policy a
// canonical note must carry to be AUTOMATICALLY eligible. A policy-2 row predates the write-door
// extractive fidelity check, so its readable content is not a re-validated owner assertion. Kept as a
// literal so this read path owns its own gate and stays load-order independent;
// brain/agent-memory.js exports the same value as CAPTURE_POLICY_VERSION for the runtime report.
const AUTOMATIC_CAPTURE_POLICY_VERSION = 3;

// The owner's writing rules are the rows whose
// `predicate` code-derived key starts with `writing/` (`writing/<surface>/{stated,measure}/...`, see
// brain/agent-memory-writing.js#wordingKey/measureKey). On the AUTOMATIC prompt-time surface they have
// their own delivery path — the owner-voice writing pack (`memory/writing-pack.js#selectNoteRules`,
// which reads the note store directly and never goes through searchKnowledge) — so they must not
// compete for a candidate slot there. The exclusion is a bound-free literal appended INSIDE the same
// pre-LIMIT scoped predicate as the scope gate, so an excluded row can never consume a slot in the
// bounded candidate window. `LIKE` (ASCII case-insensitive in SQLite) covers the lowercase key
// vocabulary; only the `%` is a wildcard and the pattern carries no `_`.
//
// `memoryScope` alone does NOT identify the AUTOMATIC lexical leg: the scoped leg is
// SHARED. `brain/agent-memory-recall.js#recallAgentMemory` sets a `memoryScope` for every recall, so
// the tool's own direct/explicit surface (`memda_memory_recall`, surface 'explicit', and an unlabelled
// stdio call) reaches this same scoped leg. The owner-ruled recall of a writing rule from an unrelated
// repository ("three doors, one text" —
// the memory block, the pack and the check — pinned by
// tests-integration/agent-memory-writing-store.test.js) therefore rides this leg
// too, and a blanket exclusion here would break it. The surface is the ONE distinguishing datum the
// caller already carries (`identity.surface`, the closed transport label lib/agent-memory-tools.js
// resolves); the gate is expressed on it, never on a second keyword/prefix special case.
const WRITING_RULE_PREDICATE_PREFIX = 'writing/';
const WRITING_RULE_PREDICATE_LIKE = `${WRITING_RULE_PREDICATE_PREFIX}%`;
const WRITING_RULE_EXCLUSION_SQL = ` AND k.predicate NOT LIKE '${WRITING_RULE_PREDICATE_LIKE}'`;
// The one surface label the exclusion applies to. Present, it drops writing rules; absent, unknown or
// any other label (a direct/stdio caller, or an explicit `memda_memory_recall`) keeps them, because
// only the automatic prompt-time leg is affected.
const AUTOMATIC_SURFACE = 'automatic';

// The scoped-KNN switch, DEFAULT OFF pending a replay that can
// measure it (the replay brain is built from frozen turns and carries no embedding index, so no candidate
// gain is measurable yet — so it stays switched off). It gates ONLY the SCOPED vector leg — a
// search that carries a `memoryScope` AND whose caller asked for `embedding: true` — and unset restores
// today's `vector = []` for every scoped query, byte for byte; `1` turns the scoped vector leg on.
// Read through the flag seam (`lint:flag-read` refuses a raw process.env read outside lib/env-flags.js),
// required LAZILY so this module stays loadable with no env plumbing — the same shape
// `brain/agent-memory-recall.js#plannedVectorLeg` uses.
let _scopedKnnFlags = null;
function scopedKnnEnabled() {
  if (_scopedKnnFlags === null) {
    _scopedKnnFlags = require('../lib/env-flags');
    _scopedKnnFlags.registerFlag('MEMDA_MEMORY_SCOPED_KNN', {
      kind: 'bool',
      default: false,
      desc: 'On a SCOPED search whose caller asked for the vector leg, '
        + 'over-fetch the KNN hits and post-filter them by the SAME scope predicate the lexical leg '
        + 'applies, fusing only the survivors (each vector-only row marked non-exhaustive). Default OFF '
        + '(pending a replay that can measure it: the replay brain carries no vectors); 1 turns the scoped '
        + 'vector leg on.',
    });
  }
  return _scopedKnnFlags.boolFlag('MEMDA_MEMORY_SCOPED_KNN', false);
}

function _clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return 10;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

// Phrase-quote each term (as memories._searchMemoriesFts does): FTS5 operators and quotes inside
// user text must not leak in as syntax. The result is only ever passed as a bound MATCH parameter.
function buildMatchQuery(query) {
  const seen = new Set();
  const tokens = [];
  for (const raw of String(query || '').split(/\s+/)) {
    const t = raw.replace(/["']/g, ' ').trim();
    if (t.length < 2 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    tokens.push(`"${t}"`);
    if (tokens.length >= MAX_TOKENS) break;
  }
  return tokens.length ? tokens.join(' OR ') : null;
}

// Shared predicate fragment (alias k). Returns { sql, params }.
function buildFilters({ categories, minConfidence, asOf, status }) {
  const conds = [];
  const params = [];
  if (status === 'active' || status === 'superseded') { conds.push('k.status = ?'); params.push(status); }
  if (Array.isArray(categories) && categories.length) {
    const cats = categories.filter((c) => VALID_CATEGORIES.includes(c));
    // A category list with no valid member matches nothing (never silently widens to all).
    if (!cats.length) { conds.push('0'); } else {
      conds.push(`k.category IN (${cats.map(() => '?').join(',')})`);
      params.push(...cats);
    }
  }
  if (Number.isFinite(minConfidence)) { conds.push('COALESCE(k.confidence, 0) >= ?'); params.push(minConfidence); }
  if (asOf) {
    conds.push('(k.valid_from IS NULL OR k.valid_from <= ?)', '(k.valid_to IS NULL OR k.valid_to > ?)');
    params.push(asOf, asOf);
  }
  return { sql: conds.length ? ` AND ${conds.join(' AND ')}` : '', params };
}

function _rowPasses(row, { categories, minConfidence, asOf, status }) {
  if ((status === 'active' || status === 'superseded') && row.status !== status) return false;
  if (Array.isArray(categories) && categories.length && !categories.includes(row.category)) return false;
  if (Number.isFinite(minConfidence) && (row.confidence ?? 0) < minConfidence) return false;
  if (asOf) {
    if (row.valid_from && row.valid_from > asOf) return false;
    if (row.valid_to && row.valid_to <= asOf) return false;
  }
  return true;
}

// Automatic-recall scope eligibility.
//
// This is an OPTIONAL `memoryScope` mode: when absent the search above behaves exactly as before.
// When present ({ session_id, repository_id? }) the caller is asking for "notes this trusted
// identity may automatically see", and BOTH legs must apply the eligibility predicate BEFORE
// their LIMIT/RRF:
//   - the note is scope-VERIFIED (metadata.agent_memory.scope_verified === true) AND was written
//     under the current capture policy (metadata.agent_memory.policy_version >= 3). A
//     policy-1 note predates verified capture authority plus
//     reuse classification and a policy-2 note predates the write-door fidelity check, so both are
//     omitted from AUTOMATIC recall until a trusted correction re-records them under the current
//     policy, and
//   - its recorded scope is exactly the caller's session, the caller's repository, or the verified
//     global owner note.
// Legacy, free-text, malformed-metadata and unverified rows are NOT eligible; they remain
// reachable through explicit (scope-less) search. Retracted/superseded rows are excluded even
// when the caller passes status:'all' — automatic recall never surfaces a suppressed note.
// A legacy (policy < 3) note is the same kind of omission: no status mutation, no deletion, and
// explicit read/correct/forget/history on it is untouched.
//
// Capability note (honest): the KNN backends (legacy embedding_map and the CAS vec table) filter
// only on k.status in SQL and expose no scope-prefilter seam, so a scoped KNN cannot BE an exhaustive
// scoped retrieval. (`MEMDA_MEMORY_SCOPED_KNN`, default OFF pending a replay that can measure it)
// therefore runs the vector leg for a
// scoped query whose caller asked for it (`embedding: true`) as a best-effort leg: it OVER-FETCHES the
// KNN hits and POST-FILTERS them with exactly the predicate the lexical SQL leg binds (see
// `_scopedVectorCandidates`), fusing only the survivors and marking each vector-only row non-exhaustive
// (`vector_partial`). A hit that cannot be PROVEN in scope is dropped. `_rowEligibleForScope` is still
// applied defensively to every vector candidate, so an ineligible row can never be returned from that
// path either. With the flag off (or no `embedding: true` opt-in) the scoped leg is empty exactly as
// before.
function _parseAgentMemory(row) {
  const raw = row && row.metadata_json;
  if (raw === null || raw === undefined) return null;
  try {
    const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const am = meta && typeof meta === 'object' ? meta.agent_memory : null;
    return am && typeof am === 'object' ? am : null;
  } catch {
    return null; // expected: malformed legacy metadata is simply not eligible
  }
}

// The native branch values a binding proves for THIS caller: the Claude project NAMESPACES, or the
// Codex absolute project paths. Defined once so the SQL prefilter and the JS defensive twin can never
// drift apart.
function _nativeValues(binding) {
  if (!binding || typeof binding !== 'object') return [];
  if (binding.source === 'claude-memory') {
    const namespaces = Array.isArray(binding.namespaces) && binding.namespaces.length ? binding.namespaces : [binding.project];
    return namespaces.filter((value) => typeof value === 'string' && value);
  }
  if (binding.source === 'codex-memory') {
    return (Array.isArray(binding.project_paths) ? binding.project_paths : []).filter((value) => typeof value === 'string' && value);
  }
  return [];
}

// A native `memory-file`
// document can only ever be PROVEN on the machine whose native ingest wrote it — the runtime proof in
// brain/agent-memory-native.js needs the raw file on local disk, and a row REPLICATED from another
// machine fails it with `binding_path_unproven` even when the SQL namespace binding matches (the hub
// and the box share the same home path, so the Claude project namespace matches on both). Such a row
// must therefore not COMPETE for a candidate slot in the bounded window at all: it is refused later
// anyway, and the slot it spent is gone — a single page of the window can be consumed entirely by
// foreign-origin rows, leaving `candidate_window_exhausted` and zero usable candidates. Other machines'
// native notes reach the caller through those machines' own fan-out legs.
//
// The predicate EXCLUDES ONLY WHAT IS KNOWN FOREIGN — it never asks "can this row prove itself local":
//   • no clock row (a row captured before the v2 clock existed)       -> kept, today's behaviour;
//   • a clock row whose origin is '' (the v1 "this host" convention)  -> kept;
//   • no brain_local_identity row, so the comparison is against NULL  -> the `<>` is NULL -> kept.
// KNOWN foreign means: the clock row exists, its origin is non-empty, and it differs from THIS brain's
// own identity.
//
// The predicate is emitted only when BOTH tables exist: a pre-sync brain (a lightweight fixture, an
// OSS export) has neither, and a query naming a missing table would throw at prepare time. The probe
// runs at most once per db handle (cached ON the handle), so a legacy brain is neither broken nor
// charged per query.
const ORIGIN_IS_FOREIGN_SQL = "c.origin_instance_id <> ''"
  + " AND c.origin_instance_id <> (SELECT instance_id FROM brain_local_identity WHERE id = 1)";

// ONE origin predicate in two shapes — the correlated form the SQL branch embeds (rowIdExpr = k.id)
// and the single-row form the JS twin probes (rowIdExpr = ?) — built from the SAME condition string,
// so the two legs cannot drift apart.
function _foreignOriginSelect(rowIdExpr) {
  return "SELECT 1 FROM brain_row_clock c WHERE c.table_name = 'knowledge'"
    + ` AND c.row_id = ${rowIdExpr} AND ${ORIGIN_IS_FOREIGN_SQL}`;
}

// The "this brain has no origin ledger" answer: no row is KNOWN to be foreign, so nothing is excluded.
const NO_ORIGIN_LEDGER = Object.freeze({ present: false, foreignOrigin: () => false });

// One ledger per db handle. `present` gates the SQL predicate; `foreignOrigin(rowId)` is the SAME
// decision for one row (the JS twin). A handle that cannot answer sqlite_master is treated as a brain
// with no ledger — a read path never turns a missing table into an error.
const _originLedgers = new WeakMap();

function _tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false; // HANDLE: a handle that cannot answer has no ledger — the predicate is then omitted
  }
}

function createOriginLedger(db) {
  if (!db || typeof db.prepare !== 'function') return NO_ORIGIN_LEDGER;
  const cached = _originLedgers.get(db);
  if (cached) return cached;
  let ledger = NO_ORIGIN_LEDGER;
  if (_tableExists(db, 'brain_row_clock') && _tableExists(db, 'brain_local_identity')) {
    let probe = null;
    let probeFailed = false;
    ledger = {
      present: true,
      foreignOrigin(rowId) {
        if (probeFailed || rowId === null || rowId === undefined) return false;
        try {
          if (!probe) probe = db.prepare(_foreignOriginSelect('?'));
          return !!probe.get(String(rowId));
        } catch {
          probeFailed = true; // REPORT: a failed probe excludes nothing — the runtime proof still refuses the row on the way out
          return false;
        }
      },
    };
  }
  _originLedgers.set(db, ledger);
  return ledger;
}

// WHICH proof admitted a note, in
// the CLOSED three-value vocabulary the exposure counters are keyed on —
//   'agent' — an agent-written canonical note (it carries no file proof and no stamp);
//   'file'  — a native memory-file row this machine proved by re-reading the raw file itself;
//   'stamp' — the same kind of row admitted through the STAMPED-replica branch: a row the origin ledger
//             calls FOREIGN, or any row read for a REMOTE caller, whose proof is the stamp the
//             machine that holds the file wrote.
// This is the dispatcher's own predicate (brain/agent-memory-native.js#readNativeMemory), expressed once
// here so the automatic/explicit recall surface and the chat surface cannot answer differently.
function memoryNoteProof({ extractionMethod, rowId = null, remoteCaller = false, db = null } = {}) {
  if (extractionMethod !== 'memory-file') return 'agent';
  if (remoteCaller === true) return 'stamp';
  return createOriginLedger(db).foreignOrigin(rowId) ? 'stamp' : 'file';
}

// The exposure rows for a set of knowledge ids — `[{ id, revision, proof }]`, the
// exact shape lib/mcp-usage.js#noteMemoryExposure takes. The chat surface's caller (chat/phases/
// prepare-run.js) knows only the ids the prompt injected, so the proof has to be resolved HERE, in the
// storage layer, where the knowledge row and the origin ledger both live (an adapter or a chat phase
// must not hold raw knowledge SQL — tests/knowledge-read-bounds.test.js).
//
// ONE query, one ledger: `memoryNoteProof` reuses the per-handle ledger cache, so N notes cost one
// prepare, not N. An id with no row (forgotten between the envelope read and this call) is DROPPED and
// counted nowhere — a note that is not in the graph cannot have been returned by it.
function memoryNoteExposureNotes(db, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x))];
  if (!list.length) return [];
  const rows = db.prepare(`SELECT id, extraction_method, last_confirmed FROM knowledge WHERE id IN (${list.map(() => '?').join(',')})`).all(...list);
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const notes = [];
  for (const id of list) {
    const row = rowById.get(id);
    if (!row) continue;
    notes.push({
      id,
      // A graph fact has no file revision of its own: its revision is the instant it was last
      // confirmed, so a re-confirmed fact is a FIRST return, exactly as a new file revision is for a
      // note ("the same note AND revision").
      revision: row.last_confirmed === null || row.last_confirmed === undefined ? '' : String(row.last_confirmed),
      proof: memoryNoteProof({ extractionMethod: row.extraction_method, rowId: id, db }),
    });
  }
  return notes;
}

// The raw native-proof columns (`id, extraction_method, metadata_json`) of a batch of
// knowledge ids, for the offline replay freezer (eval/memory-replay/freeze.js#readNativeProofRepos).
// The SQL lives HERE, in the storage layer, so the eval module holds no raw knowledge SQL of its own
// (tests/knowledge-read-bounds.test.js); the caller bounds the batch size. An id with no row is absent.
function knowledgeProofRowsByIds(db, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x))];
  if (!list.length) return [];
  return db.prepare(`SELECT id, extraction_method, metadata_json FROM knowledge WHERE id IN (${list.map(() => '?').join(',')})`).all(...list);
}

// The db handle this process's knowledge-search module was built over. The exported twins
// (buildScopeFilterSql / rowEligibleForScope) are also called by brain/agent-memory-recall.js, which
// composes its own scoped statement (the standing-guidance fallback) and owns no handle of its own:
// it must read the SAME origin facts the search legs read, so the module factory publishes its getDb
// here and both twins resolve their ledger through it. A caller that passes a ledger explicitly never
// reaches this, and a caller with no module and no brain gets NO_ORIGIN_LEDGER (today's behaviour).
let _installedGetDb = null;

function _defaultOriginLedger() {
  if (!_installedGetDb) return NO_ORIGIN_LEDGER;
  try {
    return createOriginLedger(_installedGetDb());
  } catch {
    return NO_ORIGIN_LEDGER; // HANDLE: no open brain = no ledger = nothing excluded, never a failed read
  }
}

// The row's OWN metadata as an object, or null. ONE parse for every native predicate below, so the
// SQL legs (which read the same paths through json_extract) and their JS twins cannot disagree about
// what "this row declares" means: a malformed document is not an object, and is refused everywhere.
function _rowMetadataObject(row) {
  const raw = row && row.metadata_json;
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: malformed legacy metadata is not a native document on any leg
  }
}

// Does this row match a trusted native binding (a source namespace / exact project path)? This is
// only the SCOPE half: the raw file, type, hash and snapshot are re-proved by the native reader.
// `originLedger` is the optional third half: a row KNOWN to come from another machine is not a
// candidate here either, because the native reader can only prove it on the machine that wrote it.
// Default NO_ORIGIN_LEDGER = no facts = today's behaviour, so the twin stays callable with two args.
function _rowNativeEligible(row, nativeMemory, originLedger = NO_ORIGIN_LEDGER) {
  const bindings = nativeMemory && Array.isArray(nativeMemory.bindings) ? nativeMemory.bindings : [];
  if (!bindings.length) return false;
  if (!row || row.extraction_method !== 'memory-file') return false;
  const parsed = _rowMetadataObject(row);
  if (!parsed) return false;
  // The JS twin of the SQL branch's static truncated-document exclusion. A row
  // that DECLARES itself a truncated import is not a candidate at all — it can never be a native
  // document (brain/agent-memory-native.js's own runtime proof refuses it too, before any body is
  // read), so it must not occupy a candidate slot either. `=== true` is the same strict test the
  // snapshot comparison uses: a numeric/string value is not a truncated declaration.
  if (parsed.body_truncated === true) return false;
  const source = typeof parsed.source === 'string' && parsed.source ? parsed.source : 'claude-memory';
  const project = (typeof parsed.source_project === 'string' && parsed.source_project)
    || (typeof parsed.project === 'string' && parsed.project) || '';
  if (!project) return false;
  if (!bindings.some((binding) => binding && binding.source === source && _nativeValues(binding).includes(project))) return false;
  // The JS twin of the SQL branch's origin predicate, asked per row from the SAME ledger facts.
  return !originLedger.foreignOrigin(row.id);
}

// Is this recall being served FOR another machine? The flag is the caller class the WIRE
// dispatcher sets on the member identity (memory/population-storage-reads.js#_agentMemoryIdentity);
// it is never parsed from a request and never an argument. A remote caller's files are not on this
// machine, so the origin term of the stamped branch is OMITTED for it.
function _isRemoteCaller(memoryScope) {
  return Boolean(memoryScope) && memoryScope.remote_caller === true;
}

// Is this row a STAMPED REPLICA the caller may recall? A row imported on
// ANOTHER machine can never be proved here (the raw file is not on this disk), so the machine that
// could prove it recorded the proof in the row itself (`metadata_json.native_proof`). The row is
// eligible when that proof names the caller's PORTABLE repository and the revision it proves is the
// row's own `source_revision` — the stamp is the row's whole eligibility, and no file is opened.
//
// `<ORIGIN>`: a LOCAL caller admits a stamped row only when it is KNOWN to come from another machine —
// a local-origin row is proved against its file by the ordinary native branch, and admitting it twice
// would be two different proofs for one row. The term is asked from the SAME origin ledger the native
// branch uses, and it is omitted (a) for a remote caller and (b) on a brain with no origin
// ledger, where nothing is KNOWN foreign — the same "no facts = today's behaviour" rule the native
// branch already applies.
//
// This is the exact JS twin of the SQL branch emitted in buildScopeFilterSql below: every term here has
// one SQL counterpart over the same metadata, and the twin test in
// tests-integration/agent-memory-stamped-recall.test.js fails the moment one leg is edited alone.
function _rowStampedReplicaEligible(row, memoryScope, originLedger = NO_ORIGIN_LEDGER) {
  const portable = canonicalRepositoryId(memoryScope && memoryScope.memory_repository_id);
  if (!portable) return false;
  if (!row || row.extraction_method !== 'memory-file') return false;
  const meta = _rowMetadataObject(row);
  if (!meta) return false;
  if (meta.body_truncated === true) return false;
  const proof = meta.native_proof && typeof meta.native_proof === 'object' && !Array.isArray(meta.native_proof)
    ? meta.native_proof
    : null;
  // `typeof === 'string'` is the json_type(...,'text') term: a stamp written with a non-string half is
  // not a proof this machine ever wrote.
  if (!proof || typeof proof.memory_repository_id !== 'string' || proof.memory_repository_id !== portable) return false;
  if (typeof proof.revision !== 'string' || typeof meta.source_revision !== 'string') return false;
  if (proof.revision !== meta.source_revision) return false;
  // A stamped row with no readable body is a note the caller would receive empty: refused HERE, before
  // it can occupy a candidate slot (brain/agent-memory-native.js#validateStampedRow's `body_missing`).
  if (typeof meta.body !== 'string' || meta.body === '') return false;
  if (_isRemoteCaller(memoryScope) || !originLedger.present) return true;
  return originLedger.foreignOrigin(row.id);
}

function _rowEligibleForScope(row, memoryScope, originLedger = NO_ORIGIN_LEDGER) {
  if (!memoryScope) return true;
  if (!row || row.status !== 'active') return false;
  // A trusted native DOCUMENT is eligible through its binding, beside the verified agent notes.
  if (_rowNativeEligible(row, memoryScope.native_memory, originLedger)) return true;
  // Or through a native PROOF another machine wrote on it.
  if (_rowStampedReplicaEligible(row, memoryScope, originLedger)) return true;
  const am = _parseAgentMemory(row);
  if (!am || am.scope_verified !== true || !am.scope || typeof am.scope !== 'object') return false;
  // The JS twin of the SQL policy gate below: a canonical note written under an older capture
  // policy is NOT automatically eligible (it stays reachable through explicit search/read).
  // An INTEGER policy is required on both legs: a malformed non-numeric value is not a policy a
  // writer ever produced, and SQLite's text-vs-number ordering would otherwise accept it.
  if (!Number.isInteger(am.policy_version) || am.policy_version < AUTOMATIC_CAPTURE_POLICY_VERSION) return false;
  const kind = String(am.scope.kind || '');
  const id = String(am.scope.id || '');
  if (!id) return false;
  if (kind === 'session') return id === String(memoryScope.session_id || '');
  // The repository branch admits EITHER exact proved identity (portable, then local)
  // through the one shared membership helper — never a prefix, a basename or a path normalization. This
  // stays the exact JS twin of the SQL branch below.
  if (kind === 'repository') return repositoryIdEligible(id, memoryScope);
  if (kind === 'global') return id === 'owner';
  return false;
}

// The native SQL fragment: the caller's trusted binding admits `memory-file` rows whose declared
// source namespace (Claude) or exact project path (Codex) this repository proved. Pushed BEFORE the
// LIMIT so a native document competes for the same bounded candidate window as a verified note.
function _nativeFilterSql(nativeMemory, params) {
  const bindings = nativeMemory && Array.isArray(nativeMemory.bindings) ? nativeMemory.bindings : [];
  const parts = [];
  const projectExpr = "COALESCE(json_extract(k.metadata_json,'$.source_project'), json_extract(k.metadata_json,'$.project'))";
  for (const binding of bindings) {
    const values = _nativeValues(binding);
    if (!values.length) continue;
    const placeholders = values.map(() => '?').join(',');
    parts.push("(COALESCE(json_extract(k.metadata_json,'$.source'),'claude-memory') = ?"
      + ` AND ${projectExpr} IN (${placeholders}))`);
    params.push(binding.source, ...values);
  }
  if (!parts.length) return null;
  return `(${parts.join(' OR ')})`;
}

// The SQL twin of _rowEligibleForScope, appended to the shared k.* filter fragment so it is
// applied before the FTS/entity LIMIT (never as a post-slice in JS).
//
// `originLedger` is the optional origin-facts object from createOriginLedger(db): when it is
// present, the NATIVE branch additionally requires that the row is not KNOWN to be foreign. It is
// passed explicitly by searchKnowledge (which owns a handle) and resolved through the installed
// module handle otherwise (brain/agent-memory-recall.js composes the same predicate for its
// standing-guidance statement). It adds NO placeholder — the identity is a correlated subquery — so
// the historical placeholder order is untouched.
function buildScopeFilterSql(memoryScope, originLedger = _defaultOriginLedger()) {
  if (!memoryScope) return { sql: '', params: [] };
  const params = [];
  const branches = [];
  // Branch 1: a scope-VERIFIED canonical agent note for this session, OR this repository, OR the
  // owner-global scope. These three are ALTERNATIVES, never a conjunction:
  // `scope_verified = 1` AND the capture-policy gate (`policy_version >= ?`, applied BEFORE the
  // LIMIT) gate the whole branch and the scope kinds are OR'd inside it. A row whose
  // `policy_version` is missing or older (SQL NULL or 1) fails the gate, so a legacy canonical note
  // is never selected automatically — without being deleted, restatused or hidden from explicit
  // search.
  const scoped = [];
  const scopedParams = [];
  if (memoryScope.session_id) {
    scoped.push("(json_extract(k.metadata_json,'$.agent_memory.scope.kind') = 'session'"
      + " AND json_extract(k.metadata_json,'$.agent_memory.scope.id') = ?)");
    scopedParams.push(String(memoryScope.session_id));
  }
  // The repository branch is an EXACT membership test over the caller's proved
  // repository identities — the portable one and this machine's local one, deduplicated and in a fixed
  // order (packages/shared/agent-memory-scoped-repositories.js). Both are bound parameters inside the same
  // pre-LIMIT branch, so the SQL leg and the JS twin above admit exactly the same set. No LIKE, no
  // prefix, no normalization and no third candidate; a missing portable axis contributes no
  // placeholder at all.
  const repositoryIds = scopedRepositoryIds(memoryScope);
  if (repositoryIds.length) {
    scoped.push("(json_extract(k.metadata_json,'$.agent_memory.scope.kind') = 'repository'"
      + ` AND json_extract(k.metadata_json,'$.agent_memory.scope.id') IN (${repositoryIds.map(() => '?').join(',')}))`);
    scopedParams.push(...repositoryIds);
  }
  scoped.push("(json_extract(k.metadata_json,'$.agent_memory.scope.kind') = 'global'"
    + " AND json_extract(k.metadata_json,'$.agent_memory.scope.id') = 'owner')");
  branches.push("(json_extract(k.metadata_json,'$.agent_memory.scope_verified') = 1"
    + " AND json_type(k.metadata_json,'$.agent_memory.policy_version') = 'integer'"
    + " AND json_extract(k.metadata_json,'$.agent_memory.policy_version') >= ?"
    + ` AND (${scoped.join(' OR ')}))`);
  // Placeholder order is branch 1 (policy, then the scope kinds), then branch 2 (native).
  params.push(AUTOMATIC_CAPTURE_POLICY_VERSION, ...scopedParams);
  // Branch 2: a trusted native derived DOCUMENT. A binding is per repository, so there is never a
  // global branch here. Its params are appended AFTER the scoped ones (the SQL below emits branch 1
  // first), so placeholder order always matches params order.
  //
  // A STATIC truncated-document declaration (`metadata.body_truncated === true`) is excluded HERE,
  // inside SQL and before the lexical LIMIT, so such a row can never consume a slot in the bounded
  // candidate window and hide a real note below it. The runtime file/hash proof in
  // brain/agent-memory-native.js is unchanged and still refuses the row on the way out — this is the
  // same decision, made one stage earlier.
  const nativeSql = _nativeFilterSql(memoryScope.native_memory, params);
  if (nativeSql) {
    // The native branch additionally requires that the row is not KNOWN to be foreign, so a
    // replicated row cannot consume a window slot it can never fill. Emitted only when this brain
    // actually has the origin ledger (both tables); a pre-sync brain keeps today's bytes exactly.
    const originSql = originLedger.present ? ` AND NOT EXISTS (${_foreignOriginSelect('k.id')})` : '';
    branches.push(`(k.extraction_method = 'memory-file' AND json_valid(k.metadata_json)`
      + " AND json_type(k.metadata_json,'$.body_truncated') IS NOT 'true'"
      + ` AND ${nativeSql}${originSql})`);
  }
  // Branch 3: a STAMPED REPLICA — a `memory-file` row another machine proved by
  // holding its file, and marked with the portable repository id and the revision it proved
  // (`metadata_json.native_proof`). Emitted ONLY when the caller's identity carries a portable id:
  // with no portable axis there is no stamp this machine may trust, so a caller that never registered a
  // repository keeps today's bytes exactly.
  //
  // `<ORIGIN>` mirrors the native branch: for a LOCAL caller the row must be KNOWN foreign (a
  // local-origin row is the native branch's to prove), while a REMOTE caller's request carries no files
  // on this machine at all, so the term is omitted for it. The whole term is also omitted on a
  // brain with no origin ledger — nothing is KNOWN foreign there — which is the same rule the native
  // branch already applies. Every term below is the SQL counterpart of _rowStampedReplicaEligible.
  const portableRepositoryId = canonicalRepositoryId(memoryScope.memory_repository_id);
  if (portableRepositoryId) {
    const stampOriginSql = _isRemoteCaller(memoryScope) || !originLedger.present
      ? ''
      : ` AND EXISTS (${_foreignOriginSelect('k.id')})`;
    params.push(portableRepositoryId);
    branches.push(`(k.extraction_method = 'memory-file' AND json_valid(k.metadata_json)`
      + " AND json_type(k.metadata_json,'$.body_truncated') IS NOT 'true'"
      + " AND json_type(k.metadata_json,'$.native_proof.memory_repository_id') = 'text'"
      + " AND json_extract(k.metadata_json,'$.native_proof.memory_repository_id') = ?"
      + " AND json_type(k.metadata_json,'$.native_proof.revision') = 'text'"
      + " AND json_extract(k.metadata_json,'$.native_proof.revision') = json_extract(k.metadata_json,'$.source_revision')"
      + " AND json_type(k.metadata_json,'$.body') = 'text'"
      + " AND json_extract(k.metadata_json,'$.body') <> ''"
      + `${stampOriginSql})`);
  }
  const conds = [
    'json_valid(k.metadata_json)',
    "k.status = 'active'",
    `(${branches.join(' OR ')})`,
  ];
  return { sql: ` AND ${conds.join(' AND ')}`, params };
}

// The AUTO-CONTEXT leg must not present a LEGACY canonical agent note as the current
// state. This is the capture-policy predicate restated for a context read: a row that
// carries `metadata.agent_memory` is a canonical capture, and it is only current state when its
// `policy_version` is an INTEGER >= 3. Generic knowledge and native documents carry no
// `agent_memory` object and are untouched, and an explicit knowledge_query keeps its history.
// The SQL form is appended to the SAME filter fragment the lexical/entity legs already bind, so it
// is applied BEFORE their LIMITs; `_rowEligibleForContextSelection` is its JS twin.
function _contextSelectionSql() {
  // NULL-safe on purpose. `json_type()` returns NULL for an ABSENT path — and a `NOT (...)` built on
  // it would evaluate to NULL and SILENTLY DROP every generic row — while on MALFORMED JSON it THROWS
  // rather than returning NULL. The first WHEN therefore guards `json_valid()` before any json_type()
  // runs (CASE short-circuits in order), and only two cases PASS: metadata that is not valid JSON, and
  // valid JSON with NO `agent_memory` field at all. A PRESENT `agent_memory` (object, array, string or
  // null) is a canonical marker, and is current state only when it is an object carrying an INTEGER
  // policy_version >= 3.
  return ' AND CASE'
    + ' WHEN json_valid(k.metadata_json) = 0 THEN 1'
    + " WHEN json_type(k.metadata_json,'$.agent_memory') IS NULL THEN 1"
    + " WHEN json_type(k.metadata_json,'$.agent_memory.policy_version') = 'integer'"
    + ` AND json_extract(k.metadata_json,'$.agent_memory.policy_version') >= ${AUTOMATIC_CAPTURE_POLICY_VERSION} THEN 1`
    + ' ELSE 0 END = 1';
}

// The JS twin of WRITING_RULE_EXCLUSION_SQL, applied to the scoped KNN survivors ONLY (the lexical SQL
// leg binds the same fragment inside its pre-LIMIT predicate). `exclude` mirrors the caller's own gate
// (`memoryScope.surface === AUTOMATIC_SURFACE`). SQLite's LIKE is ASCII case-insensitive, so the
// comparison lowercases; a row whose `predicate` is not a string is EXCLUDED, exactly as
// `NULL NOT LIKE 'writing/%'` evaluates to NULL (not true) in the SQL leg.
function _rowPassesWritingGate(row, exclude) {
  if (!exclude) return true;
  const predicate = row && typeof row.predicate === 'string' ? row.predicate.toLowerCase() : null;
  return predicate !== null && !predicate.startsWith(WRITING_RULE_PREDICATE_PREFIX);
}

function _rowEligibleForContextSelection(row) {
  // Exact JS twin of the CASE above. `_parseAgentMemory` is deliberately NOT used here: it accepts an
  // ARRAY as an object (`typeof [] === 'object'`), so it would read a malformed canonical marker as a
  // present-but-policyless note and disagree with the SQL leg. Malformed metadata and an ABSENT field
  // pass; a PRESENT field must be an object (not an array) with an integer policy >= 3.
  const raw = row && row.metadata_json;
  if (raw === null || raw === undefined) return true;
  let meta;
  try {
    meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return true; // malformed metadata_json: legacy/generic pass
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return true;
  if (!Object.prototype.hasOwnProperty.call(meta, 'agent_memory')) return true;
  const am = meta.agent_memory;
  if (!am || typeof am !== 'object' || Array.isArray(am)) return false;
  return Number.isInteger(am.policy_version) && am.policy_version >= AUTOMATIC_CAPTURE_POLICY_VERSION;
}

function lexicalSelectSql(filterSql) {
  return `
    SELECT k.*, bm25(knowledge_fts) AS bm
      FROM knowledge_fts
      JOIN knowledge k ON k.rowid = knowledge_fts.rowid
     WHERE knowledge_fts MATCH ?${filterSql}
     ORDER BY bm
     LIMIT ?`;
}

// Active knowledge rows after `cursor` (integer rowid) with no vector for `model`, oldest rowid first.
function listUnembeddedKnowledge(db, { cursor = 0, model, limit = 500 }) {
  return db.prepare(`
    SELECT k.rowid AS rid, k.id, k.subject, k.predicate, k.object FROM knowledge k
     WHERE k.status = 'active' AND k.rowid > ?
       AND NOT EXISTS (SELECT 1 FROM embedding_map m
                        WHERE m.entity_id = k.id AND m.entity_type = 'knowledge' AND m.model = ?)
     ORDER BY k.rowid LIMIT ?
  `).all(cursor, model, limit);
}

function createKnowledgeSearchModule({ getDb, getEmbeddings = () => require('../embeddings') }) {
  // The exported SQL/JS twins are also driven by brain/agent-memory-recall.js, which has no
  // handle of its own — publish this module's getDb so their origin ledger resolves to the brain this
  // process actually reads from (the SAME handle searchKnowledge passes explicitly below).
  _installedGetDb = getDb;
  function _embeddings() {
    try { return getEmbeddings ? getEmbeddings() : null; } catch (_) { return null; } // expected: embeddings module absent = lexical-only
  }

  function lexicalCandidates({ matchQuery, entityIds, filters, candidateLimit }) {
    const db = getDb();
    const rows = [];
    if (matchQuery) {
      rows.push(...db.prepare(lexicalSelectSql(filters.sql)).all(matchQuery, ...filters.params, candidateLimit));
    }
    if (entityIds.length) {
      const ph = entityIds.map(() => '?').join(',');
      const have = new Set(rows.map((r) => r.id));
      const extra = db.prepare(`
        SELECT k.* FROM knowledge k
         WHERE (k.subject_entity_id IN (${ph}) OR k.object_entity_id IN (${ph}))${filters.sql}
         ORDER BY COALESCE(k.confidence, 0) DESC, k.last_confirmed DESC
         LIMIT ?
      `).all(...entityIds, ...entityIds, ...filters.params, candidateLimit);
      for (const r of extra) if (!have.has(r.id)) rows.push(r);
    }
    return rows;
  }

  async function _vectorCandidates({ query, embedding, candidateLimit, opts, embeddingTimeoutMs }) {
    const emb = _embeddings();
    if (embedding === false || !emb || typeof emb.searchSimilarKnowledge !== 'function') return []; // false = caller already tried and failed: lexical-only
    let vec = embedding;
    try {
      if (!vec) {
        if (typeof emb.isAvailable === 'function' && !emb.isAvailable()) return [];
        vec = await require('../lib/query-embed-cache').cachedComputeEmbedding(emb, query, { timeoutMs: embeddingTimeoutMs, label: 'knowledge-search' });
      }
      if (!vec) return [];
      const hits = emb.searchSimilarKnowledge(vec, candidateLimit) || [];
      return hits.filter((r) => _rowPasses(r, opts));
    } catch (err) {
      // expected: an embedding/KNN failure degrades to lexical-only retrieval, never fails the read
      console.warn('[knowledge-search] vector leg skipped:', err.message);
      return [];
    }
  }

  // The SCOPED vector leg. The KNN backends expose no scope
  // prefilter (capability note above), so the scoped vector retrieval is: OVER-FETCH the KNN hits
  // (`SCOPED_KNN_OVERFETCH` × the caller's window, hard-capped at MAX_LIMIT), POST-FILTER them with
  // EXACTLY the predicate the lexical SQL leg binds — the buildFilters JS twin (`_rowPasses`), the
  // `_rowEligibleForScope` twin, the context twin when `context_selection` is set, and the automatic
  // surface's writing-rule exclusion — and return ONLY the survivors, each marked non-exhaustive
  // (`vector_partial`) because a post-filtered scan is not an exhaustive scoped retrieval. A hit that
  // cannot be PROVEN in scope is dropped. An embed timeout / no embedder / KNN error returns [] so the
  // lexical rows answer exactly as before (the historical fallback).
  async function _scopedVectorCandidates({
    query, candidateLimit, opts, memoryScope, originLedger, embeddingTimeoutMs,
    contextSelection, excludeWritingRules,
  }) {
    if (!query) return [];
    const emb = _embeddings();
    if (!emb || typeof emb.searchSimilarKnowledge !== 'function') return [];
    try {
      if (typeof emb.isAvailable === 'function' && !emb.isAvailable()) return [];
      const vec = await require('../lib/query-embed-cache').cachedComputeEmbedding(emb, query, { timeoutMs: embeddingTimeoutMs, label: 'knowledge-search' });
      if (!vec) return [];
      const fetchLimit = Math.min(Math.max(candidateLimit * SCOPED_KNN_OVERFETCH, 1), MAX_LIMIT);
      const hits = emb.searchSimilarKnowledge(vec, fetchLimit) || [];
      return hits
        .filter((r) => _rowPasses(r, opts)
          && _rowEligibleForScope(r, memoryScope, originLedger)
          && (!contextSelection || _rowEligibleForContextSelection(r))
          && _rowPassesWritingGate(r, excludeWritingRules))
        .map((r) => ({ ...r, vector_partial: true }));
    } catch (err) {
      // expected: an embedding/KNN failure degrades the scoped read to its lexical rows, never fails it
      console.warn('[knowledge-search] scoped vector leg skipped:', err.message);
      return [];
    }
  }

  async function searchKnowledge({
    query,
    embedding = null,
    embeddingTimeoutMs = QUERY_EMBED_TIMEOUT_MS,
    limit = 10,
    categories = null,
    entityIds = null,
    minConfidence = 0.5,
    asOf = null,
    status = 'active',
    memoryScope = null,
    context_selection = false,
  } = {}) {
    const text = typeof query === 'string' ? query.trim() : '';
    const ids = Array.isArray(entityIds) ? entityIds.filter((x) => typeof x === 'string' && x).slice(0, MAX_ENTITY_IDS) : [];
    if (!text && !ids.length) return [];
    // Respect an enclosing source's existing budget; never extend the standalone 2s cap.
    const embedBudget = Number.isFinite(embeddingTimeoutMs) && embeddingTimeoutMs > 0
      ? Math.min(embeddingTimeoutMs, QUERY_EMBED_TIMEOUT_MS) : QUERY_EMBED_TIMEOUT_MS;
    const cap = _clampLimit(limit);
    // A SCOPED query is already prefiltered inside SQL and never runs the KNN
    // leg, so its candidate window IS its answer cap — the historical 5x materialization bought
    // nothing there and silently widened the declared one-window bound (the automatic caller asks for
    // 50 and would have scanned 200 rows to fill a 50-row window). The unscoped explicit path keeps
    // its 5x/MAX_LIMIT window unchanged.
    const candidateLimit = memoryScope ? cap : Math.min(cap * 5, MAX_LIMIT);
    // The AUTOMATIC (scoped) surface must honour the temporal window. Its callers
    // (brain/agent-memory-recall.js) pass no `asOf`, so an expired note (`valid_to` in the past) was
    // never filtered out — neither by the SQL window nor by the row-level check. `valid_from` /
    // `valid_to` are stored as `new Date().toISOString()` text (YYYY-MM-DDTHH:MM:SS.sssZ, verified
    // uniform across the live brain), so the SAME ISO-8601 UTC form compares correctly as a string. An
    // explicit caller's own `asOf`, and the unscoped path's absence of one, are preserved exactly.
    const effectiveAsOf = memoryScope && (asOf === null || asOf === undefined)
      ? new Date().toISOString()
      : asOf;
    const opts = { categories, minConfidence, asOf: effectiveAsOf, status };
    const filters = buildFilters(opts);
    // The origin facts for THIS handle, read once per search (the probe itself is cached on the
    // handle). Both legs below read the same object, so they cannot disagree about one row.
    const originLedger = memoryScope ? createOriginLedger(getDb()) : NO_ORIGIN_LEDGER;
    // Automatic-recall eligibility is folded into the SAME predicate the lexical/entity legs
    // already bind, so it is applied inside SQL before LIMIT.
    const scopeFilter = buildScopeFilterSql(memoryScope, originLedger);
    // The AUTOMATIC prompt-time leg also drops the owner's writing rules, INSIDE the
    // same pre-LIMIT predicate the FTS and entity legs bind, so an excluded row never takes a candidate
    // slot. The gate is the caller's own surface label (see AUTOMATIC_SURFACE above) — NOT `memoryScope`
    // alone, which every recall path sets: a scoped search whose caller did not name the automatic
    // surface keeps writing rules, so the owner-ruled memory-block delivery is untouched on the
    // explicit/direct doors. The unscoped explicit search appends nothing and keeps today's bytes exactly.
    const writingExclusion = memoryScope && memoryScope.surface === AUTOMATIC_SURFACE
      ? WRITING_RULE_EXCLUSION_SQL
      : '';
    const contextFilter = context_selection ? { sql: _contextSelectionSql(), params: [] } : { sql: '', params: [] };
    const scoped = {
      sql: filters.sql + contextFilter.sql + scopeFilter.sql + writingExclusion,
      params: [...filters.params, ...contextFilter.params, ...scopeFilter.params],
    };

    // The SCOPED automatic leg builds its MATCH from the shared
    // signal-term policy, so common words ("please", "fix", "this") are never OR'd into the
    // expression and can never make an unrelated row ELIGIBLE (FTS5: the OR decides
    // eligibility; BM25 only ranks what it admits). No signal terms means NO lexical FTS leg at all —
    // never a fallback to the common words. The generic (unscoped) search keeps its historical
    // buildMatchQuery bytes, and the scope/policy predicate is unchanged and still applied BEFORE the
    // LIMIT inside the very same statement.
    const matchQuery = memoryScope
      ? buildAutomaticMatchQuery(automaticMemoryQueryTerms(text))
      : (text ? buildMatchQuery(text) : null);
    const lexical = lexicalCandidates({ matchQuery, entityIds: ids, filters: scoped, candidateLimit });
    let vector = [];
    if (memoryScope) {
      // (capability note above): a scoped query whose caller asked for the vector leg runs the
      // over-fetched, post-filtered scoped KNN instead of answering lexical-only. With the flag off, or
      // without the `embedding: true` opt-in, this is today's empty scoped vector leg, byte for byte.
      vector = scopedKnnEnabled() && embedding === true
        ? await _scopedVectorCandidates({
          query: text,
          candidateLimit,
          opts,
          memoryScope,
          originLedger,
          embeddingTimeoutMs: embedBudget,
          contextSelection: context_selection,
          excludeWritingRules: memoryScope.surface === AUTOMATIC_SURFACE,
        })
        : [];
    } else if (context_selection) {
      // The SAME problem for the context leg — an unscoped KNN backend cannot prove the
      // capture-policy predicate, so the context read answers from the policy-filtered
      // lexical/entity candidates rather than fusing post-filtered vector hits as if they were
      // current state. An explicit knowledge_query is unaffected (it keeps the hybrid behaviour).
      vector = [];
    } else {
      vector = text || embedding ? await _vectorCandidates({ query: text, embedding, candidateLimit, opts, embeddingTimeoutMs: embedBudget }) : [];
    }
    // Defensive: no ineligible row may be returned from the vector leg even if a future backend
    // starts returning candidates here.
    if (memoryScope) vector = vector.filter((r) => _rowEligibleForScope(r, memoryScope, originLedger));
    if (context_selection) vector = vector.filter((r) => _rowEligibleForContextSelection(r));
    if (!lexical.length && !vector.length) return [];

    const emb = _embeddings();
    const fuse = emb && typeof emb.reciprocalRankFusion === 'function' ? emb.reciprocalRankFusion : require('../embeddings').reciprocalRankFusion;
    const fused = fuse(lexical, vector, lexical.length + vector.length);
    const lexRank = new Map(lexical.map((r, i) => [r.id, i + 1]));
    const vecRank = new Map(vector.map((r, i) => [r.id, i + 1]));
    const maxRrf = Math.max(...fused.map((r) => r._rrf_score), 1e-12);

    return fused.map((r) => {
      const { bm, _rrf_score, ...row } = r; // eslint-disable-line no-unused-vars
      const conf = Number.isFinite(row.confidence) ? row.confidence : 0;
      return {
        ...row,
        score: 0.6 * (_rrf_score / maxRrf) + 0.4 * conf,
        lexical_rank: lexRank.get(row.id) ?? null,
        vector_rank: vecRank.get(row.id) ?? null,
      };
    }).sort((a, b) => b.score - a.score).slice(0, cap);
  }

  // Embeds "subject predicate object". Returns true when a vector was stored, false when embeddings
  // are unavailable/the row is gone/already embedded. Throws on a provider/store failure so the
  // caller can report it to its own error sink.
  // Resolution goes through the one content-addressed resolver — a hash
  // already in the store links without a call, a legacy row is adopted, and the legacy
  // embedding_map row is dual-written either way.
  async function embedKnowledgeRow(id) {
    const emb = _embeddings();
    if (!emb || typeof emb.isAvailable !== 'function' || !emb.isAvailable()) return false;
    const row = getDb().prepare('SELECT id, subject, predicate, object FROM knowledge WHERE id = ?').get(id);
    if (!row) return false;
    // Cut at 512 and do NOT trim — this path used to send the uncut, trimmed string,
    // which is the one intended behaviour change (it now matches backfill-knowledge).
    if (embeddingInput('knowledge', row) === null) return false;
    if (typeof emb.hasEmbedding === 'function' && emb.hasEmbedding(id, 'knowledge')) return false;
    const result = await backfillEmbedV2.embedEntities('knowledge', [row]);
    if (result.providerFailed || result.failedIds.length) throw new Error('embedding provider returned no vector');
    return result.linked > 0;
  }

  // Batch form for the think loop (runs in the process that owns the embedding provider, after the
  // extraction commit). Skips rows that are missing/blank/already embedded; one resolver call for
  // the batch. Throws on provider failure so the caller reports it. Returns the number stored.
  async function embedKnowledgeRows(ids) {
    const emb = _embeddings();
    if (!emb || typeof emb.isAvailable !== 'function' || !emb.isAvailable()) return 0;
    const get = getDb().prepare('SELECT id, subject, predicate, object FROM knowledge WHERE id = ?');
    const rows = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const row = get.get(id);
      if (!row || embeddingInput('knowledge', row) === null) continue;
      if (typeof emb.hasEmbedding === 'function' && emb.hasEmbedding(id, 'knowledge')) continue;
      rows.push(row);
    }
    if (!rows.length) return 0;
    const result = await backfillEmbedV2.embedEntities('knowledge', rows);
    if (result.providerFailed) throw new Error('embedding provider returned no vectors');
    return result.linked;
  }

  const _ids = (ids) => [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x))];

  // Usage log: one knowledge_recall row per distinct id injected into a prompt. One batched INSERT.
  //
  // Deliberately does NOT count the exposure here. This function runs wherever the write
  // runs — a caller that does not hold the brain read-write reaches it through `brainWrite`, i.e. in the
  // brain-owner worker's own process, whose `lib/mcp-usage` module state is NOT the one the 60 s flusher
  // in the server process owns. Counters recorded there would never be flushed. The chat surface's
  // exposure is therefore recorded by the main-process caller that knows the injected list and the
  // session (chat/phases/prepare-run.js), using `memoryNoteProof` below for the proof vocabulary.
  function recordKnowledgeRecall(ids, { surface, sessionId = null } = {}) {
    const list = _ids(ids);
    if (!list.length || !surface) return 0;
    const insert = getDb().prepare('INSERT INTO knowledge_recall (knowledge_id, surface, session_id) VALUES (?, ?, ?)');
    getDb().transaction(() => { for (const id of list) insert.run(id, surface, sessionId); })();
    return list.length;
  }

  // Marks this session's not-yet-used recall rows for these ids as used by the reply. One UPDATE.
  function markKnowledgeUsed(ids, { sessionId = null } = {}) {
    const list = _ids(ids);
    if (!list.length || !sessionId) return 0;
    return getDb().prepare(
      `UPDATE knowledge_recall SET used = 1 WHERE session_id = ? AND used = 0 AND knowledge_id IN (${list.map(() => '?').join(',')})`,
    ).run(sessionId, ...list).changes;
  }

  return { searchKnowledge, embedKnowledgeRow, embedKnowledgeRows, recordKnowledgeRecall, markKnowledgeUsed };
}

module.exports = createKnowledgeSearchModule;
module.exports.buildMatchQuery = buildMatchQuery;
module.exports.lexicalSelectSql = lexicalSelectSql;
module.exports.buildFilters = buildFilters;
module.exports.buildScopeFilterSql = buildScopeFilterSql;
// The scoped-KNN kill switch and its over-fetch factor, exported so a test can pin the flag
// polarity and the exact bound without re-spelling either.
module.exports.scopedKnnEnabled = scopedKnnEnabled;
module.exports.SCOPED_KNN_OVERFETCH = SCOPED_KNN_OVERFETCH;
// The JS twin of buildScopeFilterSql's predicate, exported so a test can prove the SQL leg and the
// defensive JS leg agree row-for-row (they must never drift apart).
module.exports.rowEligibleForScope = _rowEligibleForScope;
// The JS twin of the stamped-replica SQL BRANCH alone (not of the whole scope predicate), so the
// eligibility twin test can compare that one branch against brain/agent-memory-native.js's
// validateStampedRow row-for-row.
module.exports.rowStampedReplicaEligible = _rowStampedReplicaEligible;
// The origin facts behind both legs' foreign-origin predicate (present + per-row resolver),
// built once per db handle. Exported so a test can hand BOTH legs the same object and prove they
// agree row-for-row, and so brain/agent-memory-recall.js reads the facts its own statement embeds.
module.exports.createOriginLedger = createOriginLedger;
// The ONE proof predicate behind the exposure counters, exported so the recall surface
// (brain/agent-memory-recall.js) and the chat surface's main-process caller
// (chat/phases/prepare-run.js) answer "which proof admitted this note?" the same way.
module.exports.memoryNoteProof = memoryNoteProof;
// The batch the chat surface records — the ids the prompt injected, resolved to the
// `{ id, revision, proof }` shape lib/mcp-usage.js counts. Exported so the recording caller never needs
// raw knowledge SQL of its own.
module.exports.memoryNoteExposureNotes = memoryNoteExposureNotes;
// The freezer's batched native-proof read, so eval code needs no raw knowledge SQL.
module.exports.knowledgeProofRowsByIds = knowledgeProofRowsByIds;
module.exports.listUnembeddedKnowledge = listUnembeddedKnowledge;
